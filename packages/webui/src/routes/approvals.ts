/**
 * Built-in Agent approval and live thread RPC methods (`approvals.*`, `agent.*`).
 *
 * Soft-probes `ctx.get('agent', true)` (and read-only `ctx.get('db', true)` fallback
 * for listing approvals) so WebUI maintains zero hard coupling to L1/L3 services.
 */

import {
  type Context,
  type Disposable,
  ElysiaError,
  ErrorDomain,
  isPlainRecord,
  type SecretRedactor,
} from '@elysia-ai/kernel'
import { z } from 'zod'
import { RpcAccessLevel } from '../contracts/rpc.ts'
import {
  type ControlPlaneAgentEventItem,
  type ControlPlaneAgentMemoryItem,
  type ControlPlaneAgentProfileItem,
  type ControlPlaneAgentSessionSummary,
  type ControlPlaneApprovalItem,
  type ControlPlaneApprovalMode,
  type ControlPlaneExecutionMode,
  type ControlPlaneInboxMode,
  type ControlPlaneMemoryCategory,
  type ControlPlaneMemoryNamespaceType,
  type ControlPlaneMemoryVisibility,
  type ControlPlaneReasoningEffort,
  FilterScene,
  WebuiErrorCode,
  WebuiRole,
} from '../contracts/types.ts'
import {
  createServiceUnavailableError,
  createWebuiError,
  probeOptionalService,
  requireOptionalService,
  WebuiHttpStatus,
} from '../webui-errors.ts'
import {
  AgentSessionSummaryOutputSchema,
  ApprovalItemOutputSchema,
  type BuiltinRpcRegistrationDeps,
  MIN_NON_EMPTY_LENGTH,
  mapAgentSessionSummary,
  parseOffsetCursor,
  runWithDbUnavailableTranslation,
} from './shared.ts'

const PAGINATION_LOOKAHEAD = 1
const DEFAULT_APPROVALS_LIMIT = 50
const MAX_APPROVALS_LIMIT = 200
const DEFAULT_SESSIONS_LIMIT = 50
const MAX_SESSIONS_LIMIT = 100
const DEFAULT_THREAD_EVENTS_LIMIT = 100
const MAX_THREAD_EVENTS_LIMIT = 500
const DEFAULT_MEMORIES_LIMIT = 100
const MAX_MEMORIES_LIMIT = 500
const MIN_MEMORY_CONFIDENCE = 0
const MAX_MEMORY_CONFIDENCE = 1
const MAX_SYSTEM_PROMPT_CHARS = 32_000
const MAX_WORKING_DIRECTORY_CHARS = 1024
const MIN_TEMPERATURE = 0
const MAX_TEMPERATURE = 2
const MAX_OUTPUT_TOKENS_LIMIT = 262_144
const MAX_STEPS_LIMIT = 64
const MAX_ALLOWED_TOOLS_COUNT = 256
const MAX_DISABLED_TOOLS_COUNT = 256
const MAX_CHAT_ATTACHMENTS_PER_TURN = 6
const MAX_CHAT_ATTACHMENTS_TOTAL_BYTES = 3 * 1024 * 1024
const MAX_SINGLE_TEXT_ATTACHMENT_CHARS = 512_000
const MAX_CONTEXT_BLOCKS_PER_TURN = 16
const AGENT_SERVICE_KEY = 'agent'
const APPROVALS_NAMESPACE = 'approvals' as const
const AGENT_NAMESPACE = 'agent' as const
const CONFIG_SERVICE_KEY = 'config'
const DB_SERVICE_KEY = 'db'
const IDENTITY_SERVICE_KEY = 'identity'
const INTERNAL_SERVICE_EVENT = 'internal/service' as const
const WEBUI_ASSISTANT_PROFILE_ID = 'webui:assistant'
const WEBUI_ASSISTANT_DISPLAY_NAME = '控制台 Agent 助手'
const WEBUI_ASSISTANT_DESCRIPTION = 'WebUI 控制台默认对话与管理助手'
const WEBUI_ASSISTANT_SYSTEM_SECTION_ID = 'webui:assistant:system-prompt'
const SUPER_AGENT_PROFILE_ID = 'super-agent'
const IDENTITY_PROMPT_SLOT = 'identity' as const
const AGENT_APPROVALS_TABLE = 'agent_approvals'
const AGENT_SESSIONS_TABLE = 'agent_sessions'
const ARCHIVED_SESSION_STATUS = 'archived'
const WEBUI_PLATFORM_ID = 'webui'
const WEBUI_ACTOR_PREFIX = 'webui:'
const WEBUI_BOT_ID = 'control-plane'
const WEBUI_CHANNEL_ID = 'console'
const WEBUI_OWNER_ADMIN_LEVEL = 100
const WEBUI_UPLOAD_REF_PREFIX = 'webui-upload:'
const WORKSPACE_CONTEXT_OPEN_TAG = '<workspace-context>'
const WORKSPACE_CONTEXT_CLOSE_TAG = '</workspace-context>'
const FORK_KEY_SEGMENT = ':fork:'
const TEXT_CONTENT_BLOCK_TYPE = 'text' as const
const IMAGE_CONTENT_BLOCK_TYPE = 'image' as const
const FILE_CONTENT_BLOCK_TYPE = 'file' as const
const DEFAULT_APPROVAL_RISK_LEVEL = 'high'
const PENDING_APPROVAL_STATUS = 'pending'
const APPROVED_APPROVAL_STATUS = 'approved'
const REJECTED_APPROVAL_STATUS = 'rejected'
const EXPIRED_APPROVAL_STATUS = 'expired'
const CANCELLED_APPROVAL_STATUS = 'cancelled'
const ALREADY_RESOLVED_OUTCOME_STATUS = 'already_resolved_or_expired'
const ADMIN_ROLE_NAME = 'admin'
const ASK_BEFORE_EDITS_APPROVAL_MODE = 'ask-before-edits' as const
const AUTO_APPROVE_APPROVAL_MODE = 'auto-approve' as const
const FULL_CONTROL_APPROVAL_MODE = 'full-control' as const
const APPROVAL_MODE_VALUES = [
  ASK_BEFORE_EDITS_APPROVAL_MODE,
  AUTO_APPROVE_APPROVAL_MODE,
  FULL_CONTROL_APPROVAL_MODE,
] as const satisfies readonly ControlPlaneApprovalMode[]
const DEFAULT_EXECUTION_MODE = 'default' as const
const PLAN_EXECUTION_MODE = 'plan' as const
const EXECUTION_MODE_VALUES = [
  DEFAULT_EXECUTION_MODE,
  PLAN_EXECUTION_MODE,
] as const satisfies readonly ControlPlaneExecutionMode[]
const FULL_CONTROL_ALLOWED_ROLES: ReadonlySet<string> = new Set([WebuiRole.OWNER, ADMIN_ROLE_NAME])
const REASONING_EFFORT_VALUES = ['off', 'low', 'medium', 'high'] as const
const INBOX_MODE_VALUES = ['followup', 'steer'] as const
const MEMORY_NAMESPACE_TYPE_VALUES = ['global', 'guild', 'channel', 'user'] as const
const MEMORY_CATEGORY_VALUES = ['fact', 'preference', 'rule', 'summary', 'episode'] as const
const MEMORY_VISIBILITY_VALUES = ['private', 'public'] as const

const ApprovalStatusSchema = z.enum([
  PENDING_APPROVAL_STATUS,
  APPROVED_APPROVAL_STATUS,
  REJECTED_APPROVAL_STATUS,
  EXPIRED_APPROVAL_STATUS,
  CANCELLED_APPROVAL_STATUS,
])

const ApprovalDecisionSchema = z.enum([APPROVED_APPROVAL_STATUS, REJECTED_APPROVAL_STATUS])

const ApprovalsListInputSchema = z
  .object({
    status: ApprovalStatusSchema.optional(),
    sessionId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    limit: z.number().int().min(1).max(MAX_APPROVALS_LIMIT).default(DEFAULT_APPROVALS_LIMIT),
  })
  .strict()
  .prefault({})

const ApprovalsListOutputSchema = z.object({ items: z.array(ApprovalItemOutputSchema) }).strict()

