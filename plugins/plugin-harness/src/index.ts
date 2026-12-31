/**
 * Public entrypoint for `@elysia-ai/plugin-harness`: local workspace filesystem,
 * multi-tier tolerant editing, transactional patch application, fast glob/grep search,
 * cross-platform persistent-CWD shell, background job management, interaction tools,
 * and SSRF-guarded web search.
 */

import {
  type AgentServiceApi,
  TOOL_GUARD_ACTION_RANK,
  ToolApprovalMode,
  ToolErrorCode,
  type ToolExecutionContext,
  ToolGuardAction,
  type ToolPreExecuteDecision,
} from '@elysia-ai/agent'
import {
  type Context,
  type Disposable,
  definePlugin,
  HOST_RUNTIME_SERVICE_KEY,
  type HostRuntimeContext,
  isPlainRecord,
  type PluginDefinition,
} from '@elysia-ai/kernel'
import { registerHarnessCapabilities } from './capabilities.ts'
import { type HarnessPluginConfig, HarnessPluginConfigSchema } from './config.ts'
import { createApplyPatchTool } from './fs/apply-patch-tool.ts'
import { createEditTool } from './fs/edit-tool.ts'
import { SessionFileStateStore } from './fs/file-state.ts'
import { HarnessPathGuard } from './fs/path-guard.ts'
import { createReadTool } from './fs/read-tool.ts'
import { createGlobTool, createGrepTool } from './fs/search-tools.ts'
import { createWriteTool } from './fs/write-tool.ts'
import {
  createAskUserQuestionTool,
  createTodoWriteTool,
  SessionTodoStore,
} from './interaction/interaction-tools.ts'
import { matchDangerousCommand } from './shell/dangerous-command.ts'
import { BackgroundJobManager } from './shell/job-manager.ts'
import { resolveHostShell } from './shell/shell-provider.ts'
import {
  createJobKillTool,
  createJobListTool,
  createJobOutputTool,
  createShellTool,
} from './shell/shell-tools.ts'
import { resolveSessionPathScope } from './tool-helpers.ts'
import { createWebSearchTool } from './web/web-search-tool.ts'

/** Canonical workspace package identifier for `@elysia-ai/plugin-harness`. */
export const PLUGIN_HARNESS_PACKAGE_NAME = '@elysia-ai/plugin-harness' as const

const PLUGIN_NAME = 'plugin-harness' as const
const AGENT_SERVICE_KEY = 'agent' as const
const TOOLS_PRE_EXECUTE_EVENT = 'tools/pre-execute' as const
const APPLY_PATCH_TOOL_NAME = 'apply_patch' as const
const FS_SINGLE_PATH_TOOLS: ReadonlySet<string> = new Set(['read', 'write', 'edit'])
const FS_OPTIONAL_PATH_TOOLS: ReadonlySet<string> = new Set(['glob', 'grep'])
const PATCH_FILE_DIRECTIVE_PATTERN = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s+(.+?)\s*$/gm

/** Authoritative Zod v4 configuration schema for `@elysia-ai/plugin-harness`. */
export const Config = HarnessPluginConfigSchema

function disposeAll(disposers: Disposable[]): void {
  for (const dispose of disposers.splice(0).reverse()) {
    dispose()
  }
}

function asInputRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return isPlainRecord(value) ? value : null
}

function tightenDecision(
  downstream: ToolPreExecuteDecision,
  candidate: ToolPreExecuteDecision,
): ToolPreExecuteDecision {
  if (TOOL_GUARD_ACTION_RANK[candidate.action] > TOOL_GUARD_ACTION_RANK[downstream.action]) {
    return candidate
  }
  return downstream
}

