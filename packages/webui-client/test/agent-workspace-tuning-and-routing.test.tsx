// @vitest-environment jsdom

import type {
  BuiltinRpcContractMap,
  BuiltinRpcKey,
  ControlPlaneAgentEventItem,
  ControlPlaneAgentSessionSummary,
  ControlPlaneApprovalItem,
  ControlPlaneLlmModelItem,
} from '@elysia-ai/webui/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../src/App.tsx'
import { StudioToaster } from '../src/components/ui/index.ts'
import { type ControlPlaneRpcClient, STUDIO_QUERY_KEYS } from '../src/lib/rpc-client.ts'
import { createStudioStore, useStudioStore } from '../src/lib/store.ts'
import {
  AGENT_TURN_DELTA_TOPIC,
  createControlPlaneWsClient,
  type WebSocketLike,
} from '../src/lib/ws-client.ts'
import { AgentWorkspacePage } from '../src/pages/AgentWorkspacePage.tsx'

const STALE_DEFAULT_MODEL = 'openai/gpt-4.1'
const MOYUU_HYDROGEN_MODEL = 'moyuu/gemini-4-hydrogen_as'
const MOYUU_HELIUM_MODEL = 'moyuu/gemini-helium_as'
const ACTIVE_SESSION_ID = 'sess-active-1'
const CREATED_SESSION_ID = 'sess-created-1'
const FORKED_SESSION_ID = 'sess-forked-2'
const NEW_TURN_ID = 'turn-new'
const FIXED_TIME_MS = 1_700_000_000_000
const APPROVAL_EXPIRY_OFFSET_MS = 60_000
const WS_OPEN_READY_STATE = 1
const TEST_WS_URL = 'ws://127.0.0.1:5140/api/ws'
const THREAD_PAGE_LIMIT = 100
const TAIL_FIRST_SEQ = 101
const TAIL_SECOND_SEQ = 102
const FIRST_SERVER_EPOCH = 'epoch-1'
const TEST_CLIENT_BUILD_HASH = 'hash-1'

const COMPANION_SESSION_ID = 'sess-companion-1'
const SAMPLE_SKILL_PATH = '/workspace/skills/daily-summary/SKILL.md'
const SAMPLE_PLUGIN_PACKAGE = '@elysia-ai/plugin-qq'
const SAMPLE_PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
const SAMPLE_PNG_BASE64 = 'iVBORw0KGgo='
const MODEL_SELECT_LABEL = '选择对话模型'
const COMPOSER_INPUT_LABEL = '对话输入框'
const SEND_BUTTON_LABEL = '发送'
const SESSION_SETTINGS_BTN_TEST_ID = 'agent-session-settings-btn'
const SESSION_SETTINGS_DRAWER_TEST_ID = 'agent-session-settings-drawer'
const WORKING_DIR_INPUT_TEST_ID = 'session-working-directory-input'
const SYSTEM_PROMPT_INPUT_TEST_ID = 'session-system-prompt-input'
const ARCHIVED_TOGGLE_TEST_ID = 'agent-archived-toggle'
const ARCHIVED_LIST_TEST_ID = 'agent-archived-list'
const ARCHIVED_BANNER_TEST_ID = 'agent-archived-readonly-banner'
const UNARCHIVE_BTN_TEST_ID = 'agent-unarchive-session-btn'
const DELETE_BTN_TEST_ID = 'agent-delete-session-btn'
const CONFIRM_DELETE_BTN_TEST_ID = 'agent-confirm-delete-session-btn'
const PLAN_DETAIL_PANE_TEST_ID = 'agent-plan-detail-pane'
const PLAN_PANE_EXECUTE_BTN_TEST_ID = 'plan-pane-execute-btn'
const PLAN_PANE_EXECUTED_BADGE_TEST_ID = 'plan-pane-executed-badge'
const PLAN_CARD_TEST_ID = 'agent-plan-card'
const PLAN_EXECUTED_BADGE_TEST_ID = 'agent-plan-executed-badge'
const COMPOSER_DOCK_TEST_ID = 'agent-composer-dock'
const COMPOSER_ATTACH_BTN_TEST_ID = 'agent-composer-attach-btn'
const COMPOSER_OPEN_TUNING_BTN_TEST_ID = 'composer-open-tuning-btn'
const COMPOSER_PLAN_TOGGLE_TEST_ID = 'composer-plan-toggle'
const COMPOSER_APPROVAL_SELECT_TEST_ID = 'composer-approval-mode-select'
const COMPOSER_SEND_TEST_ID = 'agent-composer-send'
const EXECUTE_PLAN_BTN_TEST_ID = 'agent-execute-plan-btn'
const TOPBAR_COMPANION_BTN_TEST_ID = 'topbar-agent-companion-btn'
const COMPANION_PANE_TEST_ID = 'agent-companion-pane'
const COMPANION_CLOSE_BTN_TEST_ID = 'agent-companion-close-btn'
const LOAD_EARLIER_BTN_TEST_ID = 'agent-load-earlier-btn'
const APPROVAL_ARGS_SLIDE_OVER_TEST_ID = 'approval-args-slide-over'
const MENTION_MENU_TEST_ID = 'agent-composer-mention-menu'
const SLASH_MENU_TEST_ID = 'agent-composer-slash-menu'
const STREAMING_DRAFT_MULTI_TEST_ID = 'agent-streaming-draft-turn-multi'
const PLAN_EXECUTED_LABEL = '✓ 已执行'
const QUICK_REASONING_SELECT_LABEL = '快速切换思考深度'
const EXPECTED_REASONING_OPTION_LABELS = ['默认', '关闭', '低', '中', '高'] as const
const SECOND_SESSION_ID = 'sess-active-2'
const SECOND_SESSION_CONVERSATION_KEY = 'webui:owner:second'
const PERSISTED_TITLE_PRIMARY = '重构鉴权中间件'
const PERSISTED_TITLE_SECONDARY = '排查审批超时问题'
const LIVE_UPDATED_TITLE = '修复 RPC 超时透传'
const LIVE_TITLE_TURN_ID = 'turn-title-live'
const LIVE_TITLE_EVENT_SEQ = 20
const LIVE_TITLE_TIME_OFFSET_MS = 500
const FALLBACK_SESSION_TITLE = '新会话'

const SAMPLE_TOOLS = [
  { name: 'read_file', description: '读取文件', riskLevel: 'low' },
  { name: 'web.fetch', description: '抓取网页', riskLevel: 'medium' },
] as const

const SAMPLE_SKILLS = [
  { name: 'daily-summary', description: '每日总结', sourcePath: SAMPLE_SKILL_PATH },
] as const

const MOYUU_MODELS: readonly ControlPlaneLlmModelItem[] = [
  {
    id: MOYUU_HYDROGEN_MODEL,
    providerId: 'moyuu',
    modelName: 'gemini-4-hydrogen_as',
    displayName: 'gemini-4-hydrogen_as',
    contextWindow: 131_072,
    supportsReasoning: true,
    supportsVision: true,
  },
  {
    id: MOYUU_HELIUM_MODEL,
    providerId: 'moyuu',
    modelName: 'gemini-helium_as',
    displayName: 'gemini-helium_as',
    contextWindow: 131_072,
  },
]

const SAMPLE_SESSION: ControlPlaneAgentSessionSummary = {
  id: ACTIVE_SESSION_ID,
  conversationKey: 'webui:owner:default',
  platform: 'webui',
  botId: 'control-plane',
  channelId: 'console',
  threadId: null,
  ownerUserId: 'u-owner',
  modelId: MOYUU_HYDROGEN_MODEL,
  status: 'active',
  lastSeq: 5,
  tokenUsage: {
    uncachedInput: 800,
    cacheRead: 200,
    cacheWrite: 100,
    output: 300,
    reasoning: 100,
  },
  createdAt: FIXED_TIME_MS,
  updatedAt: FIXED_TIME_MS,
}