const ApprovalsResolveInputSchema = z
  .object({
    approvalId: z.string().min(MIN_NON_EMPTY_LENGTH),
    decision: ApprovalDecisionSchema,
    reason: z.string().optional(),
    editedArgs: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

const ApprovalsResolveOutputSchema = z
  .object({
    approvalId: z.string(),
    status: ApprovalDecisionSchema,
    resolvedBy: z.string(),
    resolvedAt: z.number(),
  })
  .strict()

const ReasoningEffortSchema = z.enum(REASONING_EFFORT_VALUES)
const InboxModeSchema = z.enum(INBOX_MODE_VALUES)
const ApprovalModeSchema = z.enum(APPROVAL_MODE_VALUES)
const ExecutionModeSchema = z.enum(EXECUTION_MODE_VALUES)
const ChatAttachmentInputSchema = z
  .object({
    kind: z.enum([IMAGE_CONTENT_BLOCK_TYPE, FILE_CONTENT_BLOCK_TYPE]),
    name: z.string().min(MIN_NON_EMPTY_LENGTH),
    mimeType: z.string().min(MIN_NON_EMPTY_LENGTH),
    sizeBytes: z.number().int().min(0),
    dataBase64: z.string().optional(),
    textContent: z.string().max(MAX_SINGLE_TEXT_ATTACHMENT_CHARS).optional(),
  })
  .strict()

const SharedTurnTuningInputFields = {
  modelId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  systemPrompt: z.string().max(MAX_SYSTEM_PROMPT_CHARS).optional(),
  temperature: z.number().min(MIN_TEMPERATURE).max(MAX_TEMPERATURE).optional(),
  maxOutputTokens: z.number().int().min(1).max(MAX_OUTPUT_TOKENS_LIMIT).optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  maxSteps: z.number().int().min(1).max(MAX_STEPS_LIMIT).optional(),
  disabledTools: z
    .array(z.string().min(MIN_NON_EMPTY_LENGTH))
    .max(MAX_DISABLED_TOOLS_COUNT)
    .optional(),
  isMemoryEnabled: z.boolean().optional(),
  approvalMode: ApprovalModeSchema.optional(),
  workingDirectory: z.string().max(MAX_WORKING_DIRECTORY_CHARS).optional(),
}

const AgentSubmitMessageInputSchema = z
  .object({
    sessionId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    profileId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    text: z.string(),
    attachments: z.array(ChatAttachmentInputSchema).max(MAX_CHAT_ATTACHMENTS_PER_TURN).optional(),
    contextBlocks: z.array(z.string()).max(MAX_CONTEXT_BLOCKS_PER_TURN).optional(),
    ...SharedTurnTuningInputFields,
    allowedTools: z
      .array(z.string().min(MIN_NON_EMPTY_LENGTH))
      .max(MAX_ALLOWED_TOOLS_COUNT)
      .optional(),
    inboxMode: InboxModeSchema.optional(),
    executionMode: ExecutionModeSchema.optional(),
  })
  .strict()

const AgentSubmitMessageOutputSchema = z
  .object({
    sessionId: z.string(),
    turnId: z.string(),
    isQueued: z.boolean(),
  })
  .strict()

const AgentEventItemOutputSchema = z
  .object({
    sessionId: z.string(),
    seq: z.number().int().min(0),
    turnId: z.string(),
    stepId: z.string().nullable(),
    type: z.string(),
    surface: z.string(),
    payload: z.record(z.string(), z.unknown()),
    createdAt: z.number(),
  })
  .strict()

const AgentGetThreadInputSchema = z
  .object({
    sessionId: z.string().min(MIN_NON_EMPTY_LENGTH),
    afterSeq: z.number().int().min(0).optional(),
    beforeSeq: z.number().int().positive().optional(),
    tail: z.boolean().optional(),
    cursor: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_THREAD_EVENTS_LIMIT)
      .default(DEFAULT_THREAD_EVENTS_LIMIT),
  })
  .strict()

const AgentProfileItemOutputSchema = z
  .object({
    id: z.string(),
    displayName: z.string(),
    description: z.string().optional(),
    isExclusivePersona: z.boolean(),
  })
  .strict()

const AgentListProfilesInputSchema = z.object({}).strict().prefault({})

const AgentListProfilesOutputSchema = z
  .object({
    items: z.array(AgentProfileItemOutputSchema),
  })
  .strict()

const AgentGetThreadOutputSchema = z
  .object({
    session: AgentSessionSummaryOutputSchema,
    events: z.array(AgentEventItemOutputSchema),
    nextCursor: z.string().nullable(),
    prevCursor: z.string().nullable().optional(),
  })
  .strict()

const MemoryNamespaceTypeSchema = z.enum(MEMORY_NAMESPACE_TYPE_VALUES)
const MemoryCategorySchema = z.enum(MEMORY_CATEGORY_VALUES)
const MemoryVisibilitySchema = z.enum(MEMORY_VISIBILITY_VALUES)

const AgentListSessionsInputSchema = z
  .object({
    cursor: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    limit: z.number().int().min(1).max(MAX_SESSIONS_LIMIT).default(DEFAULT_SESSIONS_LIMIT),
    status: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    includeArchived: z.boolean().optional(),
    platform: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    channelId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()
  .prefault({})

const AgentListSessionsOutputSchema = z
  .object({
    items: z.array(AgentSessionSummaryOutputSchema),
    nextCursor: z.string().nullable(),
  })
  .strict()

const AgentCancelTurnInputSchema = z
  .object({
    turnId: z.string().min(MIN_NON_EMPTY_LENGTH),
    reason: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()

const AgentCancelTurnOutputSchema = z
  .object({
    turnId: z.string(),
    isCancelled: z.boolean(),
  })
  .strict()

const AgentCancelSessionInputSchema = z
  .object({
    sessionId: z.string().min(MIN_NON_EMPTY_LENGTH),
    reason: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()

const AgentCancelSessionOutputSchema = z
  .object({
    sessionId: z.string(),
    isCancelled: z.boolean(),
  })
  .strict()

const AgentSessionIdInputSchema = z
  .object({
    sessionId: z.string().min(MIN_NON_EMPTY_LENGTH),
  })
  .strict()

const AgentArchiveSessionOutputSchema = z
  .object({
    sessionId: z.string(),
    isArchived: z.boolean(),
  })
  .strict()

const AgentUnarchiveSessionOutputSchema = z
  .object({
    sessionId: z.string(),
    isUnarchived: z.boolean(),
  })
  .strict()

const AgentDeleteSessionOutputSchema = z
  .object({
    sessionId: z.string(),
    isDeleted: z.boolean(),
  })
  .strict()

const AgentExecutePlanInputSchema = z
  .object({
    sessionId: z.string().min(MIN_NON_EMPTY_LENGTH),
    planId: z.string().min(MIN_NON_EMPTY_LENGTH),
    ...SharedTurnTuningInputFields,
  })
  .strict()

const AgentExecutePlanOutputSchema = z
  .object({
    sessionId: z.string(),
    planId: z.string(),
    turnId: z.string(),
    isQueued: z.boolean(),
  })
  .strict()

const AgentForkSessionInputSchema = z
  .object({
    sessionId: z.string().min(MIN_NON_EMPTY_LENGTH),
    upToSeq: z.number().int().min(0).optional(),
    modelId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()

const AgentForkSessionOutputSchema = z
  .object({
    session: AgentSessionSummaryOutputSchema,
  })
  .strict()

const AgentMemoryItemOutputSchema = z
  .object({
    id: z.string(),
    namespaceType: MemoryNamespaceTypeSchema,
    namespaceId: z.string(),
    category: MemoryCategorySchema,
    title: z.string(),
    content: z.string(),
    visibility: MemoryVisibilitySchema,
    confidence: z.number().min(MIN_MEMORY_CONFIDENCE).max(MAX_MEMORY_CONFIDENCE),
    sourceSessionId: z.string().nullable(),
    lastRecalledAt: z.number().nullable(),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .strict()

const AgentListMemoriesInputSchema = z
  .object({
    namespaceType: MemoryNamespaceTypeSchema.optional(),
    namespaceId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    category: MemoryCategorySchema.optional(),
    allowPrivate: z.boolean().optional(),
    limit: z.number().int().min(1).max(MAX_MEMORIES_LIMIT).default(DEFAULT_MEMORIES_LIMIT),
    offset: z.number().int().min(0).default(0),
  })
  .strict()
  .prefault({})

const AgentListMemoriesOutputSchema = z
  .object({
    items: z.array(AgentMemoryItemOutputSchema),
  })
  .strict()

const AgentUpdateMemoryDeleteSchema = z
  .object({
    id: z.string().min(MIN_NON_EMPTY_LENGTH),
    delete: z.literal(true),
  })
  .strict()

const AgentUpdateMemoryCreateSchema = z
  .object({
    id: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    delete: z.literal(false).optional(),
    namespaceType: MemoryNamespaceTypeSchema,
    namespaceId: z.string().min(MIN_NON_EMPTY_LENGTH),
    category: MemoryCategorySchema,
    title: z.string().min(MIN_NON_EMPTY_LENGTH),
    content: z.string().min(MIN_NON_EMPTY_LENGTH),
    visibility: MemoryVisibilitySchema.optional(),
    confidence: z.number().min(MIN_MEMORY_CONFIDENCE).max(MAX_MEMORY_CONFIDENCE).optional(),
    sourceSessionId: z.string().min(MIN_NON_EMPTY_LENGTH).nullable().optional(),
  })
  .strict()

const AgentUpdateMemoryPatchSchema = z
  .object({
    id: z.string().min(MIN_NON_EMPTY_LENGTH),
    delete: z.literal(false).optional(),
    namespaceType: MemoryNamespaceTypeSchema.optional(),
    namespaceId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    category: MemoryCategorySchema.optional(),
    title: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    content: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    visibility: MemoryVisibilitySchema.optional(),
    confidence: z.number().min(MIN_MEMORY_CONFIDENCE).max(MAX_MEMORY_CONFIDENCE).optional(),
    sourceSessionId: z.string().min(MIN_NON_EMPTY_LENGTH).nullable().optional(),
  })
  .strict()

const AgentUpdateMemoryInputSchema = z.union([
  AgentUpdateMemoryDeleteSchema,
  AgentUpdateMemoryCreateSchema,
  AgentUpdateMemoryPatchSchema,
])

const AgentUpdateMemoryOutputSchema = z
  .object({
    memory: AgentMemoryItemOutputSchema.nullable(),
    isDeleted: z.boolean(),
  })
  .strict()

type ApprovalStatusLike = z.infer<typeof ApprovalStatusSchema>
type ApprovalDecisionStatus = z.infer<typeof ApprovalDecisionSchema>
type ApprovalsListQuery = z.infer<typeof ApprovalsListInputSchema>
type AgentSubmitMessagePayload = z.infer<typeof AgentSubmitMessageInputSchema>

interface OptionalPendingApprovalViewLike {
  readonly id: string
  readonly sessionId: string
  readonly turnId: string
  readonly toolCallId: string
  readonly toolName: string
  readonly normalizedArgs: Readonly<Record<string, unknown>>
  readonly riskLevel: string
  readonly requestedByUserId: string | null
  readonly justification?: string
  readonly expiresAt: number
  readonly createdAt: number
}

interface OptionalResolveApprovalResultLike {
  readonly approvalId: string
  readonly status: 'resolved' | 'already_resolved_or_expired'
  readonly finalStatus?: ApprovalStatusLike
  readonly resolvedAt?: number
}

interface OptionalMemoryServiceLike {
  list(query?: {
    readonly namespaceType?: ControlPlaneMemoryNamespaceType
    readonly namespaceId?: string
    readonly category?: ControlPlaneMemoryCategory
    readonly allowPrivate?: boolean
    readonly limit?: number
    readonly offset?: number
  }): Promise<readonly ControlPlaneAgentMemoryItem[]>
  get?(memoryId: string): Promise<ControlPlaneAgentMemoryItem | null>
  upsert(input: {
    readonly id?: string
    readonly namespaceType: ControlPlaneMemoryNamespaceType
    readonly namespaceId: string
    readonly category: ControlPlaneMemoryCategory
    readonly title: string
    readonly content: string
    readonly visibility?: ControlPlaneMemoryVisibility
    readonly confidence?: number
    readonly sourceSessionId?: string | null
  }): Promise<ControlPlaneAgentMemoryItem>
  delete?(memoryId: string): Promise<boolean>
}

type SubmitTurnContentBlockLike =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mimeType: string; readonly dataBase64?: string }
  | {
      readonly type: 'file'
      readonly mimeType: string
      readonly name: string
      readonly ref: string
      readonly textContent?: string
      readonly dataBase64?: string
    }

interface OptionalWebuiAssistantConfigLike {
  readonly systemPrompt?: string
  readonly modelId?: string
  readonly allowedTools?: readonly string[]
  readonly disabledTools?: readonly string[]
}

interface OptionalConfigSnapshotForAssistantLike {
  getSnapshot?(): {
    readonly data?: {
      readonly webui?: {
        readonly assistant?: OptionalWebuiAssistantConfigLike
      }
    }
  }
}

interface OptionalIdentityServiceLike {
  resolveOrCreateAccount?(input: {
    readonly platform: string
    readonly platformUid: string
    readonly displayName: string
    readonly isBot?: boolean
  }): Promise<{ readonly id: string; readonly level: number }>
  setUserLevel?(userId: string, level: number): Promise<void>
}

interface OptionalAgentProfileLike {
  readonly id: string
  readonly displayName: string
  readonly description?: string
  readonly isExclusivePersona?: boolean
}

interface OptionalAgentProfileRegistrationLike extends OptionalAgentProfileLike {
  readonly shouldIncludeRuntimeContext?: boolean
  readonly shouldAutoRecallMemory?: boolean
  readonly resolveDefaultModelId?: () => string | undefined
  readonly resolveSystemSections?: () => readonly {
    readonly id: string
    readonly slot: 'identity'
    readonly content: string
  }[]
  readonly resolveToolPolicy?: () => {
    readonly allowedTools?: readonly string[]
    readonly disabledTools?: readonly string[]
  }
}

interface OptionalAgentServiceLike {
  registerProfile?(profile: OptionalAgentProfileRegistrationLike): Disposable
  getProfile?(profileId: string): OptionalAgentProfileLike | undefined
  listProfiles?(): readonly OptionalAgentProfileLike[]
  listPendingApprovals?(filter?: {
    readonly sessionId?: string
    readonly limit?: number
  }): Promise<readonly OptionalPendingApprovalViewLike[]>
  resolveApproval?(input: {
    readonly approvalId: string
    readonly decision: ApprovalDecisionStatus
    readonly resolvedByUserId: string
    readonly reason?: string
    readonly editedArgs?: Readonly<Record<string, unknown>>
    readonly source?: 'webui'
  }): Promise<OptionalResolveApprovalResultLike>
  cancelTurn?(turnId: string, reason?: string): Promise<boolean>
  cancelSession?(sessionId: string, reason?: string): Promise<boolean>
  archiveSession?(sessionId: string): Promise<void>
  unarchiveSession?(sessionId: string): Promise<void>
  deleteSession?(sessionId: string): Promise<void>
  executePlan?(input: {
    readonly sessionId: string
    readonly planId: string
    readonly caller?: {
      readonly userId: string | null
      readonly displayName: string
      readonly role: string
      readonly isAdmin: boolean
    }
    readonly tuning?: {
      readonly profileId?: string
      readonly temperature?: number
      readonly maxOutputTokens?: number
      readonly reasoningEffort?: ControlPlaneReasoningEffort
      readonly maxSteps?: number
      readonly allowedTools?: readonly string[]
      readonly disabledTools?: readonly string[]
      readonly approvalMode?: ControlPlaneApprovalMode
      readonly executionMode?: ControlPlaneExecutionMode
      readonly workingDirectory?: string
    }
    readonly modelId?: string
    readonly systemSections?: readonly string[]
    readonly filterContext?: Readonly<Record<string, unknown>>
  }): Promise<{ readonly turnId: string; readonly sessionId: string; readonly queued: boolean }>
  getSession?(sessionId: string): Promise<Readonly<Record<string, unknown>> | null>
  resolveSessionTitles?(sessionIds: readonly string[]): Promise<ReadonlyMap<string, string>>
  forkSession?(
    sourceSessionId: string,
    input: {
      readonly conversationKey: string
      readonly platform: string
      readonly botId: string
      readonly channelId: string
      readonly threadId?: string | null
      readonly ownerUserId?: string | null
      readonly upToSeq?: number
      readonly modelId?: string
    },
  ): Promise<Readonly<Record<string, unknown>>>
  readonly memory?: OptionalMemoryServiceLike | null
  createSession(input: {
    readonly conversationKey: string
    readonly platform: string
    readonly botId: string
    readonly channelId: string
    readonly ownerUserId?: string
    readonly modelId?: string
  }): Promise<{ readonly id: string }>
  submitTurn(input: {
    readonly sessionId: string
    readonly content: readonly SubmitTurnContentBlockLike[]
    readonly principal: {
      readonly userId: string | null
      readonly displayName: string
      readonly role: string
      readonly isAdmin: boolean
    }
    readonly profileId?: string
    readonly modelId?: string
    readonly systemSections?: readonly string[]
    readonly temperature?: number
    readonly maxOutputTokens?: number
    readonly reasoningEffort?: ControlPlaneReasoningEffort
    readonly maxSteps?: number
    readonly allowedTools?: readonly string[]
    readonly disabledTools?: readonly string[]
    readonly isMemoryEnabled?: boolean
    readonly inboxMode?: ControlPlaneInboxMode
    readonly approvalMode?: ControlPlaneApprovalMode
    readonly executionMode?: ControlPlaneExecutionMode
    readonly workingDirectory?: string
    readonly filterContext?: Readonly<Record<string, unknown>>
  }): Promise<{ readonly turnId: string; readonly sessionId: string; readonly queued: boolean }>
  getThread(
    sessionId: string,
    query?: {
      readonly afterSeq?: number
      readonly beforeSeq?: number
      readonly isTail?: boolean
      readonly cursor?: string
      readonly limit?: number
    },
  ): Promise<{
    readonly session: Readonly<Record<string, unknown>>
    readonly events: readonly ControlPlaneAgentEventItem[]
    readonly nextCursor: string | null
    readonly prevCursor?: string | null
  } | null>
}

interface ApprovalQueryBuilderLike {
  selectAll(): ApprovalQueryBuilderLike
  where(column: string, op: '=' | '!=', value: string): ApprovalQueryBuilderLike
  orderBy(column: string, direction: 'asc' | 'desc'): ApprovalQueryBuilderLike
  limit(limit: number): ApprovalQueryBuilderLike
  offset?(offset: number): ApprovalQueryBuilderLike
  execute(): Promise<readonly Readonly<Record<string, unknown>>[]>
}

interface OptionalDbForApprovalsLike {
  readonly kysely: {
    selectFrom(table: string): ApprovalQueryBuilderLike
  }
}

function parseJsonRecord(rawJson: unknown): Readonly<Record<string, unknown>> {
  if (typeof rawJson !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(rawJson)
    return isPlainRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function createAgentSessionNotFoundError(sessionId: string): ElysiaError {
  return createWebuiError({
    code: WebuiErrorCode.NOT_FOUND,
    message: `Agent session "${sessionId}" not found`,
    httpStatus: WebuiHttpStatus.NOT_FOUND,
    details: { sessionId },
  })
}

function mapApprovalDbRow(row: Readonly<Record<string, unknown>>): ControlPlaneApprovalItem {
  const justification =
    typeof row.justification === 'string' && row.justification.length > 0
      ? row.justification
      : undefined
  return {
    id: String(row.id ?? ''),
    sessionId: String(row.session_id ?? ''),
    turnId: String(row.turn_id ?? ''),
    toolCallId: String(row.tool_call_id ?? ''),
    toolName: String(row.tool_name ?? ''),
    normalizedArgs: parseJsonRecord(row.normalized_args_json),
    riskLevel: String(row.risk_level ?? DEFAULT_APPROVAL_RISK_LEVEL),
    requestedByUserId:
      typeof row.requested_by_user_id === 'string' ? row.requested_by_user_id : null,
    ...(justification !== undefined ? { justification } : {}),
    status: String(row.status ?? PENDING_APPROVAL_STATUS),
    resolvedByUserId: typeof row.resolved_by_user_id === 'string' ? row.resolved_by_user_id : null,
    expiresAt: typeof row.expires_at === 'number' ? row.expires_at : 0,
    createdAt: typeof row.created_at === 'number' ? row.created_at : 0,
    resolvedAt: typeof row.resolved_at === 'number' ? row.resolved_at : null,
  }
}

function mapPendingApprovalView(view: OptionalPendingApprovalViewLike): ControlPlaneApprovalItem {
  return {
    id: view.id,
    sessionId: view.sessionId,
    turnId: view.turnId,
    toolCallId: view.toolCallId,
    toolName: view.toolName,
    normalizedArgs: { ...view.normalizedArgs },
    riskLevel: view.riskLevel,
    requestedByUserId: view.requestedByUserId,
    ...(view.justification !== undefined ? { justification: view.justification } : {}),
    status: PENDING_APPROVAL_STATUS,
    resolvedByUserId: null,
    expiresAt: view.expiresAt,
    createdAt: view.createdAt,
    resolvedAt: null,
  }
}

function isPendingApprovalQuery(status: ApprovalsListQuery['status']): boolean {
  return status === undefined || status === PENDING_APPROVAL_STATUS
}

async function queryApprovalsFromOptionalDb(
  db: OptionalDbForApprovalsLike,
  query: {
    readonly status?: string
    readonly sessionId?: string
    readonly limit: number
  },
): Promise<readonly ControlPlaneApprovalItem[]> {
  let builder = db.kysely.selectFrom(AGENT_APPROVALS_TABLE).selectAll()
  if (query.status !== undefined) builder = builder.where('status', '=', query.status)
  if (query.sessionId !== undefined) builder = builder.where('session_id', '=', query.sessionId)
  const rows = await builder.orderBy('created_at', 'desc').limit(query.limit).execute()
  return rows.map(mapApprovalDbRow)
}

async function queryApprovalsFromDbOrThrow(
  db: OptionalDbForApprovalsLike,
  query: ApprovalsListQuery,
): Promise<readonly ControlPlaneApprovalItem[]> {
  try {
    return await queryApprovalsFromOptionalDb(db, query)
  } catch (error: unknown) {
    throw createServiceUnavailableError(
      DB_SERVICE_KEY,
      error instanceof Error ? error.message : 'Unable to query agent approvals',
    )
  }
}

async function listApprovalsWithOptionalFallback(
  ctx: Context,
  input: ApprovalsListQuery,
): Promise<readonly ControlPlaneApprovalItem[]> {
  const agent = probeOptionalService<OptionalAgentServiceLike>(ctx, AGENT_SERVICE_KEY)
  if (isPendingApprovalQuery(input.status) && typeof agent?.listPendingApprovals === 'function') {
    const pending = await agent.listPendingApprovals({
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      limit: input.limit,
    })
    return pending.map(mapPendingApprovalView)
  }

  const optionalDb = probeOptionalService<OptionalDbForApprovalsLike>(ctx, DB_SERVICE_KEY)
  if (optionalDb !== undefined) {
    return queryApprovalsFromDbOrThrow(optionalDb, input)
  }
  if (agent === undefined) {
    throw createServiceUnavailableError(AGENT_SERVICE_KEY)
  }
  throw createServiceUnavailableError(
    DB_SERVICE_KEY,
    'Optional service "db" is unavailable to query historical approvals',
  )
}

function createApprovalConflictError(
  approvalId: string,
  finalStatus: ApprovalStatusLike | undefined,
): ElysiaError {
  const details: Record<string, unknown> = {
    approvalId,
    ...(finalStatus !== undefined ? { finalStatus } : {}),
  }
  const message =
    finalStatus !== undefined
      ? `Approval "${approvalId}" is already resolved or expired (finalStatus: ${finalStatus})`
      : `Approval "${approvalId}" was not found, already resolved, or expired`
  return new ElysiaError({
    code: WebuiErrorCode.APPROVAL_CONFLICT,
    domain: ErrorDomain.WEBUI,
    message,
    httpStatus: WebuiHttpStatus.CONFLICT,
    retryable: false,
    details,
  })
}

function resolveDecisionStatus(
  finalStatus: ApprovalStatusLike | undefined,
  fallback: ApprovalDecisionStatus,
): ApprovalDecisionStatus {
  return finalStatus === APPROVED_APPROVAL_STATUS || finalStatus === REJECTED_APPROVAL_STATUS
    ? finalStatus
    : fallback
}

/**
 * Soft-probe pending Agent tool approvals for WebSocket baseline construction without
 * throwing when `ctx.agent` or `ctx.db` is offline or reloading.
 *
 * @param ctx - Active Cordis {@link Context}.
 * @param limit - Maximum number of pending approvals to include.
 * @returns Array of pending {@link ControlPlaneApprovalItem} records (empty when unavailable).
 */
export async function listPendingApprovalsSoft(
  ctx: Context,
  limit: number = DEFAULT_APPROVALS_LIMIT,
): Promise<readonly ControlPlaneApprovalItem[]> {
  const agent = probeOptionalService<OptionalAgentServiceLike>(ctx, AGENT_SERVICE_KEY)
  try {
    if (typeof agent?.listPendingApprovals === 'function') {
      const pending = await agent.listPendingApprovals({ limit })
      return pending.map(mapPendingApprovalView)
    }
    const optionalDb = probeOptionalService<OptionalDbForApprovalsLike>(ctx, DB_SERVICE_KEY)
    if (optionalDb === undefined) return []
    return await queryApprovalsFromOptionalDb(optionalDb, {
      status: PENDING_APPROVAL_STATUS,
      limit,
    })
  } catch {
    return []
  }
}

function registerApprovalsListRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: APPROVALS_NAMESPACE,
    method: 'list',
    summary: 'List pending or historical Agent tool approvals via optional ctx.agent/ctx.db probe',
    access: RpcAccessLevel.OBSERVER,
    requiresServices: [AGENT_SERVICE_KEY],
    input: ApprovalsListInputSchema,
    output: ApprovalsListOutputSchema,
    handler: async (input) => ({
      items: [...(await listApprovalsWithOptionalFallback(deps.ctx, input))],
    }),
  })
}

function registerApprovalsResolveRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: APPROVALS_NAMESPACE,
    method: 'resolve',
    summary: 'Approve or reject a pending Agent tool approval via optional ctx.agent probe',
    access: RpcAccessLevel.OWNER,
    requiresServices: [AGENT_SERVICE_KEY],
    input: ApprovalsResolveInputSchema,
    output: ApprovalsResolveOutputSchema,
    handler: async (input, rpcCtx) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
      if (typeof agent.resolveApproval !== 'function') {
        throw createServiceUnavailableError(
          AGENT_SERVICE_KEY,
          'Agent approval resolution broker is not active in this runtime',
        )
      }
      const resolvedBy = `${WEBUI_ACTOR_PREFIX}${rpcCtx.principal.username}`
      const outcome = await agent.resolveApproval({
        approvalId: input.approvalId,
        decision: input.decision,
        resolvedByUserId: resolvedBy,
        reason: input.reason,
        editedArgs: input.editedArgs,
        source: WEBUI_PLATFORM_ID,
      })
      if (outcome.status === ALREADY_RESOLVED_OUTCOME_STATUS) {
        throw createApprovalConflictError(outcome.approvalId, outcome.finalStatus)
      }
      return {
        approvalId: outcome.approvalId,
        status: resolveDecisionStatus(outcome.finalStatus, input.decision),
        resolvedBy,
        resolvedAt: outcome.resolvedAt ?? Date.now(),
      }
    },
  })
}

async function resolveWebuiOwnerUserId(
  ctx: Context,
  principal: { readonly id: string; readonly username: string },
): Promise<string> {
  const identity = probeOptionalService<OptionalIdentityServiceLike>(ctx, IDENTITY_SERVICE_KEY)
  if (identity === undefined || typeof identity.resolveOrCreateAccount !== 'function') {
    return principal.id
  }
  const account = await identity.resolveOrCreateAccount({
    platform: WEBUI_PLATFORM_ID,
    platformUid: principal.id,
    displayName: principal.username,
    isBot: false,
  })
  if (account.level < WEBUI_OWNER_ADMIN_LEVEL && typeof identity.setUserLevel === 'function') {
    await identity.setUserLevel(account.id, WEBUI_OWNER_ADMIN_LEVEL)
  }
  return account.id
}

function readWebuiAssistantBaseline(ctx: Context): OptionalWebuiAssistantConfigLike | undefined {
  const configService = probeOptionalService<OptionalConfigSnapshotForAssistantLike>(
    ctx,
    CONFIG_SERVICE_KEY,
  )
  return configService?.getSnapshot?.()?.data?.webui?.assistant
}

function readNonEmptyTrimmed(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined
}

function readNonEmptyStringList(
  values: readonly string[] | undefined,
): readonly string[] | undefined {
  return values !== undefined && values.length > 0 ? values : undefined
}

function assertSubmitAttachmentBudget(
  attachments: NonNullable<AgentSubmitMessagePayload['attachments']>,
): void {
  let totalAttachmentBytes = 0
  for (const attachment of attachments) {
    totalAttachmentBytes += attachment.sizeBytes
  }
  if (totalAttachmentBytes > MAX_CHAT_ATTACHMENTS_TOTAL_BYTES) {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: `Attachments exceed the ${String(MAX_CHAT_ATTACHMENTS_TOTAL_BYTES)} byte per-turn budget`,
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }
}

function buildAttachmentContentBlock(
  attachment: NonNullable<AgentSubmitMessagePayload['attachments']>[number],
): SubmitTurnContentBlockLike {
  if (attachment.kind === IMAGE_CONTENT_BLOCK_TYPE) {
    return {
      type: IMAGE_CONTENT_BLOCK_TYPE,
      mimeType: attachment.mimeType,
      ...(attachment.dataBase64 !== undefined ? { dataBase64: attachment.dataBase64 } : {}),
    }
  }
  return {
    type: FILE_CONTENT_BLOCK_TYPE,
    mimeType: attachment.mimeType,
    name: attachment.name,
    ref: `${WEBUI_UPLOAD_REF_PREFIX}${attachment.name}`,
    ...(attachment.textContent !== undefined ? { textContent: attachment.textContent } : {}),
    ...(attachment.dataBase64 !== undefined ? { dataBase64: attachment.dataBase64 } : {}),
  }
}

function validateAndBuildSubmitContent(
  input: AgentSubmitMessagePayload,
): SubmitTurnContentBlockLike[] {
  const attachments = input.attachments ?? []
  assertSubmitAttachmentBudget(attachments)

  const contextBlocks = (input.contextBlocks ?? [])
    .map((block) => block.trim())
    .filter((block) => block.length > 0)
  const hasText = input.text.trim().length > 0
  if (!hasText && attachments.length === 0 && contextBlocks.length === 0) {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: 'Message must include non-empty text, at least one attachment, or a context block',
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }

  const content: SubmitTurnContentBlockLike[] = contextBlocks.map((block) => ({
    type: TEXT_CONTENT_BLOCK_TYPE,
    text: `${WORKSPACE_CONTEXT_OPEN_TAG}\n${block}\n${WORKSPACE_CONTEXT_CLOSE_TAG}`,
  }))
  for (const attachment of attachments) {
    content.push(buildAttachmentContentBlock(attachment))
  }
  if (hasText) {
    content.push({ type: TEXT_CONTENT_BLOCK_TYPE, text: input.text })
  }
  return content
}

function buildOptionalSubmitTurnTuning(
  input: {
    readonly modelId?: string
    readonly systemPrompt?: string
    readonly temperature?: number
    readonly maxOutputTokens?: number
    readonly reasoningEffort?: ControlPlaneReasoningEffort
    readonly maxSteps?: number
    readonly allowedTools?: readonly string[]
    readonly disabledTools?: readonly string[]
    readonly isMemoryEnabled?: boolean
    readonly inboxMode?: ControlPlaneInboxMode
    readonly approvalMode?: ControlPlaneApprovalMode
    readonly executionMode?: ControlPlaneExecutionMode
    readonly workingDirectory?: string
  },
  assistantBaseline: OptionalWebuiAssistantConfigLike | undefined,
  profileId: string,
) {
  // `webui:assistant` already injects `assistantBaseline.systemPrompt` via its registered profile.
  const effectiveSystemPrompt =
    profileId === WEBUI_ASSISTANT_PROFILE_ID
      ? readNonEmptyTrimmed(input.systemPrompt)
      : (readNonEmptyTrimmed(input.systemPrompt) ??
        readNonEmptyTrimmed(assistantBaseline?.systemPrompt))
  const effectiveModelId = input.modelId ?? readNonEmptyTrimmed(assistantBaseline?.modelId)
  const effectiveAllowedTools =
    input.allowedTools ?? readNonEmptyStringList(assistantBaseline?.allowedTools)
  const mergedDisabledTools = [
    ...new Set([...(assistantBaseline?.disabledTools ?? []), ...(input.disabledTools ?? [])]),
  ]
  const effectiveWorkingDirectory = readNonEmptyTrimmed(input.workingDirectory)

  return {
    ...(effectiveModelId !== undefined ? { modelId: effectiveModelId } : {}),
    ...(effectiveSystemPrompt !== undefined ? { systemSections: [effectiveSystemPrompt] } : {}),
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
    ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
    ...(input.maxSteps !== undefined ? { maxSteps: input.maxSteps } : {}),
    ...(effectiveAllowedTools !== undefined ? { allowedTools: effectiveAllowedTools } : {}),
    ...(mergedDisabledTools.length > 0 ? { disabledTools: mergedDisabledTools } : {}),
    ...(input.isMemoryEnabled !== undefined ? { isMemoryEnabled: input.isMemoryEnabled } : {}),
    ...(input.inboxMode !== undefined ? { inboxMode: input.inboxMode } : {}),
    ...(input.approvalMode !== undefined ? { approvalMode: input.approvalMode } : {}),
    ...(input.executionMode !== undefined ? { executionMode: input.executionMode } : {}),
    ...(effectiveWorkingDirectory !== undefined
      ? { workingDirectory: effectiveWorkingDirectory }
      : {}),
  }
}

async function resolveOrCreateWebuiSessionId(
  agent: OptionalAgentServiceLike,
  explicitSessionId: string | undefined,
  principalId: string,
  resolvedUserId: string,
  modelId: string | undefined,
): Promise<string> {
  if (explicitSessionId !== undefined) return explicitSessionId
  const createdSession = await agent.createSession({
    conversationKey: `${WEBUI_PLATFORM_ID}:${principalId}:${String(Date.now())}`,
    platform: WEBUI_PLATFORM_ID,
    botId: WEBUI_BOT_ID,
    channelId: WEBUI_CHANNEL_ID,
    ownerUserId: resolvedUserId,
    modelId,
  })
  return createdSession.id
}

function assertApprovalModeAuthorized(
  approvalMode: ControlPlaneApprovalMode | undefined,
  principalRole: string,
): void {
  if (
    approvalMode === FULL_CONTROL_APPROVAL_MODE &&
    !FULL_CONTROL_ALLOWED_ROLES.has(principalRole)
  ) {
    throw createWebuiError({
      code: WebuiErrorCode.FORBIDDEN,
      message: `approvalMode "${FULL_CONTROL_APPROVAL_MODE}" requires owner or admin role`,
      httpStatus: WebuiHttpStatus.FORBIDDEN,
    })
  }
}

function resolveSubmitProfileId(
  agent: OptionalAgentServiceLike,
  explicitProfileIdInput: string | undefined,
  assistantBaseline: OptionalWebuiAssistantConfigLike | undefined,
): string {
  const explicitProfileId = readNonEmptyTrimmed(explicitProfileIdInput)
  if (explicitProfileId !== undefined) {
    return explicitProfileId
  }
  const hasSuperAgent =
    typeof agent.getProfile === 'function' && agent.getProfile(SUPER_AGENT_PROFILE_ID) !== undefined
  const hasCustomAllowedTools = (assistantBaseline?.allowedTools?.length ?? 0) > 0
  if (hasSuperAgent && !hasCustomAllowedTools) {
    return SUPER_AGENT_PROFILE_ID
  }
  return WEBUI_ASSISTANT_PROFILE_ID
}

function buildWebuiAdminPrincipal(
  resolvedUserId: string,
  principal: { readonly username: string; readonly role: string },
) {
  return {
    userId: resolvedUserId,
    displayName: principal.username,
    role: principal.role,
    isAdmin: true,
  }
}

function buildWebuiFilterContext(
  resolvedUserId: string,
  principalRole: string,
): Readonly<Record<string, unknown>> {
  return {
    platform: WEBUI_PLATFORM_ID,
    scene: FilterScene.WEBUI,
    isDirect: true,
    userId: resolvedUserId,
    principal: { levelId: principalRole },
  }
}

function registerAgentSubmitMessageRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: AGENT_NAMESPACE,
    method: 'submitMessage',
    summary: 'Submit a test console turn to ctx.agent from the WebUI Chat workbench',
    access: RpcAccessLevel.OWNER,
    requiresServices: [AGENT_SERVICE_KEY],
    input: AgentSubmitMessageInputSchema,
    output: AgentSubmitMessageOutputSchema,
    handler: async (input, rpcCtx) => {
      assertApprovalModeAuthorized(input.approvalMode, rpcCtx.principal.role)
      const content = validateAndBuildSubmitContent(input)
      const assistantBaseline = readWebuiAssistantBaseline(deps.ctx)
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
      const profileId = resolveSubmitProfileId(agent, input.profileId, assistantBaseline)
      const tuning = buildOptionalSubmitTurnTuning(input, assistantBaseline, profileId)
      const resolvedUserId = await resolveWebuiOwnerUserId(deps.ctx, rpcCtx.principal)
      const sessionId = await resolveOrCreateWebuiSessionId(
        agent,
        input.sessionId,
        rpcCtx.principal.id,
        resolvedUserId,
        tuning.modelId,
      )
      rpcCtx.signal.throwIfAborted()
      const turnHandle = await agent.submitTurn({
        sessionId,
        content,
        principal: buildWebuiAdminPrincipal(resolvedUserId, rpcCtx.principal),
        profileId,
        ...tuning,
        filterContext: buildWebuiFilterContext(resolvedUserId, rpcCtx.principal.role),
      })
      return {
        sessionId: turnHandle.sessionId,
        turnId: turnHandle.turnId,
        isQueued: turnHandle.queued,
      }
    },
  })
}

function registerAgentGetThreadRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: AGENT_NAMESPACE,
    method: 'getThread',
    summary: 'Load a read-only Agent session thread with cursor-paginated redacted events',
    access: RpcAccessLevel.OBSERVER,
    requiresServices: [AGENT_SERVICE_KEY],
    input: AgentGetThreadInputSchema,
    output: AgentGetThreadOutputSchema,
    handler: async (input) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
      const thread = await agent.getThread(input.sessionId, {
        ...(input.afterSeq !== undefined ? { afterSeq: input.afterSeq } : {}),
        ...(input.beforeSeq !== undefined ? { beforeSeq: input.beforeSeq } : {}),
        ...(input.tail !== undefined ? { isTail: input.tail } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        limit: input.limit,
      })
      if (thread === null) {
        throw createAgentSessionNotFoundError(input.sessionId)
      }
      return {
        session: mapAndRedactAgentSessionSummary(thread.session, deps.redactor),
        events: thread.events.map((eventRecord) =>
          redactAgentEventRecord(eventRecord, deps.redactor),
        ),
        nextCursor: thread.nextCursor,
        ...(thread.prevCursor !== undefined ? { prevCursor: thread.prevCursor } : {}),
      }
    },
  })
}

