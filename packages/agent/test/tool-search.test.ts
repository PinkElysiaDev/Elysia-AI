import { EventSurface } from '@elysia-ai/database'
import { createKernel, type KernelHandle, LogLevel, ShutdownReason } from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  type AgentEventRecord,
  AgentEventType,
  ContentBlockType,
  createToolRegistry,
  type PrincipalRef,
  ToolApprovalPolicy,
  ToolRiskLevel,
} from '../src/index.ts'
import { createFiveGateToolPipeline } from '../src/tools/pipeline.ts'
import { createToolSearch, TOOL_SEARCH_TOOL_NAME } from '../src/tools/tool-search.ts'

const CLEAN_EXIT_CODE = 0
const TOTAL_DEFERRED_TOOLS = 100
const GITHUB_TOOL_COUNT = 3
const EXPECTED_EAGER_COUNT = 2
const EXPECTED_AFTER_UNLOCK_COUNT = EXPECTED_EAGER_COUNT + GITHUB_TOOL_COUNT
const SEARCH_RESULT_LIMIT = 8
const SMALL_ACTIVATION_CAP = 3
const SMALL_EAGER_SOFT_LIMIT = 2
const SMALL_CATALOG_MAX_CHARS = 120
const TINY_CATALOG_MAX_CHARS = 16
const EVENT_TIMESTAMP_MS = 1_765_173_600_000
const SEQ_COMPACTION = 2
const SEQ_POST_COMPACT_SEARCH = 3
const SEQ_FAILED_SEARCH = 4
const POST_COMPACT_TIME_OFFSET_MS = 2
const FAILED_SEARCH_TIME_OFFSET_MS = 3
const SESSION_A = 'session-alpha'
const SESSION_B = 'session-beta'
const TURN_ID = '0196f8a2-7c12-7000-8000-000000005001'
const STEP_ID = '0196f8a2-7c14-7000-8000-000000006001'

const TEST_PRINCIPAL: PrincipalRef = Object.freeze({
  userId: 'user-tester',
  displayName: 'Tester',
  role: 'member',
  isAdmin: false,
})

const activeKernels: KernelHandle[] = []

afterEach(async () => {
  while (activeKernels.length > 0) {
    const kernel = activeKernels.pop()
    if (kernel) {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: CLEAN_EXIT_CODE })
    }
  }
})

function registerDeferredStubTool(
  registry: ReturnType<typeof createToolRegistry>,
  params: {
    readonly name: string
    readonly description: string
    readonly tags: readonly string[]
  },
) {
  return registry.register({
    name: params.name,
    description: params.description,
    inputSchema: z.object({ payload: z.string().optional() }),
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [],
    needsApproval: ToolApprovalPolicy.NEVER,
    deferred: true,
    tags: params.tags,
    execute: async () => ({
      ok: true,
      content: [{ type: ContentBlockType.TEXT, text: params.name }],
    }),
  })
}

