import type { z } from 'zod'
import { collectChangedJsonPaths } from '../config/diff-tier.ts'
import { toJsonPointer } from '../config/parser.ts'
import { collectSchemaSecretPaths, resolveConfigFieldMeta } from '../config/schema.ts'
import { AsyncSerialMutex, createValidationRejectionError } from '../config/service.ts'
import {
  ConfigDomainError,
  type ConfigEntry,
  type ConfigService,
  type ConfigValidationIssue,
  HotReloadLevel,
  WhenEvalError,
} from '../config/types.ts'
import {
  type Awaitable,
  type Context,
  type Fiber,
  type FiberHandle,
  type KernelPlugin,
  type PageResult,
  Service,
} from '../cordis-facade.ts'
import { ElysiaError, ErrorDomain, KernelErrorCode } from '../errors.ts'
import { createFiberSnapshot, FiberStatus, toFiberStatus } from '../fiber-status.ts'
import { computeEntryDiffPlan, EntryUpdateMode } from './diff.ts'
import { readInstalledPluginRecord, scanInstalledPlugins } from './local-scanner.ts'
import {
  expandPluginShorthandCandidates,
  type InstalledPluginRecord,
  isProtectedPluginPackage,
  PluginBootStage,
} from './manifest.ts'
import { type DynamicModuleImporter, loadPluginModule } from './module-resolver.ts'
import { projectPluginConfigSchema, validatePluginConfigWithSchema } from './schema-projector.ts'
import { PluginStatusAggregator, type TrackedFiberMetadata } from './status-aggregator.ts'
import type {
  EntryDiagnostic,
  EntryListQuery,
  EntryRuntimeRecord,
  FilterScopeProvider,
  LoaderService,
  ReconcileDiffSummary,
  ReconcileEntriesOptions,
} from './types.ts'
import type { ProjectedConfigSchema } from './ui-meta.ts'
import { isWhenExpressionSatisfied, type WhenEvalContext } from './when-evaluator.ts'

const LOADER_SERVICE_KEY = 'loader' as const
const CONFIG_SERVICE_KEY = 'config' as const
const CONFIG_LOGGER_SCOPE = 'config'
const FILTERS_SERVICE_KEY = 'filters' as const
const INTERNAL_SERVICE_EVENT = 'internal/service' as const
const LOADER_LOGGER_SCOPE = 'loader'
const LOADER_EFFECT_LABEL = 'loader:reconciler'
const ENTRY_SECRETS_EFFECT_PREFIX = 'loader:entry-secrets:'
const DEFAULT_LOADER_ACTOR = 'loader:api'
const DEFAULT_PAGE_LIMIT = 50
const DEFAULT_AUDIT_GRACE_MS = 0
const AUDIT_POLL_INTERVAL_MS = 10
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_NOT_FOUND = 404
const NODE_MAJOR_PARSE_RADIX = 10
const DEFAULT_NODE_MAJOR_FALLBACK = '24'
const ELYSIA_MODE_ENV_KEY = 'ELYSIA_MODE'
const PRODUCTION_NODE_ENV = 'production'
const RUNTIME_MODE_PROD = 'prod' as const
const RUNTIME_MODE_DEV = 'dev' as const
const PRODUCTION_MODE_VALUES = new Set(['production', RUNTIME_MODE_PROD])
const DEVELOPMENT_MODE_VALUES = new Set(['development', RUNTIME_MODE_DEV])
const BOOT_STAGE_MOUNT_ORDER: readonly PluginBootStage[] = [
  PluginBootStage.CONTROL_PLANE,
  PluginBootStage.DATABASE,
  PluginBootStage.BUSINESS,
]

type RuntimeMode = typeof RUNTIME_MODE_PROD | typeof RUNTIME_MODE_DEV

/** Options accepted when mounting {@link LoaderServiceImpl}. */
export interface LoaderServiceOptions {
  /** Workspace or deployment root directory bounding relative plugin module imports. */
  readonly rootDir: string
  /** Optional additional anchor directories scanned for built-in or workspace plugins. */
  readonly extraSearchDirs?: readonly string[]
  /** Optional per-boot-stage mount contexts preserving P2/P3/P4 teardown isolation. */
  readonly stageMountContexts?: Readonly<Partial<Record<PluginBootStage, Context>>>
  /** Optional static or dynamic whitelisted context for evaluating `entries[i].when`. */
  readonly getWhenContext?: () => WhenEvalContext
  /** Optional injectable pure-ESM module importer for deterministic unit tests. */
  readonly moduleImporter?: DynamicModuleImporter
  /** Coalescing window in milliseconds for `plugin/status-changed` (defaults to `50`). */
  readonly statusDebounceMs?: number
}

interface ManagedEntrySlot {
  readonly id: string
  entry: ConfigEntry
  bootStage: PluginBootStage
  moduleUrl: string
  pluginExport: KernelPlugin | null
  fiber: FiberHandle | null
  secretPointersDispose: (() => Awaitable<void>) | null
  status: FiberStatus
  epoch: number
  reloadCount: number
  isWhenMatched: boolean
  diagnostic: EntryDiagnostic | undefined
  updatedAt: number
}

function resolveRuntimeMode(explicitMode?: RuntimeMode): RuntimeMode {
  if (explicitMode !== undefined) return explicitMode
  const rawElysiaMode = process.env[ELYSIA_MODE_ENV_KEY]?.trim().toLowerCase() ?? ''
  if (PRODUCTION_MODE_VALUES.has(rawElysiaMode)) return RUNTIME_MODE_PROD
  if (DEVELOPMENT_MODE_VALUES.has(rawElysiaMode)) return RUNTIME_MODE_DEV
  return process.env.NODE_ENV === PRODUCTION_NODE_ENV ? RUNTIME_MODE_PROD : RUNTIME_MODE_DEV
}

/**
 * Build the default whitelisted context for evaluating `entries[i].when` expressions.
 *
 * Checks an explicit override first, then `ELYSIA_MODE` (`production`/`prod` -> `'prod'`,
 * `development`/`dev` -> `'dev'`), and falls back to `NODE_ENV`.
 *
 * @param mode - Optional explicit runtime mode override.
 * @returns Whitelisted {@link WhenEvalContext} exposing `process.env` and runtime metadata.
 */
