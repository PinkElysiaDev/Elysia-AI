/**
 * Built-in zero-database diagnostics and system RPC methods (`system.*`, `diagnostics.*`).
 *
 * Operates exclusively on L0 `@elysia-ai/kernel` (`ctx.loader`, `LogRingBuffer`) and
 * control plane state so troubleshooting remains 100% available when `ctx.db` is offline.
 */

import { type Disposable, ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import { z } from 'zod'
import { RpcAccessLevel } from '../contracts/rpc.ts'
import { WebuiErrorCode } from '../contracts/types.ts'
import { probeOptionalService } from '../webui-errors.ts'
import { registerChannelsRpcRoutes } from './channels.ts'
import {
  type BuiltinRpcRegistrationDeps,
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
  ]
}

/**
 * Register zero-DB control plane health, manifest, L2 restart, log tail, plugin diagnostics,
 * and multi-bot channels/routing RPCs.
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
  ]
}
