import { readFile } from 'node:fs/promises'
import { type Context, type Disposable, Service } from '../cordis-facade.ts'
import { ElysiaError, ErrorDomain } from '../errors.ts'
import { isProtectedPluginPackage } from '../loader/manifest.ts'
import type { LoaderService } from '../loader/types.ts'
import { createSecretRedactor } from '../logging/redactor.ts'
import type { SecretRedactor } from '../logging/types.ts'
import { type ConfigDiffResult, computeConfigDiff, isJsonValueEqual } from './diff-tier.ts'
import {
  formatValidationIssues,
  fromJsonPointer,
  SYNTHETIC_PLUGIN_CONFIG_FILE,
  toJsonPointer,
  validateConfigDocument,
} from './parser.ts'
import { collectSchemaSecretPaths, resolveSystemPluginConfigSchema } from './schema.ts'
import {
  auditRegisteredEntrySecrets,
  expandEntryExtraSecretPointers,
  findEntryIdsReferencingSecret,
  isStrictSecretModeEnabled,
  maskConfigForApi,
  maskJsoncTextForApi,
  normalizeRelativeSecretPointer,
  resolveConfigSecrets,
  resolveDefaultSecretsPath,
  SecretStore,
  syncSecretsToRedactor,
} from './secrets.ts'
import {
  type ConfigCloneEntryRequest,
  type ConfigCreateEntryRequest,
  type ConfigDeleteEntryRequest,
  type ConfigEntry,
  ConfigErrorCode,
  ConfigParseError,
  type ConfigPatchRequest,
  type ConfigPatchResult,
  type ConfigRawReplaceRequest,
  type ConfigReconciledEvent,
  type ConfigReorderEntriesRequest,
  type ConfigService,
  type ConfigSnapshot,
  type ConfigUpdateEntryRequest,
  type ConfigValidationIssue,
  type ConfigValidationResult,
  type ConfigWatchUnsubscribe,
  type ElysiaRootConfig,
  HotReloadLevel,
  type JsoncPatchOp,
  type MaskedConfigSnapshot,
  StaleWriteError,
} from './types.ts'
import { findSystemPluginBridgeSpec, SystemPluginPackage } from './v2-bridge.ts'
import { ConfigFileWatcher, type DirectoryWatchFactory } from './watcher.ts'
import {
  type AtomicWriteOptions,
  atomicWriteFile,
  type ConfigBackupOptions,
  computeContentHash,
  createConfigBackup,
  mergeAndApplyJsoncEdits,
  reorderJsoncArrayElements,
} from './writer.ts'

const CONFIG_SERVICE_KEY = 'config' as const
const LOADER_SERVICE_KEY = 'loader' as const
const CONFIG_LOGGER_SCOPE = 'config'
const CONFIG_RECONCILED_EVENT = 'config/reconciled' as const
const INITIAL_REVISION = 1
const SYNTHETIC_ISSUE_POSITION = 1
const JSONC_ARRAY_APPEND_INDEX = -1
const ENTRIES_ROOT_KEY = 'entries' as const
const ENTRY_ENABLED_PROPERTY = 'enabled' as const
const ENTRY_REQUIRED_PROPERTY = 'required' as const
const ENTRY_CONFIG_PROPERTY = 'config' as const
const NULLABLE_ENTRY_PATCH_FIELDS = ['group', 'when', 'filter'] as const
const RECONCILED_STATUS_APPLIED = 'applied' as const
const RECONCILED_STATUS_REJECTED = 'rejected' as const
const ROOT_CONFLICT_POINTER = ''
const FILE_ENCODING = 'utf8'
const DEFAULT_DISK_RELOAD_ACTOR = 'disk:watcher'
const SECRET_UPDATE_ACTOR = 'config:secret'
const DATABASE_POINTER_PREFIX = '/database/'
const ENTRIES_POINTER_PREFIX = '/entries'
const WILDCARD_CHAR = '*'
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_CONFLICT = 409
const HTTP_STATUS_INTERNAL_ERROR = 500
const WATCHER_EFFECT_LABEL = 'config:file-watcher'

/** Callback invoked when an L1 database configuration change requires subtree reload. */
export type DatabaseReloadHandler = (changedPointers: readonly string[]) => Promise<void> | void

/** Callback invoked when an L2 configuration change requires a controlled restart (exit 51). */
export type L2RestartHandler = (event: ConfigReconciledEvent) => Promise<void> | void

/** Configuration options accepted when mounting {@link ConfigServiceImpl}. */
export interface ConfigServiceOptions extends AtomicWriteOptions, ConfigBackupOptions {
  /** Absolute or relative path to `elysia.config.json`. */
  readonly configPath: string
  /** Optional override path to `data/secrets.json`. */
  readonly secretsPath?: string
  /** Optional kernel {@link SecretRedactor} synchronized with resolved secrets. */
  readonly redactor?: SecretRedactor
  /** Optional environment variable map overriding `process.env` for deterministic tests. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Optional extra secret JSON Pointers treated as `.meta({ secret: true })`. */
  readonly extraSecretPointers?: ReadonlySet<string>
  /** Whether to watch `configPath` for external disk edits (defaults to `false`). */
  readonly shouldWatchDisk?: boolean
  /** Debounce window in milliseconds for the optional disk watcher. */
  readonly watchDebounceMs?: number
  /** Optional injectable watcher factory for deterministic disk watcher tests. */
  readonly watchFn?: DirectoryWatchFactory
  /** Optional platform override passed to {@link SecretStore} for POSIX permission tests. */
  readonly platform?: NodeJS.Platform
  /** Optional hook invoked when same-dialect `database.url` / `database.pool.*` changes (L1). */
  readonly onDatabaseReloadRequested?: DatabaseReloadHandler
  /** Optional hook invoked when an L2 change requires a controlled process restart. */
  readonly onL2RestartRequested?: L2RestartHandler
}

interface ActiveConfigState {
  readonly rev: number
  readonly rawJsonc: string
  readonly snapshotHash: string
  readonly rawConfig: ElysiaRootConfig
  readonly resolvedConfig: ElysiaRootConfig
  readonly snapshot: ConfigSnapshot
  readonly resolvedSecretValues: readonly string[]
}

interface WatchSubscription {
  readonly pointer: string
  readonly listener: (nextValue: unknown, previousValue: unknown) => void
}

interface EntrySecretRegistration {
  readonly entryId: string
  readonly relativePaths: readonly (readonly string[])[]
}

interface EvaluatedConfigText {
  readonly isOk: true
  readonly rawConfig: ElysiaRootConfig
  readonly resolvedConfig: ElysiaRootConfig
  readonly resolvedSecretValues: readonly string[]
  readonly warnings: readonly ConfigValidationIssue[]
}

interface FailedConfigText {
  readonly isOk: false
  readonly issues: readonly ConfigValidationIssue[]
}

/**
 * Lightweight FIFO asynchronous mutex serializing critical sections within a single process.
 */
