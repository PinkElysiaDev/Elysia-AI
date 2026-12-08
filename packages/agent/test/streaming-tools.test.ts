import {
  ApprovalStatus,
  createSqliteConnection,
  DbDialect,
  MigrationRunner,
  SQLITE_MEMORY_PATH,
  type SqliteConnectionHandle,
} from '@elysia-ai/database'
import { createKernel, type KernelHandle, LogLevel, ShutdownReason } from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AgentErrorCode,
  AgentEventName,
  ContentBlockType,
  createSessionDbHandle,
  createToolRegistry,
  EventAppender,
  type PrincipalRef,
  ToolApprovalPolicy,
  type ToolBatchExecutionItem,
  type ToolCallRequest,
  ToolErrorCode,
  ToolGuardAction,
  ToolRiskLevel,
} from '../src/index.ts'
import {
  createStreamingToolCoordinator,
  isEligibleForStreamingPrefetch,
  StreamingToolAdmissionStatus,
} from '../src/loop/streaming-tools.ts'
import { createApprovalBroker } from '../src/tools/approvals.ts'
import { createFiveGateToolPipeline, type FiveGateStepOptions } from '../src/tools/pipeline.ts'

const CLEAN_EXIT_CODE = 0
const SESSION_ID = 'session-stream-tools'
const TURN_ID = '0196f8a2-7c12-7000-8000-000000007001'
const STEP_ID = '0196f8a2-7c14-7000-8000-000000008001'
const MAX_PREFETCH_CAP_TWO = 2
const EXPECTED_PREFETCHED_COUNT = 2
const EXPECTED_DEFERRED_COUNT = 2
const EXPECTED_DYNAMIC_EXEC_COUNT = 2
const SAMPLE_CALL_TWO = 2
const SAMPLE_CALL_THREE = 3
const BLOCK_INDEX_0 = 0
const BLOCK_INDEX_1 = 1
const BLOCK_INDEX_2 = 2
const BLOCK_INDEX_3 = 3

const ALICE_PRINCIPAL: PrincipalRef = Object.freeze({
  userId: 'user-alice',
  displayName: 'Alice',
  role: 'member',
  isAdmin: false,
})

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(reason: unknown): void
}

function createDeferred<T = void>(): Deferred<T> {
  let resolveFn!: (value: T) => void
  let rejectFn!: (reason: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve
    rejectFn = reject
  })
  return { promise, resolve: resolveFn, reject: rejectFn }
}

const activeKernels: KernelHandle[] = []
const activeConnections: SqliteConnectionHandle[] = []

afterEach(async () => {
  while (activeKernels.length > 0) {
    const kernel = activeKernels.pop()
    if (kernel) {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: CLEAN_EXIT_CODE })
    }
  }
  while (activeConnections.length > 0) {
    const connection = activeConnections.pop()
    await connection?.close()
  }
})

function createStreamingHarness() {
  const kernel = createKernel({
    rootDir: '/virtual/streaming-tools-test',
    logLevel: LogLevel.ERROR,
    logDestination: { write: () => {} },
  })
  activeKernels.push(kernel)
  const registry = createToolRegistry()
  const pipeline = createFiveGateToolPipeline(kernel.root, registry)
  return { kernel, registry, pipeline }
}

function buildStepOptions(overrides?: Partial<FiveGateStepOptions>): FiveGateStepOptions {
  return {
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    stepId: STEP_ID,
    principal: ALICE_PRINCIPAL,
    signal: new AbortController().signal,
    ...overrides,
  }
}

