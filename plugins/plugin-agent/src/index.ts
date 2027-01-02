import {
  type AgentLoopConfig,
  AgentService,
  type AgentServiceOptions,
  createSandboxBackend,
  HostDirectSandboxBackend,
  LlmService,
  type LlmServiceOptions,
  SandboxMode,
  type SandboxPolicy,
} from '@elysia-ai/agent'
import {
  type AgentGlobalConfig,
  AgentGlobalConfigSchema,
  type ConfigService,
  type Context,
  definePlugin,
  HOST_RUNTIME_SERVICE_KEY,
  type HostRuntimeContext,
  type KernelPlugin,
  type PluginDefinition,
  type SecretRedactor,
} from '@elysia-ai/kernel'

/** Canonical workspace package identifier for `@elysia-ai/plugin-agent`. */
export const PLUGIN_AGENT_PACKAGE_NAME = '@elysia-ai/plugin-agent' as const

const CONFIG_SERVICE_KEY = 'config' as const
const LLM_SERVICE_KEY = 'llm' as const
const AGENT_SERVICE_KEY = 'agent' as const

/** Authoritative Zod v4 configuration schema for the built-in Agent system plugin. */
export const Config = AgentGlobalConfigSchema

function setDefinedProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== undefined) {
    target[key] = value
  }
}

function nonEmptyRecordOrUndefined(
  record: Record<string, unknown>,
): Readonly<Record<string, unknown>> | undefined {
  return Object.keys(record).length > 0 ? record : undefined
}

function parseSandboxMode(raw: unknown): SandboxMode | undefined {
  if (
    raw === SandboxMode.OFF ||
    raw === SandboxMode.READ_ONLY ||
    raw === SandboxMode.WORKSPACE_WRITE
  ) {
    return raw
  }
  return undefined
}

/**
 * Build {@link LlmServiceOptions} from an {@link AgentGlobalConfig} snapshot.
 *
 * @param agentConfig - Validated global Agent configuration.
 * @returns Options ready for mounting {@link LlmService}.
 */
export function buildLlmServiceOptions(agentConfig: AgentGlobalConfig): LlmServiceOptions {
  const options: Record<string, unknown> = {}
  setDefinedProperty(options, 'defaultMaxRetries', agentConfig.llmTransientMaxRetries)
  return options as LlmServiceOptions
}

function buildLiveAgentLoopConfig(
  readLiveAgent: () => AgentGlobalConfig,
): Partial<AgentLoopConfig> {
  const loopConfig: Record<string, unknown> = {}
  // Enumerable getters keep loop parameters wired while preserving L0_HOT_READ config updates.
  Object.defineProperties(loopConfig, {
    defaultModel: { enumerable: true, get: () => readLiveAgent().defaultModel },
    defaultTemperature: { enumerable: true, get: () => readLiveAgent().defaultTemperature },
    maxStepsPerTurn: { enumerable: true, get: () => readLiveAgent().maxStepsPerTurn },
    maxConcurrentTurns: { enumerable: true, get: () => readLiveAgent().maxConcurrentTurns },
    maxAutoContinuations: { enumerable: true, get: () => readLiveAgent().maxAutoContinuations },
    enableStreamingToolPrefetch: {
      enumerable: true,
      get: () => readLiveAgent().enableStreamingToolPrefetch,
    },
    enableAutoTitleSummary: {
      enumerable: true,
      get: () => true,
    },
    maxStopHookRetries: { enumerable: true, get: () => readLiveAgent().maxStopHookRetries },
    llmRequestTimeoutMs: { enumerable: true, get: () => readLiveAgent().llmRequestTimeoutMs },
    llmTransientMaxRetries: { enumerable: true, get: () => readLiveAgent().llmTransientMaxRetries },
    maxQueuedSessions: { enumerable: true, get: () => readLiveAgent().maxQueuedSessions },
    maxQueuedTurnsPerSession: {
      enumerable: true,
      get: () => readLiveAgent().maxQueuedTurnsPerSession,
    },
    shutdownGraceMs: { enumerable: true, get: () => readLiveAgent().shutdownGraceMs },
    maxReactiveCompactsPerTurn: {
      enumerable: true,
      get: () => readLiveAgent().compaction?.maxReactiveCompactsPerTurn,
    },
    reactiveCompactMinReclaimRatio: {
      enumerable: true,
      get: () => readLiveAgent().compaction?.reactiveCompactMinReclaimRatio,
    },
    defaultToolTimeoutMs: {
      enumerable: true,
      get: () => readLiveAgent().toolsSecurity?.defaultToolTimeoutMs,
    },
    maxParallelToolsPerStep: {
      enumerable: true,
      get: () => readLiveAgent().toolsSecurity?.maxParallelToolsPerStep,
    },
  })
  return loopConfig as Partial<AgentLoopConfig>
}