export class AsyncSerialMutex {
  #tail: Promise<void> = Promise.resolve()

  /**
   * Execute `task` exclusively once all previously queued tasks have settled.
   *
   * @param task - Asynchronous critical section to run without concurrent overlap.
   * @returns Result resolved or rejected by `task`.
   */
  async runExclusive<TResult>(task: () => Promise<TResult>): Promise<TResult> {
    const previousTail = this.#tail
    let releaseLock!: () => void
    this.#tail = new Promise<void>((resolveLock) => {
      releaseLock = resolveLock
    })
    await previousTail
    try {
      return await task()
    } finally {
      releaseLock()
    }
  }
}

function deepFreezeValue<TValue>(value: TValue): TValue {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) {
    return value
  }
  Object.freeze(value)
  if (Array.isArray(value)) {
    for (const element of value) {
      deepFreezeValue(element)
    }
    return value
  }
  for (const nested of Object.values(value)) {
    deepFreezeValue(nested)
  }
  return value
}

function readValueAtPointer(rootValue: unknown, pointer: string): unknown {
  const segments = fromJsonPointer(pointer)
  let current: unknown = rootValue
  for (const segment of segments) {
    if (current === null || typeof current !== 'object') return undefined
    if (Array.isArray(current)) {
      const numericIndex = Number(segment)
      current = Number.isInteger(numericIndex) ? current[numericIndex] : undefined
      continue
    }
    current = (current as Readonly<Record<string, unknown>>)[segment]
  }
  return current
}

/**
 * Convert structured configuration validation issues into the canonical rejection error
 * (`ElysiaError` for secret issues or `ConfigParseError` for syntax/schema issues).
 *
 * @param issues - Structured validation issues returned by config or plugin schema checks.
 * @returns Canonical error instance ready to throw to RPC or CLI callers.
 */
export function createValidationRejectionError(issues: readonly ConfigValidationIssue[]): Error {
  const primaryCode = issues[0]?.code
  const formattedMessage = formatValidationIssues(issues)
  if (primaryCode === ConfigErrorCode.SECRET_NOT_FOUND) {
    return new ElysiaError({
      code: ConfigErrorCode.SECRET_NOT_FOUND,
      domain: ErrorDomain.CONFIG,
      message: formattedMessage,
      httpStatus: HTTP_STATUS_INTERNAL_ERROR,
      retryable: false,
      details: { issues },
    })
  }
  if (primaryCode === ConfigErrorCode.SECRET_PLAINTEXT) {
    return new ElysiaError({
      code: ConfigErrorCode.SECRET_PLAINTEXT,
      domain: ErrorDomain.CONFIG,
      message: formattedMessage,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      retryable: false,
      details: { issues },
    })
  }
  const parseCode =
    primaryCode === ConfigErrorCode.SYNTAX_ERROR
      ? ConfigErrorCode.SYNTAX_ERROR
      : ConfigErrorCode.VALIDATION_FAILED
  return new ConfigParseError({
    code: parseCode,
    message: formattedMessage,
    issues,
  })
}

