import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { resolvePointerReloadTier } from '../src/config/diff-tier.ts'
import { parseConfigOrThrow } from '../src/config/parser.ts'
import {
  collectSchemaSecretPaths,
  ElysiaRootConfigSchema,
  isSecretConfigPath,
  resolveConfigFieldMeta,
} from '../src/config/schema.ts'
import { HotReloadLevel } from '../src/config/types.ts'

const execFileAsync = promisify(execFile)

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const KERNEL_DIR = path.resolve(TEST_DIR, '..')
const REPO_ROOT = path.resolve(KERNEL_DIR, '..', '..')
const GENERATE_SCHEMA_SCRIPT_PATH = path.join(KERNEL_DIR, 'scripts', 'generate-schema.mjs')
const INLINE_STARTER_JSONC = `{
  // Starter configuration fixture with comments and minimal sections
  "schemaVersion": 1,
  "runtime": {
    "prefixes": ["/"],
    "defaultLocale": "zh-CN"
  },
  "database": {
    "dialect": "sqlite",
    "url": "file:./data/elysia.db"
  },
  "webui": {
    "enabled": true,
    "host": "127.0.0.1",
    "port": 5140
  },
  "entries": []
}`
const SCHEMA_ARTIFACT_PATH = path.join(KERNEL_DIR, 'schemas', 'elysia.config.schema.json')
const NODE_MODULES_SCHEMA_PATH = path.join(
  REPO_ROOT,
  'node_modules',
  '@elysia-ai',
  'kernel',
  'schemas',
  'elysia.config.schema.json',
)

const DRAFT_2020_12_URI = 'https://json-schema.org/draft/2020-12/schema'
const EXPECTED_DEFAULT_ECHO_HOPS = 2
const EXPECTED_DEFAULT_ECHO_WINDOW_MS = 15_000
const EXPECTED_DEFAULT_PROMPT_TIMEOUT_MS = 60_000
const EXPECTED_DEFAULT_FUZZY_MAX_DISTANCE = 2
const EXPECTED_DEFAULT_FILTER_MAX_DEPTH = 16
const EXPECTED_DEFAULT_FILTER_MAX_NODES = 1_024
const EXPECTED_DEFAULT_FILTER_MAX_SET_SIZE = 50_000
const EXPECTED_DEFAULT_FILTER_MAX_REGEX_LEN = 4_096
const EXPECTED_DEFAULT_IDENTITY_CACHE_MAX = 10_000
const EXPECTED_DEFAULT_IDENTITY_CACHE_TTL_MS = 60_000
const EXPECTED_DEFAULT_BIND_CODE_TTL_MS = 300_000
const EXPECTED_DEFAULT_SCHEDULER_TICK_MS = 1_000
const EXPECTED_DEFAULT_SCHEDULER_MAX_RETRIES = 3
const EXPECTED_DEFAULT_SCHEDULER_JOB_TIMEOUT_MS = 60_000
const EXPECTED_DEFAULT_SCHEDULER_MAX_REMINDERS = 20
const EXPECTED_DEFAULT_SCHEDULER_LEASE_TIMEOUT_MS = 300_000
const EXPECTED_DEFAULT_SCHEDULER_BATCH_SIZE = 20
const EXPECTED_DEFAULT_MAX_UPLOAD_BYTES = 20 * 1024 * 1024
const EXPECTED_DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1_000
const EXPECTED_DEFAULT_WS_HEARTBEAT_MS = 20_000
const EXPECTED_DEFAULT_WS_REPLAY_SIZE = 2_000
const EXPECTED_DEFAULT_WS_MAX_BUFFERED = 4 * 1024 * 1024
const EXPECTED_DEFAULT_WS_VOLATILE_BUFFERED = 256 * 1024
const EXPECTED_DEFAULT_LLM_TRANSIENT_RETRIES = 2
const EXPECTED_DEFAULT_SPILL_THRESHOLD = 16_384
const EXPECTED_DEFAULT_SPILL_PREVIEW = 2_000
const EXPECTED_DEFAULT_MICROCOMPACT_RECENT = 4
const EXPECTED_DEFAULT_MICROCOMPACT_INLINE = 2_048
const EXPECTED_DEFAULT_AUTO_COMPACT_RATIO = 0.75
const EXPECTED_DEFAULT_KEEP_TAIL_TURNS = 4
const EXPECTED_DEFAULT_RECALL_ITEMS = 12
const EXPECTED_DEFAULT_RECALL_BUDGET = 1_500
const EXPECTED_DEFAULT_EXTRACTION_COALESCE_MS = 5_000
const EXPECTED_DEFAULT_DREAM_TRIGGER_COUNT = 100
const EXPECTED_DEFAULT_TOOL_TIMEOUT_MS = 30_000
const EXPECTED_DEFAULT_MAX_PARALLEL_TOOLS = 6
const EXPECTED_DEFAULT_EAGER_TOOL_LIMIT = 15
const EXPECTED_DEFAULT_APPROVAL_SWEEP_MS = 5_000
const EXPECTED_DEFAULT_SKILL_TOKEN_BUDGET = 800
const EXPECTED_DEFAULT_MCP_CALL_TIMEOUT_MS = 45_000
const EXPECTED_DEFAULT_MCP_RECONNECT_ATTEMPTS = 8
const EXPECTED_DEFAULT_SUBAGENT_MAX_CONCURRENT = 8
const EXPECTED_DEFAULT_SUBAGENT_MAX_DEPTH = 1
const EXPECTED_DEFAULT_SUBAGENT_MAX_STEPS = 12
const EXPECTED_DEFAULT_FUSION_AMBIENT_MAX_MSGS = 20
const EXPECTED_DEFAULT_FUSION_COALESCE_WINDOW_MS = 1_000
const EXPECTED_DEFAULT_FUSION_STREAM_THROTTLE_MS = 700
const EXPECTED_DEFAULT_FUSION_RATE_BURST = 3
const EXPECTED_DEFAULT_FUSION_DEDUP_MS = 30_000