describe('StreamingToolCoordinator mid-stream read-only prefetch', () => {
  it('prefetches eligible read-only tools before stream ends, blocks write/post-barrier tools until scheduling_tools, and commits strictly in model order', async () => {
    const { registry, pipeline } = createStreamingHarness()
    const read1Started = createDeferred<void>()
    const read1Release = createDeferred<void>()
    const read2Finished = createDeferred<void>()
    const writeStarted = createDeferred<void>()
    const writeRelease = createDeferred<void>()
    const timeline: string[] = []
    let writeStartCount = 0
    let read3StartCount = 0

    registry.register({
      name: 'read.a',
      description: 'Read A',
      inputSchema: z.object({ id: z.string() }),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      execute: async () => {
        timeline.push('readA:start')
        read1Started.resolve()
        await read1Release.promise
        timeline.push('readA:end')
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'A' }] }
      },
    })

    registry.register({
      name: 'read.b',
      description: 'Read B',
      inputSchema: z.object({ label: z.string() }),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      execute: async (input) => {
        timeline.push(`${input.label}:start`)
        if (input.label === 'readC') read3StartCount += 1
        timeline.push(`${input.label}:end`)
        if (input.label === 'readB') read2Finished.resolve()
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: input.label }] }
      },
    })

    registry.register({
      name: 'write.c',
      description: 'Exclusive write C',
      inputSchema: z.object({ target: z.string() }),
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
      riskLevel: ToolRiskLevel.MEDIUM,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      execute: async () => {
        writeStartCount += 1
        timeline.push('writeC:start')
        writeStarted.resolve()
        await writeRelease.promise
        timeline.push('writeC:end')
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'W' }] }
      },
    })

    const committedOrder: string[] = []
    const coordinator = createStreamingToolCoordinator({
      registry,
      pipeline,
      stepOptions: buildStepOptions({
        onBatchCommit: (items: readonly ToolBatchExecutionItem[]) => {
          committedOrder.push(...items.map((item) => item.toolCallId))
        },
      }),
    })

    // Stream block 0 (read.a) -> immediately prefetched on block_stop.
    coordinator.onChunk({
      type: 'block_start',
      index: BLOCK_INDEX_0,
      blockType: 'tool_use',
      toolUseId: 'call_a',
      toolName: 'read.a',
    })
    coordinator.onChunk({
      type: 'tool_input_delta',
      index: BLOCK_INDEX_0,
      partialJson: '{"id":"1"}',
    })
    const admitA = coordinator.onChunk({ type: 'block_stop', index: BLOCK_INDEX_0 })
    expect(admitA?.status).toBe(StreamingToolAdmissionStatus.PREFETCHED)

    // Stream block 1 (read.b) -> immediately prefetched in parallel with read.a.
    coordinator.onChunk({
      type: 'block_start',
      index: BLOCK_INDEX_1,
      blockType: 'tool_use',
      toolUseId: 'call_b',
      toolName: 'read.b',
    })
    coordinator.onChunk({
      type: 'tool_input_delta',
      index: BLOCK_INDEX_1,
      partialJson: '{"label":"readB"}',
    })
    const admitB = coordinator.onChunk({ type: 'block_stop', index: BLOCK_INDEX_1 })
    expect(admitB?.status).toBe(StreamingToolAdmissionStatus.PREFETCHED)

    // Stream block 2 (write.c) -> MUST be deferred and erect barrier.
    coordinator.onChunk({
      type: 'block_start',
      index: BLOCK_INDEX_2,
      blockType: 'tool_use',
      toolUseId: 'call_w',
      toolName: 'write.c',
    })
    coordinator.onChunk({
      type: 'tool_input_delta',
      index: BLOCK_INDEX_2,
      partialJson: '{"target":"out.txt"}',
    })
    const admitW = coordinator.onChunk({ type: 'block_stop', index: BLOCK_INDEX_2 })
    expect(admitW?.status).toBe(StreamingToolAdmissionStatus.DEFERRED)

    // Stream block 3 (read.b after write barrier) -> MUST stay deferred until after write.c.
    coordinator.onChunk({
      type: 'block_start',
      index: BLOCK_INDEX_3,
      blockType: 'tool_use',
      toolUseId: 'call_c',
      toolName: 'read.b',
    })
    coordinator.onChunk({
      type: 'tool_input_delta',
      index: BLOCK_INDEX_3,
      partialJson: '{"label":"readC"}',
    })
    const admitC = coordinator.onChunk({ type: 'block_stop', index: BLOCK_INDEX_3 })
    expect(admitC?.status).toBe(StreamingToolAdmissionStatus.DEFERRED)

    // While LLM stream has NOT finished yet: readA is running, readB already completed, writeC & readC have NOT started.
    await Promise.all([read1Started.promise, read2Finished.promise])
    expect(writeStartCount).toBe(0)
    expect(read3StartCount).toBe(0)
    expect(coordinator.getPrefetchedCallIds()).toEqual(['call_a', 'call_b'])
    expect(coordinator.getSnapshot()).toEqual({
      prefetchedCount: EXPECTED_PREFETCHED_COUNT,
      deferredCount: EXPECTED_DEFERRED_COUNT,
      hasEncounteredBarrier: true,
      isDiscarded: false,
    })

    // Stream completes -> finalizeBatch awaits prefetched prefix, then executes writeC, then readC.
    const orderedCalls: readonly ToolCallRequest[] = [
      { toolCallId: 'call_a', toolName: 'read.a', rawInput: { id: '1' } },
      { toolCallId: 'call_b', toolName: 'read.b', rawInput: { label: 'readB' } },
      { toolCallId: 'call_w', toolName: 'write.c', rawInput: { target: 'out.txt' } },
      { toolCallId: 'call_c', toolName: 'read.b', rawInput: { label: 'readC' } },
    ]
    const finalPromise = coordinator.finalizeBatch(orderedCalls)

    read1Release.resolve()
    await writeStarted.promise
    expect(read3StartCount).toBe(0)

    writeRelease.resolve()
    const results = await finalPromise

    expect(results.map((item) => item.toolCallId)).toEqual(['call_a', 'call_b', 'call_w', 'call_c'])
    expect(committedOrder).toEqual(['call_a', 'call_b', 'call_w', 'call_c'])
    expect(timeline.indexOf('readA:end')).toBeLessThan(timeline.indexOf('writeC:start'))
    expect(timeline.indexOf('writeC:end')).toBeLessThan(timeline.indexOf('readC:start'))
  })

  it('never prefetches write, destructive, non-concurrencySafe, or approval-gated tools', () => {
    const { registry, pipeline } = createStreamingHarness()
    let executedBeforeFinalize = 0

    const ineligibleSpecs = [
      {
        name: 'ineligible.write',
        readOnly: false,
        destructive: false,
        concurrencySafe: true,
        needsApproval: ToolApprovalPolicy.NEVER,
      },
      {
        name: 'ineligible.destructive',
        readOnly: true,
        destructive: true,
        concurrencySafe: true,
        needsApproval: ToolApprovalPolicy.NEVER,
      },
      {
        name: 'ineligible.serial',
        readOnly: true,
        destructive: false,
        concurrencySafe: false,
        needsApproval: ToolApprovalPolicy.NEVER,
      },
      {
        name: 'ineligible.auto_approval',
        readOnly: true,
        destructive: false,
        concurrencySafe: true,
        needsApproval: ToolApprovalPolicy.AUTO,
      },
      {
        name: 'ineligible.always_approval',
        readOnly: true,
        destructive: false,
        concurrencySafe: true,
        needsApproval: ToolApprovalPolicy.ALWAYS,
      },
    ]

    for (const spec of ineligibleSpecs) {
      registry.register({
        name: spec.name,
        description: spec.name,
        inputSchema: z.object({}),
        readOnly: spec.readOnly,
        destructive: spec.destructive,
        concurrencySafe: spec.concurrencySafe,
        riskLevel: ToolRiskLevel.LOW,
        requiredCapabilities: [],
        needsApproval: spec.needsApproval,
        execute: async () => {
          executedBeforeFinalize += 1
          return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'ok' }] }
        },
      })
      expect(isEligibleForStreamingPrefetch(registry.get(spec.name))).toBe(false)

      const coordinator = createStreamingToolCoordinator({
        registry,
        pipeline,
        stepOptions: buildStepOptions(),
      })
      const event = coordinator.enqueueClosedCall({
        toolCallId: `call_${spec.name}`,
        toolName: spec.name,
        rawInput: {},
      })
      expect(event.status).toBe(StreamingToolAdmissionStatus.DEFERRED)
      expect(coordinator.isPrefetched(`call_${spec.name}`)).toBe(false)
    }

    expect(executedBeforeFinalize).toBe(0)
  })

  it('propagates AbortSignal on both stream discard() and Turn cancellation with zero leaked results', async () => {
    const { registry, pipeline } = createStreamingHarness()
    const started = createDeferred<void>()
    const signalAborted = createDeferred<boolean>()

    registry.register({
      name: 'read.cancellable',
      description: 'Waits for abort',
      inputSchema: z.object({}),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      execute: async (_input, runCtx) => {
        started.resolve()
        return new Promise((resolve) => {
          runCtx.signal.addEventListener(
            'abort',
            () => {
              signalAborted.resolve(runCtx.signal.aborted)
              resolve({ ok: false, content: [{ type: ContentBlockType.TEXT, text: 'aborted' }] })
            },
            { once: true },
          )
        })
      },
    })

    // 1) Stream failure triggers discard() -> aborts in-flight prefetch and blocks finalizeBatch.
    const coordinator1 = createStreamingToolCoordinator({
      registry,
      pipeline,
      stepOptions: buildStepOptions(),
    })
    coordinator1.enqueueClosedCall({
      toolCallId: 'call_discard_1',
      toolName: 'read.cancellable',
      rawInput: {},
    })
    await started.promise
    await coordinator1.discard('upstream_stream_reset')

    expect(await signalAborted.promise).toBe(true)
    expect(coordinator1.getSnapshot().isDiscarded).toBe(true)
    await expect(
      coordinator1.finalizeBatch([
        { toolCallId: 'call_discard_1', toolName: 'read.cancellable', rawInput: {} },
      ]),
    ).rejects.toMatchObject({ code: AgentErrorCode.TURN_CANCELLED })

    // 2) Turn-level AbortController aborts in-flight prefetch directly.
    const turnAbortController = new AbortController()
    const turnSignalObserved = createDeferred<boolean>()
    const turnToolStarted = createDeferred<void>()
    registry.register({
      name: 'read.turn_cancel',
      description: 'Waits for turn abort',
      inputSchema: z.object({}),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      execute: async (_input, runCtx) => {
        turnToolStarted.resolve()
        await new Promise<void>((resolve) => {
          runCtx.signal.addEventListener(
            'abort',
            () => {
              turnSignalObserved.resolve(true)
              resolve()
            },
            { once: true },
          )
        })
        runCtx.signal.throwIfAborted()
        return { ok: true, content: [] }
      },
    })

    const coordinator2 = createStreamingToolCoordinator({
      registry,
      pipeline,
      stepOptions: buildStepOptions({ signal: turnAbortController.signal }),
    })
    coordinator2.enqueueClosedCall({
      toolCallId: 'call_turn_abort',
      toolName: 'read.turn_cancel',
      rawInput: {},
    })
    await turnToolStarted.promise
    turnAbortController.abort(new Error('user_clicked_stop'))

    expect(await turnSignalObserved.promise).toBe(true)
    await expect(
      coordinator2.finalizeBatch([
        { toolCallId: 'call_turn_abort', toolName: 'read.turn_cancel', rawInput: {} },
      ]),
    ).rejects.toThrow('user_clicked_stop')
  })

  it('respects maxParallelPrefetches, handles malformed JSON chunks, and rethrows G2 monotonicity violations', async () => {
    const { kernel, registry, pipeline } = createStreamingHarness()
    registry.register({
      name: 'read.quick',
      description: 'Quick read',
      inputSchema: z.object({ n: z.number().optional() }),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      execute: async (input) => ({
        ok: true,
        content: [{ type: ContentBlockType.TEXT, text: String(input.n ?? 0) }],
      }),
    })

    // Enforce maxParallelPrefetches cap = 2.
    const capped = createStreamingToolCoordinator({
      registry,
      pipeline,
      stepOptions: buildStepOptions(),
      maxParallelPrefetches: MAX_PREFETCH_CAP_TWO,
    })
    expect(
      capped.enqueueClosedCall({ toolCallId: 'c1', toolName: 'read.quick', rawInput: { n: 1 } })
        .status,
    ).toBe(StreamingToolAdmissionStatus.PREFETCHED)
    expect(
      capped.enqueueClosedCall({
        toolCallId: 'c2',
        toolName: 'read.quick',
        rawInput: { n: SAMPLE_CALL_TWO },
      }).status,
    ).toBe(StreamingToolAdmissionStatus.PREFETCHED)
    expect(
      capped.enqueueClosedCall({
        toolCallId: 'c3',
        toolName: 'read.quick',
        rawInput: { n: SAMPLE_CALL_THREE },
      }).status,
    ).toBe(StreamingToolAdmissionStatus.DEFERRED)

    const cappedResults = await capped.finalizeBatch([
      { toolCallId: 'c1', toolName: 'read.quick', rawInput: { n: 1 } },
      { toolCallId: 'c2', toolName: 'read.quick', rawInput: { n: SAMPLE_CALL_TWO } },
      { toolCallId: 'c3', toolName: 'read.quick', rawInput: { n: SAMPLE_CALL_THREE } },
    ])
    expect(cappedResults.map((item) => item.toolCallId)).toEqual(['c1', 'c2', 'c3'])

    // Malformed tool JSON chunk does not crash and marks malformed_json.
    const malformedCoord = createStreamingToolCoordinator({
      registry,
      pipeline,
      stepOptions: buildStepOptions(),
    })
    malformedCoord.onChunk({
      type: 'block_start',
      index: BLOCK_INDEX_0,
      blockType: 'tool_use',
      toolUseId: 'call_bad_json',
      toolName: 'read.quick',
    })
    malformedCoord.onChunk({
      type: 'tool_input_delta',
      index: BLOCK_INDEX_0,
      partialJson: '{"n":',
    })
    expect(malformedCoord.onChunk({ type: 'block_stop', index: BLOCK_INDEX_0 })?.status).toBe(
      StreamingToolAdmissionStatus.MALFORMED_JSON,
    )

    // Guard monotonicity violation during mid-stream prefetch propagates on finalizeBatch.
    kernel.root.on(AgentEventName.TOOLS_PRE_EXECUTE, async (_ctx, next) => {
      await next()
      return { action: ToolGuardAction.ALLOW }
    })
    kernel.root.on(AgentEventName.TOOLS_PRE_EXECUTE, async () => ({
      action: ToolGuardAction.DENY,
      reason: 'inner deny',
    }))

    const monoCoord = createStreamingToolCoordinator({
      registry,
      pipeline,
      stepOptions: buildStepOptions(),
    })
    monoCoord.enqueueClosedCall({ toolCallId: 'call_mono', toolName: 'read.quick', rawInput: {} })
    await expect(
      monoCoord.finalizeBatch([{ toolCallId: 'call_mono', toolName: 'read.quick', rawInput: {} }]),
    ).rejects.toMatchObject({ code: ToolErrorCode.GUARD_MONOTONICITY_VIOLATION })
  })

  it('never fires G3 approvals mid-stream for escalationJustification or dynamic G2 require-approval upgrades', async () => {
    const kernel = createKernel({
      rootDir: '/virtual/streaming-approval-test',
      logLevel: LogLevel.ERROR,
      logDestination: { write: () => {} },
    })
    activeKernels.push(kernel)

    const connection = createSqliteConnection({ filename: SQLITE_MEMORY_PATH })
    activeConnections.push(connection)
    const runner = new MigrationRunner({
      db: connection.kysely,
      dialect: DbDialect.SQLITE,
      sqliteDb: connection.raw,
    })
    await runner.migrateToLatest()

    const db = createSessionDbHandle(connection.kysely)
    const appender = new EventAppender({ db, ctx: kernel.root })
    const session = await appender.createSession({
      conversationKey: 'test:stream-approval',
      platform: 'cli',
      botId: 'local',
      channelId: 'ch-stream-appr',
      modelId: 'mock/elysia-v1',
    })

    const registry = createToolRegistry()
    const broker = createApprovalBroker({ db, ctx: kernel.root })
    const pipeline = createFiveGateToolPipeline(kernel.root, registry, { approvalBroker: broker })

    let execCount = 0
    registry.register({
      name: 'read.guarded',
      description: 'Read-only tool upgraded dynamically by G2',
      inputSchema: z.object({ mode: z.enum(['normal', 'upgrade']) }),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      execute: async (input) => {
        execCount += 1
        return { ok: true, content: [{ type: ContentBlockType.TEXT, text: input.mode }] }
      },
    })

    let approvalRequestedCount = 0
    kernel.root.on(AgentEventName.APPROVAL_REQUESTED, (event) => {
      approvalRequestedCount += 1
      void broker.resolveApproval({
        approvalId: event.approvalId,
        decision: ApprovalStatus.APPROVED,
        resolvedByUserId: 'admin-1',
      })
    })

    // 1) Escalation justification must refuse mid-stream prefetch completely.
    const escalatedCoord = createStreamingToolCoordinator({
      registry,
      pipeline,
      stepOptions: buildStepOptions({
        sessionId: session.id,
        escalationJustification: 'Escalated read needs approval',
      }),
    })
    const escalatedAdmit = escalatedCoord.enqueueClosedCall({
      toolCallId: 'call_esc_stream',
      toolName: 'read.guarded',
      rawInput: { mode: 'normal' },
    })
    expect(escalatedAdmit.status).toBe(StreamingToolAdmissionStatus.DEFERRED)
    expect(escalatedCoord.getSnapshot().hasEncounteredBarrier).toBe(true)
    expect(approvalRequestedCount).toBe(0)
    expect(execCount).toBe(0)

    // 2) Dynamic G2 require-approval on a static needsApproval='never' read-only tool
    //    must NOT write agent_approvals or emit agent/approval-requested mid-stream!
    kernel.root.on(AgentEventName.TOOLS_PRE_EXECUTE, async (toolCtx, next) => {
      const base = await next()
      const args = toolCtx.resolvedInput as { readonly mode: string }
      if (args.mode === 'upgrade') {
        return {
          action: ToolGuardAction.REQUIRE_APPROVAL,
          reason: 'Dynamic policy requires approval',
        }
      }
      return base
    })

    const dynamicCoord = createStreamingToolCoordinator({
      registry,
      pipeline,
      stepOptions: buildStepOptions({ sessionId: session.id }),
    })
    dynamicCoord.enqueueClosedCall({
      toolCallId: 'call_dyn_1',
      toolName: 'read.guarded',
      rawInput: { mode: 'upgrade' },
    })
    dynamicCoord.enqueueClosedCall({
      toolCallId: 'call_dyn_2',
      toolName: 'read.guarded',
      rawInput: { mode: 'normal' },
    })

    // Let mid-stream prefetches run: call_dyn_2 completes, call_dyn_1 defers approval with 0 DB rows!
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(approvalRequestedCount).toBe(0)
    expect((await broker.listPendingApprovals({ sessionId: session.id })).length).toBe(0)
    expect(execCount).toBe(1)

    // Now finalizeBatch runs call_dyn_1 through G3 approval cleanly and preserves [call_dyn_1, call_dyn_2] order.
    const orderedResults = await dynamicCoord.finalizeBatch([
      { toolCallId: 'call_dyn_1', toolName: 'read.guarded', rawInput: { mode: 'upgrade' } },
      { toolCallId: 'call_dyn_2', toolName: 'read.guarded', rawInput: { mode: 'normal' } },
    ])
    expect(approvalRequestedCount).toBe(1)
    expect(execCount).toBe(EXPECTED_DYNAMIC_EXEC_COUNT)
    expect(orderedResults.map((item) => item.toolCallId)).toEqual(['call_dyn_1', 'call_dyn_2'])
    expect(orderedResults.every((item) => item.result.ok)).toBe(true)
  })
})
