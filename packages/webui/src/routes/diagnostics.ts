/**
 * Built-in zero-database diagnostics and system RPC methods (`system.*`, `diagnostics.*`).
 *
 * Operates exclusively on L0 `@elysia-ai/kernel` (`ctx.loader`, `LogRingBuffer`) and
 * control plane state so troubleshooting remains 100% available when `ctx.db` is offline.
 */

import {
  type Disposable,
  ElysiaError,
  type EntryRuntimeRecord,
  ErrorDomain,
  FiberStatus,
} from '@elysia-ai/kernel'
import { z } from 'zod'
import {
  type DiagnosticsFiberCounts,
  type DiagnosticsMissingDepItem,
  RpcAccessLevel,
} from '../contracts/rpc.ts'
import { WebuiErrorCode } from '../contracts/types.ts'
import {
  probeOptionalService,
  redactSecretStringsDeep,
  requireOptionalService,
} from '../webui-errors.ts'
import { registerChannelsRpcRoutes } from './channels.ts'
import {
  type BuiltinRpcRegistrationDeps,
  ConfigMaskedOutputSchema,
  ControlPlaneHealthOutputSchema,
  EmptyInputSchema,
  EntryRecordOutputSchema,
  FiberStatusSchema,
  LogEntryOutputSchema,
  LogLevelSchema,
  MIN_NON_EMPTY_LENGTH,
  type OptionalWebuiControlTargetLike,
  RpcManifestOutputSchema,
} from './shared.ts'

const DEFAULT_LOG_QUERY_LIMIT = 200
const MAX_LOG_QUERY_LIMIT = 1_000
const DEFAULT_PLUGIN_LIST_LIMIT = 100
const MAX_PLUGIN_LIST_LIMIT = 500
const MAX_RESTART_REASON_LENGTH = 256
const HTTP_STATUS_NOT_IMPLEMENTED = 501

const SystemRequestL2RestartInputSchema = z
  .object({
    reason: z.string().trim().min(MIN_NON_EMPTY_LENGTH).max(MAX_RESTART_REASON_LENGTH),
  })
  .strict()

const SystemRequestL2RestartOutputSchema = z
  .object({
    accepted: z.literal(true),
    reason: z.string(),
    requestedBy: z.string(),
    requestedAt: z.number().int().min(0),
  })
  .strict()