const SAMPLE_EVENTS: readonly ControlPlaneAgentEventItem[] = [
  {
    seq: 1,
    sessionId: ACTIVE_SESSION_ID,
    turnId: 'turn-1',
    stepId: null,
    surface: 'webui',
    type: 'user.message',
    payload: { text: '写一段 TypeScript 示例' },
    createdAt: FIXED_TIME_MS,
  },
  {
    seq: 2,
    sessionId: ACTIVE_SESSION_ID,
    turnId: 'turn-1',
    stepId: 'step-1',
    surface: 'webui',
    type: 'assistant.message',
    payload: {
      text: '好的，示例：\n\n```ts\nexport const answer = 42\n```',
    },
    createdAt: FIXED_TIME_MS + 100,
  },
  {
    seq: 3,
    sessionId: ACTIVE_SESSION_ID,
    turnId: 'turn-2',
    stepId: null,
    surface: 'webui',
    type: 'user.message',
    payload: { text: '继续帮我解释一下' },
    createdAt: FIXED_TIME_MS + 200,
  },
  {
    seq: 4,
    sessionId: ACTIVE_SESSION_ID,
    turnId: 'turn-2',
    stepId: null,
    surface: 'webui',
    type: 'turn.error',
    payload: { errorMessage: '上游连接超时' },
    createdAt: FIXED_TIME_MS + 300,
  },
]

const SAMPLE_APPROVAL: ControlPlaneApprovalItem = {
  id: 'apr-1',
  sessionId: ACTIVE_SESSION_ID,
  turnId: 'turn-2',
  toolCallId: 'call-1',
  toolName: 'deploy.release',
  riskLevel: 'high',
  normalizedArgs: { version: 'v2.4.0', dryRun: false },
  status: 'pending',
  requestedByUserId: 'u-owner',
  resolvedByUserId: null,
  expiresAt: Date.now() + APPROVAL_EXPIRY_OFFSET_MS,
  createdAt: FIXED_TIME_MS,
  resolvedAt: null,
}

afterEach(() => {
  cleanup()
  localStorage.clear()
  window.history.replaceState(null, '', '/')
  useStudioStore.setState({
    pendingApprovals: [],
    liveLogs: [],
    liveAgentEventsBySession: {},
    streamingDraftsBySession: {},
    isAgentCompanionOpen: false,
    agentCompanionSessionId: null,
    activePlanSelection: null,
    activeChatPlanSnapshot: null,
    isInspectorOpen: false,
    inspectorRecord: null,
  })
  vi.restoreAllMocks()
})

function createNoRetryQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
}

function renderWorkspace(element: JSX.Element): void {
  const queryClient = createNoRetryQueryClient()
  render(
    <QueryClientProvider client={queryClient}>
      {element}
      <StudioToaster />
    </QueryClientProvider>,
  )
}

function ensureSessionHistoryRailOpen(): void {
  const historyOpenButton = screen.queryByRole('button', { name: '会话历史' })
  if (historyOpenButton?.getAttribute('aria-pressed') === 'false') {
    fireEvent.click(historyOpenButton)
  }
}

async function expectSelectedModel(modelId: string): Promise<void> {
  await waitFor(() => {
    expect((screen.getByLabelText(MODEL_SELECT_LABEL) as HTMLButtonElement).value).toBe(modelId)
  })
}

function submitComposerText(text: string): void {
  fireEvent.change(screen.getByLabelText(COMPOSER_INPUT_LABEL), {
    target: { value: text },
  })
  fireEvent.click(screen.getByRole('button', { name: SEND_BUTTON_LABEL }))
}

function openStudioSelectListbox(trigger: HTMLElement): HTMLElement {
  fireEvent.click(trigger)
  const listboxId = trigger.getAttribute('aria-controls')
  expect(listboxId).toBeTruthy()
  return document.getElementById(listboxId as string) as HTMLElement
}

function selectStudioOption(trigger: HTMLElement, optionNamePattern: RegExp): void {
  const listbox = openStudioSelectListbox(trigger)
  fireEvent.click(within(listbox).getByRole('option', { name: optionNamePattern }))
}

interface RecordedCalls {
  readonly submitMessage: BuiltinRpcContractMap['agent/submitMessage']['input'][]
  readonly setDefaultModel: BuiltinRpcContractMap['llm/setDefaultModel']['input'][]
  readonly archiveSession: BuiltinRpcContractMap['agent/archiveSession']['input'][]
  readonly unarchiveSession: BuiltinRpcContractMap['agent/unarchiveSession']['input'][]
  readonly deleteSession: BuiltinRpcContractMap['agent/deleteSession']['input'][]
  readonly executePlan: BuiltinRpcContractMap['agent/executePlan']['input'][]
  readonly forkSession: BuiltinRpcContractMap['agent/forkSession']['input'][]
  readonly resolveApproval: BuiltinRpcContractMap['approvals/resolve']['input'][]
}

interface HarnessConfig {
  readonly defaultModel: string
  readonly configuredDefaultModel?: string
  readonly sessions: readonly ControlPlaneAgentSessionSummary[]
  readonly events: readonly ControlPlaneAgentEventItem[]
  readonly approvals: readonly ControlPlaneApprovalItem[]
}

function filterMockSessions(
  sessions: readonly ControlPlaneAgentSessionSummary[],
  query: { readonly status?: string; readonly includeArchived?: boolean },
): readonly ControlPlaneAgentSessionSummary[] {
  if (query.status === 'archived') {
    return sessions.filter((session) => session.status === 'archived')
  }
  if (query.includeArchived) return sessions
  return sessions.filter((session) => session.status !== 'archived')
}

function dispatchMockQueryRpc(
  rpcKey: BuiltinRpcKey,
  config: HarnessConfig,
  input?: unknown,
): unknown | undefined {
  if (rpcKey === 'llm/listModels') {
    return {
      defaultModel: config.defaultModel,
      ...(config.configuredDefaultModel !== undefined
        ? { configuredDefaultModel: config.configuredDefaultModel }
        : {}),
      items: MOYUU_MODELS,
    }
  }
  if (rpcKey === 'agent/listTools') return { items: SAMPLE_TOOLS }
  if (rpcKey === 'agent/listSkills') return { items: SAMPLE_SKILLS }
  if (rpcKey === 'agent/listSessions') {
    const query = (input ?? {}) as { readonly status?: string; readonly includeArchived?: boolean }
    return { items: filterMockSessions(config.sessions, query), nextCursor: null }
  }
  if (rpcKey === 'agent/getThread') {
    const threadInput = (input ?? {}) as { readonly sessionId?: string }
    const matchedSession =
      config.sessions.find((session) => session.id === threadInput.sessionId) ??
      config.sessions[0] ??
      SAMPLE_SESSION
    return {
      session: matchedSession,
      events: config.events,
      nextCursor: null,
    }
  }
  if (rpcKey === 'approvals/list') return { items: config.approvals }
  if (rpcKey === 'config/getMasked') {
    return { rev: 1, snapshotHash: 'hash-1', rawJsonc: '{}', data: {}, secretKeys: [] }
  }
  if (rpcKey === 'plugins/catalog') return { items: [] }
  return undefined
}

