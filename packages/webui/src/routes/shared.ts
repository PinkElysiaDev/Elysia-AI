/**
 * Shared Zod v4 input/output schemas, constants, and dependency contracts used across
 * built-in control plane RPC route modules (eliminating duplicate definitions per R1).
 */

import {
  type Context,
  type Disposable,
  FiberStatus,
  HotReloadLevel,
  LogLevel,
  type LogRingBuffer,
  type SecretRedactor,
} from '@elysia-ai/kernel'
import { z } from 'zod'
import { RpcAccessLevel, type RpcManifest, type RpcMethodSpec } from '../contracts/rpc.ts'
import {
  type ControlPlaneHealthSnapshot,
  type FilterExplainNode,
  WebuiRole,
} from '../contracts/types.ts'

/** Minimum string length enforced on non-empty identifier and text inputs. */
export const MIN_NON_EMPTY_LENGTH = 1

/** Shared strict empty-object input schema accepted by zero-argument RPC methods. */
export const EmptyInputSchema = z.object({}).strict().prefault({})

/** Shared Zod v4 schema for structured kernel log severity levels. */
export const LogLevelSchema = z.enum([
  LogLevel.TRACE,
  LogLevel.DEBUG,
  LogLevel.INFO,
  LogLevel.WARN,
  LogLevel.ERROR,
  LogLevel.FATAL,
])

/** Shared Zod v4 schema for pure string plugin fiber lifecycle states. */
export const FiberStatusSchema = z.enum([
  FiberStatus.PENDING,
  FiberStatus.LOADING,
  FiberStatus.ACTIVE,
  FiberStatus.FAILED,
  FiberStatus.UNLOADING,
  FiberStatus.DISPOSED,
])