const FULL_DOCUMENTED_EXTENDED_CONFIG = {
  $schema: './node_modules/@elysia-ai/kernel/schemas/elysia.config.schema.json',
  schemaVersion: 1 as const,
  runtime: {
    prefixes: ['/', '!'],
    nicknames: ['Elysia'],
    defaultLocale: 'zh-CN',
    fallbackLocale: 'en',
    i18nOverrides: {
      'zh-CN': {
        'runtime.internalError': '自定义错误提示',
      },
    },
    selfMessagePolicy: 'observe-only' as const,
    maxSelfEchoHops: 4,
    echoWindowMs: 30_000,
    promptDefaultTimeoutMs: 90_000,
    emitUserErrorFallback: false,
    strictSessionDisposedGuard: true,
    directNeedsPrefix: true,
    fuzzySuggest: {
      enabled: false,
      maxDistance: 3,
    },
    strictSecrets: true,
    filters: {
      allowRegex: false,
      maxDepth: 12,
      maxNodes: 512,
      maxSetSize: 10_000,
      maxRegexInputLength: 2_048,
    },
    identity: {
      autoProvisionUser: false,
      cacheMaxSize: 4_096,
      cacheTtlMs: 120_000,
      bindCodeTtlMs: 180_000,
    },
    scheduler: {
      tickIntervalMs: 2_000,
      defaultTimezone: 'UTC',
      defaultMisfirePolicy: 'skip' as const,
      maxRetries: 5,
      jobTimeoutMs: 120_000,
      maxRemindersPerUser: 50,
      leaseTimeoutMs: 180_000,
      batchSize: 40,
    },
  },
  database: {
    dialect: 'sqlite' as const,
    url: 'file:./data/elysia.db',
    pool: { max: 12 },
  },
  webui: {
    enabled: true,
    host: '127.0.0.1',
    port: 5140,
    basePath: '/elysia',
    auth: {
      mode: 'both' as const,
      adminToken: `\${secret:webui.admin_token}`,
      sessionTtlMs: 86_400_000,
      allowObserver: false,
    },
    trustedProxies: ['127.0.0.1/32', '10.0.0.0/8'],
    allowedOrigins: ['https://console.elysia.example'],
    maxUploadBytes: 10 * 1024 * 1024,
    ws: {
      heartbeatMs: 15_000,
      replayBufferSize: 4_000,
      maxBufferedBytes: 8 * 1024 * 1024,
      volatileMaxBufferedBytes: 512 * 1024,
    },
  },
  agent: {
    defaultModel: 'anthropic/claude-sonnet-4-5',
    maxStepsPerTurn: 32,
    maxConcurrentTurns: 12,
    defaultTemperature: 0.5,
    approvalTimeoutMs: 180_000,
    maxAutoContinuations: 4,
    enableStreamingToolPrefetch: false,
    maxReactiveCompactsPerTurn: 3,
    reactiveCompactMinReclaimRatio: 0.2,
    maxStopHookRetries: 3,
    llmRequestTimeoutMs: 90_000,
    llmTransientMaxRetries: 4,
    maxQueuedSessions: 256,
    shutdownGraceMs: 12_000,
    spillThresholdBytes: 32_768,
    spillPreviewChars: 3_000,
    microcompact: {
      enabled: true,
      keepRecentToolResults: 6,
      inlineCharLimit: 4_096,
    },
    compaction: {
      autoCompactRatio: 0.8,
      keepTailTurns: 6,
      summaryModelId: 'anthropic/claude-haiku-4-5',
    },
    memory: {
      enabled: true,
      recallMaxItems: 16,
      recallTokenBudget: 2_400,
      extractionCoalesceMs: 8_000,
      extractionModelId: 'anthropic/claude-haiku-4-5',
      dreamTriggerCount: 200,
    },
    defaultToolTimeoutMs: 45_000,
    maxParallelToolsPerStep: 8,
    eagerToolSoftLimit: 20,
    approvalSweepIntervalMs: 3_000,
    autoApproveLowRiskReadOnly: false,
    toolsSecurity: {
      approvalSweepIntervalMs: 2_500,
      autoApproveLowRiskReadOnly: false,
      sandbox: {
        mode: 'workspace-write' as const,
        workspaceRoot: '/workspace',
        allowNetwork: false,
        allowEscalationApproval: true,
        deniedPaths: ['data/secrets.json', '.env'],
      },
    },
    skills: {
      roots: ['skills', '.elysia/skills'],
      indexTokenBudget: 1_200,
      enforceSkillGate428: true,
    },
    mcp: {
      servers: [
        {
          id: 'github',
          transport: 'stdio' as const,
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_LOG_LEVEL: 'info' },
          isolation: 'workspace' as const,
          deferredTools: true,
          enabled: true,
        },
        {
          id: 'docs-http',
          transport: 'streamable_http' as const,
          url: 'https://mcp.elysia.example/rpc',
          headers: { 'X-Client': 'elysia' },
          isolation: 'per_session' as const,
          deferredTools: false,
          enabled: true,
          timeoutMs: 30_000,
          allowPrivateNetwork: false,
        },
      ],
      callTimeoutMs: 60_000,
      maxReconnectAttempts: 10,
    },
    subagents: {
      enabled: true,
      profileRoots: ['.elysia/agents', '.agents/agents'],
      maxConcurrent: 10,
      maxDepth: 2,
      defaultMaxSteps: 16,
    },
  },
  fusion: {
    mode: 'standard' as const,
    delegatedPlatforms: ['bililive', 'bililive-open'],
    defaultRoutingMode: 'thread_isolated' as const,
    autoForkOnQuote: false,
    trigger: {
      directAutoReply: true,
      mention: true,
      replyToBot: false,
      nicknames: ['elysia'],
      prefixes: ['ai:'],
    },
    ambient: {
      enabled: true,
      maxMessagesPerChannel: 30,
      maxAgeMs: 600_000,
      maxCharsPerMessage: 400,
      maxTrackedChannels: 500,
    },
    coalesce: {
      enabled: false,
      windowMs: 1_500,
      maxWaitMs: 4_000,
    },
    busyPolicy: 'followup' as const,
    streaming: {
      editThrottleMs: 500,
      chunkMaxChars: 2_000,
      showToolSummary: false,
    },
    rateLimit: {
      minIntervalMsPerChannel: 800,
      burstSize: 5,
    },
    approvalRelay: {
      notifyMode: 'both' as const,
      adminDedupWindowMs: 45_000,
    },
  },
  entries: [],
}

