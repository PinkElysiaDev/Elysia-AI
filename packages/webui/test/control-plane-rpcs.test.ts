import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  ConfigServiceImpl,
  type Context,
  createKernel,
  KernelErrorCode,
  type KernelHandle,
  LoaderServiceImpl,
  RootChildGroup,
  Service,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  type ControlPlaneAgentEventItem,
  type ControlPlaneAgentMemoryItem,
  type ControlPlaneChannelRule,
  type ControlPlanePermissionPolicy,
  type ControlPlaneRoutingDiagnostic,
  type FilterAst,
  type FilterEvalInput,
  RpcAccessLevel,
  WebuiErrorCode,
  WebuiRole,
} from '../src/contracts/index.ts'
import { WebuiServiceImpl } from '../src/index.ts'

const LOOPBACK_HOST = '127.0.0.1'
const DEFAULT_CONFIG_PORT = 5140
const UPDATED_L2_CONFIG_PORT = 5199
const EPHEMERAL_PORT = 0
const ADMIN_SECRET_KEY = 'webui.admin_token'
const ADMIN_SECRET_VALUE = 'sk-admin-super-secret-value-9988'
const INLINE_HOOK_SECRET_KEY = 'hook.pass'
const INLINE_HOOK_SECRET_VALUE = 'hook-secret-pass-7766'
const ADMIN_SECRET_REF = `${'$'}{secret:${ADMIN_SECRET_KEY}}`
const INLINE_HOOK_URL_REF = `https://user:${'$'}{secret:${INLINE_HOOK_SECRET_KEY}}@hooks.example.com/notify`
const OWNER_USERNAME = 'alice_owner'
const OWNER_PASSWORD = 'OwnerPassword!2026'
const OBSERVER_USERNAME = 'bob_observer'
const OBSERVER_PASSWORD = 'ObserverPassword!2026'
const HTTP_OK = 200
const HTTP_BAD_REQUEST = 400
const HTTP_FORBIDDEN = 403
const HTTP_NOT_FOUND = 404
const HTTP_CONFLICT = 409
const HTTP_INTERNAL_SERVER_ERROR = 500
const HTTP_NOT_IMPLEMENTED = 501
const HTTP_SERVICE_UNAVAILABLE = 503
const DEFAULT_MOCK_PAGE_LIMIT = 50
const SAMPLE_NOW_MS = 1_760_000_000_000
const TEMP_DIR_PREFIX = 'elysia-webui-cp-rpcs-'
const JSON_INDENT_SPACES = 2
const RM_MAX_RETRIES = 5
const RM_RETRY_DELAY_MS = 50
const STALE_REV_OFFSET = 99
const RAW_SAMPLE_TOKEN_USAGE = {
  input: 120,
  cacheRead: 30,
  cacheWrite: 10,
  output: 45,
  reasoning: 15,
} as const
const EXPECTED_SAMPLE_TOKEN_USAGE = {
  uncachedInput: 120,
  cacheRead: 30,
  cacheWrite: 10,
  output: 45,
  reasoning: 15,
} as const
const INITIAL_COMMENT = '// keep-this-top-comment: production baseline'
const INLINE_COMMENT = '// keep-this-port-comment: default listener'
const WEBUI_ASSISTANT_PROFILE_ID = 'webui:assistant'
const SUPER_AGENT_PROFILE_ID = 'super-agent'
const SHORT_RPC_TIMEOUT_MS = 60
const BACKGROUND_APPROVAL_WAIT_MS = 150
const HUNG_SYNC_RPC_WAIT_MS = 250
const PRIMARY_SESSION_ID = 'ses_01'
const SECONDARY_SESSION_ID = 'ses_02'
const BG_SUBMIT_TURN_ID = 'trn_bg_submit'
const BG_PLAN_TURN_ID = 'trn_bg_plan'
const TIMEOUT_PLAN_ID = 'plan_timeout_check'
const HUNG_SYNC_RPC_METHOD = 'testHungSyncRpc'
const RESOLVED_TITLE_PRIMARY = '重构鉴权中间件'
const RESOLVED_TITLE_SECONDARY = '排查审批超时问题'
const RESOLVED_TITLE_SECRET_VALUE = `${RESOLVED_TITLE_PRIMARY} ${ADMIN_SECRET_VALUE}`

function removeTempDir(dirPath: string): Promise<void> {
  return rm(dirPath, {
    recursive: true,
    force: true,
    maxRetries: RM_MAX_RETRIES,
    retryDelay: RM_RETRY_DELAY_MS,
  })
}

interface RpcCallResult<T = unknown> {
  readonly status: number
  readonly body: T
}

interface RpcErrorEnvelope {
  readonly error: {
    readonly code: string
    readonly message: string
    readonly retryable?: boolean
    readonly details?: Readonly<Record<string, unknown>>
  }
}

interface ControlPlaneTestHarness {
  readonly rootDir: string
  readonly configPath: string
  readonly backupDir: string
  readonly kernel: KernelHandle
  readonly webui: WebuiServiceImpl
  readonly baseUrl: string
  readonly ownerCookie: string
  readonly observerCookie: string
  readonly restartReasons: string[]
  callRpc<T = unknown>(
    methodPath: string,
    payload: unknown,
    cookie?: string,
  ): Promise<RpcCallResult<T>>
}

const activeCleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const cleanupTask = activeCleanups.pop()
    try {
      await cleanupTask?.()
    } catch {
      // Ensure remaining temp dirs and kernels still tear down cleanly.
    }
  }
})

/** Duck-typed mock `filters` service mirroring `packages/runtime/src/filters/service.ts`. */
class MockFilterService extends Service {
  static readonly provide = 'filters' as const
  static readonly inject = ['config'] as const

  private readonly rules = new Map<string, ControlPlaneChannelRule>()

  constructor(ctx: Context) {
    super(ctx, MockFilterService.provide)
  }

  async [Service.init](): Promise<void> {}

  validate(rawFilter: unknown) {
    if (
      typeof rawFilter === 'object' &&
      rawFilter !== null &&
      'op' in rawFilter &&
      (rawFilter as { readonly op: unknown }).op === 'regex' &&
      'pattern' in rawFilter &&
      (rawFilter as { readonly pattern: unknown }).pattern === '(a+)+'
    ) {
      return {
        valid: false,
        issues: [{ path: 'pattern', code: 'FILTER_UNSAFE_REGEX', message: 'Nested quantifier' }],
      }
    }
    return { valid: true, issues: [] }
  }

  explain(ast: FilterAst, _input: FilterEvalInput) {
    return {
      op: ast.op,
      matched: true,
      isShortCircuited: false,
      reason: 'mock_matched',
    }
  }

  async listChannelRules(query?: {
    readonly scopeType?: string
    readonly scopeId?: string
    readonly pluginId?: string
  }): Promise<readonly ControlPlaneChannelRule[]> {
    return [...this.rules.values()].filter((rule) => {
      if (query?.scopeType !== undefined && rule.scopeType !== query.scopeType) return false
      if (query?.scopeId !== undefined && rule.scopeId !== query.scopeId) return false
      if (query?.pluginId !== undefined && rule.pluginId !== query.pluginId) return false
      return true
    })
  }

  async setChannelRule(input: {
    readonly scopeType: ControlPlaneChannelRule['scopeType']
    readonly scopeId: string
    readonly pluginId: string
    readonly enabled: boolean
    readonly filter?: FilterAst
    readonly updatedBy?: string
  }): Promise<ControlPlaneChannelRule> {
    const key = `${input.scopeType}:${input.scopeId}:${input.pluginId}`
    const existing = this.rules.get(key)
    const rule: ControlPlaneChannelRule = {
      id: existing?.id ?? `rule_${String(this.rules.size + 1)}`,
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      pluginId: input.pluginId,
      enabled: input.enabled,
      filter: input.filter ?? null,
      updatedBy: input.updatedBy ?? 'system',
      updatedAt: SAMPLE_NOW_MS,
    }
    this.rules.set(key, rule)
    return rule
  }

  async deleteChannelRule(scopeType: string, scopeId: string, pluginId: string): Promise<boolean> {
    return this.rules.delete(`${scopeType}:${scopeId}:${pluginId}`)
  }

  async dryRunPlugin(pluginId: string, staticAst: FilterAst | null, input: FilterEvalInput) {
    const qualifiedChannel =
      input.platform && input.channelId
        ? `${input.platform}:${input.channelId}`
        : (input.channelId ?? '')
    const channelRule = this.rules.get(`channel:${qualifiedChannel}:${pluginId}`) ?? null
    const isMatched = channelRule?.enabled ?? true
    return {
      matched: isMatched,
      staticExplain:
        staticAst !== null
          ? { op: staticAst.op, matched: true, isShortCircuited: false, reason: 'static_matched' }
          : null,
      matchedDynamicRule: channelRule,
      dynamicExplain:
        channelRule !== null && channelRule.filter !== null
          ? {
              op: channelRule.filter.op,
              matched: true,
              isShortCircuited: false,
              reason: 'dynamic_matched',
            }
          : null,
      reason: channelRule !== null ? 'matched_channel_rule' : 'default_allow',
    }
  }
}

/** Duck-typed mock `permissions` service mirroring `packages/runtime/src/permissions/service.ts`. */
class MockPermissionService extends Service {
  static readonly provide = 'permissions' as const
  static readonly inject = ['config'] as const

  private readonly policies = new Map<string, ControlPlanePermissionPolicy>()
  private nextId = 1

  constructor(ctx: Context) {
    super(ctx, MockPermissionService.provide)
  }

  async [Service.init](): Promise<void> {}

  listLevels() {
    return [
      { id: 'guest', rank: 0, label: '访客' },
      { id: 'member', rank: 100, label: '成员' },
      { id: 'owner', rank: 1000, label: '所有者' },
    ]
  }

  async listPolicies(query?: {
    readonly subjectType?: string
    readonly subjectId?: string
    readonly capability?: string
    readonly cursor?: string
    readonly limit?: number
  }) {
    const filtered = [...this.policies.values()].filter((policy) => {
      if (query?.subjectType !== undefined && policy.subjectType !== query.subjectType) return false
      if (query?.subjectId !== undefined && policy.subjectId !== query.subjectId) return false
      if (query?.capability !== undefined && policy.capability !== query.capability) return false
      return true
    })
    const offset = query?.cursor !== undefined ? Number(query.cursor) || 0 : 0
    const limit = query?.limit ?? DEFAULT_MOCK_PAGE_LIMIT
    const items = filtered.slice(offset, offset + limit)
    const nextCursor =
      offset + items.length < filtered.length ? String(offset + items.length) : null
    return { items, nextCursor }
  }

  async grant(input: {
    readonly subjectType: ControlPlanePermissionPolicy['subjectType']
    readonly subjectId: string
    readonly capability: string
    readonly scopeType: ControlPlanePermissionPolicy['scopeType']
    readonly scopeId: string
    readonly priority?: number
    readonly reason?: string
  }): Promise<ControlPlanePermissionPolicy> {
    return this.storePolicy(input, 'allow')
  }

  async deny(input: {
    readonly subjectType: ControlPlanePermissionPolicy['subjectType']
    readonly subjectId: string
    readonly capability: string
    readonly scopeType: ControlPlanePermissionPolicy['scopeType']
    readonly scopeId: string
    readonly priority?: number
    readonly reason?: string
  }): Promise<ControlPlanePermissionPolicy> {
    return this.storePolicy(input, 'deny')
  }

  async revoke(policyId: string): Promise<boolean> {
    return this.policies.delete(policyId)
  }

  private storePolicy(
    input: {
      readonly subjectType: ControlPlanePermissionPolicy['subjectType']
      readonly subjectId: string
      readonly capability: string
      readonly scopeType: ControlPlanePermissionPolicy['scopeType']
      readonly scopeId: string
      readonly priority?: number
      readonly reason?: string
    },
    effect: 'allow' | 'deny',
  ): ControlPlanePermissionPolicy {
    const id = `pol_${String(this.nextId++)}`
    const policy: ControlPlanePermissionPolicy = {
      id,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      capability: input.capability,
      effect,
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      priority: input.priority ?? 0,
      reason: input.reason ?? '',
      createdAt: SAMPLE_NOW_MS,
    }
    this.policies.set(id, policy)
    return policy
  }
}

/** Duck-typed mock `protocol` service mirroring `packages/protocol/src/service.ts`. */
class MockProtocolService extends Service {
  static readonly provide = 'protocol' as const
  static readonly inject = ['config'] as const

