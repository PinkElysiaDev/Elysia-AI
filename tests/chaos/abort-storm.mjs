#!/usr/bin/env node
/**
 * L4 Chaos Script: Concurrent Agent Turn AbortSignal Storm.
 *
 * Launches N concurrent Agent TurnMachine runs executing long-running tools and
 * injects randomized mid-flight AbortSignals and tool timeouts, verifying:
 * 1. 100% of aborted turns converge to a terminal state in < 1000ms;
 * 2. Every committed `tool.call` is paired with a valid synthetic `tool.result` (`orphanToolCalls === 0`);
 * 3. Zero leaked tool timers/handles (`leakedHandles === 0`) and zero sessions stuck in `running`.
 *
 * Usage:
 *   node tests/chaos/abort-storm.mjs [--scale=ci|full] [--turns 20] [--min-abort-ms 15] [--max-abort-ms 100] [--seed 20261208] [--json]
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AgentEventType,
  AgentLoopConfigSchema,
  ContentBlockType,
  createDurableInbox,
  createFiveGateToolPipeline,
  createSessionDbHandle,
  createToolRegistry,
  EventAppender,
  FinishReason,
  LlmService,
  PromptComposer,
  ToolApprovalPolicy,
  ToolRiskLevel,
  TurnMachine,
  TurnPhase,
} from '@elysia-ai/agent'
import { AgentSessionStatus, DatabaseService } from '@elysia-ai/database'
import {
  createKernel,
  ElysiaRootConfigSchema,
  LogLevel,
  RootChildGroup,
  Service,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { z } from 'zod'

const CLI_ARG_OFFSET = 2
const SCALE_CI = 'ci'
const SCALE_FULL = 'full'
const SCALE_PRESETS = Object.freeze({
  [SCALE_CI]: Object.freeze({ turnCount: 20, minAbortMs: 15, maxAbortMs: 100 }),
  [SCALE_FULL]: Object.freeze({ turnCount: 60, minAbortMs: 15, maxAbortMs: 250 }),
})
const DEFAULT_PRNG_SEED = 20_261_208
const MAX_CONVERGENCE_BUDGET_MS = 1_000
const SIMULATED_LONG_TOOL_SLEEP_MS = 30_000
const DEFAULT_TOOL_TIMEOUT_MS = 5_000
const STREAM_CHUNK_DELAY_MS = 10
const TEST_MODEL_ID = 'chaos/abort-v1'
const TEST_PROVIDER_ID = 'chaos'
const CONTEXT_WINDOW_TOKENS = 32_000
const MAX_OUTPUT_TOKENS = 4_096
const LCG_MULTIPLIER = 1_664_525
const LCG_INCREMENT = 1_013_904_223
const LCG_MODULUS = 0x1_0000_0000
const PERCENTILE_P50 = 0.5
const PERCENTILE_P95 = 0.95
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/
const TEMP_DIR_PREFIX = 'elysia-chaos-abort-'
const JSON_INDENT_SPACES = 2
const EXIT_OK = 0
const EXIT_FAIL = 1

const TERMINAL_PHASES = new Set([TurnPhase.COMPLETED, TurnPhase.ABORTED, TurnPhase.ERROR])

const CHAOS_PRINCIPAL = Object.freeze({
  userId: 'chaos-user',
  displayName: 'Chaos Operator',
  role: 'member',
  isAdmin: false,
})

class InlineChaosConfigService extends Service {
  static provide = 'config'

  constructor(ctx, dbFileUrl) {
    super(ctx, 'config')
    this.snapshotData = ElysiaRootConfigSchema.parse({
      database: { url: dbFileUrl },
      agent: { defaultModel: TEST_MODEL_ID },
    })
  }

  getSnapshot() {
    return { data: this.snapshotData }
  }

  listSecretKeys() {
    return []
  }

  getSecret() {
    return undefined
  }
}

function splitCliToken(argv, index) {
  const token = argv[index]
  const eqIndex = token.indexOf('=')
  if (eqIndex >= 0) {
    return {
      flag: token.slice(0, eqIndex),
      inlineValue: token.slice(eqIndex + 1),
    }
  }
  return { flag: token, inlineValue: undefined }
}

function consumeFlagValue(argv, index, flagName, inlineValue) {
  if (inlineValue !== undefined) {
    return { rawValue: inlineValue, consumedExtra: 0 }
  }
  const nextValue = argv[index + 1]
  if (nextValue === undefined) {
    throw new Error(`Missing value for ${flagName}`)
  }
  return { rawValue: nextValue, consumedExtra: 1 }
}

function parsePositiveIntValue(rawValue, flagName) {
  if (!POSITIVE_INT_PATTERN.test(rawValue)) {
    throw new Error(`Invalid value for ${flagName}: "${String(rawValue ?? '')}"`)
  }
  return Number(rawValue)
}

function parseScaleValue(rawValue) {
  if (rawValue === SCALE_CI || rawValue === SCALE_FULL) {
    return rawValue
  }
  throw new Error(
    `Invalid value for --scale: "${rawValue}" (expected "${SCALE_CI}" or "${SCALE_FULL}")`,
  )
}

function parseAbortStormArgs(argv) {
  let scale = SCALE_CI
  let turnCount
  let minAbortMs
  let maxAbortMs
  let seed = DEFAULT_PRNG_SEED
  let isJsonOutput = false

  for (let index = 0; index < argv.length; index += 1) {
    const { flag, inlineValue } = splitCliToken(argv, index)
    if (flag === '--json') {
      isJsonOutput = true
      continue
    }
    const { rawValue, consumedExtra } = consumeFlagValue(argv, index, flag, inlineValue)
    index += consumedExtra
    if (flag === '--scale') {
      scale = parseScaleValue(rawValue)
    } else if (flag === '--turns' || flag === '--concurrency') {
      turnCount = parsePositiveIntValue(rawValue, flag)
    } else if (flag === '--min-abort-ms') {
      minAbortMs = parsePositiveIntValue(rawValue, flag)
    } else if (flag === '--max-abort-ms') {
      maxAbortMs = parsePositiveIntValue(rawValue, flag)
    } else if (flag === '--seed') {
      seed = parsePositiveIntValue(rawValue, flag)
    } else {
      throw new Error(`Unknown abort-storm option: "${flag}"`)
    }
  }

  const preset = SCALE_PRESETS[scale]
  const resolvedMinAbortMs = minAbortMs ?? preset.minAbortMs
  const resolvedMaxAbortMs = Math.max(resolvedMinAbortMs, maxAbortMs ?? preset.maxAbortMs)
  return {
    scale,
    turnCount: turnCount ?? preset.turnCount,
    minAbortMs: resolvedMinAbortMs,
    maxAbortMs: resolvedMaxAbortMs,
    seed,
    isJsonOutput,
  }
}

function createSeededRandom(initialSeed) {
  let state = initialSeed >>> 0
  return () => {
    state = (Math.imul(state, LCG_MULTIPLIER) + LCG_INCREMENT) >>> 0
    return state / LCG_MODULUS
  }
}

function computeConvergenceStats(turnResults) {
  if (turnResults.length === 0) {
    return { p50ConvergenceMs: 0, p95ConvergenceMs: 0, maxConvergenceMs: 0 }
  }
  const sorted = turnResults.map((item) => item.convergenceMs).sort((a, b) => a - b)
  const pick = (ratio) =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))]
  return {
    p50ConvergenceMs: pick(PERCENTILE_P50),
    p95ConvergenceMs: pick(PERCENTILE_P95),
    maxConvergenceMs: sorted[sorted.length - 1],
  }
}

function createSlowToolExecutor(handleTracker) {
  return async (_input, runCtx) => {
    handleTracker.activeCount += 1
    try {
      await new Promise((resolve, reject) => {
        if (runCtx.signal.aborted) {
          reject(runCtx.signal.reason)
          return
        }
        const timerId = setTimeout(resolve, SIMULATED_LONG_TOOL_SLEEP_MS)
        const onAbort = () => {
          clearTimeout(timerId)
          reject(runCtx.signal.reason)
        }
        runCtx.signal.addEventListener('abort', onAbort, { once: true })
      })
      return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'completed' }] }
    } finally {
      handleTracker.activeCount -= 1
    }
  }
}

function registerChaosTools(registry, handleTracker) {
  const slowExecutor = createSlowToolExecutor(handleTracker)

  registry.register({
    name: 'chaos.slow_read',
    description: 'Cancellable slow read tool',
    inputSchema: z.object({ idx: z.number() }),
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [],
    needsApproval: ToolApprovalPolicy.NEVER,
    execute: slowExecutor,
  })

  registry.register({
    name: 'chaos.slow_write',
    description: 'Cancellable slow write tool',
    inputSchema: z.object({ idx: z.number() }),
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.MEDIUM,
    requiredCapabilities: [],
    needsApproval: ToolApprovalPolicy.NEVER,
    execute: slowExecutor,
  })
}

function createHotUnloadChaosPlugin(registry, handleTracker, unloadTracker) {
  return {
    name: 'chaos-hot-unload-plugin',
    apply(ctx) {
      const pluginController = new AbortController()
      const disposeTool = registry.register({
        name: 'chaos.hot_unload_tool',
        description: 'Cancellable tool owned by an L1 hot-unloadable Cordis plugin fiber',
        inputSchema: z.object({ idx: z.number() }),
        readOnly: true,
        destructive: false,
        concurrencySafe: true,
        riskLevel: ToolRiskLevel.LOW,
        requiredCapabilities: [],
        needsApproval: ToolApprovalPolicy.NEVER,
        execute: async (_input, runCtx) => {
          handleTracker.activeCount += 1
          try {
            const combinedSignal = AbortSignal.any([runCtx.signal, pluginController.signal])
            await new Promise((resolve, reject) => {
              if (combinedSignal.aborted) {
                reject(combinedSignal.reason)
                return
              }
              const timerId = setTimeout(resolve, SIMULATED_LONG_TOOL_SLEEP_MS)
              const onAbort = () => {
                clearTimeout(timerId)
                reject(combinedSignal.reason)
              }
              combinedSignal.addEventListener('abort', onAbort, { once: true })
            })
            return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'completed' }] }
          } finally {
            handleTracker.activeCount -= 1
          }
        },
      })
      ctx.effect(() => () => {
        unloadTracker.hotUnloadInjectedCount += 1
        pluginController.abort(new Error('L1 plugin hot-unloaded mid-turn'))
        disposeTool()
      })
    },
  }
}

function buildChaosModelInfo() {
  return {
    id: TEST_MODEL_ID,
    providerId: TEST_PROVIDER_ID,
    displayName: 'Chaos Model',
    capabilities: {
      contextWindow: CONTEXT_WINDOW_TOKENS,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      supportsVision: false,
      supportsTools: true,
      supportsThinking: false,
      supportsPromptCache: false,
    },
  }
}

function createChaosLlmProvider() {
  let callCounter = 0
  return {
    id: TEST_PROVIDER_ID,
    displayName: 'Chaos Abort Provider',
    listModels: () => [buildChaosModelInfo()],
    stream(request) {
      const batchId = ++callCounter
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'message_start', model: TEST_MODEL_ID }
          await new Promise((resolve) => setTimeout(resolve, STREAM_CHUNK_DELAY_MS))
          if (request.signal?.aborted) {
            throw request.signal.reason ?? new Error('stream aborted')
          }
          const tools = [
            {
              id: `call-r-${String(batchId)}`,
              name: batchId % 4 === 0 ? 'chaos.hot_unload_tool' : 'chaos.slow_read',
            },
            { id: `call-w-${String(batchId)}`, name: 'chaos.slow_write' },
          ]
          for (const [idx, tool] of tools.entries()) {
            yield {
              type: 'block_start',
              index: idx,
              blockType: 'tool_use',
              toolUseId: tool.id,
              toolName: tool.name,
            }
            yield {
              type: 'tool_input_delta',
              index: idx,
              partialJson: JSON.stringify({ idx: batchId }),
            }
            yield { type: 'block_stop', index: idx }
          }
          yield { type: 'message_stop', finishReason: FinishReason.TOOL_USE }
        },
      }
    },
  }
}

async function auditSessionEventClosure(appender, sessionIds) {
  let totalToolCalls = 0
  let orphanToolCallCount = 0
  let stuckRunningSessionCount = 0

  for (const sessionId of sessionIds) {
    const session = await appender.getSession(sessionId)
    if (session?.status !== AgentSessionStatus.IDLE) {
      stuckRunningSessionCount += 1
    }
    const events = await appender.loadAllEvents(sessionId)
    const callIds = new Set()
    const resultIds = new Set()
    for (const event of events) {
      const toolCallId = event.payload.toolCallId
      if (typeof toolCallId !== 'string') continue
      if (event.type === AgentEventType.TOOL_CALL) callIds.add(toolCallId)
      if (event.type === AgentEventType.TOOL_RESULT) resultIds.add(toolCallId)
    }
    totalToolCalls += callIds.size
    for (const callId of callIds) {
      if (!resultIds.has(callId)) orphanToolCallCount += 1
    }
  }
  return { totalToolCalls, orphanToolCallCount, stuckRunningSessionCount }
}

async function executeAbortedTurn(harness, sessionId, turnIdx, abortDelayMs) {
  const controller = new AbortController()
  let abortedAtMs = 0
  const abortTimer = setTimeout(() => {
    abortedAtMs = performance.now()
    controller.abort(`chaos_abort_turn_${String(turnIdx)}`)
  }, abortDelayMs)

  const machine = new TurnMachine({
    ctx: harness.kernel.root,
    llm: harness.kernel.root.llm,
    appender: harness.appender,
    inbox: harness.inbox,
    registry: harness.registry,
    pipeline: harness.pipeline,
    promptComposer: harness.promptComposer,
    config: AgentLoopConfigSchema.parse({ defaultModel: TEST_MODEL_ID }),
    sessionId,
    turnId: `chaos-turn-${String(turnIdx)}`,
    modelId: TEST_MODEL_ID,
    initialContent: [{ type: ContentBlockType.TEXT, text: `Abort storm turn ${String(turnIdx)}` }],
    principal: CHAOS_PRINCIPAL,
    signal: controller.signal,
  })

  try {
    const outcome = await machine.run()
    const finishedAtMs = performance.now()
    const convergenceMs = abortedAtMs > 0 ? Math.max(0, Math.round(finishedAtMs - abortedAtMs)) : 0
    return {
      finalPhase: outcome.finalPhase,
      isTerminal: TERMINAL_PHASES.has(outcome.finalPhase),
      convergenceMs,
    }
  } finally {
    clearTimeout(abortTimer)
  }
}

async function createStormSessions(appender, turnCount) {
  const sessionIds = []
  for (let idx = 0; idx < turnCount; idx += 1) {
    const session = await appender.createSession({
      conversationKey: `chaos:abort:${String(idx)}`,
      platform: 'chaos',
      botId: 'bot1',
      channelId: `ch:${String(idx)}`,
      modelId: TEST_MODEL_ID,
    })
    sessionIds.push(session.id)
  }
  return sessionIds
}

async function mountAbortStormHarness(tempDir, dbPath, handleTracker, unloadTracker) {
  const kernel = createKernel({
    rootDir: tempDir,
    logLevel: LogLevel.ERROR,
    logDestination: { write() {} },
  })
  await kernel.mountRootChild(
    RootChildGroup.CONTROL_PLANE,
    InlineChaosConfigService,
    `file:${dbPath}`,
  )
  await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService, { baseDir: tempDir })
  await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })
  kernel.root.llm.registerProvider(createChaosLlmProvider())

  const appender = new EventAppender({
    db: createSessionDbHandle(kernel.root.db.kysely),
    ctx: kernel.root,
  })
  const inbox = createDurableInbox({ appender })
  const registry = createToolRegistry()
  registerChaosTools(registry, handleTracker)
  const hotUnloadFiber = await kernel.mountRootChild(
    RootChildGroup.BUSINESS,
    createHotUnloadChaosPlugin(registry, handleTracker, unloadTracker),
  )
  const pipeline = createFiveGateToolPipeline(kernel.root, registry, {
    defaultToolTimeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
  })
  const promptComposer = new PromptComposer()
  return { kernel, appender, inbox, registry, pipeline, promptComposer, hotUnloadFiber }
}

function buildAbortStormReport(params) {
  const isAllConvergedInTime = params.turnResults.every(
    (item) => item.isTerminal && item.convergenceMs < MAX_CONVERGENCE_BUDGET_MS,
  )
  const isPassed =
    isAllConvergedInTime &&
    params.closure.orphanToolCallCount === 0 &&
    params.closure.stuckRunningSessionCount === 0 &&
    params.leakedHandleCount === 0 &&
    params.hotUnloadInjectedCount >= 1

  return {
    scenario: 'abort-storm',
    scale: params.scale,
    isPassed,
    turnCount: params.turnCount,
    concurrency: params.turnCount,
    seed: params.seed,
    p50ConvergenceMs: params.convergence.p50ConvergenceMs,
    p95ConvergenceMs: params.convergence.p95ConvergenceMs,
    maxConvergenceMs: params.convergence.maxConvergenceMs,
    convergenceBudgetMs: MAX_CONVERGENCE_BUDGET_MS,
    totalToolCalls: params.closure.totalToolCalls,
    orphanToolCallCount: params.closure.orphanToolCallCount,
    orphanToolCalls: params.closure.orphanToolCallCount,
    stuckRunningSessionCount: params.closure.stuckRunningSessionCount,
    leakedHandleCount: params.leakedHandleCount,
    leakedHandles: params.leakedHandleCount,
    hotUnloadInjectedCount: params.hotUnloadInjectedCount,
    durationMs: params.durationMs,
  }
}

/**
 * Execute the concurrent Agent Turn AbortSignal storm chaos scenario.
 *
 * @param {{ scale?: 'ci' | 'full'; turnCount?: number; minAbortMs?: number; maxAbortMs?: number; seed?: number }} [options]
 * @returns {Promise<Record<string, unknown>>} Structured chaos verification report.
 */
