import { readFile } from 'node:fs/promises'
import { type Context, type Disposable, Service } from '../cordis-facade.ts'
import { ElysiaError, ErrorDomain } from '../errors.ts'
import type { LoaderService } from '../loader/types.ts'
import { createSecretRedactor } from '../logging/redactor.ts'
import type { SecretRedactor } from '../logging/types.ts'
import { type ConfigDiffResult, computeConfigDiff, isJsonValueEqual } from './diff-tier.ts'
import { formatValidationIssues, fromJsonPointer, validateConfigDocument } from './parser.ts'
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
  ConfigErrorCode,
  ConfigParseError,
  type ConfigPatchRequest,
  type ConfigPatchResult,
  type ConfigRawReplaceRequest,
  type ConfigReconciledEvent,
  type ConfigService,
  type ConfigSnapshot,
  type ConfigValidationIssue,
  type ConfigValidationResult,
  type ConfigWatchUnsubscribe,
  type ElysiaRootConfig,
  HotReloadLevel,
  type MaskedConfigSnapshot,
  type RedactedPatchItem,
  StaleWriteError,
} from './types.ts'
import { ConfigFileWatcher, type DirectoryWatchFactory } from './watcher.ts'
import {
  type AtomicWriteOptions,
  atomicWriteFile,
  type ConfigBackupOptions,
  computeContentHash,
  createConfigBackup,
  mergeAndApplyJsoncEdits,
} from './writer.ts'

const CONFIG_SERVICE_KEY = 'config' as const
const LOADER_SERVICE_KEY = 'loader' as const
const CONFIG_LOGGER_SCOPE = 'config'
const CONFIG_RECONCILED_EVENT = 'config/reconciled' as const
const INITIAL_REVISION = 1
const FILE_ENCODING = 'utf8'
const DEFAULT_DISK_RELOAD_ACTOR = 'disk:watcher'
const SECRET_UPDATE_ACTOR = 'config:secret'
const DATABASE_POINTER_PREFIX = '/database/'
const ENTRIES_POINTER_PREFIX = '/entries'
const WILDCARD_CHAR = '*'
const HTTP_STATUS_BAD_REQUEST = 400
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
  readonly ok: true
  readonly rawConfig: ElysiaRootConfig
  readonly resolvedConfig: ElysiaRootConfig
  readonly resolvedSecretValues: readonly string[]
  readonly warnings: readonly ConfigValidationIssue[]
}