  constructor(ctx: Context) {
    super(ctx, MockProtocolService.provide)
  }

  async [Service.init](): Promise<void> {}

  listBots(filter?: { readonly platform?: string; readonly status?: string }) {
    const bots = [
      {
        platform: 'onebot',
        botId: 'qq-10001',
        status: 'online',
        user: { name: 'Elysia QQ', avatar: 'https://example.com/qq.png' },
        features: ['sendMessage', 'guild'],
      },
      {
        platform: 'discord',
        botId: 'dc-20002',
        status: 'offline',
        user: { name: 'Elysia Discord' },
        features: ['sendMessage', 'thread'],
      },
    ]
    return bots.filter((bot) => {
      if (filter?.platform !== undefined && bot.platform !== filter.platform) return false
      if (filter?.status !== undefined && bot.status !== filter.status) return false
      return true
    })
  }
}

/** Duck-typed mock `runtime` service mirroring `packages/runtime/src/runtime/service.ts`. */
class MockRuntimeService extends Service {
  static readonly provide = 'runtime' as const
  static readonly inject = ['config'] as const

  private readonly channelModes = new Map<
    string,
    {
      readonly mode:
        | 'inherit'
        | 'shared'
        | 'mention-only'
        | 'primary-bot'
        | 'exclusive-auto'
        | 'disabled'
      readonly primaryBotId: string | null
    }
  >()
  private readonly diagnostics: readonly ControlPlaneRoutingDiagnostic[] = [
    {
      timestamp: SAMPLE_NOW_MS - 1_000,
      traceId: 'trc_001',
      platform: 'onebot',
      botId: 'qq-10002',
      channelId: 'ch-100',
      guildId: 'g-10',
      messageId: 'msg-1',
      reasonCode: 'ROUTING_SKIPPED_NOT_PRIMARY',
      effectiveMode: 'primary-bot',
      primaryBotId: 'qq-10001',
    },
    {
      timestamp: SAMPLE_NOW_MS,
      traceId: 'trc_002',
      platform: 'discord',
      botId: 'dc-20002',
      channelId: 'ch-200',
      guildId: null,
      messageId: 'msg-2',
      reasonCode: 'ROUTING_UNCLAIMED_SILENT',
      effectiveMode: 'exclusive-auto',
      primaryBotId: null,
    },
  ]

  readonly routing = {
    setMode: async (
      platform: string,
      channelId: string,
      mode: 'inherit' | 'shared' | 'mention-only' | 'primary-bot' | 'exclusive-auto' | 'disabled',
      primaryBotId?: string,
    ): Promise<void> => {
      this.channelModes.set(`${platform}:${channelId}`, {
        mode,
        primaryBotId: mode === 'primary-bot' ? (primaryBotId ?? null) : null,
      })
    },
  }

  constructor(ctx: Context) {
    super(ctx, MockRuntimeService.provide)
  }

  async [Service.init](): Promise<void> {}

  async getChannel(platform: string, channelId: string) {
    const saved = this.channelModes.get(`${platform}:${channelId}`)
    if (saved === undefined) return null
    return {
      platform,
      channelId,
      routingMode: saved.mode,
      primaryBotId: saved.primaryBotId,
    }
  }

  getRecentRoutingDiagnostics(limit?: number): readonly ControlPlaneRoutingDiagnostic[] {
    if (limit === undefined) return this.diagnostics
    return this.diagnostics.slice(-limit)
  }
}

/** Duck-typed mock `agent` service mirroring `packages/agent/src/loop/service.ts`. */
class MockAgentService extends Service {
  static readonly provide = 'agent' as const
  static readonly inject = ['config'] as const

  readonly cancelledTurns: Array<{ readonly turnId: string; readonly reason?: string }> = []
  readonly cancelledSessions: Array<{ readonly sessionId: string; readonly reason?: string }> = []
  readonly archivedSessions: string[] = []
  readonly unarchivedSessions: string[] = []
  readonly deletedSessions: string[] = []
  readonly executedPlans: Array<Readonly<Record<string, unknown>>> = []
  readonly submittedTurns: Array<Readonly<Record<string, unknown>>> = []
  readonly forkedSessions: Array<{
    readonly sourceSessionId: string
    readonly input: Readonly<Record<string, unknown>>
  }> = []
  private readonly profiles = new Map<
    string,
    {
      readonly id: string
      readonly displayName: string
      readonly description?: string
      readonly isExclusivePersona?: boolean
    }
  >()

  registerProfile(profile: {
    readonly id: string
    readonly displayName: string
    readonly description?: string
    readonly isExclusivePersona?: boolean
  }) {
    this.profiles.set(profile.id, profile)
    return () => {
      this.profiles.delete(profile.id)
    }
  }

  getProfile(profileId: string) {
    return this.profiles.get(profileId)
  }

  listProfiles() {
    return [...this.profiles.values()]
  }
  private readonly events: readonly ControlPlaneAgentEventItem[] = [
    {
      sessionId: 'ses_01',
      seq: 1,
      turnId: 'trn_01',
      stepId: 'stp_01',
      type: 'tool.call',
      surface: 'internal',
      payload: {
        tool: 'http.get',
        apiKey: 'plain-api-key-should-be-redacted',
        note: `leaked ${ADMIN_SECRET_VALUE}`,
      },
      createdAt: SAMPLE_NOW_MS - 500,
    },
    {
      sessionId: 'ses_01',
      seq: 2,
      turnId: 'trn_01',
      stepId: null,
      type: 'turn.completed',
      surface: 'external',
      payload: { ok: true },
      createdAt: SAMPLE_NOW_MS,
    },
  ]
  private readonly memories = new Map<string, ControlPlaneAgentMemoryItem>([
    [
      'mem_1',
      {
        id: 'mem_1',
        namespaceType: 'user',
        namespaceId: 'usr_1',
        category: 'preference',
        title: 'UI theme',
        content: `Prefers dark mode (secret ${ADMIN_SECRET_VALUE})`,
        visibility: 'public',
        confidence: 0.9,
        sourceSessionId: 'ses_01',
        lastRecalledAt: null,
        createdAt: SAMPLE_NOW_MS - 1_000,
        updatedAt: SAMPLE_NOW_MS - 500,
      },
    ],
  ])
  private nextMemorySeq = 2

  readonly memory = {
    list: async (query?: {
      readonly namespaceType?: string
      readonly namespaceId?: string
      readonly category?: string
      readonly allowPrivate?: boolean
      readonly limit?: number
      readonly offset?: number
    }) => {
      const filtered = [...this.memories.values()].filter((memory) => {
        if (query?.namespaceType !== undefined && memory.namespaceType !== query.namespaceType) {
          return false
        }
        if (query?.namespaceId !== undefined && memory.namespaceId !== query.namespaceId) {
          return false
        }
        if (query?.category !== undefined && memory.category !== query.category) return false
        if (query?.allowPrivate === false && memory.visibility === 'private') return false
        return true
      })
      const offset = query?.offset ?? 0
      const limit = query?.limit ?? DEFAULT_MOCK_PAGE_LIMIT
      return filtered.slice(offset, offset + limit)
    },
    get: async (id: string) => this.memories.get(id) ?? null,
    upsert: async (input: {
      readonly id?: string
      readonly namespaceType: ControlPlaneAgentMemoryItem['namespaceType']
      readonly namespaceId: string
      readonly category: ControlPlaneAgentMemoryItem['category']
      readonly title: string
      readonly content: string
      readonly visibility?: ControlPlaneAgentMemoryItem['visibility']
      readonly confidence?: number
      readonly sourceSessionId?: string | null
    }) => {
      const id = input.id ?? `mem_${String(this.nextMemorySeq++)}`
      const existing = this.memories.get(id)
      const memoryRecord: ControlPlaneAgentMemoryItem = {
        id,
        namespaceType: input.namespaceType,
        namespaceId: input.namespaceId,
        category: input.category,
        title: input.title,
        content: input.content,
        visibility: input.visibility ?? existing?.visibility ?? 'public',
        confidence: input.confidence ?? existing?.confidence ?? 0.8,
        sourceSessionId:
          input.sourceSessionId !== undefined
            ? input.sourceSessionId
            : (existing?.sourceSessionId ?? null),
        lastRecalledAt: existing?.lastRecalledAt ?? null,
        createdAt: existing?.createdAt ?? SAMPLE_NOW_MS,
        updatedAt: SAMPLE_NOW_MS,
      }
      this.memories.set(id, memoryRecord)
      return memoryRecord
    },
    delete: async (id: string) => this.memories.delete(id),
  }

  constructor(ctx: Context) {
    super(ctx, MockAgentService.provide)
  }

  async [Service.init](): Promise<void> {}

  private createPrimarySessionSummary() {
    return {
      id: 'ses_01',
      conversationKey: 'onebot:ch-1',
      platform: 'onebot',
      botId: 'bot-1',
      channelId: 'ch-1',
      threadId: null,
      ownerUserId: 'usr_1',
      modelId: 'openai/gpt-4o',
      status: 'active',
      lastSeq: 2,
      tokenUsage: { ...RAW_SAMPLE_TOKEN_USAGE },
      createdAt: SAMPLE_NOW_MS,
      updatedAt: SAMPLE_NOW_MS,
    }
  }

  private paginateThreadTail(
    sessionEvents: readonly ControlPlaneAgentEventItem[],
    beforeSeq: number | undefined,
    limit: number,
  ) {
    const upperBound = beforeSeq ?? Number.POSITIVE_INFINITY
    const beforeEvents = sessionEvents
      .filter((event) => event.seq < upperBound)
      .sort((left, right) => right.seq - left.seq)
    const events = beforeEvents.slice(0, limit).reverse()
    const firstEvent = events[0]
    const prevCursor =
      beforeEvents.length > limit && firstEvent !== undefined ? String(firstEvent.seq) : null
    return {
      session: this.createPrimarySessionSummary(),
      events,
      nextCursor: null,
      prevCursor,
    }
  }

  private paginateThreadForward(
    sessionEvents: readonly ControlPlaneAgentEventItem[],
    minSeq: number,
    limit: number,
  ) {
    const matchedEvents = sessionEvents.filter((event) => event.seq > minSeq)
    const events = matchedEvents.slice(0, limit)
    const lastEvent = events[events.length - 1]
    const nextCursor =
      matchedEvents.length > limit && lastEvent !== undefined ? String(lastEvent.seq) : null
    return {
      session: this.createPrimarySessionSummary(),
      events,
      nextCursor,
    }
  }

  async getThread(
    sessionId: string,
    query?: {
      readonly afterSeq?: number
      readonly beforeSeq?: number
      readonly isTail?: boolean
      readonly cursor?: string
      readonly limit?: number
    },
  ) {
    if (sessionId !== 'ses_01') return null
    const limit = query?.limit ?? DEFAULT_MOCK_PAGE_LIMIT
    const sessionEvents = this.events.filter((event) => event.sessionId === sessionId)
    if (query?.isTail === true || query?.beforeSeq !== undefined) {
      return this.paginateThreadTail(sessionEvents, query.beforeSeq, limit)
    }
    const minSeq = query?.cursor !== undefined ? Number(query.cursor) || 0 : (query?.afterSeq ?? 0)
    return this.paginateThreadForward(sessionEvents, minSeq, limit)
  }

  async createSession(input: Readonly<Record<string, unknown>>) {
    return {
      id: 'ses_new_01',
      ...input,
    }
  }

  async submitTurn(input: Readonly<Record<string, unknown>>) {
    this.submittedTurns.push(input)
    return {
      sessionId: String(input.sessionId ?? 'ses_01'),
      turnId: 'trn_submitted_01',
      queued: input.inboxMode === 'steer',
    }
  }

  async archiveSession(sessionId: string): Promise<void> {
    this.archivedSessions.push(sessionId)
  }

  async unarchiveSession(sessionId: string): Promise<void> {
    this.unarchivedSessions.push(sessionId)
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.deletedSessions.push(sessionId)
  }

  async executePlan(input: Readonly<Record<string, unknown>>) {
    this.executedPlans.push(input)
    return {
      sessionId: String(input.sessionId ?? 'ses_01'),
      turnId: 'trn_plan_exec_01',
      queued: false,
    }
  }

  async getSession(sessionId: string) {
    if (sessionId !== 'ses_01') return null
    return this.createPrimarySessionSummary()
  }