export function createWhenContext(mode?: RuntimeMode): WhenEvalContext {
  const majorToken = process.versions.node.split('.')[0] ?? DEFAULT_NODE_MAJOR_FALLBACK
  return {
    env: process.env,
    platform: process.platform,
    arch: process.arch,
    nodeMajor: Number.parseInt(majorToken, NODE_MAJOR_PARSE_RADIX),
    mode: resolveRuntimeMode(mode),
    features: {},
  }
}

interface WhenEntryFailure {
  readonly entry: ConfigEntry
  readonly error: WhenEvalError
}

interface DesiredEntriesOutcome {
  readonly desired: Map<string, ConfigEntry>
  readonly whenFailures: Map<string, WhenEntryFailure>
}

type WhenConditionOutcome =
  | { readonly isOk: true; readonly isMatched: boolean }
  | { readonly isOk: false; readonly error: WhenEvalError }

function isZodSchemaLike(candidate: unknown): candidate is z.ZodType {
  return (
    candidate !== null &&
    typeof candidate === 'object' &&
    'def' in candidate &&
    typeof (candidate as { readonly safeParse?: unknown }).safeParse === 'function'
  )
}

function extractPluginConfigSchema(plugin: KernelPlugin): z.ZodType | undefined {
  if (plugin === null || (typeof plugin !== 'object' && typeof plugin !== 'function')) {
    return undefined
  }
  const candidate = (plugin as { readonly Config?: unknown }).Config
  return isZodSchemaLike(candidate) ? candidate : undefined
}

function evaluateEntryWhenCondition(
  entry: ConfigEntry,
  whenContext: WhenEvalContext,
): WhenConditionOutcome {
  if (entry.when === undefined) {
    return { isOk: true, isMatched: true }
  }
  try {
    return { isOk: true, isMatched: isWhenExpressionSatisfied(entry.when, whenContext) }
  } catch (error: unknown) {
    if (error instanceof WhenEvalError) {
      return { isOk: false, error }
    }
    throw error
  }
}

function createManagedEntrySlot(
  entry: ConfigEntry,
  status: FiberStatus,
  isWhenMatched: boolean,
  bootStage: PluginBootStage = PluginBootStage.BUSINESS,
): ManagedEntrySlot {
  return {
    id: entry.id,
    entry,
    bootStage,
    moduleUrl: '',
    pluginExport: null,
    fiber: null,
    secretPointersDispose: null,
    status,
    epoch: 0,
    reloadCount: 0,
    isWhenMatched,
    diagnostic: undefined,
    updatedAt: Date.now(),
  }
}

function createDiagnosticFromError(error: unknown, fallbackCode: string): EntryDiagnostic {
  const code =
    error instanceof ElysiaError || error instanceof ConfigDomainError ? error.code : fallbackCode
  const message = error instanceof Error ? error.message : String(error)
  const stack = error instanceof Error ? error.stack : undefined
  return stack !== undefined
    ? Object.freeze({ code, message, stack, occurredAt: Date.now() })
    : Object.freeze({ code, message, occurredAt: Date.now() })
}

function createMissingFiltersDiagnostic(): EntryDiagnostic {
  return Object.freeze({
    code: KernelErrorCode.SERVICE_UNAVAILABLE,
    message: 'Entry declares a "filter" but ctx.filters is unavailable (fail-closed)',
    missingServices: Object.freeze([FILTERS_SERVICE_KEY]),
    occurredAt: Date.now(),
  })
}

function sleepMs(durationMs: number): Promise<void> {
  return new Promise((resolveSleep) => {
    const timer = setTimeout(resolveSleep, durationMs)
    timer.unref?.()
  })
}

function syncSlotFromLiveFiber(slot: ManagedEntrySlot): void {
  if (slot.fiber === null) return
  const snapshot = createFiberSnapshot(slot.fiber)
  slot.status = snapshot.status
  slot.epoch = snapshot.epoch
  slot.updatedAt = snapshot.updatedAt
  if (snapshot.status === FiberStatus.PENDING && snapshot.waitingFor.length > 0) {
    slot.diagnostic = Object.freeze({
      code: KernelErrorCode.SERVICE_UNAVAILABLE,
      message: `Waiting for required services: ${snapshot.waitingFor.join(', ')}`,
      missingServices: snapshot.waitingFor,
      occurredAt: snapshot.updatedAt,
    })
    return
  }
  if (snapshot.status === FiberStatus.ACTIVE) {
    slot.diagnostic = undefined
    return
  }
  if (snapshot.status === FiberStatus.FAILED && snapshot.errorMessage !== undefined) {
    slot.diagnostic = Object.freeze({
      code: KernelErrorCode.RECONCILE_FAILED,
      message: snapshot.errorMessage,
      occurredAt: snapshot.updatedAt,
    })
  }
}

function createEmptyReconcileSummary(startedAt: number): ReconcileDiffSummary {
  return Object.freeze({
    added: Object.freeze([]),
    updated: Object.freeze([]),
    removed: Object.freeze([]),
    unchanged: Object.freeze([]),
    failed: Object.freeze([]),
    durationMs: Date.now() - startedAt,
  })
}

function createDisposedRecordFromEntry(entry: ConfigEntry): EntryRuntimeRecord {
  const baseRecord = {
    id: entry.id,
    plugin: entry.plugin,
    enabled: entry.enabled,
    required: entry.required ?? false,
    whenMatched: false,
    status: FiberStatus.DISPOSED,
    epoch: 0,
    reloadCount: 0,
    updatedAt: Date.now(),
  }
  return entry.group !== undefined
    ? Object.freeze({ ...baseRecord, group: entry.group })
    : Object.freeze(baseRecord)
}

function createUnknownReloadEntryError(id: string): ElysiaError {
  return new ElysiaError({
    code: KernelErrorCode.RECONCILE_FAILED,
    domain: ErrorDomain.KERNEL,
    message: `Cannot reload unknown entry "${id}"`,
    httpStatus: HTTP_STATUS_NOT_FOUND,
  })
}

