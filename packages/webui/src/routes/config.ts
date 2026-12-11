/**
 * Built-in configuration, secret management, plugin control, permission matrix hookup,
 * and Filter Studio RPC methods (`config.*`, `secrets.*`, `plugins.*`, `filters.*`, `permissions.*`).
 *
 * Enforces strict secret masking on every outgoing payload, literal `***` mask overwrite
 * rejection on `rawJsonc` and `edits`, comment-preserving atomic write-back, optimistic
 * revision locking (`409 CONFIG_CONFLICT`), and zero hard dependency on `ctx.db` or `ctx.filters`.
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  applyJsoncEdits,
  ConfigErrorCode,
  ConfigParseError,
  type ConfigValidationIssue,
  collectChangedJsonPaths,
  computeConfigDiff,
  computeContentHash,
  type Disposable,
  ElysiaError,
  ElysiaRootConfigSchema,
  type EntryRuntimeRecord,
  ErrorDomain,
  FiberStatus,
  isPlainRecord,
  isSecretConfigPath,
  isSensitiveFieldName,
  type JsoncPatchOp,
  type JsonPath,
  locateOffset,
  type ParsedJsoncDocument,
  parseExactSecretReference,
  parseJsoncDocument,
  resolveConfigSecrets,
  StaleWriteError,
  toJsonPointer,
  validateConfigDocument,
} from '@elysia-ai/kernel'
import { z } from 'zod'
import { RpcAccessLevel } from '../contracts/rpc.ts'
import {
  type ControlPlaneChannelRule,
  type ControlPlaneConfigRevision,
  type ControlPlaneFilterValidationIssue,
  type ControlPlanePluginDryRunResult,
  type ControlPlaneRedactedPatchItem,
  type ControlPlaneRuleScopeType,
  type FilterAst,
  type FilterEvalInput,
  type FilterExplainNode,
  type FilterExplainResponse,
  type FilterField,
  WebuiErrorCode,
} from '../contracts/types.ts'
import {
  createServiceUnavailableError,
  createWebuiError,
  isPathInsideDirectory,
  probeOptionalService,
  requireOptionalService,
  WebuiHttpStatus,
} from '../webui-errors.ts'
import { registerPermissionsRpcRoutes } from './permissions.ts'
import {
  addScopedTargetValidationIssue,
  type BuiltinRpcRegistrationDeps,
  ChannelRuleOutputSchema,
  ConfigMaskedOutputSchema,
  ConfigValidationIssueOutputSchema,
  EmptyInputSchema,
  EntryRecordOutputSchema,
  enrichStaleWriteError,
  FilterAstSchema,
  FilterExplainNodeOutputSchema,
  HotReloadLevelOutputSchema,
  MIN_NON_EMPTY_LENGTH,
  RedactedPatchItemOutputSchema,
  RuleScopeTypeSchema,
} from './shared.ts'

const DEFAULT_REVISIONS_LIMIT = 30
const MAX_REVISIONS_LIMIT = 200
const MAX_RETRY_FAILED_ENTRIES = 500
const CONFIG_SCHEMA_VERSION = '1'
const BACKUP_FILE_PREFIX = 'elysia.config.'
const BACKUP_FILE_SUFFIX = '.json'
const LEGACY_BACKUP_FILE_SUFFIX = '.bak'
const DEFAULT_CONFIG_FILENAME = 'elysia.config.json'
const MICROSECONDS_PER_MILLISECOND = 1_000
const LITERAL_MASK_VALUE = '***'
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_INTERNAL_ERROR = 500
const DEFAULT_FILTER_MAX_DEPTH = 16
const DEFAULT_FILTER_MAX_NODES = 1_024
const DEFAULT_FILTER_MAX_SET_SIZE = 50_000
const MAX_REGEX_PATTERN_LENGTH = 256
const MAX_REGEX_QUANTIFIER_BOUND = 1_000
const MAX_REGEX_GROUP_DEPTH = 16
const DECIMAL_RADIX = 10
const ROOT_AST_PATH = '$'
const FIRST_LINE_COLUMN = 1
const INLINE_PLACEHOLDER_PATTERN = /\$\{(secret|env):([A-Za-z0-9._-]+)\}/g
const INLINE_MASKED_URL_PATTERN = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/@\s]*:\*\*\*@/
const INLINE_MASKED_BEARER_PATTERN = /\bBearer\s+\*\*\*/i

const FILTER_FIELD_TYPES: Readonly<Record<FilterField, 'string' | 'number' | 'boolean'>> = {
  platform: 'string',
  botId: 'string',
  guildId: 'string',
  channelId: 'string',
  threadId: 'string',
  userId: 'string',
  platformUid: 'string',
  isDirect: 'boolean',
  isSelf: 'boolean',
  isBot: 'boolean',
  isMentionedSelf: 'boolean',
  locale: 'string',
  text: 'string',
  'principal.level': 'number',
  'principal.levelId': 'string',
}
const VALID_FILTER_FIELD_SET: ReadonlySet<string> = new Set(Object.keys(FILTER_FIELD_TYPES))
const PREDICATE_OPS_REQUIRING_FIELD: ReadonlySet<string> = new Set([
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
])
const NUMERIC_COMPARE_OPS: ReadonlySet<string> = new Set(['gt', 'gte', 'lt', 'lte'])
const STRING_MATCH_OPS: ReadonlySet<string> = new Set(['starts_with', 'contains', 'glob', 'regex'])

const ConfigGetSchemasOutputSchema = z
  .object({
    rootSchema: z.record(z.string(), z.unknown()),
    schemaVersion: z.string(),
  })
  .strict()

const ConfigValidateInputSchema = z.object({ rawJsonc: z.string() }).strict()

const ConfigValidateOutputSchema = z
  .object({
    ok: z.boolean(),
    issues: z.array(ConfigValidationIssueOutputSchema),
  })
  .strict()

const JsoncPatchOpSchema = z
  .object({
    path: z.array(z.union([z.string(), z.number().int().min(0)])),
    value: z.unknown(),
  })
  .strict()

const ConfigPatchEditsInputSchema = z
  .object({
    expectedRev: z.number().int().min(1),
    summary: z.string().min(MIN_NON_EMPTY_LENGTH),
    edits: z.array(JsoncPatchOpSchema).min(MIN_NON_EMPTY_LENGTH),
    dryRun: z.boolean().optional(),
    allowThreeWayMerge: z.boolean().optional(),
  })
  .strict()

const ConfigPatchRawJsoncInputSchema = z
  .object({
    expectedRev: z.number().int().min(1),
    summary: z.string().min(MIN_NON_EMPTY_LENGTH),
    rawJsonc: z.string().min(MIN_NON_EMPTY_LENGTH),
    dryRun: z.boolean().optional(),
    allowThreeWayMerge: z.boolean().optional(),
  })
  .strict()

const ConfigPatchInputSchema = z.union([
  ConfigPatchEditsInputSchema,
  ConfigPatchRawJsoncInputSchema,
])

const ConfigPatchOutputSchema = z
  .object({
    rev: z.number().int().min(1),
    snapshotHash: z.string(),
    level: HotReloadLevelOutputSchema,
    restartRequired: z.boolean(),
    changedPointers: z.array(z.string()),
    affectedEntryIds: z.array(z.string()),
    redactedPatch: z.array(RedactedPatchItemOutputSchema),
    reconciledAt: z.number(),
  })
  .strict()

const ConfigRevisionsInputSchema = z
  .object({
    limit: z.number().int().min(1).max(MAX_REVISIONS_LIMIT).default(DEFAULT_REVISIONS_LIMIT),
  })
  .strict()
  .prefault({})

const ConfigRevisionOutputSchema = z
  .object({
    rev: z.number().int().min(0),
    actor: z.string(),
    summary: z.string(),
    patch: z.array(RedactedPatchItemOutputSchema),
    snapshotHash: z.string(),
    createdAt: z.number(),
    source: z.enum(['db', 'backup']),
  })
  .strict()

const ConfigRevisionsOutputSchema = z
  .object({
    items: z.array(ConfigRevisionOutputSchema),
    source: z.enum(['db', 'backup']),
    isDbAvailable: z.boolean(),
  })
  .strict()