  async forkSession(sourceSessionId: string, input: Readonly<Record<string, unknown>>) {
    this.forkedSessions.push({ sourceSessionId, input })
    return {
      id: 'ses_fork_01',
      conversationKey: String(input.conversationKey ?? 'onebot:ch-1:fork'),
      platform: String(input.platform ?? 'onebot'),
      botId: String(input.botId ?? 'bot-1'),
      channelId: String(input.channelId ?? 'ch-1'),
      threadId: input.threadId ?? null,
      ownerUserId: input.ownerUserId ?? null,
      modelId: String(input.modelId ?? 'openai/gpt-4o'),
      status: 'idle',
      lastSeq: 2,
      tokenUsage: { ...RAW_SAMPLE_TOKEN_USAGE },
      createdAt: SAMPLE_NOW_MS,
      updatedAt: SAMPLE_NOW_MS,
    }
  }

  cancelTurn(turnId: string, reason?: string): boolean {
    this.cancelledTurns.push({ turnId, reason })
    return turnId === 'trn_active_01'
  }

  cancelSession(sessionId: string, reason?: string): boolean {
    this.cancelledSessions.push({ sessionId, reason })
    return sessionId === 'ses_01'
  }
}

/**
 * Lightweight in-memory read-only `db` mock without importing `@elysia-ai/database` (Redline 3).
 * Supports `.selectFrom(table).selectAll()/select(...).where(...).orderBy(...).limit(...).offset(...)`.
 */
class MockReadOnlyDbService extends Service {
  static readonly provide = 'db' as const
  static readonly inject = ['config'] as const

  readonly dialect = 'sqlite'
  private readonly tables: Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>

  constructor(ctx: Context) {
    super(ctx, MockReadOnlyDbService.provide)
    this.tables = {
      channels: [
        {
          id: 'row_ch_1',
          platform: 'onebot',
          channel_id: 'ch-100',
          guild_id: 'g-10',
          type: 'group',
          name: 'General Group',
          locale: 'zh-CN',
          routing_mode: 'primary-bot',
          primary_bot_id: 'qq-10001',
          flags: 0,
          created_at: SAMPLE_NOW_MS - 5_000,
          updated_at: SAMPLE_NOW_MS - 1_000,
        },
        {
          id: 'row_ch_2',
          platform: 'discord',
          channel_id: 'ch-200',
          guild_id: 'g-20',
          type: 'channel',
          name: 'Dev Channel',
          locale: null,
          routing_mode: 'shared',
          primary_bot_id: null,
          flags: 0,
          created_at: SAMPLE_NOW_MS - 3_000,
          updated_at: SAMPLE_NOW_MS,
        },
      ],
      agent_sessions: [
        {
          id: 'ses_01',
          platform: 'onebot',
          channel_id: 'ch-100',
          user_id: 'usr_1',
          title: 'Ops Debugging',
          status: 'active',
          turn_count: 3,
          token_usage_json: JSON.stringify(RAW_SAMPLE_TOKEN_USAGE),
          created_at: SAMPLE_NOW_MS - 2_000,
          updated_at: SAMPLE_NOW_MS - 100,
        },
        {
          id: 'ses_02',
          platform: 'discord',
          channel_id: 'ch-200',
          user_id: 'usr_2',
          title: 'Archived Session',
          status: 'archived',
          turn_count: 1,
          created_at: SAMPLE_NOW_MS - 4_000,
          updated_at: SAMPLE_NOW_MS - 3_000,
        },
      ],
      users: [
        {
          id: 'usr_1',
          display_name: 'Alice',
          api_key: 'should-be-redacted-by-key',
          metadata_json: JSON.stringify({
            accessToken: 'nested-json-secret-token',
            banner: `hello ${ADMIN_SECRET_VALUE}`,
          }),
          created_at: SAMPLE_NOW_MS - 2_000,
          updated_at: SAMPLE_NOW_MS - 100,
        },
        {
          id: 'usr_2',
          display_name: 'Bob',
          api_key: 'another-plain-key',
          metadata_json: '{"role":"tester"}',
          created_at: SAMPLE_NOW_MS - 1_000,
          updated_at: SAMPLE_NOW_MS,
        },
      ],
    }
  }

  async [Service.init](): Promise<void> {}

  get kysely() {
    const tables = this.tables
    return {
      selectFrom: (tableName: string) => {
        const sourceRows = tables[tableName] ?? []
        const filters: Array<(row: Readonly<Record<string, unknown>>) => boolean> = []
        let orderColumn: string | null = null
        let orderDirection: 'asc' | 'desc' = 'desc'
        let limitCount: number | null = null
        let offsetCount = 0
        let isCountOnly = false

        const applyQuery = (): readonly Readonly<Record<string, unknown>>[] => {
          let rows = sourceRows.filter((row) => filters.every((predicate) => predicate(row)))
          if (orderColumn !== null) {
            const sortColumn = orderColumn
            rows = [...rows].sort((leftRow, rightRow) => {
              const leftValue = leftRow[sortColumn]
              const rightValue = rightRow[sortColumn]
              const comparison = String(leftValue ?? '').localeCompare(String(rightValue ?? ''))
              return orderDirection === 'asc' ? comparison : -comparison
            })
          }
          return rows.slice(offsetCount, limitCount !== null ? offsetCount + limitCount : undefined)
        }

        const builder = {
          selectAll: () => builder,
          select: (selector: unknown) => {
            if (typeof selector === 'function') isCountOnly = true
            return builder
          },
          where: (column: string, op: string, value: unknown) => {
            if (op === '=') {
              filters.push((row) => row[column] === value)
            } else if (op === '!=') {
              filters.push((row) => row[column] !== value)
            }
            return builder
          },
          orderBy: (column: string, direction: 'asc' | 'desc' = 'asc') => {
            orderColumn = column
            orderDirection = direction
            return builder
          },
          limit: (value: number) => {
            limitCount = value
            return builder
          },
          offset: (value: number) => {
            offsetCount = value
            return builder
          },
          execute: async () => applyQuery(),
          executeTakeFirst: async () => {
            if (isCountOnly) {
              return {
                total: sourceRows.filter((row) => filters.every((predicate) => predicate(row)))
                  .length,
              }
            }
            return applyQuery()[0]
          },
        }
        return builder
      },
    }
  }
}

function extractSessionCookiePair(setCookieHeader: string | null): string {
  if (setCookieHeader === null) throw new Error('Expected Set-Cookie header from login response')
  const pair = setCookieHeader.split(';')[0]?.trim()
  if (!pair) throw new Error('Malformed Set-Cookie header')
  return pair
}

async function loginWithPassword(
  baseUrl: string,
  username: string,
  password: string,
): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ username, password }),
  })
  if (response.status !== HTTP_OK) {
    throw new Error(`Login failed for ${username}: ${String(response.status)}`)
  }
  return extractSessionCookiePair(response.headers.get('set-cookie'))
}

async function writeInitialControlPlaneFiles(rootDir: string): Promise<{
  readonly configPath: string
  readonly secretsPath: string
  readonly backupDir: string
}> {
  const configPath = path.join(rootDir, 'elysia.config.json')
  const secretsPath = path.join(rootDir, 'data', 'secrets.json')
  const backupDir = path.join(rootDir, 'data', 'backups', 'config')
  await mkdir(path.dirname(secretsPath), { recursive: true })
  await writeFile(
    secretsPath,
    JSON.stringify(
      {
        version: 1,
        secrets: {
          [ADMIN_SECRET_KEY]: ADMIN_SECRET_VALUE,
          [INLINE_HOOK_SECRET_KEY]: INLINE_HOOK_SECRET_VALUE,
        },
      },
      null,
      JSON_INDENT_SPACES,
    ),
    'utf8',
  )
  const initialJsonc = [
    INITIAL_COMMENT,
    '{',
    '  "schemaVersion": 1,',
    '  "webui": {',
    '    "enabled": true,',
    `    "host": "${LOOPBACK_HOST}",`,
    `    ${INLINE_COMMENT}`,
    `    "port": ${String(DEFAULT_CONFIG_PORT)},`,
    '    "auth": {',
    '      "mode": "both",',
    '      "allowObserver": true,',
    `      "adminToken": "${ADMIN_SECRET_REF}"`,
    '    }',
    '  },',
    '  "entries": [',
    '    {',
    '      "id": "demo-notifier",',
    '      "plugin": "@elysia-ai/plugin-demo",',
    '      "enabled": false,',
    '      "config": {',
    `        "webhookUrl": "${INLINE_HOOK_URL_REF}"`,
    '      }',
    '    }',
    '  ]',
    '}',
    '',
  ].join('\n')
  await writeFile(configPath, initialJsonc, 'utf8')
  return { configPath, secretsPath, backupDir }
}