function toFrozenRuntimeRecord(slot: ManagedEntrySlot): EntryRuntimeRecord {
  syncSlotFromLiveFiber(slot)
  const baseRecord = {
    id: slot.id,
    plugin: slot.entry.plugin,
    enabled: slot.entry.enabled,
    required: slot.entry.required ?? false,
    whenMatched: slot.isWhenMatched,
    status: slot.status,
    epoch: slot.epoch,
    reloadCount: slot.reloadCount,
    updatedAt: slot.updatedAt,
  }
  const withGroup =
    slot.entry.group !== undefined ? { ...baseRecord, group: slot.entry.group } : baseRecord
  const withDiagnostic =
    slot.diagnostic !== undefined ? { ...withGroup, diagnostic: slot.diagnostic } : withGroup
  return Object.freeze(withDiagnostic)
}

/**
 * Declarative `ctx.loader` service reconciling `elysia.config.json#entries` onto
 * managed Cordis Fibers with minimal diffing, single-entry failure isolation,
 * fail-closed `entry.filter` probing, and debounced `plugin/status-changed` aggregation.
 */
export class LoaderServiceImpl extends Service implements LoaderService {
  /** Cordis service key registered on `ctx.loader`. */
  static readonly provide = LOADER_SERVICE_KEY

  /** Hard dependency on `ctx.config`. */
  static readonly inject = [CONFIG_SERVICE_KEY] as const

  // Cordis wraps Service instances in a caller-tracking Proxy; TS `private` fields stay Proxy-safe.
  private readonly options: LoaderServiceOptions
  private readonly slots = new Map<string, ManagedEntrySlot>()
  private readonly mountedEntries = new Map<string, ConfigEntry>()
  private readonly disabledGroups = new Set<string>()
  private readonly pendingFilterEntryIds = new Set<string>()
  private readonly inspectedPluginCache = new Map<string, KernelPlugin>()
  private readonly fiberToEntryId = new WeakMap<object, string>()
  private readonly reconcileMutex = new AsyncSerialMutex()

  private aggregator: PluginStatusAggregator | null = null
  private lastKnownEntries: readonly ConfigEntry[] = []
  private hasReconciled = false
  private isDisposing = false

  /**
   * Construct a {@link LoaderServiceImpl} bound to a Cordis context and deployment root.
   *
   * @param ctx - Owning Cordis {@link Context} with `ctx.config` injected.
   * @param options - Root directory, optional `when` context supplier, and module importer.
   */
  constructor(ctx: Context, options: LoaderServiceOptions) {
    super(ctx, LOADER_SERVICE_KEY)
    this.options = options
  }

  /** Start `internal/status` aggregation and bind reversible Fiber cleanup to `ctx.effect`. */
  async [Service.init](): Promise<void> {
    this.ctx.effect(() => {
      this.aggregator = new PluginStatusAggregator({
        ctx: this.ctx,
        debounceMs: this.options.statusDebounceMs,
        resolveFiberMetadata: (fiber) => this.resolveTrackedFiberMeta(fiber),
      })
      this.aggregator.start()

      const offService = this.ctx.on(INTERNAL_SERVICE_EVENT, (serviceName: string) => {
        if (
          serviceName !== FILTERS_SERVICE_KEY ||
          this.isDisposing ||
          this.pendingFilterEntryIds.size === 0 ||
          this.ctx.get(FILTERS_SERVICE_KEY, true) === undefined
        ) {
          return
        }
        void this.wakePendingFilteredEntries()
      })

      return async () => {
        offService()
        this.aggregator?.stop()
        this.aggregator = null
        await this.disposeAllEntries()
      }
    }, LOADER_EFFECT_LABEL)
  }

  /**
   * Permanently block subsequent entry reconciliations/reloads and dispose all tracked
   * entry fibers in reverse mount order under the reconcile serial mutex.
   *
   * Idempotent: repeated calls after entries are already drained resolve without extra work.
   */
  async disposeAllEntries(): Promise<void> {
    this.isDisposing = true
    await this.reconcileMutex.runExclusive(async () => {
      await this.disposeAllSlots()
    })
  }

  /** Reconcile target entries onto the active Cordis fiber tree via a serial mutex. */
  async reconcile(
    entries: readonly ConfigEntry[],
    _options?: ReconcileEntriesOptions,
  ): Promise<ReconcileDiffSummary> {
    return this.runReconcileExclusive(() => this.executeReconcile(entries))
  }

  /** Enable a configured entry by ID through `ctx.config.patch()`. */
  async enableEntry(id: string, actor: string = DEFAULT_LOADER_ACTOR): Promise<void> {
    await this.setEntryEnabledViaConfig(id, true, actor)
  }

  /** Disable a configured entry by ID through `ctx.config.patch()`. */
  async disableEntry(id: string, actor: string = DEFAULT_LOADER_ACTOR): Promise<void> {
    await this.setEntryEnabledViaConfig(id, false, actor)
  }

  /** Dispose and remount a single active entry, returning its updated frozen record. */
  async reloadEntry(id: string, cacheBustVersion?: number): Promise<EntryRuntimeRecord> {
    if (this.isDisposing) {
      return this.resolveDisposingReloadRecord(id)
    }
    return this.reconcileMutex.runExclusive(async () => {
      if (this.isDisposing) {
        return this.resolveDisposingReloadRecord(id)
      }
      return this.executeReloadEntryLocked(id, cacheBustVersion)
    })
  }

  /** Enable or disable an entire logical `group` at runtime and immediately reconcile. */
  async setGroupEnabled(group: string, isEnabled: boolean): Promise<ReconcileDiffSummary> {
    if (isEnabled) {
      this.disabledGroups.delete(group)
    } else {
      this.disabledGroups.add(group)
    }
    const entries = this.hasReconciled
      ? this.lastKnownEntries
      : (this.ctx.get(CONFIG_SERVICE_KEY, true) as ConfigService).getSnapshot().data.entries
    return this.reconcile(entries, {
      reason: `group:${group}:${isEnabled ? 'enable' : 'disable'}`,
    })
  }

  /** Return a frozen runtime snapshot for a single entry ID, if tracked. */
  getEntryStatus(id: string): EntryRuntimeRecord | undefined {
    const slot = this.slots.get(id)
    return slot !== undefined ? toFrozenRuntimeRecord(slot) : undefined
  }