describe('root config schema backward compatibility and prefault hydration', () => {
  it('parses minimal {} and starter JSONC config with full prefault defaults', () => {
    const starter = parseConfigOrThrow(INLINE_STARTER_JSONC, { filePath: 'elysia.config.json' })

    expect(starter.schemaVersion).toBe(1)
    expect(starter.runtime.maxSelfEchoHops).toBe(EXPECTED_DEFAULT_ECHO_HOPS)
    expect(starter.runtime.echoWindowMs).toBe(EXPECTED_DEFAULT_ECHO_WINDOW_MS)
    expect(starter.runtime.promptDefaultTimeoutMs).toBe(EXPECTED_DEFAULT_PROMPT_TIMEOUT_MS)
    expect(starter.runtime.emitUserErrorFallback).toBe(true)
    expect(starter.runtime.strictSessionDisposedGuard).toBe(false)
    expect(starter.runtime.directNeedsPrefix).toBe(false)
    expect(starter.runtime.fuzzySuggest).toEqual({
      enabled: true,
      maxDistance: EXPECTED_DEFAULT_FUZZY_MAX_DISTANCE,
    })
    expect(starter.runtime.filters).toEqual({
      allowRegex: true,
      maxDepth: EXPECTED_DEFAULT_FILTER_MAX_DEPTH,
      maxNodes: EXPECTED_DEFAULT_FILTER_MAX_NODES,
      maxSetSize: EXPECTED_DEFAULT_FILTER_MAX_SET_SIZE,
      maxRegexInputLength: EXPECTED_DEFAULT_FILTER_MAX_REGEX_LEN,
    })
    expect(starter.runtime.identity).toEqual({
      autoProvisionUser: true,
      cacheMaxSize: EXPECTED_DEFAULT_IDENTITY_CACHE_MAX,
      cacheTtlMs: EXPECTED_DEFAULT_IDENTITY_CACHE_TTL_MS,
      bindCodeTtlMs: EXPECTED_DEFAULT_BIND_CODE_TTL_MS,
    })
    expect(starter.runtime.scheduler).toEqual({
      tickIntervalMs: EXPECTED_DEFAULT_SCHEDULER_TICK_MS,
      defaultTimezone: 'Asia/Shanghai',
      defaultMisfirePolicy: 'catch-up-once',
      maxRetries: EXPECTED_DEFAULT_SCHEDULER_MAX_RETRIES,
      jobTimeoutMs: EXPECTED_DEFAULT_SCHEDULER_JOB_TIMEOUT_MS,
      maxRemindersPerUser: EXPECTED_DEFAULT_SCHEDULER_MAX_REMINDERS,
      leaseTimeoutMs: EXPECTED_DEFAULT_SCHEDULER_LEASE_TIMEOUT_MS,
      batchSize: EXPECTED_DEFAULT_SCHEDULER_BATCH_SIZE,
    })

    expect(starter.webui.basePath).toBe('/')
    expect(starter.webui.trustedProxies).toEqual([])
    expect(starter.webui.allowedOrigins).toEqual([])
    expect(starter.webui.maxUploadBytes).toBe(EXPECTED_DEFAULT_MAX_UPLOAD_BYTES)
    expect(starter.webui.auth.sessionTtlMs).toBe(EXPECTED_DEFAULT_SESSION_TTL_MS)
    expect(starter.webui.auth.allowObserver).toBe(true)
    expect(starter.webui.ws).toEqual({
      heartbeatMs: EXPECTED_DEFAULT_WS_HEARTBEAT_MS,
      replayBufferSize: EXPECTED_DEFAULT_WS_REPLAY_SIZE,
      maxBufferedBytes: EXPECTED_DEFAULT_WS_MAX_BUFFERED,
      volatileMaxBufferedBytes: EXPECTED_DEFAULT_WS_VOLATILE_BUFFERED,
    })

    expect(starter.agent.llmTransientMaxRetries).toBe(EXPECTED_DEFAULT_LLM_TRANSIENT_RETRIES)
    expect(starter.agent.spillThresholdBytes).toBe(EXPECTED_DEFAULT_SPILL_THRESHOLD)
    expect(starter.agent.spillPreviewChars).toBe(EXPECTED_DEFAULT_SPILL_PREVIEW)
    expect(starter.agent.microcompact).toEqual({
      enabled: true,
      keepRecentToolResults: EXPECTED_DEFAULT_MICROCOMPACT_RECENT,
      inlineCharLimit: EXPECTED_DEFAULT_MICROCOMPACT_INLINE,
    })
    expect(starter.agent.compaction).toEqual({
      autoCompactRatio: EXPECTED_DEFAULT_AUTO_COMPACT_RATIO,
      keepTailTurns: EXPECTED_DEFAULT_KEEP_TAIL_TURNS,
    })
    expect(starter.agent.memory).toEqual({
      enabled: true,
      recallMaxItems: EXPECTED_DEFAULT_RECALL_ITEMS,
      recallTokenBudget: EXPECTED_DEFAULT_RECALL_BUDGET,
      extractionCoalesceMs: EXPECTED_DEFAULT_EXTRACTION_COALESCE_MS,
      dreamTriggerCount: EXPECTED_DEFAULT_DREAM_TRIGGER_COUNT,
    })
    expect(starter.agent.defaultToolTimeoutMs).toBe(EXPECTED_DEFAULT_TOOL_TIMEOUT_MS)
    expect(starter.agent.maxParallelToolsPerStep).toBe(EXPECTED_DEFAULT_MAX_PARALLEL_TOOLS)
    expect(starter.agent.eagerToolSoftLimit).toBe(EXPECTED_DEFAULT_EAGER_TOOL_LIMIT)
    expect(starter.agent.approvalSweepIntervalMs).toBe(EXPECTED_DEFAULT_APPROVAL_SWEEP_MS)
    expect(starter.agent.autoApproveLowRiskReadOnly).toBe(true)
    expect(starter.agent.toolsSecurity?.sandbox).toEqual({
      mode: 'off',
      allowNetwork: false,
      allowEscalationApproval: true,
      deniedPaths: [
        '~/.ssh',
        '~/.aws',
        '~/.gnupg',
        '~/.kube',
        '~/.docker',
        '~/.npmrc',
        '~/.netrc',
        '~/.git-credentials',
        'data/secrets.json',
        'data/webui-auth.json',
      ],
      isStrictKernelIsolationRequired: false,
    })
    expect(starter.agent.skills).toEqual({
      roots: ['skills', '.elysia/skills', '.agents/skills'],
      indexTokenBudget: EXPECTED_DEFAULT_SKILL_TOKEN_BUDGET,
      enforceSkillGate428: true,
    })
    expect(starter.agent.mcp).toEqual({
      servers: [],
      callTimeoutMs: EXPECTED_DEFAULT_MCP_CALL_TIMEOUT_MS,
      maxReconnectAttempts: EXPECTED_DEFAULT_MCP_RECONNECT_ATTEMPTS,
    })
    expect(starter.agent.subagents).toEqual({
      enabled: true,
      profileRoots: ['.elysia/agents', '.agents/agents'],
      maxConcurrent: EXPECTED_DEFAULT_SUBAGENT_MAX_CONCURRENT,
      maxDepth: EXPECTED_DEFAULT_SUBAGENT_MAX_DEPTH,
      defaultMaxSteps: EXPECTED_DEFAULT_SUBAGENT_MAX_STEPS,
    })
    expect(starter.fusion?.mode).toBe('standard')
    expect(starter.fusion?.ambient?.maxMessagesPerChannel).toBe(
      EXPECTED_DEFAULT_FUSION_AMBIENT_MAX_MSGS,
    )
    expect(starter.fusion?.coalesce?.windowMs).toBe(EXPECTED_DEFAULT_FUSION_COALESCE_WINDOW_MS)
    expect(starter.fusion?.streaming?.editThrottleMs).toBe(
      EXPECTED_DEFAULT_FUSION_STREAM_THROTTLE_MS,
    )
    expect(starter.fusion?.rateLimit?.burstSize).toBe(EXPECTED_DEFAULT_FUSION_RATE_BURST)
    expect(starter.fusion?.approvalRelay?.adminDedupWindowMs).toBe(EXPECTED_DEFAULT_FUSION_DEDUP_MS)
  })

  it('hydrates sibling defaults on partial nested overrides via Zod v4 prefault and isolates arrays', () => {
    const partial = ElysiaRootConfigSchema.parse({
      runtime: { filters: { allowRegex: false } },
      webui: { ws: { heartbeatMs: 10_000 } },
      agent: { toolsSecurity: { sandbox: { mode: 'read-only' } } },
      fusion: { coalesce: { enabled: false } },
    })

    expect(partial.runtime.filters?.allowRegex).toBe(false)
    expect(partial.runtime.filters?.maxDepth).toBe(EXPECTED_DEFAULT_FILTER_MAX_DEPTH)
    expect(partial.webui.ws?.heartbeatMs).toBe(10_000)
    expect(partial.webui.ws?.replayBufferSize).toBe(EXPECTED_DEFAULT_WS_REPLAY_SIZE)
    expect(partial.agent.toolsSecurity?.sandbox?.mode).toBe('read-only')
    expect(partial.agent.toolsSecurity?.sandbox?.deniedPaths).toEqual([
      '~/.ssh',
      '~/.aws',
      '~/.gnupg',
      '~/.kube',
      '~/.docker',
      '~/.npmrc',
      '~/.netrc',
      '~/.git-credentials',
      'data/secrets.json',
      'data/webui-auth.json',
    ])
    expect(partial.fusion?.coalesce?.enabled).toBe(false)
    expect(partial.fusion?.coalesce?.windowMs).toBe(EXPECTED_DEFAULT_FUSION_COALESCE_WINDOW_MS)

    const first = ElysiaRootConfigSchema.parse({})
    const second = ElysiaRootConfigSchema.parse({})
    expect(first.agent.skills?.roots).not.toBe(second.agent.skills?.roots)
    expect(first.fusion?.trigger?.nicknames).not.toBe(second.fusion?.trigger?.nicknames)
  })
})