const ConfigRollbackInputSchema = z
  .object({
    expectedRev: z.number().int().min(1),
    backupFilename: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    targetRev: z.number().int().min(1).optional(),
    targetSnapshotHash: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    summary: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()
  .refine(
    (input) =>
      input.backupFilename !== undefined ||
      input.targetRev !== undefined ||
      input.targetSnapshotHash !== undefined,
    {
      message: 'One of backupFilename, targetRev, or targetSnapshotHash must be provided',
    },
  )

const ConfigRollbackOutputSchema = ConfigPatchOutputSchema.extend({
  restoredFrom: z.string(),
}).strict()

const SecretsListKeysOutputSchema = z.object({ keys: z.array(z.string()) }).strict()

const SecretsSetKeyInputSchema = z
  .object({
    key: z.string().min(MIN_NON_EMPTY_LENGTH),
    value: z.string().min(MIN_NON_EMPTY_LENGTH),
  })
  .strict()

const SecretsSetKeyOutputSchema = z.object({ ok: z.literal(true), key: z.string() }).strict()

const SecretsDeleteKeyInputSchema = z.object({ key: z.string().min(MIN_NON_EMPTY_LENGTH) }).strict()

const SecretsDeleteKeyOutputSchema = z.object({ isDeleted: z.boolean(), key: z.string() }).strict()

const PluginsToggleInputSchema = z
  .object({
    id: z.string().min(MIN_NON_EMPTY_LENGTH),
    enabled: z.boolean(),
  })
  .strict()

const PluginsToggleOutputSchema = z
  .object({
    id: z.string(),
    enabled: z.boolean(),
    record: EntryRecordOutputSchema.nullable(),
  })
  .strict()

const PluginsReloadInputSchema = z.object({ id: z.string().min(MIN_NON_EMPTY_LENGTH) }).strict()

const PluginsReloadOutputSchema = z.object({ record: EntryRecordOutputSchema }).strict()

const PluginsRetryFailedInputSchema = z
  .object({
    id: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()
  .prefault({})

const PluginsRetryFailedOutputSchema = z
  .object({
    attempted: z.array(z.string()),
    succeeded: z.array(EntryRecordOutputSchema),
    failed: z.array(
      z
        .object({
          id: z.string(),
          message: z.string(),
        })
        .strict(),
    ),
  })
  .strict()

const FiltersExplainInputSchema = z
  .object({
    ast: z.record(z.string(), z.unknown()),
    input: z.record(z.string(), z.unknown()).default(() => ({})),
  })
  .strict()

const FiltersExplainOutputSchema = z
  .object({
    matched: z.boolean(),
    elapsedUs: z.number().min(0),
    tree: FilterExplainNodeOutputSchema,
  })
  .strict()

const FilterValidationIssueOutputSchema = z
  .object({
    path: z.string(),
    code: z.string(),
    message: z.string(),
  })
  .strict()

const FiltersValidateInputSchema = z.object({ ast: z.unknown() }).strict()

const FiltersValidateOutputSchema = z
  .object({
    valid: z.boolean(),
    nodeCount: z.number().int().min(1).optional(),
    ast: FilterAstSchema.optional(),
    issues: z.array(FilterValidationIssueOutputSchema),
  })
  .strict()

const FiltersListChannelRulesInputSchema = z
  .object({
    scopeType: RuleScopeTypeSchema.optional(),
    scopeId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    pluginId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()
  .prefault({})

const FiltersListChannelRulesOutputSchema = z
  .object({
    items: z.array(ChannelRuleOutputSchema),
  })
  .strict()

const FiltersSaveChannelRuleInputSchema = z
  .object({
    scopeType: RuleScopeTypeSchema,
    scopeId: z.string().min(MIN_NON_EMPTY_LENGTH),
    pluginId: z.string().min(MIN_NON_EMPTY_LENGTH),
    enabled: z.boolean(),
    filter: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .strict()
  .superRefine((value, issueCtx) => {
    addScopedTargetValidationIssue(value, issueCtx)
  })

const FiltersSaveChannelRuleOutputSchema = z.object({ rule: ChannelRuleOutputSchema }).strict()

const FiltersDeleteChannelRuleInputSchema = z
  .object({
    scopeType: RuleScopeTypeSchema,
    scopeId: z.string().min(MIN_NON_EMPTY_LENGTH),
    pluginId: z.string().min(MIN_NON_EMPTY_LENGTH),
  })
  .strict()

const FiltersDeleteChannelRuleOutputSchema = z
  .object({
    isDeleted: z.boolean(),
    scopeType: RuleScopeTypeSchema,
    scopeId: z.string(),
    pluginId: z.string(),
  })
  .strict()

const FiltersDryRunPluginInputSchema = z
  .object({
    pluginId: z.string().min(MIN_NON_EMPTY_LENGTH),
    staticAst: z.record(z.string(), z.unknown()).nullable().optional(),
    input: z.record(z.string(), z.unknown()).default(() => ({})),
  })
  .strict()

const FiltersDryRunPluginOutputSchema = z
  .object({
    matched: z.boolean(),
    staticExplain: FilterExplainNodeOutputSchema.nullable(),
    matchedDynamicRule: ChannelRuleOutputSchema.nullable(),
    dynamicExplain: FilterExplainNodeOutputSchema.nullable(),
    reason: z.string(),
  })
  .strict()

interface ConfigRevisionsQueryBuilderLike {
  selectAll(): ConfigRevisionsQueryBuilderLike
  orderBy(column: string, direction: 'asc' | 'desc'): ConfigRevisionsQueryBuilderLike
  limit(limit: number): ConfigRevisionsQueryBuilderLike
  execute(): Promise<readonly Readonly<Record<string, unknown>>[]>
}

interface OptionalDbForRevisionsLike {
  readonly kysely: {
    selectFrom(table: string): ConfigRevisionsQueryBuilderLike
  }
}

interface OptionalFilterValidationOutcomeLike {
  readonly valid: boolean
  readonly ast?: FilterAst
  readonly nodeCount?: number
  readonly issues?: readonly ControlPlaneFilterValidationIssue[]
}

interface OptionalFilterServiceLike {
  explain(ast: FilterAst, input: FilterEvalInput): FilterExplainNode
  validate?(raw: unknown): OptionalFilterValidationOutcomeLike
  listChannelRules?(query?: {
    readonly scopeType?: ControlPlaneRuleScopeType
    readonly scopeId?: string
    readonly pluginId?: string
  }): Promise<readonly ControlPlaneChannelRule[]>
  setChannelRule?(input: {
    readonly scopeType: ControlPlaneRuleScopeType
    readonly scopeId: string
    readonly pluginId: string
    readonly enabled: boolean
    readonly filter?: FilterAst | null
    readonly updatedBy: string
  }): Promise<ControlPlaneChannelRule>
  deleteChannelRule?(
    scopeType: ControlPlaneRuleScopeType,
    scopeId: string,
    pluginId: string,
  ): Promise<boolean>
  dryRunPlugin?(
    pluginId: string,
    staticAst: FilterAst | null,
    input: FilterEvalInput,
  ): Promise<ControlPlanePluginDryRunResult>
}

interface CstNodeLike {
  readonly type: string
  readonly offset: number
  readonly value?: unknown
  readonly children?: readonly CstNodeLike[]
}

interface MaskedSecretDescriptorLike {
  readonly masked: true
  readonly source: 'secret' | 'env' | 'plaintext'
  readonly ref?: string
  readonly value: string
}

interface RawJsoncAuditState {
  readonly filePath: string
  readonly lineStartOffsets: readonly number[]
  readonly maskedData: unknown
  readonly diskValue: unknown
  readonly restoreEdits: JsoncPatchOp[]
  readonly issues: ConfigValidationIssue[]
}

interface OfflineFilterLimits {
  readonly allowRegex: boolean
  readonly maxDepth: number
  readonly maxNodes: number
  readonly maxSetSize: number
}

interface RegexGroupSummary {
  readonly isNullable: boolean
  readonly hasQuantifier: boolean
  readonly hasVariableQuantifier: boolean
  readonly hasAmbiguousAlternation: boolean
  readonly firstIsWildcard: boolean
  readonly firstChars: ReadonlySet<string>
}

interface ParsedBraceQuantifier {
  readonly isRepeating: boolean
  readonly isVariable: boolean
  readonly isOptional: boolean
  readonly nextCursor: number
}

function isBackupRevisionFilename(filename: string): boolean {
  if (filename.startsWith(BACKUP_FILE_PREFIX) && filename.endsWith(BACKUP_FILE_SUFFIX)) {
    return true
  }
  return filename.endsWith(LEGACY_BACKUP_FILE_SUFFIX)
}

function parseRedactedPatchJson(rawJson: unknown): readonly ControlPlaneRedactedPatchItem[] {
  if (typeof rawJson !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(rawJson)
    return Array.isArray(parsed) ? (parsed as readonly ControlPlaneRedactedPatchItem[]) : []
  } catch {
    return []
  }
}

async function queryDbConfigRevisions(
  db: OptionalDbForRevisionsLike,
  limit: number,
): Promise<readonly ControlPlaneConfigRevision[]> {
  const rows = await db.kysely
    .selectFrom('config_revisions')
    .selectAll()
    .orderBy('rev', 'desc')
    .limit(limit)
    .execute()

  return rows.map((row) => ({
    rev: typeof row.rev === 'number' ? row.rev : 0,
    actor: typeof row.actor === 'string' ? row.actor : 'unknown',
    summary: typeof row.summary === 'string' ? row.summary : '',
    patch: parseRedactedPatchJson(row.patch_json),
    snapshotHash: typeof row.snapshot_hash === 'string' ? row.snapshot_hash : '',
    createdAt: typeof row.created_at === 'number' ? row.created_at : 0,
    source: 'db' as const,
  }))
}

async function listLocalBackupRevisions(
  backupDir: string | undefined,
  limit: number,
): Promise<readonly ControlPlaneConfigRevision[]> {
  if (backupDir === undefined) return []
  try {
    const names = (await readdir(backupDir))
      .filter(isBackupRevisionFilename)
      .sort()
      .reverse()
      .slice(0, limit)

    const items: ControlPlaneConfigRevision[] = []
    for (const [index, filename] of names.entries()) {
      const fullPath = path.join(backupDir, filename)
      const [fileStat, rawContent] = await Promise.all([stat(fullPath), readFile(fullPath, 'utf8')])
      items.push({
        rev: names.length - index,
        actor: 'local:backup',
        summary: filename,
        patch: [],
        snapshotHash: computeContentHash(rawContent),
        createdAt: Math.floor(fileStat.mtimeMs),
        source: 'backup',
      })
    }
    return items
  } catch {
    return []
  }
}

function isSensitiveConfigPath(segments: JsonPath): boolean {
  if (isSecretConfigPath(segments)) return true
  return segments.some((segment) => typeof segment === 'string' && isSensitiveFieldName(segment))
}

function readValueAtJsonPath(root: unknown, segments: JsonPath): unknown {
  let cursor: unknown = root
  for (const segment of segments) {
    if (cursor === null || typeof cursor !== 'object') return undefined
    if (Array.isArray(cursor)) {
      cursor = typeof segment === 'number' ? cursor[segment] : undefined
      continue
    }
    cursor = (cursor as Readonly<Record<string, unknown>>)[String(segment)]
  }
  return cursor
}

function isMaskedSecretDescriptor(value: unknown): value is MaskedSecretDescriptorLike {
  if (!isPlainRecord(value)) return false
  return (
    value.masked === true &&
    value.value === LITERAL_MASK_VALUE &&
    (value.source === 'secret' || value.source === 'env' || value.source === 'plaintext')
  )
}

function maskInlinePlaceholders(raw: string): string {
  return raw.replace(INLINE_PLACEHOLDER_PATTERN, LITERAL_MASK_VALUE)
}

function hasMaskedInlineCredential(value: string): boolean {
  return INLINE_MASKED_URL_PATTERN.test(value) || INLINE_MASKED_BEARER_PATTERN.test(value)
}

function pushMaskOverwriteIssue(
  state: RawJsoncAuditState,
  segments: JsonPath,
  offset: number,
  message: string,
): void {
  const position = locateOffset(state.lineStartOffsets, offset)
  state.issues.push({
    code: ConfigErrorCode.VALIDATION_FAILED,
    filePath: state.filePath,
    line: position.line,
    column: position.column,
    jsonPointer: toJsonPointer(segments),
    message,
    suggestion: `请保留原有 "${'$'}{secret:...}" 或 "${'$'}{env:...}" 占位符，或通过 secrets/setKey 单独更新密钥。`,
  })
}

function inspectRawJsoncStringNode(
  node: CstNodeLike,
  segments: JsonPath,
  state: RawJsoncAuditState,
): void {
  const value = typeof node.value === 'string' ? node.value : ''
  if (parseExactSecretReference(value) !== undefined) return

  const maskedBaseline = readValueAtJsonPath(state.maskedData, segments)
  const isSecretPath = isSensitiveConfigPath(segments) || isMaskedSecretDescriptor(maskedBaseline)
  if (isSecretPath && value.trim() === LITERAL_MASK_VALUE) {
    pushMaskOverwriteIssue(
      state,
      segments,
      node.offset,
      `禁止使用脱敏掩码 "***" 覆写敏感路径 "${toJsonPointer(segments)}"`,
    )
    return
  }

  if (!value.includes(LITERAL_MASK_VALUE)) return
  const diskOriginal = readValueAtJsonPath(state.diskValue, segments)
  INLINE_PLACEHOLDER_PATTERN.lastIndex = 0
  if (
    typeof diskOriginal === 'string' &&
    INLINE_PLACEHOLDER_PATTERN.test(diskOriginal) &&
    maskInlinePlaceholders(diskOriginal) === value
  ) {
    INLINE_PLACEHOLDER_PATTERN.lastIndex = 0
    state.restoreEdits.push({ path: segments, value: diskOriginal })
    return
  }
  INLINE_PLACEHOLDER_PATTERN.lastIndex = 0

  if (hasMaskedInlineCredential(value)) {
    pushMaskOverwriteIssue(
      state,
      segments,
      node.offset,
      `禁止使用脱敏凭证掩码 "***" 覆写字段 "${toJsonPointer(segments)}"`,
    )
  }
}

function inspectRawJsoncObjectNode(
  node: CstNodeLike,
  segments: JsonPath,
  state: RawJsoncAuditState,
): void {
  const candidateRecord: Record<string, unknown> = {}
  for (const propertyNode of node.children ?? []) {
    const keyNode = propertyNode.children?.[0]
    const valueNode = propertyNode.children?.[1]
    if (!keyNode || !valueNode || typeof keyNode.value !== 'string') continue
    candidateRecord[keyNode.value] = valueNode.value
  }
  if (isMaskedSecretDescriptor(candidateRecord)) {
    if (
      (candidateRecord.source === 'secret' || candidateRecord.source === 'env') &&
      typeof candidateRecord.ref === 'string' &&
      candidateRecord.ref.length > 0
    ) {
      state.restoreEdits.push({
        path: segments,
        value: `\${${candidateRecord.source}:${candidateRecord.ref}}`,
      })
      return
    }
    pushMaskOverwriteIssue(
      state,
      segments,
      node.offset,
      `敏感路径 "${toJsonPointer(segments)}" 包含不可写回的脱敏对象`,
    )
    return
  }

  for (const propertyNode of node.children ?? []) {
    const keyNode = propertyNode.children?.[0]
    const valueNode = propertyNode.children?.[1]
    if (!keyNode || !valueNode || typeof keyNode.value !== 'string') continue
    auditRawJsoncCstNode(valueNode, [...segments, keyNode.value], state)
  }
}

function auditRawJsoncCstNode(
  node: CstNodeLike,
  segments: JsonPath,
  state: RawJsoncAuditState,
): void {
  if (node.type === 'string') {
    inspectRawJsoncStringNode(node, segments, state)
    return
  }
  if (node.type === 'object') {
    inspectRawJsoncObjectNode(node, segments, state)
    return
  }
  if (node.type === 'array') {
    for (const [index, childNode] of (node.children ?? []).entries()) {
      auditRawJsoncCstNode(childNode, [...segments, index], state)
    }
  }
}

const MAX_EDIT_AUDIT_DEPTH = 32

function pushEditMaskOverwriteIssue(segments: JsonPath, issues: ConfigValidationIssue[]): void {
  const pointer = toJsonPointer(segments)
  issues.push({
    code: ConfigErrorCode.VALIDATION_FAILED,
    filePath: DEFAULT_CONFIG_FILENAME,
    line: FIRST_LINE_COLUMN,
    column: FIRST_LINE_COLUMN,
    jsonPointer: pointer,
    message: `禁止使用脱敏掩码 "***" 覆写敏感路径 "${pointer}"`,
    suggestion: `请保留原有 "${'$'}{secret:...}" 占位符，或调用 secrets/setKey 更新密钥。`,
  })
}

function collectMaskedEditIssues(
  value: unknown,
  segments: JsonPath,
  maskedBaseline: unknown,
  issues: ConfigValidationIssue[],
  depth = 0,
): void {
  if (depth > MAX_EDIT_AUDIT_DEPTH) return
  const isSecretTarget = isSensitiveConfigPath(segments) || isMaskedSecretDescriptor(maskedBaseline)

  if (typeof value === 'string') {
    if (parseExactSecretReference(value) !== undefined) return
    if (
      (isSecretTarget && value.trim() === LITERAL_MASK_VALUE) ||
      hasMaskedInlineCredential(value)
    ) {
      pushEditMaskOverwriteIssue(segments, issues)
    }
    return
  }
  if (isMaskedSecretDescriptor(value)) {
    pushEditMaskOverwriteIssue(segments, issues)
    return
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const childBaseline = Array.isArray(maskedBaseline) ? maskedBaseline[index] : undefined
      collectMaskedEditIssues(item, [...segments, index], childBaseline, issues, depth + 1)
    }
    return
  }
  if (!isPlainRecord(value)) return
  for (const [key, child] of Object.entries(value)) {
    const childBaseline = isPlainRecord(maskedBaseline) ? maskedBaseline[key] : undefined
    collectMaskedEditIssues(child, [...segments, key], childBaseline, issues, depth + 1)
  }
}

function assertNoMaskedSecretEdits(edits: readonly JsoncPatchOp[], maskedData: unknown): void {
  const issues: ConfigValidationIssue[] = []
  for (const edit of edits) {
    const baseline = readValueAtJsonPath(maskedData, edit.path)
    collectMaskedEditIssues(edit.value, edit.path, baseline, issues)
  }
  if (issues.length > 0) {
    throw new ConfigParseError({
      code: ConfigErrorCode.VALIDATION_FAILED,
      message: issues.map((issue) => issue.message).join('; '),
      issues,
    })
  }
}

async function resolveVerifiedDiskConfig(
  deps: BuiltinRpcRegistrationDeps,
  expectedHash: string,
): Promise<{ readonly configPath: string; readonly diskText: string } | null> {
  const probeIssues = deps.ctx.config.validate('').issues
  const probeFilePath = probeIssues[0]?.filePath
  const candidates: string[] = []
  if (typeof probeFilePath === 'string' && probeFilePath.length > 0) {
    candidates.push(probeFilePath)
  }
  if (deps.backupDir !== undefined) {
    candidates.push(path.resolve(deps.backupDir, '../../..', DEFAULT_CONFIG_FILENAME))
  }

  for (const candidatePath of candidates) {
    try {
      const diskText = await readFile(candidatePath, 'utf8')
      if (computeContentHash(diskText) === expectedHash) {
        return { configPath: candidatePath, diskText }
      }
      throw new StaleWriteError({
        expectedRev: deps.ctx.config.getSnapshot().rev,
        currentRev: deps.ctx.config.getSnapshot().rev,
        conflictPointers: ['/'],
      })
    } catch (error: unknown) {
      if (error instanceof StaleWriteError) throw error
    }
  }
  return null
}

function throwSecretValidationFailure(issues: readonly ConfigValidationIssue[]): never {
  const primary = issues[0]
  if (primary?.code === ConfigErrorCode.SECRET_NOT_FOUND) {
    throw new ElysiaError({
      code: ConfigErrorCode.SECRET_NOT_FOUND,
      domain: ErrorDomain.CONFIG,
      message: primary.message,
      httpStatus: HTTP_STATUS_INTERNAL_ERROR,
      retryable: false,
      details: { issues },
    })
  }
  if (primary?.code === ConfigErrorCode.SECRET_PLAINTEXT) {
    throw new ElysiaError({
      code: ConfigErrorCode.SECRET_PLAINTEXT,
      domain: ErrorDomain.CONFIG,
      message: primary.message,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      retryable: false,
      details: { issues },
    })
  }
  throw new ConfigParseError({
    code:
      primary?.code === ConfigErrorCode.SYNTAX_ERROR
        ? ConfigErrorCode.SYNTAX_ERROR
        : ConfigErrorCode.VALIDATION_FAILED,
    message: issues.map((issue) => issue.message).join('; '),
    issues,
  })
}

function buildFallbackDiffEdits(
  baselineParsed: ParsedJsoncDocument,
  nextParsed: ParsedJsoncDocument,
): readonly JsoncPatchOp[] {
  const changedPaths = collectChangedJsonPaths(baselineParsed.value, nextParsed.value)
  return changedPaths.map((segments) => ({
    path: segments,
    value: readValueAtJsonPath(nextParsed.value, segments),
  }))
}

function parseAndAuditRawJsonc(
  rawJsonc: string,
  filePath: string,
  maskedData: unknown,
  diskValue: unknown,
): string {
  const parsedRaw = parseJsoncDocument(rawJsonc, filePath)
  if (parsedRaw.syntaxIssues.length > 0 || parsedRaw.rootNode === undefined) {
    throw new ConfigParseError({
      code: ConfigErrorCode.SYNTAX_ERROR,
      message: parsedRaw.syntaxIssues.map((issue) => issue.message).join('; ') || 'Invalid JSONC',
      issues: parsedRaw.syntaxIssues,
    })
  }
  const auditState: RawJsoncAuditState = {
    filePath,
    lineStartOffsets: parsedRaw.lineStartOffsets,
    maskedData,
    diskValue,
    restoreEdits: [],
    issues: [],
  }
  auditRawJsoncCstNode(parsedRaw.rootNode as unknown as CstNodeLike, [], auditState)
  if (auditState.issues.length > 0) {
    throw new ConfigParseError({
      code: ConfigErrorCode.VALIDATION_FAILED,
      message: auditState.issues.map((issue) => issue.message).join('; '),
      issues: auditState.issues,
    })
  }
  return auditState.restoreEdits.length > 0
    ? applyJsoncEdits(rawJsonc, auditState.restoreEdits)
    : rawJsonc
}

function validateAndDiffRawJsonc(
  deps: BuiltinRpcRegistrationDeps,
  effectiveRawJsonc: string,
  filePath: string,
  previousData: ReturnType<BuiltinRpcRegistrationDeps['ctx']['config']['getSnapshot']>['data'],
) {
  const validatedDoc = validateConfigDocument(effectiveRawJsonc, { filePath })
  if (!validatedDoc.ok) {
    throw new ConfigParseError({
      code:
        validatedDoc.issues[0]?.code === ConfigErrorCode.SYNTAX_ERROR
          ? ConfigErrorCode.SYNTAX_ERROR
          : ConfigErrorCode.VALIDATION_FAILED,
      message: validatedDoc.issues.map((issue) => issue.message).join('; '),
      issues: validatedDoc.issues,
    })
  }

  const secretCheck = deps.ctx.config.validate(effectiveRawJsonc)
  if (!secretCheck.ok) {
    throwSecretValidationFailure(secretCheck.issues)
  }

  const resolvedNext = resolveConfigSecrets(validatedDoc.config, {
    getSecret: (key) => deps.ctx.config.getSecret(key),
    isStrictSecrets: false,
    filePath,
  })
  return computeConfigDiff(previousData, resolvedNext.resolvedConfig)
}

async function applyRawJsoncPatch(
  deps: BuiltinRpcRegistrationDeps,
  input: z.infer<typeof ConfigPatchRawJsoncInputSchema>,
  actor: string,
): Promise<z.infer<typeof ConfigPatchOutputSchema>> {
  const previousSnapshot = deps.ctx.config.getSnapshot()
  if (input.expectedRev !== previousSnapshot.rev) {
    throw enrichStaleWriteError(
      new StaleWriteError({
        expectedRev: input.expectedRev,
        currentRev: previousSnapshot.rev,
        conflictPointers: ['/'],
      }),
      deps,
    )
  }

  const maskedSnapshot = deps.ctx.config.getMaskedSnapshot()
  const diskConfig = await resolveVerifiedDiskConfig(deps, previousSnapshot.snapshotHash)
  const filePath = diskConfig?.configPath ?? DEFAULT_CONFIG_FILENAME
  const diskParsed =
    diskConfig !== null ? parseJsoncDocument(diskConfig.diskText, filePath) : undefined
  const effectiveRawJsonc = parseAndAuditRawJsonc(
    input.rawJsonc,
    filePath,
    maskedSnapshot.data,
    diskParsed?.value,
  )

  // Unify rawJsonc writes under the kernel ConfigService writeMutex so edits and rawJsonc never race.
  if (typeof deps.ctx.config.replaceRawJsonc === 'function') {
    const outcome = await deps.ctx.config.replaceRawJsonc({
      expectedRev: input.expectedRev,
      rawJsonc: effectiveRawJsonc,
      actor,
      summary: input.summary,
      dryRun: input.dryRun,
    })
    return {
      ...outcome,
      changedPointers: [...outcome.changedPointers],
      affectedEntryIds: [...outcome.affectedEntryIds],
      redactedPatch: [...outcome.redactedPatch],
    }
  }

  const diff = validateAndDiffRawJsonc(deps, effectiveRawJsonc, filePath, previousSnapshot.data)
  if (input.dryRun === true) {
    return {
      rev: previousSnapshot.rev + 1,
      snapshotHash: computeContentHash(effectiveRawJsonc),
      level: diff.level,
      restartRequired: diff.restartRequired,
      changedPointers: [...diff.changedPointers],
      affectedEntryIds: [...diff.affectedEntryIds],
      redactedPatch: [...diff.redactedPatch],
      reconciledAt: Date.now(),
    }
  }

  const edits = buildFallbackDiffEdits(
    parseJsoncDocument(maskedSnapshot.rawJsonc, filePath),
    parseJsoncDocument(effectiveRawJsonc, filePath),
  )
  const outcome = await deps.ctx.config.patch({
    expectedRev: input.expectedRev,
    actor,
    summary: input.summary,
    edits,
    dryRun: input.dryRun,
    allowThreeWayMerge: input.allowThreeWayMerge,
  })
  return {
    ...outcome,
    changedPointers: [...outcome.changedPointers],
    affectedEntryIds: [...outcome.affectedEntryIds],
    redactedPatch: [...outcome.redactedPatch],
  }
}

function readOfflineFilterLimits(deps: BuiltinRpcRegistrationDeps): OfflineFilterLimits {
  const configured = deps.ctx.config.getSnapshot().data.runtime.filters
  return {
    allowRegex: configured?.allowRegex ?? true,
    maxDepth: configured?.maxDepth ?? DEFAULT_FILTER_MAX_DEPTH,
    maxNodes: configured?.maxNodes ?? DEFAULT_FILTER_MAX_NODES,
    maxSetSize: configured?.maxSetSize ?? DEFAULT_FILTER_MAX_SET_SIZE,
  }
}

function parseBraceMaxBound(rawMax: string | undefined, min: number): number {
  if (rawMax === undefined) return min
  if (rawMax.length === 0) return Number.POSITIVE_INFINITY
  if (!/^\d+$/.test(rawMax)) return -1
  return Number.parseInt(rawMax, DECIMAL_RADIX)
}

function parseBraceQuantifierBounds(
  pattern: string,
  start: number,
): { readonly min: number; readonly max: number; readonly nextCursor: number } {
  const closeIdx = pattern.indexOf('}', start + 1)
  if (closeIdx < 0) throw new Error('Unclosed brace quantifier')
  const parts = pattern.slice(start + 1, closeIdx).split(',')
  if (parts.length > 2) throw new Error('Malformed brace quantifier')
  const [rawMin, rawMax] = parts
  if (!rawMin || !/^\d+$/.test(rawMin)) throw new Error('Malformed brace quantifier')

  const min = Number.parseInt(rawMin, DECIMAL_RADIX)
  const max = parseBraceMaxBound(rawMax, min)
  if (max < min) throw new Error('Invalid quantifier bounds')
  const exceedsMax =
    min > MAX_REGEX_QUANTIFIER_BOUND || (Number.isFinite(max) && max > MAX_REGEX_QUANTIFIER_BOUND)
  if (exceedsMax) {
    throw new Error(`Quantifier bound exceeds maximum ${String(MAX_REGEX_QUANTIFIER_BOUND)}`)
  }
  return { min, max, nextCursor: closeIdx + 1 }
}

function parseRegexQuantifierAt(pattern: string, start: number): ParsedBraceQuantifier | null {
  const ch = pattern[start]
  let bounds: { readonly min: number; readonly max: number; readonly nextCursor: number }
  if (ch === '*') {
    bounds = { min: 0, max: Number.POSITIVE_INFINITY, nextCursor: start + 1 }
  } else if (ch === '+') {
    bounds = { min: 1, max: Number.POSITIVE_INFINITY, nextCursor: start + 1 }
  } else if (ch === '?') {
    bounds = { min: 0, max: 1, nextCursor: start + 1 }
  } else if (ch === '{') {
    bounds = parseBraceQuantifierBounds(pattern, start)
  } else {
    return null
  }
  const nextCursor = pattern[bounds.nextCursor] === '?' ? bounds.nextCursor + 1 : bounds.nextCursor
  return {
    isRepeating: !Number.isFinite(bounds.max) || bounds.max > 1,
    isVariable: bounds.min !== bounds.max,
    isOptional: bounds.min === 0,
    nextCursor,
  }
}

function skipRegexCharClass(pattern: string, start: number): number {
  let cursor = start + 1
  if (pattern[cursor] === '^') cursor += 1
  while (cursor < pattern.length) {
    const ch = pattern[cursor]
    if (ch === '\\') {
      cursor += 2
      continue
    }
    cursor += 1
    if (ch === ']') return cursor
  }
  throw new Error('Unclosed character class in regular expression')
}

function advanceGroupHeader(pattern: string, start: number): number {
  if (pattern[start] !== '?') return start
  const next = pattern[start + 1]
  if (next === ':') return start + 2
  if (next === '=' || next === '!') {
    throw new Error('Lookahead assertions are forbidden in linear regex mode')
  }
  if (next === '<') {
    const third = pattern[start + 2]
    if (third === '=' || third === '!') {
      throw new Error('Lookbehind assertions are forbidden in linear regex mode')
    }
    const nameEnd = pattern.indexOf('>', start + 2)
    if (nameEnd < 0) throw new Error('Unterminated named capture group')
    return nameEnd + 1
  }
  throw new Error(`Unsupported group construct "(?${next ?? ''}"`)
}

function hasOverlappingRegexBranches(branches: readonly RegexGroupSummary[]): boolean {
  for (const [leftIndex, left] of branches.entries()) {
    for (const right of branches.slice(leftIndex + 1)) {
      if (left.firstIsWildcard || right.firstIsWildcard) return true
      for (const ch of left.firstChars) {
        if (right.firstChars.has(ch)) return true
      }
    }
  }
  return false
}

function mergeFirstChars(
  target: Set<string>,
  source: ReadonlySet<string>,
  isIgnoreCase: boolean,
): void {
  for (const ch of source) {
    target.add(isIgnoreCase ? ch.toLowerCase() : ch)
  }
}

interface OfflineRegexParserState {
  readonly pattern: string
  readonly isIgnoreCase: boolean
  cursor: number
  groupDepth: number
}

function makeRegexAtomSummary(
  firstChars: readonly string[],
  firstIsWildcard: boolean,
  isIgnoreCase: boolean,
  isNullable = false,
): RegexGroupSummary {
  return {
    isNullable,
    hasQuantifier: false,
    hasVariableQuantifier: false,
    hasAmbiguousAlternation: false,
    firstIsWildcard,
    firstChars: new Set(firstChars.map((ch) => (isIgnoreCase ? ch.toLowerCase() : ch))),
  }
}

function parseRegexEscapeAtom(state: OfflineRegexParserState): RegexGroupSummary {
  state.cursor += 1
  const escaped = state.pattern[state.cursor]
  if (escaped === undefined) throw new Error('Trailing backslash')
  if ((escaped >= '1' && escaped <= '9') || escaped === 'k') {
    throw new Error('Backreferences are forbidden in linear regex mode')
  }
  state.cursor += 1
  const isAssertion = escaped === 'b' || escaped === 'B'
  const isClassShorthand = 'dDwWsS'.includes(escaped)
  return makeRegexAtomSummary(
    isAssertion || isClassShorthand ? [] : [escaped],
    isClassShorthand,
    state.isIgnoreCase,
    isAssertion,
  )
}

function parseRegexAtom(state: OfflineRegexParserState): RegexGroupSummary {
  const ch = state.pattern[state.cursor]
  if (ch === '(') {
    state.cursor = advanceGroupHeader(state.pattern, state.cursor + 1)
    state.groupDepth += 1
    if (state.groupDepth > MAX_REGEX_GROUP_DEPTH) {
      throw new Error(`Group nesting depth exceeds limit ${String(MAX_REGEX_GROUP_DEPTH)}`)
    }
    const groupSummary = parseRegexDisjunction(state)
    if (state.pattern[state.cursor] !== ')') throw new Error('Unclosed group in regular expression')
    state.cursor += 1
    state.groupDepth -= 1
    return groupSummary
  }
  if (ch === '[') {
    state.cursor = skipRegexCharClass(state.pattern, state.cursor)
    return makeRegexAtomSummary([], true, state.isIgnoreCase)
  }
  if (ch === '\\') return parseRegexEscapeAtom(state)
  if (ch === '^' || ch === '$') {
    state.cursor += 1
    return makeRegexAtomSummary([], false, state.isIgnoreCase, true)
  }
  state.cursor += 1
  return ch === '.'
    ? makeRegexAtomSummary([], true, state.isIgnoreCase)
    : makeRegexAtomSummary(ch ? [ch] : [], false, state.isIgnoreCase)
}

function assertSafeRegexRepetition(
  atom: RegexGroupSummary,
  quant: ParsedBraceQuantifier | null,
): void {
  if (!quant?.isRepeating) return
  if (atom.isNullable) {
    throw new Error('Quantifier over nullable sub-expression can cause catastrophic backtracking')
  }
  if (atom.hasQuantifier) {
    throw new Error('Nested quantifier detected inside repetition (ReDoS risk)')
  }
  if (atom.hasAmbiguousAlternation) {
    throw new Error('Overlapping alternation inside repetition can cause exponential backtracking')
  }
}

function parseRegexSequence(state: OfflineRegexParserState): RegexGroupSummary {
  let isNullable = true
  let hasQuantifier = false
  let hasVariableQuantifier = false
  let hasAmbiguousAlternation = false
  let firstIsWildcard = false
  const firstChars = new Set<string>()
  let prevWasVariable = false

  while (
    state.cursor < state.pattern.length &&
    state.pattern[state.cursor] !== '|' &&
    state.pattern[state.cursor] !== ')'
  ) {
    const atom = parseRegexAtom(state)
    const quant = parseRegexQuantifierAt(state.pattern, state.cursor)
    if (quant !== null) state.cursor = quant.nextCursor
    assertSafeRegexRepetition(atom, quant)
    const termHasVariable = atom.hasVariableQuantifier || quant?.isVariable === true
    if (prevWasVariable && termHasVariable) {
      throw new Error('Adjacent variable quantifiers can cause superlinear backtracking')
    }
    if (isNullable) {
      firstIsWildcard = firstIsWildcard || atom.firstIsWildcard
      mergeFirstChars(firstChars, atom.firstChars, state.isIgnoreCase)
    }
    isNullable = isNullable && (atom.isNullable || quant?.isOptional === true)
    hasQuantifier = hasQuantifier || atom.hasQuantifier || quant !== null
    hasVariableQuantifier = hasVariableQuantifier || termHasVariable
    hasAmbiguousAlternation = hasAmbiguousAlternation || atom.hasAmbiguousAlternation
    prevWasVariable = termHasVariable
  }
  return {
    isNullable,
    hasQuantifier,
    hasVariableQuantifier,
    hasAmbiguousAlternation,
    firstIsWildcard,
    firstChars,
  }
}

function parseRegexDisjunction(state: OfflineRegexParserState): RegexGroupSummary {
  const branches: RegexGroupSummary[] = [parseRegexSequence(state)]
  while (state.pattern[state.cursor] === '|') {
    state.cursor += 1
    branches.push(parseRegexSequence(state))
  }
  const isNullable = branches.some((branch) => branch.isNullable)
  const firstChars = new Set<string>()
  let firstIsWildcard = false
  for (const branch of branches) {
    firstIsWildcard = firstIsWildcard || branch.firstIsWildcard
    mergeFirstChars(firstChars, branch.firstChars, state.isIgnoreCase)
  }
  const isAmbiguous = branches.length > 1 && (isNullable || hasOverlappingRegexBranches(branches))
  return {
    isNullable,
    hasQuantifier: branches.some((branch) => branch.hasQuantifier),
    hasVariableQuantifier:
      branches.some((branch) => branch.hasVariableQuantifier) ||
      (branches.length > 1 && isNullable),
    hasAmbiguousAlternation:
      isAmbiguous || branches.some((branch) => branch.hasAmbiguousAlternation),
    firstIsWildcard,
    firstChars,
  }
}

function analyzeRegexSafetyOffline(
  pattern: string,
  flags: '' | 'i',
): { readonly isSafe: true } | { readonly isSafe: false; readonly reason: string } {
  if (pattern.length === 0 || pattern.length > MAX_REGEX_PATTERN_LENGTH) {
    return {
      isSafe: false,
      reason: `Regex pattern length must be between 1 and ${String(MAX_REGEX_PATTERN_LENGTH)}`,
    }
  }
  try {
    new RegExp(pattern, flags)
  } catch (error: unknown) {
    return {
      isSafe: false,
      reason: error instanceof Error ? error.message : 'Invalid regular expression syntax',
    }
  }
  const state: OfflineRegexParserState = {
    pattern,
    isIgnoreCase: flags === 'i',
    cursor: 0,
    groupDepth: 0,
  }
  try {
    parseRegexDisjunction(state)
    return { isSafe: true }
  } catch (error: unknown) {
    return {
      isSafe: false,
      reason: error instanceof Error ? error.message : 'Unsafe regular expression',
    }
  }
}

function formatAstChildPath(parentPath: string, key: string | number): string {
  if (typeof key === 'number') return `${parentPath}[${String(key)}]`
  return parentPath === ROOT_AST_PATH ? key : `${parentPath}.${key}`
}

function inspectOfflineAstComplexity(
  raw: unknown,
  astPath: string,
  depth: number,
  limits: OfflineFilterLimits,
  state: { count: number; readonly issues: ControlPlaneFilterValidationIssue[] },
): void {
  if (depth > limits.maxDepth) {
    state.issues.push({
      path: astPath,
      code: 'FILTER_COMPLEXITY_EXCEEDED',
      message: `Filter AST depth exceeds maximum ${String(limits.maxDepth)}`,
    })
    return
  }
  state.count += 1
  if (state.count > limits.maxNodes) {
    state.issues.push({
      path: astPath,
      code: 'FILTER_COMPLEXITY_EXCEEDED',
      message: `Filter AST node count exceeds maximum ${String(limits.maxNodes)}`,
    })
    return
  }
  if (!isPlainRecord(raw) || typeof raw.op !== 'string') return

  if ((raw.op === 'and' || raw.op === 'or') && Array.isArray(raw.children)) {
    for (const [idx, child] of raw.children.entries()) {
      inspectOfflineAstComplexity(
        child,
        formatAstChildPath(astPath, `children[${String(idx)}]`),
        depth + 1,
        limits,
        state,
      )
    }
    return
  }
  if (raw.op === 'not' && raw.child !== undefined) {
    inspectOfflineAstComplexity(
      raw.child,
      formatAstChildPath(astPath, 'child'),
      depth + 1,
      limits,
      state,
    )
    return
  }
  if (
    PREDICATE_OPS_REQUIRING_FIELD.has(raw.op) &&
    typeof raw.field === 'string' &&
    !VALID_FILTER_FIELD_SET.has(raw.field)
  ) {
    state.issues.push({
      path: formatAstChildPath(astPath, 'field'),
      code: 'FILTER_UNKNOWN_FIELD',
      message: `Unknown filter field "${raw.field}"`,
    })
  }
  if (
    (raw.op === 'in' || raw.op === 'nin') &&
    Array.isArray(raw.values) &&
    raw.values.length > limits.maxSetSize
  ) {
    state.issues.push({
      path: formatAstChildPath(astPath, 'values'),
      code: 'FILTER_COMPLEXITY_EXCEEDED',
      message: `Filter "${raw.op}" set size ${String(raw.values.length)} exceeds maximum ${String(limits.maxSetSize)}`,
    })
  }
}

function validateOfflineSetSemantics(
  field: FilterField,
  values: readonly (string | number)[],
  expectedKind: 'string' | 'number' | 'boolean',
  astPath: string,
  issues: ControlPlaneFilterValidationIssue[],
): void {
  if (expectedKind === 'boolean') {
    issues.push({
      path: formatAstChildPath(astPath, 'field'),
      code: 'FILTER_TYPE_MISMATCH',
      message: `Set operator cannot be used with boolean field "${field}"`,
    })
    return
  }
  for (const [idx, item] of values.entries()) {
    if (typeof item !== expectedKind) {
      issues.push({
        path: formatAstChildPath(astPath, `values[${String(idx)}]`),
        code: 'FILTER_TYPE_MISMATCH',
        message: `Field "${field}" requires ${expectedKind} set entries, received ${typeof item}`,
      })
      return
    }
  }
}

function validateOfflineRegexSemantics(
  pattern: string,
  flags: '' | 'i' | undefined,
  astPath: string,
  limits: OfflineFilterLimits,
  issues: ControlPlaneFilterValidationIssue[],
): void {
  if (!limits.allowRegex) {
    issues.push({
      path: formatAstChildPath(astPath, 'pattern'),
      code: 'FILTER_UNSAFE_REGEX',
      message: 'Regular expression operator is disabled by runtime.filters.allowRegex=false',
    })
    return
  }
  const safety = analyzeRegexSafetyOffline(pattern, flags ?? '')
  if (!safety.isSafe) {
    issues.push({
      path: formatAstChildPath(astPath, 'pattern'),
      code: 'FILTER_UNSAFE_REGEX',
      message: safety.reason,
    })
  }
}

function validateOfflineAstSemantics(
  node: FilterAst,
  astPath: string,
  limits: OfflineFilterLimits,
  issues: ControlPlaneFilterValidationIssue[],
): void {
  if (node.op === 'and' || node.op === 'or') {
    for (const [idx, child] of node.children.entries()) {
      validateOfflineAstSemantics(
        child,
        formatAstChildPath(astPath, `children[${String(idx)}]`),
        limits,
        issues,
      )
    }
    return
  }
  if (node.op === 'not') {
    validateOfflineAstSemantics(node.child, formatAstChildPath(astPath, 'child'), limits, issues)
    return
  }
  const expectedKind = FILTER_FIELD_TYPES[node.field]
  if ((node.op === 'eq' || node.op === 'neq') && typeof node.value !== expectedKind) {
    issues.push({
      path: formatAstChildPath(astPath, 'value'),
      code: 'FILTER_TYPE_MISMATCH',
      message: `Field "${node.field}" requires a ${expectedKind} value, received ${typeof node.value}`,
    })
    return
  }
  if (node.op === 'in' || node.op === 'nin') {
    validateOfflineSetSemantics(node.field, node.values, expectedKind, astPath, issues)
    return
  }
  if (NUMERIC_COMPARE_OPS.has(node.op) && expectedKind !== 'number') {
    issues.push({
      path: formatAstChildPath(astPath, 'field'),
      code: 'FILTER_TYPE_MISMATCH',
      message: `Numeric operator "${node.op}" cannot be used with ${expectedKind} field "${node.field}"`,
    })
    return
  }
  if (STRING_MATCH_OPS.has(node.op) && expectedKind !== 'string') {
    issues.push({
      path: formatAstChildPath(astPath, 'field'),
      code: 'FILTER_TYPE_MISMATCH',
      message: `String operator "${node.op}" cannot be used with ${expectedKind} field "${node.field}"`,
    })
    return
  }
  if (node.op === 'regex') {
    validateOfflineRegexSemantics(node.pattern, node.flags, astPath, limits, issues)
  }
}

function validateFilterAstOffline(
  raw: unknown,
  limits: OfflineFilterLimits,
): z.infer<typeof FiltersValidateOutputSchema> {
  const inspectState = { count: 0, issues: [] as ControlPlaneFilterValidationIssue[] }
  inspectOfflineAstComplexity(raw, ROOT_AST_PATH, 1, limits, inspectState)
  if (inspectState.issues.length > 0) {
    return { valid: false, issues: inspectState.issues }
  }
  const parsed = FilterAstSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      valid: false,
      issues: parsed.error.issues.map((issue) => ({
        path:
          issue.path.length === 0
            ? ROOT_AST_PATH
            : issue.path.map((segment) => String(segment)).join('.'),
        code: 'FILTER_SYNTAX_ERROR',
        message: issue.message,
      })),
    }
  }
  const semanticIssues: ControlPlaneFilterValidationIssue[] = []
  validateOfflineAstSemantics(parsed.data, ROOT_AST_PATH, limits, semanticIssues)
  if (semanticIssues.length > 0) {
    return { valid: false, issues: semanticIssues }
  }
  return { valid: true, ast: parsed.data, nodeCount: inspectState.count, issues: [] }
}

let cachedRootConfigJsonSchema: Readonly<Record<string, unknown>> | null = null

function getCachedRootConfigJsonSchema(): Readonly<Record<string, unknown>> {
  if (cachedRootConfigJsonSchema === null) {
    cachedRootConfigJsonSchema = z.toJSONSchema(ElysiaRootConfigSchema, {
      unrepresentable: 'any',
    }) as Readonly<Record<string, unknown>>
  }
  return cachedRootConfigJsonSchema
}

async function readConfinedBackupFile(
  backupDir: string,
  filename: string,
): Promise<{ readonly restoredFrom: string; readonly rawJsonc: string }> {
  const isUnsafeName =
    filename !== path.basename(filename) ||
    filename.includes('/') ||
    filename.includes('\\') ||
    !isBackupRevisionFilename(filename)
  if (isUnsafeName) {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: `Invalid config backup filename "${filename}"`,
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
      details: { backupFilename: filename },
    })
  }
  const candidatePath = path.resolve(backupDir, filename)
  if (!isPathInsideDirectory(candidatePath, backupDir)) {
    throw createWebuiError({
      code: WebuiErrorCode.RPC_INVALID_INPUT,
      message: `Config backup path "${filename}" escapes backup directory`,
      httpStatus: WebuiHttpStatus.BAD_REQUEST,
      details: { backupFilename: filename },
    })
  }
  try {
    const rawJsonc = await readFile(candidatePath, 'utf8')
    return { restoredFrom: filename, rawJsonc }
  } catch {
    throw createWebuiError({
      code: WebuiErrorCode.NOT_FOUND,
      message: `Config backup "${filename}" was not found`,
      httpStatus: WebuiHttpStatus.NOT_FOUND,
      details: { backupFilename: filename },
    })
  }
}

async function findLocalBackupByHash(
  backupDir: string,
  targetHash: string,
): Promise<{ readonly restoredFrom: string; readonly rawJsonc: string } | null> {
  let names: string[]
  try {
    names = (await readdir(backupDir)).filter(isBackupRevisionFilename).sort().reverse()
  } catch {
    return null
  }
  for (const filename of names) {
    const fullPath = path.resolve(backupDir, filename)
    if (!isPathInsideDirectory(fullPath, backupDir)) continue
    try {
      const rawJsonc = await readFile(fullPath, 'utf8')
      if (computeContentHash(rawJsonc) === targetHash) {
        return { restoredFrom: filename, rawJsonc }
      }
    } catch {
      // Skip unreadable candidate backup file and continue searching.
    }
  }
  return null
}

async function resolveRollbackTargetBackup(
  deps: BuiltinRpcRegistrationDeps,
  input: z.infer<typeof ConfigRollbackInputSchema>,
): Promise<{ readonly restoredFrom: string; readonly rawJsonc: string }> {
  if (deps.backupDir === undefined) {
    throw createWebuiError({
      code: WebuiErrorCode.NOT_FOUND,
      message: 'No local config backup directory is configured for rollback',
      httpStatus: WebuiHttpStatus.NOT_FOUND,
    })
  }
  if (input.backupFilename !== undefined) {
    return readConfinedBackupFile(deps.backupDir, input.backupFilename)
  }
  if (input.targetSnapshotHash !== undefined) {
    const matched = await findLocalBackupByHash(deps.backupDir, input.targetSnapshotHash)
    if (matched !== null) return matched
    throw createWebuiError({
      code: WebuiErrorCode.NOT_FOUND,
      message: `No local config backup matched snapshotHash "${input.targetSnapshotHash}"`,
      httpStatus: WebuiHttpStatus.NOT_FOUND,
      details: { targetSnapshotHash: input.targetSnapshotHash },
    })
  }
  const targetRev = input.targetRev
  if (targetRev !== undefined) {
    const optionalDb = probeOptionalService<OptionalDbForRevisionsLike>(deps.ctx, 'db')
    if (optionalDb !== undefined) {
      try {
        const dbRevisions = await queryDbConfigRevisions(optionalDb, MAX_REVISIONS_LIMIT)
        const dbMatch = dbRevisions.find((row) => row.rev === targetRev)
        if (dbMatch !== undefined && dbMatch.snapshotHash.length > 0) {
          const matched = await findLocalBackupByHash(deps.backupDir, dbMatch.snapshotHash)
          if (matched !== null) return matched
        }
      } catch {
        // Fall through to local backup revision index when DB lookup is unavailable.
      }
    }
    const localRevisions = await listLocalBackupRevisions(deps.backupDir, MAX_REVISIONS_LIMIT)
    const localMatch = localRevisions.find((item) => item.rev === targetRev)
    if (localMatch !== undefined) {
      return readConfinedBackupFile(deps.backupDir, localMatch.summary)
    }
  }
  throw createWebuiError({
    code: WebuiErrorCode.NOT_FOUND,
    message: `Config backup for targetRev ${String(targetRev ?? 'unknown')} was not found`,
    httpStatus: WebuiHttpStatus.NOT_FOUND,
    details: { targetRev },
  })
}

async function executeConfigPatch(
  deps: BuiltinRpcRegistrationDeps,
  input: z.infer<typeof ConfigPatchInputSchema>,
  actor: string,
  forceDryRun: boolean,
): Promise<z.infer<typeof ConfigPatchOutputSchema>> {
  const effectiveDryRun = forceDryRun ? true : input.dryRun
  try {
    if ('rawJsonc' in input) {
      return await applyRawJsoncPatch(deps, { ...input, dryRun: effectiveDryRun }, actor)
    }
    assertNoMaskedSecretEdits(input.edits, deps.ctx.config.getMaskedSnapshot().data)
    const outcome = await deps.ctx.config.patch({
      expectedRev: input.expectedRev,
      actor,
      summary: input.summary,
      edits: input.edits,
      dryRun: effectiveDryRun,
      allowThreeWayMerge: input.allowThreeWayMerge,
    })
    return {
      ...outcome,
      changedPointers: [...outcome.changedPointers],
      affectedEntryIds: [...outcome.affectedEntryIds],
      redactedPatch: [...outcome.redactedPatch],
    }
  } catch (error: unknown) {
    if (error instanceof StaleWriteError) throw enrichStaleWriteError(error, deps)
    throw error
  }
}

function registerConfigReadRpcs(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  return [
    deps.registerRpc({
      namespace: 'config',
      method: 'getMasked',
      summary: 'Read fully secret-masked configuration snapshot and registered secret key names',
      access: RpcAccessLevel.OBSERVER,
      input: EmptyInputSchema,
      output: ConfigMaskedOutputSchema,
      handler: () => {
        const snapshot = deps.ctx.config.getMaskedSnapshot()
        return {
          rev: snapshot.rev,
          snapshotHash: snapshot.snapshotHash,
          rawJsonc: snapshot.rawJsonc,
          data: { ...snapshot.data },
          secretKeys: [...deps.ctx.config.listSecretKeys()],
        }
      },
    }),
    deps.registerRpc({
      namespace: 'config',
      method: 'getSchemas',
      summary: 'Export Zod v4 JSON Schema for elysia.config.json validation and form rendering',
      access: RpcAccessLevel.OBSERVER,
      input: EmptyInputSchema,
      output: ConfigGetSchemasOutputSchema,
      handler: () => ({
        rootSchema: { ...getCachedRootConfigJsonSchema() },
        schemaVersion: CONFIG_SCHEMA_VERSION,
      }),
    }),
    deps.registerRpc({
      namespace: 'config',
      method: 'validate',
      summary: 'Validate raw JSONC text without mutating disk or live runtime state',
      access: RpcAccessLevel.OBSERVER,
      input: ConfigValidateInputSchema,
      output: ConfigValidateOutputSchema,
      handler: (input) => {
        const result = deps.ctx.config.validate(input.rawJsonc)
        return { ok: result.ok, issues: [...result.issues] }
      },
    }),
    deps.registerRpc({
      namespace: 'config',
      method: 'previewPatch',
      summary:
        'Dry-run preview L0/L1/L2 reload impact for config edits or rawJsonc without writing',
      access: RpcAccessLevel.OBSERVER,
      input: ConfigPatchInputSchema,
      output: ConfigPatchOutputSchema,
      handler: (input, rpcCtx) =>
        executeConfigPatch(deps, input, `webui:${rpcCtx.principal.username}`, true),
    }),
  ]
}

function registerConfigPatchRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'config',
    method: 'patch',
    summary:
      'Apply optimistic-locked comment-preserving config edits or rawJsonc source (409 on conflict)',
    access: RpcAccessLevel.OWNER,
    input: ConfigPatchInputSchema,
    output: ConfigPatchOutputSchema,
    handler: (input, rpcCtx) =>
      executeConfigPatch(deps, input, `webui:${rpcCtx.principal.username}`, false),
  })
}

function registerConfigRollbackRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'config',
    method: 'rollback',
    summary: 'Atomically restore elysia.config.json from a verified local backup snapshot',
    access: RpcAccessLevel.OWNER,
    input: ConfigRollbackInputSchema,
    output: ConfigRollbackOutputSchema,
    handler: async (input, rpcCtx) => {
      const target = await resolveRollbackTargetBackup(deps, input)
      const actor = `webui:${rpcCtx.principal.username}`
      const summary = input.summary ?? `Rollback configuration to ${target.restoredFrom}`
      try {
        if (typeof deps.ctx.config.replaceRawJsonc === 'function') {
          const outcome = await deps.ctx.config.replaceRawJsonc({
            expectedRev: input.expectedRev,
            rawJsonc: target.rawJsonc,
            actor,
            summary,
          })
          return {
            ...outcome,
            changedPointers: [...outcome.changedPointers],
            affectedEntryIds: [...outcome.affectedEntryIds],
            redactedPatch: [...outcome.redactedPatch],
            restoredFrom: target.restoredFrom,
          }
        }
        const maskedSnapshot = deps.ctx.config.getMaskedSnapshot()
        const edits = buildFallbackDiffEdits(
          parseJsoncDocument(maskedSnapshot.rawJsonc, DEFAULT_CONFIG_FILENAME),
          parseJsoncDocument(target.rawJsonc, DEFAULT_CONFIG_FILENAME),
        )
        const outcome = await deps.ctx.config.patch({
          expectedRev: input.expectedRev,
          actor,
          summary,
          edits,
        })
        return {
          ...outcome,
          changedPointers: [...outcome.changedPointers],
          affectedEntryIds: [...outcome.affectedEntryIds],
          redactedPatch: [...outcome.redactedPatch],
          restoredFrom: target.restoredFrom,
        }
      } catch (error: unknown) {
        if (error instanceof StaleWriteError) throw enrichStaleWriteError(error, deps)
        throw error
      }
    },
  })
}

function registerConfigRevisionsRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'config',
    method: 'revisions',
    summary: 'List recent config revisions from DB with graceful fallback to local backups',
    access: RpcAccessLevel.OBSERVER,
    input: ConfigRevisionsInputSchema,
    output: ConfigRevisionsOutputSchema,
    handler: async (input) => {
      const optionalDb = probeOptionalService<OptionalDbForRevisionsLike>(deps.ctx, 'db')
      if (optionalDb !== undefined) {
        try {
          const items = await queryDbConfigRevisions(optionalDb, input.limit)
          return { items: [...items], source: 'db' as const, isDbAvailable: true }
        } catch {
          // DB may be mid-reload or faulty; fall back to local rolling backups.
        }
      }
      const items = await listLocalBackupRevisions(deps.backupDir, input.limit)
      return { items: [...items], source: 'backup' as const, isDbAvailable: false }
    },
  })
}

function registerSecretsRpcs(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  return [
    deps.registerRpc({
      namespace: 'secrets',
      method: 'listKeys',
      summary: 'List registered secret key names without ever exposing plaintext values',
      access: RpcAccessLevel.OBSERVER,
      input: EmptyInputSchema,
      output: SecretsListKeysOutputSchema,
      handler: () => ({ keys: [...deps.ctx.config.listSecretKeys()] }),
    }),
    deps.registerRpc({
      namespace: 'secrets',
      method: 'setKey',
      summary: 'Write or overwrite a managed secret in data/secrets.json (write-only)',
      access: RpcAccessLevel.OWNER,
      input: SecretsSetKeyInputSchema,
      output: SecretsSetKeyOutputSchema,
      handler: async (input) => {
        await deps.ctx.config.setSecret(input.key, input.value)
        deps.redactor.register(input.value)
        return { ok: true as const, key: input.key }
      },
    }),
    deps.registerRpc({
      namespace: 'secrets',
      method: 'deleteKey',
      summary: 'Delete a managed secret key from data/secrets.json',
      access: RpcAccessLevel.OWNER,
      input: SecretsDeleteKeyInputSchema,
      output: SecretsDeleteKeyOutputSchema,
      handler: async (input) => {
        const isDeleted = await deps.ctx.config.deleteSecret(input.key)
        return { isDeleted, key: input.key }
      },
    }),
  ]
}