function dispatchMockMutationRpc(
  rpcKey: BuiltinRpcKey,
  input: unknown,
  calls: RecordedCalls,
): unknown | undefined {
  if (rpcKey === 'agent/submitMessage') {
    const submitInput = input as BuiltinRpcContractMap['agent/submitMessage']['input']
    calls.submitMessage.push(submitInput)
    return {
      sessionId: submitInput.sessionId ?? CREATED_SESSION_ID,
      turnId: NEW_TURN_ID,
      isQueued: true,
    }
  }
  if (rpcKey === 'llm/setDefaultModel') {
    const defaultModelInput = input as BuiltinRpcContractMap['llm/setDefaultModel']['input']
    calls.setDefaultModel.push(defaultModelInput)
    return { defaultModel: defaultModelInput.modelId, rev: 2 }
  }
  if (rpcKey === 'agent/archiveSession') {
    const archiveInput = input as BuiltinRpcContractMap['agent/archiveSession']['input']
    calls.archiveSession.push(archiveInput)
    return { sessionId: archiveInput.sessionId, isArchived: true }
  }
  if (rpcKey === 'agent/unarchiveSession') {
    const unarchiveInput = input as BuiltinRpcContractMap['agent/unarchiveSession']['input']
    calls.unarchiveSession.push(unarchiveInput)
    return { sessionId: unarchiveInput.sessionId, isUnarchived: true }
  }
  if (rpcKey === 'agent/deleteSession') {
    const deleteInput = input as BuiltinRpcContractMap['agent/deleteSession']['input']
    calls.deleteSession.push(deleteInput)
    return { sessionId: deleteInput.sessionId, isDeleted: true }
  }
  if (rpcKey === 'agent/executePlan') {
    const executePlanInput = input as BuiltinRpcContractMap['agent/executePlan']['input']
    calls.executePlan.push(executePlanInput)
    return {
      sessionId: executePlanInput.sessionId,
      planId: executePlanInput.planId,
      turnId: NEW_TURN_ID,
      isQueued: false,
    }
  }
  if (rpcKey === 'agent/forkSession') {
    const forkInput = input as BuiltinRpcContractMap['agent/forkSession']['input']
    calls.forkSession.push(forkInput)
    return { session: { ...SAMPLE_SESSION, id: FORKED_SESSION_ID } }
  }
  if (rpcKey === 'approvals/resolve') {
    const resolveInput = input as BuiltinRpcContractMap['approvals/resolve']['input']
    calls.resolveApproval.push(resolveInput)
    return {
      approvalId: resolveInput.approvalId,
      status: resolveInput.decision,
      resolvedBy: 'owner',
      resolvedAt: FIXED_TIME_MS,
    }
  }
  return undefined
}

function createEmptyRecordedCalls(): RecordedCalls {
  return {
    submitMessage: [],
    setDefaultModel: [],
    archiveSession: [],
    unarchiveSession: [],
    deleteSession: [],
    executePlan: [],
    forkSession: [],
    resolveApproval: [],
  }
}

function createHarness(options?: {
  readonly defaultModel?: string
  readonly configuredDefaultModel?: string
  readonly sessions?: readonly ControlPlaneAgentSessionSummary[]
  readonly events?: readonly ControlPlaneAgentEventItem[]
  readonly approvals?: readonly ControlPlaneApprovalItem[]
}): { readonly rpcClient: ControlPlaneRpcClient; readonly calls: RecordedCalls } {
  const calls = createEmptyRecordedCalls()
  const config: HarnessConfig = {
    defaultModel: options?.defaultModel ?? STALE_DEFAULT_MODEL,
    configuredDefaultModel: options?.configuredDefaultModel,
    sessions: options?.sessions ?? [],
    events: options?.events ?? [],
    approvals: options?.approvals ?? [],
  }

  const rpcClient: ControlPlaneRpcClient = {
    async call<K extends BuiltinRpcKey>(
      rpcKey: K,
      input: BuiltinRpcContractMap[K]['input'],
    ): Promise<BuiltinRpcContractMap[K]['output']> {
      const queryResult = dispatchMockQueryRpc(rpcKey, config, input)
      if (queryResult !== undefined) return queryResult as BuiltinRpcContractMap[K]['output']

      const mutationResult = dispatchMockMutationRpc(rpcKey, input, calls)
      if (mutationResult !== undefined) return mutationResult as BuiltinRpcContractMap[K]['output']

      throw new Error(`Unexpected RPC call: ${rpcKey}`)
    },
  } as unknown as ControlPlaneRpcClient

  return { rpcClient, calls }
}