/** Shared Zod v4 output schema for a single redacted log entry. */
export const LogEntryOutputSchema = z
  .object({
    seq: z.number().int().min(0),
    timestamp: z.number(),
    level: LogLevelSchema,
    scope: z.string(),
    message: z.string(),
    fiberId: z.string().optional(),
    plugin: z.string().optional(),
    traceId: z.string().optional(),
    spanId: z.string().optional(),
    sessionId: z.string().optional(),
    turnId: z.string().optional(),
    fields: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

/** Shared Zod v4 output schema for a plugin entry diagnostic object. */
const EntryDiagnosticOutputSchema = z
  .object({
    code: z.string(),
    message: z.string(),
    stack: z.string().optional(),
    missingServices: z.array(z.string()).optional(),
    occurredAt: z.number(),
  })
  .strict()

/** Shared Zod v4 output schema for a single declarative plugin runtime record. */
export const EntryRecordOutputSchema = z
  .object({
    id: z.string(),
    plugin: z.string(),
    group: z.string().optional(),
    enabled: z.boolean(),
    required: z.boolean(),
    whenMatched: z.boolean(),
    status: FiberStatusSchema,
    epoch: z.number().int().min(0),
    reloadCount: z.number().int().min(0),
    diagnostic: EntryDiagnosticOutputSchema.optional(),
    updatedAt: z.number(),
  })
  .strict()

/** Shared Zod v4 output schema for {@link ControlPlaneHealthSnapshot}. */
export const ControlPlaneHealthOutputSchema = z
  .object({
    status: z.enum(['ok', 'degraded', 'shutting_down']),
    serverEpoch: z.string(),
    uptimeMs: z.number().min(0),
    services: z.record(z.string(), z.enum(['active', 'loading', 'unavailable'])),
    fibers: z
      .object({
        active: z.number().int().min(0),
        pending: z.number().int().min(0),
        failed: z.number().int().min(0),
      })
      .strict(),
  })
  .strict()

const RpcManifestEntryOutputSchema = z
  .object({
    namespace: z.string(),
    method: z.string(),
    summary: z.string(),
    access: z.enum([RpcAccessLevel.OWNER, RpcAccessLevel.OBSERVER, RpcAccessLevel.PUBLIC]),
    available: z.boolean(),
    missingServices: z.array(z.string()),
  })
  .strict()

const WebuiSlotOutputSchema = z
  .object({
    pluginId: z.string(),
    slotId: z.string(),
    targetSlot: z.string(),
    title: z.string(),
    order: z.number().optional(),
    assetHash: z.string(),
    kind: z.enum(['schema-widget', 'mcp-app']),
    mcpAppId: z.string().optional(),
  })
  .strict()

const McpAppManifestEntryOutputSchema = z
  .object({
    pluginId: z.string(),
    appId: z.string(),
    title: z.string(),
    entryUrl: z.string(),
    allowedRpcs: z.array(z.string()),
    assetHash: z.string(),
  })
  .strict()

/** Shared Zod v4 output schema for {@link RpcManifest}. */
export const RpcManifestOutputSchema = z
  .object({
    apiVersion: z.literal(1),
    serverEpoch: z.string(),
    clientBuildHash: z.string(),
    principalRole: z.enum([WebuiRole.OWNER, WebuiRole.OBSERVER]),
    methods: z.array(RpcManifestEntryOutputSchema),
    slots: z.array(WebuiSlotOutputSchema),
    mcpApps: z.array(McpAppManifestEntryOutputSchema),
  })
  .strict()

/** Shared Zod v4 output schema for redacted RFC 6902 config patch entries. */
export const RedactedPatchItemOutputSchema = z
  .object({
    op: z.enum(['add', 'remove', 'replace']),
    path: z.string(),
    value: z.unknown().optional(),
  })
  .strict()

/** Shared Zod v4 output schema for enriched JSONC config validation issues. */
export const ConfigValidationIssueOutputSchema = z
  .object({
    code: z.string(),
    filePath: z.string(),
    line: z.number().int().min(1),
    column: z.number().int().min(1),
    jsonPointer: z.string(),
    message: z.string(),
    suggestion: z.string().optional(),
  })
  .strict()

/** Shared Zod v4 output schema for hot-reload classification tiers. */
export const HotReloadLevelOutputSchema = z.enum([
  HotReloadLevel.L0_HOT_READ,
  HotReloadLevel.L1_SUBTREE_RELOAD,
  HotReloadLevel.L2_PROCESS_RESTART,
])

/** Shared Zod v4 output schema for a recursive {@link FilterExplainNode} tree. */
export const FilterExplainNodeOutputSchema: z.ZodType<FilterExplainNode> = z.lazy(() =>
  z
    .object({
      op: z.enum([
        'and',
        'or',
        'not',
        'eq',
        'neq',
        'in',
        'nin',
        'gt',
        'gte',
        'lt',
        'lte',
        'starts_with',
        'contains',
        'glob',
        'is_null',
        'not_null',
        'regex',
      ]),
      matched: z.boolean(),
      field: z
        .enum([
          'platform',
          'botId',
          'guildId',
          'channelId',
          'threadId',
          'userId',
          'platformUid',
          'isDirect',
          'isSelf',
          'isBot',
          'isMentionedSelf',
          'locale',
          'text',
          'principal.level',
          'principal.levelId',
        ])
        .optional(),
      actualValue: z.unknown().optional(),
      expected: z.unknown().optional(),
      isShortCircuited: z.boolean().optional(),
      reason: z.string(),
      children: z.array(FilterExplainNodeOutputSchema).optional(),
    })
    .strict(),
)

/** Shared Zod v4 output schema for an Agent approval item. */
export const ApprovalItemOutputSchema = z
  .object({
    id: z.string(),
    sessionId: z.string(),
    turnId: z.string(),
    toolCallId: z.string(),
    toolName: z.string(),
    normalizedArgs: z.record(z.string(), z.unknown()),
    riskLevel: z.string(),
    requestedByUserId: z.string().nullable(),
    justification: z.string().optional(),
    status: z.string(),
    resolvedByUserId: z.string().nullable(),
    expiresAt: z.number(),
    createdAt: z.number(),
    resolvedAt: z.number().nullable(),
  })
  .strict()

/** Shared Zod v4 output schema for a read-only Agent session summary row. */
export const AgentSessionSummaryOutputSchema = z
  .object({
    id: z.string(),
    conversationKey: z.string(),
    platform: z.string(),
    botId: z.string(),
    channelId: z.string(),
    threadId: z.string().nullable(),
    ownerUserId: z.string().nullable(),
    modelId: z.string(),
    status: z.string(),
    lastSeq: z.number().int().min(0),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .strict()

/** Shared dependencies injected into built-in RPC registration modules. */
export interface BuiltinRpcRegistrationDeps {
  readonly ctx: Context
  readonly registerRpc: <TInput, TOutput>(spec: RpcMethodSpec<TInput, TOutput>) => Disposable
  readonly getHealthSnapshot: () => ControlPlaneHealthSnapshot
  readonly getManifest: (role: WebuiRole) => RpcManifest
  readonly logBuffer: LogRingBuffer | undefined
  readonly redactor: SecretRedactor
  readonly backupDir: string | undefined
}