function registerPluginControlRpcs(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  return [
    deps.registerRpc({
      namespace: 'plugins',
      method: 'toggle',
      summary: 'Enable or disable a declarative plugin entry via optimistic config patch',
      access: RpcAccessLevel.OWNER,
      input: PluginsToggleInputSchema,
      output: PluginsToggleOutputSchema,
      handler: async (input, rpcCtx) => {
        const actor = `webui:${rpcCtx.principal.username}`
        if (input.enabled) await deps.ctx.loader.enableEntry(input.id, actor)
        else await deps.ctx.loader.disableEntry(input.id, actor)
        return {
          id: input.id,
          enabled: input.enabled,
          record: deps.ctx.loader.getEntryStatus(input.id) ?? null,
        }
      },
    }),
    deps.registerRpc({
      namespace: 'plugins',
      method: 'reload',
      summary: 'Trigger isolated L1 subtree reload of a single plugin entry',
      access: RpcAccessLevel.OWNER,
      input: PluginsReloadInputSchema,
      output: PluginsReloadOutputSchema,
      handler: async (input) => ({ record: await deps.ctx.loader.reloadEntry(input.id) }),
    }),
    deps.registerRpc({
      namespace: 'plugins',
      method: 'retryFailed',
      summary: 'Retry a specific entry or all entries currently in FAILED fiber status',
      access: RpcAccessLevel.OWNER,
      input: PluginsRetryFailedInputSchema,
      output: PluginsRetryFailedOutputSchema,
      handler: async (input) => {
        let targetIds: string[]
        if (input.id !== undefined) {
          if (deps.ctx.loader.getEntryStatus(input.id) === undefined) {
            throw createWebuiError({
              code: WebuiErrorCode.NOT_FOUND,
              message: `Plugin entry "${input.id}" was not found`,
              httpStatus: WebuiHttpStatus.NOT_FOUND,
              details: { id: input.id },
            })
          }
          targetIds = [input.id]
        } else {
          const failedPage = deps.ctx.loader.listEntries({
            status: FiberStatus.FAILED,
            limit: MAX_RETRY_FAILED_ENTRIES,
          })
          targetIds = failedPage.items.map((entry) => entry.id)
        }

        const succeeded: EntryRuntimeRecord[] = []
        const failed: Array<{ readonly id: string; readonly message: string }> = []
        for (const entryId of targetIds) {
          try {
            const reloaded = await deps.ctx.loader.reloadEntry(entryId)
            if (reloaded.status === FiberStatus.FAILED) {
              failed.push({
                id: entryId,
                message: reloaded.diagnostic?.message ?? 'Entry remained in failed status',
              })
            } else {
              succeeded.push(reloaded)
            }
          } catch (error: unknown) {
            failed.push({
              id: entryId,
              message: error instanceof Error ? error.message : String(error),
            })
          }
        }
        return { attempted: targetIds, succeeded, failed }
      },
    }),
  ]
}