describe('AgentWorkspacePage model routing & tuning drawer', () => {
  it('falls back from stale openai/gpt-4.1 default to the first online moyuu Gemini model without user interaction', async () => {
    const { rpcClient, calls } = createHarness({ defaultModel: STALE_DEFAULT_MODEL })
    renderWorkspace(<AgentWorkspacePage rpcClient={rpcClient} />)

    await expectSelectedModel(MOYUU_HYDROGEN_MODEL)

    submitComposerText('你好 Gemini')

    await waitFor(() => expect(calls.submitMessage).toHaveLength(1))
    expect(calls.submitMessage[0]).toEqual({
      text: '你好 Gemini',
      modelId: MOYUU_HYDROGEN_MODEL,
    })
  })

  it('forwards session-scoped settings from unified AgentSessionSettingsDrawer without duplicated composer controls', async () => {
    const { rpcClient, calls } = createHarness({ defaultModel: STALE_DEFAULT_MODEL })
    renderWorkspace(<AgentWorkspacePage rpcClient={rpcClient} />)

    await expectSelectedModel(MOYUU_HYDROGEN_MODEL)

    fireEvent.click(screen.getByTestId(SESSION_SETTINGS_BTN_TEST_ID))
    const drawer = await screen.findByTestId(SESSION_SETTINGS_DRAWER_TEST_ID)

    // Duplicated composer controls MUST NOT live inside the unified session settings drawer.
    expect(within(drawer).queryByLabelText(MODEL_SELECT_LABEL)).toBeNull()
    expect(within(drawer).queryByRole('button', { name: '设为全局默认模型' })).toBeNull()
    expect(within(drawer).queryByTestId(COMPOSER_PLAN_TOGGLE_TEST_ID)).toBeNull()
    expect(within(drawer).queryByTestId(COMPOSER_APPROVAL_SELECT_TEST_ID)).toBeNull()
    expect(within(drawer).queryByLabelText('选择智能体角色')).toBeNull()
    expect(within(drawer).queryByText('思考强度')).toBeNull()

    // Session-scoped controls inside the unified drawer remain fully functional.
    expect(drawer.textContent).toContain(SAMPLE_SKILL_PATH)
    fireEvent.change(within(drawer).getByTestId(WORKING_DIR_INPUT_TEST_ID), {
      target: { value: 'D:\\Projects\\Workspace' },
    })
    fireEvent.change(within(drawer).getByTestId(SYSTEM_PROMPT_INPUT_TEST_ID), {
      target: { value: '保持简洁并给出代码示例' },
    })
    fireEvent.click(within(drawer).getByRole('button', { name: '自定义' }))
    fireEvent.change(within(drawer).getByLabelText('采样温度滑块'), { target: { value: '0.3' } })
    fireEvent.change(within(drawer).getByLabelText('最大输出 Token'), {
      target: { value: '4096' },
    })
    fireEvent.change(within(drawer).getByLabelText('单轮最大步数'), {
      target: { value: '12' },
    })
    fireEvent.click(within(drawer).getByRole('switch', { name: '工具开关 web.fetch' }))
    fireEvent.click(within(drawer).getByRole('switch', { name: '启用会话长期记忆' }))
    fireEvent.click(within(drawer).getByLabelText('关闭'))

    submitComposerText('测试调优参数')

    await waitFor(() => expect(calls.submitMessage).toHaveLength(1))
    expect(calls.submitMessage[0]).toEqual({
      text: '测试调优参数',
      modelId: MOYUU_HYDROGEN_MODEL,
      workingDirectory: 'D:\\Projects\\Workspace',
      systemPrompt: '保持简洁并给出代码示例',
      temperature: 0.3,
      maxOutputTokens: 4096,
      maxSteps: 12,
      disabledTools: ['web.fetch'],
      isMemoryEnabled: false,
    })
  })

  it('renders markdown code copy, turn error retry, assistant regenerate/fork, session archive, and editable approval args', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    const { rpcClient, calls } = createHarness({
      defaultModel: MOYUU_HYDROGEN_MODEL,
      sessions: [SAMPLE_SESSION],
      events: SAMPLE_EVENTS,
      approvals: [SAMPLE_APPROVAL],
    })

    renderWorkspace(
      <AgentWorkspacePage rpcClient={rpcClient} initialSessionId={ACTIVE_SESSION_ID} />,
    )

    // Fenced code block copy button
    const copyCodeButton = await screen.findByRole('button', { name: '复制代码' })
    fireEvent.click(copyCodeButton)
    expect(writeText).toHaveBeenCalledWith('export const answer = 42')

    // Turn error inline retry re-submits preceding user prompt
    fireEvent.click(screen.getByRole('button', { name: '重试本轮提问' }))
    await waitFor(() => expect(calls.submitMessage).toHaveLength(1))
    expect(calls.submitMessage[0]).toMatchObject({
      sessionId: ACTIVE_SESSION_ID,
      text: '继续帮我解释一下',
      modelId: MOYUU_HYDROGEN_MODEL,
    })

    // Assistant turn regenerate
    fireEvent.click(screen.getByRole('button', { name: '重新生成' }))
    await waitFor(() => expect(calls.submitMessage).toHaveLength(2))
    expect(calls.submitMessage[1]).toMatchObject({
      sessionId: ACTIVE_SESSION_ID,
      text: '写一段 TypeScript 示例',
    })

    // Assistant turn fork from seq
    fireEvent.click(screen.getByRole('button', { name: '从此分叉会话' }))
    await waitFor(() =>
      expect(calls.forkSession).toEqual([
        { sessionId: ACTIVE_SESSION_ID, upToSeq: 2, modelId: MOYUU_HYDROGEN_MODEL },
      ]),
    )

    // Editable approval args & reason inside slide-over while preserving raw JSON preview
    fireEvent.click(screen.getByRole('button', { name: '查看完整参数' }))
    const argsDrawer = await screen.findByTestId(APPROVAL_ARGS_SLIDE_OVER_TEST_ID)
    expect(argsDrawer.textContent).toContain('v2.4.0')
    fireEvent.click(within(argsDrawer).getByRole('button', { name: '编辑参数 JSON' }))
    fireEvent.change(within(argsDrawer).getByLabelText('编辑参数 JSON'), {
      target: { value: '{"version":"v2.4.1","dryRun":true}' },
    })
    fireEvent.change(within(argsDrawer).getByLabelText('审批备注'), {
      target: { value: '改为灰度试跑' },
    })
    fireEvent.click(within(argsDrawer).getByRole('button', { name: '以此参数批准' }))
    await waitFor(() =>
      expect(calls.resolveApproval).toEqual([
        {
          approvalId: 'apr-1',
          decision: 'approved',
          reason: '改为灰度试跑',
          editedArgs: { version: 'v2.4.1', dryRun: true },
        },
      ]),
    )

    // Session rail archive action
    ensureSessionHistoryRailOpen()
    const archiveButton = await screen.findByRole('button', { name: /归档会话/ })
    fireEvent.click(archiveButton)
    await waitFor(() => expect(calls.archiveSession).toEqual([{ sessionId: ACTIVE_SESSION_ID }]))
  })
})

function createMockWsSocket(): {
  readonly socket: WebSocketLike
  readonly emitOpen: () => void
  readonly emitServerFrame: (frame: unknown) => void
} {
  const socket: WebSocketLike = {
    readyState: WS_OPEN_READY_STATE,
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    send: vi.fn(),
    close: vi.fn(),
  }
  return {
    socket,
    emitOpen: () => socket.onopen?.(new Event('open')),
    emitServerFrame: (frame) =>
      socket.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent<string>),
  }
}

function createPaginatedThreadRpcClient(
  getThreadCalls: BuiltinRpcContractMap['agent/getThread']['input'][],
  tailEvents: readonly ControlPlaneAgentEventItem[],
  earlierEvents: readonly ControlPlaneAgentEventItem[],
): ControlPlaneRpcClient {
  return {
    async call<K extends BuiltinRpcKey>(
      rpcKey: K,
      input: BuiltinRpcContractMap[K]['input'],
    ): Promise<BuiltinRpcContractMap[K]['output']> {
      if (rpcKey === 'agent/getThread') {
        const threadInput = input as BuiltinRpcContractMap['agent/getThread']['input']
        getThreadCalls.push(threadInput)
        if (threadInput.beforeSeq === TAIL_FIRST_SEQ) {
          return {
            session: SAMPLE_SESSION,
            events: earlierEvents,
            nextCursor: null,
            prevCursor: null,
          } as BuiltinRpcContractMap[K]['output']
        }
        return {
          session: SAMPLE_SESSION,
          events: tailEvents,
          nextCursor: null,
          prevCursor: String(TAIL_FIRST_SEQ),
        } as BuiltinRpcContractMap[K]['output']
      }
      const queryResult = dispatchMockQueryRpc(rpcKey, {
        defaultModel: MOYUU_HYDROGEN_MODEL,
        sessions: [SAMPLE_SESSION],
        events: [],
        approvals: [],
      })
      if (queryResult !== undefined) return queryResult as BuiltinRpcContractMap[K]['output']
      throw new Error(`Unexpected RPC call: ${rpcKey}`)
    },
  } as unknown as ControlPlaneRpcClient
}