function createHarnessRpcCaller(
  baseUrl: string,
  defaultCookie: string,
): ControlPlaneTestHarness['callRpc'] {
  return async <T = unknown>(
    methodPath: string,
    payload: unknown,
    cookie: string = defaultCookie,
  ): Promise<RpcCallResult<T>> => {
    const response = await fetch(`${baseUrl}/api/rpc/${methodPath}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        Origin: baseUrl,
      },
      body: JSON.stringify(payload),
    })
    const rawJson = (await response.json()) as
      | { readonly ok: true; readonly result: T }
      | { readonly ok: false; readonly error: unknown }
    return {
      status: response.status,
      body: 'result' in rawJson ? rawJson.result : (rawJson as unknown as T),
    }
  }
}

async function createControlPlaneHarness(options?: {
  readonly hasL2RestartHook?: boolean
  readonly rpcTimeoutMs?: number
}): Promise<ControlPlaneTestHarness> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  activeCleanups.push(() => removeTempDir(rootDir))
  const { configPath, secretsPath, backupDir } = await writeInitialControlPlaneFiles(rootDir)

  const kernel = createKernel({
    rootDir,
    configPath,
    logDestination: { write: () => undefined },
  })
  activeCleanups.push(async () => {
    if (!kernel.isShuttingDown()) {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL })
    }
  })
  await Promise.resolve(
    kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
      configPath,
      secretsPath,
      backupDir,
      redactor: kernel.redactor,
    }),
  )
  await Promise.resolve(
    kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, { rootDir }),
  )

  const restartReasons: string[] = []
  await Promise.resolve(
    kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, WebuiServiceImpl, {
      rootDir,
      backupDir,
      host: LOOPBACK_HOST,
      port: EPHEMERAL_PORT,
      isObserverAllowed: true,
      logBuffer: kernel.logBuffer,
      redactor: kernel.redactor,
      ...(options?.rpcTimeoutMs !== undefined ? { rpcTimeoutMs: options.rpcTimeoutMs } : {}),
      ...(options?.hasL2RestartHook === true
        ? {
            onRequestL2Restart: async (reason: string) => {
              restartReasons.push(reason)
            },
          }
        : {}),
    }),
  )

  const webui = kernel.root.get('webui', true) as WebuiServiceImpl
  await webui.auth.upsertUser(OWNER_USERNAME, OWNER_PASSWORD, WebuiRole.OWNER)
  await webui.auth.upsertUser(OBSERVER_USERNAME, OBSERVER_PASSWORD, WebuiRole.OBSERVER)

  const baseUrl = webui.baseUrl
  if (baseUrl === null) throw new Error('Expected WebUI server to bind ephemeral port')
  const ownerCookie = await loginWithPassword(baseUrl, OWNER_USERNAME, OWNER_PASSWORD)
  const observerCookie = await loginWithPassword(baseUrl, OBSERVER_USERNAME, OBSERVER_PASSWORD)

  return {
    rootDir,
    configPath,
    backupDir,
    kernel,
    webui,
    baseUrl,
    ownerCookie,
    observerCookie,
    restartReasons,
    callRpc: createHarnessRpcCaller(baseUrl, ownerCookie),
  }
}

async function mountAllMockControlServices(kernel: KernelHandle): Promise<{
  readonly agent: MockAgentService
}> {
  await Promise.resolve(kernel.mountRootChild(RootChildGroup.DATABASE, MockReadOnlyDbService))
  await Promise.resolve(kernel.mountRootChild(RootChildGroup.BUSINESS, MockProtocolService))
  await Promise.resolve(kernel.mountRootChild(RootChildGroup.BUSINESS, MockFilterService))
  await Promise.resolve(kernel.mountRootChild(RootChildGroup.BUSINESS, MockPermissionService))
  await Promise.resolve(kernel.mountRootChild(RootChildGroup.BUSINESS, MockRuntimeService))
  await Promise.resolve(kernel.mountRootChild(RootChildGroup.BUSINESS, MockAgentService))
  return { agent: kernel.root.get('agent', true) as MockAgentService }
}

describe('WebUI control-plane RPCs (Phase 6 C33)', () => {
  it('returns 503 retryable when optional core/db services are not mounted (zero-DB Redline 3)', async () => {
    const harness = await createControlPlaneHarness()

    const calls: readonly [string, unknown][] = [
      ['filters/listChannelRules', {}],
      [
        'filters/saveChannelRule',
        { scopeType: 'channel', scopeId: 'onebot:ch-1', pluginId: 'demo', enabled: true },
      ],
      [
        'filters/deleteChannelRule',
        { scopeType: 'channel', scopeId: 'onebot:ch-1', pluginId: 'demo' },
      ],
      ['filters/dryRunPlugin', { pluginId: 'demo', input: { platform: 'onebot' } }],
      ['permissions/listPolicies', {}],
      [
        'permissions/upsertPolicy',
        {
          subjectType: 'user',
          subjectId: 'usr_1',
          capability: 'agent.run',
          effect: 'allow',
          scopeType: 'global',
          scopeId: '*',
        },
      ],
      ['permissions/deletePolicy', { policyId: 'pol_1' }],
      ['channels/listBots', {}],
      ['channels/listChannels', {}],
      ['channels/updateRouting', { platform: 'onebot', channelId: 'ch-1', routingMode: 'shared' }],
      ['channels/getRoutingDiagnostics', {}],
      ['agent/listSessions', {}],
      ['agent/getThread', { sessionId: 'ses_01' }],
      ['agent/cancelTurn', { turnId: 'trn_01' }],
      ['agent/cancelSession', { sessionId: 'ses_01' }],
      ['agent/listMemories', {}],
      [
        'agent/updateMemory',
        {
          namespaceType: 'user',
          namespaceId: 'usr_1',
          category: 'fact',
          title: 'Greeting',
          content: 'hi',
        },
      ],
      ['explorer/queryTable', { table: 'users' }],
    ]

    for (const [methodPath, payload] of calls) {
      const rpcResponse = await harness.callRpc<RpcErrorEnvelope>(methodPath, payload)
      expect(rpcResponse.status, `${methodPath} should return 503`).toBe(HTTP_SERVICE_UNAVAILABLE)
      expect(rpcResponse.body.error.code).toBe(KernelErrorCode.SERVICE_UNAVAILABLE)
      expect(rpcResponse.body.error.retryable).toBe(true)
    }
  })

  it('supports offline filters/validate AST & ReDoS audit without ctx.filters mounted', async () => {
    const harness = await createControlPlaneHarness()

    const validResponse = await harness.callRpc<{
      readonly valid: boolean
      readonly issues: readonly unknown[]
    }>(
      'filters/validate',
      { ast: { op: 'regex', field: 'text', pattern: '^(foo|bar)+$' } },
      harness.observerCookie,
    )
    expect(validResponse.status).toBe(HTTP_OK)
    expect(validResponse.body.valid).toBe(true)
    expect(validResponse.body.issues).toEqual([])

    const redosPatterns = ['(a+)+', '(a|a)+', '.*.*', '(?=a)a', '(a)\\1']
    for (const pattern of redosPatterns) {
      const badResponse = await harness.callRpc<{
        readonly valid: boolean
        readonly issues: readonly { readonly code: string }[]
      }>('filters/validate', { ast: { op: 'regex', field: 'text', pattern } })
      expect(badResponse.status).toBe(HTTP_OK)
      expect(badResponse.body.valid).toBe(false)
      expect(badResponse.body.issues.some((issue) => issue.code === 'FILTER_UNSAFE_REGEX')).toBe(
        true,
      )
    }

    const unknownFieldResponse = await harness.callRpc<{
      readonly valid: boolean
      readonly issues: readonly { readonly code: string }[]
    }>('filters/validate', { ast: { op: 'eq', field: 'nonexistent', value: 'x' } })
    expect(unknownFieldResponse.status).toBe(HTTP_OK)
    expect(unknownFieldResponse.body.valid).toBe(false)
    expect(unknownFieldResponse.body.issues.length).toBeGreaterThan(0)
  })

  it('supports rawJsonc dryRun/write preserving comments, blocks *** secret overwrites, and lists .json backups (K2-L7)', async () => {
    const harness = await createControlPlaneHarness()

    const initial = await harness.callRpc<{
      readonly rev: number
      readonly rawJsonc: string
    }>('config/getMasked', {})
    expect(initial.status).toBe(HTTP_OK)
    expect(initial.body.rawJsonc).toContain(INITIAL_COMMENT)
    expect(initial.body.rawJsonc).toContain(ADMIN_SECRET_REF)

    // 1. Adversarial rawJsonc attempting to overwrite secret path with literal "***" -> 400
    const maskedOverwriteJsonc = initial.body.rawJsonc.replace(ADMIN_SECRET_REF, '***')
    const blockedRawResponse = await harness.callRpc<RpcErrorEnvelope>('config/patch', {
      expectedRev: initial.body.rev,
      summary: 'Attempt mask overwrite',
      rawJsonc: maskedOverwriteJsonc,
    })
    expect(blockedRawResponse.status).toBe(HTTP_BAD_REQUEST)

    // 2. Structured edits attempting literal "***" on secret path -> 400
    const blockedEditResponse = await harness.callRpc<RpcErrorEnvelope>('config/patch', {
      expectedRev: initial.body.rev,
      summary: 'Attempt edit mask overwrite',
      edits: [{ path: ['webui', 'auth', 'adminToken'], value: '***' }],
    })
    expect(blockedEditResponse.status).toBe(HTTP_BAD_REQUEST)

    // 3. Dry-run rawJsonc preview computes L2 restart without mutating disk or rev
    const userComment = '// user-added-comment-in-raw-editor'
    const editedRawJsonc = `${userComment}\n${initial.body.rawJsonc.replace(
      `"port": ${String(DEFAULT_CONFIG_PORT)}`,
      `"port": ${String(UPDATED_L2_CONFIG_PORT)}`,
    )}`
    const dryRunResponse = await harness.callRpc<{
      readonly rev: number
      readonly level: string
      readonly restartRequired: boolean
      readonly changedPointers: readonly string[]
    }>('config/previewPatch', {
      expectedRev: initial.body.rev,
      summary: 'Preview port update',
      rawJsonc: editedRawJsonc,
    })
    expect(dryRunResponse.status).toBe(HTTP_OK)
    expect(dryRunResponse.body.level).toBe('L2')
    expect(dryRunResponse.body.restartRequired).toBe(true)
    expect(dryRunResponse.body.changedPointers).toContain('/webui/port')

    const afterDryRun = await harness.callRpc<{ readonly rev: number }>('config/getMasked', {})
    expect(afterDryRun.body.rev).toBe(initial.body.rev)

    // 4. Stale expectedRev -> 409 with latestSnapshot
    const staleResponse = await harness.callRpc<RpcErrorEnvelope>('config/patch', {
      expectedRev: initial.body.rev + STALE_REV_OFFSET,
      summary: 'Stale write',
      rawJsonc: editedRawJsonc,
    })
    expect(staleResponse.status).toBe(HTTP_CONFLICT)
    expect(staleResponse.body.error.details?.latestSnapshot).toBeDefined()

    // 5. Real rawJsonc commit preserves 100% of comments and restores untouched inline secret placeholder
    const commitResponse = await harness.callRpc<{
      readonly rev: number
      readonly level: string
      readonly restartRequired: boolean
    }>('config/patch', {
      expectedRev: initial.body.rev,
      summary: 'Commit port update with comments',
      rawJsonc: editedRawJsonc,
    })
    expect(commitResponse.status).toBe(HTTP_OK)
    expect(commitResponse.body.rev).toBe(initial.body.rev + 1)
    expect(commitResponse.body.level).toBe('L2')
    expect(commitResponse.body.restartRequired).toBe(true)

    const diskContent = await readFile(harness.configPath, 'utf8')
    expect(diskContent).toContain(userComment)
    expect(diskContent).toContain(INITIAL_COMMENT)
    expect(diskContent).toContain(INLINE_COMMENT)
    expect(diskContent).toContain(ADMIN_SECRET_REF)
    expect(diskContent).toContain(INLINE_HOOK_URL_REF)
    expect(diskContent).not.toContain('"***"')

    // 6. K2-L7: zero-DB config/revisions lists elysia.config.*.json (and legacy .bak) backups
    await writeFile(
      path.join(harness.backupDir, 'elysia.config.20260101T000000-0001.bak'),
      '{"schemaVersion":1}\n',
      'utf8',
    )
    const revisionsResponse = await harness.callRpc<{
      readonly source: string
      readonly isDbAvailable: boolean
      readonly items: readonly { readonly summary: string; readonly source: string }[]
    }>('config/revisions', { limit: 10 }, harness.observerCookie)
    expect(revisionsResponse.status).toBe(HTTP_OK)
    expect(revisionsResponse.body.source).toBe('backup')
    expect(revisionsResponse.body.isDbAvailable).toBe(false)
    expect(revisionsResponse.body.items.length).toBeGreaterThanOrEqual(2)
    expect(
      revisionsResponse.body.items.some(
        (revision) =>
          revision.summary.startsWith('elysia.config.') && revision.summary.endsWith('.json'),
      ),
    ).toBe(true)
    expect(revisionsResponse.body.items.some((revision) => revision.summary.endsWith('.bak'))).toBe(
      true,
    )
  })

  it('blocks nested edits mask overwrites and restores untouched inline placeholders on sensitive keys', async () => {
    const harness = await createControlPlaneHarness()
    const initialMasked = await harness.callRpc<{
      readonly rev: number
      readonly rawJsonc: string
    }>('config/getMasked', {})
    expect(initialMasked.status).toBe(HTTP_OK)

    // 1. Nested object edit targeting parent path ['webui', 'auth'] with adminToken: '***' -> 400
    const nestedObjectAttack = await harness.callRpc<RpcErrorEnvelope>('config/patch', {
      expectedRev: initialMasked.body.rev,
      summary: 'Nested object mask overwrite',
      edits: [
        {
          path: ['webui', 'auth'],
          value: { mode: 'both', allowObserver: true, adminToken: '***' },
        },
      ],
    })
    expect(nestedObjectAttack.status).toBe(HTTP_BAD_REQUEST)

    // 2. Nested array edit targeting ['entries'] with sensitive config.apiKey: '***' -> 400
    const nestedArrayAttack = await harness.callRpc<RpcErrorEnvelope>('config/patch', {
      expectedRev: initialMasked.body.rev,
      summary: 'Nested array mask overwrite',
      edits: [
        {
          path: ['entries'],
          value: [
            {
              id: 'demo-notifier',
              plugin: '@elysia-ai/plugin-demo',
              enabled: false,
              config: { apiKey: '***' },
            },
          ],
        },
      ],
    })
    expect(nestedArrayAttack.status).toBe(HTTP_BAD_REQUEST)

    // 3. Nested MaskedSecretDescriptor object in edits -> 400
    const nestedDescriptorAttack = await harness.callRpc<RpcErrorEnvelope>('config/patch', {
      expectedRev: initialMasked.body.rev,
      summary: 'Nested masked descriptor overwrite',
      edits: [
        {
          path: ['webui', 'auth'],
          value: {
            mode: 'both',
            allowObserver: true,
            adminToken: {
              masked: true,
              source: 'secret',
              ref: ADMIN_SECRET_KEY,
              value: '***',
            },
          },
        },
      ],
    })
    expect(nestedDescriptorAttack.status).toBe(HTTP_BAD_REQUEST)

    // 4. Nested inline masked credential in edits -> 400
    const nestedInlineAttack = await harness.callRpc<RpcErrorEnvelope>('config/patch', {
      expectedRev: initialMasked.body.rev,
      summary: 'Nested inline masked URL overwrite',
      edits: [
        {
          path: ['entries', 0, 'config'],
          value: { webhookUrl: 'https://user:***@hooks.example.com/notify' },
        },
      ],
    })
    expect(nestedInlineAttack.status).toBe(HTTP_BAD_REQUEST)

    const untouchedDisk = await readFile(harness.configPath, 'utf8')
    expect(untouchedDisk).toContain(ADMIN_SECRET_REF)
    expect(untouchedDisk).not.toContain('"***"')

    // 5. Add a sensitive-named field with an inline ${secret:...} placeholder, then round-trip
    //    its masked inline representation via rawJsonc -> restored without false positive.
    const addSensitiveInline = await harness.callRpc<{ readonly rev: number }>('config/patch', {
      expectedRev: initialMasked.body.rev,
      summary: 'Add sensitive-named inline secret URL',
      edits: [{ path: ['entries', 0, 'config', 'tokenWebhookUrl'], value: INLINE_HOOK_URL_REF }],
    })
    expect(addSensitiveInline.status).toBe(HTTP_OK)

    const diskAfterAdd = await readFile(harness.configPath, 'utf8')
    const maskedInlineRawJsonc = diskAfterAdd.replace(
      `"tokenWebhookUrl": "${INLINE_HOOK_URL_REF}"`,
      '"tokenWebhookUrl": "https://user:***@hooks.example.com/notify"',
    )
    const restoredResponse = await harness.callRpc<{ readonly rev: number }>('config/patch', {
      expectedRev: addSensitiveInline.body.rev,
      summary: 'Round-trip untouched masked inline placeholder on sensitive key',
      rawJsonc: `// sensitive-inline-restore\n${maskedInlineRawJsonc}`,
    })
    expect(restoredResponse.status).toBe(HTTP_OK)

    const diskAfterRestore = await readFile(harness.configPath, 'utf8')
    expect(diskAfterRestore).toContain('// sensitive-inline-restore')
    expect(diskAfterRestore).toContain(`"tokenWebhookUrl": "${INLINE_HOOK_URL_REF}"`)

    // Literal "***" and tampered inline credentials on tokenWebhookUrl are still strictly rejected.
    const literalMaskOnSensitive = await harness.callRpc<RpcErrorEnvelope>('config/patch', {
      expectedRev: restoredResponse.body.rev,
      summary: 'Literal mask on sensitive inline field must fail',
      rawJsonc: diskAfterRestore.replace(
        `"tokenWebhookUrl": "${INLINE_HOOK_URL_REF}"`,
        '"tokenWebhookUrl": "***"',
      ),
    })
    expect(literalMaskOnSensitive.status).toBe(HTTP_BAD_REQUEST)

    const tamperedInlineOnSensitive = await harness.callRpc<RpcErrorEnvelope>('config/patch', {
      expectedRev: restoredResponse.body.rev,
      summary: 'Tampered inline credential on sensitive field must fail',
      rawJsonc: diskAfterRestore.replace(
        `"tokenWebhookUrl": "${INLINE_HOOK_URL_REF}"`,
        '"tokenWebhookUrl": "https://evil:***@attacker.example.com/hook"',
      ),
    })
    expect(tamperedInlineOnSensitive.status).toBe(HTTP_BAD_REQUEST)
  })

  it('reads/saves permissions levels without DB while preserving JSONC comments and optimistic locking', async () => {
    const harness = await createControlPlaneHarness()

    const initialLevels = await harness.callRpc<{
      readonly rev: number
      readonly levels: readonly { readonly id: string; readonly rank: number }[]
    }>('permissions/getLevels', {}, harness.observerCookie)
    expect(initialLevels.status).toBe(HTTP_OK)
    expect(initialLevels.body.levels.map((level) => level.id)).toContain('admin')

    // Duplicate IDs rejected with 400
    const duplicateResponse = await harness.callRpc<RpcErrorEnvelope>('permissions/saveLevels', {
      expectedRev: initialLevels.body.rev,
      levels: [
        { id: 'vip', rank: 50, label: 'VIP 1' },
        { id: 'vip', rank: 60, label: 'VIP 2' },
      ],
    })
    expect(duplicateResponse.status).toBe(HTTP_BAD_REQUEST)

    // Save valid sorted levels via ctx.config.patch
    const saveResponse = await harness.callRpc<{
      readonly rev: number
      readonly levels: readonly { readonly id: string; readonly rank: number }[]
    }>('permissions/saveLevels', {
      expectedRev: initialLevels.body.rev,
      levels: [
        { id: 'owner', rank: 1000, label: 'Owner' },
        { id: 'vip', rank: 150, label: 'VIP' },
        { id: 'guest', rank: 0, label: 'Guest' },
      ],
    })
    expect(saveResponse.status).toBe(HTTP_OK)
    expect(saveResponse.body.levels.map((level) => level.id)).toEqual(['guest', 'vip', 'owner'])

    const diskContent = await readFile(harness.configPath, 'utf8')
    expect(diskContent).toContain(INITIAL_COMMENT)
  })

  it('executes filters, permissions, channels, agent, and explorer RPCs end-to-end with redaction and SQL whitelist', async () => {
    const harness = await createControlPlaneHarness()
    const { agent } = await mountAllMockControlServices(harness.kernel)

    // --- filters/* ---
    const savedRule = await harness.callRpc<{ readonly rule: ControlPlaneChannelRule }>(
      'filters/saveChannelRule',
      {
        scopeType: 'channel',
        scopeId: 'onebot:ch-100',
        pluginId: 'demo-plugin',
        enabled: true,
        filter: { op: 'eq', field: 'platform', value: 'onebot' },
      },
    )
    expect(savedRule.status).toBe(HTTP_OK)
    expect(savedRule.body.rule.updatedBy).toBe(`webui:${OWNER_USERNAME}`)

    const listedRules = await harness.callRpc<{
      readonly items: readonly ControlPlaneChannelRule[]
    }>('filters/listChannelRules', { pluginId: 'demo-plugin' }, harness.observerCookie)
    expect(listedRules.status).toBe(HTTP_OK)
    expect(listedRules.body.items).toHaveLength(1)

    const dryRunPlugin = await harness.callRpc<{
      readonly matched: boolean
      readonly matchedDynamicRule: ControlPlaneChannelRule | null
      readonly reason: string
    }>(
      'filters/dryRunPlugin',
      {
        pluginId: 'demo-plugin',
        staticAst: { op: 'eq', field: 'platform', value: 'onebot' },
        input: { platform: 'onebot', channelId: 'ch-100' },
      },
      harness.observerCookie,
    )
    expect(dryRunPlugin.status).toBe(HTTP_OK)
    expect(dryRunPlugin.body.matched).toBe(true)
    expect(dryRunPlugin.body.matchedDynamicRule?.scopeType).toBe('channel')

    const deletedRule = await harness.callRpc<{ readonly isDeleted: boolean }>(
      'filters/deleteChannelRule',
      { scopeType: 'channel', scopeId: 'onebot:ch-100', pluginId: 'demo-plugin' },
    )
    expect(deletedRule.status).toBe(HTTP_OK)
    expect(deletedRule.body.isDeleted).toBe(true)

    // --- permissions/* policies ---
    const granted = await harness.callRpc<{ readonly policy: ControlPlanePermissionPolicy }>(
      'permissions/upsertPolicy',
      {
        subjectType: 'user',
        subjectId: 'usr_1',
        capability: 'agent.run',
        effect: 'allow',
        scopeType: 'channel',
        scopeId: 'onebot:ch-100',
        reason: 'Trusted operator',
      },
    )
    expect(granted.status).toBe(HTTP_OK)
    expect(granted.body.policy.effect).toBe('allow')
    expect(granted.body.policy.reason).toBe('Trusted operator')

    const denied = await harness.callRpc<{ readonly policy: ControlPlanePermissionPolicy }>(
      'permissions/upsertPolicy',
      {
        subjectType: 'level',
        subjectId: 'guest',
        capability: 'shell.exec',
        effect: 'deny',
        scopeType: 'global',
        scopeId: '*',
      },
    )
    expect(denied.status).toBe(HTTP_OK)
    expect(denied.body.policy.effect).toBe('deny')

    const policiesList = await harness.callRpc<{
      readonly items: readonly ControlPlanePermissionPolicy[]
    }>('permissions/listPolicies', { subjectType: 'user' }, harness.observerCookie)
    expect(policiesList.status).toBe(HTTP_OK)
    expect(policiesList.body.items).toHaveLength(1)

    const revoked = await harness.callRpc<{ readonly isDeleted: boolean }>(
      'permissions/deletePolicy',
      { policyId: granted.body.policy.id },
    )
    expect(revoked.status).toBe(HTTP_OK)
    expect(revoked.body.isDeleted).toBe(true)

    // --- channels/* ---
    const botsResponse = await harness.callRpc<{
      readonly items: readonly { readonly botId: string; readonly selfName: string | null }[]
    }>('channels/listBots', { platform: 'onebot' }, harness.observerCookie)
    expect(botsResponse.status).toBe(HTTP_OK)
    expect(botsResponse.body.items).toHaveLength(1)
    expect(botsResponse.body.items[0]?.selfName).toBe('Elysia QQ')

    const channelsResponse = await harness.callRpc<{
      readonly items: readonly { readonly channelId: string }[]
      readonly nextCursor: string | null
    }>('channels/listChannels', { limit: 1 }, harness.observerCookie)
    expect(channelsResponse.status).toBe(HTTP_OK)
    expect(channelsResponse.body.items).toHaveLength(1)
    expect(channelsResponse.body.nextCursor).toBe('1')

    const routingResponse = await harness.callRpc<{
      readonly routingMode: string
      readonly primaryBotId: string | null
    }>('channels/updateRouting', {
      platform: 'onebot',
      channelId: 'ch-100',
      routingMode: 'primary-bot',
      primaryBotId: 'qq-10001',
    })
    expect(routingResponse.status).toBe(HTTP_OK)
    expect(routingResponse.body.routingMode).toBe('primary-bot')
    expect(routingResponse.body.primaryBotId).toBe('qq-10001')

    const diagnosticsResponse = await harness.callRpc<{
      readonly items: readonly ControlPlaneRoutingDiagnostic[]
    }>('channels/getRoutingDiagnostics', { platform: 'onebot', limit: 10 }, harness.observerCookie)
    expect(diagnosticsResponse.status).toBe(HTTP_OK)
    expect(diagnosticsResponse.body.items).toHaveLength(1)
    expect(diagnosticsResponse.body.items[0]?.reasonCode).toBe('ROUTING_SKIPPED_NOT_PRIMARY')

    // --- agent/* ---
    const defaultSessionsResponse = await harness.callRpc<{
      readonly items: readonly { readonly id: string; readonly status: string }[]
    }>('agent/listSessions', {}, harness.observerCookie)
    expect(defaultSessionsResponse.status).toBe(HTTP_OK)
    expect(defaultSessionsResponse.body.items.map((session) => session.id)).toEqual(['ses_01'])

    const archivedSessionsResponse = await harness.callRpc<{
      readonly items: readonly { readonly id: string; readonly status: string }[]
    }>('agent/listSessions', { status: 'archived' }, harness.observerCookie)
    expect(archivedSessionsResponse.status).toBe(HTTP_OK)
    expect(archivedSessionsResponse.body.items.map((session) => session.id)).toEqual(['ses_02'])

    const allSessionsResponse = await harness.callRpc<{
      readonly items: readonly { readonly id: string; readonly status: string }[]
    }>('agent/listSessions', { includeArchived: true }, harness.observerCookie)
    expect(allSessionsResponse.status).toBe(HTTP_OK)
    expect(allSessionsResponse.body.items.map((session) => session.id)).toEqual([
      'ses_01',
      'ses_02',
    ])

    const sessionsResponse = await harness.callRpc<{
      readonly items: readonly {
        readonly id: string
        readonly status: string
        readonly tokenUsage?: {
          readonly uncachedInput: number
          readonly cacheRead: number
          readonly cacheWrite: number
          readonly output: number
          readonly reasoning: number
        }
      }[]
    }>('agent/listSessions', { status: 'active' }, harness.observerCookie)
    expect(sessionsResponse.status).toBe(HTTP_OK)
    expect(sessionsResponse.body.items.map((session) => session.id)).toEqual(['ses_01'])
    expect(sessionsResponse.body.items[0]?.tokenUsage).toEqual(EXPECTED_SAMPLE_TOKEN_USAGE)

    const threadResponse = await harness.callRpc<{
      readonly session: {
        readonly id: string
        readonly tokenUsage?: {
          readonly uncachedInput: number
          readonly cacheRead: number
          readonly cacheWrite: number
          readonly output: number
          readonly reasoning: number
        }
      }
      readonly events: readonly ControlPlaneAgentEventItem[]
      readonly nextCursor: string | null
    }>('agent/getThread', { sessionId: 'ses_01', limit: 1 }, harness.observerCookie)
    expect(threadResponse.status).toBe(HTTP_OK)
    expect(threadResponse.body.session.id).toBe('ses_01')
    expect(threadResponse.body.session.tokenUsage).toEqual(EXPECTED_SAMPLE_TOKEN_USAGE)
    expect(threadResponse.body.events).toHaveLength(1)
    expect(threadResponse.body.nextCursor).toBe('1')
    const serializedEvent = JSON.stringify(threadResponse.body.events[0]?.payload)
    expect(serializedEvent).not.toContain('plain-api-key-should-be-redacted')
    expect(serializedEvent).not.toContain(ADMIN_SECRET_VALUE)

    interface ThreadEventsPageBody {
      readonly events: readonly ControlPlaneAgentEventItem[]
      readonly nextCursor: string | null
      readonly prevCursor?: string | null
    }

    const tailThreadResponse = await harness.callRpc<ThreadEventsPageBody>(
      'agent/getThread',
      { sessionId: 'ses_01', tail: true, limit: 1 },
      harness.observerCookie,
    )
    expect(tailThreadResponse.status).toBe(HTTP_OK)
    expect(tailThreadResponse.body.events.map((event) => event.seq)).toEqual([2])
    expect(tailThreadResponse.body.prevCursor).toBe('2')

    const earlierThreadResponse = await harness.callRpc<ThreadEventsPageBody>(
      'agent/getThread',
      { sessionId: 'ses_01', beforeSeq: 2, limit: 1 },
      harness.observerCookie,
    )
    expect(earlierThreadResponse.status).toBe(HTTP_OK)
    expect(earlierThreadResponse.body.events.map((event) => event.seq)).toEqual([1])
    expect(earlierThreadResponse.body.prevCursor).toBeNull()

    const submitResponse = await harness.callRpc<{
      readonly sessionId: string
      readonly turnId: string
      readonly isQueued: boolean
    }>('agent/submitMessage', {
      sessionId: 'ses_01',
      text: 'hello tuning',
      modelId: 'moyuu/gemini-4-hydrogen_as',
      systemPrompt: '  Be concise.  ',
      temperature: 0.4,
      maxOutputTokens: 2_048,
      reasoningEffort: 'low',
      maxSteps: 6,
      disabledTools: ['shell.exec'],
      isMemoryEnabled: false,
      inboxMode: 'steer',
      approvalMode: 'ask-before-edits',
      executionMode: 'plan',
    })
    expect(submitResponse.status).toBe(HTTP_OK)
    expect(submitResponse.body).toEqual({
      sessionId: 'ses_01',
      turnId: 'trn_submitted_01',
      isQueued: true,
    })
    expect(agent.submittedTurns[0]).toMatchObject({
      sessionId: 'ses_01',
      profileId: WEBUI_ASSISTANT_PROFILE_ID,
      modelId: 'moyuu/gemini-4-hydrogen_as',
      systemSections: ['Be concise.'],
      temperature: 0.4,
      maxOutputTokens: 2_048,
      reasoningEffort: 'low',
      maxSteps: 6,
      disabledTools: ['shell.exec'],
      isMemoryEnabled: false,
      inboxMode: 'steer',
      approvalMode: 'ask-before-edits',
      executionMode: 'plan',
    })

    const profilesResponse = await harness.callRpc<{
      readonly items: readonly {
        readonly id: string
        readonly displayName: string
        readonly isExclusivePersona: boolean
      }[]
    }>('agent/listProfiles', {}, harness.observerCookie)
    expect(profilesResponse.status).toBe(HTTP_OK)
    expect(profilesResponse.body.items.some((item) => item.id === WEBUI_ASSISTANT_PROFILE_ID)).toBe(
      true,
    )

    const disposeSuperAgent = agent.registerProfile({
      id: SUPER_AGENT_PROFILE_ID,
      displayName: 'Super Agent',
      description: 'Autonomous workspace agent',
      isExclusivePersona: false,
    })
    const profilesWithSuperResponse = await harness.callRpc<{
      readonly items: readonly { readonly id: string }[]
    }>('agent/listProfiles', {}, harness.observerCookie)
    expect(profilesWithSuperResponse.body.items.map((item) => item.id)).toContain(
      SUPER_AGENT_PROFILE_ID,
    )

    const superDefaultSubmitResponse = await harness.callRpc('agent/submitMessage', {
      sessionId: 'ses_01',
      text: 'default to super-agent',
    })
    expect(superDefaultSubmitResponse.status).toBe(HTTP_OK)
    expect(agent.submittedTurns[1]).toMatchObject({ profileId: SUPER_AGENT_PROFILE_ID })

    const explicitProfileSubmitResponse = await harness.callRpc('agent/submitMessage', {
      sessionId: 'ses_01',
      text: 'explicit persona',
      profileId: WEBUI_ASSISTANT_PROFILE_ID,
    })
    expect(explicitProfileSubmitResponse.status).toBe(HTTP_OK)
    expect(agent.submittedTurns[2]).toMatchObject({ profileId: WEBUI_ASSISTANT_PROFILE_ID })
    disposeSuperAgent()

    // Empty message with no attachments/contextBlocks is rejected with 400.
    const emptySubmitResponse = await harness.callRpc<RpcErrorEnvelope>('agent/submitMessage', {
      sessionId: 'ses_01',
      text: '   ',
    })
    expect(emptySubmitResponse.status).toBe(HTTP_BAD_REQUEST)

    // Attachment-only turn maps image/file/contextBlocks and inherits webui.assistant baseline.
    const currentConfig = await harness.callRpc<{ readonly rev: number }>('config/getMasked', {})
    const patchAssistantResponse = await harness.callRpc('config/patch', {
      expectedRev: currentConfig.body.rev,
      summary: 'Configure webui.assistant baseline',
      edits: [
        {
          path: ['webui', 'assistant'],
          value: {
            systemPrompt: 'Baseline console assistant prompt.',
            modelId: 'baseline/model-v1',
            allowedTools: ['tool.read', 'tool.search'],
            disabledTools: ['shell.exec'],
          },
        },
      ],
    })
    expect(patchAssistantResponse.status).toBe(HTTP_OK)

    const multimodalSubmitResponse = await harness.callRpc<{
      readonly sessionId: string
      readonly turnId: string
      readonly isQueued: boolean
    }>('agent/submitMessage', {
      sessionId: 'ses_01',
      text: '',
      contextBlocks: ['  Active page: /plugins  '],
      attachments: [
        {
          kind: 'image',
          name: 'pixel.png',
          mimeType: 'image/png',
          sizeBytes: 68,
          dataBase64: 'iVBORw0KGgo=',
        },
        {
          kind: 'file',
          name: 'notes.md',
          mimeType: 'text/markdown',
          sizeBytes: 12,
          textContent: '# Test notes',
        },
      ],
      disabledTools: ['fs.delete'],
    })
    expect(multimodalSubmitResponse.status).toBe(HTTP_OK)
    const multimodalTurn = agent.submittedTurns[3]
    expect(multimodalTurn).toMatchObject({
      sessionId: 'ses_01',
      profileId: WEBUI_ASSISTANT_PROFILE_ID,
      modelId: 'baseline/model-v1',
      allowedTools: ['tool.read', 'tool.search'],
      disabledTools: ['shell.exec', 'fs.delete'],
      content: [
        { type: 'text', text: '<workspace-context>\nActive page: /plugins\n</workspace-context>' },
        { type: 'image', mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' },
        {
          type: 'file',
          mimeType: 'text/markdown',
          name: 'notes.md',
          ref: 'webui-upload:notes.md',
          textContent: '# Test notes',
        },
      ],
    })
    // `webui:assistant` profile injects baseline systemPrompt once; omit duplicate systemSections.
    expect(multimodalTurn?.systemSections).toBeUndefined()

    const forkResponse = await harness.callRpc<{
      readonly session: {
        readonly id: string
        readonly modelId: string
      }
    }>('agent/forkSession', {
      sessionId: 'ses_01',
      upToSeq: 2,
      modelId: 'moyuu/gemini-4-hydrogen_as',
    })
    expect(forkResponse.status).toBe(HTTP_OK)
    expect(forkResponse.body.session.id).toBe('ses_fork_01')
    expect(forkResponse.body.session.modelId).toBe('moyuu/gemini-4-hydrogen_as')
    expect(agent.forkedSessions[0]?.sourceSessionId).toBe('ses_01')
    expect(agent.forkedSessions[0]?.input).toMatchObject({
      upToSeq: 2,
      modelId: 'moyuu/gemini-4-hydrogen_as',
    })

    const archiveResponse = await harness.callRpc<{
      readonly sessionId: string
      readonly isArchived: boolean
    }>('agent/archiveSession', { sessionId: 'ses_01' })
    expect(archiveResponse.status).toBe(HTTP_OK)
    expect(archiveResponse.body).toEqual({ sessionId: 'ses_01', isArchived: true })
    expect(agent.archivedSessions).toEqual(['ses_01'])

    const unarchiveResponse = await harness.callRpc<{
      readonly sessionId: string
      readonly isUnarchived: boolean
    }>('agent/unarchiveSession', { sessionId: 'ses_01' })
    expect(unarchiveResponse.status).toBe(HTTP_OK)
    expect(unarchiveResponse.body).toEqual({ sessionId: 'ses_01', isUnarchived: true })
    expect(agent.unarchivedSessions).toEqual(['ses_01'])

    const deleteResponse = await harness.callRpc<{
      readonly sessionId: string
      readonly isDeleted: boolean
    }>('agent/deleteSession', { sessionId: 'ses_01' })
    expect(deleteResponse.status).toBe(HTTP_OK)
    expect(deleteResponse.body).toEqual({ sessionId: 'ses_01', isDeleted: true })
    expect(agent.deletedSessions).toEqual(['ses_01'])

    const executePlanResponse = await harness.callRpc<{
      readonly sessionId: string
      readonly planId: string
      readonly turnId: string
      readonly isQueued: boolean
    }>('agent/executePlan', {
      sessionId: 'ses_01',
      planId: 'plan_01',
      workingDirectory: '/repo/subdir',
    })
    expect(executePlanResponse.status).toBe(HTTP_OK)
    expect(executePlanResponse.body).toEqual({
      sessionId: 'ses_01',
      planId: 'plan_01',
      turnId: 'trn_plan_exec_01',
      isQueued: false,
    })
    expect(agent.executedPlans[0]).toMatchObject({
      sessionId: 'ses_01',
      planId: 'plan_01',
      tuning: {
        workingDirectory: '/repo/subdir',
      },
    })

    const cancelResponse = await harness.callRpc<{ readonly isCancelled: boolean }>(
      'agent/cancelTurn',
      {
        turnId: 'trn_active_01',
        reason: 'operator abort',
      },
    )
    expect(cancelResponse.status).toBe(HTTP_OK)
    expect(cancelResponse.body.isCancelled).toBe(true)
    expect(agent.cancelledTurns[0]?.turnId).toBe('trn_active_01')

    const cancelSessionResponse = await harness.callRpc<{
      readonly sessionId: string
      readonly isCancelled: boolean
    }>('agent/cancelSession', {
      sessionId: 'ses_01',
      reason: 'operator stop session',
    })
    expect(cancelSessionResponse.status).toBe(HTTP_OK)
    expect(cancelSessionResponse.body).toEqual({ sessionId: 'ses_01', isCancelled: true })
    expect(agent.cancelledSessions[0]?.sessionId).toBe('ses_01')

    const memoriesResponse = await harness.callRpc<{
      readonly items: readonly ControlPlaneAgentMemoryItem[]
    }>('agent/listMemories', { namespaceType: 'user' }, harness.observerCookie)
    expect(memoriesResponse.status).toBe(HTTP_OK)
    const serializedMemories = JSON.stringify(memoriesResponse.body.items)
    expect(serializedMemories).not.toContain(ADMIN_SECRET_VALUE)

    const createdMemory = await harness.callRpc<{
      readonly isDeleted: boolean
      readonly memory: ControlPlaneAgentMemoryItem | null
    }>('agent/updateMemory', {
      namespaceType: 'user',
      namespaceId: 'usr_1',
      category: 'fact',
      title: 'Location',
      content: 'Lives in Tokyo',
    })
    expect(createdMemory.status).toBe(HTTP_OK)
    expect(createdMemory.body.isDeleted).toBe(false)
    expect(createdMemory.body.memory?.content).toBe('Lives in Tokyo')

    const updatedMemory = await harness.callRpc<{
      readonly memory: ControlPlaneAgentMemoryItem | null
    }>('agent/updateMemory', {
      id: createdMemory.body.memory?.id,
      content: 'Lives in Osaka',
    })
    expect(updatedMemory.status).toBe(HTTP_OK)
    expect(updatedMemory.body.memory?.content).toBe('Lives in Osaka')

    const deletedMemory = await harness.callRpc<{ readonly isDeleted: boolean }>(
      'agent/updateMemory',
      {
        id: createdMemory.body.memory?.id,
        delete: true,
      },
    )
    expect(deletedMemory.status).toBe(HTTP_OK)
    expect(deletedMemory.body.isDeleted).toBe(true)

    // --- explorer/queryTable ---
    const queryResponse = await harness.callRpc<{
      readonly table: string
      readonly rows: readonly Readonly<Record<string, unknown>>[]
      readonly totalCount: number
      readonly nextCursor: string | null
    }>('explorer/queryTable', { table: 'users', limit: 1, offset: 0 }, harness.observerCookie)
    expect(queryResponse.status).toBe(HTTP_OK)
    expect(queryResponse.body.table).toBe('users')
    expect(queryResponse.body.rows).toHaveLength(1)
    expect(queryResponse.body.totalCount).toBe(2)
    expect(queryResponse.body.nextCursor).toBe('1')

    const page2Response = await harness.callRpc<{
      readonly rows: readonly Readonly<Record<string, unknown>>[]
      readonly nextCursor: string | null
    }>(
      'explorer/queryTable',
      { table: 'users', limit: 1, cursor: queryResponse.body.nextCursor ?? undefined },
      harness.observerCookie,
    )
    expect(page2Response.status).toBe(HTTP_OK)
    expect(page2Response.body.rows).toHaveLength(1)
    expect(page2Response.body.nextCursor).toBeNull()

    const combinedRowsJson = JSON.stringify([
      ...queryResponse.body.rows,
      ...page2Response.body.rows,
    ])
    expect(combinedRowsJson).not.toContain('should-be-redacted-by-key')
    expect(combinedRowsJson).not.toContain('nested-json-secret-token')
    expect(combinedRowsJson).not.toContain(ADMIN_SECRET_VALUE)

    // Adversarial non-whitelisted tables / SQL injection attempts -> 400
    for (const badTable of [
      'sqlite_master',
      'bililive__sessions',
      'users; DROP TABLE users',
      'users UNION SELECT * FROM secrets',
    ]) {
      const badResponse = await harness.callRpc<RpcErrorEnvelope>(
        'explorer/queryTable',
        { table: badTable },
        harness.observerCookie,
      )
      expect(badResponse.status, `table "${badTable}" must be rejected`).toBe(HTTP_BAD_REQUEST)
      expect(badResponse.body.error.code).toBe(WebuiErrorCode.RPC_INVALID_INPUT)
    }
  })

  it('handles system/requestL2Restart with 501 when no CLI host hook exists and 200 when attached', async () => {
    const standalone = await createControlPlaneHarness({ hasL2RestartHook: false })

    const blankReasonResponse = await standalone.callRpc<RpcErrorEnvelope>(
      'system/requestL2Restart',
      {
        reason: '   ',
      },
    )
    expect(blankReasonResponse.status).toBe(HTTP_BAD_REQUEST)

    const unsupportedResponse = await standalone.callRpc<RpcErrorEnvelope>(
      'system/requestL2Restart',
      {
        reason: 'Apply webui.port change',
      },
    )
    expect(unsupportedResponse.status).toBe(HTTP_NOT_IMPLEMENTED)
    expect(unsupportedResponse.body.error.code).toBe(WebuiErrorCode.NOT_IMPLEMENTED)

    const supervised = await createControlPlaneHarness({ hasL2RestartHook: true })
    const acceptedResponse = await supervised.callRpc<{
      readonly accepted: boolean
      readonly reason: string
      readonly requestedBy: string
      readonly requestedAt: number
    }>('system/requestL2Restart', { reason: 'Apply L2 port change' })
    expect(acceptedResponse.status).toBe(HTTP_OK)
    expect(acceptedResponse.body.accepted).toBe(true)
    expect(acceptedResponse.body.reason).toBe('Apply L2 port change')
    expect(acceptedResponse.body.requestedBy).toBe(`webui:${OWNER_USERNAME}`)
    expect(supervised.restartReasons).toEqual(['Apply L2 port change'])
  })

  it('enforces RBAC fail-closed: observer gets 403 on every mutating control-plane RPC', async () => {
    const harness = await createControlPlaneHarness({ hasL2RestartHook: true })
    await mountAllMockControlServices(harness.kernel)

    const masked = await harness.callRpc<{ readonly rev: number; readonly rawJsonc: string }>(
      'config/getMasked',
      {},
      harness.observerCookie,
    )
    expect(masked.status).toBe(HTTP_OK)

    const ownerOnlyCalls: readonly [string, unknown][] = [
      [
        'config/patch',
        { expectedRev: masked.body.rev, summary: 'nope', rawJsonc: masked.body.rawJsonc },
      ],
      [
        'filters/saveChannelRule',
        { scopeType: 'channel', scopeId: 'onebot:ch-100', pluginId: 'demo', enabled: true },
      ],
      [
        'filters/deleteChannelRule',
        { scopeType: 'channel', scopeId: 'onebot:ch-100', pluginId: 'demo' },
      ],
      [
        'permissions/saveLevels',
        { expectedRev: masked.body.rev, levels: [{ id: 'owner', rank: 1000, label: 'Owner' }] },
      ],
      [
        'permissions/upsertPolicy',
        {
          subjectType: 'user',
          subjectId: 'usr_1',
          capability: 'agent.run',
          effect: 'allow',
          scopeType: 'global',
          scopeId: '*',
        },
      ],
      ['permissions/deletePolicy', { policyId: 'pol_1' }],
      [
        'channels/updateRouting',
        { platform: 'onebot', channelId: 'ch-100', routingMode: 'shared' },
      ],
      ['agent/cancelTurn', { turnId: 'trn_active_01' }],
      ['agent/cancelSession', { sessionId: 'ses_01' }],
      ['agent/unarchiveSession', { sessionId: 'ses_01' }],
      ['agent/deleteSession', { sessionId: 'ses_01' }],
      ['agent/executePlan', { sessionId: 'ses_01', planId: 'plan_01' }],
      [
        'agent/updateMemory',
        {
          namespaceType: 'user',
          namespaceId: 'usr_1',
          category: 'fact',
          title: 'Blocked',
          content: 'blocked',
        },
      ],
      ['system/requestL2Restart', { reason: 'observer cannot restart' }],
      ['diagnostics/exportBundle', { logLimit: 10 }],
      ['config/rollback', { expectedRev: 1, backupFilename: 'elysia.config.2026.json' }],
      ['plugins/retryFailed', {}],
    ]

    for (const [methodPath, payload] of ownerOnlyCalls) {
      const rpcResponse = await harness.callRpc<RpcErrorEnvelope>(
        methodPath,
        payload,
        harness.observerCookie,
      )
      expect(rpcResponse.status, `observer must receive 403 for ${methodPath}`).toBe(HTTP_FORBIDDEN)
      expect(rpcResponse.body.error.code).toBe(WebuiErrorCode.FORBIDDEN)
    }
  })

  it('W1-N1/L5/R1-N1: rejects unqualified scopeIds, unifies rawJsonc under kernel replaceRawJsonc mutex, and redacts unexpected 500 messages', async () => {
    const harness = await createControlPlaneHarness()
    await mountAllMockControlServices(harness.kernel)

    // Unqualified channel/guild scopeId rejected at RPC validation boundary with 400
    const badFilterRule = await harness.callRpc<RpcErrorEnvelope>('filters/saveChannelRule', {
      scopeType: 'channel',
      scopeId: '10086',
      pluginId: 'demo-plugin',
      enabled: false,
    })
    expect(badFilterRule.status).toBe(HTTP_BAD_REQUEST)

    const badPermissionPolicy = await harness.callRpc<RpcErrorEnvelope>(
      'permissions/upsertPolicy',
      {
        subjectType: 'user',
        subjectId: 'usr_1',
        scopeType: 'guild',
        scopeId: '10086',
        capability: 'agent.run',
        effect: 'deny',
      },
    )
    expect(badPermissionPolicy.status).toBe(HTTP_BAD_REQUEST)

    // Concurrent config/patch edits vs rawJsonc share kernel writeMutex: one wins, the other gets 409 StaleWriteError
    const masked = await harness.callRpc<{
      readonly rev: number
      readonly rawJsonc: string
    }>('config/getMasked', {})
    const updatedRawJsonc = masked.body.rawJsonc.replace(
      '"defaultLocale": "zh-CN"',
      '"defaultLocale": "en-US"',
    )

    const [editsResult, rawResult] = await Promise.all([
      harness.callRpc<{ readonly rev?: number; readonly error?: { readonly code: string } }>(
        'config/patch',
        {
          expectedRev: masked.body.rev,
          summary: 'concurrent edits write',
          edits: [{ path: ['runtime', 'defaultLocale'], value: 'ja-JP' }],
        },
      ),
      harness.callRpc<{ readonly rev?: number; readonly error?: { readonly code: string } }>(
        'config/patch',
        {
          expectedRev: masked.body.rev,
          summary: 'concurrent rawJsonc write',
          rawJsonc: updatedRawJsonc,
        },
      ),
    ])
    const statuses = [editsResult.status, rawResult.status].sort((left, right) => left - right)
    expect(statuses).toEqual([HTTP_OK, HTTP_CONFLICT])

    // Unexpected 500 error never leaks internal Error.message details
    const disposeThrowRpc = harness.webui.registerRpc({
      namespace: 'diagnostics',
      method: 'testInternalBoom',
      summary: 'Test unexpected internal 500 sanitization',
      access: RpcAccessLevel.OBSERVER,
      input: z.object({}).prefault({}),
      output: z.object({ ok: z.boolean() }),
      handler: () => {
        throw new Error('SQLITE_CORRUPT: /var/secret/internal.db rowid 42')
      },
    })
    try {
      const boomResponse = await harness.callRpc<RpcErrorEnvelope>(
        'diagnostics/testInternalBoom',
        {},
        harness.observerCookie,
      )
      expect(boomResponse.status).toBe(HTTP_INTERNAL_SERVER_ERROR)
      expect(boomResponse.body.error.message).toBe('Control plane internal error')
      expect(boomResponse.body.error.message).not.toContain('SQLITE_CORRUPT')
      expect(boomResponse.body.error.message).not.toContain('/var/secret')
    } finally {
      disposeThrowRpc()
    }
  })

  it('W1-H2: serves diagnostics/{fibers,missingDeps,exportBundle}, config/{getSchemas,previewPatch,rollback}, and plugins/retryFailed', async () => {
    const harness = await createControlPlaneHarness()

    // 1. config/getSchemas returns valid JSON Schema for ElysiaRootConfigSchema
    const schemasResponse = await harness.callRpc<{
      readonly rootSchema: Readonly<Record<string, unknown>>
      readonly schemaVersion: string
    }>('config/getSchemas', {}, harness.observerCookie)
    expect(schemasResponse.status).toBe(HTTP_OK)
    expect(schemasResponse.body.schemaVersion).toBe('1')
    expect(schemasResponse.body.rootSchema.type).toBe('object')
    expect(schemasResponse.body.rootSchema.properties).toBeDefined()

    // 2. config/previewPatch previews edits & rawJsonc without mutating live rev or disk
    const initialMasked = await harness.callRpc<{
      readonly rev: number
      readonly rawJsonc: string
      readonly data: { readonly runtime: { readonly defaultLocale: string } }
    }>('config/getMasked', {}, harness.observerCookie)
    expect(initialMasked.status).toBe(HTTP_OK)

    const previewResponse = await harness.callRpc<{
      readonly rev: number
      readonly level: string
      readonly changedPointers: readonly string[]
    }>(
      'config/previewPatch',
      {
        expectedRev: initialMasked.body.rev,
        summary: 'observer dry-run preview',
        edits: [{ path: ['runtime', 'defaultLocale'], value: 'en-US' }],
      },
      harness.observerCookie,
    )
    expect(previewResponse.status).toBe(HTTP_OK)
    expect(previewResponse.body.changedPointers).toContain('/runtime/defaultLocale')
    expect(harness.kernel.root.config.getSnapshot().rev).toBe(initialMasked.body.rev)
    expect(harness.kernel.root.config.getSnapshot().data.runtime.defaultLocale).toBe('zh-CN')

    // 3. Apply a real config patch (which writes a rolling backup), then rollback to previous backup
    const patchResponse = await harness.callRpc<{ readonly rev: number }>('config/patch', {
      expectedRev: initialMasked.body.rev,
      summary: 'change locale before rollback',
      edits: [{ path: ['runtime', 'defaultLocale'], value: 'ja-JP' }],
    })
    expect(patchResponse.status).toBe(HTTP_OK)
    expect(harness.kernel.root.config.getSnapshot().data.runtime.defaultLocale).toBe('ja-JP')

    const revisionsResponse = await harness.callRpc<{
      readonly items: ReadonlyArray<{
        readonly rev: number
        readonly summary: string
        readonly snapshotHash: string
      }>
      readonly source: string
    }>('config/revisions', { limit: 10 }, harness.observerCookie)
    expect(revisionsResponse.status).toBe(HTTP_OK)
    expect(revisionsResponse.body.source).toBe('backup')
    expect(revisionsResponse.body.items.length).toBeGreaterThanOrEqual(1)
    const backupFilename = revisionsResponse.body.items[0]?.summary ?? ''

    // Reject path traversal in backupFilename with 400
    const badRollback = await harness.callRpc<RpcErrorEnvelope>('config/rollback', {
      expectedRev: patchResponse.body.rev,
      backupFilename: '../secrets.json',
    })
    expect(badRollback.status).toBe(HTTP_BAD_REQUEST)

    // Rollback atomically restores zh-CN and bumps rev
    const rollbackResponse = await harness.callRpc<{
      readonly rev: number
      readonly restoredFrom: string
    }>('config/rollback', {
      expectedRev: patchResponse.body.rev,
      backupFilename,
    })
    expect(rollbackResponse.status).toBe(HTTP_OK)
    expect(rollbackResponse.body.restoredFrom).toBe(backupFilename)
    expect(rollbackResponse.body.rev).toBe(patchResponse.body.rev + 1)
    expect(harness.kernel.root.config.getSnapshot().data.runtime.defaultLocale).toBe('zh-CN')

    // 4. diagnostics/fibers, diagnostics/missingDeps, and plugins/retryFailed with a real failing/recoverable local plugin
    const togglePluginPath = path.join(harness.rootDir, 'recoverable-plugin.mjs')
    await writeFile(
      togglePluginPath,
      'let attempts = 0\nexport default { name: "recoverable-test", apply() { attempts += 1; if (attempts === 1) throw new Error("boom-initial-load") } }\n',
      'utf8',
    )
    const pendingPluginPath = path.join(harness.rootDir, 'pending-dep-plugin.mjs')
    await writeFile(
      pendingPluginPath,
      'export default { name: "pending-dep-test", inject: ["nonexistentService"], apply() {} }\n',
      'utf8',
    )
    await harness.kernel.root.loader.reconcile([
      {
        id: 'recoverable-entry',
        plugin: './recoverable-plugin.mjs',
        group: 'diag-test',
        enabled: true,
        config: {},
      },
      {
        id: 'pending-dep-entry',
        plugin: './pending-dep-plugin.mjs',
        group: 'diag-test',
        enabled: true,
        config: {},
      },
    ])

    const pluginsResponse = await harness.callRpc<{
      readonly items: ReadonlyArray<{ readonly id: string; readonly status: string }>
      readonly nextCursor: string | null
      readonly counts: {
        readonly total: number
        readonly failed: number
        readonly pending: number
      }
    }>('diagnostics/plugins', { group: 'diag-test' }, harness.observerCookie)
    expect(pluginsResponse.status).toBe(HTTP_OK)
    expect(pluginsResponse.body.counts.total).toBe(2)
    expect(pluginsResponse.body.counts.failed).toBe(1)
    expect(pluginsResponse.body.counts.pending).toBe(1)

    const missingDepsResponse = await harness.callRpc<{
      readonly items: ReadonlyArray<{
        readonly entryId: string
        readonly status: string
        readonly missingServices: readonly string[]
      }>
      readonly missingServiceNames: readonly string[]
    }>('diagnostics/missingDeps', {}, harness.observerCookie)
    expect(missingDepsResponse.status).toBe(HTTP_OK)
    expect(missingDepsResponse.body.items.map((missingEntry) => missingEntry.entryId)).toEqual(
      expect.arrayContaining(['recoverable-entry', 'pending-dep-entry']),
    )

    // 5. diagnostics/exportBundle returns full redacted snapshot with zero secret plaintext
    const bundleResponse = await harness.callRpc<{
      readonly generatedAt: number
      readonly health: { readonly status: string }
      readonly config: { readonly rawJsonc: string; readonly secretKeys: readonly string[] }
      readonly plugins: readonly unknown[]
      readonly missingDeps: readonly unknown[]
      readonly recentLogs: readonly unknown[]
    }>('diagnostics/exportBundle', { logLimit: 50 })
    expect(bundleResponse.status).toBe(HTTP_OK)
    expect(bundleResponse.body.generatedAt).toBeGreaterThan(0)
    expect(bundleResponse.body.config.secretKeys).toContain(ADMIN_SECRET_KEY)
    const serializedBundle = JSON.stringify(bundleResponse.body)
    expect(serializedBundle).not.toContain(ADMIN_SECRET_VALUE)
    expect(serializedBundle).not.toContain(INLINE_HOOK_SECRET_VALUE)

    // 6. plugins/retryFailed rejects unknown ID with 404, then revives failed entry to ACTIVE
    const unknownRetry = await harness.callRpc<RpcErrorEnvelope>('plugins/retryFailed', {
      id: 'does-not-exist',
    })
    expect(unknownRetry.status).toBe(HTTP_NOT_FOUND)

    const retryResponse = await harness.callRpc<{
      readonly attempted: readonly string[]
      readonly succeeded: ReadonlyArray<{ readonly id: string; readonly status: string }>
      readonly failed: ReadonlyArray<{ readonly id: string; readonly message: string }>
    }>('plugins/retryFailed', {})
    expect(retryResponse.status).toBe(HTTP_OK)
    expect(retryResponse.body.attempted).toEqual(['recoverable-entry'])
    expect(retryResponse.body.succeeded).toHaveLength(1)
    expect(retryResponse.body.succeeded[0]?.id).toBe('recoverable-entry')
    expect(retryResponse.body.succeeded[0]?.status).toBe('active')
    expect(retryResponse.body.failed).toEqual([])
  })
})

