import type {
  ControlPlanePluginEntryView,
  PluginsGetDetailOutput,
} from '@elysia-ai/webui/contracts'
import type { QueryClient } from '@tanstack/react-query'
import { extractErrorMessage } from './display-labels.ts'
import {
  type ControlPlaneRpcClient,
  isConfigConflictError,
  STUDIO_QUERY_KEYS,
} from './rpc-client.ts'
import { areJsonValuesEqual } from './unsaved-draft-diff.ts'

/** User-facing warning displayed when a `409 CONFIG_CONFLICT` involves real remote changes on the same target. */
export const ENTRY_CONFLICT_REFRESHED_MESSAGE =
  '配置已被其他会话修改，已同步最新版本号；请核对后重新保存'

/** Normalized user-facing feedback derived from a config mutation error. */
export interface ConfigMutationErrorFeedback {
  /** Whether the error originated from an optimistic revision conflict (`409 CONFIG_CONFLICT`). */
  readonly isConflict: boolean
  /** Notification tone suited for toasts and inline banners. */
  readonly tone: 'warn' | 'error'
  /** User-facing message describing the failure or conflict refresh. */
  readonly message: string
}

/** Parameters accepted by {@link executeWithNonConflictingRevRetry}. */
export interface ExecuteWithRevRetryParams<TResult> {
  /** Control plane RPC client used to fetch fresh plugin details on conflict. */
  readonly rpcClient: ControlPlaneRpcClient
  /** TanStack QueryClient whose plugin detail caches are refreshed immediately on conflict. */
  readonly queryClient: QueryClient
  /** Canonical package name or entry ID queried via `plugins/getDetail`. */
  readonly pluginOrEntryId: string
  /** Optional query-key alias (e.g. route param) kept in sync alongside `pluginOrEntryId`. */
  readonly cacheKeyPluginId?: string
  /** Initial config revision sent on the first attempt. */
  readonly initialRev: number
  /** Mutation executor parameterized by the config revision to pass as `expectedRev`. */
  readonly execute: (expectedRev: number) => Promise<TResult>
  /** Guard returning `true` only when the remote revision change did not touch the target being mutated. */
  readonly canRetryWithFreshDetail: (freshDetail: PluginsGetDetailOutput) => boolean
}

/**
 * Classify a config mutation error into user-facing feedback, normalizing
 * `409 CONFIG_CONFLICT` to the canonical refreshed-revision warning.
 *
 * @param error - Unknown thrown error from a config mutation RPC.
 * @param fallbackMessage - Fallback message when `error` is not an `Error` instance.
 * @returns Normalized conflict flag, toast tone, and user-facing message.
 */
export function resolveConfigMutationError(
  error: unknown,
  fallbackMessage: string,
): ConfigMutationErrorFeedback {
  if (isConfigConflictError(error)) {
    return {
      isConflict: true,
      tone: 'warn',
      message: ENTRY_CONFLICT_REFRESHED_MESSAGE,
    }
  }
  return {
    isConflict: false,
    tone: 'error',
    message: extractErrorMessage(error, fallbackMessage),
  }
}

/**
 * Find a plugin entry by its ID inside a {@link PluginsGetDetailOutput} snapshot.
 *
 * @param detail - Plugin detail response from `plugins/getDetail`.
 * @param entryId - Target entry identifier.
 * @returns Matching entry snapshot, or `undefined` if absent.
 */
export function findPluginEntryById(
  detail: PluginsGetDetailOutput,
  entryId: string,
): ControlPlanePluginEntryView | undefined {
  return detail.entries.find((entry) => entry.id === entryId)
}

/**
 * Return `true` when no plugin entry with `entryId` exists in `detail`.
 *
 * @param detail - Fresh plugin detail snapshot.
 * @param entryId - Candidate entry identifier being created or cloned.
 * @returns `true` if `entryId` is still unoccupied.
 */
export function isPluginEntryAbsent(detail: PluginsGetDetailOutput, entryId: string): boolean {
  return findPluginEntryById(detail, entryId) === undefined
}

/**
 * Determine whether two snapshots of a plugin entry are semantically identical across
 * `enabled`, `config`, and static `filter` fields.
 *
 * @param previousEntry - Baseline entry snapshot captured before mutation.
 * @param freshEntry - Freshly fetched server entry snapshot.
 * @returns `true` if the entry still exists and none of its editable fields diverged remotely.
 */