  /** Return a paginated, optionally filtered list of frozen entry runtime records. */
  listEntries(query?: EntryListQuery): PageResult<EntryRuntimeRecord> {
    const allRecords: EntryRuntimeRecord[] = []
    for (const slot of this.slots.values()) {
      const record = toFrozenRuntimeRecord(slot)
      if (query?.group !== undefined && record.group !== query.group) continue
      if (query?.status !== undefined && record.status !== query.status) continue
      allRecords.push(record)
    }

    const startIndex = this.resolveCursorStartIndex(allRecords, query?.cursor)
    const limit = Math.max(1, query?.limit ?? DEFAULT_PAGE_LIMIT)
    const pageItems = allRecords.slice(startIndex, startIndex + limit)
    const nextItem = allRecords[startIndex + limit]

    return Object.freeze({
      items: Object.freeze(pageItems),
      nextCursor: nextItem !== undefined ? nextItem.id : null,
    })
  }

  /** Wait up to `graceMs` for pending entries to activate, then return all pending/failed records. */
  async auditPending(
    graceMs: number = DEFAULT_AUDIT_GRACE_MS,
  ): Promise<readonly EntryRuntimeRecord[]> {
    const deadlineMs = Date.now() + Math.max(0, graceMs)
    while (this.hasPendingTrackedSlot() && Date.now() < deadlineMs) {
      await sleepMs(Math.min(AUDIT_POLL_INTERVAL_MS, Math.max(1, deadlineMs - Date.now())))
    }

    const unsettled: EntryRuntimeRecord[] = []
    for (const slot of this.slots.values()) {
      const record = toFrozenRuntimeRecord(slot)
      if (record.status === FiberStatus.PENDING || record.status === FiberStatus.FAILED) {
        unsettled.push(record)
      }
    }
    return Object.freeze(unsettled)
  }

  /** Flush any debounced `plugin/status-changed` notifications immediately. */
  flushStatusEvents(): void {
    this.aggregator?.flush()
  }

  /** Inspect the underlying Cordis Fiber UID of a tracked entry (used in diagnostics and tests). */
  getEntryFiberUid(id: string): number | null {
    return this.slots.get(id)?.fiber?.uid ?? null
  }

  /** Scan all locally installed Elysia plugins without executing plugin code. */
  async scanInstalledPlugins(): Promise<readonly InstalledPluginRecord[]> {
    return scanInstalledPlugins({
      rootDir: this.options.rootDir,
      extraSearchDirs: this.options.extraSearchDirs,
    })
  }

  /** Resolve a single installed plugin's code-free metadata record (supports shorthand). */
  async getInstalledPlugin(pluginSpecifier: string): Promise<InstalledPluginRecord | null> {
    const candidates = expandPluginShorthandCandidates(pluginSpecifier)
    for (const candidate of candidates) {
      const record = await readInstalledPluginRecord(candidate, {
        rootDir: this.options.rootDir,
        extraSearchDirs: this.options.extraSearchDirs,
      })
      if (record !== null) return record
    }
    return null
  }

  /** Return the loaded Zod `Config` schema for an active entry ID, if available. */
  getEntryConfigSchema(id: string): z.ZodType | undefined {
    const pluginExport = this.slots.get(id)?.pluginExport
    return pluginExport !== null && pluginExport !== undefined
      ? extractPluginConfigSchema(pluginExport)
      : undefined
  }

  /** Lazily inspect and project a plugin's Zod v4 `Config` schema for visual form rendering. */
  async inspectPluginSchema(pluginSpecifier: string): Promise<ProjectedConfigSchema | null> {
    const zodSchema = await this.resolvePluginZodSchema(pluginSpecifier)
    return zodSchema !== undefined ? projectPluginConfigSchema(zodSchema) : null
  }

  /** Validate a candidate plugin `config` object against the target plugin's Zod schema. */
  async validateEntryConfig(
    pluginSpecifier: string,
    config: Readonly<Record<string, unknown>>,
    pointerPrefix: string = '',
  ): Promise<readonly ConfigValidationIssue[]> {
    const zodSchema = await this.resolvePluginZodSchema(pluginSpecifier)
    if (zodSchema === undefined) return Object.freeze([])
    return validatePluginConfigWithSchema(zodSchema, config, pointerPrefix)
  }

  /** Resolve the {@link PluginBootStage} (`control-plane` | `database` | `business`) for an entry. */
  async resolveEntryBootStage(entry: ConfigEntry): Promise<PluginBootStage> {
    const existing = this.slots.get(entry.id)
    if (existing !== undefined && existing.entry.plugin === entry.plugin) {
      return existing.bootStage
    }
    const installed = await this.getInstalledPlugin(entry.plugin)
    if (installed !== null) {
      return installed.manifest.bootStage
    }
    return PluginBootStage.BUSINESS
  }

  /** Reconcile only entries belonging to the target boot stage without affecting other stages. */
  async reconcileStage(
    entries: readonly ConfigEntry[],
    stage: PluginBootStage,
    _options?: ReconcileEntriesOptions,
  ): Promise<ReconcileDiffSummary> {
    return this.runReconcileExclusive(async () => {
      const stageEntries: ConfigEntry[] = []
      for (const entry of entries) {
        const entryStage = await this.resolveEntryBootStage(entry)
        if (entryStage === stage) {
          stageEntries.push(entry)
        }
      }
      return this.executeReconcile(stageEntries, stage)
    })
  }

  /** Dispose all entries belonging to a specific boot stage in reverse mount order. */
  async disposeEntriesByStage(stage: PluginBootStage): Promise<void> {
    await this.reconcileMutex.runExclusive(async () => {
      const stageSlots = [...this.slots.values()]
        .filter((slot) => slot.bootStage === stage)
        .reverse()
      for (const slot of stageSlots) {
        this.pendingFilterEntryIds.delete(slot.id)
        this.mountedEntries.delete(slot.id)
        await this.disposeSlotFiber(slot)
        this.slots.delete(slot.id)
      }
    })
  }

  /** Return `true` when the entry corresponds to a protected core system plugin. */
  async isEntryProtected(id: string): Promise<boolean> {
    const slot = this.slots.get(id)
    const pluginSpecifier =
      slot?.entry.plugin ??
      (this.ctx.get(CONFIG_SERVICE_KEY, true) as ConfigService | undefined)
        ?.getSnapshot()
        .data.entries.find((entry) => entry.id === id)?.plugin
    if (pluginSpecifier === undefined) return false
    const installed = await this.getInstalledPlugin(pluginSpecifier)
    return isProtectedPluginPackage(installed?.packageName ?? pluginSpecifier, installed?.manifest)
  }