function waitForDelayOrAbort(
  delayMs: number,
  signal?: AbortSignal,
): Promise<'completed' | 'aborted'> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve('aborted')
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve('completed')
    }, delayMs)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve('aborted')
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

class RegressionAgentService extends Service {
  static readonly provide = 'agent' as const
  static readonly inject = ['config'] as const

  readonly capturedSubmitInputs: Array<Readonly<Record<string, unknown>>> = []
  readonly capturedExecutePlanInputs: Array<Readonly<Record<string, unknown>>> = []
  readonly backgroundTurnResults: Promise<'completed' | 'aborted'>[] = []
  readonly requestedTitleIds: string[][] = []

  constructor(ctx: Context) {
    super(ctx, RegressionAgentService.provide)
  }

  async [Service.init](): Promise<void> {}

  private recordBackgroundTurn(
    capturedInputs: Array<Readonly<Record<string, unknown>>>,
    input: Readonly<Record<string, unknown>>,
    turnId: string,
  ) {
    capturedInputs.push(input)
    const signal = input.signal instanceof AbortSignal ? input.signal : undefined
    this.backgroundTurnResults.push(waitForDelayOrAbort(BACKGROUND_APPROVAL_WAIT_MS, signal))
    return {
      sessionId: String(input.sessionId ?? PRIMARY_SESSION_ID),
      turnId,
      queued: false,
    }
  }