function isPlainConfigObject(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function createPluginConfigValidationError(pointer: string, message: string): Error {
  return createValidationRejectionError([
    {
      code: ConfigErrorCode.VALIDATION_FAILED,
      filePath: SYNTHETIC_PLUGIN_CONFIG_FILE,
      line: SYNTHETIC_ISSUE_POSITION,
      column: SYNTHETIC_ISSUE_POSITION,
      jsonPointer: pointer,
      message,
    },
  ])
}

function assertPlainConfigObject(config: unknown, pointer: string): void {
  if (!isPlainConfigObject(config)) {
    throw createPluginConfigValidationError(pointer, '插件配置必须是一个可序列化的 JSON 对象')
  }
  try {
    JSON.stringify(config)
  } catch {
    throw createPluginConfigValidationError(
      pointer,
      '插件配置包含无法序列化为 JSON 的值（例如循环引用或 BigInt）',
    )
  }
}

function buildEntryConfigPointer(entryIndex: number): string {
  return toJsonPointer([ENTRIES_ROOT_KEY, entryIndex, ENTRY_CONFIG_PROPERTY])
}

function hasPointerAtOrUnder(changedPointers: readonly string[], prefix: string): boolean {
  return changedPointers.some((pointer) => pointer === prefix || pointer.startsWith(`${prefix}/`))
}

function hasDatabaseChange(changedPointers: readonly string[]): boolean {
  return changedPointers.some((pointer) => pointer.startsWith(DATABASE_POINTER_PREFIX))
}

function hasEntriesChange(changedPointers: readonly string[]): boolean {
  return hasPointerAtOrUnder(changedPointers, ENTRIES_POINTER_PREFIX)
}

function createEntryNotFoundError(entryId: string, label: string = 'Plugin entry'): ElysiaError {
  return new ElysiaError({
    code: ConfigErrorCode.VALIDATION_FAILED,
    domain: ErrorDomain.CONFIG,
    message: `${label} "${entryId}" not found`,
    httpStatus: HTTP_STATUS_NOT_FOUND,
  })
}

function createEntryAlreadyExistsError(entryId: string): ElysiaError {
  return new ElysiaError({
    code: ConfigErrorCode.CONFLICT,
    domain: ErrorDomain.CONFIG,
    message: `Entry id "${entryId}" already exists`,
    httpStatus: HTTP_STATUS_CONFLICT,
  })
}

function createProtectedEntryError(plugin: string, action: 'disabled' | 'deleted'): ElysiaError {
  return new ElysiaError({
    code: ConfigErrorCode.VALIDATION_FAILED,
    domain: ErrorDomain.CONFIG,
    message: `Protected core system plugin "${plugin}" cannot be ${action}`,
    httpStatus: HTTP_STATUS_FORBIDDEN,
  })
}

function findEntryByIdOrThrow(
  entries: readonly ConfigEntry[],
  entryId: string,
  label: string = 'Plugin entry',
): { readonly index: number; readonly entry: ConfigEntry } {
  const index = entries.findIndex((entry) => entry.id === entryId)
  const entry = entries[index]
  if (entry === undefined) {
    throw createEntryNotFoundError(entryId, label)
  }
  return { index, entry }
}

function buildReorderedEntries(
  entries: readonly ConfigEntry[],
  orderedIds: readonly string[],
): {
  readonly orderedIndices: readonly number[]
  readonly reorderedEntries: readonly ConfigEntry[]
} {
  const indexedEntries = new Map(
    entries.map((entry, entryIndex) => [entry.id, { index: entryIndex, entry }]),
  )
  const orderedIndices: number[] = []
  const reorderedEntries: ConfigEntry[] = []
  const seenIds = new Set<string>()

  for (const id of orderedIds) {
    const matched = indexedEntries.get(id)
    if (matched === undefined || seenIds.has(id)) {
      throw new ElysiaError({
        code: ConfigErrorCode.VALIDATION_FAILED,
        domain: ErrorDomain.CONFIG,
        message: `Invalid entry id "${id}" in reorder list`,
        httpStatus: HTTP_STATUS_BAD_REQUEST,
      })
    }
    seenIds.add(id)
    orderedIndices.push(matched.index)
    reorderedEntries.push(matched.entry)
  }

  for (const [entryIndex, entry] of entries.entries()) {
    if (!seenIds.has(entry.id)) {
      orderedIndices.push(entryIndex)
      reorderedEntries.push(entry)
    }
  }

  return { orderedIndices, reorderedEntries }
}

function buildEntryPatchEdits(
  entryIndex: number,
  patch: ConfigUpdateEntryRequest['patch'],
): JsoncPatchOp[] {
  const edits: JsoncPatchOp[] = []
  if (patch.enabled !== undefined) {
    edits.push({
      path: [ENTRIES_ROOT_KEY, entryIndex, ENTRY_ENABLED_PROPERTY],
      value: patch.enabled,
    })
  }
  if (patch.required !== undefined) {
    edits.push({
      path: [ENTRIES_ROOT_KEY, entryIndex, ENTRY_REQUIRED_PROPERTY],
      value: patch.required,
    })
  }
  for (const field of NULLABLE_ENTRY_PATCH_FIELDS) {
    const fieldValue = patch[field]
    if (fieldValue !== undefined) {
      edits.push({
        path: [ENTRIES_ROOT_KEY, entryIndex, field],
        value: fieldValue === null ? undefined : fieldValue,
      })
    }
  }
  if (patch.config !== undefined) {
    edits.push({ path: [ENTRIES_ROOT_KEY, entryIndex, ENTRY_CONFIG_PROPERTY], value: patch.config })
  }
  return edits
}

/**
 * Authoritative `ctx.config` kernel service providing JSONC parsing, secret resolution,
 * optimistic-locked comment-preserving atomic patches, L0/L1/L2 tier reconciliation,
 * and `config/reconciled` event emission with zero database dependency.
 */
export class ConfigServiceImpl extends Service implements ConfigService {
  /** Cordis service key registered on `ctx.config`. */
  static readonly provide = CONFIG_SERVICE_KEY

  // Cordis wraps Service instances in a caller-tracking Proxy; TS `private` fields stay Proxy-safe.
  private readonly options: ConfigServiceOptions
  private readonly secretStore: SecretStore
  private readonly redactor: SecretRedactor
  private readonly writeMutex = new AsyncSerialMutex()
  private readonly watchers = new Set<WatchSubscription>()
  private readonly entrySecretRegistrations = new Set<EntrySecretRegistration>()
  private readonly rejectedEntrySecretPointers = new Map<string, readonly (readonly string[])[]>()
  private fileWatcher: ConfigFileWatcher | null = null
  private state: ActiveConfigState | null = null

  /**
   * Construct a {@link ConfigServiceImpl} bound to a Cordis context and config file path.
   *
   * @param ctx - Owning Cordis {@link Context}.
   * @param options - Configuration paths, redactor, env overrides, and lifecycle hooks.
   */
  constructor(ctx: Context, options: ConfigServiceOptions) {
    super(ctx, CONFIG_SERVICE_KEY)
    this.options = options
    this.redactor = options.redactor ?? createSecretRedactor()
    this.secretStore = new SecretStore({
      filePath: options.secretsPath ?? resolveDefaultSecretsPath(options.configPath),
      platform: options.platform,
      renameFn: options.renameFn,
      delayFn: options.delayFn,
      maxAttempts: options.maxAttempts,
      backoffStepMs: options.backoffStepMs,
      onPermissionWarning: (message) => {
        this.ctx.logger(CONFIG_LOGGER_SCOPE).warn(message)
      },
    })
  }

  /**
   * Load `data/secrets.json` and `elysia.config.json`, validate and resolve secrets,
   * synchronize {@link SecretRedactor}, and optionally start disk watching.
   */
  async [Service.init](): Promise<void> {
    await this.secretStore.load()
    const rawJsonc = await readFile(this.options.configPath, FILE_ENCODING)
    const evaluated = this.evaluateJsoncText(rawJsonc, true)
    if (!evaluated.isOk) {
      throw createValidationRejectionError(evaluated.issues)
    }

    this.commitState(INITIAL_REVISION, rawJsonc, evaluated)
    this.installLifecycleEffect()
  }

  /** Return the current deeply frozen configuration snapshot for L0 hot reads. */
  getSnapshot(): ConfigSnapshot {
    return this.requireState().snapshot
  }

  /** Return a fully masked configuration view safe for WebUI and external RPC consumers. */
  getMaskedSnapshot(): MaskedConfigSnapshot {
    const active = this.requireState()
    const extraSecretPointers = this.buildEffectiveExtraSecretPointers(active.rawConfig)
    const cstMaskedJsonc = maskJsoncTextForApi(active.rawJsonc, extraSecretPointers)
    return Object.freeze({
      rev: active.rev,
      snapshotHash: active.snapshotHash,
      rawJsonc: this.redactor.redactString(cstMaskedJsonc),
      data: deepFreezeValue(maskConfigForApi(active.rawConfig, extraSecretPointers)),
    })
  }

  /** Read a single managed secret value from the backing secret store. */
  getSecret(key: string): string | undefined {
    return this.secretStore.get(key)
  }

  /** Atomically persist a managed secret, refresh redaction, and reconcile referencing entries. */
  async setSecret(key: string, value: string): Promise<void> {
    await this.writeMutex.runExclusive(async () => {
      await this.secretStore.set(key, value)
      await this.reconcileAfterSecretMutation(key, `Update secret "${key}"`)
    })
  }

  /** Atomically delete a managed secret and refresh redaction if the key existed. */
  async deleteSecret(key: string): Promise<boolean> {
    return this.writeMutex.runExclusive(async () => {
      const isDeleted = await this.secretStore.delete(key)
      if (!isDeleted) return false
      await this.reconcileAfterSecretMutation(key, `Delete secret "${key}"`)
      return true
    })
  }

  /** List all managed secret key names without exposing secret values. */
  listSecretKeys(): readonly string[] {
    return this.secretStore.listKeys()
  }

  /** Validate raw JSONC text against syntax, Zod schema, and secret rules without side effects. */
  validate(rawText: string): ConfigValidationResult {
    const evaluated = this.evaluateJsoncText(rawText, false)
    return evaluated.isOk ? { ok: true, issues: [] } : { ok: false, issues: evaluated.issues }
  }

  /** Execute the 6-step optimistic-locked, comment-preserving configuration patch protocol. */
  async patch(request: ConfigPatchRequest): Promise<ConfigPatchResult> {
    return this.writeMutex.runExclusive(async () => {
      const result = await this.executePatch(request)
      this.logConfigMutation(`已更新配置：${request.summary}`, result.rev, request.dryRun)
      return result
    })
  }

  /**
   * Atomically replace the full raw JSONC document inside `writeMutex` with optimistic
   * revision checking, secret resolution, backup creation, and full L0/L1/L2 reconciliation.
   */
  async replaceRawJsonc(request: ConfigRawReplaceRequest): Promise<ConfigPatchResult> {
    return this.writeMutex.runExclusive(async () => {
      const result = await this.executeRawReplace(request)
      this.logConfigMutation(`已替换配置：${request.summary}`, result.rev, request.dryRun)
      return result
    })
  }

  /** Create a new plugin entry with pre-write Zod schema validation (skipped for disabled drafts). */
  async createEntry(request: ConfigCreateEntryRequest): Promise<ConfigPatchResult> {
    return this.writeMutex.runExclusive(async () => {
      const active = this.requireState()
      if (active.rawConfig.entries.some((entry) => entry.id === request.entry.id)) {
        throw createEntryAlreadyExistsError(request.entry.id)
      }
      const pointerPrefix = buildEntryConfigPointer(active.rawConfig.entries.length)
      const normalizedConfig = request.entry.config ?? {}
      assertPlainConfigObject(normalizedConfig, pointerPrefix)
      const normalizedEntry = {
        id: request.entry.id,
        plugin: request.entry.plugin,
        enabled: request.entry.enabled ?? true,
        ...(request.entry.required !== undefined ? { required: request.entry.required } : {}),
        ...(request.entry.group !== undefined ? { group: request.entry.group } : {}),
        ...(request.entry.when !== undefined ? { when: request.entry.when } : {}),
        ...(request.entry.filter !== undefined ? { filter: request.entry.filter } : {}),
        config: normalizedConfig,
      }
      // Allow saving unconfigured / partial draft entries while disabled (`enabled: false`).
      if (normalizedEntry.enabled) {
        await this.preValidatePluginEntryConfig(
          normalizedEntry.plugin,
          normalizedEntry.config,
          pointerPrefix,
        )
      }
      const result = await this.executePatch({
        expectedRev: request.expectedRev,
        actor: request.actor,
        summary: request.summary ?? `Add plugin entry "${normalizedEntry.id}"`,
        edits: [{ path: [ENTRIES_ROOT_KEY, JSONC_ARRAY_APPEND_INDEX], value: normalizedEntry }],
        dryRun: request.dryRun,
        allowThreeWayMerge: false,
      })
      const draftTag = normalizedEntry.enabled ? '' : '（草稿，未启用）'
      this.logConfigMutation(
        `已创建插件实例「${normalizedEntry.id}」(${normalizedEntry.plugin})${draftTag}`,
        result.rev,
        request.dryRun,
      )
      return result
    })
  }

  /** Update an existing plugin entry by stable ID with pre-write Zod schema validation. */
  async updateEntry(request: ConfigUpdateEntryRequest): Promise<ConfigPatchResult> {
    return this.writeMutex.runExclusive(async () => {
      const active = this.requireState()
      const { index: entryIndex, entry: existing } = findEntryByIdOrThrow(
        active.rawConfig.entries,
        request.entryId,
      )
      if (request.patch.enabled === false && (await this.isEntryProtectedInternal(existing))) {
        throw createProtectedEntryError(existing.plugin, 'disabled')
      }
      const pointerPrefix = buildEntryConfigPointer(entryIndex)
      if (request.patch.config !== undefined) {
        assertPlainConfigObject(request.patch.config, pointerPrefix)
      }
      const isEffectivelyEnabled = request.patch.enabled ?? existing.enabled
      const shouldValidate =
        isEffectivelyEnabled &&
        (request.patch.config !== undefined || request.patch.enabled === true)
      if (shouldValidate) {
        await this.preValidatePluginEntryConfig(
          existing.plugin,
          request.patch.config ?? existing.config,
          pointerPrefix,
        )
      }

      const edits = buildEntryPatchEdits(entryIndex, request.patch)
      if (edits.length === 0) {
        return this.buildPatchResult(active.rev, active.snapshotHash, {
          level: HotReloadLevel.L0_HOT_READ,
          restartRequired: false,
          changedPointers: [],
          affectedEntryIds: [],
          redactedPatch: [],
        })
      }

      const result = await this.executePatch({
        expectedRev: request.expectedRev,
        actor: request.actor,
        summary: request.summary ?? `Update plugin entry "${request.entryId}"`,
        edits,
        dryRun: request.dryRun,
        allowThreeWayMerge: false,
      })
      this.logConfigMutation(`已更新插件实例「${request.entryId}」配置`, result.rev, request.dryRun)
      return result
    })
  }

  /** Delete a non-protected plugin entry by stable ID. */
  async deleteEntry(request: ConfigDeleteEntryRequest): Promise<ConfigPatchResult> {
    return this.writeMutex.runExclusive(async () => {
      const active = this.requireState()
      const { index: existingIndex, entry: existing } = findEntryByIdOrThrow(
        active.rawConfig.entries,
        request.entryId,
      )
      if (await this.isEntryProtectedInternal(existing)) {
        throw createProtectedEntryError(existing.plugin, 'deleted')
      }
      const result = await this.executePatch({
        expectedRev: request.expectedRev,
        actor: request.actor,
        summary: request.summary ?? `Delete plugin entry "${request.entryId}"`,
        edits: [{ path: [ENTRIES_ROOT_KEY, existingIndex], value: undefined }],
        allowThreeWayMerge: false,
      })
      this.logConfigMutation(`已删除插件实例「${request.entryId}」`, result.rev)
      return result
    })
  }

  /** Clone an existing plugin entry to a new unique ID (disabled by default). */
  async cloneEntry(request: ConfigCloneEntryRequest): Promise<ConfigPatchResult> {
    return this.writeMutex.runExclusive(async () => {
      const active = this.requireState()
      const { index: sourceIndex, entry: source } = findEntryByIdOrThrow(
        active.rawConfig.entries,
        request.sourceEntryId,
        'Source plugin entry',
      )
      if (active.rawConfig.entries.some((entry) => entry.id === request.newEntryId)) {
        throw createEntryAlreadyExistsError(request.newEntryId)
      }
      const cloned = {
        ...structuredClone(source),
        id: request.newEntryId,
        enabled: request.enabled ?? false,
      }
      const result = await this.executePatch({
        expectedRev: request.expectedRev,
        actor: request.actor,
        summary:
          request.summary ??
          `Clone plugin entry "${request.sourceEntryId}" -> "${request.newEntryId}"`,
        edits: [
          { path: [ENTRIES_ROOT_KEY, sourceIndex + 1], value: cloned, isArrayInsertion: true },
        ],
        allowThreeWayMerge: false,
      })
      this.logConfigMutation(
        `已克隆插件实例「${request.sourceEntryId}」→「${request.newEntryId}」`,
        result.rev,
      )
      return result
    })
  }

  /** Reorder configured plugin entries atomically by ordered ID array. */
  async reorderEntries(request: ConfigReorderEntriesRequest): Promise<ConfigPatchResult> {
    return this.writeMutex.runExclusive(async () => {
      const active = this.requireState()
      if (request.expectedRev !== active.rev) {
        throw new StaleWriteError({
          expectedRev: request.expectedRev,
          currentRev: active.rev,
          conflictPointers: [ENTRIES_POINTER_PREFIX],
        })
      }
      const { orderedIndices, reorderedEntries } = buildReorderedEntries(
        active.rawConfig.entries,
        request.orderedIds,
      )
      const diskText = await readFile(this.options.configPath, FILE_ENCODING)
      if (computeContentHash(diskText) !== active.snapshotHash) {
        throw new StaleWriteError({
          expectedRev: request.expectedRev,
          currentRev: active.rev,
          conflictPointers: [ENTRIES_POINTER_PREFIX],
        })
      }
      const nextText = reorderJsoncArrayElements(
        diskText,
        [ENTRIES_ROOT_KEY],
        orderedIndices,
        reorderedEntries,
      )
      const result = await this.applyEvaluatedTextMutation(active, nextText, {
        actor: request.actor,
        summary: request.summary ?? 'Reorder plugin entries',
      })
      this.logConfigMutation('已调整插件实例顺序', result.rev)
      return result
    })
  }

  private logConfigMutation(message: string, rev: number, isDryRun?: boolean): void {
    if (isDryRun) return
    this.ctx.logger(CONFIG_LOGGER_SCOPE).info(`${message} (rev #${String(rev)})`)
  }

  private getLoaderService(): Partial<LoaderService> | undefined {
    return this.ctx.get(LOADER_SERVICE_KEY, true) as Partial<LoaderService> | undefined
  }

  private async validatePluginEntryConfigIssues(
    pluginSpecifier: string,
    config: Readonly<Record<string, unknown>>,
    pointerPrefix: string,
  ): Promise<readonly ConfigValidationIssue[]> {
    const loader = this.getLoaderService()
    if (typeof loader?.validateEntryConfig !== 'function') return []
    return loader.validateEntryConfig(pluginSpecifier, config, pointerPrefix)
  }

  private async preValidatePluginEntryConfig(
    pluginSpecifier: string,
    config: Readonly<Record<string, unknown>>,
    pointerPrefix: string,
  ): Promise<void> {
    const issues = await this.validatePluginEntryConfigIssues(
      pluginSpecifier,
      config,
      pointerPrefix,
    )
    if (issues.length > 0) {
      throw createValidationRejectionError(issues)
    }
  }

  private async validateAffectedEnabledPluginEntries(
    previousEntries: readonly ConfigEntry[] | undefined,
    nextEntries: readonly ConfigEntry[],
  ): Promise<readonly ConfigValidationIssue[]> {
    const loader = this.getLoaderService()
    if (typeof loader?.validateEntryConfig !== 'function') return []

    const previousById = new Map<string, ConfigEntry>(
      (previousEntries ?? []).map((entry) => [entry.id, entry]),
    )
    const collectedIssues: ConfigValidationIssue[] = []
    for (const [index, entry] of nextEntries.entries()) {
      if (!entry.enabled) continue
      const previous = previousById.get(entry.id)
      const isAffected =
        previous === undefined ||
        !previous.enabled ||
        previous.plugin !== entry.plugin ||
        !isJsonValueEqual(previous.config, entry.config)
      if (!isAffected) continue

      const entryIssues = await this.validatePluginEntryConfigIssues(
        entry.plugin,
        entry.config,
        buildEntryConfigPointer(index),
      )
      collectedIssues.push(...entryIssues)
    }
    return collectedIssues
  }

  private async isEntryProtectedInternal(
    entry: Readonly<{ readonly id: string; readonly plugin: string }>,
  ): Promise<boolean> {
    if (isProtectedPluginPackage(entry.plugin)) return true
    const loader = this.getLoaderService()
    return typeof loader?.isEntryProtected === 'function'
      ? loader.isEntryProtected(entry.id)
      : false
  }

  private resolveEntryConfigSchema(entryId: string) {
    const loader = this.getLoaderService()
    return typeof loader?.getEntryConfigSchema === 'function'
      ? loader.getEntryConfigSchema(entryId)
      : undefined
  }

  /** Reload configuration from disk with fail-safe rollback on syntax, schema, or secret errors. */
  async reloadFromDisk(actor: string = DEFAULT_DISK_RELOAD_ACTOR): Promise<ConfigReconciledEvent> {
    return this.writeMutex.runExclusive(() => this.executeReloadFromDisk(actor))
  }

  /** Subscribe to L0 value changes at an exact RFC 6901 JSON Pointer (wildcards forbidden). */
  watch(
    pointer: string,
    listener: (nextValue: unknown, previousValue: unknown) => void,
  ): ConfigWatchUnsubscribe {
    if (pointer.includes(WILDCARD_CHAR)) {
      throw new ElysiaError({
        code: ConfigErrorCode.VALIDATION_FAILED,
        domain: ErrorDomain.CONFIG,
        message: `Wildcard pointer "${pointer}" is forbidden; subscribe to exact RFC 6901 pointers`,
        httpStatus: HTTP_STATUS_BAD_REQUEST,
      })
    }
    fromJsonPointer(pointer)
    const subscription: WatchSubscription = { pointer, listener }
    this.watchers.add(subscription)
    return () => {
      this.watchers.delete(subscription)
    }
  }

  /**
   * Register plugin-declared relative secret JSON Pointers keyed by `entryId`, immediately
   * synchronizing values into {@link SecretRedactor} and enforcing strict plaintext rejection.
   */
  registerExtraSecretPointers(entryId: string, relativePointers: readonly string[]): Disposable {
    const relativePaths = relativePointers.map(normalizeRelativeSecretPointer)
    if (relativePaths.length === 0) {
      return () => {}
    }

    const registration: EntrySecretRegistration = { entryId, relativePaths }
    this.entrySecretRegistrations.add(registration)

    if (this.state !== null) {
      this.auditAndSyncEntrySecretRegistration(this.state, registration)
    }

    let isDisposed = false
    return () => {
      if (isDisposed) return
      isDisposed = true
      this.entrySecretRegistrations.delete(registration)
      if (this.state !== null) {
        this.refreshActiveRedactor(this.state)
      }
    }
  }

  private requireState(): ActiveConfigState {
    if (this.state === null) {
      throw new ElysiaError({
        code: ConfigErrorCode.VALIDATION_FAILED,
        domain: ErrorDomain.CONFIG,
        message: 'ConfigService is not initialized yet',
        httpStatus: HTTP_STATUS_INTERNAL_ERROR,
      })
    }
    return this.state
  }

  private installLifecycleEffect(): void {
    this.ctx.effect(() => {
      if (this.options.shouldWatchDisk) {
        const activeHash = this.requireState().snapshotHash
        this.fileWatcher = new ConfigFileWatcher({
          configPath: this.options.configPath,
          debounceMs: this.options.watchDebounceMs,
          watchFn: this.options.watchFn,
          onExternalChange: async () => {
            await this.reloadFromDisk(DEFAULT_DISK_RELOAD_ACTOR)
          },
          onError: (error) => {
            this.ctx
              .logger(CONFIG_LOGGER_SCOPE)
              .error({ err: error, configPath: this.options.configPath }, 'config watcher error')
          },
        })
        this.fileWatcher.recordSelfWriteHash(activeHash)
        this.fileWatcher.start()
      }

      return () => {
        this.fileWatcher?.stop()
        this.fileWatcher = null
        this.watchers.clear()
        this.entrySecretRegistrations.clear()
        this.rejectedEntrySecretPointers.clear()
      }
    }, WATCHER_EFFECT_LABEL)
  }

  private evaluateJsoncText(
    rawText: string,
    shouldEmitWarnings: boolean,
  ): EvaluatedConfigText | FailedConfigText {
    const parsed = validateConfigDocument(rawText, { filePath: this.options.configPath })
    if (!parsed.ok) {
      return { isOk: false, issues: parsed.issues }
    }

    const isStrict = isStrictSecretModeEnabled(
      parsed.config.runtime.strictSecrets,
      this.options.env,
    )
    const extraSecretPointers = this.buildEffectiveExtraSecretPointers(parsed.config)
    const secretOutcome = resolveConfigSecrets(parsed.config, {
      getSecret: (key) => this.secretStore.get(key),
      env: this.options.env,
      isStrictSecrets: isStrict,
      filePath: this.options.configPath,
      rootNode: parsed.rootNode,
      lineStartOffsets: parsed.lineStartOffsets,
      extraSecretPointers,
      onPlaintextWarning: shouldEmitWarnings
        ? (issue) => this.logPlaintextSecretWarning(issue)
        : undefined,
    })

    if (secretOutcome.issues.length > 0) {
      return { isOk: false, issues: secretOutcome.issues }
    }
    return {
      isOk: true,
      rawConfig: parsed.config,
      resolvedConfig: secretOutcome.resolvedConfig,
      resolvedSecretValues: secretOutcome.resolvedSecretValues,
      warnings: secretOutcome.warnings,
    }
  }

  private commitState(
    rev: number,
    rawJsonc: string,
    evaluated: EvaluatedConfigText,
  ): ActiveConfigState {
    const snapshotHash = computeContentHash(rawJsonc)
    const frozenData = deepFreezeValue(structuredClone(evaluated.resolvedConfig))
    const snapshot: ConfigSnapshot = Object.freeze({
      rev,
      snapshotHash,
      loadedAt: Date.now(),
      data: frozenData,
    })
    const nextState: ActiveConfigState = {
      rev,
      rawJsonc,
      snapshotHash,
      rawConfig: evaluated.rawConfig,
      resolvedConfig: frozenData,
      snapshot,
      resolvedSecretValues: evaluated.resolvedSecretValues,
    }
    this.state = nextState
    this.pruneRemovedRejectedPointers(evaluated.rawConfig)
    this.refreshActiveRedactor(nextState)
    return nextState
  }

  private logPlaintextSecretWarning(issue: ConfigValidationIssue): void {
    this.ctx
      .logger(CONFIG_LOGGER_SCOPE)
      .warn(
        { pointer: issue.jsonPointer, line: issue.line, column: issue.column },
        `${issue.message} (${issue.suggestion ?? ''})`,
      )
  }

  private auditAndSyncEntrySecretRegistration(
    active: ActiveConfigState,
    registration: EntrySecretRegistration,
  ): void {
    const isStrict = isStrictSecretModeEnabled(
      active.rawConfig.runtime.strictSecrets,
      this.options.env,
    )
    const audit = auditRegisteredEntrySecrets({
      rawConfig: active.rawConfig,
      resolvedConfig: active.resolvedConfig,
      rawJsonc: active.rawJsonc,
      entryId: registration.entryId,
      relativePaths: registration.relativePaths,
      isStrictSecrets: isStrict,
      filePath: this.options.configPath,
      onPlaintextWarning: (issue) => this.logPlaintextSecretWarning(issue),
    })

    if (audit.issues.length > 0) {
      this.entrySecretRegistrations.delete(registration)
      this.rejectedEntrySecretPointers.set(registration.entryId, registration.relativePaths)
      this.refreshActiveRedactor(active)
      throw createValidationRejectionError(audit.issues)
    }

    this.rejectedEntrySecretPointers.delete(registration.entryId)
    this.refreshActiveRedactor(active)
  }

  private buildDynamicEntrySecretPointers(config: ElysiaRootConfig): Set<string> {
    const dynamicPointers = new Set<string>()
    for (const [index, entry] of config.entries.entries()) {
      const systemSchema = resolveSystemPluginConfigSchema(entry.plugin)
      if (systemSchema === undefined) continue
      for (const secretSegments of collectSchemaSecretPaths(systemSchema)) {
        dynamicPointers.add(
          toJsonPointer([ENTRIES_ROOT_KEY, index, ENTRY_CONFIG_PROPERTY, ...secretSegments]),
        )
      }
    }
    for (const registration of this.entrySecretRegistrations) {
      expandEntryExtraSecretPointers(
        config,
        registration.entryId,
        registration.relativePaths,
        dynamicPointers,
      )
    }
    for (const [entryId, relativePaths] of this.rejectedEntrySecretPointers) {
      expandEntryExtraSecretPointers(config, entryId, relativePaths, dynamicPointers)
    }
    return dynamicPointers
  }

  private buildEffectiveExtraSecretPointers(
    config: ElysiaRootConfig,
  ): ReadonlySet<string> | undefined {
    const dynamicPointers = this.buildDynamicEntrySecretPointers(config)
    const staticPointers = this.options.extraSecretPointers
    if (dynamicPointers.size === 0) {
      return staticPointers
    }
    if (staticPointers !== undefined) {
      for (const pointer of staticPointers) {
        dynamicPointers.add(pointer)
      }
    }
    return dynamicPointers
  }

  private buildCombinedExtraSecretPointers(
    previousConfig: ElysiaRootConfig,
    nextConfig: ElysiaRootConfig,
  ): ReadonlySet<string> | undefined {
    const previousPointers = this.buildEffectiveExtraSecretPointers(previousConfig)
    const nextPointers = this.buildEffectiveExtraSecretPointers(nextConfig)
    if (previousPointers === undefined) return nextPointers
    if (nextPointers === undefined) return previousPointers
    return new Set([...previousPointers, ...nextPointers])
  }

  private pruneRemovedRejectedPointers(config: ElysiaRootConfig): void {
    if (this.rejectedEntrySecretPointers.size === 0) return
    const activeIds = new Set(config.entries.map((entry) => entry.id))
    for (const entryId of [...this.rejectedEntrySecretPointers.keys()]) {
      if (!activeIds.has(entryId)) {
        this.rejectedEntrySecretPointers.delete(entryId)
      }
    }
  }

  private refreshActiveRedactor(active: ActiveConfigState): void {
    const refreshed = resolveConfigSecrets(active.rawConfig, {
      getSecret: (key) => this.secretStore.get(key),
      env: this.options.env,
      isStrictSecrets: false,
      filePath: this.options.configPath,
      extraSecretPointers: this.buildEffectiveExtraSecretPointers(active.rawConfig),
    })
    syncSecretsToRedactor(this.redactor, this.secretStore.listValues(), [
      ...refreshed.resolvedSecretValues,
    ])
  }

  private async persistPatchedConfig(
    nextText: string,
    nextHash: string,
    previousHash: string,
  ): Promise<void> {
    await createConfigBackup(this.options.configPath, {
      backupDir: this.options.backupDir,
      maxBackups: this.options.maxBackups,
    })
    // Record self-write hash before rename so immediate OS watch events are suppressed without race.
    this.fileWatcher?.recordSelfWriteHash(nextHash)
    try {
      await atomicWriteFile(this.options.configPath, nextText, {
        renameFn: this.options.renameFn,
        delayFn: this.options.delayFn,
        maxAttempts: this.options.maxAttempts,
        backoffStepMs: this.options.backoffStepMs,
        fileMode: this.options.fileMode,
      })
    } catch (error: unknown) {
      this.fileWatcher?.recordSelfWriteHash(previousHash)
      throw error
    }
  }

  private computeStateDiff(
    previousState: ActiveConfigState,
    evaluated: EvaluatedConfigText,
    shouldResolveEntrySchema: boolean = true,
  ): ConfigDiffResult {
    return computeConfigDiff(previousState.resolvedConfig, evaluated.resolvedConfig, {
      extraSecretPointers: this.buildCombinedExtraSecretPointers(
        previousState.rawConfig,
        evaluated.rawConfig,
      ),
      ...(shouldResolveEntrySchema
        ? { resolveEntrySchema: (entry) => this.resolveEntryConfigSchema(entry.id) }
        : {}),
    })
  }

  private async applyEvaluatedTextMutation(
    previousState: ActiveConfigState,
    nextText: string,
    metadata: {
      readonly actor: string
      readonly summary: string
      readonly isDryRun?: boolean
    },
  ): Promise<ConfigPatchResult> {
    const evaluated = this.evaluateJsoncText(nextText, true)
    if (!evaluated.isOk) {
      this.emitRejectedEvent(previousState, metadata.actor, metadata.summary, evaluated.issues)
      throw createValidationRejectionError(evaluated.issues)
    }

    const pluginIssues = await this.validateAffectedEnabledPluginEntries(
      previousState.resolvedConfig.entries,
      evaluated.resolvedConfig.entries,
    )
    if (pluginIssues.length > 0) {
      this.emitRejectedEvent(previousState, metadata.actor, metadata.summary, pluginIssues)
      throw createValidationRejectionError(pluginIssues)
    }

    const diff = this.computeStateDiff(previousState, evaluated)
    const nextRev = previousState.rev + 1
    const nextHash = computeContentHash(nextText)
    if (metadata.isDryRun) {
      return this.buildPatchResult(nextRev, nextHash, diff)
    }

    await this.persistPatchedConfig(nextText, nextHash, previousState.snapshotHash)
    const committed = this.commitState(nextRev, nextText, evaluated)
    const event = await this.reconcileCommittedDiff(
      previousState.resolvedConfig,
      committed,
      diff,
      metadata.actor,
      metadata.summary,
    )
    return this.buildPatchResult(event.rev, event.snapshotHash, diff, event.timestamp)
  }

  private async executePatch(request: ConfigPatchRequest): Promise<ConfigPatchResult> {
    const previousState = this.requireState()
    const diskText = await readFile(this.options.configPath, FILE_ENCODING)
    const merged = mergeAndApplyJsoncEdits({
      baseText: previousState.rawJsonc,
      diskText,
      expectedRev: request.expectedRev,
      currentRev: previousState.rev,
      edits: request.edits,
      filePath: this.options.configPath,
      shouldAllowThreeWayMerge: request.allowThreeWayMerge,
    })

    return this.applyEvaluatedTextMutation(previousState, merged.nextText, {
      actor: request.actor,
      summary: request.summary,
      isDryRun: request.dryRun,
    })
  }

  private async executeRawReplace(request: ConfigRawReplaceRequest): Promise<ConfigPatchResult> {
    const previousState = this.requireState()
    if (request.expectedRev !== previousState.rev) {
      throw new StaleWriteError({
        expectedRev: request.expectedRev,
        currentRev: previousState.rev,
        conflictPointers: [ROOT_CONFLICT_POINTER],
      })
    }

    return this.applyEvaluatedTextMutation(previousState, request.rawJsonc, {
      actor: request.actor,
      summary: request.summary,
      isDryRun: request.dryRun,
    })
  }

  private async readConfigTextForReload(actor: string): Promise<string> {
    try {
      return await readFile(this.options.configPath, FILE_ENCODING)
    } catch (error: unknown) {
      this.ctx
        .logger(CONFIG_LOGGER_SCOPE)
        .error(
          { err: error, actor, configPath: this.options.configPath },
          'failed to read config file during reload',
        )
      throw error
    }
  }

  private rejectDiskReload(
    previousState: ActiveConfigState,
    actor: string,
    issues: readonly ConfigValidationIssue[],
    warningMessage: string,
  ): ConfigReconciledEvent {
    this.ctx.logger(CONFIG_LOGGER_SCOPE).warn({ actor, issueCount: issues.length }, warningMessage)
    return this.emitRejectedEvent(
      previousState,
      actor,
      'Reload configuration from disk (rejected)',
      issues,
    )
  }

  private async executeReloadFromDisk(actor: string): Promise<ConfigReconciledEvent> {
    const previousState = this.requireState()
    const diskText = await this.readConfigTextForReload(actor)
    const evaluated = this.evaluateJsoncText(diskText, true)

    if (!evaluated.isOk) {
      return this.rejectDiskReload(
        previousState,
        actor,
        evaluated.issues,
        'rejected invalid disk config reload',
      )
    }

    const diff = this.computeStateDiff(previousState, evaluated)
    const nextHash = computeContentHash(diskText)
    if (nextHash === previousState.snapshotHash && diff.changedPointers.length === 0) {
      return Object.freeze({
        status: RECONCILED_STATUS_APPLIED,
        rev: previousState.rev,
        actor,
        summary: 'Reload configuration from disk (no-op)',
        level: HotReloadLevel.L0_HOT_READ,
        restartRequired: false,
        snapshotHash: previousState.snapshotHash,
        redactedPatch: [],
        changedPointers: [],
        affectedEntryIds: [],
        timestamp: Date.now(),
      })
    }

    const pluginIssues = await this.validateAffectedEnabledPluginEntries(
      previousState.resolvedConfig.entries,
      evaluated.resolvedConfig.entries,
    )
    if (pluginIssues.length > 0) {
      return this.rejectDiskReload(
        previousState,
        actor,
        pluginIssues,
        'rejected invalid plugin entry config during disk reload',
      )
    }

    const committed = this.commitState(previousState.rev + 1, diskText, evaluated)
    this.fileWatcher?.recordSelfWriteHash(committed.snapshotHash)

    return this.reconcileCommittedDiff(
      previousState.resolvedConfig,
      committed,
      diff,
      actor,
      'Reload configuration from disk',
    )
  }

  private async reconcileAfterSecretMutation(secretKey: string, summary: string): Promise<void> {
    const previousState = this.state
    if (previousState === null) {
      syncSecretsToRedactor(this.redactor, this.secretStore.listValues(), [])
      return
    }

    const evaluated = this.evaluateJsoncText(previousState.rawJsonc, false)
    if (!evaluated.isOk) {
      this.ctx
        .logger(CONFIG_LOGGER_SCOPE)
        .warn(
          { secretKey, issueCount: evaluated.issues.length },
          'skipped config reconciliation because config validation failed after secret update',
        )
      this.refreshActiveRedactor(previousState)
      return
    }

    const realDiff = this.computeStateDiff(previousState, evaluated, false)
    const referencedEntryIds = findEntryIdsReferencingSecret(previousState.rawConfig, secretKey)
    // Unreferenced secret mutations only refresh the redactor without bumping config revision.
    if (realDiff.changedPointers.length === 0 && referencedEntryIds.length === 0) {
      this.refreshActiveRedactor(previousState)
      return
    }
    const affectedEntryIds = [...new Set([...realDiff.affectedEntryIds, ...referencedEntryIds])]
    const level =
      affectedEntryIds.length > 0 && realDiff.level === HotReloadLevel.L0_HOT_READ
        ? HotReloadLevel.L1_SUBTREE_RELOAD
        : realDiff.level
    const effectiveDiff: ConfigDiffResult = {
      ...realDiff,
      level,
      restartRequired: level === HotReloadLevel.L2_PROCESS_RESTART,
      affectedEntryIds,
    }

    const committed = this.commitState(previousState.rev + 1, previousState.rawJsonc, evaluated)
    await this.reconcileCommittedDiff(
      previousState.resolvedConfig,
      committed,
      effectiveDiff,
      SECRET_UPDATE_ACTOR,
      summary,
      affectedEntryIds.length > 0,
    )
  }

  private hasDatabaseConfigChange(
    committed: ActiveConfigState,
    changedPointers: readonly string[],
  ): boolean {
    if (hasDatabaseChange(changedPointers)) return true
    const dbEntryIndex = committed.resolvedConfig.entries.findIndex(
      (entry) =>
        findSystemPluginBridgeSpec(entry.plugin)?.packageName === SystemPluginPackage.DATABASE,
    )
    if (dbEntryIndex < 0) return false
    return hasPointerAtOrUnder(changedPointers, buildEntryConfigPointer(dbEntryIndex))
  }

  private async runReconcileActions(
    committed: ActiveConfigState,
    diff: ConfigDiffResult,
    summary: string,
    shouldForceLoaderReconcile: boolean,
  ): Promise<void> {
    const isL1Reload = diff.level === HotReloadLevel.L1_SUBTREE_RELOAD
    const isL0Read = diff.level === HotReloadLevel.L0_HOT_READ
    if (isL1Reload && this.hasDatabaseConfigChange(committed, diff.changedPointers)) {
      await this.options.onDatabaseReloadRequested?.(diff.changedPointers)
    }
    if (
      (!isL0Read && !isL1Reload) ||
      (!shouldForceLoaderReconcile && !hasEntriesChange(diff.changedPointers))
    ) {
      return
    }

    const loader = this.getLoaderService()
    if (typeof loader?.reconcile === 'function') {
      await loader.reconcile(committed.resolvedConfig.entries, { reason: summary })
    }
  }

  private async reconcileCommittedDiff(
    previousConfig: ElysiaRootConfig,
    committed: ActiveConfigState,
    diff: ConfigDiffResult,
    actor: string,
    summary: string,
    shouldForceLoaderReconcile: boolean = false,
  ): Promise<ConfigReconciledEvent> {
    this.notifyWatchers(previousConfig, committed.resolvedConfig)

    const event: ConfigReconciledEvent = Object.freeze({
      status: RECONCILED_STATUS_APPLIED,
      rev: committed.rev,
      actor,
      summary,
      level: diff.level,
      restartRequired: diff.restartRequired,
      snapshotHash: committed.snapshotHash,
      redactedPatch: diff.redactedPatch,
      changedPointers: diff.changedPointers,
      affectedEntryIds: diff.affectedEntryIds,
      timestamp: Date.now(),
    })

    // Always emit config/reconciled audit even if a subtree reconciliation hook throws after commit.
    try {
      await this.runReconcileActions(committed, diff, summary, shouldForceLoaderReconcile)
    } finally {
      this.ctx.emit(CONFIG_RECONCILED_EVENT, event)
    }

    if (diff.restartRequired) {
      await this.options.onL2RestartRequested?.(event)
    }
    return event
  }

  private emitRejectedEvent(
    active: ActiveConfigState,
    actor: string,
    summary: string,
    issues: readonly ConfigValidationIssue[],
  ): ConfigReconciledEvent {
    const event: ConfigReconciledEvent = Object.freeze({
      status: RECONCILED_STATUS_REJECTED,
      rev: active.rev,
      actor,
      summary,
      level: HotReloadLevel.L0_HOT_READ,
      restartRequired: false,
      snapshotHash: active.snapshotHash,
      redactedPatch: [],
      changedPointers: [],
      affectedEntryIds: [],
      issues,
      timestamp: Date.now(),
    })
    this.ctx.emit(CONFIG_RECONCILED_EVENT, event)
    return event
  }

  private buildPatchResult(
    rev: number,
    snapshotHash: string,
    diff: ConfigDiffResult,
    reconciledAt: number = Date.now(),
  ): ConfigPatchResult {
    return {
      rev,
      snapshotHash,
      level: diff.level,
      restartRequired: diff.restartRequired,
      changedPointers: diff.changedPointers,
      affectedEntryIds: diff.affectedEntryIds,
      redactedPatch: diff.redactedPatch,
      reconciledAt,
    }
  }

  private notifyWatchers(previousConfig: ElysiaRootConfig, nextConfig: ElysiaRootConfig): void {
    for (const subscription of [...this.watchers]) {
      const previousValue = readValueAtPointer(previousConfig, subscription.pointer)
      const nextValue = readValueAtPointer(nextConfig, subscription.pointer)
      if (isJsonValueEqual(previousValue, nextValue)) continue
      try {
        subscription.listener(nextValue, previousValue)
      } catch (error: unknown) {
        this.ctx
          .logger(CONFIG_LOGGER_SCOPE)
          .warn({ err: error, pointer: subscription.pointer }, 'config watch listener failed')
      }
    }
  }
}