function mapAndRedactAgentSessionSummary(
  record: Readonly<Record<string, unknown>>,
  redactor: SecretRedactor,
  titleOverride?: string,
): ControlPlaneAgentSessionSummary {
  const summary = mapAgentSessionSummary(record)
  const effectiveTitle = titleOverride ?? summary.title
  if (typeof effectiveTitle !== 'string') {
    return summary
  }
  return {
    ...summary,
    title: redactor.redactString(effectiveTitle),
  }
}

async function resolveSessionTitlesForRows(
  ctx: Context,
  rows: readonly Readonly<Record<string, unknown>>[],
): Promise<ReadonlyMap<string, string> | undefined> {
  if (rows.length === 0) return undefined
  const agent = probeOptionalService<OptionalAgentServiceLike>(ctx, AGENT_SERVICE_KEY)
  if (typeof agent?.resolveSessionTitles !== 'function') return undefined
  return agent.resolveSessionTitles(rows.map((row) => String(row.id ?? '')))
}

function redactAgentEventRecord(
  event: ControlPlaneAgentEventItem,
  redactor: SecretRedactor,
): ControlPlaneAgentEventItem {
  const redactedPayload = redactor.redactValue(event.payload)
  return {
    sessionId: event.sessionId,
    seq: event.seq,
    turnId: event.turnId,
    stepId: event.stepId,
    type: event.type,
    surface: event.surface,
    payload: isPlainRecord(redactedPayload) ? { ...redactedPayload } : {},
    createdAt: event.createdAt,
  }
}

