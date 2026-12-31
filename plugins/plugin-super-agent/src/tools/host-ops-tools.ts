import type { AgentServiceApi, ToolEntry, ToolExecutionResult } from '@elysia-ai/agent'
import { ToolApprovalPolicy, ToolCategory, ToolErrorCode, ToolRiskLevel } from '@elysia-ai/agent'
import {
  type ConfigService,
  type Context,
  type Disposable,
  HOST_RUNTIME_SERVICE_KEY,
  type HostRuntimeContext,
  type JsoncPatchOp,
  LOG_LEVEL_VALUES,
  type LoaderService,
  type LogLevel,
  type PluginStatusChangedEvent,
} from '@elysia-ai/kernel'
import { z } from 'zod'
import {
  SUPER_AGENT_HOST_READ_CAPABILITY,
  SUPER_AGENT_HOST_WRITE_CAPABILITY,
} from '../capabilities.ts'
import type { SuperAgentConfig } from '../config.ts'
import type { SuperAgentStateStore } from '../state-store.ts'
import {
  createErrorResult,
  createJsonResult,
  eraseToolEntry,
  formatErrorAsToolResult,
  RUN_STATUS_ERROR,
  truncateSummary,
} from '../tool-helpers.ts'

/** Tool name inspecting loaded plugin entries, profiles, and tool count. */
export const ELYSIA_INSPECT_RUNTIME_TOOL_NAME = 'elysia_inspect_runtime' as const
/** Tool name querying redacted host logs from the in-memory ring buffer. */
export const ELYSIA_QUERY_LOGS_TOOL_NAME = 'elysia_query_logs' as const
/** Tool name reading masked configuration for a plugin entry. */
export const ELYSIA_READ_PLUGIN_CONFIG_TOOL_NAME = 'elysia_read_plugin_config' as const
/** Tool name applying approval-gated config patches to a plugin entry. */
export const ELYSIA_PATCH_CONFIG_TOOL_NAME = 'elysia_patch_config' as const
/** Tool name enabling, disabling, or retrying a plugin entry. */
export const ELYSIA_MANAGE_PLUGIN_TOOL_NAME = 'elysia_manage_plugin' as const
/** Tool name updating or clearing a plugin entry's filter expression/AST. */
export const ELYSIA_MANAGE_FILTER_TOOL_NAME = 'elysia_manage_filter' as const

const CONFIG_SERVICE_KEY = 'config' as const
const LOADER_SERVICE_KEY = 'loader' as const
const SUPER_AGENT_ACTOR = 'super-agent' as const
const MASKED_SECRET_VALUE = '***' as const
const PLUGIN_STATUS_CHANGED_EVENT = 'plugin/status-changed' as const
const PLUGIN_FAILED_STATUS = 'failed' as const
const REPORT_SOURCE_DIAGNOSTIC = 'diagnostic' as const
const CONFIG_ENTRIES_KEY = 'entries' as const
const CONFIG_SECTION_KEY = 'config' as const
const CONFIG_ENABLED_KEY = 'enabled' as const
const CONFIG_FILTER_KEY = 'filter' as const
const ACTION_ENABLE = 'enable' as const
const ACTION_RETRY = 'retry' as const
const LOG_LEVEL_CHOICES = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const
const MANAGE_PLUGIN_ACTIONS = ['enable', 'disable', 'retry'] as const
const LOG_QUERY_START_SEQ = 0
const DEFAULT_LOG_LIMIT = 50
const MAX_LOG_LIMIT = 200
const LOG_SCAN_MULTIPLIER = 4
const MAX_LOG_SCAN_LIMIT = 1_000
const MAX_PATCH_SUMMARY_LENGTH = 300
const NOT_FOUND_INDEX = -1
const CONFIG_SERVICE_UNAVAILABLE_MESSAGE = 'ConfigService is unavailable on this kernel.'

const InspectRuntimeInputSchema = z.object({}).strict()