interface FailedConfigText {
  readonly ok: false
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
    for (const item of value) {
      deepFreezeValue(item)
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

function createValidationRejectionError(issues: readonly ConfigValidationIssue[]): Error {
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

function hasDatabaseChange(changedPointers: readonly string[]): boolean {
  return changedPointers.some((pointer) => pointer.startsWith(DATABASE_POINTER_PREFIX))
}

function hasEntriesChange(changedPointers: readonly string[]): boolean {
  return changedPointers.some(
    (pointer) =>
      pointer === ENTRIES_POINTER_PREFIX || pointer.startsWith(`${ENTRIES_POINTER_PREFIX}/`),
  )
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
    if (!evaluated.ok) {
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
    return evaluated.ok ? { ok: true, issues: [] } : { ok: false, issues: evaluated.issues }
  }

  /** Execute the 6-step optimistic-locked, comment-preserving configuration patch protocol. */
  async patch(request: ConfigPatchRequest): Promise<ConfigPatchResult> {
    return this.writeMutex.runExclusive(() => this.executePatch(request))
  }

  /**
   * Atomically replace the full raw JSONC document inside `writeMutex` with optimistic
   * revision checking, secret resolution, backup creation, and full L0/L1/L2 reconciliation.
   */
  async replaceRawJsonc(request: ConfigRawReplaceRequest): Promise<ConfigPatchResult> {
    return this.writeMutex.runExclusive(() => this.executeRawReplace(request))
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
      return { ok: false, issues: parsed.issues }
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
      return { ok: false, issues: secretOutcome.issues }
    }
    return {
      ok: true,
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

    const evaluated = this.evaluateJsoncText(merged.nextText, true)
    if (!evaluated.ok) {
      this.emitRejectedEvent(previousState, request.actor, request.summary, evaluated.issues)
      throw createValidationRejectionError(evaluated.issues)
    }

    const diff = computeConfigDiff(previousState.resolvedConfig, evaluated.resolvedConfig, {
      extraSecretPointers: this.buildCombinedExtraSecretPointers(
        previousState.rawConfig,
        evaluated.rawConfig,
      ),
    })
    const nextRev = previousState.rev + 1
    const nextHash = computeContentHash(merged.nextText)
    if (request.dryRun) {
      return this.buildPatchResult(nextRev, nextHash, diff)
    }

    await this.persistPatchedConfig(merged.nextText, nextHash, previousState.snapshotHash)
    const committed = this.commitState(nextRev, merged.nextText, evaluated)
    const event = await this.reconcileCommittedDiff(
      previousState.resolvedConfig,
      committed,
      diff,
      request.actor,
      request.summary,
    )
    return this.buildPatchResult(event.rev, event.snapshotHash, diff, event.timestamp)
  }

  private async executeRawReplace(request: ConfigRawReplaceRequest): Promise<ConfigPatchResult> {
    const previousState = this.requireState()
    if (request.expectedRev !== previousState.rev) {
      throw new StaleWriteError({
        expectedRev: request.expectedRev,
        currentRev: previousState.rev,
        conflictPointers: [''],
      })
    }

    const evaluated = this.evaluateJsoncText(request.rawJsonc, true)
    if (!evaluated.ok) {
      this.emitRejectedEvent(previousState, request.actor, request.summary, evaluated.issues)
      throw createValidationRejectionError(evaluated.issues)
    }

    const diff = computeConfigDiff(previousState.resolvedConfig, evaluated.resolvedConfig, {
      extraSecretPointers: this.buildCombinedExtraSecretPointers(
        previousState.rawConfig,
        evaluated.rawConfig,
      ),
    })
    const nextRev = previousState.rev + 1
    const nextHash = computeContentHash(request.rawJsonc)
    if (request.dryRun) {
      return this.buildPatchResult(nextRev, nextHash, diff)
    }

    await this.persistPatchedConfig(request.rawJsonc, nextHash, previousState.snapshotHash)
    const committed = this.commitState(nextRev, request.rawJsonc, evaluated)
    const event = await this.reconcileCommittedDiff(
      previousState.resolvedConfig,
      committed,
      diff,
      request.actor,
      request.summary,
    )
    return this.buildPatchResult(event.rev, event.snapshotHash, diff, event.timestamp)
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

  private async executeReloadFromDisk(actor: string): Promise<ConfigReconciledEvent> {
    const previousState = this.requireState()
    const diskText = await this.readConfigTextForReload(actor)
    const evaluated = this.evaluateJsoncText(diskText, true)

    if (!evaluated.ok) {
      this.ctx
        .logger(CONFIG_LOGGER_SCOPE)
        .warn({ actor, issueCount: evaluated.issues.length }, 'rejected invalid disk config reload')
      return this.emitRejectedEvent(
        previousState,
        actor,
        'Reload configuration from disk (rejected)',
        evaluated.issues,
      )
    }

    const diff = computeConfigDiff(previousState.resolvedConfig, evaluated.resolvedConfig, {
      extraSecretPointers: this.buildCombinedExtraSecretPointers(
        previousState.rawConfig,
        evaluated.rawConfig,
      ),
    })
    const nextHash = computeContentHash(diskText)
    if (nextHash === previousState.snapshotHash && diff.changedPointers.length === 0) {
      return Object.freeze({
        status: 'applied',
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
    if (!evaluated.ok) {
      this.ctx
        .logger(CONFIG_LOGGER_SCOPE)
        .warn(
          { secretKey, issueCount: evaluated.issues.length },
          'skipped config reconciliation because config validation failed after secret update',
        )
      this.refreshActiveRedactor(previousState)
      return
    }

    const realDiff = computeConfigDiff(previousState.resolvedConfig, evaluated.resolvedConfig, {
      extraSecretPointers: this.buildCombinedExtraSecretPointers(
        previousState.rawConfig,
        evaluated.rawConfig,
      ),
    })
    const referencedEntryIds = findEntryIdsReferencingSecret(previousState.rawConfig, secretKey)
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

  private async runL1SubtreeActions(
    committed: ActiveConfigState,
    diff: ConfigDiffResult,
    summary: string,
    shouldForceLoaderReconcile: boolean,
  ): Promise<void> {
    if (hasDatabaseChange(diff.changedPointers)) {
      await this.options.onDatabaseReloadRequested?.(diff.changedPointers)
    }
    if (!shouldForceLoaderReconcile && !hasEntriesChange(diff.changedPointers)) return

    const loader = this.ctx.get(LOADER_SERVICE_KEY, true) as LoaderService | undefined
    if (loader !== undefined) {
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
      status: 'applied',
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

    // Always emit config/reconciled audit even if an L1 subtree hook throws after disk commit.
    try {
      if (diff.level === HotReloadLevel.L1_SUBTREE_RELOAD) {
        await this.runL1SubtreeActions(committed, diff, summary, shouldForceLoaderReconcile)
      }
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
    const emptyPatch: readonly RedactedPatchItem[] = []
    const event: ConfigReconciledEvent = Object.freeze({
      status: 'rejected',
      rev: active.rev,
      actor,
      summary,
      level: HotReloadLevel.L0_HOT_READ,
      restartRequired: false,
      snapshotHash: active.snapshotHash,
      redactedPatch: emptyPatch,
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
