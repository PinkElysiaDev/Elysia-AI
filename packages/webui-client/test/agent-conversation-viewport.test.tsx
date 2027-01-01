// @vitest-environment jsdom

import type {
  BuiltinRpcContractMap,
  BuiltinRpcKey,
  ControlPlaneAgentEventItem,
  ControlPlaneAgentSessionSummary,
  ControlPlaneLlmModelItem,
} from '@elysia-ai/webui/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AgentConversationViewport,
  type AgentConversationViewportProps,
} from '../src/components/agent/AgentConversationViewport.tsx'
import { StudioToaster } from '../src/components/ui/index.ts'
import type { ControlPlaneRpcClient } from '../src/lib/rpc-client.ts'
import {
  type LiveAgentStreamEvent,
  type StreamingAgentDraft,
  useStudioStore,
} from '../src/lib/store.ts'
import { AgentWorkspacePage } from '../src/pages/AgentWorkspacePage.tsx'

const SCROLL_VIEWPORT_TEST_ID = 'agent-conversation-scroll-viewport'
const REPLY_COMPLETED_PILL_TEST_ID = 'agent-reply-completed-pill'
const SCROLL_BOTTOM_PILL_TEST_ID = 'agent-scroll-bottom-pill'

const REPLY_COMPLETED_LABEL = '已完成回答 · 点击跳转最新'
const STREAMING_JUMP_LABEL = '正在生成 · 回到底部'
const COMPOSER_INPUT_LABEL = '对话输入框'
const SEND_BUTTON_LABEL = '发送'

const HISTORY_SESSION_ID = 'sess-history-1'
const STREAMING_SESSION_ID = 'sess-stream-1'
const WORKSPACE_SESSION_ID = 'sess-workspace-1'
const CREATED_SESSION_ID = 'sess-created-1'
const TEST_MODEL_ID = 'moyuu/gemini-4-hydrogen_as'
const NEW_TURN_ID = 'turn-new'
const LIVE_TURN_ID = 'turn-live'
const HISTORY_TURN_ID = 'turn-history'
const STREAM_STEP_ID = 'step-1'
const FIXED_TIME_MS = 1_700_000_000_000
const FOLLOW_UP_MESSAGE_TEXT = '请继续补充边界条件说明'

const VIEWPORT_CLIENT_HEIGHT_PX = 400
const INITIAL_HISTORY_SCROLL_HEIGHT_PX = 1200
const DRAFT_GROWTH_SCROLL_HEIGHT_PX = 1360
const LIVE_EVENT_GROWTH_SCROLL_HEIGHT_PX = 1520
const STREAM_SCROLL_HEIGHT_PX = 1200
const STREAM_SCROLLED_UP_TOP_PX = 100
const WORKSPACE_SCROLL_HEIGHT_PX = 1400
const WORKSPACE_SCROLLED_UP_TOP_PX = 80
const AUTO_CLEAR_SCROLL_HEIGHT_PX = 1600
const AUTO_CLEAR_SCROLLED_UP_TOP_PX = 100
const AUTO_CLEAR_NEAR_BOTTOM_TOP_PX = 1170
const STICKY_BOTTOM_THRESHOLD_PX = 48
const STICKY_WITHIN_THRESHOLD_TOP_PX = 1170
const STICKY_WITHIN_THRESHOLD_INITIAL_HEIGHT_PX = 1600
const STICKY_WITHIN_THRESHOLD_GROWN_HEIGHT_PX = 1750

const TEST_MODELS: readonly ControlPlaneLlmModelItem[] = [
  {
    id: TEST_MODEL_ID,
    providerId: 'moyuu',
    modelName: 'gemini-4-hydrogen_as',
    displayName: 'gemini-4-hydrogen_as',
    contextWindow: 131_072,
    supportsReasoning: true,
    supportsVision: true,
  },
]

const WORKSPACE_SESSION: ControlPlaneAgentSessionSummary = {
  id: WORKSPACE_SESSION_ID,
  conversationKey: 'webui:owner:viewport-test',
  platform: 'webui',
  botId: 'control-plane',
  channelId: 'console',
  threadId: null,
  ownerUserId: 'u-owner',
  modelId: TEST_MODEL_ID,
  status: 'active',
  lastSeq: 3,
  tokenUsage: {
    uncachedInput: 400,
    cacheRead: 100,
    cacheWrite: 0,
    output: 180,
    reasoning: 40,
  },
  createdAt: FIXED_TIME_MS,
  updatedAt: FIXED_TIME_MS,
}