export async function runAbortStormChaos(options = {}) {
  const scale = options.scale ?? SCALE_CI
  const preset = SCALE_PRESETS[scale] ?? SCALE_PRESETS[SCALE_CI]
  const turnCount = options.turnCount ?? preset.turnCount
  const minAbortMs = options.minAbortMs ?? preset.minAbortMs
  const maxAbortMs = Math.max(minAbortMs, options.maxAbortMs ?? preset.maxAbortMs)
  const seed = options.seed ?? DEFAULT_PRNG_SEED
  const nextRand = createSeededRandom(seed)
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  const dbPath = path.join(tempDir, 'abort-storm.db')
  const handleTracker = { activeCount: 0 }
  const unloadTracker = { hotUnloadInjectedCount: 0 }
  const harness = await mountAbortStormHarness(tempDir, dbPath, handleTracker, unloadTracker)

  try {
    const startedAt = performance.now()
    const sessionIds = await createStormSessions(harness.appender, turnCount)
    const hotUnloadDelayMs = Math.max(
      STREAM_CHUNK_DELAY_MS + 5,
      Math.floor((minAbortMs + maxAbortMs) / 2),
    )
    const hotUnloadTask = new Promise((resolve) => {
      setTimeout(() => {
        void harness.hotUnloadFiber.dispose().finally(resolve)
      }, hotUnloadDelayMs)
    })
    const [turnResults] = await Promise.all([
      Promise.all(
        sessionIds.map((sessionId, idx) => {
          const delayMs = minAbortMs + Math.floor(nextRand() * (maxAbortMs - minAbortMs + 1))
          return executeAbortedTurn(harness, sessionId, idx, delayMs)
        }),
      ),
      hotUnloadTask,
    ])

    const convergence = computeConvergenceStats(turnResults)
    const closure = await auditSessionEventClosure(harness.appender, sessionIds)
    await harness.appender.flushAndClose()
    const durationMs = Math.round(performance.now() - startedAt)

    return buildAbortStormReport({
      scale,
      turnCount,
      seed,
      turnResults,
      convergence,
      closure,
      leakedHandleCount: handleTracker.activeCount,
      hotUnloadInjectedCount: unloadTracker.hotUnloadInjectedCount,
      durationMs,
    })
  } finally {
    await harness.kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: EXIT_OK })
    await fs.rm(tempDir, { recursive: true, force: true })
  }
}

function formatAbortSummaryLine(report) {
  return `[abort-storm] scale=${String(report.scale)} passed=${String(report.isPassed)} concurrency=${String(report.concurrency)} p95Convergence=${String(report.p95ConvergenceMs)}ms maxConvergence=${String(report.maxConvergenceMs)}ms orphanToolCalls=${String(report.orphanToolCalls)} leakedHandles=${String(report.leakedHandles)} duration=${String(report.durationMs)}ms`
}

function isDirectEntry() {
  const entry = process.argv[1]
  return entry !== undefined && path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url))
}

if (isDirectEntry()) {
  try {
    const parsed = parseAbortStormArgs(process.argv.slice(CLI_ARG_OFFSET))
    const report = await runAbortStormChaos(parsed)
    const output = parsed.isJsonOutput
      ? JSON.stringify(report, null, JSON_INDENT_SPACES)
      : formatAbortSummaryLine(report)
    process.stdout.write(`${output}\n`)
    process.exitCode = report.isPassed ? EXIT_OK : EXIT_FAIL
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = EXIT_FAIL
  }
}