describe('AgentWorkspacePage W02/W03/W04 regressions', () => {
  it('W02: loads latest tail page first and prepends earlier pages without duplicates', async () => {
    const getThreadCalls: BuiltinRpcContractMap['agent/getThread']['input'][] = []
    const latestUserEvent: ControlPlaneAgentEventItem = {
      seq: TAIL_FIRST_SEQ,
      sessionId: ACTIVE_SESSION_ID,
      turnId: 'turn-101',
      stepId: null,
      surface: 'webui',
      type: 'user.message',
      payload: { text: '最新提问' },
      createdAt: FIXED_TIME_MS + 200,
    }
    const tailEvents: readonly ControlPlaneAgentEventItem[] = [
      latestUserEvent,
      {
        seq: TAIL_SECOND_SEQ,
        sessionId: ACTIVE_SESSION_ID,
        turnId: 'turn-101',
        stepId: 'step-1',
        surface: 'webui',
        type: 'assistant.message',
        payload: { text: '最新回复' },
        createdAt: FIXED_TIME_MS + 300,
      },
    ]
    const earlierEvents: readonly ControlPlaneAgentEventItem[] = [
      {
        seq: 1,
        sessionId: ACTIVE_SESSION_ID,
        turnId: 'turn-1',
        stepId: null,
        surface: 'webui',
        type: 'user.message',
        payload: { text: '最早提问' },
        createdAt: FIXED_TIME_MS,
      },
      // Overlap seq 101 to verify deduplication preserves ascending seq order.
      latestUserEvent,
    ]
    const rpcClient = createPaginatedThreadRpcClient(getThreadCalls, tailEvents, earlierEvents)

    renderWorkspace(
      <AgentWorkspacePage rpcClient={rpcClient} initialSessionId={ACTIVE_SESSION_ID} />,
    )

    expect(await screen.findByText('最新回复')).toBeTruthy()
    expect(getThreadCalls[0]).toEqual({
      sessionId: ACTIVE_SESSION_ID,
      tail: true,
      limit: THREAD_PAGE_LIMIT,
    })

    const loadEarlierButton = screen.getByTestId(LOAD_EARLIER_BTN_TEST_ID)
    expect(loadEarlierButton.textContent).toBe('加载更早消息')
    fireEvent.click(loadEarlierButton)

    expect(await screen.findByText('最早提问')).toBeTruthy()
    expect(getThreadCalls[1]).toEqual({
      sessionId: ACTIVE_SESSION_ID,
      beforeSeq: TAIL_FIRST_SEQ,
      limit: THREAD_PAGE_LIMIT,
    })
    expect(screen.queryByTestId(LOAD_EARLIER_BTN_TEST_ID)).toBeNull()
    expect(screen.getAllByText('最新提问')).toHaveLength(1)
  })

  it('W03: keeps Step-2 streaming draft and stop button visible after Step-1 prelude assistant.message', async () => {
    const store = useStudioStore
    store.getState().appendAgentTurnDeltaBatch([
      {
        sessionId: ACTIVE_SESSION_ID,
        turnId: 'turn-multi',
        stepId: 'step-1',
        textDelta: '我先查一下...',
        timestamp: FIXED_TIME_MS,
      },
    ])
    store.getState().appendAgentStreamBatch([
      {
        seq: 20,
        sessionId: ACTIVE_SESSION_ID,
        turnId: 'turn-multi',
        stepId: 'step-1',
        type: 'assistant.message',
        text: '我先查一下...',
        timestamp: FIXED_TIME_MS + 10,
      },
    ])
    expect(store.getState().streamingDraftsBySession[ACTIVE_SESSION_ID]).toEqual([])

    store.getState().appendAgentTurnDeltaBatch([
      {
        sessionId: ACTIVE_SESSION_ID,
        turnId: 'turn-multi',
        stepId: 'step-2',
        textDelta: '第二步正在生成回答',
        timestamp: FIXED_TIME_MS + 50,
      },
    ])

    const { rpcClient } = createHarness({
      defaultModel: MOYUU_HYDROGEN_MODEL,
      sessions: [SAMPLE_SESSION],
      events: [
        {
          seq: 20,
          sessionId: ACTIVE_SESSION_ID,
          turnId: 'turn-multi',
          stepId: 'step-1',
          surface: 'webui',
          type: 'assistant.message',
          payload: { text: '我先查一下...' },
          createdAt: FIXED_TIME_MS + 10,
        },
      ],
    })

    renderWorkspace(
      <AgentWorkspacePage rpcClient={rpcClient} initialSessionId={ACTIVE_SESSION_ID} />,
    )

    expect(await screen.findByTestId(STREAMING_DRAFT_MULTI_TEST_ID)).toBeTruthy()
    expect(screen.getByTestId(STREAMING_DRAFT_MULTI_TEST_ID).textContent).toContain(
      '第二步正在生成回答',
    )
    expect(screen.getByRole('button', { name: '停止' })).toBeTruthy()

    // Terminal turn event clears all step drafts for the turn.
    act(() => {
      store.getState().appendAgentStreamBatch([
        {
          seq: 21,
          sessionId: ACTIVE_SESSION_ID,
          turnId: 'turn-multi',
          type: 'turn.completed',
          timestamp: FIXED_TIME_MS + 100,
        },
      ])
    })
    expect(store.getState().streamingDraftsBySession[ACTIVE_SESSION_ID]).toEqual([])
  })

  it('W03: retires legacy stepless streaming draft when assistant.message omits stepId', () => {
    const store = createStudioStore()
    store.getState().appendAgentTurnDeltaBatch([
      {
        sessionId: ACTIVE_SESSION_ID,
        turnId: 'turn-legacy',
        stepId: 'step-1',
        textDelta: '旧版单步流式输出',
        timestamp: FIXED_TIME_MS,
      },
    ])
    store.getState().appendAgentStreamBatch([
      {
        seq: 30,
        sessionId: ACTIVE_SESSION_ID,
        turnId: 'turn-legacy',
        type: 'assistant.message',
        text: '旧版单步流式输出',
        timestamp: FIXED_TIME_MS + 10,
      },
    ])
    expect(store.getState().streamingDraftsBySession[ACTIVE_SESSION_ID]).toEqual([])
  })

  it('W04: clears frozen streaming drafts and invalidates agent threads and logs on baseline_required', () => {
    const store = createStudioStore()
    const queryClient = new QueryClient()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    const mockWs = createMockWsSocket()
    const wsClient = createControlPlaneWsClient({
      url: TEST_WS_URL,
      queryClient,
      store,
      socketFactory: () => mockWs.socket,
    })

    store.getState().appendAgentTurnDeltaBatch([
      {
        sessionId: ACTIVE_SESSION_ID,
        turnId: 'turn-stale',
        stepId: 'step-1',
        textDelta: '断线前半截草稿',
        timestamp: FIXED_TIME_MS,
      },
    ])
    store.getState().appendAgentStreamBatch([
      {
        seq: 9,
        sessionId: ACTIVE_SESSION_ID,
        turnId: 'turn-stale',
        type: 'user.message',
        text: '旧消息',
        timestamp: FIXED_TIME_MS,
      },
    ])

    wsClient.connect()
    mockWs.emitOpen()
    mockWs.emitServerFrame({
      type: 'baseline_required',
      reason: 'gap_too_large',
      serverEpoch: FIRST_SERVER_EPOCH,
      clientBuildHash: TEST_CLIENT_BUILD_HASH,
      currentSeq: 50,
      baseline: {
        configRevision: 1,
        fibers: [],
        bots: [],
        pendingApprovals: [],
        recentLogs: [],
      },
    })

    expect(store.getState().streamingDraftsBySession).toEqual({})
    expect(store.getState().liveAgentEventsBySession).toEqual({})
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: STUDIO_QUERY_KEYS.agentThreadsAll })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: STUDIO_QUERY_KEYS.diagnosticsLogs })

    wsClient.disconnect()
  })
})

const SAMPLE_QQ_PLUGIN = {
  packageName: SAMPLE_PLUGIN_PACKAGE,
  version: '1.0.0',
  description: 'QQ 官方机器人适配器',
  isInstalled: true,
  isOfficial: true,
  isProtected: false,
  manifest: {
    manifestVersion: 1,
    name: SAMPLE_PLUGIN_PACKAGE,
    version: '1.0.0',
    kind: 'adapter',
    category: 'adapter',
    displayName: 'QQ 官方机器人适配器',
    description: 'QQ 官方机器人适配器',
    bootStage: 'business',
    protected: false,
    reusable: true,
    ownedTables: [],
    services: { provide: ['adapter'], inject: ['runtime'], optional: [] },
    ui: { mode: 'schema', sandbox: 'inline-esm' },
  },
  entries: [
    {
      id: 'qq-main',
      plugin: SAMPLE_PLUGIN_PACKAGE,
      enabled: true,
      required: false,
      status: 'active',
      config: {},
    },
  ],
}

function dispatchCompanionSpecificRpc(rpcKey: BuiltinRpcKey): unknown | undefined {
  if (rpcKey === 'agent/onboardingStatus') {
    return { needsSetup: false, configuredProviders: [] }
  }
  if (rpcKey === 'plugins/catalog') {
    return { items: [SAMPLE_QQ_PLUGIN] }
  }
  if (rpcKey === 'plugins/getDetail') {
    return {
      rev: 1,
      ...SAMPLE_QQ_PLUGIN,
      selectedEntryId: 'qq-main',
      projectedSchema: null,
    }
  }
  if (rpcKey === 'agent/getThread') {
    return {
      session: { ...SAMPLE_SESSION, id: COMPANION_SESSION_ID },
      events: [],
      nextCursor: null,
    }
  }
  return undefined
}