  private async resolvePluginZodSchema(pluginSpecifier: string): Promise<z.ZodType | undefined> {
    for (const slot of this.slots.values()) {
      if (slot.entry.plugin === pluginSpecifier && slot.pluginExport !== null) {
        return extractPluginConfigSchema(slot.pluginExport)
      }
    }
    const cached = this.inspectedPluginCache.get(pluginSpecifier)
    if (cached !== undefined) {
      return extractPluginConfigSchema(cached)
    }
    try {
      const loaded = await loadPluginModule(pluginSpecifier, {
        rootDir: this.options.rootDir,
        extraSearchDirs: this.options.extraSearchDirs,
        importer: this.options.moduleImporter,
      })
      this.inspectedPluginCache.set(pluginSpecifier, loaded.plugin)
      return extractPluginConfigSchema(loaded.plugin)
    } catch {
      return undefined
    }
  }

  private resolveTrackedFiberMeta(fiber: Fiber): TrackedFiberMetadata | undefined {
    const entryId = this.fiberToEntryId.get(fiber)
    if (entryId === undefined) return undefined
    const slot = this.slots.get(entryId)
    if (slot === undefined) return undefined
    return { entryId: slot.id, plugin: slot.entry.plugin, group: slot.entry.group }
  }

  private hasPendingTrackedSlot(): boolean {
    for (const slot of this.slots.values()) {
      syncSlotFromLiveFiber(slot)
      if (slot.status === FiberStatus.PENDING) return true
    }
    return false
  }

  private resolveCursorStartIndex(records: readonly EntryRuntimeRecord[], cursor?: string): number {
    if (cursor === undefined) return 0
    const cursorIndex = records.findIndex((record) => record.id === cursor)
    return cursorIndex >= 0 ? cursorIndex : records.length
  }

  private async setEntryEnabledViaConfig(
    id: string,
    isEnabled: boolean,
    actor: string,
  ): Promise<void> {
    const configService = this.ctx.get(CONFIG_SERVICE_KEY, true) as ConfigService
    const snapshot = configService.getSnapshot()
    const entryIndex = snapshot.data.entries.findIndex((entry) => entry.id === id)
    const entry = snapshot.data.entries[entryIndex]
    if (entry === undefined) {
      throw new ElysiaError({
        code: KernelErrorCode.RECONCILE_FAILED,
        domain: ErrorDomain.KERNEL,
        message: `Entry "${id}" not found in configuration`,
        httpStatus: HTTP_STATUS_NOT_FOUND,
      })
    }
    if (isEnabled) {
      const issues = await this.validateEntryConfig(
        entry.plugin,
        entry.config,
        toJsonPointer(['entries', entryIndex, 'config']),
      )
      if (issues.length > 0) {
        this.ctx
          .logger(CONFIG_LOGGER_SCOPE)
          .warn(
            { entryId: id, plugin: entry.plugin, issueCount: issues.length },
            `启用插件实例「${id}」(${entry.plugin}) 失败：请先补全必填配置`,
          )
        throw createValidationRejectionError(issues)
      }
    }
    await configService.patch({
      expectedRev: snapshot.rev,
      actor,
      summary: `${isEnabled ? 'Enable' : 'Disable'} entry "${id}"`,
      edits: [{ path: ['entries', entryIndex, 'enabled'], value: isEnabled }],
    })
  }

  private async runReconcileExclusive(
    task: () => Promise<ReconcileDiffSummary>,
  ): Promise<ReconcileDiffSummary> {
    if (this.isDisposing) {
      return createEmptyReconcileSummary(Date.now())
    }
    return this.reconcileMutex.runExclusive(async () => {
      if (this.isDisposing) {
        return createEmptyReconcileSummary(Date.now())
      }
      return task()
    })
  }

  private resolveDisposingReloadRecord(id: string): EntryRuntimeRecord {
    const slot = this.slots.get(id)
    if (slot !== undefined) {
      const snapshot = toFrozenRuntimeRecord(slot)
      return Object.freeze({ ...snapshot, status: FiberStatus.DISPOSED })
    }
    const lastKnown = this.lastKnownEntries.find((entry) => entry.id === id)
    if (lastKnown !== undefined) {
      return createDisposedRecordFromEntry(lastKnown)
    }
    throw createUnknownReloadEntryError(id)
  }

  private async executeReloadEntryLocked(
    id: string,
    cacheBustVersion?: number,
  ): Promise<EntryRuntimeRecord> {
    const slot = this.slots.get(id)
    if (slot === undefined) {
      throw createUnknownReloadEntryError(id)
    }
    if (!this.mountedEntries.has(id)) {
      throw new ElysiaError({
        code: KernelErrorCode.RECONCILE_FAILED,
        domain: ErrorDomain.KERNEL,
        message: `Cannot reload inactive entry "${id}" (disabled, group paused, or "when" unmatched)`,
        httpStatus: HTTP_STATUS_BAD_REQUEST,
      })
    }
    await this.disposeSlotFiber(slot)
    if (this.isDisposing) {
      this.mountedEntries.delete(slot.id)
      return toFrozenRuntimeRecord(slot)
    }
    slot.reloadCount += 1
    await this.mountSlot(slot, cacheBustVersion)
    if (this.isDisposing) {
      this.mountedEntries.delete(slot.id)
      return toFrozenRuntimeRecord(slot)
    }
    this.mountedEntries.set(slot.id, slot.entry)
    return toFrozenRuntimeRecord(slot)
  }

  private recordLastKnownEntries(
    entries: readonly ConfigEntry[],
    onlyStage?: PluginBootStage,
  ): void {
    if (onlyStage === undefined) {
      this.lastKnownEntries = entries
    } else {
      const mergedById = new Map<string, ConfigEntry>(
        this.lastKnownEntries.map((entry) => [entry.id, entry]),
      )
      for (const entry of entries) {
        mergedById.set(entry.id, entry)
      }
      this.lastKnownEntries = [...mergedById.values()]
    }
    this.hasReconciled = true
  }