async function resolveAgentSandboxOptions(
  agentConfig: AgentGlobalConfig,
  rootDir: string,
): Promise<Pick<AgentServiceOptions, 'sandboxMode' | 'sandboxPolicy' | 'sandboxBackend'>> {
  const sandbox = agentConfig.toolsSecurity?.sandbox
  const mode = parseSandboxMode(sandbox?.mode) ?? SandboxMode.OFF
  const workspaceRoot = sandbox?.workspaceRoot ?? rootDir

  if (sandbox === undefined || mode === SandboxMode.OFF) {
    const sandboxBackend = new HostDirectSandboxBackend({
      workspaceRoot,
      deniedPaths: sandbox?.deniedPaths,
      envAllowlist: sandbox?.envAllowlist,
    })
    return { sandboxMode: SandboxMode.OFF, sandboxBackend }
  }

  const policy: SandboxPolicy = {
    mode,
    workspaceRoot,
    ...(sandbox.allowNetwork !== undefined ? { isNetworkAllowed: sandbox.allowNetwork } : {}),
    ...(sandbox.allowEscalationApproval !== undefined
      ? { isEscalationApprovalAllowed: sandbox.allowEscalationApproval }
      : {}),
    ...(sandbox.deniedPaths !== undefined ? { deniedPaths: sandbox.deniedPaths } : {}),
  }
  const sandboxBackend = await createSandboxBackend({
    mode,
    workspaceRoot: policy.workspaceRoot,
    isNetworkAllowed: policy.isNetworkAllowed,
    deniedPaths: policy.deniedPaths,
    envAllowlist: sandbox.envAllowlist,
    isStrictKernelIsolationRequired: sandbox.strictKernelIsolation,
  })
  return { sandboxMode: mode, sandboxPolicy: policy, sandboxBackend }
}

function buildSpillSubconfig(
  agentConfig: AgentGlobalConfig,
): Readonly<Record<string, unknown>> | undefined {
  const mapped: Record<string, unknown> = {}
  setDefinedProperty(mapped, 'spillThresholdBytes', agentConfig.spillThresholdBytes)
  setDefinedProperty(mapped, 'spillPreviewChars', agentConfig.spillPreviewChars)
  return nonEmptyRecordOrUndefined(mapped)
}

function buildCompactionSubconfig(
  agentConfig: AgentGlobalConfig,
): Readonly<Record<string, unknown>> | undefined {
  const mapped: Record<string, unknown> = {}
  if (agentConfig.microcompact !== undefined) {
    const micro: Record<string, unknown> = {}
    setDefinedProperty(micro, 'enabled', agentConfig.microcompact.enabled)
    setDefinedProperty(
      micro,
      'keepRecentToolResults',
      agentConfig.microcompact.keepRecentToolResults,
    )
    setDefinedProperty(micro, 'inlineCharLimit', agentConfig.microcompact.inlineCharLimit)
    setDefinedProperty(mapped, 'microcompact', nonEmptyRecordOrUndefined(micro))
  }
  if (agentConfig.compaction !== undefined) {
    const auto: Record<string, unknown> = {}
    setDefinedProperty(auto, 'autoCompactRatio', agentConfig.compaction.autoCompactRatio)
    setDefinedProperty(auto, 'keepTailTurns', agentConfig.compaction.keepTailTurns)
    setDefinedProperty(auto, 'summaryModelId', agentConfig.compaction.summaryModelId)
    setDefinedProperty(mapped, 'autoCompact', nonEmptyRecordOrUndefined(auto))

    const reactive: Record<string, unknown> = {}
    setDefinedProperty(
      reactive,
      'maxAttemptsPerTurn',
      agentConfig.compaction.maxReactiveCompactsPerTurn,
    )
    setDefinedProperty(
      reactive,
      'minReclaimRatio',
      agentConfig.compaction.reactiveCompactMinReclaimRatio,
    )
    setDefinedProperty(mapped, 'reactiveCompact', nonEmptyRecordOrUndefined(reactive))
  }
  return nonEmptyRecordOrUndefined(mapped)
}