function createCompanionAppRpcClient(
  calls: RecordedCalls = createEmptyRecordedCalls(),
): ControlPlaneRpcClient {
  return {
    getAuthStatus: async () => ({
      authMode: 'both',
      isBootstrapPending: false,
      isAuthenticated: true,
      principal: { id: 'owner-1', role: 'owner', label: 'Owner' },
    }),
    login: async () => ({ ok: true }),
    logout: async () => undefined,
    getManifest: async () => ({
      version: '1.0.0',
      capabilities: { hasMemory: true },
      mcpApps: [],
      slots: [],
      navPages: [],
      plugins: [],
    }),
    async call<K extends BuiltinRpcKey>(
      rpcKey: K,
      input: BuiltinRpcContractMap[K]['input'],
    ): Promise<BuiltinRpcContractMap[K]['output']> {
      const companionResult = dispatchCompanionSpecificRpc(rpcKey)
      if (companionResult !== undefined) {
        return companionResult as BuiltinRpcContractMap[K]['output']
      }
      const queryResult = dispatchMockQueryRpc(rpcKey, {
        defaultModel: MOYUU_HYDROGEN_MODEL,
        configuredDefaultModel: MOYUU_HYDROGEN_MODEL,
        sessions: [{ ...SAMPLE_SESSION, id: COMPANION_SESSION_ID }],
        events: [],
        approvals: [],
      })
      if (queryResult !== undefined) return queryResult as BuiltinRpcContractMap[K]['output']
      const mutationResult = dispatchMockMutationRpc(rpcKey, input, calls)
      if (mutationResult !== undefined) return mutationResult as BuiltinRpcContractMap[K]['output']
      return {} as BuiltinRpcContractMap[K]['output']
    },
  } as unknown as ControlPlaneRpcClient
}

function applyArchiveSessionMutation(
  rpcKey: BuiltinRpcKey,
  input: unknown,
  sessions: readonly ControlPlaneAgentSessionSummary[],
): readonly ControlPlaneAgentSessionSummary[] {
  if (rpcKey === 'agent/archiveSession') {
    const { sessionId } = input as BuiltinRpcContractMap['agent/archiveSession']['input']
    return sessions.map((item) => (item.id === sessionId ? { ...item, status: 'archived' } : item))
  }
  if (rpcKey === 'agent/unarchiveSession') {
    const { sessionId } = input as BuiltinRpcContractMap['agent/unarchiveSession']['input']
    return sessions.map((item) => (item.id === sessionId ? { ...item, status: 'idle' } : item))
  }
  if (rpcKey === 'agent/deleteSession') {
    const { sessionId } = input as BuiltinRpcContractMap['agent/deleteSession']['input']
    return sessions.filter((item) => item.id !== sessionId)
  }
  return sessions
}

function createStatefulArchiveRpcClient(
  initialSessions: readonly ControlPlaneAgentSessionSummary[],
  calls: RecordedCalls,
): ControlPlaneRpcClient {
  let sessionList: readonly ControlPlaneAgentSessionSummary[] = [...initialSessions]
  return {
    async call<K extends BuiltinRpcKey>(
      rpcKey: K,
      input: BuiltinRpcContractMap[K]['input'],
    ): Promise<BuiltinRpcContractMap[K]['output']> {
      const mutationResult = dispatchMockMutationRpc(rpcKey, input, calls)
      if (mutationResult !== undefined) {
        sessionList = applyArchiveSessionMutation(rpcKey, input, sessionList)
        return mutationResult as BuiltinRpcContractMap[K]['output']
      }
      const queryResult = dispatchMockQueryRpc(
        rpcKey,
        {
          defaultModel: MOYUU_HYDROGEN_MODEL,
          sessions: sessionList,
          events: SAMPLE_EVENTS,
          approvals: [],
        },
        input,
      )
      if (queryResult !== undefined) return queryResult as BuiltinRpcContractMap[K]['output']
      throw new Error(`Unexpected RPC call: ${rpcKey}`)
    },
  } as unknown as ControlPlaneRpcClient
}

async function renderAppWithMockWs(options: {
  readonly route: string
  readonly rpcClient: ControlPlaneRpcClient
}): Promise<ReturnType<typeof createMockWsSocket>> {
  const mockWs = createMockWsSocket()
  const queryClient = createNoRetryQueryClient()
  window.history.replaceState(null, '', options.route)
  render(
    <App
      rpcClient={options.rpcClient}
      queryClient={queryClient}
      wsOptions={{ url: TEST_WS_URL, socketFactory: () => mockWs.socket }}
    />,
  )
  await waitFor(() => expect(mockWs.socket.onopen).toBeTruthy())
  act(() => mockWs.emitOpen())
  return mockWs
}