  private async applyAddedEntries(
    addedEntries: readonly ConfigEntry[],
    stageByEntryId: ReadonlyMap<string, PluginBootStage>,
    failedIds: string[],
  ): Promise<boolean> {
    const orderedAdded = [...addedEntries].sort(
      (leftEntry, rightEntry) =>
        BOOT_STAGE_MOUNT_ORDER.indexOf(
          stageByEntryId.get(leftEntry.id) ?? PluginBootStage.BUSINESS,
        ) -
        BOOT_STAGE_MOUNT_ORDER.indexOf(
          stageByEntryId.get(rightEntry.id) ?? PluginBootStage.BUSINESS,
        ),
    )

    for (const addedEntry of orderedAdded) {
      if (this.isDisposing) return false
      const slot = this.ensureSlot(
        addedEntry,
        true,
        stageByEntryId.get(addedEntry.id) ?? PluginBootStage.BUSINESS,
      )
      const isSuccess = await this.mountSlot(slot)
      if (this.isDisposing) return false
      this.mountedEntries.set(addedEntry.id, addedEntry)
      if (!isSuccess) failedIds.push(addedEntry.id)
    }
    return true
  }

  private async applyUpdatedEntries(
    updatedItems: readonly { readonly entry: ConfigEntry; readonly mode: EntryUpdateMode }[],
    failedIds: string[],
  ): Promise<boolean> {
    for (const updateItem of updatedItems) {
      if (this.isDisposing) return false
      const previousEntry = this.mountedEntries.get(updateItem.entry.id)
      const isSuccess = await this.applyEntryUpdate(
        updateItem.entry,
        updateItem.mode,
        previousEntry,
      )
      if (this.isDisposing) return false
      this.mountedEntries.set(updateItem.entry.id, updateItem.entry)
      if (!isSuccess) failedIds.push(updateItem.entry.id)
    }
    return true
  }

  private refreshUnchangedEntries(
    unchangedIds: readonly string[],
    desiredEntries: ReadonlyMap<string, ConfigEntry>,
  ): void {
    for (const unchangedId of unchangedIds) {
      const desired = desiredEntries.get(unchangedId)
      if (desired === undefined) continue
      const slot = this.slots.get(unchangedId)
      if (slot !== undefined) {
        const hasMetadataChange =
          slot.entry.group !== desired.group || slot.entry.required !== desired.required
        slot.entry = desired
        if (hasMetadataChange) {
          slot.updatedAt = Date.now()
        }
      }
      this.mountedEntries.set(unchangedId, desired)
    }
  }

  private async executeReconcile(
    entries: readonly ConfigEntry[],
    onlyStage?: PluginBootStage,
  ): Promise<ReconcileDiffSummary> {
    const startedAt = Date.now()
    this.recordLastKnownEntries(entries, onlyStage)

    const stageByEntryId = new Map<string, PluginBootStage>()
    for (const entry of entries) {
      stageByEntryId.set(entry.id, onlyStage ?? (await this.resolveEntryBootStage(entry)))
    }

    const { desired: desiredEntries, whenFailures } = this.computeDesiredEntries(
      entries,
      stageByEntryId,
      onlyStage,
    )
    const mountedSubset =
      onlyStage === undefined
        ? this.mountedEntries
        : new Map(
            [...this.mountedEntries.entries()].filter(
              ([id]) => this.slots.get(id)?.bootStage === onlyStage,
            ),
          )
    const diffPlan = computeEntryDiffPlan(mountedSubset, desiredEntries)
    const failedIds: string[] = []

    for (const removedId of diffPlan.removed) {
      if (this.isDisposing) return createEmptyReconcileSummary(startedAt)
      await this.deactivateEntry(removedId, entries)
    }

    for (const [failedId, failure] of whenFailures) {
      const slot = this.ensureSlot(
        failure.entry,
        false,
        stageByEntryId.get(failure.entry.id) ?? PluginBootStage.BUSINESS,
      )
      this.markSlotFailed(slot, failure.error)
      failedIds.push(failedId)
    }

    const isAddCompleted = await this.applyAddedEntries(diffPlan.added, stageByEntryId, failedIds)
    if (!isAddCompleted) return createEmptyReconcileSummary(startedAt)

    const isUpdateCompleted = await this.applyUpdatedEntries(diffPlan.updated, failedIds)
    if (!isUpdateCompleted) return createEmptyReconcileSummary(startedAt)

    this.refreshUnchangedEntries(diffPlan.unchanged, desiredEntries)

    return Object.freeze({
      added: diffPlan.added.map((entry) => entry.id),
      updated: diffPlan.updated.map((updateItem) => updateItem.entry.id),
      removed: diffPlan.removed,
      unchanged: diffPlan.unchanged,
      failed: Object.freeze(failedIds),
      durationMs: Date.now() - startedAt,
    })
  }

  private computeDesiredEntries(
    entries: readonly ConfigEntry[],
    stageByEntryId: ReadonlyMap<string, PluginBootStage>,
    onlyStage?: PluginBootStage,
  ): DesiredEntriesOutcome {
    const whenContext = (this.options.getWhenContext ?? createWhenContext)()
    const desired = new Map<string, ConfigEntry>()
    const whenFailures = new Map<string, WhenEntryFailure>()
    const presentIds = new Set<string>()

    for (const entry of entries) {
      presentIds.add(entry.id)
      const isGroupDisabled = entry.group !== undefined && this.disabledGroups.has(entry.group)
      const whenOutcome = evaluateEntryWhenCondition(entry, whenContext)
      if (!whenOutcome.isOk) {
        whenFailures.set(entry.id, { entry, error: whenOutcome.error })
        continue
      }
      if (entry.enabled && !isGroupDisabled && whenOutcome.isMatched) {
        desired.set(entry.id, entry)
        continue
      }
      this.recordInactiveSlot(
        entry,
        whenOutcome.isMatched,
        stageByEntryId.get(entry.id) ?? PluginBootStage.BUSINESS,
      )
    }

    this.pruneRemovedInactiveSlots(presentIds, onlyStage)
    return { desired, whenFailures }
  }

  private pruneRemovedInactiveSlots(
    presentIds: ReadonlySet<string>,
    onlyStage?: PluginBootStage,
  ): void {
    for (const [existingId, slot] of [...this.slots.entries()]) {
      if (onlyStage !== undefined && slot.bootStage !== onlyStage) continue
      if (!presentIds.has(existingId) && !this.mountedEntries.has(existingId)) {
        this.slots.delete(existingId)
      }
    }
  }