function redactAgentMemoryItem(
  entry: ControlPlaneAgentMemoryItem,
  redactor: SecretRedactor,
): ControlPlaneAgentMemoryItem {
  return {
    id: entry.id,
    namespaceType: entry.namespaceType,
    namespaceId: entry.namespaceId,
    category: entry.category,
    title: redactor.redactString(entry.title),
    content: redactor.redactString(entry.content),
    visibility: entry.visibility,
    confidence: entry.confidence,
    sourceSessionId: entry.sourceSessionId,
    lastRecalledAt: entry.lastRecalledAt,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  }
}

function registerAgentListSessionsRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: AGENT_NAMESPACE,
    method: 'listSessions',
    summary: 'List persisted Agent sessions with cursor pagination via optional ctx.db',
    access: RpcAccessLevel.OBSERVER,
    requiresServices: [DB_SERVICE_KEY],
    input: AgentListSessionsInputSchema,
    output: AgentListSessionsOutputSchema,
    handler: async (input) => {
      const optionalDb = requireOptionalService<OptionalDbForApprovalsLike>(
        deps.ctx,
        DB_SERVICE_KEY,
      )
      return runWithDbUnavailableTranslation(async () => {
        const offset = parseOffsetCursor(input.cursor)
        let builder = optionalDb.kysely.selectFrom(AGENT_SESSIONS_TABLE).selectAll()
        if (input.status !== undefined) {
          builder = builder.where('status', '=', input.status)
        } else if (!input.includeArchived) {
          builder = builder.where('status', '!=', ARCHIVED_SESSION_STATUS)
        }
        if (input.platform !== undefined) builder = builder.where('platform', '=', input.platform)
        if (input.channelId !== undefined) {
          builder = builder.where('channel_id', '=', input.channelId)
        }
        builder = builder.orderBy('updated_at', 'desc').limit(input.limit + PAGINATION_LOOKAHEAD)
        const rows =
          typeof builder.offset === 'function'
            ? await builder.offset(offset).execute()
            : await builder.execute()
        const hasMore = rows.length > input.limit
        const pageRows = hasMore ? rows.slice(0, input.limit) : rows
        const resolvedTitles = await resolveSessionTitlesForRows(deps.ctx, pageRows)
        return {
          items: pageRows.map((row) =>
            mapAndRedactAgentSessionSummary(
              row,
              deps.redactor,
              resolvedTitles?.get(String(row.id ?? '')),
            ),
          ),
          nextCursor: hasMore ? String(offset + pageRows.length) : null,
        }
      }, 'Agent session listing unavailable')
    },
  })
}

function registerAgentCancelTurnRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: AGENT_NAMESPACE,
    method: 'cancelTurn',
    summary: 'Request deterministic cancellation of an active or queued Agent turn',
    access: RpcAccessLevel.OWNER,
    requiresServices: [AGENT_SERVICE_KEY],
    input: AgentCancelTurnInputSchema,
    output: AgentCancelTurnOutputSchema,
    handler: async (input) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
      if (typeof agent.cancelTurn !== 'function') {
        throw createServiceUnavailableError(
          AGENT_SERVICE_KEY,
          'Agent turn cancellation is not active',
        )
      }
      const isCancelled = await agent.cancelTurn(input.turnId, input.reason)
      return { turnId: input.turnId, isCancelled }
    },
  })
}

function registerAgentCancelSessionRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: AGENT_NAMESPACE,
    method: 'cancelSession',
    summary: 'Cancel all active and queued turns plus child subagents on an Agent session',
    access: RpcAccessLevel.OWNER,
    requiresServices: [AGENT_SERVICE_KEY],
    input: AgentCancelSessionInputSchema,
    output: AgentCancelSessionOutputSchema,
    handler: async (input) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
      if (typeof agent.cancelSession !== 'function') {
        throw createServiceUnavailableError(
          AGENT_SERVICE_KEY,
          'Agent session cancellation is not active',
        )
      }
      const isCancelled = await agent.cancelSession(input.sessionId, input.reason)
      return { sessionId: input.sessionId, isCancelled }
    },
  })
}