interface ScrollMetricsController {
  readonly element: HTMLElement
  readonly scrollToMock: ReturnType<typeof vi.fn>
  getScrollHeight: () => number
  setScrollHeight: (nextHeight: number) => void
  setClientHeight: (nextHeight: number) => void
  getScrollTop: () => number
  setScrollTop: (nextTop: number) => void
  scrollToTop: (nextTop: number) => void
}

interface WorkspaceHarness {
  readonly rpcClient: ControlPlaneRpcClient
  readonly submittedMessages: BuiltinRpcContractMap['agent/submitMessage']['input'][]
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

function buildPersistedEvent(
  overrides: Partial<ControlPlaneAgentEventItem> &
    Pick<ControlPlaneAgentEventItem, 'seq' | 'sessionId' | 'turnId' | 'type'>,
): ControlPlaneAgentEventItem {
  return {
    stepId: null,
    surface: 'webui',
    payload: {},
    createdAt: FIXED_TIME_MS + overrides.seq * 100,
    ...overrides,
  }
}

function buildLiveEvent(
  overrides: Partial<LiveAgentStreamEvent> &
    Pick<LiveAgentStreamEvent, 'seq' | 'sessionId' | 'turnId' | 'type'>,
): LiveAgentStreamEvent {
  return {
    stepId: STREAM_STEP_ID,
    timestamp: FIXED_TIME_MS + overrides.seq * 100,
    ...overrides,
  }
}

function buildStreamingDraft(params: {
  readonly sessionId: string
  readonly turnId: string
  readonly text: string
  readonly isComplete?: boolean
}): StreamingAgentDraft {
  return {
    sessionId: params.sessionId,
    turnId: params.turnId,
    stepId: STREAM_STEP_ID,
    text: params.text,
    thinking: '',
    isComplete: params.isComplete ?? false,
    updatedAt: FIXED_TIME_MS + 500,
  }
}

function installScrollMetrics(
  element: HTMLElement,
  initial: {
    readonly scrollHeight: number
    readonly clientHeight: number
    readonly scrollTop: number
  },
): ScrollMetricsController {
  let scrollHeight = initial.scrollHeight
  let clientHeight = initial.clientHeight
  let scrollTop = initial.scrollTop

  Object.defineProperty(element, 'scrollHeight', {
    configurable: true,
    get: () => scrollHeight,
  })
  Object.defineProperty(element, 'clientHeight', {
    configurable: true,
    get: () => clientHeight,
  })
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = value
    },
  })

  const scrollToMock = vi.fn((options?: ScrollToOptions) => {
    if (typeof options?.top === 'number') {
      scrollTop = options.top
    }
  })
  Object.defineProperty(element, 'scrollTo', {
    configurable: true,
    value: scrollToMock,
  })

  return {
    element,
    scrollToMock,
    getScrollHeight: () => scrollHeight,
    setScrollHeight: (nextHeight: number) => {
      scrollHeight = nextHeight
    },
    setClientHeight: (nextHeight: number) => {
      clientHeight = nextHeight
    },
    getScrollTop: () => scrollTop,
    setScrollTop: (nextTop: number) => {
      scrollTop = nextTop
    },
    scrollToTop: (nextTop: number) => {
      scrollTop = nextTop
      fireEvent.scroll(element)
    },
  }
}

function buildViewportElement(
  overrides: Partial<AgentConversationViewportProps> &
    Pick<AgentConversationViewportProps, 'sessionId'>,
): JSX.Element {
  return (
    <AgentConversationViewport
      isStreaming={false}
      isSubmitting={false}
      isLoadingEarlier={false}
      userSubmitGeneration={0}
      persistedEvents={[]}
      liveEvents={[]}
      streamingDrafts={[]}
      {...overrides}
    >
      <div data-testid="timeline-sentinel">conversation content</div>
    </AgentConversationViewport>
  )
}

function createNoRetryQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
}