function extractTargetPaths(
  toolCtx: ToolExecutionContext,
  shellToolName: string | null,
): readonly string[] {
  const input = asInputRecord(toolCtx.resolvedInput)
  if (input === null) return []

  if (FS_SINGLE_PATH_TOOLS.has(toolCtx.toolName)) {
    return typeof input.filePath === 'string' ? [input.filePath] : []
  }
  if (FS_OPTIONAL_PATH_TOOLS.has(toolCtx.toolName)) {
    return typeof input.path === 'string' ? [input.path] : []
  }
  if (toolCtx.toolName === APPLY_PATCH_TOOL_NAME && typeof input.patch === 'string') {
    const paths: string[] = []
    for (const match of input.patch.matchAll(PATCH_FILE_DIRECTIVE_PATTERN)) {
      const target = match[1]
      if (target !== undefined && target.length > 0) paths.push(target)
    }
    return paths
  }
  if (shellToolName !== null && toolCtx.toolName === shellToolName) {
    return typeof input.cwd === 'string' ? [input.cwd] : []
  }
  return []
}

async function evaluatePathGuards(params: {
  readonly pathGuard: HarnessPathGuard
  readonly targetPaths: readonly string[]
  readonly sessionCwd: string
  readonly extraAuthorizedRoot: string | undefined
  readonly approvalMode: ToolApprovalMode | undefined
  readonly isReadOnlyTool: boolean
  readonly downstream: ToolPreExecuteDecision
}): Promise<ToolPreExecuteDecision | null> {
  let pendingApprovalDecision: ToolPreExecuteDecision | null = null

  for (const targetPath of params.targetPaths) {
    const check = await params.pathGuard.inspectPath(
      targetPath,
      params.sessionCwd,
      params.extraAuthorizedRoot,
    )
    if (check.matchedDeniedPattern !== undefined) {
      return {
        action: ToolGuardAction.DENY,
        errorCode: ToolErrorCode.GUARD_DENIED,
        reason: `Access to sensitive path "${targetPath}" is hard-denied (matched "${check.matchedDeniedPattern}").`,
      }
    }
    if (!check.isOutsideWorkspace) {
      continue
    }
    if (!params.pathGuard.canApproveOutsideWorkspace()) {
      return {
        action: ToolGuardAction.DENY,
        errorCode: ToolErrorCode.GUARD_DENIED,
        reason: `Path "${targetPath}" is outside configured workspace roots and outside access is disabled.`,
      }
    }
    if (params.approvalMode === ToolApprovalMode.FULL_CONTROL || params.isReadOnlyTool) {
      continue
    }
    pendingApprovalDecision ??= tightenDecision(params.downstream, {
      action: ToolGuardAction.REQUIRE_APPROVAL,
      reason: `Path "${targetPath}" is outside configured workspace roots and requires approval.`,
    })
  }
  return pendingApprovalDecision
}

function evaluateShellCommandGuard(
  toolCtx: ToolExecutionContext,
  shellToolName: string | null,
  approvalMode: ToolApprovalMode | undefined,
  downstream: ToolPreExecuteDecision,
): ToolPreExecuteDecision {
  if (
    shellToolName === null ||
    toolCtx.toolName !== shellToolName ||
    approvalMode === ToolApprovalMode.FULL_CONTROL
  ) {
    return downstream
  }
  const input = asInputRecord(toolCtx.resolvedInput)
  const command = input?.command
  if (typeof command !== 'string') {
    return downstream
  }
  const match = matchDangerousCommand(command)
  if (match === null) {
    return downstream
  }
  return tightenDecision(downstream, {
    action: ToolGuardAction.REQUIRE_APPROVAL,
    reason: match.reason,
  })
}

function createHarnessPreExecuteHook(params: {
  readonly pathGuard: HarnessPathGuard
  readonly fileState: SessionFileStateStore
  readonly shellToolName: string | null
}) {
  return async (
    toolCtx: ToolExecutionContext,
    next: () => Promise<ToolPreExecuteDecision>,
  ): Promise<ToolPreExecuteDecision> => {
    const downstream = await next()
    if (downstream.action === ToolGuardAction.DENY) {
      return downstream
    }

    const { sessionCwd, extraAuthorizedRoot } = resolveSessionPathScope(params, toolCtx)
    const targetPaths = extractTargetPaths(toolCtx, params.shellToolName)
    const pathDecision = await evaluatePathGuards({
      pathGuard: params.pathGuard,
      targetPaths,
      sessionCwd,
      extraAuthorizedRoot,
      approvalMode: toolCtx.approvalMode,
      isReadOnlyTool: toolCtx.entry.readOnly,
      downstream,
    })
    if (pathDecision !== null) {
      return pathDecision
    }

    return evaluateShellCommandGuard(
      toolCtx,
      params.shellToolName,
      toolCtx.approvalMode,
      downstream,
    )
  }
}

