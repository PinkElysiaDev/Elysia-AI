import type { z } from 'zod'
import type { ConfigEntry, ConfigValidationIssue } from '../config/types.ts'
import type { Context, PageQuery, PageResult } from '../cordis-facade.ts'
import type { FiberStatus } from '../fiber-status.ts'
import type { InstalledPluginRecord, PluginBootStage } from './manifest.ts'
import type { ProjectedConfigSchema } from './ui-meta.ts'

export {
  type ElysiaPluginManifest,
  type InstalledPluginRecord,
  type PluginBootStage,
  type PluginCategory,
  PluginKind,
} from './manifest.ts'

/** Structured error or missing-dependency diagnostic attached to a managed entry slot. */
export interface EntryDiagnostic {
  readonly code: string
  readonly message: string
  readonly stack?: string
  readonly missingServices?: readonly string[]
  readonly occurredAt: number
}

/** Immutable point-in-time runtime snapshot for a single configured plugin entry. */
export interface EntryRuntimeRecord {
  readonly id: string
  readonly plugin: string
  readonly group?: string
  readonly enabled: boolean
  readonly required: boolean
  readonly whenMatched: boolean
  readonly status: FiberStatus
  readonly epoch: number
  readonly reloadCount: number
  readonly diagnostic?: EntryDiagnostic
  readonly updatedAt: number
}

/** Summary returned by {@link LoaderService.reconcile} detailing minimal diff actions. */
export interface ReconcileDiffSummary {
  readonly added: readonly string[]
  readonly updated: readonly string[]
  readonly removed: readonly string[]
  readonly unchanged: readonly string[]
  readonly failed: readonly string[]
  readonly durationMs: number
}

/** Single debounced entry lifecycle transition inside {@link PluginStatusChangedEvent}. */
export interface PluginStatusChangeItem {
  readonly entryId: string
  readonly plugin: string
  readonly group?: string
  readonly previousStatus: FiberStatus | null
  readonly currentStatus: FiberStatus
  readonly epoch: number
  readonly missingServices: readonly string[]
  readonly errorMessage?: string
}

/** Authoritative `plugin/status-changed` event payload aggregated from Cordis `internal/status`. */
export interface PluginStatusChangedEvent {
  readonly changes: readonly PluginStatusChangeItem[]
  readonly timestamp: number
}

/** Query filters and pagination parameters accepted by {@link LoaderService.listEntries}. */
export interface EntryListQuery extends PageQuery {
  readonly group?: string
  readonly status?: FiberStatus
}

/** Optional options passed to {@link LoaderService.reconcile}. */
export interface ReconcileEntriesOptions {
  readonly reason?: string
}

/**
 * Minimal structural contract for `@elysia-ai/runtime`'s `ctx.filters` service,
 * soft-probed via `ctx.get('filters', true)` so L0 `@elysia-ai/kernel` stays
 * strictly decoupled from L2 `@elysia-ai/runtime`.
 */
export interface FilterScopeProvider {
  /**
   * Compile optional `filter` and return a scoped child Context for mounting an entry,
   * attributing dynamic `channel_rules` to `pluginId` (typically `entry.id`).
   */
  scope(ctx: Context, filter: unknown, pluginId?: string): Context
}

/** Authoritative contract for the `ctx.loader` declarative entry reconciler service. */
export interface LoaderService {
  /** Reconcile target configuration entries onto the active Cordis fiber tree. */
  reconcile(
    entries: readonly ConfigEntry[],
    options?: ReconcileEntriesOptions,
  ): Promise<ReconcileDiffSummary>
  /** Enable a single entry by ID (persisted through `ctx.config.patch()`). */
  enableEntry(id: string, actor?: string): Promise<void>
  /** Disable a single entry by ID (persisted through `ctx.config.patch()`). */
  disableEntry(id: string, actor?: string): Promise<void>
  /**
   * Force a clean dispose + remount of a single entry and return its updated record.
   *
   * @param id - Target configured entry ID.
   * @param cacheBustVersion - Optional dev-only monotonic HMR version appended as `?elysia_hmr=<version>`.
   */
  reloadEntry(id: string, cacheBustVersion?: number): Promise<EntryRuntimeRecord>
  /** Batch enable or disable all entries belonging to a logical `group`. */
  setGroupEnabled(group: string, isEnabled: boolean): Promise<ReconcileDiffSummary>
  /** Return a frozen runtime status snapshot for a single entry ID, if tracked. */
  getEntryStatus(id: string): EntryRuntimeRecord | undefined
  /** List tracked entry snapshots with optional group/status filters and pagination. */
  listEntries(query?: EntryListQuery): PageResult<EntryRuntimeRecord>
  /** Wait up to `graceMs` and return all entries remaining in `pending` or `failed` state. */
  auditPending(graceMs?: number): Promise<readonly EntryRuntimeRecord[]>
  /**
   * Permanently block new entry reconciliations/reloads and dispose all tracked entry
   * fibers in reverse mount order under the reconcile serial mutex (idempotent).
   */
  disposeAllEntries(): Promise<void>
  /** Scan all locally installed Elysia plugins without executing plugin code. */
  scanInstalledPlugins(): Promise<readonly InstalledPluginRecord[]>
  /** Resolve a single installed plugin's code-free metadata record (supports shorthand). */
  getInstalledPlugin(pluginSpecifier: string): Promise<InstalledPluginRecord | null>
  /** Lazily inspect and project a plugin's Zod v4 `Config` schema for visual form rendering. */
  inspectPluginSchema(pluginSpecifier: string): Promise<ProjectedConfigSchema | null>
  /** Validate a candidate plugin `config` object against the target plugin's Zod schema. */
  validateEntryConfig(
    pluginSpecifier: string,
    config: Readonly<Record<string, unknown>>,
    pointerPrefix?: string,
  ): Promise<readonly ConfigValidationIssue[]>
  /** Return the loaded Zod `Config` schema for an active entry ID, if available. */
  getEntryConfigSchema(id: string): z.ZodType | undefined
  /** Resolve the {@link PluginBootStage} (`control-plane` | `database` | `business`) for an entry. */
  resolveEntryBootStage(entry: ConfigEntry): Promise<PluginBootStage>
  /** Reconcile only entries belonging to the target boot stage without affecting other stages. */
  reconcileStage(
    entries: readonly ConfigEntry[],
    stage: PluginBootStage,
    options?: ReconcileEntriesOptions,
  ): Promise<ReconcileDiffSummary>
  /** Dispose all entries belonging to a specific boot stage in reverse mount order. */
  disposeEntriesByStage(stage: PluginBootStage): Promise<void>
  /** Return `true` when the entry corresponds to a protected core system plugin. */
  isEntryProtected(id: string): Promise<boolean>
}