  private recordInactiveSlot(
    entry: ConfigEntry,
    isWhenMatched: boolean,
    bootStage: PluginBootStage,
  ): void {
    const slot = this.slots.get(entry.id)
    if (slot === undefined) {
      this.slots.set(
        entry.id,
        createManagedEntrySlot(entry, FiberStatus.DISPOSED, isWhenMatched, bootStage),
      )
      return
    }
    slot.entry = entry
    slot.bootStage = bootStage
    slot.isWhenMatched = isWhenMatched
    if (slot.fiber === null && slot.status === FiberStatus.FAILED) {
      slot.status = FiberStatus.DISPOSED
      slot.diagnostic = undefined
      slot.updatedAt = Date.now()
    }
  }

  private ensureSlot(
    entry: ConfigEntry,
    isWhenMatched: boolean,
    bootStage: PluginBootStage = PluginBootStage.BUSINESS,
  ): ManagedEntrySlot {
    const existing = this.slots.get(entry.id)
    if (existing !== undefined) {
      existing.entry = entry
      existing.bootStage = bootStage
      existing.isWhenMatched = isWhenMatched
      return existing
    }
    const created = createManagedEntrySlot(entry, FiberStatus.PENDING, isWhenMatched, bootStage)
    this.slots.set(entry.id, created)
    return created
  }

  private async deactivateEntry(
    entryId: string,
    allEntries: readonly ConfigEntry[],
  ): Promise<void> {
    this.pendingFilterEntryIds.delete(entryId)
    this.mountedEntries.delete(entryId)
    const slot = this.slots.get(entryId)
    if (slot === undefined) return
    await this.disposeSlotFiber(slot)

    const isStillDeclared = allEntries.some((entry) => entry.id === entryId)
    if (!isStillDeclared) {
      this.slots.delete(entryId)
    }
  }

  private async applyEntryUpdate(
    entry: ConfigEntry,
    mode: EntryUpdateMode,
    previousEntry?: ConfigEntry,
  ): Promise<boolean> {
    const slot = this.ensureSlot(entry, true, this.slots.get(entry.id)?.bootStage)
    slot.reloadCount += 1

    if (mode === EntryUpdateMode.CONFIG_ONLY && slot.fiber !== null) {
      if (await this.tryReactiveL0Update(slot, previousEntry?.config, entry.config)) {
        return true
      }
      try {
        await slot.fiber.update(entry.config)
        syncSlotFromLiveFiber(slot)
        return slot.status !== FiberStatus.FAILED
      } catch (error: unknown) {
        this.markSlotFailed(slot, error)
        return false
      }
    }

    await this.disposeSlotFiber(slot)
    return this.mountSlot(slot)
  }

  private async tryReactiveL0Update(
    slot: ManagedEntrySlot,
    previousConfig: Readonly<Record<string, unknown>> | undefined,
    nextConfig: Readonly<Record<string, unknown>>,
  ): Promise<boolean> {
    if (previousConfig === undefined || slot.pluginExport === null) return false
    const onConfigUpdate = (
      slot.pluginExport as { readonly onConfigUpdate?: (config: unknown) => Awaitable<void> }
    ).onConfigUpdate
    if (typeof onConfigUpdate !== 'function') return false

    const configSchema = extractPluginConfigSchema(slot.pluginExport)
    if (configSchema === undefined) return false

    const changedPointers = collectChangedJsonPaths(previousConfig, nextConfig)
    if (changedPointers.length === 0) return true

    const isAllL0 = changedPointers.every(
      (segments) =>
        resolveConfigFieldMeta(segments, configSchema).reloadTier === HotReloadLevel.L0_HOT_READ,
    )
    if (!isAllL0) return false

    try {
      const parsedNext = configSchema.parse(nextConfig)
      await onConfigUpdate(parsedNext)
      slot.updatedAt = Date.now()
      return true
    } catch (error: unknown) {
      this.markSlotFailed(slot, error)
      return false
    }
  }

  private async mountSlot(slot: ManagedEntrySlot, cacheBustVersion?: number): Promise<boolean> {
    if (this.isDisposing) return false
    let mountContext: Context
    let loadedPlugin: KernelPlugin
    try {
      const loaded = await loadPluginModule(slot.entry.plugin, {
        rootDir: this.options.rootDir,
        extraSearchDirs: this.options.extraSearchDirs,
        cacheBustVersion,
        importer: this.options.moduleImporter,
      })
      if (this.isDisposing) return false
      slot.moduleUrl = loaded.moduleUrl
      slot.pluginExport = loaded.plugin
      this.inspectedPluginCache.set(slot.entry.plugin, loaded.plugin)
      loadedPlugin = loaded.plugin
      await this.registerPluginSecretPointers(slot, loadedPlugin)
      if (this.isDisposing) return false
      const scoped = this.resolveMountContext(slot)
      if (scoped === null) return true
      mountContext = scoped
    } catch (error: unknown) {
      this.markSlotFailed(slot, error)
      return false
    }

    return this.mountFiberAndSettle(slot, mountContext, loadedPlugin)
  }

  private async disposeSlotSecretPointers(slot: ManagedEntrySlot): Promise<void> {
    const dispose = slot.secretPointersDispose
    slot.secretPointersDispose = null
    if (dispose === null) return
    try {
      await dispose()
    } catch (error: unknown) {
      this.ctx
        .logger(LOADER_LOGGER_SCOPE)
        .warn({ err: error, entryId: slot.id }, 'failed to unregister entry secret pointers')
    }
  }

  private async registerPluginSecretPointers(
    slot: ManagedEntrySlot,
    plugin: KernelPlugin,
  ): Promise<void> {
    await this.disposeSlotSecretPointers(slot)
    const configSchema = extractPluginConfigSchema(plugin)
    if (configSchema === undefined) return

    const secretPaths = collectSchemaSecretPaths(configSchema)
    if (secretPaths.length === 0) return

    const configService = this.ctx.get(CONFIG_SERVICE_KEY, true) as ConfigService | undefined
    if (configService?.registerExtraSecretPointers === undefined) return

    const relativePointers = secretPaths.map((segments) => toJsonPointer(segments))
    const unregister = configService.registerExtraSecretPointers(slot.id, relativePointers)
    try {
      const effectDispose = this.ctx.effect(
        () => () => {
          unregister()
        },
        `${ENTRY_SECRETS_EFFECT_PREFIX}${slot.id}`,
      )
      slot.secretPointersDispose = () => {
        unregister()
        return effectDispose()
      }
    } catch (error: unknown) {
      unregister()
      throw error
    }
  }