function registerHarnessTools(params: {
  readonly agent: AgentServiceApi
  readonly config: HarnessPluginConfig
  readonly pathGuard: HarnessPathGuard
  readonly fileState: SessionFileStateStore
  readonly todoStore: SessionTodoStore
  readonly jobManager: BackgroundJobManager
  readonly resolvedShell: ReturnType<typeof resolveHostShell> | null
  readonly disposers: Disposable[]
}): void {
  const { agent, config, pathGuard, fileState, todoStore, jobManager, resolvedShell, disposers } =
    params
  const writeDeps = {
    pathGuard,
    fileState,
    enforceReadBeforeWrite: config.enforceReadBeforeWrite,
  }

  disposers.push(agent.registerTool(createReadTool({ pathGuard, fileState })))
  disposers.push(agent.registerTool(createWriteTool(writeDeps)))
  disposers.push(agent.registerTool(createEditTool(writeDeps)))
  disposers.push(agent.registerTool(createApplyPatchTool(writeDeps)))
  disposers.push(agent.registerTool(createGlobTool({ pathGuard, fileState })))
  disposers.push(agent.registerTool(createGrepTool({ pathGuard, fileState })))

  if (resolvedShell !== null) {
    disposers.push(
      agent.registerTool(
        createShellTool({
          shell: resolvedShell,
          config: config.shell,
          pathGuard,
          fileState,
          jobManager,
        }),
      ),
    )
    disposers.push(agent.registerTool(createJobListTool(jobManager)))
    disposers.push(agent.registerTool(createJobOutputTool(jobManager)))
    disposers.push(agent.registerTool(createJobKillTool(jobManager)))
  }

  disposers.push(agent.registerTool(createTodoWriteTool(todoStore)))
  disposers.push(agent.registerTool(createAskUserQuestionTool()))

  if (config.webSearch.enabled) {
    disposers.push(agent.registerTool(createWebSearchTool(config.webSearch)))
  }
}

/**
 * Built-in `@elysia-ai/plugin-harness` plugin registering local workspace filesystem,
 * search, persistent-CWD shell, background job, interaction, and web search tools
 * plus strict monotonic `tools/pre-execute` path & command guards.
 */
export const harnessPlugin: PluginDefinition<HarnessPluginConfig> = definePlugin({
  name: PLUGIN_NAME,
  inject: [AGENT_SERVICE_KEY] as const,
  Config: HarnessPluginConfigSchema,
  apply(ctx: Context, config: HarnessPluginConfig): void {
    const agent = ctx.get(AGENT_SERVICE_KEY) as AgentServiceApi
    const hostRuntime = ctx.get(HOST_RUNTIME_SERVICE_KEY, true) as HostRuntimeContext | undefined
    const fallbackRoot = hostRuntime?.rootDir ?? process.cwd()

    const pathGuard = new HarnessPathGuard({
      workspaceRoots: config.workspaceRoots,
      fallbackRoot,
      deniedPaths: config.deniedPaths,
      allowOutsideWorkspaceWithApproval: config.allowOutsideWorkspaceWithApproval,
    })
    const fileState = new SessionFileStateStore(pathGuard.getPrimaryRoot())
    const todoStore = new SessionTodoStore()
    const jobManager = new BackgroundJobManager()
    const resolvedShell = config.shell.enabled
      ? resolveHostShell(config.shell.preferredWindowsShell)
      : null

    const disposers: Disposable[] = []
    try {
      disposers.push(registerHarnessCapabilities(ctx))
      disposers.push(
        ctx.on(
          TOOLS_PRE_EXECUTE_EVENT,
          createHarnessPreExecuteHook({
            pathGuard,
            fileState,
            shellToolName: resolvedShell?.toolName ?? null,
          }),
        ),
      )
      registerHarnessTools({
        agent,
        config,
        pathGuard,
        fileState,
        todoStore,
        jobManager,
        resolvedShell,
        disposers,
      })
    } catch (error: unknown) {
      jobManager.dispose()
      disposeAll(disposers)
      throw error
    }

    ctx.effect(() => {
      return () => {
        jobManager.dispose()
        disposeAll(disposers)
      }
    }, PLUGIN_NAME)
  },
})