describe('Agent companion pane, archive lifecycle, attachments, and mention/slash menus', () => {
  it('closes the full archive -> unarchive -> two-step delete lifecycle and locks direct-opened archived sessions', async () => {
    const calls = createEmptyRecordedCalls()
    const onSessionChange = vi.fn()
    const rpcClient = createStatefulArchiveRpcClient(
      [{ ...SAMPLE_SESSION, id: ACTIVE_SESSION_ID, status: 'active' }],
      calls,
    )

    renderWorkspace(
      <AgentWorkspacePage
        rpcClient={rpcClient}
        initialSessionId={ACTIVE_SESSION_ID}
        onSessionChange={onSessionChange}
      />,
    )

    ensureSessionHistoryRailOpen()

    // Archiving active session evicts to blank draft and moves session under 已归档会话.
    fireEvent.click(await screen.findByRole('button', { name: /归档会话/ }))
    await waitFor(() => expect(calls.archiveSession).toEqual([{ sessionId: ACTIVE_SESSION_ID }]))
    expect(onSessionChange).toHaveBeenCalledWith(undefined)

    const archivedToggle = await screen.findByTestId(ARCHIVED_TOGGLE_TEST_ID)
    expect(archivedToggle.textContent).toContain('已归档会话')
    fireEvent.click(archivedToggle)
    expect(await screen.findByTestId(ARCHIVED_LIST_TEST_ID)).toBeTruthy()

    // Clicking unarchive calls agent/unarchiveSession and reopens the session.
    fireEvent.click(screen.getByTestId(UNARCHIVE_BTN_TEST_ID))
    await waitFor(() => expect(calls.unarchiveSession).toEqual([{ sessionId: ACTIVE_SESSION_ID }]))
    expect(onSessionChange).toHaveBeenCalledWith(ACTIVE_SESSION_ID)

    // Archive again, then perform two-step delete.
    fireEvent.click(await screen.findByRole('button', { name: /归档会话/ }))
    await waitFor(() => expect(calls.archiveSession).toHaveLength(2))
    const reArchivedToggle = await screen.findByTestId(ARCHIVED_TOGGLE_TEST_ID)
    if (reArchivedToggle.getAttribute('aria-expanded') === 'false') {
      fireEvent.click(reArchivedToggle)
    }
    fireEvent.click(await screen.findByTestId(DELETE_BTN_TEST_ID))
    expect(calls.deleteSession).toHaveLength(0)
    fireEvent.click(await screen.findByTestId(CONFIRM_DELETE_BTN_TEST_ID))
    await waitFor(() => expect(calls.deleteSession).toEqual([{ sessionId: ACTIVE_SESSION_ID }]))

    cleanup()

    // Direct-opening an archived session displays the read-only banner and hides the composer.
    const archivedHarness = createHarness({
      defaultModel: MOYUU_HYDROGEN_MODEL,
      sessions: [{ ...SAMPLE_SESSION, id: ACTIVE_SESSION_ID, status: 'archived' }],
      events: SAMPLE_EVENTS,
    })
    renderWorkspace(
      <AgentWorkspacePage
        rpcClient={archivedHarness.rpcClient}
        initialSessionId={ACTIVE_SESSION_ID}
      />,
    )
    expect(await screen.findByTestId(ARCHIVED_BANNER_TEST_ID)).toBeTruthy()
    expect(screen.queryByTestId(COMPOSER_DOCK_TEST_ID)).toBeNull()
  })

  it('pastes an image attachment, sends it with empty text, and renders it in AgentMessageTimeline', async () => {
    const { rpcClient, calls } = createHarness({
      defaultModel: MOYUU_HYDROGEN_MODEL,
      sessions: [SAMPLE_SESSION],
      events: [
        {
          seq: 1,
          sessionId: ACTIVE_SESSION_ID,
          turnId: 'turn-img',
          stepId: null,
          surface: 'webui',
          type: 'user.message',
          payload: {
            text: '',
            attachments: [
              {
                kind: 'image',
                name: 'diagram.png',
                mimeType: 'image/png',
                sizeBytes: SAMPLE_PNG_BYTES.byteLength,
                dataBase64: SAMPLE_PNG_BASE64,
              },
            ],
          },
          createdAt: FIXED_TIME_MS,
        },
      ],
    })
    renderWorkspace(
      <AgentWorkspacePage rpcClient={rpcClient} initialSessionId={ACTIVE_SESSION_ID} />,
    )

    expect(await screen.findByText('diagram.png')).toBeTruthy()
    expect(document.querySelector('img[src^="data:image/png;base64,"]')).toBeTruthy()

    const textarea = screen.getByLabelText(COMPOSER_INPUT_LABEL)
    const imageFile = new File([SAMPLE_PNG_BYTES], 'pasted.png', { type: 'image/png' })
    fireEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => imageFile }],
        files: [imageFile],
      },
    })

    expect(await screen.findByText('pasted.png')).toBeTruthy()
    const sendButton = screen.getByTestId(COMPOSER_SEND_TEST_ID) as HTMLButtonElement
    await waitFor(() => expect(sendButton.disabled).toBe(false))
    fireEvent.click(sendButton)

    await waitFor(() => expect(calls.submitMessage).toHaveLength(1))
    expect(calls.submitMessage[0]?.attachments?.[0]).toMatchObject({
      kind: 'image',
      name: 'pasted.png',
      mimeType: 'image/png',
    })
  })

  it('opens mention menu on @ and slash command menu on /', async () => {
    const { rpcClient } = createHarness({ defaultModel: MOYUU_HYDROGEN_MODEL })
    renderWorkspace(<AgentWorkspacePage rpcClient={rpcClient} />)

    const textarea = await screen.findByLabelText(COMPOSER_INPUT_LABEL)
    fireEvent.change(textarea, { target: { value: '@' } })
    expect(await screen.findByTestId(MENTION_MENU_TEST_ID)).toBeTruthy()

    fireEvent.change(textarea, { target: { value: '/' } })
    expect(await screen.findByTestId(SLASH_MENU_TEST_ID)).toBeTruthy()
  })

  it('opens AgentCompanionPane on plugin workbench, attaches @当前页面 chip, subscribes agent.turnDelta, and streams live', async () => {
    const rpcClient = createCompanionAppRpcClient()
    const mockWs = await renderAppWithMockWs({
      route: `/plugin/${encodeURIComponent(SAMPLE_PLUGIN_PACKAGE)}`,
      rpcClient,
    })

    const toggleButton = await screen.findByTestId(TOPBAR_COMPANION_BTN_TEST_ID)

    fireEvent.click(toggleButton)
    const companionPane = await screen.findByTestId(COMPANION_PANE_TEST_ID)
    expect(screen.queryByTestId(COMPANION_CLOSE_BTN_TEST_ID)).toBeNull()
    expect(screen.queryByTestId(COMPOSER_OPEN_TUNING_BTN_TEST_ID)).toBeNull()
    await waitFor(() => {
      expect(companionPane.textContent).toContain('@当前页面')
      expect(companionPane.textContent).toContain('QQ 官方机器人适配器')
    })

    const sentFrames = (mockWs.socket.send as ReturnType<typeof vi.fn>).mock.calls.map((call) =>
      String(call[0]),
    )
    expect(sentFrames.some((frame) => frame.includes(AGENT_TURN_DELTA_TOPIC))).toBe(true)

    act(() => {
      useStudioStore.getState().setAgentCompanionSessionId(COMPANION_SESSION_ID)
      useStudioStore.getState().appendAgentTurnDeltaBatch([
        {
          sessionId: COMPANION_SESSION_ID,
          turnId: 'turn-companion-live',
          stepId: 'step-1',
          textDelta: '侧栏实时流式回复',
          timestamp: FIXED_TIME_MS + 100,
        },
      ])
    })

    expect(await within(companionPane).findByText('侧栏实时流式回复')).toBeTruthy()

    // Clicking the top-bar companion toggle again closes the right card cleanly.
    fireEvent.click(toggleButton)
    await waitFor(() => {
      expect(screen.queryByTestId(COMPANION_PANE_TEST_ID)).toBeNull()
    })
  })
})