function cloneChannelRule(rule: ControlPlaneChannelRule): ControlPlaneChannelRule {
  return {
    id: rule.id,
    scopeType: rule.scopeType,
    scopeId: rule.scopeId,
    pluginId: rule.pluginId,
    enabled: rule.enabled,
    filter: rule.filter,
    updatedBy: rule.updatedBy,
    updatedAt: rule.updatedAt,
  }
}

function registerFiltersListChannelRulesRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'filters',
    method: 'listChannelRules',
    summary: 'List persisted dynamic channel_rules via optional ctx.filters probe',
    access: RpcAccessLevel.OBSERVER,
    requiresServices: ['filters'],
    input: FiltersListChannelRulesInputSchema,
    output: FiltersListChannelRulesOutputSchema,
    handler: async (input) => {
      const filterService = requireOptionalService<OptionalFilterServiceLike>(deps.ctx, 'filters')
      if (typeof filterService.listChannelRules !== 'function') {
        throw createServiceUnavailableError(
          'filters',
          'Filter service does not expose listChannelRules()',
        )
      }
      const rules = await filterService.listChannelRules({
        ...(input.scopeType !== undefined ? { scopeType: input.scopeType } : {}),
        ...(input.scopeId !== undefined ? { scopeId: input.scopeId } : {}),
        ...(input.pluginId !== undefined ? { pluginId: input.pluginId } : {}),
      })
      return { items: rules.map(cloneChannelRule) }
    },
  })
}

function registerFiltersSaveChannelRuleRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'filters',
    method: 'saveChannelRule',
    summary: 'Upsert a dynamic channel_rules entry via optional ctx.filters.setChannelRule probe',
    access: RpcAccessLevel.OWNER,
    requiresServices: ['filters'],
    input: FiltersSaveChannelRuleInputSchema,
    output: FiltersSaveChannelRuleOutputSchema,
    handler: async (input, rpcCtx) => {
      const filterService = requireOptionalService<OptionalFilterServiceLike>(deps.ctx, 'filters')
      if (typeof filterService.setChannelRule !== 'function') {
        throw createServiceUnavailableError(
          'filters',
          'Filter service does not expose setChannelRule()',
        )
      }
      const saved = await filterService.setChannelRule({
        scopeType: input.scopeType,
        scopeId: input.scopeId,
        pluginId: input.pluginId,
        enabled: input.enabled,
        filter: (input.filter ?? null) as FilterAst | null,
        updatedBy: `webui:${rpcCtx.principal.username}`,
      })
      return { rule: cloneChannelRule(saved) }
    },
  })
}

function registerFiltersDeleteChannelRuleRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'filters',
    method: 'deleteChannelRule',
    summary: 'Delete a dynamic channel_rules entry via optional ctx.filters probe',
    access: RpcAccessLevel.OWNER,
    requiresServices: ['filters'],
    input: FiltersDeleteChannelRuleInputSchema,
    output: FiltersDeleteChannelRuleOutputSchema,
    handler: async (input) => {
      const filterService = requireOptionalService<OptionalFilterServiceLike>(deps.ctx, 'filters')
      if (typeof filterService.deleteChannelRule !== 'function') {
        throw createServiceUnavailableError(
          'filters',
          'Filter service does not expose deleteChannelRule()',
        )
      }
      const isDeleted = await filterService.deleteChannelRule(
        input.scopeType,
        input.scopeId,
        input.pluginId,
      )
      return {
        isDeleted,
        scopeType: input.scopeType,
        scopeId: input.scopeId,
        pluginId: input.pluginId,
      }
    },
  })
}