describe('ToolSearch deferred schema loader', () => {
  it('hides 100 deferred tools initially and unlocks only matched schemas per session via tool_search', async () => {
    const kernel = createKernel({
      rootDir: '/virtual/tool-search-test',
      logLevel: LogLevel.ERROR,
      logDestination: { write: () => {} },
    })
    activeKernels.push(kernel)

    const registry = createToolRegistry()
    registry.register({
      name: 'core.get_time',
      description: 'Return current UTC timestamp',
      inputSchema: z.object({}),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      requiredCapabilities: [],
      needsApproval: ToolApprovalPolicy.NEVER,
      deferred: false,
      execute: async () => ({
        ok: true,
        content: [{ type: ContentBlockType.TEXT, text: 'now' }],
      }),
    })

    const toolSearch = createToolSearch({ registry })
    toolSearch.registerTool()

    const githubTools = [
      {
        name: 'mcp__github__list_pull_requests',
        description: 'List GitHub pull requests in a repository',
        tags: ['github', 'vcs'],
      },
      {
        name: 'mcp__github__get_pull_request',
        description: 'Fetch details and diff of one GitHub pull request',
        tags: ['github', 'vcs'],
      },
      {
        name: 'mcp__github__review_pull_request',
        description: 'Submit review comments on a GitHub pull request',
        tags: ['github', 'vcs'],
      },
    ]
    for (const githubTool of githubTools) {
      registerDeferredStubTool(registry, githubTool)
    }

    const fillerCount = TOTAL_DEFERRED_TOOLS - GITHUB_TOOL_COUNT
    for (let index = 0; index < fillerCount; index += 1) {
      registerDeferredStubTool(registry, {
        name: `mcp__erp__record_action_${String(index)}`,
        description: `Manage internal enterprise ledger entry #${String(index)}`,
        tags: ['erp', 'finance'],
      })
    }

    // Turn 1: only eager core tools (core.get_time + tool_search) are projected.
    const turn1Defs = toolSearch.getVisibleDefinitions(SESSION_A)
    expect(turn1Defs).toHaveLength(EXPECTED_EAGER_COUNT)
    expect(turn1Defs.map((def) => def.name).sort()).toEqual([
      'core.get_time',
      TOOL_SEARCH_TOOL_NAME,
    ])

    // Invoke built-in tool_search through FiveGateToolPipeline.
    const pipeline = createFiveGateToolPipeline(kernel.root, registry)
    const searchItem = await pipeline.executeCall(
      {
        toolCallId: 'call_search_gh',
        toolName: TOOL_SEARCH_TOOL_NAME,
        rawInput: { query: 'github pull request', limit: SEARCH_RESULT_LIMIT },
      },
      {
        sessionId: SESSION_A,
        turnId: TURN_ID,
        stepId: STEP_ID,
        principal: TEST_PRINCIPAL,
        signal: new AbortController().signal,
      },
    )

    expect(searchItem.result.ok).toBe(true)
    expect(searchItem.result.metadata?.matchCount).toBe(GITHUB_TOOL_COUNT)

    // Turn 2: session A sees eager tools + ONLY the 3 matched GitHub PR schemas.
    const turn2DefsA = toolSearch.getVisibleDefinitions(SESSION_A)
    expect(turn2DefsA).toHaveLength(EXPECTED_AFTER_UNLOCK_COUNT)
    expect(turn2DefsA.map((def) => def.name)).toEqual(
      expect.arrayContaining(githubTools.map((tool) => tool.name)),
    )
    const unlockedPrDef = turn2DefsA.find((def) => def.name === 'mcp__github__list_pull_requests')
    expect(unlockedPrDef?.inputSchema).toMatchObject({ type: 'object' })

    // Session B remains strictly isolated with only eager tools.
    expect(toolSearch.getVisibleDefinitions(SESSION_B)).toHaveLength(EXPECTED_EAGER_COUNT)
  })

  it('supports tag filtering, exact-name ranking, and oldest-first activation budget eviction', () => {
    const registry = createToolRegistry()
    const toolSearch = createToolSearch({
      registry,
      maxActivatedPerSession: SMALL_ACTIVATION_CAP,
      eagerToolSoftLimit: SMALL_EAGER_SOFT_LIMIT,
    })
    toolSearch.registerTool()

    const disposeA = registerDeferredStubTool(registry, {
      name: 'db.query',
      description: 'Execute SQL query',
      tags: ['database', 'sql'],
    })
    registerDeferredStubTool(registry, {
      name: 'db.query_plan',
      description: 'Explain SQL query execution plan',
      tags: ['database', 'sql'],
    })
    registerDeferredStubTool(registry, {
      name: 'search.query',
      description: 'Execute full-text query against search index',
      tags: ['search'],
    })
    registerDeferredStubTool(registry, {
      name: 'metrics.inspect',
      description: 'Inspect runtime metrics',
      tags: ['observability'],
    })
    registerDeferredStubTool(registry, {
      name: 'cache.purge',
      description: 'Purge distributed cache keys',
      tags: ['cache'],
    })

    // Exact name match outranks prefix match and tag filter excludes non-database tools.
    const dbMatches = toolSearch.search({ query: 'db.query', tags: ['database'] })
    expect(dbMatches.map((match) => match.name)).toEqual(['db.query', 'db.query_plan'])

    // Fill session cap to 3: [db.query, db.query_plan, search.query].
    toolSearch.activateTools(SESSION_A, ['db.query', 'db.query_plan', 'search.query'])
    // Touch db.query to keep it hot, then activate 2 new tools -> evicts db.query_plan & search.query.
    toolSearch.activateTools(SESSION_A, ['db.query'])
    const evictionOutcome = toolSearch.searchAndActivate(SESSION_A, { query: 'metrics' })
    expect(evictionOutcome.evicted).toEqual(['db.query_plan'])
    expect(evictionOutcome.totalActivatedInSession).toBe(SMALL_ACTIVATION_CAP)
    expect(toolSearch.getActivatedTools(SESSION_A).has('db.query')).toBe(true)

    // Unregistering a tool automatically prunes it from visible definitions.
    disposeA()
    expect(toolSearch.getActivatedTools(SESSION_A).has('db.query')).toBe(false)
    expect(toolSearch.hasExceededEagerSoftLimit()).toBe(false)
  })

  it('replays activations from agent_events after replace compaction anchors and truncates catalog summaries', () => {
    const registry = createToolRegistry()
    const toolSearch = createToolSearch({ registry })
    registerDeferredStubTool(registry, {
      name: 'mcp__alpha__old_tool',
      description: 'Old pre-compaction tool',
      tags: ['alpha'],
    })
    registerDeferredStubTool(registry, {
      name: 'mcp__beta__fresh_tool',
      description: 'Fresh post-compaction tool',
      tags: ['beta'],
    })

    registerDeferredStubTool(registry, {
      name: 'mcp__gamma__failed_tool',
      description: 'Tool referenced in a failed tool_search result',
      tags: ['gamma'],
    })

    // Deliberately pass out-of-order seq values plus a failed tool_search result.
    const events: readonly AgentEventRecord[] = [
      {
        sessionId: SESSION_A,
        seq: SEQ_POST_COMPACT_SEARCH,
        turnId: TURN_ID,
        stepId: STEP_ID,
        type: AgentEventType.TOOL_RESULT,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: {
          toolCallId: 'c2',
          toolName: TOOL_SEARCH_TOOL_NAME,
          ok: true,
          isError: false,
          metadata: { activatedTools: ['mcp__beta__fresh_tool'] },
        },
        createdAt: EVENT_TIMESTAMP_MS + POST_COMPACT_TIME_OFFSET_MS,
      },
      {
        sessionId: SESSION_A,
        seq: 1,
        turnId: TURN_ID,
        stepId: STEP_ID,
        type: AgentEventType.TOOL_RESULT,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: {
          toolCallId: 'c1',
          toolName: TOOL_SEARCH_TOOL_NAME,
          ok: true,
          metadata: { activatedTools: ['mcp__alpha__old_tool'] },
        },
        createdAt: EVENT_TIMESTAMP_MS,
      },
      {
        sessionId: SESSION_A,
        seq: SEQ_FAILED_SEARCH,
        turnId: TURN_ID,
        stepId: STEP_ID,
        type: AgentEventType.TOOL_RESULT,
        surface: EventSurface.APPEND,
        ignorable: 0,
        payload: {
          toolCallId: 'c3',
          toolName: TOOL_SEARCH_TOOL_NAME,
          ok: false,
          isError: true,
          metadata: { activatedTools: ['mcp__gamma__failed_tool'] },
        },
        createdAt: EVENT_TIMESTAMP_MS + FAILED_SEARCH_TIME_OFFSET_MS,
      },
      {
        sessionId: SESSION_A,
        seq: SEQ_COMPACTION,
        turnId: TURN_ID,
        stepId: null,
        type: AgentEventType.COMPACTION_APPLIED,
        surface: EventSurface.REPLACE,
        ignorable: 0,
        payload: { summary: 'Compacted earlier turns', replacesThroughSeq: 1 },
        createdAt: EVENT_TIMESTAMP_MS + 1,
      },
    ]

    const hydrated = toolSearch.hydrateFromEvents(SESSION_A, events)
    expect([...hydrated]).toEqual(['mcp__beta__fresh_tool'])

    const truncatedCatalog = toolSearch.formatDeferredCatalogSummary(SMALL_CATALOG_MAX_CHARS)
    expect(truncatedCatalog.length).toBeLessThanOrEqual(SMALL_CATALOG_MAX_CHARS)
    expect(truncatedCatalog).toContain(TOOL_SEARCH_TOOL_NAME)

    // Very small maxChars smaller than truncation suffix still obeys strict length ceiling.
    const tinyCatalog = toolSearch.formatDeferredCatalogSummary(TINY_CATALOG_MAX_CHARS)
    expect(tinyCatalog.length).toBeLessThanOrEqual(TINY_CATALOG_MAX_CHARS)

    toolSearch.clearSession(SESSION_A)
    expect(toolSearch.getActivatedTools(SESSION_A).size).toBe(0)
  })
})