function buildSubagentsSubconfig(
  agentConfig: AgentGlobalConfig,
): Readonly<Record<string, unknown>> | undefined {
  const raw = agentConfig.subagents
  if (raw === undefined) return undefined
  const mapped: Record<string, unknown> = {}
  setDefinedProperty(mapped, 'isEnabled', raw.enabled)
  setDefinedProperty(mapped, 'profileRoots', raw.profileRoots)
  setDefinedProperty(mapped, 'maxConcurrentSubagents', raw.maxConcurrent)
  setDefinedProperty(mapped, 'maxSubagentDepth', raw.maxDepth)
  setDefinedProperty(mapped, 'defaultMaxSteps', raw.defaultMaxSteps)
  return nonEmptyRecordOrUndefined(mapped)
}

/**
 * Assemble production {@link AgentServiceOptions} including live L0 config getters,
 * optional OS sandbox backend, compaction/spill settings, skills, and subagent guardrails.
 *
 * @param params - Active context/config reader, workspace root, and shared redactor.
 * @returns Ready-to-mount {@link AgentServiceOptions}.
 */
export async function buildAgentServiceOptions(params: {
  readonly readLiveAgent: () => AgentGlobalConfig
  readonly initialAgentConfig: AgentGlobalConfig
  readonly rootDir: string
  readonly redactor?: SecretRedactor
}): Promise<AgentServiceOptions> {
  const { initialAgentConfig, rootDir } = params
  const toolsSecurity = initialAgentConfig.toolsSecurity
  const sandboxOptions = await resolveAgentSandboxOptions(initialAgentConfig, rootDir)

  const options: Record<string, unknown> = {
    workspaceRoot: rootDir,
    ...(params.redactor !== undefined ? { redactor: params.redactor } : {}),
    loopConfig: buildLiveAgentLoopConfig(params.readLiveAgent),
    ...sandboxOptions,
  }
  setDefinedProperty(options, 'approvalTimeoutMs', toolsSecurity?.approvalTimeoutMs)
  setDefinedProperty(options, 'approvalSweepIntervalMs', toolsSecurity?.approvalSweepIntervalMs)
  setDefinedProperty(
    options,
    'isAutoApproveLowRiskReadOnly',
    toolsSecurity?.autoApproveLowRiskReadOnly,
  )
  setDefinedProperty(options, 'spillConfig', buildSpillSubconfig(initialAgentConfig))
  setDefinedProperty(options, 'compactionConfig', buildCompactionSubconfig(initialAgentConfig))
  setDefinedProperty(options, 'subagentsConfig', buildSubagentsSubconfig(initialAgentConfig))
  setDefinedProperty(options, 'skillsConfig', initialAgentConfig.skills)
  if (toolsSecurity?.eagerToolSoftLimit !== undefined) {
    options.toolSearch = { eagerToolSoftLimit: toolsSecurity.eagerToolSoftLimit }
  }
  return options as AgentServiceOptions
}

/** Built-in `@elysia-ai/plugin-agent` system plugin mounting `LlmService` and `AgentService`. */
export const agentPlugin: PluginDefinition<AgentGlobalConfig> = definePlugin({
  name: 'plugin-agent',
  inject: ['config', 'db'] as const,
  Config: AgentGlobalConfigSchema,
  async apply(ctx: Context, config: AgentGlobalConfig): Promise<void> {
    const hostRuntime = ctx.get(HOST_RUNTIME_SERVICE_KEY, true) as HostRuntimeContext | undefined
    const rootDir = hostRuntime?.rootDir ?? process.cwd()

    if (ctx.get(LLM_SERVICE_KEY, true) === undefined) {
      await Promise.resolve(
        ctx.plugin(
          LlmService as KernelPlugin<Record<string, unknown>>,
          buildLlmServiceOptions(config) as Record<string, unknown>,
        ),
      )
    }

    if (ctx.get(AGENT_SERVICE_KEY, true) === undefined) {
      const agentOptions = await buildAgentServiceOptions({
        readLiveAgent: () => {
          const liveConfig = ctx.get(CONFIG_SERVICE_KEY, true) as ConfigService | undefined
          return liveConfig !== undefined ? liveConfig.getSnapshot().data.agent : config
        },
        initialAgentConfig: config,
        rootDir,
        redactor: hostRuntime?.redactor,
      })
      await Promise.resolve(
        ctx.plugin(
          AgentService as KernelPlugin<Record<string, unknown>>,
          agentOptions as Record<string, unknown>,
        ),
      )
    }
  },
  onConfigUpdate(): void {
    // L0 agent loop parameters are read dynamically via getters bound to ctx.config.
  },
})

export default agentPlugin