export {
  HARNESS_FS_READ_CAPABILITY,
  HARNESS_FS_WRITE_CAPABILITY,
  HARNESS_INTERACTION_CAPABILITY,
  HARNESS_SHELL_EXEC_CAPABILITY,
  HARNESS_WEB_SEARCH_CAPABILITY,
  registerHarnessCapabilities,
} from './capabilities.ts'
export {
  DEFAULT_HARNESS_DENIED_PATHS,
  DEFAULT_SHELL_TIMEOUT_MS,
  DEFAULT_WEB_SEARCH_MAX_RESULTS,
  HARNESS_CONFIG_UI_GROUPS,
  type HarnessPluginConfig,
  HarnessPluginConfigSchema,
  type HarnessShellConfig,
  HarnessShellConfigSchema,
  type HarnessWebSearchConfig,
  HarnessWebSearchConfigSchema,
  type WebSearchProvider,
  WebSearchProviderSchema,
  type WindowsShellPreference,
  WindowsShellPreferenceSchema,
} from './config.ts'
export {
  type ApplyPatchToolDeps,
  ApplyPatchToolInputSchema,
  createApplyPatchTool,
} from './fs/apply-patch-tool.ts'
export {
  applyCascadingEditMatch,
  type EditMatchResult,
  type EditMatchStrategy,
} from './fs/edit-matchers.ts'
export {
  createEditTool,
  type EditToolDeps,
  EditToolInputSchema,
} from './fs/edit-tool.ts'
export {
  type FileObservation,
  type FileRewindSnapshot,
  FS_NOT_OBSERVED_ERROR_CODE,
  FS_STALE_VERSION_ERROR_CODE,
  MAX_REWIND_SNAPSHOT_BYTES,
  MAX_REWIND_SNAPSHOTS_PER_SESSION,
  type ReadRangeCacheEntry,
  SessionFileStateStore,
} from './fs/file-state.ts'
export {
  HarnessPathGuard,
  type HarnessPathGuardOptions,
  type ResolvedPathCheck,
} from './fs/path-guard.ts'
export {
  createReadTool,
  type ReadToolDeps,
  ReadToolInputSchema,
} from './fs/read-tool.ts'
export {
  compileGlobToRegExp,
  createGlobTool,
  createGrepTool,
  GlobToolInputSchema,
  GrepToolInputSchema,
  type SearchToolsDeps,
} from './fs/search-tools.ts'
export {
  createWriteTool,
  type WriteToolDeps,
  WriteToolInputSchema,
} from './fs/write-tool.ts'
export {
  AskUserQuestionInputSchema,
  createAskUserQuestionTool,
  createTodoWriteTool,
  SessionTodoStore,
  type TodoItem,
  TodoItemSchema,
  TodoWriteInputSchema,
  UserQuestionItemSchema,
} from './interaction/interaction-tools.ts'
export {
  type DangerousCommandMatch,
  matchDangerousCommand,
} from './shell/dangerous-command.ts'
export {
  BackgroundJobManager,
  type BackgroundJobOutputSlice,
  type BackgroundJobSnapshot,
  type BackgroundJobStatus,
  killProcessTree,
} from './shell/job-manager.ts'
export {
  buildShellInvocationArgs,
  type ResolvedShellSpec,
  resolveHostShell,
  type ShellDialect,
} from './shell/shell-provider.ts'
export {
  createJobKillTool,
  createJobListTool,
  createJobOutputTool,
  createShellTool,
  JobKillInputSchema,
  JobListInputSchema,
  JobOutputInputSchema,
  ShellToolInputSchema,
  type ShellToolsDeps,
} from './shell/shell-tools.ts'
export {
  createWebSearchTool,
  parseDuckDuckGoLiteHtml,
  type WebSearchHit,
  WebSearchToolInputSchema,
} from './web/web-search-tool.ts'

export default harnessPlugin