describe('full documented strict keys, reload tiers, and typo rejection', () => {
  it('accepts all documented runtime/webui/agent/fusion extension keys under .strict()', () => {
    const parsed = ElysiaRootConfigSchema.parse(FULL_DOCUMENTED_EXTENDED_CONFIG)

    expect(parsed.runtime.fallbackLocale).toBe('en')
    expect(parsed.runtime.i18nOverrides?.['zh-CN']?.['runtime.internalError']).toBe(
      '自定义错误提示',
    )
    expect(parsed.runtime.strictSessionDisposedGuard).toBe(true)
    expect(parsed.runtime.scheduler?.defaultTimezone).toBe('UTC')
    expect(parsed.webui.basePath).toBe('/elysia')
    expect(parsed.webui.auth.allowObserver).toBe(false)
    expect(parsed.webui.trustedProxies).toEqual(['127.0.0.1/32', '10.0.0.0/8'])
    expect(parsed.agent.mcp?.servers).toHaveLength(2)
    expect(parsed.agent.mcp?.servers?.[0]?.id).toBe('github')
    expect(parsed.agent.mcp?.servers?.[1]?.isolation).toBe('per_session')
    expect(parsed.agent.toolsSecurity?.sandbox?.workspaceRoot).toBe('/workspace')
    expect(parsed.fusion?.delegatedPlatforms).toEqual(['bililive', 'bililive-open'])
    expect(parsed.fusion?.approvalRelay?.notifyMode).toBe('both')

    expect(resolvePointerReloadTier('/webui/basePath')).toBe(HotReloadLevel.L2_PROCESS_RESTART)
    expect(resolvePointerReloadTier('/webui/ws/heartbeatMs')).toBe(HotReloadLevel.L0_HOT_READ)
    expect(resolvePointerReloadTier('/webui/trustedProxies')).toBe(HotReloadLevel.L0_HOT_READ)
    expect(resolvePointerReloadTier('/runtime/filters/allowRegex')).toBe(HotReloadLevel.L0_HOT_READ)
    expect(resolvePointerReloadTier('/agent/toolsSecurity/sandbox/mode')).toBe(
      HotReloadLevel.L0_HOT_READ,
    )
    expect(resolvePointerReloadTier('/fusion/mode')).toBe(HotReloadLevel.L0_HOT_READ)
  })

  it('rejects unknown misspelled keys and out-of-range values across every nested section', () => {
    const invalidCases: readonly Record<string, unknown>[] = [
      { runtime: { maxSelfEchoHop: 2 } },
      { runtime: { filters: { allowRegx: false } } },
      { runtime: { identity: { cacheMaxSiz: 500 } } },
      { runtime: { scheduler: { tickInterval: 1_000 } } },
      { runtime: { fuzzySuggest: { maxDist: 2 } } },
      { webui: { basePth: '/admin' } },
      { webui: { auth: { allowObservers: false } } },
      { webui: { ws: { heartbeat: 10_000 } } },
      { agent: { llmTransientMaxRetry: 2 } },
      { agent: { microcompact: { keepRecent: 4 } } },
      { agent: { compaction: { autoCompact: 0.75 } } },
      { agent: { memory: { dreamTrigger: 100 } } },
      { agent: { toolsSecurity: { sandbox: { allowNet: true } } } },
      { agent: { skills: { enforceSkillGate: true } } },
      { agent: { mcp: { servers: [{ id: 'bad__id', transport: 'stdio' }] } } },
      { agent: { mcp: { servers: [{ id: 'ok-id', transport: 'stdio', extraKey: true }] } } },
      { agent: { subagents: { maxDepths: 2 } } },
      { fusion: { busyPolcy: 'followup' } },
      { fusion: { approvalRelay: { notifyMod: 'both' } } },
      { runtime: { maxSelfEchoHops: 17 } },
      { runtime: { fuzzySuggest: { maxDistance: 4 } } },
      { webui: { auth: { sessionTtlMs: 1_000 } } },
      { agent: { llmTransientMaxRetries: 11 } },
    ]

    for (const candidate of invalidCases) {
      expect(ElysiaRootConfigSchema.safeParse(candidate).success).toBe(false)
    }
  })
})