function registerFiltersDryRunPluginRpc(deps: BuiltinRpcRegistrationDeps): Disposable {
  return deps.registerRpc({
    namespace: 'filters',
    method: 'dryRunPlugin',
    summary: 'Simulate static + dynamic plugin filter evaluation via optional ctx.filters probe',
    access: RpcAccessLevel.OBSERVER,
    requiresServices: ['filters'],
    input: FiltersDryRunPluginInputSchema,
    output: FiltersDryRunPluginOutputSchema,
    handler: async (input) => {
      const filterService = requireOptionalService<OptionalFilterServiceLike>(deps.ctx, 'filters')
      if (typeof filterService.dryRunPlugin !== 'function') {
        throw createServiceUnavailableError(
          'filters',
          'Filter service does not expose dryRunPlugin()',
        )
      }
      const outcome = await filterService.dryRunPlugin(
        input.pluginId,
        (input.staticAst ?? null) as FilterAst | null,
        input.input as unknown as FilterEvalInput,
      )
      return {
        matched: outcome.matched,
        staticExplain: outcome.staticExplain,
        matchedDynamicRule:
          outcome.matchedDynamicRule !== null ? cloneChannelRule(outcome.matchedDynamicRule) : null,
        dynamicExplain: outcome.dynamicExplain,
        reason: outcome.reason,
      }
    },
  })
}

function registerFilterRuleCrudRpcs(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  return [
    registerFiltersListChannelRulesRpc(deps),
    registerFiltersSaveChannelRuleRpc(deps),
    registerFiltersDeleteChannelRuleRpc(deps),
    registerFiltersDryRunPluginRpc(deps),
  ]
}

function registerFilterRpcs(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  return [
    deps.registerRpc({
      namespace: 'filters',
      method: 'explain',
      summary: 'Run Dry-Run Filter AST explain evaluation via optional ctx.filters probe',
      access: RpcAccessLevel.OBSERVER,
      requiresServices: ['filters'],
      input: FiltersExplainInputSchema,
      output: FiltersExplainOutputSchema,
      handler: (input): FilterExplainResponse => {
        const filterService = requireOptionalService<OptionalFilterServiceLike>(deps.ctx, 'filters')
        const startedAt = performance.now()
        const tree = filterService.explain(
          input.ast as unknown as FilterAst,
          input.input as unknown as FilterEvalInput,
        )
        const elapsedUs = Math.max(
          0,
          Math.round((performance.now() - startedAt) * MICROSECONDS_PER_MILLISECOND),
        )
        return { matched: tree.matched, elapsedUs, tree }
      },
    }),
    deps.registerRpc({
      namespace: 'filters',
      method: 'validate',
      summary: 'Validate Filter AST structure, field types, and linear ReDoS safety (offline-safe)',
      access: RpcAccessLevel.OBSERVER,
      input: FiltersValidateInputSchema,
      output: FiltersValidateOutputSchema,
      handler: (input) => {
        const filterService = probeOptionalService<OptionalFilterServiceLike>(deps.ctx, 'filters')
        if (typeof filterService?.validate === 'function') {
          const outcome = filterService.validate(input.ast)
          return {
            valid: outcome.valid,
            ...(outcome.valid && outcome.nodeCount !== undefined
              ? { nodeCount: outcome.nodeCount }
              : {}),
            ...(outcome.valid && outcome.ast !== undefined ? { ast: outcome.ast } : {}),
            issues: outcome.valid ? [] : [...(outcome.issues ?? [])],
          }
        }
        return validateFilterAstOffline(input.ast, readOfflineFilterLimits(deps))
      },
    }),
    ...registerFilterRuleCrudRpcs(deps),
  ]
}

/**
 * Register built-in configuration, secret, plugin control, permission matrix,
 * and Filter Studio RPC routes.
 *
 * @param deps - Shared control plane route dependencies.
 * @returns Array of cleanup {@link Disposable} handles.
 */
export function registerConfigRpcRoutes(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  return [
    ...registerConfigReadRpcs(deps),
    registerConfigPatchRpc(deps),
    registerConfigRevisionsRpc(deps),
    registerConfigRollbackRpc(deps),
    ...registerSecretsRpcs(deps),
    ...registerPluginControlRpcs(deps),
    ...registerFilterRpcs(deps),
    ...registerPermissionsRpcRoutes(deps),
  ]
}