const QueryLogsInputSchema = z
  .object({
    level: z.enum(LOG_LEVEL_CHOICES).optional(),
    scope: z.string().trim().min(1).optional(),
    search: z.string().trim().min(1).optional(),
    limit: z.number().int().min(1).max(MAX_LOG_LIMIT).default(DEFAULT_LOG_LIMIT),
  })
  .strict()

const ReadPluginConfigInputSchema = z
  .object({
    entryId: z.string().trim().min(1).optional(),
    plugin: z.string().trim().min(1).optional(),
  })
  .strict()

const PatchConfigInputSchema = z
  .object({
    entryId: z.string().trim().min(1),
    configPatch: z.record(z.string(), z.unknown()),
    summary: z.string().trim().min(1).max(MAX_PATCH_SUMMARY_LENGTH),
  })
  .strict()

const ManagePluginInputSchema = z
  .object({
    entryId: z.string().trim().min(1),
    action: z.enum(MANAGE_PLUGIN_ACTIONS),
  })
  .strict()

const ManageFilterInputSchema = z
  .object({
    entryId: z.string().trim().min(1),
    filter: z.record(z.string(), z.unknown()).nullable(),
    summary: z.string().trim().min(1).max(MAX_PATCH_SUMMARY_LENGTH).optional(),
  })
  .strict()

interface LogFilterCriteria {
  readonly minSeverity?: number
  readonly scopeLower?: string
  readonly searchLower?: string
}

interface LogEntryLike {
  readonly level: LogLevel
  readonly scope: string
  readonly plugin?: string
  readonly message: string
  readonly fields?: unknown
}