describe('AgentComposerDock seamless capsule & execution/approval modes', () => {
  it('renders agent-composer-dock without any .studio-hairline-t horizontal divider or redundant tuning pill', async () => {
    const { rpcClient } = createHarness({ defaultModel: MOYUU_HYDROGEN_MODEL })
    renderWorkspace(<AgentWorkspacePage rpcClient={rpcClient} />)

    const dock = await screen.findByTestId(COMPOSER_DOCK_TEST_ID)
    expect(dock.querySelector('.studio-hairline-t')).toBeNull()
    expect(screen.queryByTestId(COMPOSER_OPEN_TUNING_BTN_TEST_ID)).toBeNull()
    expect(screen.getByTestId(COMPOSER_ATTACH_BTN_TEST_ID)).toBeTruthy()
    expect(screen.getByTestId(COMPOSER_PLAN_TOGGLE_TEST_ID)).toBeTruthy()
    expect(screen.getByTestId(COMPOSER_APPROVAL_SELECT_TEST_ID)).toBeTruthy()
    expect(screen.getByTestId(COMPOSER_SEND_TEST_ID)).toBeTruthy()
  })

  it('forwards approvalMode overrides when switching 工具审批模式 to ask-before-edits and full-control', async () => {
    const { rpcClient, calls } = createHarness({ defaultModel: MOYUU_HYDROGEN_MODEL })
    renderWorkspace(<AgentWorkspacePage rpcClient={rpcClient} />)

    selectStudioOption(await screen.findByTestId(COMPOSER_APPROVAL_SELECT_TEST_ID), /修改前提问/)
    submitComposerText('检查并修改配置')

    await waitFor(() => expect(calls.submitMessage).toHaveLength(1))
    expect(calls.submitMessage[0]).toMatchObject({
      text: '检查并修改配置',
      approvalMode: 'ask-before-edits',
    })

    selectStudioOption(screen.getByTestId(COMPOSER_APPROVAL_SELECT_TEST_ID), /完全控制/)
    submitComposerText('直接执行修复')

    await waitFor(() => expect(calls.submitMessage).toHaveLength(2))
    expect(calls.submitMessage[1]).toMatchObject({
      text: '直接执行修复',
      approvalMode: 'full-control',
    })
  })

  it('auto-opens PlanDetailPane on live exit_plan_mode on /chat and locks both card and pane after single-use executePlan', async () => {
    const calls = createEmptyRecordedCalls()
    const rpcClient = createCompanionAppRpcClient(calls)
    await renderAppWithMockWs({
      route: `/chat?session=${COMPANION_SESSION_ID}`,
      rpcClient,
    })
    await screen.findByTestId(COMPOSER_DOCK_TEST_ID)

    act(() => {
      useStudioStore.getState().appendAgentStreamBatch([
        {
          seq: 11,
          sessionId: COMPANION_SESSION_ID,
          turnId: 'turn-live-plan',
          stepId: 'step-1',
          type: 'plan.submitted',
          payload: {
            planId: 'plan-live-1',
            title: '实时实施计划',
            plan: '## 步骤\n1. 修改代码\n2. 运行测试',
          },
          timestamp: FIXED_TIME_MS + 100,
        },
      ])
    })

    const detailPane = await screen.findByTestId(PLAN_DETAIL_PANE_TEST_ID)
    expect(detailPane.textContent).toContain('实时实施计划')
    expect(detailPane.textContent).toContain('修改代码')
    expect(await screen.findByTestId(PLAN_CARD_TEST_ID)).toBeTruthy()

    const paneExecuteButton = screen.getByTestId(PLAN_PANE_EXECUTE_BTN_TEST_ID)
    fireEvent.click(paneExecuteButton)

    await waitFor(() => expect(calls.executePlan).toHaveLength(1))
    expect(calls.executePlan[0]).toMatchObject({
      sessionId: COMPANION_SESSION_ID,
      planId: 'plan-live-1',
    })

    // Both inline card and side pane lock immediately to ✓ 已执行 with no executable button left.
    expect(await screen.findByTestId(PLAN_PANE_EXECUTED_BADGE_TEST_ID)).toBeTruthy()
    expect(screen.getByTestId(PLAN_PANE_EXECUTED_BADGE_TEST_ID).textContent).toContain(
      PLAN_EXECUTED_LABEL,
    )
    expect(screen.getByTestId(PLAN_EXECUTED_BADGE_TEST_ID).textContent).toContain(
      PLAN_EXECUTED_LABEL,
    )
    expect(screen.queryByTestId(PLAN_PANE_EXECUTE_BTN_TEST_ID)).toBeNull()
    expect(screen.queryByTestId(EXECUTE_PLAN_BTN_TEST_ID)).toBeNull()
  })

  it('submits plan mode via toggle or /plan prefix without rendering a 规划 badge on user bubbles', async () => {
    const planEvents: readonly ControlPlaneAgentEventItem[] = [
      {
        seq: 1,
        sessionId: ACTIVE_SESSION_ID,
        turnId: 'turn-plan-1',
        stepId: null,
        surface: 'webui',
        type: 'user.message',
        payload: { text: '设计迁移方案', executionMode: 'plan' },
        createdAt: FIXED_TIME_MS,
      },
      {
        seq: 2,
        sessionId: ACTIVE_SESSION_ID,
        turnId: 'turn-plan-1',
        stepId: 'step-1',
        surface: 'webui',
        type: 'assistant.message',
        payload: { text: '1. 备份现有数据\n2. 运行迁移脚本' },
        createdAt: FIXED_TIME_MS + 100,
      },
    ]

    const { rpcClient, calls } = createHarness({
      defaultModel: MOYUU_HYDROGEN_MODEL,
      sessions: [SAMPLE_SESSION],
      events: planEvents,
    })

    renderWorkspace(
      <AgentWorkspacePage rpcClient={rpcClient} initialSessionId={ACTIVE_SESSION_ID} />,
    )

    // Plan-mode user message bubble MUST NOT render a "规划" badge above the message text.
    const userMessageText = await screen.findByText('设计迁移方案')
    const userBubbleContainer = userMessageText.closest('div')?.parentElement
    expect(userBubbleContainer?.textContent).not.toContain('规划')

    // Toggle button activates plan mode and submits executionMode: 'plan'.
    const planToggle = screen.getByTestId(COMPOSER_PLAN_TOGGLE_TEST_ID)
    fireEvent.click(planToggle)
    expect(planToggle.getAttribute('aria-pressed')).toBe('true')
    submitComposerText('先调研依赖关系')
    await waitFor(() => expect(calls.submitMessage).toHaveLength(1))
    expect(calls.submitMessage[0]).toMatchObject({
      sessionId: ACTIVE_SESSION_ID,
      text: '先调研依赖关系',
      executionMode: 'plan',
    })

    // Toggle back to default, then inline /plan <task> strips the prefix and sends executionMode: 'plan'.
    fireEvent.click(planToggle)
    expect(planToggle.getAttribute('aria-pressed')).toBe('false')
    submitComposerText('/plan 设计迁移方案')

    await waitFor(() => expect(calls.submitMessage).toHaveLength(2))
    expect(calls.submitMessage[1]).toMatchObject({
      sessionId: ACTIVE_SESSION_ID,
      text: '设计迁移方案',
      executionMode: 'plan',
    })
    expect(screen.getByTestId(COMPOSER_PLAN_TOGGLE_TEST_ID).getAttribute('aria-pressed')).toBe(
      'true',
    )
  })
})

describe('AgentWorkspacePage quick reasoning labels & session rail title regressions', () => {
  it('renders clean quick reasoning dropdown option labels without a 思考: prefix', async () => {
    const { rpcClient } = createHarness({ defaultModel: MOYUU_HYDROGEN_MODEL })
    renderWorkspace(<AgentWorkspacePage rpcClient={rpcClient} />)

    const reasoningTrigger = await screen.findByLabelText(QUICK_REASONING_SELECT_LABEL)
    const listbox = openStudioSelectListbox(reasoningTrigger)
    const optionLabels = within(listbox)
      .getAllByRole('option')
      .map((option) => option.textContent?.trim())

    expect(optionLabels).toEqual([...EXPECTED_REASONING_OPTION_LABELS])
  })

  it('displays persisted session titles immediately without selection and updates live on session.title_updated', async () => {
    const titledSessions: readonly ControlPlaneAgentSessionSummary[] = [
      {
        ...SAMPLE_SESSION,
        id: ACTIVE_SESSION_ID,
        title: PERSISTED_TITLE_PRIMARY,
      },
      {
        ...SAMPLE_SESSION,
        id: SECOND_SESSION_ID,
        conversationKey: SECOND_SESSION_CONVERSATION_KEY,
        title: PERSISTED_TITLE_SECONDARY,
      },
    ]
    const { rpcClient } = createHarness({
      defaultModel: MOYUU_HYDROGEN_MODEL,
      sessions: titledSessions,
    })

    renderWorkspace(<AgentWorkspacePage rpcClient={rpcClient} />)

    ensureSessionHistoryRailOpen()
    expect(await screen.findByText(PERSISTED_TITLE_PRIMARY)).toBeTruthy()
    expect(await screen.findByText(PERSISTED_TITLE_SECONDARY)).toBeTruthy()
    expect(screen.queryByRole('button', { name: `归档会话 ${FALLBACK_SESSION_TITLE}` })).toBeNull()

    act(() => {
      useStudioStore.getState().appendAgentStreamBatch([
        {
          seq: LIVE_TITLE_EVENT_SEQ,
          sessionId: ACTIVE_SESSION_ID,
          turnId: LIVE_TITLE_TURN_ID,
          type: 'session.title_updated',
          payload: {
            title: LIVE_UPDATED_TITLE,
            source: 'agent',
          },
          timestamp: FIXED_TIME_MS + LIVE_TITLE_TIME_OFFSET_MS,
        },
      ])
    })

    expect(await screen.findByText(LIVE_UPDATED_TITLE)).toBeTruthy()
    expect(screen.queryByText(PERSISTED_TITLE_PRIMARY)).toBeNull()
    expect(screen.getByText(PERSISTED_TITLE_SECONDARY)).toBeTruthy()
  })
})