export function isPluginEntryUnchanged(
  previousEntry: ControlPlanePluginEntryView | null | undefined,
  freshEntry: ControlPlanePluginEntryView | undefined,
): boolean {
  if (!previousEntry || !freshEntry) return false
  return (
    previousEntry.enabled === freshEntry.enabled &&
    areJsonValuesEqual(previousEntry.config, freshEntry.config) &&
    areJsonValuesEqual(previousEntry.filter ?? null, freshEntry.filter ?? null)
  )
}

/**
 * Return `true` when `previousEntry` still exists in `freshDetail` with identical
 * `enabled`, `config`, and static `filter` fields.
 *
 * @param freshDetail - Freshly fetched plugin detail snapshot.
 * @param previousEntry - Baseline entry snapshot captured before mutation.
 * @returns `true` if retrying against `freshDetail.rev` cannot overwrite concurrent edits.
 */
export function isPluginEntryUnchangedInDetail(
  freshDetail: PluginsGetDetailOutput,
  previousEntry: ControlPlanePluginEntryView,
): boolean {
  return isPluginEntryUnchanged(previousEntry, findPluginEntryById(freshDetail, previousEntry.id))
}

/**
 * Return `true` when `previousEntry` still exists in `freshDetail` with an identical static `filter`.
 *
 * @param freshDetail - Freshly fetched plugin detail snapshot.
 * @param previousEntry - Baseline entry snapshot whose `filter` is being updated.
 * @returns `true` if the entry's static filter did not change remotely.
 */
export function isPluginEntryFilterUnchanged(
  freshDetail: PluginsGetDetailOutput,
  previousEntry: ControlPlanePluginEntryView,
): boolean {
  const freshEntry = findPluginEntryById(freshDetail, previousEntry.id)
  return (
    freshEntry !== undefined &&
    areJsonValuesEqual(previousEntry.filter ?? null, freshEntry.filter ?? null)
  )
}

/**
 * Return `true` when `entryId` still exists in `freshDetail` with an identical `config` object.
 *
 * @param freshDetail - Freshly fetched plugin detail snapshot.
 * @param entryId - Target plugin entry identifier.
 * @param baselineConfig - Baseline `config` object captured before mutation.
 * @returns `true` if the entry's config did not change remotely.
 */
export function isPluginEntryConfigUnchanged(
  freshDetail: PluginsGetDetailOutput,
  entryId: string,
  baselineConfig: unknown,
): boolean {
  const freshEntry = findPluginEntryById(freshDetail, entryId)
  return freshEntry !== undefined && areJsonValuesEqual(baselineConfig, freshEntry.config ?? {})
}

function syncFreshDetailCache(
  queryClient: QueryClient,
  freshDetail: PluginsGetDetailOutput,
  pluginOrEntryId: string,
  cacheKeyPluginId?: string,
): void {
  const targetKeys = new Set<string>([pluginOrEntryId, freshDetail.packageName])
  if (cacheKeyPluginId) targetKeys.add(cacheKeyPluginId)
  for (const keyId of targetKeys) {
    queryClient.setQueryData(STUDIO_QUERY_KEYS.pluginDetail(keyId), freshDetail)
  }
  void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.pluginDetailsAll })
}

/**
 * Execute a revision-guarded config mutation and recover transparently from a single
 * `409 CONFIG_CONFLICT` when the target entry/filter has no concurrent remote edit.
 * On conflict, always refreshes the cached `plugins/getDetail` snapshot so subsequent
 * retries never remain pinned to a stale revision.
 *
 * @param params - RPC client, query client, target identity, executor, and safety guard.
 * @returns Resolved mutation result from the initial attempt or safe retry.
 */
export async function executeWithNonConflictingRevRetry<TResult>(
  params: ExecuteWithRevRetryParams<TResult>,
): Promise<TResult> {
  try {
    return await params.execute(params.initialRev)
  } catch (error: unknown) {
    if (!isConfigConflictError(error)) throw error

    const freshDetail = await params.rpcClient.call('plugins/getDetail', {
      pluginOrEntryId: params.pluginOrEntryId,
    })
    syncFreshDetailCache(
      params.queryClient,
      freshDetail,
      params.pluginOrEntryId,
      params.cacheKeyPluginId,
    )

    if (!params.canRetryWithFreshDetail(freshDetail)) throw error
    return params.execute(freshDetail.rev)
  }
}