function createWorkspaceHarness(
  initialEvents: readonly ControlPlaneAgentEventItem[],
): WorkspaceHarness {
  const submittedMessages: BuiltinRpcContractMap['agent/submitMessage']['input'][] = []
  const rpcClient = {
    async call<K extends BuiltinRpcKey>(
      rpcKey: K,
      input: BuiltinRpcContractMap[K]['input'],
    ): Promise<BuiltinRpcContractMap[K]['output']> {
      if (rpcKey === 'llm/listModels') {
        return {
          defaultModel: TEST_MODEL_ID,
          items: TEST_MODELS,
        } as BuiltinRpcContractMap[K]['output']
      }
      if (rpcKey === 'agent/listTools') {
        return { items: [] } as BuiltinRpcContractMap[K]['output']
      }
      if (rpcKey === 'agent/listSkills') {
        return { items: [] } as BuiltinRpcContractMap[K]['output']
      }
      if (rpcKey === 'agent/listSessions') {
        return {
          items: [WORKSPACE_SESSION],
          nextCursor: null,
        } as BuiltinRpcContractMap[K]['output']
      }
      if (rpcKey === 'agent/getThread') {
        return {
          session: WORKSPACE_SESSION,
          events: initialEvents,
          nextCursor: null,
        } as BuiltinRpcContractMap[K]['output']
      }
      if (rpcKey === 'approvals/list') {
        return { items: [] } as BuiltinRpcContractMap[K]['output']
      }
      if (rpcKey === 'config/getMasked') {
        return {
          rev: 1,
          snapshotHash: 'hash-1',
          rawJsonc: '{}',
          data: {},
          secretKeys: [],
        } as BuiltinRpcContractMap[K]['output']
      }
      if (rpcKey === 'plugins/catalog') {
        return { items: [] } as BuiltinRpcContractMap[K]['output']
      }
      if (rpcKey === 'agent/submitMessage') {
        const submitInput = input as BuiltinRpcContractMap['agent/submitMessage']['input']
        submittedMessages.push(submitInput)
        return {
          sessionId: submitInput.sessionId ?? CREATED_SESSION_ID,
          turnId: NEW_TURN_ID,
          isQueued: true,
        } as BuiltinRpcContractMap[K]['output']
      }
      throw new Error(`Unexpected RPC call: ${rpcKey}`)
    },
  } as unknown as ControlPlaneRpcClient

  return { rpcClient, submittedMessages }
}

function renderWorkspacePage(rpcClient: ControlPlaneRpcClient, sessionId: string): void {
  const queryClient = createNoRetryQueryClient()
  render(
    <QueryClientProvider client={queryClient}>
      <AgentWorkspacePage rpcClient={rpcClient} initialSessionId={sessionId} />
      <StudioToaster />
    </QueryClientProvider>,
  )
}

function submitComposerMessage(text: string): void {
  fireEvent.change(screen.getByLabelText(COMPOSER_INPUT_LABEL), {
    target: { value: text },
  })
  fireEvent.click(screen.getByRole('button', { name: SEND_BUTTON_LABEL }))
}