  private recordSlotTransition(
    slot: ManagedEntrySlot,
    previousStatus: FiberStatus | null,
    currentStatus: FiberStatus,
    missingServices: readonly string[],
    errorMessage?: string,
  ): void {
    this.aggregator?.recordTransition({
      entryId: slot.id,
      plugin: slot.entry.plugin,
      group: slot.entry.group,
      previousStatus,
      currentStatus,
      epoch: slot.epoch,
      missingServices,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
    })
  }

  private resolveMountContext(slot: ManagedEntrySlot): Context | null {
    const baseContext = this.options.stageMountContexts?.[slot.bootStage] ?? this.ctx
    const filterService = this.ctx.get(FILTERS_SERVICE_KEY, true) as FilterScopeProvider | undefined
    if (slot.entry.filter === undefined) {
      return filterService !== undefined && slot.bootStage === PluginBootStage.BUSINESS
        ? filterService.scope(baseContext, undefined, slot.id)
        : baseContext
    }

    // Fail-closed: never widen a filtered entry to unscoped global context if ctx.filters is absent.
    if (filterService === undefined) {
      this.pendingFilterEntryIds.add(slot.id)
      const previousStatus = slot.status
      slot.status = FiberStatus.PENDING
      slot.diagnostic = createMissingFiltersDiagnostic()
      slot.updatedAt = Date.now()
      this.recordSlotTransition(slot, previousStatus, FiberStatus.PENDING, [FILTERS_SERVICE_KEY])
      return null
    }
    return filterService.scope(baseContext, slot.entry.filter, slot.id)
  }

  private async wakePendingFilteredEntries(): Promise<void> {
    await this.reconcileMutex.runExclusive(async () => {
      if (this.isDisposing || this.ctx.get(FILTERS_SERVICE_KEY, true) === undefined) return
      const candidateIds = [...this.pendingFilterEntryIds]
      for (const entryId of candidateIds) {
        if (this.isDisposing) return
        this.pendingFilterEntryIds.delete(entryId)
        const mountedEntry = this.mountedEntries.get(entryId)
        const slot = this.slots.get(entryId)
        if (
          mountedEntry === undefined ||
          !mountedEntry.enabled ||
          slot === undefined ||
          slot.fiber !== null ||
          slot.status !== FiberStatus.PENDING
        ) {
          continue
        }
        const previousStatus = slot.status
        const isSuccess = await this.mountSlot(slot)
        if (this.isDisposing) return
        this.mountedEntries.set(entryId, slot.entry)
        if (isSuccess && slot.status !== previousStatus) {
          this.recordSlotTransition(
            slot,
            previousStatus,
            slot.status,
            slot.diagnostic?.missingServices ?? [],
          )
        }
      }
      this.aggregator?.flush()
    })
  }

  private async mountFiberAndSettle(
    slot: ManagedEntrySlot,
    mountContext: Context,
    pluginExport: KernelPlugin,
  ): Promise<boolean> {
    if (this.isDisposing) return false
    this.pendingFilterEntryIds.delete(slot.id)
    try {
      const mountedFiber = mountContext.registry.plugin(
        pluginExport as never,
        slot.entry.config as never,
      )
      slot.fiber = mountedFiber
      this.trackFiberOwnership(mountedFiber, slot.id)

      if (toFiberStatus(mountedFiber.state) === FiberStatus.PENDING) {
        syncSlotFromLiveFiber(slot)
        this.recordSlotTransition(
          slot,
          null,
          FiberStatus.PENDING,
          slot.diagnostic?.missingServices ?? [],
        )
        return true
      }

      await Promise.resolve(mountedFiber)
      syncSlotFromLiveFiber(slot)
      return slot.status !== FiberStatus.FAILED
    } catch (error: unknown) {
      this.markSlotFailed(slot, error)
      return false
    }
  }

  private trackFiberOwnership(mountedFiber: FiberHandle, entryId: string): void {
    this.fiberToEntryId.set(mountedFiber, entryId)
    const rawFiber: unknown = Object.getPrototypeOf(mountedFiber)
    if (rawFiber !== null && typeof rawFiber === 'object') {
      this.fiberToEntryId.set(rawFiber, entryId)
    }
  }

  private markSlotFailed(slot: ManagedEntrySlot, error: unknown): void {
    const previousStatus = slot.status
    const diagnostic = createDiagnosticFromError(error, KernelErrorCode.RECONCILE_FAILED)
    slot.status = FiberStatus.FAILED
    slot.diagnostic = diagnostic
    slot.updatedAt = diagnostic.occurredAt
    this.ctx
      .logger(LOADER_LOGGER_SCOPE)
      .error({ err: error, entryId: slot.id, plugin: slot.entry.plugin }, diagnostic.message)
    this.recordSlotTransition(slot, previousStatus, FiberStatus.FAILED, [], diagnostic.message)
  }

  private async disposeSlotFiber(slot: ManagedEntrySlot): Promise<void> {
    const activeFiber = slot.fiber
    slot.fiber = null
    if (activeFiber !== null) {
      try {
        await activeFiber.dispose()
      } catch (error: unknown) {
        this.ctx
          .logger(LOADER_LOGGER_SCOPE)
          .warn({ err: error, entryId: slot.id }, 'failed to dispose entry fiber cleanly')
      }
    }
    await this.disposeSlotSecretPointers(slot)
    slot.status = FiberStatus.DISPOSED
    slot.diagnostic = undefined
    slot.updatedAt = Date.now()
  }

  private async disposeAllSlots(): Promise<void> {
    const orderedSlots = [...this.slots.values()].reverse()
    for (const slot of orderedSlots) {
      await this.disposeSlotFiber(slot)
    }
    this.pendingFilterEntryIds.clear()
    this.slots.clear()
    this.mountedEntries.clear()
  }
}