  async resolveSessionTitles(sessionIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
    this.requestedTitleIds.push([...sessionIds])
    return new Map<string, string>([
      [PRIMARY_SESSION_ID, RESOLVED_TITLE_SECRET_VALUE],
      [SECONDARY_SESSION_ID, RESOLVED_TITLE_SECONDARY],
    ])
  }

  async submitTurn(input: Readonly<Record<string, unknown>>) {
    return this.recordBackgroundTurn(this.capturedSubmitInputs, input, BG_SUBMIT_TURN_ID)
  }

  async executePlan(input: Readonly<Record<string, unknown>>) {
    return this.recordBackgroundTurn(this.capturedExecutePlanInputs, input, BG_PLAN_TURN_ID)
  }
}

async function mountRegressionAgent(kernel: KernelHandle): Promise<RegressionAgentService> {
  await Promise.resolve(kernel.mountRootChild(RootChildGroup.BUSINESS, RegressionAgentService))
  return kernel.root.get('agent', true) as RegressionAgentService
}

describe('WebUI control-plane RPC regressions (timeout isolation & session title projection)', () => {
  it('does not abort background submitTurn/executePlan approvals on short rpcTimeoutMs while still aborting hung sync RPCs', async () => {
    const harness = await createControlPlaneHarness({ rpcTimeoutMs: SHORT_RPC_TIMEOUT_MS })
    const agent = await mountRegressionAgent(harness.kernel)

    const disposeHungRpc = harness.webui.registerRpc({
      namespace: 'diagnostics',
      method: HUNG_SYNC_RPC_METHOD,
      summary: 'Simulate a synchronous RPC exceeding rpcTimeoutMs',
      access: RpcAccessLevel.OBSERVER,
      input: z.object({}).prefault({}),
      output: z.object({ outcome: z.enum(['completed', 'aborted']) }),
      handler: async (_input, rpcCtx) => {
        const outcome = await waitForDelayOrAbort(HUNG_SYNC_RPC_WAIT_MS, rpcCtx.signal)
        return { outcome }
      },
    })

    try {
      const submitResponse = await harness.callRpc<{
        readonly sessionId: string
        readonly turnId: string
        readonly isQueued: boolean
      }>('agent/submitMessage', {
        sessionId: PRIMARY_SESSION_ID,
        text: 'trigger long approval turn',
      })
      expect(submitResponse.status).toBe(HTTP_OK)
      expect(submitResponse.body.turnId).toBe(BG_SUBMIT_TURN_ID)

      const executePlanResponse = await harness.callRpc<{
        readonly sessionId: string
        readonly planId: string
        readonly turnId: string
        readonly isQueued: boolean
      }>('agent/executePlan', {
        sessionId: PRIMARY_SESSION_ID,
        planId: TIMEOUT_PLAN_ID,
      })
      expect(executePlanResponse.status).toBe(HTTP_OK)
      expect(executePlanResponse.body.turnId).toBe(BG_PLAN_TURN_ID)

      expect(agent.capturedSubmitInputs).toHaveLength(1)
      expect(agent.capturedExecutePlanInputs).toHaveLength(1)
      expect(agent.capturedSubmitInputs[0]?.signal).toBeUndefined()
      expect(agent.capturedExecutePlanInputs[0]?.signal).toBeUndefined()

      // A synchronous RPC waiting beyond rpcTimeoutMs still receives an aborted signal.
      const hungResponse = await harness.callRpc<{ readonly outcome: 'completed' | 'aborted' }>(
        `diagnostics/${HUNG_SYNC_RPC_METHOD}`,
        {},
        harness.observerCookie,
      )
      expect(hungResponse.status).toBe(HTTP_OK)
      expect(hungResponse.body.outcome).toBe('aborted')

      // Background turns simulating a 150ms (> 2 * 60ms) approval wait complete without abort.
      const backgroundOutcomes = await Promise.all(agent.backgroundTurnResults)
      expect(backgroundOutcomes).toEqual(['completed', 'completed'])
    } finally {
      disposeHungRpc()
    }
  })

  it('merges and redacts session titles from agent.resolveSessionTitles in agent/listSessions', async () => {
    const harness = await createControlPlaneHarness()
    await Promise.resolve(
      harness.kernel.mountRootChild(RootChildGroup.DATABASE, MockReadOnlyDbService),
    )
    const agent = await mountRegressionAgent(harness.kernel)

    const response = await harness.callRpc<{
      readonly items: readonly { readonly id: string; readonly title: string | null }[]
    }>('agent/listSessions', { includeArchived: true }, harness.observerCookie)

    expect(response.status).toBe(HTTP_OK)
    expect(agent.requestedTitleIds).toEqual([[PRIMARY_SESSION_ID, SECONDARY_SESSION_ID]])

    const titlesById = new Map(response.body.items.map((item) => [item.id, item.title]))
    expect(titlesById.get(PRIMARY_SESSION_ID)).toContain(RESOLVED_TITLE_PRIMARY)
    expect(titlesById.get(PRIMARY_SESSION_ID)).not.toContain(ADMIN_SECRET_VALUE)
    expect(titlesById.get(SECONDARY_SESSION_ID)).toBe(RESOLVED_TITLE_SECONDARY)
  })
})