describe('recursive collectSchemaSecretPaths and resolveConfigFieldMeta introspection', () => {
  it('discovers secrets nested inside arrays, records, unions, discriminatedUnions, and wrappers', () => {
    const NestedSecretSchema = z
      .object({
        direct: z.string().optional().meta({ secret: true }),
        servers: z
          .array(
            z
              .object({
                id: z.string(),
                apiKey: z.string().meta({ secret: true }).optional(),
              })
              .strict(),
          )
          .default(() => []),
        rawTokens: z.array(z.string().meta({ secret: true })).optional(),
        headers: z.record(z.string(), z.string().meta({ secret: true })).optional(),
        providers: z
          .record(
            z.string(),
            z
              .object({
                endpoint: z.string(),
                clientSecret: z.string().meta({ secret: true }),
              })
              .strict(),
          )
          .optional(),
        auth: z
          .discriminatedUnion('kind', [
            z
              .object({
                kind: z.literal('token'),
                accessToken: z.string().meta({ secret: true }),
              })
              .strict(),
            z
              .object({
                kind: z.literal('basic'),
                password: z.string().meta({ secret: true }),
              })
              .strict(),
          ])
          .optional(),
        fallbackUnion: z
          .union([
            z.object({ sharedSecret: z.string().meta({ secret: true }) }),
            z.object({ sharedSecret: z.string().meta({ secret: true }), extra: z.number() }),
          ])
          .optional(),
        prefaultedNested: z
          .object({
            webhookSecret: z.string().default('placeholder').meta({ secret: true }),
          })
          .strict()
          .prefault({}),
      })
      .strict()

    const discovered = collectSchemaSecretPaths(NestedSecretSchema)
    expect(discovered).toEqual([
      ['direct'],
      ['servers', '*', 'apiKey'],
      ['rawTokens', '*'],
      ['headers', '*'],
      ['providers', '*', 'clientSecret'],
      ['auth', 'accessToken'],
      ['auth', 'password'],
      ['fallbackUnion', 'sharedSecret'],
      ['prefaultedNested', 'webhookSecret'],
    ])

    expect(isSecretConfigPath(['servers', 0, 'apiKey'], NestedSecretSchema)).toBe(true)
    expect(isSecretConfigPath(['servers', 0, 'id'], NestedSecretSchema)).toBe(false)
    expect(isSecretConfigPath(['rawTokens', 2], NestedSecretSchema)).toBe(true)
    expect(isSecretConfigPath(['headers', 'Authorization'], NestedSecretSchema)).toBe(true)
    expect(isSecretConfigPath(['providers', 'openai', 'clientSecret'], NestedSecretSchema)).toBe(
      true,
    )
    expect(isSecretConfigPath(['providers', 'openai', 'endpoint'], NestedSecretSchema)).toBe(false)
    expect(isSecretConfigPath(['auth', 'accessToken'], NestedSecretSchema)).toBe(true)
    expect(isSecretConfigPath(['auth', 'password'], NestedSecretSchema)).toBe(true)
    expect(isSecretConfigPath(['auth', 'kind'], NestedSecretSchema)).toBe(false)
    expect(isSecretConfigPath(['prefaultedNested', 'webhookSecret'], NestedSecretSchema)).toBe(true)
    expect(resolveConfigFieldMeta(['webui', 'auth', 'adminToken']).secret).toBe(true)
  })

  it('terminates cleanly on recursive lazy schemas without infinite recursion', () => {
    interface TreeNode {
      readonly secret?: string
      readonly child?: TreeNode
    }
    const RecursiveSchema: z.ZodType<TreeNode> = z.lazy(() =>
      z.object({
        secret: z.string().meta({ secret: true }).optional(),
        child: RecursiveSchema.optional(),
      }),
    )

    expect(collectSchemaSecretPaths(RecursiveSchema)).toEqual([['secret']])
    expect(isSecretConfigPath(['secret'], RecursiveSchema)).toBe(true)
    expect(isSecretConfigPath(['child', 'secret'], RecursiveSchema)).toBe(true)
  })
})