const DiagnosticsLogsInputSchema = z
  .object({
    afterSeq: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(MAX_LOG_QUERY_LIMIT).default(DEFAULT_LOG_QUERY_LIMIT),
    level: LogLevelSchema.optional(),
    plugin: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    traceId: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    keyword: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()
  .prefault({})

const DiagnosticsLogsOutputSchema = z
  .object({
    items: z.array(LogEntryOutputSchema),
    latestSeq: z.number().int().min(0),
    expired: z.boolean(),
  })
  .strict()

const DiagnosticsPluginsInputSchema = z
  .object({
    group: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    status: FiberStatusSchema.optional(),
    cursor: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    limit: z.number().int().min(1).max(MAX_PLUGIN_LIST_LIMIT).default(DEFAULT_PLUGIN_LIST_LIMIT),
  })
  .strict()
  .prefault({})

const DiagnosticsPluginsOutputSchema = z
  .object({
    items: z.array(EntryRecordOutputSchema),
    nextCursor: z.string().nullable(),
  })
  .strict()

const DiagnosticsFibersInputSchema = z
  .object({
    group: z.string().min(MIN_NON_EMPTY_LENGTH).optional(),
    status: FiberStatusSchema.optional(),
  })
  .strict()
  .prefault({})

const DiagnosticsFiberCountsOutputSchema = z
  .object({
    total: z.number().int().min(0),
    active: z.number().int().min(0),
    pending: z.number().int().min(0),
    loading: z.number().int().min(0),
    failed: z.number().int().min(0),
    unloading: z.number().int().min(0),
    disposed: z.number().int().min(0),
  })
  .strict()

const DiagnosticsFibersOutputSchema = z
  .object({
    items: z.array(EntryRecordOutputSchema),
    counts: DiagnosticsFiberCountsOutputSchema,
  })
  .strict()

const DiagnosticsMissingDepItemOutputSchema = z
  .object({
    entryId: z.string(),
    plugin: z.string(),
    group: z.string().optional(),
    status: FiberStatusSchema,
    missingServices: z.array(z.string()),
    code: z.string().optional(),
    message: z.string().optional(),
    occurredAt: z.number().optional(),
  })
  .strict()

const DiagnosticsMissingDepsOutputSchema = z
  .object({
    items: z.array(DiagnosticsMissingDepItemOutputSchema),
    missingServiceNames: z.array(z.string()),
  })
  .strict()

const DiagnosticsExportBundleInputSchema = z
  .object({
    logLimit: z.number().int().min(1).max(MAX_LOG_QUERY_LIMIT).default(DEFAULT_LOG_QUERY_LIMIT),
  })
  .strict()
  .prefault({})

const DiagnosticsExportBundleOutputSchema = z
  .object({
    generatedAt: z.number().int().min(0),
    health: ControlPlaneHealthOutputSchema,
    config: ConfigMaskedOutputSchema,
    plugins: z.array(EntryRecordOutputSchema),
    missingDeps: z.array(DiagnosticsMissingDepItemOutputSchema),
    recentLogs: z.array(LogEntryOutputSchema),
  })
  .strict()

function listAllTrackedEntries(
  deps: BuiltinRpcRegistrationDeps,
  filter?: { readonly group?: string; readonly status?: FiberStatus },
): readonly EntryRuntimeRecord[] {
  const entries: EntryRuntimeRecord[] = []
  let cursor: string | undefined
  while (true) {
    const page = deps.ctx.loader.listEntries({
      group: filter?.group,
      status: filter?.status,
      cursor,
      limit: MAX_PLUGIN_LIST_LIMIT,
    })
    entries.push(...page.items)
    if (page.nextCursor === null) break
    cursor = page.nextCursor
  }
  return entries
}

function summarizeFiberCounts(entries: readonly EntryRuntimeRecord[]): DiagnosticsFiberCounts {
  const counts = {
    total: entries.length,
    active: 0,
    pending: 0,
    loading: 0,
    failed: 0,
    unloading: 0,
    disposed: 0,
  }
  for (const entry of entries) {
    if (entry.status === FiberStatus.ACTIVE) counts.active += 1
    else if (entry.status === FiberStatus.PENDING) counts.pending += 1
    else if (entry.status === FiberStatus.LOADING) counts.loading += 1
    else if (entry.status === FiberStatus.FAILED) counts.failed += 1
    else if (entry.status === FiberStatus.UNLOADING) counts.unloading += 1
    else if (entry.status === FiberStatus.DISPOSED) counts.disposed += 1
  }
  return counts
}

function collectMissingDependencyItems(entries: readonly EntryRuntimeRecord[]): {
  readonly items: DiagnosticsMissingDepItem[]
  readonly missingServiceNames: string[]
} {
  const items: DiagnosticsMissingDepItem[] = []
  const missingServicesSet = new Set<string>()

  for (const entry of entries) {
    const missingServices = [...(entry.diagnostic?.missingServices ?? [])]
    const isUnhealthy =
      missingServices.length > 0 ||
      entry.status === FiberStatus.PENDING ||
      entry.status === FiberStatus.FAILED
    if (!isUnhealthy) continue

    for (const serviceName of missingServices) {
      missingServicesSet.add(serviceName)
    }
    items.push({
      entryId: entry.id,
      plugin: entry.plugin,
      ...(entry.group !== undefined ? { group: entry.group } : {}),
      status: entry.status,
      missingServices,
      ...(entry.diagnostic?.code !== undefined ? { code: entry.diagnostic.code } : {}),
      ...(entry.diagnostic?.message !== undefined ? { message: entry.diagnostic.message } : {}),
      ...(entry.diagnostic?.occurredAt !== undefined
        ? { occurredAt: entry.diagnostic.occurredAt }
        : {}),
    })
  }

  return { items, missingServiceNames: [...missingServicesSet].sort() }
}

function isLogEntryMatchingFilter(
  entry: {
    readonly level: string
    readonly plugin?: string
    readonly scope: string
    readonly traceId?: string
    readonly message: string
  },
  filter: z.infer<typeof DiagnosticsLogsInputSchema>,
): boolean {
  const isLevelMismatch = filter.level !== undefined && entry.level !== filter.level
  const isPluginMismatch =
    filter.plugin !== undefined && entry.plugin !== filter.plugin && entry.scope !== filter.plugin
  const isTraceMismatch = filter.traceId !== undefined && entry.traceId !== filter.traceId
  if (isLevelMismatch || isPluginMismatch || isTraceMismatch) return false
  if (filter.keyword === undefined) return true
  const needle = filter.keyword.toLowerCase()
  return entry.message.toLowerCase().includes(needle) || entry.scope.toLowerCase().includes(needle)
}

function registerSystemRpcs(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  return [
    deps.registerRpc({
      namespace: 'system',
      method: 'health',
      summary: 'Inspect resident control plane health and optional service readiness',
      access: RpcAccessLevel.OBSERVER,
      input: EmptyInputSchema,
      output: ControlPlaneHealthOutputSchema,
      handler: () => deps.getHealthSnapshot(),
    }),
    deps.registerRpc({
      namespace: 'system',
      method: 'manifest',
      summary: 'Fetch role-scoped RPC capability manifest and registered UI slots',
      access: RpcAccessLevel.OBSERVER,
      input: EmptyInputSchema,
      output: RpcManifestOutputSchema,
      handler: (_input, rpcCtx) => deps.getManifest(rpcCtx.principal.role),
    }),
    deps.registerRpc({
      namespace: 'system',
      method: 'requestL2Restart',
      summary: 'Request controlled L2 process restart (exit code 51) via attached CLI supervisor',
      access: RpcAccessLevel.OWNER,
      input: SystemRequestL2RestartInputSchema,
      output: SystemRequestL2RestartOutputSchema,
      handler: async (input, rpcCtx) => {
        const webuiTarget =
          deps.webui ?? probeOptionalService<OptionalWebuiControlTargetLike>(deps.ctx, 'webui')
        const requestHook = webuiTarget?.requestL2Restart
        const isAccepted =
          typeof requestHook === 'function'
            ? await requestHook.call(webuiTarget, input.reason)
            : false
        if (!isAccepted) {
          throw new ElysiaError({
            code: WebuiErrorCode.NOT_IMPLEMENTED,
            domain: ErrorDomain.WEBUI,
            message:
              'Controlled L2 restart is unavailable because no CLI supervisor host is attached',
            httpStatus: HTTP_STATUS_NOT_IMPLEMENTED,
            retryable: false,
            details: { reason: input.reason },
          })
        }
        return {
          accepted: true as const,
          reason: input.reason,
          requestedBy: `webui:${rpcCtx.principal.username}`,
          requestedAt: Date.now(),
        }
      },
    }),
  ]
}

function registerDiagnosticsQueryRpcs(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  return [
    deps.registerRpc({
      namespace: 'diagnostics',
      method: 'logs',
      summary: 'Query redacted in-memory kernel log ring buffer (available without DB)',
      access: RpcAccessLevel.OBSERVER,
      input: DiagnosticsLogsInputSchema,
      output: DiagnosticsLogsOutputSchema,
      handler: (input) => {
        if (deps.logBuffer === undefined) {
          return { items: [], latestSeq: 0, expired: false }
        }
        const rawResult = deps.logBuffer.queryAfter(input.afterSeq)
        const filtered = rawResult.items
          .filter((entry) => isLogEntryMatchingFilter(entry, input))
          .slice(-input.limit)
        return { items: [...filtered], latestSeq: rawResult.latestSeq, expired: rawResult.expired }
      },
    }),
    deps.registerRpc({
      namespace: 'diagnostics',
      method: 'plugins',
      summary: 'List declarative plugin entry runtime statuses and diagnostics',
      access: RpcAccessLevel.OBSERVER,
      input: DiagnosticsPluginsInputSchema,
      output: DiagnosticsPluginsOutputSchema,
      handler: (input) => {
        const page = deps.ctx.loader.listEntries({
          group: input.group,
          status: input.status,
          cursor: input.cursor,
          limit: input.limit,
        })
        return { items: [...page.items], nextCursor: page.nextCursor }
      },
    }),
    deps.registerRpc({
      namespace: 'diagnostics',
      method: 'fibers',
      summary: 'Inspect tracked plugin entry fiber states and aggregate lifecycle counts',
      access: RpcAccessLevel.OBSERVER,
      input: DiagnosticsFibersInputSchema,
      output: DiagnosticsFibersOutputSchema,
      handler: (input) => {
        const allEntries = listAllTrackedEntries(deps, {
          group: input.group,
          status: input.status,
        })
        return { items: [...allEntries], counts: summarizeFiberCounts(allEntries) }
      },
    }),
    deps.registerRpc({
      namespace: 'diagnostics',
      method: 'missingDeps',
      summary: 'List pending or failed plugin entries and their missing service dependencies',
      access: RpcAccessLevel.OBSERVER,
      input: EmptyInputSchema,
      output: DiagnosticsMissingDepsOutputSchema,
      handler: () => collectMissingDependencyItems(listAllTrackedEntries(deps)),
    }),
    deps.registerRpc({
      namespace: 'diagnostics',
      method: 'exportBundle',
      summary: 'Export a secret-redacted control plane diagnostics bundle (owner only)',
      access: RpcAccessLevel.OWNER,
      input: DiagnosticsExportBundleInputSchema,
      output: DiagnosticsExportBundleOutputSchema,
      handler: (input) => {
        const maskedSnapshot = deps.ctx.config.getMaskedSnapshot()
        const allEntries = listAllTrackedEntries(deps)
        const redactedPlugins = allEntries.map((entry) =>
          redactSecretStringsDeep(entry, deps.redactor),
        )
        const missingDeps = collectMissingDependencyItems(redactedPlugins).items
        const rawLogs = deps.logBuffer?.queryAfter(0).items.slice(-input.logLimit) ?? []
        const recentLogs = rawLogs.map((entry) =>
          redactSecretStringsDeep(deps.redactor.redactValue(entry) as typeof entry, deps.redactor),
        )
        return {
          generatedAt: Date.now(),
          health: deps.getHealthSnapshot(),
          config: {
            rev: maskedSnapshot.rev,
            snapshotHash: maskedSnapshot.snapshotHash,
            rawJsonc: maskedSnapshot.rawJsonc,
            data: { ...maskedSnapshot.data },
            secretKeys: [...deps.ctx.config.listSecretKeys()],
          },
          plugins: redactedPlugins,
          missingDeps,
          recentLogs,
        }
      },
    }),
  ]
}

const IdentityMergedPairSchema = z
  .object({
    fromUserId: z.string(),
    toUserId: z.string(),
    platformUid: z.string().optional(),
  })
  .strict()

const PersistedIdentityRebindFailureSchema = z
  .object({
    id: z.string(),
    listenerName: z.string(),
    errorMessage: z.string(),
    fromPlatform: z.string(),
    toPlatform: z.string(),
    mergedPairs: z.array(IdentityMergedPairSchema),
    retryCount: z.number().int().min(0),
    createdAt: z.number().int().min(0),
    updatedAt: z.number().int().min(0),
  })
  .strict()

const IdentityListRebindFailuresOutputSchema = z
  .object({
    items: z.array(PersistedIdentityRebindFailureSchema),
  })
  .strict()

const IdentityRetryRebindFailuresInputSchema = z
  .object({
    failureId: z.string().trim().min(MIN_NON_EMPTY_LENGTH).optional(),
  })
  .strict()
  .prefault({})

const IdentityRetryRebindFailuresOutputSchema = z
  .object({
    attemptedCount: z.number().int().min(0),
    resolvedIds: z.array(z.string()),
    skippedMissingListenerIds: z.array(z.string()),
    remainingFailures: z.array(PersistedIdentityRebindFailureSchema),
  })
  .strict()

interface IdentityRebindServiceSeam {
  listPendingRebindFailures(): Promise<
    readonly {
      readonly id: string
      readonly listenerName: string
      readonly errorMessage: string
      readonly fromPlatform: string
      readonly toPlatform: string
      readonly mergedPairs: readonly {
        readonly fromUserId: string
        readonly toUserId: string
        readonly platformUid?: string
      }[]
      readonly retryCount: number
      readonly createdAt: number
      readonly updatedAt: number
    }[]
  >
  retryPendingRebinds(options?: { readonly failureId?: string }): Promise<{
    readonly attemptedCount: number
    readonly resolvedIds: readonly string[]
    readonly skippedMissingListenerIds: readonly string[]
    readonly remainingFailures: readonly {
      readonly id: string
      readonly listenerName: string
      readonly errorMessage: string
      readonly fromPlatform: string
      readonly toPlatform: string
      readonly mergedPairs: readonly {
        readonly fromUserId: string
        readonly toUserId: string
        readonly platformUid?: string
      }[]
      readonly retryCount: number
      readonly createdAt: number
      readonly updatedAt: number
    }[]
  }>
}

function registerIdentityRebindRpcs(deps: BuiltinRpcRegistrationDeps): readonly Disposable[] {
  return [
    deps.registerRpc({
      namespace: 'identity',
      method: 'listRebindFailures',
      summary: 'List unresolved persisted identity merge rebind failures (owner only)',
      access: RpcAccessLevel.OWNER,
      requiresServices: ['identity'],
      input: EmptyInputSchema,
      output: IdentityListRebindFailuresOutputSchema,
      handler: async () => {
        const identity = requireOptionalService<IdentityRebindServiceSeam>(deps.ctx, 'identity')
        const items = await identity.listPendingRebindFailures()
        return {
          items: items.map((item) => ({
            ...item,
            mergedPairs: item.mergedPairs.map((pair) => ({ ...pair })),
          })),
        }
      },
    }),
    deps.registerRpc({
      namespace: 'identity',
      method: 'retryRebindFailures',
      summary:
        'Idempotently retry unresolved persisted identity merge rebind failures (owner only)',
      access: RpcAccessLevel.OWNER,
      requiresServices: ['identity'],
      input: IdentityRetryRebindFailuresInputSchema,
      output: IdentityRetryRebindFailuresOutputSchema,
      handler: async (input) => {
        const identity = requireOptionalService<IdentityRebindServiceSeam>(deps.ctx, 'identity')
        const outcome = await identity.retryPendingRebinds(
          input.failureId !== undefined ? { failureId: input.failureId } : undefined,
        )
        return {
          attemptedCount: outcome.attemptedCount,
          resolvedIds: [...outcome.resolvedIds],
          skippedMissingListenerIds: [...outcome.skippedMissingListenerIds],
          remainingFailures: outcome.remainingFailures.map((item) => ({
            ...item,
            mergedPairs: item.mergedPairs.map((pair) => ({ ...pair })),
          })),
        }
      },
    }),
  ]
}

/**
 * Register zero-DB control plane health, manifest, L2 restart, log tail, plugin diagnostics,
 * multi-bot channels/routing, and identity rebind repair RPCs.
 *
 * @param deps - Shared control plane route dependencies.
 * @returns Array of cleanup {@link Disposable} handles.
 */
export function registerDiagnosticsRpcRoutes(
  deps: BuiltinRpcRegistrationDeps,
): readonly Disposable[] {
  return [
    ...registerSystemRpcs(deps),
    ...registerDiagnosticsQueryRpcs(deps),
    ...registerChannelsRpcRoutes(deps),
    ...registerIdentityRebindRpcs(deps),
  ]
}