type AgentSessionMutationMethod = 'archiveSession' | 'unarchiveSession' | 'deleteSession'

function registerAgentSessionLifecycleRpc<TOutput>(
  deps: BuiltinRpcRegistrationDeps,
  spec: {
    readonly method: AgentSessionMutationMethod
    readonly summary: string
    readonly unavailableMessage: string
    readonly output: z.ZodType<TOutput>
    readonly formatOutput: (sessionId: string) => TOutput
  },
): Disposable {
  return deps.registerRpc({
    namespace: AGENT_NAMESPACE,
    method: spec.method,
    summary: spec.summary,
    access: RpcAccessLevel.OWNER,
    requiresServices: [AGENT_SERVICE_KEY],
    input: AgentSessionIdInputSchema,
    output: spec.output,
    handler: async (input) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
      const handler = agent[spec.method]
      if (typeof handler !== 'function') {
        throw createServiceUnavailableError(AGENT_SERVICE_KEY, spec.unavailableMessage)
      }
      await handler.call(agent, input.sessionId)
      return spec.formatOutput(input.sessionId)
    },
  })
}

function registerAgentArchiveSessionRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return registerAgentSessionLifecycleRpc(deps, {
    method: 'archiveSession',
    summary: 'Archive an Agent session after cancelling any active or queued work',
    unavailableMessage: 'Agent session archival is not active',
    output: AgentArchiveSessionOutputSchema,
    formatOutput: (sessionId) => ({ sessionId, isArchived: true }),
  })
}

function registerAgentUnarchiveSessionRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return registerAgentSessionLifecycleRpc(deps, {
    method: 'unarchiveSession',
    summary: 'Restore an archived Agent session back to active status',
    unavailableMessage: 'Agent session unarchival is not active',
    output: AgentUnarchiveSessionOutputSchema,
    formatOutput: (sessionId) => ({ sessionId, isUnarchived: true }),
  })
}

function registerAgentDeleteSessionRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return registerAgentSessionLifecycleRpc(deps, {
    method: 'deleteSession',
    summary: 'Permanently delete an Agent session and its associated events',
    unavailableMessage: 'Agent session deletion is not active',
    output: AgentDeleteSessionOutputSchema,
    formatOutput: (sessionId) => ({ sessionId, isDeleted: true }),
  })
}

function buildExecutePlanTurnTuning(
  profileId: string,
  resolvedTuning: ReturnType<typeof buildOptionalSubmitTurnTuning>,
) {
  return {
    profileId,
    ...(resolvedTuning.temperature !== undefined
      ? { temperature: resolvedTuning.temperature }
      : {}),
    ...(resolvedTuning.maxOutputTokens !== undefined
      ? { maxOutputTokens: resolvedTuning.maxOutputTokens }
      : {}),
    ...(resolvedTuning.reasoningEffort !== undefined
      ? { reasoningEffort: resolvedTuning.reasoningEffort }
      : {}),
    ...(resolvedTuning.maxSteps !== undefined ? { maxSteps: resolvedTuning.maxSteps } : {}),
    ...(resolvedTuning.allowedTools !== undefined
      ? { allowedTools: resolvedTuning.allowedTools }
      : {}),
    ...(resolvedTuning.disabledTools !== undefined
      ? { disabledTools: resolvedTuning.disabledTools }
      : {}),
    ...(resolvedTuning.approvalMode !== undefined
      ? { approvalMode: resolvedTuning.approvalMode }
      : {}),
    ...(resolvedTuning.workingDirectory !== undefined
      ? { workingDirectory: resolvedTuning.workingDirectory }
      : {}),
  }
}

function registerAgentExecutePlanRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: AGENT_NAMESPACE,
    method: 'executePlan',
    summary: 'Atomically approve a submitted plan and launch its execution turn',
    access: RpcAccessLevel.OWNER,
    requiresServices: [AGENT_SERVICE_KEY],
    input: AgentExecutePlanInputSchema,
    output: AgentExecutePlanOutputSchema,
    handler: async (input, rpcCtx) => {
      assertApprovalModeAuthorized(input.approvalMode, rpcCtx.principal.role)
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
      if (typeof agent.executePlan !== 'function') {
        throw createServiceUnavailableError(AGENT_SERVICE_KEY, 'Agent plan execution is not active')
      }
      const assistantBaseline = readWebuiAssistantBaseline(deps.ctx)
      const profileId = resolveSubmitProfileId(agent, undefined, assistantBaseline)
      const resolvedTuning = buildOptionalSubmitTurnTuning(input, assistantBaseline, profileId)
      const resolvedUserId = await resolveWebuiOwnerUserId(deps.ctx, rpcCtx.principal)
      rpcCtx.signal.throwIfAborted()
      const turnHandle = await agent.executePlan({
        sessionId: input.sessionId,
        planId: input.planId,
        caller: buildWebuiAdminPrincipal(resolvedUserId, rpcCtx.principal),
        tuning: buildExecutePlanTurnTuning(profileId, resolvedTuning),
        ...(resolvedTuning.modelId !== undefined ? { modelId: resolvedTuning.modelId } : {}),
        ...(resolvedTuning.systemSections !== undefined
          ? { systemSections: resolvedTuning.systemSections }
          : {}),
        filterContext: buildWebuiFilterContext(resolvedUserId, rpcCtx.principal.role),
      })
      return {
        sessionId: turnHandle.sessionId,
        planId: input.planId,
        turnId: turnHandle.turnId,
        isQueued: turnHandle.queued,
      }
    },
  })
}

function registerAgentForkSessionRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: AGENT_NAMESPACE,
    method: 'forkSession',
    summary: 'Fork an Agent session from its completed-turn history prefix',
    access: RpcAccessLevel.OWNER,
    requiresServices: [AGENT_SERVICE_KEY],
    input: AgentForkSessionInputSchema,
    output: AgentForkSessionOutputSchema,
    handler: async (input) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
      if (typeof agent.forkSession !== 'function' || typeof agent.getSession !== 'function') {
        throw createServiceUnavailableError(
          AGENT_SERVICE_KEY,
          'Agent session forking is not active',
        )
      }
      const sourceRecord = await agent.getSession(input.sessionId)
      if (sourceRecord === null) {
        throw createAgentSessionNotFoundError(input.sessionId)
      }
      const source = mapAgentSessionSummary(sourceRecord)
      const forked = await agent.forkSession(input.sessionId, {
        conversationKey: `${source.conversationKey}${FORK_KEY_SEGMENT}${String(Date.now())}`,
        platform: source.platform,
        botId: source.botId,
        channelId: source.channelId,
        ...(source.threadId !== null ? { threadId: source.threadId } : {}),
        ...(source.ownerUserId !== null ? { ownerUserId: source.ownerUserId } : {}),
        ...(input.upToSeq !== undefined ? { upToSeq: input.upToSeq } : {}),
        ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
      })
      return {
        session: mapAndRedactAgentSessionSummary(forked, deps.redactor),
      }
    },
  })
}

type AgentMemoryMutationInput = z.infer<
  typeof AgentUpdateMemoryCreateSchema | typeof AgentUpdateMemoryPatchSchema
>

function registerAgentListMemoriesRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: AGENT_NAMESPACE,
    method: 'listMemories',
    summary: 'List layered Agent long-term memories via optional ctx.agent.memory probe',
    access: RpcAccessLevel.OBSERVER,
    requiresServices: [AGENT_SERVICE_KEY],
    input: AgentListMemoriesInputSchema,
    output: AgentListMemoriesOutputSchema,
    handler: async (input) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
      const memoryService = agent.memory
      if (typeof memoryService?.list !== 'function') {
        throw createServiceUnavailableError(
          AGENT_SERVICE_KEY,
          'Agent memory subsystem is not active',
        )
      }
      const entries = await memoryService.list({
        ...(input.namespaceType !== undefined ? { namespaceType: input.namespaceType } : {}),
        ...(input.namespaceId !== undefined ? { namespaceId: input.namespaceId } : {}),
        ...(input.category !== undefined ? { category: input.category } : {}),
        allowPrivate: input.allowPrivate ?? false,
        limit: input.limit,
        offset: input.offset,
      })
      return {
        items: entries.map((entry) => redactAgentMemoryItem(entry, deps.redactor)),
      }
    },
  })
}

async function resolveMemoryUpsertPayload(
  memoryService: NonNullable<OptionalAgentServiceLike['memory']>,
  input: AgentMemoryMutationInput,
): Promise<Parameters<NonNullable<OptionalAgentServiceLike['memory']>['upsert']>[0]> {
  if (
    input.namespaceType !== undefined &&
    input.namespaceId !== undefined &&
    input.category !== undefined &&
    input.title !== undefined &&
    input.content !== undefined
  ) {
    return {
      ...(input.id !== undefined ? { id: input.id } : {}),
      namespaceType: input.namespaceType,
      namespaceId: input.namespaceId,
      category: input.category,
      title: input.title,
      content: input.content,
      ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
      ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
      ...(input.sourceSessionId !== undefined ? { sourceSessionId: input.sourceSessionId } : {}),
    }
  }

  if (input.id === undefined || typeof memoryService.get !== 'function') {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message:
        'Creating a memory requires namespaceType, namespaceId, category, title, and content',
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
    })
  }
  const existing = await memoryService.get(input.id)
  if (existing === null) {
    throw createWebuiError({
      code: WebuiErrorCode.NOT_FOUND,
      message: `Agent memory "${input.id}" not found`,
      httpStatus: WebuiHttpStatus.NOT_FOUND,
      details: { memoryId: input.id },
    })
  }

  return {
    id: input.id,
    namespaceType: input.namespaceType ?? existing.namespaceType,
    namespaceId: input.namespaceId ?? existing.namespaceId,
    category: input.category ?? existing.category,
    title: input.title ?? existing.title,
    content: input.content ?? existing.content,
    visibility: input.visibility ?? existing.visibility,
    confidence: input.confidence ?? existing.confidence,
    sourceSessionId:
      input.sourceSessionId !== undefined ? input.sourceSessionId : existing.sourceSessionId,
  }
}

function registerAgentUpdateMemoryRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: AGENT_NAMESPACE,
    method: 'updateMemory',
    summary: 'Create, update, or delete an Agent memory entry via optional ctx.agent.memory',
    access: RpcAccessLevel.OWNER,
    requiresServices: [AGENT_SERVICE_KEY],
    input: AgentUpdateMemoryInputSchema,
    output: AgentUpdateMemoryOutputSchema,
    handler: async (input) => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
      const memoryService = agent.memory
      if (memoryService === undefined || memoryService === null) {
        throw createServiceUnavailableError(
          AGENT_SERVICE_KEY,
          'Agent memory subsystem is not active',
        )
      }
      if (input.delete === true) {
        if (typeof memoryService.delete !== 'function') {
          throw createServiceUnavailableError(
            AGENT_SERVICE_KEY,
            'Agent memory deletion is not active',
          )
        }
        const isDeleted = await memoryService.delete(input.id)
        return { memory: null, isDeleted }
      }
      const payload = await resolveMemoryUpsertPayload(memoryService, input)
      const saved = await memoryService.upsert(payload)
      return { memory: redactAgentMemoryItem(saved, deps.redactor), isDeleted: false }
    },
  })
}

function mapAgentProfileSummary(profile: OptionalAgentProfileLike): ControlPlaneAgentProfileItem {
  return {
    id: profile.id,
    displayName: profile.displayName,
    ...(profile.description !== undefined ? { description: profile.description } : {}),
    isExclusivePersona: profile.isExclusivePersona === true,
  }
}

function registerAgentListProfilesRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: AGENT_NAMESPACE,
    method: 'listProfiles',
    summary: 'List registered declarative Agent source profiles from optional ctx.agent probe',
    access: RpcAccessLevel.OBSERVER,
    requiresServices: [AGENT_SERVICE_KEY],
    input: AgentListProfilesInputSchema,
    output: AgentListProfilesOutputSchema,
    handler: () => {
      const agent = requireOptionalService<OptionalAgentServiceLike>(deps.ctx, AGENT_SERVICE_KEY)
      if (typeof agent.listProfiles !== 'function') {
        return { items: [] }
      }
      return {
        items: agent.listProfiles().map(mapAgentProfileSummary),
      }
    },
  })
}

function buildWebuiAssistantProfileSpec(ctx: Context): OptionalAgentProfileRegistrationLike {
  return {
    id: WEBUI_ASSISTANT_PROFILE_ID,
    displayName: WEBUI_ASSISTANT_DISPLAY_NAME,
    description: WEBUI_ASSISTANT_DESCRIPTION,
    isExclusivePersona: false,
    shouldIncludeRuntimeContext: true,
    shouldAutoRecallMemory: true,
    resolveDefaultModelId: () => readNonEmptyTrimmed(readWebuiAssistantBaseline(ctx)?.modelId),
    resolveSystemSections: () => {
      const systemPrompt = readNonEmptyTrimmed(readWebuiAssistantBaseline(ctx)?.systemPrompt)
      if (systemPrompt === undefined) return []
      return [
        {
          id: WEBUI_ASSISTANT_SYSTEM_SECTION_ID,
          slot: IDENTITY_PROMPT_SLOT,
          content: systemPrompt,
        },
      ]
    },
    resolveToolPolicy: () => {
      const baseline = readWebuiAssistantBaseline(ctx)
      const allowedTools = readNonEmptyStringList(baseline?.allowedTools)
      const disabledTools = readNonEmptyStringList(baseline?.disabledTools)
      return {
        ...(allowedTools !== undefined ? { allowedTools } : {}),
        ...(disabledTools !== undefined ? { disabledTools } : {}),
      }
    },
  }
}

function bindWebuiAssistantProfile(ctx: Context): Disposable {
  let disposeCurrent: Disposable | null = null
  const attachProfile = (agentCandidate: unknown): void => {
    disposeCurrent?.()
    disposeCurrent = null
    const agent = agentCandidate as OptionalAgentServiceLike | undefined
    if (typeof agent?.registerProfile !== 'function') {
      return
    }
    disposeCurrent = agent.registerProfile(buildWebuiAssistantProfileSpec(ctx))
  }

  attachProfile(probeOptionalService<OptionalAgentServiceLike>(ctx, AGENT_SERVICE_KEY))
  const offServiceWatch = ctx.on(INTERNAL_SERVICE_EVENT, (serviceName: unknown, value: unknown) => {
    if (serviceName === AGENT_SERVICE_KEY) {
      attachProfile(value)
    }
  })

  return () => {
    offServiceWatch()
    disposeCurrent?.()
    disposeCurrent = null
  }
}

function registerAgentMemoryRpcs(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  return [registerAgentListMemoriesRpc(deps), registerAgentUpdateMemoryRpc(deps)]
}

/**
 * Register built-in Agent approval (`approvals.list`, `approvals.resolve`) and
 * Agent operations (`agent.*`) RPC methods.
 *
 * @param deps - Shared control plane route dependencies.
 * @returns Array of cleanup {@link Disposable} handles.
 */
export function registerApprovalsRpcRoutes(
  deps: BuiltinRpcRegistrationDeps,
): readonly Disposable[] {
  return [
    bindWebuiAssistantProfile(deps.ctx),
    registerApprovalsListRpc(deps),
    registerApprovalsResolveRpc(deps),
    registerAgentListSessionsRpc(deps),
    registerAgentCancelTurnRpc(deps),
    registerAgentCancelSessionRpc(deps),
    registerAgentArchiveSessionRpc(deps),
    registerAgentUnarchiveSessionRpc(deps),
    registerAgentDeleteSessionRpc(deps),
    registerAgentExecutePlanRpc(deps),
    registerAgentForkSessionRpc(deps),
    ...registerAgentMemoryRpcs(deps),
    registerAgentListProfilesRpc(deps),
    registerAgentSubmitMessageRpc(deps),
    registerAgentGetThreadRpc(deps),
  ]
}