describe('generated Draft 2020-12 JSON Schema artifact', () => {
  it('exists at package schemas/ and node_modules/@elysia-ai/kernel/schemas/ and matches live schema', async () => {
    const [rawArtifact, artifactStat, linkedStat] = await Promise.all([
      readFile(SCHEMA_ARTIFACT_PATH, 'utf8'),
      stat(SCHEMA_ARTIFACT_PATH),
      stat(NODE_MODULES_SCHEMA_PATH),
    ])
    expect(artifactStat.isFile()).toBe(true)
    expect(linkedStat.isFile()).toBe(true)

    const schemaDoc = JSON.parse(rawArtifact) as {
      readonly $schema?: string
      readonly type?: string
      readonly additionalProperties?: boolean
      readonly required?: readonly string[]
      readonly properties?: Readonly<Record<string, Record<string, unknown>>>
    }

    expect(schemaDoc.$schema).toBe(DRAFT_2020_12_URI)
    expect(schemaDoc.type).toBe('object')
    expect(schemaDoc.additionalProperties).toBe(false)
    expect(schemaDoc.required ?? []).toEqual([])

    const props = schemaDoc.properties ?? {}
    expect(Object.keys(props)).toEqual([
      '$schema',
      'schemaVersion',
      'runtime',
      'database',
      'webui',
      'agent',
      'fusion',
      'entries',
    ])

    const runtimeProps = props.runtime?.properties as Record<string, unknown> | undefined
    const webuiProps = props.webui?.properties as Record<string, unknown> | undefined
    const agentProps = props.agent?.properties as Record<string, unknown> | undefined
    const fusionProps = props.fusion?.properties as Record<string, unknown> | undefined

    expect(runtimeProps).toMatchObject({
      maxSelfEchoHops: expect.any(Object),
      fuzzySuggest: expect.any(Object),
      filters: expect.any(Object),
      identity: expect.any(Object),
      scheduler: expect.any(Object),
      i18nOverrides: expect.any(Object),
    })
    expect(webuiProps).toMatchObject({
      basePath: expect.any(Object),
      trustedProxies: expect.any(Object),
      allowedOrigins: expect.any(Object),
      maxUploadBytes: expect.any(Object),
      ws: expect.any(Object),
    })
    expect(agentProps).toMatchObject({
      llmTransientMaxRetries: expect.any(Object),
      microcompact: expect.any(Object),
      compaction: expect.any(Object),
      memory: expect.any(Object),
      toolsSecurity: expect.any(Object),
      skills: expect.any(Object),
      mcp: expect.any(Object),
      subagents: expect.any(Object),
    })
    expect(fusionProps).toMatchObject({
      mode: expect.any(Object),
      delegatedPlatforms: expect.any(Object),
      trigger: expect.any(Object),
      ambient: expect.any(Object),
      coalesce: expect.any(Object),
      streaming: expect.any(Object),
      rateLimit: expect.any(Object),
      approvalRelay: expect.any(Object),
    })

    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-schema-gen-'))
    try {
      const tempOutputPath = path.join(tempDir, 'elysia.config.schema.json')
      await execFileAsync(process.execPath, [
        GENERATE_SCHEMA_SCRIPT_PATH,
        '--output',
        tempOutputPath,
      ])
      const regenerated = await readFile(tempOutputPath, 'utf8')
      expect(rawArtifact).toBe(regenerated)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })
})

describe('schema metadata & secret-path introspection edge branches', () => {
  it('resolves union, intersection, pipe, tuple+rest, record, and recursive lazy metadata cleanly', () => {
    const unionSchema = z.union([
      z.object({
        token: z.string().meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
        onlyLeft: z.string().meta({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
      }),
      z.object({
        token: z.string().meta({ secret: true, reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
        onlyLeft: z.string(),
      }),
    ])
    expect(resolveConfigFieldMeta(['token'], unionSchema)).toMatchObject({
      secret: true,
      reloadTier: HotReloadLevel.L2_PROCESS_RESTART,
    })
    expect(resolveConfigFieldMeta(['onlyLeft'], unionSchema).reloadTier).toBe(
      HotReloadLevel.L1_SUBTREE_RELOAD,
    )
    expect(resolveConfigFieldMeta(['missingField'], unionSchema)).toEqual({})

    const intersected = z.intersection(
      z.object({
        a: z.string().meta({ secret: true, reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
      }),
      z.object({ b: z.string().meta({ secret: true, reloadTier: HotReloadLevel.L0_HOT_READ }) }),
    )
    expect(isSecretConfigPath(['a'], intersected)).toBe(true)
    expect(isSecretConfigPath(['b'], intersected)).toBe(true)
    expect(collectSchemaSecretPaths(intersected)).toEqual([['a'], ['b']])

    const piped = z.object({
      apiKey: z
        .string()
        .pipe(z.string().meta({ secret: true, reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD })),
    })
    expect(resolveConfigFieldMeta(['apiKey'], piped)).toMatchObject({
      secret: true,
      reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD,
    })
    expect(collectSchemaSecretPaths(piped)).toEqual([['apiKey']])
  })

  it('handles tuple numeric/string/invalid indices, rest elements, records, and cyclic lazy graphs', () => {
    const tupleSchema = z.object({
      pair: z
        .tuple([
          z.string().meta({ secret: true, reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD }),
          z.number(),
        ])
        .rest(z.string().meta({ secret: true })),
      map: z.record(z.string(), z.string().meta({ secret: true })),
    })
    expect(isSecretConfigPath(['pair', 0], tupleSchema)).toBe(true)
    expect(isSecretConfigPath(['pair', '0'], tupleSchema)).toBe(true)
    expect(isSecretConfigPath(['pair', '1'], tupleSchema)).toBe(false)
    expect(isSecretConfigPath(['pair', '5'], tupleSchema)).toBe(true)
    expect(isSecretConfigPath(['pair', 'not-an-index'], tupleSchema)).toBe(true)
    expect(isSecretConfigPath(['map', 'anyKey'], tupleSchema)).toBe(true)
    expect(resolveConfigFieldMeta(['map', 0], tupleSchema)).toEqual({})
    expect(collectSchemaSecretPaths(tupleSchema)).toEqual([
      ['pair', '0'],
      ['pair', '*'],
      ['map', '*'],
    ])

    type CyclicNode = { readonly next?: CyclicNode; readonly key?: string }
    const cyclicSchema: z.ZodType<CyclicNode> = z.lazy(() =>
      z.object({
        key: z.string().meta({ secret: true }).optional(),
        next: cyclicSchema.optional(),
      }),
    )
    expect(collectSchemaSecretPaths(cyclicSchema)).toEqual([['key']])
    expect(isSecretConfigPath(['next', 'next', 'key'], cyclicSchema)).toBe(true)
    const selfLoop: z.ZodType<unknown> = z.lazy(() => selfLoop)
    expect(resolveConfigFieldMeta(['anything'], selfLoop)).toEqual({})
  })
})
