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
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioToaster } from '../src/components/ui/index.ts'
import type { ControlPlaneRpcClient } from '../src/lib/rpc-client.ts'
import { useStudioStore } from '../src/lib/store.ts'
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

const SAMPLE_TOOLS = [
  { name: 'read_file', description: '读取文件', riskLevel: 'low' },
  { name: 'web.fetch', description: '抓取网页', riskLevel: 'medium' },
] as const

const SAMPLE_SKILLS = [{ name: 'daily-summary', description: '每日总结' }] as const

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
  useStudioStore.setState({
    pendingApprovals: [],
    liveAgentEventsBySession: {},
    streamingDraftsBySession: {},
  })
  vi.restoreAllMocks()
})

function renderWorkspace(element: JSX.Element): void {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
  render(
    <QueryClientProvider client={queryClient}>
      {element}
      <StudioToaster />
    </QueryClientProvider>,
  )
}

interface RecordedCalls {
  readonly submitMessage: BuiltinRpcContractMap['agent/submitMessage']['input'][]
  readonly setDefaultModel: BuiltinRpcContractMap['llm/setDefaultModel']['input'][]
  readonly archiveSession: BuiltinRpcContractMap['agent/archiveSession']['input'][]
  readonly forkSession: BuiltinRpcContractMap['agent/forkSession']['input'][]
  readonly resolveApproval: BuiltinRpcContractMap['approvals/resolve']['input'][]
}

interface HarnessConfig {
  readonly defaultModel: string
  readonly sessions: readonly ControlPlaneAgentSessionSummary[]
  readonly events: readonly ControlPlaneAgentEventItem[]
  readonly approvals: readonly ControlPlaneApprovalItem[]
}

function dispatchMockQueryRpc(rpcKey: BuiltinRpcKey, config: HarnessConfig): unknown | undefined {
  if (rpcKey === 'llm/listModels') {
    return { defaultModel: config.defaultModel, items: MOYUU_MODELS }
  }
  if (rpcKey === 'agent/listTools') return { items: SAMPLE_TOOLS }
  if (rpcKey === 'agent/listSkills') return { items: SAMPLE_SKILLS }
  if (rpcKey === 'agent/listSessions') return { items: config.sessions, nextCursor: null }
  if (rpcKey === 'agent/getThread') {
    return {
      session: config.sessions[0] ?? SAMPLE_SESSION,
      events: config.events,
      nextCursor: null,
    }
  }
  if (rpcKey === 'approvals/list') return { items: config.approvals }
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

function createHarness(options?: {
  readonly defaultModel?: string
  readonly sessions?: readonly ControlPlaneAgentSessionSummary[]
  readonly events?: readonly ControlPlaneAgentEventItem[]
  readonly approvals?: readonly ControlPlaneApprovalItem[]
}): { readonly rpcClient: ControlPlaneRpcClient; readonly calls: RecordedCalls } {
  const calls: RecordedCalls = {
    submitMessage: [],
    setDefaultModel: [],
    archiveSession: [],
    forkSession: [],
    resolveApproval: [],
  }
  const config: HarnessConfig = {
    defaultModel: options?.defaultModel ?? STALE_DEFAULT_MODEL,
    sessions: options?.sessions ?? [],
    events: options?.events ?? [],
    approvals: options?.approvals ?? [],
  }

  const rpcClient: ControlPlaneRpcClient = {
    async call<K extends BuiltinRpcKey>(
      rpcKey: K,
      input: BuiltinRpcContractMap[K]['input'],
    ): Promise<BuiltinRpcContractMap[K]['output']> {
      const queryResult = dispatchMockQueryRpc(rpcKey, config)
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

    await waitFor(() => {
      const modelButton = screen.getByLabelText('选择对话模型') as HTMLButtonElement
      expect(modelButton.value).toBe(MOYUU_HYDROGEN_MODEL)
    })

    fireEvent.change(screen.getByLabelText('对话输入框'), { target: { value: '你好 Gemini' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => expect(calls.submitMessage).toHaveLength(1))
    expect(calls.submitMessage[0]).toEqual({
      text: '你好 Gemini',
      modelId: MOYUU_HYDROGEN_MODEL,
    })
  })

  it('forwards full session tuning overrides from AgentTuningDrawer and calls llm/setDefaultModel', async () => {
    const { rpcClient, calls } = createHarness({ defaultModel: STALE_DEFAULT_MODEL })
    renderWorkspace(<AgentWorkspacePage rpcClient={rpcClient} />)

    await waitFor(() => {
      expect((screen.getByLabelText('选择对话模型') as HTMLButtonElement).value).toBe(
        MOYUU_HYDROGEN_MODEL,
      )
    })

    fireEvent.click(screen.getByTestId('agent-tuning-open-btn'))
    const drawer = await screen.findByTestId('agent-tuning-drawer')

    fireEvent.click(within(drawer).getByRole('button', { name: '设为全局默认模型' }))
    await waitFor(() => expect(calls.setDefaultModel).toEqual([{ modelId: MOYUU_HYDROGEN_MODEL }]))

    fireEvent.change(within(drawer).getByLabelText('会话系统提示词'), {
      target: { value: '保持简洁并给出代码示例' },
    })
    fireEvent.click(within(drawer).getByRole('button', { name: '高' }))
    fireEvent.click(within(drawer).getByRole('button', { name: '自定义' }))
    fireEvent.change(within(drawer).getByLabelText('采样温度滑块'), { target: { value: '0.3' } })
    fireEvent.change(within(drawer).getByLabelText('最大输出 Token'), {
      target: { value: '4096' },
    })
    fireEvent.change(within(drawer).getByLabelText('单轮最大工具步数'), {
      target: { value: '12' },
    })
    fireEvent.click(within(drawer).getByRole('switch', { name: '工具开关 web.fetch' }))
    fireEvent.click(within(drawer).getByRole('switch', { name: '启用会话长期记忆' }))
    fireEvent.click(within(drawer).getByLabelText('关闭'))

    fireEvent.change(screen.getByLabelText('对话输入框'), { target: { value: '测试调优参数' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => expect(calls.submitMessage).toHaveLength(1))
    expect(calls.submitMessage[0]).toEqual({
      text: '测试调优参数',
      modelId: MOYUU_HYDROGEN_MODEL,
      systemPrompt: '保持简洁并给出代码示例',
      reasoningEffort: 'high',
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
    const argsDrawer = await screen.findByTestId('approval-args-slide-over')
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
    const historyOpenButton = screen.queryByRole('button', { name: '会话历史' })
    if (historyOpenButton?.getAttribute('aria-pressed') === 'false') {
      fireEvent.click(historyOpenButton)
    }
    const archiveButton = await screen.findByRole('button', { name: /归档会话/ })
    fireEvent.click(archiveButton)
    await waitFor(() => expect(calls.archiveSession).toEqual([{ sessionId: ACTIVE_SESSION_ID }]))
  })
})