describe('AgentConversationViewport auto-scroll and reply-completed pill', () => {
  it('pins to bottom on historical turn.completed hydration without false pill and follows live chunks while pinned', async () => {
    const historicalEvents: readonly ControlPlaneAgentEventItem[] = [
      buildPersistedEvent({
        seq: 1,
        sessionId: HISTORY_SESSION_ID,
        turnId: HISTORY_TURN_ID,
        type: 'user.message',
        payload: { text: '历史提问' },
      }),
      buildPersistedEvent({
        seq: 2,
        sessionId: HISTORY_SESSION_ID,
        turnId: HISTORY_TURN_ID,
        type: 'assistant.message',
        payload: { text: '历史回答内容' },
      }),
      buildPersistedEvent({
        seq: 3,
        sessionId: HISTORY_SESSION_ID,
        turnId: HISTORY_TURN_ID,
        type: 'turn.completed',
        payload: {},
      }),
    ]

    const { rerender } = render(buildViewportElement({ sessionId: null }))
    const metrics = installScrollMetrics(screen.getByTestId(SCROLL_VIEWPORT_TEST_ID), {
      scrollHeight: INITIAL_HISTORY_SCROLL_HEIGHT_PX,
      clientHeight: VIEWPORT_CLIENT_HEIGHT_PX,
      scrollTop: 0,
    })

    // Switching into a session carrying historical turn.completed must pin to bottom with no pill.
    rerender(
      buildViewportElement({
        sessionId: HISTORY_SESSION_ID,
        persistedEvents: historicalEvents,
      }),
    )

    expect(metrics.getScrollTop()).toBe(INITIAL_HISTORY_SCROLL_HEIGHT_PX)
    expect(screen.queryByTestId(REPLY_COMPLETED_PILL_TEST_ID)).toBeNull()
    expect(screen.queryByTestId(SCROLL_BOTTOM_PILL_TEST_ID)).toBeNull()

    // While pinned at bottom, appending streaming draft chunks auto-follows without showing a pill.
    metrics.setScrollHeight(DRAFT_GROWTH_SCROLL_HEIGHT_PX)
    rerender(
      buildViewportElement({
        sessionId: HISTORY_SESSION_ID,
        persistedEvents: historicalEvents,
        isStreaming: true,
        streamingDrafts: [
          buildStreamingDraft({
            sessionId: HISTORY_SESSION_ID,
            turnId: LIVE_TURN_ID,
            text: '正在流式生成第一段回答',
          }),
        ],
      }),
    )

    expect(metrics.getScrollTop()).toBe(DRAFT_GROWTH_SCROLL_HEIGHT_PX)
    expect(screen.queryByTestId(REPLY_COMPLETED_PILL_TEST_ID)).toBeNull()
    expect(screen.queryByTestId(SCROLL_BOTTOM_PILL_TEST_ID)).toBeNull()

    // Appending a live assistant event while still pinned keeps scrollTop glued to scrollHeight.
    metrics.setScrollHeight(LIVE_EVENT_GROWTH_SCROLL_HEIGHT_PX)
    rerender(
      buildViewportElement({
        sessionId: HISTORY_SESSION_ID,
        persistedEvents: historicalEvents,
        isStreaming: true,
        liveEvents: [
          buildLiveEvent({
            seq: 4,
            sessionId: HISTORY_SESSION_ID,
            turnId: LIVE_TURN_ID,
            type: 'assistant.message',
            text: '实时补充的完整回答段落',
          }),
        ],
      }),
    )

    expect(metrics.getScrollTop()).toBe(LIVE_EVENT_GROWTH_SCROLL_HEIGHT_PX)
    expect(screen.queryByTestId(REPLY_COMPLETED_PILL_TEST_ID)).toBeNull()
    expect(screen.queryByTestId(SCROLL_BOTTOM_PILL_TEST_ID)).toBeNull()

    // Distance strictly within the 48px sticky threshold still auto-follows incoming chunks.
    metrics.setScrollHeight(STICKY_WITHIN_THRESHOLD_INITIAL_HEIGHT_PX)
    metrics.scrollToTop(STICKY_WITHIN_THRESHOLD_TOP_PX)
    const distanceFromBottom =
      STICKY_WITHIN_THRESHOLD_INITIAL_HEIGHT_PX -
      STICKY_WITHIN_THRESHOLD_TOP_PX -
      VIEWPORT_CLIENT_HEIGHT_PX
    expect(distanceFromBottom).toBeLessThanOrEqual(STICKY_BOTTOM_THRESHOLD_PX)

    metrics.setScrollHeight(STICKY_WITHIN_THRESHOLD_GROWN_HEIGHT_PX)
    rerender(
      buildViewportElement({
        sessionId: HISTORY_SESSION_ID,
        persistedEvents: historicalEvents,
        isStreaming: true,
        streamingDrafts: [
          buildStreamingDraft({
            sessionId: HISTORY_SESSION_ID,
            turnId: LIVE_TURN_ID,
            text: '仍在底部阈值内的追加片段',
          }),
        ],
      }),
    )

    await waitFor(() => {
      expect(metrics.getScrollTop()).toBe(STICKY_WITHIN_THRESHOLD_GROWN_HEIGHT_PX)
    })
    expect(screen.queryByTestId(SCROLL_BOTTOM_PILL_TEST_ID)).toBeNull()
    expect(screen.queryByTestId(REPLY_COMPLETED_PILL_TEST_ID)).toBeNull()
  })

  it('pauses auto-follow on upward scroll, shows completion pill when turn finishes, and jumps to latest on click', async () => {
    const { rerender } = render(
      buildViewportElement({
        sessionId: STREAMING_SESSION_ID,
        isStreaming: true,
        streamingDrafts: [
          buildStreamingDraft({
            sessionId: STREAMING_SESSION_ID,
            turnId: LIVE_TURN_ID,
            text: '初始流式内容',
          }),
        ],
      }),
    )
    const metrics = installScrollMetrics(screen.getByTestId(SCROLL_VIEWPORT_TEST_ID), {
      scrollHeight: STREAM_SCROLL_HEIGHT_PX,
      clientHeight: VIEWPORT_CLIENT_HEIGHT_PX,
      scrollTop: STREAM_SCROLL_HEIGHT_PX,
    })

    // User scrolls upward far from the bottom during an active stream.
    metrics.scrollToTop(STREAM_SCROLLED_UP_TOP_PX)
    const streamingPill = await screen.findByTestId(SCROLL_BOTTOM_PILL_TEST_ID)
    expect(streamingPill.textContent).toContain(STREAMING_JUMP_LABEL)

    // Subsequent streaming chunks must NOT yank scrollTop back to scrollHeight.
    rerender(
      buildViewportElement({
        sessionId: STREAMING_SESSION_ID,
        isStreaming: true,
        streamingDrafts: [
          buildStreamingDraft({
            sessionId: STREAMING_SESSION_ID,
            turnId: LIVE_TURN_ID,
            text: '初始流式内容，继续追加更多字符确保不会抢回滚动条',
          }),
        ],
      }),
    )

    expect(metrics.getScrollTop()).toBe(STREAM_SCROLLED_UP_TOP_PX)
    expect(screen.getByTestId(SCROLL_BOTTOM_PILL_TEST_ID).textContent).toContain(
      STREAMING_JUMP_LABEL,
    )

    // Transition isStreaming true -> false and emit turn.completed live event.
    rerender(
      buildViewportElement({
        sessionId: STREAMING_SESSION_ID,
        isStreaming: false,
        streamingDrafts: [],
        liveEvents: [
          buildLiveEvent({
            seq: 10,
            sessionId: STREAMING_SESSION_ID,
            turnId: LIVE_TURN_ID,
            type: 'turn.completed',
          }),
        ],
      }),
    )

    const completedPill = await screen.findByTestId(REPLY_COMPLETED_PILL_TEST_ID)
    expect(completedPill.textContent).toContain(REPLY_COMPLETED_LABEL)
    expect(metrics.getScrollTop()).toBe(STREAM_SCROLLED_UP_TOP_PX)

    // Clicking the completion pill jumps back to latest and dismisses the pill.
    fireEvent.click(completedPill)

    expect(metrics.scrollToMock).toHaveBeenCalledWith({
      top: STREAM_SCROLL_HEIGHT_PX,
      behavior: 'smooth',
    })
    expect(metrics.getScrollTop()).toBe(STREAM_SCROLL_HEIGHT_PX)
    await waitFor(() => {
      expect(screen.queryByTestId(REPLY_COMPLETED_PILL_TEST_ID)).toBeNull()
    })
  })

  it('jumps to bottom and dismisses floating pill when submitting a new message from AgentWorkspacePage while scrolled up', async () => {
    const initialEvents: readonly ControlPlaneAgentEventItem[] = [
      buildPersistedEvent({
        seq: 1,
        sessionId: WORKSPACE_SESSION_ID,
        turnId: HISTORY_TURN_ID,
        type: 'user.message',
        payload: { text: '请说明会话滚动策略' },
      }),
      buildPersistedEvent({
        seq: 2,
        sessionId: WORKSPACE_SESSION_ID,
        turnId: HISTORY_TURN_ID,
        type: 'assistant.message',
        payload: { text: '当用户上翻历史时，新回答不会抢占滚动条。' },
      }),
      buildPersistedEvent({
        seq: 3,
        sessionId: WORKSPACE_SESSION_ID,
        turnId: HISTORY_TURN_ID,
        type: 'turn.completed',
        payload: {},
      }),
    ]

    const harness = createWorkspaceHarness(initialEvents)
    renderWorkspacePage(harness.rpcClient, WORKSPACE_SESSION_ID)

    await screen.findByText('当用户上翻历史时，新回答不会抢占滚动条。')
    const metrics = installScrollMetrics(screen.getByTestId(SCROLL_VIEWPORT_TEST_ID), {
      scrollHeight: WORKSPACE_SCROLL_HEIGHT_PX,
      clientHeight: VIEWPORT_CLIENT_HEIGHT_PX,
      scrollTop: WORKSPACE_SCROLL_HEIGHT_PX,
    })

    // Scroll upward and deliver a live turn completion so the reply-completed pill appears.
    metrics.scrollToTop(WORKSPACE_SCROLLED_UP_TOP_PX)
    act(() => {
      useStudioStore.setState({
        liveAgentEventsBySession: {
          [WORKSPACE_SESSION_ID]: [
            buildLiveEvent({
              seq: 4,
              sessionId: WORKSPACE_SESSION_ID,
              turnId: LIVE_TURN_ID,
              type: 'assistant.message',
              text: '新的完成回复',
            }),
            buildLiveEvent({
              seq: 5,
              sessionId: WORKSPACE_SESSION_ID,
              turnId: LIVE_TURN_ID,
              type: 'turn.completed',
            }),
          ],
        },
      })
    })

    const completedPill = await screen.findByTestId(REPLY_COMPLETED_PILL_TEST_ID)
    expect(completedPill.textContent).toContain(REPLY_COMPLETED_LABEL)

    // Submitting a new message from the composer must immediately jump to bottom and clear the pill.
    submitComposerMessage(FOLLOW_UP_MESSAGE_TEXT)

    await waitFor(() => {
      expect(metrics.scrollToMock).toHaveBeenCalledWith({
        top: WORKSPACE_SCROLL_HEIGHT_PX,
        behavior: 'smooth',
      })
    })
    expect(metrics.getScrollTop()).toBe(WORKSPACE_SCROLL_HEIGHT_PX)
    await waitFor(() => {
      expect(screen.queryByTestId(REPLY_COMPLETED_PILL_TEST_ID)).toBeNull()
      expect(screen.queryByTestId(SCROLL_BOTTOM_PILL_TEST_ID)).toBeNull()
      expect(harness.submittedMessages.length).toBe(1)
    })
    expect(harness.submittedMessages[0]?.text).toBe(FOLLOW_UP_MESSAGE_TEXT)
  })

  it('auto-clears the reply-completed pill when the user manually scrolls back within 48px of bottom', async () => {
    const { rerender } = render(
      buildViewportElement({
        sessionId: STREAMING_SESSION_ID,
        isStreaming: true,
        streamingDrafts: [
          buildStreamingDraft({
            sessionId: STREAMING_SESSION_ID,
            turnId: LIVE_TURN_ID,
            text: '等待用户回到底部的流式回复',
          }),
        ],
      }),
    )
    const metrics = installScrollMetrics(screen.getByTestId(SCROLL_VIEWPORT_TEST_ID), {
      scrollHeight: AUTO_CLEAR_SCROLL_HEIGHT_PX,
      clientHeight: VIEWPORT_CLIENT_HEIGHT_PX,
      scrollTop: AUTO_CLEAR_SCROLL_HEIGHT_PX,
    })

    metrics.scrollToTop(AUTO_CLEAR_SCROLLED_UP_TOP_PX)
    await screen.findByTestId(SCROLL_BOTTOM_PILL_TEST_ID)

    rerender(
      buildViewportElement({
        sessionId: STREAMING_SESSION_ID,
        isStreaming: false,
        streamingDrafts: [],
        liveEvents: [
          buildLiveEvent({
            seq: 20,
            sessionId: STREAMING_SESSION_ID,
            turnId: LIVE_TURN_ID,
            type: 'turn.completed',
          }),
        ],
      }),
    )

    await screen.findByTestId(REPLY_COMPLETED_PILL_TEST_ID)

    // Scroll back within 30px of bottom (<= 48px threshold) without clicking the pill.
    const remainingDistance =
      AUTO_CLEAR_SCROLL_HEIGHT_PX - AUTO_CLEAR_SCROLLED_UP_TOP_PX - VIEWPORT_CLIENT_HEIGHT_PX
    expect(remainingDistance).toBeGreaterThan(STICKY_BOTTOM_THRESHOLD_PX)
    expect(
      AUTO_CLEAR_SCROLL_HEIGHT_PX - AUTO_CLEAR_NEAR_BOTTOM_TOP_PX - VIEWPORT_CLIENT_HEIGHT_PX,
    ).toBeLessThanOrEqual(STICKY_BOTTOM_THRESHOLD_PX)

    metrics.scrollToTop(AUTO_CLEAR_NEAR_BOTTOM_TOP_PX)

    await waitFor(() => {
      expect(screen.queryByTestId(REPLY_COMPLETED_PILL_TEST_ID)).toBeNull()
    })
  })
})