function findMaskedSecretPlaceholder(value: unknown): string | undefined {
  if (value === MASKED_SECRET_VALUE) {
    return 'masked string "***"'
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findMaskedSecretPlaceholder(item)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (value === null || typeof value !== 'object') {
    return undefined
  }
  const record = value as Readonly<Record<string, unknown>>
  if (record.masked === true && record.value === MASKED_SECRET_VALUE) {
    return 'masked secret descriptor'
  }
  for (const [key, nested] of Object.entries(record)) {
    const found = findMaskedSecretPlaceholder(nested)
    if (found !== undefined) {
      return `${key} (${found})`
    }
  }
  return undefined
}

function resolveConfigService(ctx: Context): ConfigService | undefined {
  return ctx.get(CONFIG_SERVICE_KEY, true) as ConfigService | undefined
}

function resolveEntryIndex(
  configService: ConfigService,
  entryId: string,
): { readonly index: number; readonly rev: number } | undefined {
  const snapshot = configService.getSnapshot()
  const index = snapshot.data.entries.findIndex((entry) => entry.id === entryId)
  if (index === NOT_FOUND_INDEX) return undefined
  return { index, rev: snapshot.rev }
}

function filterMaskedEntries(
  rawEntries: unknown,
  entryId: string | undefined,
  plugin: string | undefined,
): readonly Record<string, unknown>[] {
  if (!Array.isArray(rawEntries)) return []
  const matched: Record<string, unknown>[] = []
  for (const item of rawEntries) {
    if (item === null || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    if (entryId !== undefined && entry.id !== entryId) continue
    if (plugin !== undefined && entry.plugin !== plugin) continue
    matched.push(entry)
  }
  return matched
}

function matchesLogFilter(entry: LogEntryLike, criteria: LogFilterCriteria): boolean {
  if (criteria.minSeverity !== undefined && LOG_LEVEL_VALUES[entry.level] < criteria.minSeverity) {
    return false
  }
  if (criteria.scopeLower !== undefined) {
    const hasScopeMatch = entry.scope.toLowerCase().includes(criteria.scopeLower)
    const hasPluginMatch = entry.plugin?.toLowerCase().includes(criteria.scopeLower) ?? false
    if (!hasScopeMatch && !hasPluginMatch) return false
  }
  if (criteria.searchLower !== undefined) {
    const hasMessageMatch = entry.message.toLowerCase().includes(criteria.searchLower)
    const hasFieldsMatch =
      entry.fields !== undefined &&
      JSON.stringify(entry.fields).toLowerCase().includes(criteria.searchLower)
    if (!hasMessageMatch && !hasFieldsMatch) return false
  }
  return true
}

async function applyPluginEntryPatch(
  ctx: Context,
  entryId: string,
  summary: string,
  buildEdits: (entryIndex: number) => JsoncPatchOp[],
  formatOutput: (result: Awaited<ReturnType<ConfigService['patch']>>) => Record<string, unknown>,
): Promise<ToolExecutionResult> {
  const configService = resolveConfigService(ctx)
  if (configService === undefined) {
    return createErrorResult(ToolErrorCode.EXECUTION_FAILED, CONFIG_SERVICE_UNAVAILABLE_MESSAGE)
  }
  const located = resolveEntryIndex(configService, entryId)
  if (located === undefined) {
    return createErrorResult(ToolErrorCode.NOT_FOUND, `Plugin entry not found: ${entryId}`)
  }
  try {
    const result = await configService.patch({
      expectedRev: located.rev,
      actor: SUPER_AGENT_ACTOR,
      summary,
      edits: buildEdits(located.index),
    })
    return createJsonResult(formatOutput(result))
  } catch (error: unknown) {
    return formatErrorAsToolResult(error)
  }
}

/**
 * Subscribe to `plugin/status-changed` and record diagnostic reports when plugins fail
 * (only while `config.enablePluginFailureAutoDiagnose` is enabled).
 */
export function registerPluginFailureAutoDiagnose(
  ctx: Context,
  stateStore: SuperAgentStateStore,
  getConfig: () => SuperAgentConfig,
): Disposable {
  return ctx.on(PLUGIN_STATUS_CHANGED_EVENT, async (event: PluginStatusChangedEvent) => {
    if (!getConfig().enablePluginFailureAutoDiagnose) return
    for (const change of event.changes) {
      if (change.currentStatus !== PLUGIN_FAILED_STATUS) continue
      const fallbackMessage =
        change.missingServices.length > 0
          ? `Missing services: ${change.missingServices.join(', ')}`
          : 'Plugin transitioned to failed status.'
      await stateStore.appendReport({
        sourceKind: REPORT_SOURCE_DIAGNOSTIC,
        sourceId: change.entryId,
        title: `Plugin failed: ${change.plugin} (${change.entryId})`,
        sessionId: '',
        turnId: '',
        summary: truncateSummary(change.errorMessage ?? fallbackMessage),
        status: RUN_STATUS_ERROR,
        createdAt: event.timestamp,
      })
    }
  })
}

function createInspectRuntimeTool(ctx: Context, agent: AgentServiceApi): ToolEntry {
  return eraseToolEntry<z.infer<typeof InspectRuntimeInputSchema>>({
    name: ELYSIA_INSPECT_RUNTIME_TOOL_NAME,
    description:
      'Inspect live Elysia host runtime state: loader entries, registered Agent profiles, and active tools count.',
    inputSchema: InspectRuntimeInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [SUPER_AGENT_HOST_READ_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    category: ToolCategory.SUPER_AGENT,
    guidance:
      'Call elysia_inspect_runtime before diagnosing plugin failures or proposing host configuration changes.',
    async execute() {
      const loader = ctx.get(LOADER_SERVICE_KEY, true) as LoaderService | undefined
      const entries = loader?.listEntries().items ?? []
      const profiles = agent.listProfiles?.() ?? []
      const tools = agent.listTools({ includeDeferred: true })
      return createJsonResult({
        entryCount: entries.length,
        entries,
        profiles: profiles.map((profile) => ({
          id: profile.id,
          displayName: profile.displayName,
          description: profile.description,
        })),
        activeToolsCount: tools.length,
      })
    },
  })
}

function createQueryLogsTool(ctx: Context): ToolEntry {
  return eraseToolEntry<z.infer<typeof QueryLogsInputSchema>>({
    name: ELYSIA_QUERY_LOGS_TOOL_NAME,
    description:
      'Query recent redacted host logs from the in-memory ring buffer filtered by minimum level, scope/plugin, or search substring.',
    inputSchema: QueryLogsInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [SUPER_AGENT_HOST_READ_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    category: ToolCategory.SUPER_AGENT,
    guidance: 'Filter elysia_query_logs by scope or level to diagnose runtime errors quickly.',
    async execute(input) {
      const hostRuntime = ctx.get(HOST_RUNTIME_SERVICE_KEY, true) as HostRuntimeContext | undefined
      if (hostRuntime === undefined) {
        return createErrorResult(
          ToolErrorCode.EXECUTION_FAILED,
          'HostRuntimeContext is unavailable on this kernel.',
        )
      }
      const scanLimit = Math.min(input.limit * LOG_SCAN_MULTIPLIER, MAX_LOG_SCAN_LIMIT)
      const batch = hostRuntime.logBuffer.queryAfter(LOG_QUERY_START_SEQ, scanLimit)
      const criteria: LogFilterCriteria = {
        minSeverity:
          input.level !== undefined ? LOG_LEVEL_VALUES[input.level as LogLevel] : undefined,
        scopeLower: input.scope?.toLowerCase(),
        searchLower: input.search?.toLowerCase(),
      }
      const items = batch.items
        .filter((entry) => matchesLogFilter(entry, criteria))
        .slice(-input.limit)
      return createJsonResult({
        latestSeq: batch.latestSeq,
        expired: batch.expired,
        count: items.length,
        items,
      })
    },
  })
}

function createReadPluginConfigTool(ctx: Context): ToolEntry {
  return eraseToolEntry<z.infer<typeof ReadPluginConfigInputSchema>>({
    name: ELYSIA_READ_PLUGIN_CONFIG_TOOL_NAME,
    description:
      'Read the masked configuration snapshot for a specific entryId or plugin package name (secrets redacted as "***").',
    inputSchema: ReadPluginConfigInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [SUPER_AGENT_HOST_READ_CAPABILITY],
    needsApproval: ToolApprovalPolicy.NEVER,
    category: ToolCategory.SUPER_AGENT,
    guidance:
      'Always read masked plugin config with elysia_read_plugin_config before calling elysia_patch_config.',
    async execute(input) {
      const configService = resolveConfigService(ctx)
      if (configService === undefined) {
        return createErrorResult(ToolErrorCode.EXECUTION_FAILED, CONFIG_SERVICE_UNAVAILABLE_MESSAGE)
      }
      const snapshot = configService.getMaskedSnapshot()
      const entries = filterMaskedEntries(snapshot.data.entries, input.entryId, input.plugin)
      return createJsonResult({
        rev: snapshot.rev,
        snapshotHash: snapshot.snapshotHash,
        count: entries.length,
        entries,
      })
    },
  })
}

function createPatchConfigTool(ctx: Context): ToolEntry {
  return eraseToolEntry<z.infer<typeof PatchConfigInputSchema>>({
    name: ELYSIA_PATCH_CONFIG_TOOL_NAME,
    description:
      'Patch configuration keys on a target plugin entry (requires human approval; rejects masked "***" secrets).',
    inputSchema: PatchConfigInputSchema,
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.HIGH,
    requiredCapabilities: [SUPER_AGENT_HOST_WRITE_CAPABILITY],
    needsApproval: ToolApprovalPolicy.ALWAYS,
    category: ToolCategory.SUPER_AGENT,
    guidance:
      'Only submit minimal keys to change in configPatch. Never include "***" masked secret placeholders.',
    async execute(input) {
      const maskedField = findMaskedSecretPlaceholder(input.configPatch)
      if (maskedField !== undefined) {
        return createErrorResult(
          ToolErrorCode.INVALID_INPUT,
          `Refusing to overwrite masked secret placeholder at "${maskedField}".`,
        )
      }
      return applyPluginEntryPatch(
        ctx,
        input.entryId,
        input.summary,
        (entryIndex) =>
          Object.entries(input.configPatch).map(([key, value]) => ({
            path: [CONFIG_ENTRIES_KEY, entryIndex, CONFIG_SECTION_KEY, key],
            value,
          })),
        (result) => ({
          rev: result.rev,
          level: result.level,
          restartRequired: result.restartRequired,
        }),
      )
    },
  })
}

function createManagePluginTool(ctx: Context): ToolEntry {
  return eraseToolEntry<z.infer<typeof ManagePluginInputSchema>>({
    name: ELYSIA_MANAGE_PLUGIN_TOOL_NAME,
    description: 'Enable, disable, or retry a configured plugin entry (requires human approval).',
    inputSchema: ManagePluginInputSchema,
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.HIGH,
    requiredCapabilities: [SUPER_AGENT_HOST_WRITE_CAPABILITY],
    needsApproval: ToolApprovalPolicy.ALWAYS,
    category: ToolCategory.SUPER_AGENT,
    guidance:
      'Inspect entry state with elysia_inspect_runtime before enabling, disabling, or retrying.',
    async execute(input) {
      if (input.action === ACTION_RETRY) {
        const loader = ctx.get(LOADER_SERVICE_KEY, true) as LoaderService | undefined
        if (loader === undefined) {
          return createErrorResult(
            ToolErrorCode.EXECUTION_FAILED,
            'LoaderService is unavailable on this kernel.',
          )
        }
        try {
          return createJsonResult(await loader.reloadEntry(input.entryId))
        } catch (error: unknown) {
          return formatErrorAsToolResult(error)
        }
      }
      const isEnabled = input.action === ACTION_ENABLE
      return applyPluginEntryPatch(
        ctx,
        input.entryId,
        `${input.action} plugin entry ${input.entryId}`,
        (entryIndex) => [
          { path: [CONFIG_ENTRIES_KEY, entryIndex, CONFIG_ENABLED_KEY], value: isEnabled },
        ],
        (result) => ({
          entryId: input.entryId,
          enabled: isEnabled,
          rev: result.rev,
          level: result.level,
          restartRequired: result.restartRequired,
        }),
      )
    },
  })
}

function createManageFilterTool(ctx: Context): ToolEntry {
  return eraseToolEntry<z.infer<typeof ManageFilterInputSchema>>({
    name: ELYSIA_MANAGE_FILTER_TOOL_NAME,
    description:
      'Set or clear the Filter AST object on a configured plugin entry (requires human approval).',
    inputSchema: ManageFilterInputSchema,
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.HIGH,
    requiredCapabilities: [SUPER_AGENT_HOST_WRITE_CAPABILITY],
    needsApproval: ToolApprovalPolicy.ALWAYS,
    category: ToolCategory.SUPER_AGENT,
    guidance: 'Pass filter=null to remove the entry filter, or provide a valid Filter AST object.',
    async execute(input) {
      return applyPluginEntryPatch(
        ctx,
        input.entryId,
        input.summary ?? `update filter for plugin entry ${input.entryId}`,
        (entryIndex) => [
          {
            path: [CONFIG_ENTRIES_KEY, entryIndex, CONFIG_FILTER_KEY],
            value: input.filter === null ? undefined : input.filter,
          },
        ],
        (result) => ({
          entryId: input.entryId,
          rev: result.rev,
          level: result.level,
          restartRequired: result.restartRequired,
        }),
      )
    },
  })
}

/**
 * Build all six host self-awareness and approval-gated self-configuration tools
 * registered under `ToolCategory.SUPER_AGENT`.
 */
export function createHostOpsTools(ctx: Context, agent: AgentServiceApi): readonly ToolEntry[] {
  return [
    createInspectRuntimeTool(ctx, agent),
    createQueryLogsTool(ctx),
    createReadPluginConfigTool(ctx),
    createPatchConfigTool(ctx),
    createManagePluginTool(ctx),
    createManageFilterTool(ctx),
  ]
}
