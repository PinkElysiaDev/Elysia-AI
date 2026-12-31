// @vitest-environment jsdom

import type { ControlPlaneAgentEventItem } from '@elysia-ai/webui/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentMessageTimeline } from '../src/components/agent/AgentMessageTimeline.tsx'
import {
  buildSubmitTuningPayload,
  DEFAULT_SESSION_TUNING,
} from '../src/components/agent/agent-session-tuning.ts'
import { StudioToaster } from '../src/components/ui/index.ts'
import { resolvePluginIcon } from '../src/lib/plugin-icons.tsx'
import {
  PLUGIN_PACKAGE_HARNESS,
  PLUGIN_PACKAGE_SUPER_AGENT,
  resolveDefaultTabId,
  TAB_SUPER_AGENT_AUTOMATIONS,
  TAB_SUPER_AGENT_TOWER,
} from '../src/lib/plugin-workbench-tabs.ts'
import type { ControlPlaneRpcClient } from '../src/lib/rpc-client.ts'
import {
  type SuperAgentOverviewSnapshot,
  SuperAgentWorkbenchPane,
} from '../src/pages/super-agent/SuperAgentWorkbenchPane.tsx'

const FIXED_TIME_MS = 1_700_000_000_000
const EVENT_TIME_STEP_MS = 100
const SESSION_ID = 'sess-super-1'
const TURN_ID = 'turn-1'
const STEP_ID = 'step-1'
const WEBUI_SURFACE = 'webui'
const ONE_HOUR_MS = 3_600_000
const THIRTY_MINUTES_MS = 1_800_000
const TWO_HOURS_MS = 7_200_000
const DEFAULT_MAX_STEPS = 16
const HARNESS_DIFF_CARD_TEST_ID = 'harness-diff-card'
const HARNESS_TODO_CARD_TEST_ID = 'harness-todo-card'
const HARNESS_QUESTION_CARD_TEST_ID = 'harness-question-card'
const PLAN_CARD_TEST_ID = 'agent-plan-card'
const OPEN_PLAN_PANE_BTN_TEST_ID = 'agent-open-plan-pane-btn'
const EXECUTE_PLAN_BTN_TEST_ID = 'agent-execute-plan-btn'
const PLAN_EXECUTED_BADGE_TEST_ID = 'agent-plan-executed-badge'

function createEvent(
  seq: number,
  type: ControlPlaneAgentEventItem['type'],
  payload: Record<string, unknown>,
): ControlPlaneAgentEventItem {
  return {
    seq,
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    stepId: STEP_ID,
    surface: WEBUI_SURFACE,
    type,
    payload,
    createdAt: FIXED_TIME_MS + seq * EVENT_TIME_STEP_MS,
  }
}

function renderWithQuery(element: JSX.Element): void {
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

function renderTimeline(
  events: readonly ControlPlaneAgentEventItem[],
  callbacks?: {
    readonly onSendPrompt?: (prompt: string) => void
    readonly onOpenPlan?: (planId: string) => void
    readonly onExecutePlan?: (planId: string) => void
  },
): void {
  renderWithQuery(
    <AgentMessageTimeline
      persistedEvents={events}
      liveEvents={[]}
      streamingDrafts={[]}
      isReadOnly={false}
      isSubmitting={false}
      onSendPrompt={callbacks?.onSendPrompt ?? vi.fn()}
      onOpenPlan={callbacks?.onOpenPlan}
      onExecutePlan={callbacks?.onExecutePlan}
    />,
  )
}

function createMockRpcClient(overview: SuperAgentOverviewSnapshot): {
  readonly callRaw: ReturnType<typeof vi.fn>
  readonly rpcClient: ControlPlaneRpcClient
} {
  const callRaw = vi.fn(async (rpcKey: string, _input: unknown) => {
    if (rpcKey === 'superAgent/getOverview') return overview
    if (rpcKey === 'superAgent/markReportRead') return { updated: 1 }
    return {}
  })
  return {
    callRaw,
    rpcClient: { callRaw, call: callRaw } as unknown as ControlPlaneRpcClient,
  }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('AgentMessageTimeline Harness rich tool cards', () => {
  it('renders file_mutation diff card with counts and syntax-colored lines', () => {
    const events: readonly ControlPlaneAgentEventItem[] = [
      createEvent(1, 'tool.call', {
        toolCallId: 'call-edit-1',
        toolName: 'edit',
        input: { filePath: 'src/demo.ts' },
      }),
      createEvent(2, 'tool.result', {
        toolCallId: 'call-edit-1',
        toolName: 'edit',
        content: 'Updated src/demo.ts',
        metadata: {
          kind: 'file_mutation',
          operation: 'edit',
          filePath: 'src/demo.ts',
          linesAdded: 2,
          linesRemoved: 1,
          diff: '@@ -1,2 +1,3 @@\n-const a = 1\n+const a = 2\n+const b = 3',
        },
      }),
    ]

    renderTimeline(events)

    const diffCard = screen.getByTestId(HARNESS_DIFF_CARD_TEST_ID)
    expect(diffCard.textContent).toContain('编辑')
    expect(diffCard.textContent).toContain('src/demo.ts')
    expect(diffCard.textContent).toContain('+2')
    expect(diffCard.textContent).toContain('-1')
    expect(diffCard.textContent).toContain('@@ -1,2 +1,3 @@')
  })

  it('renders patch_mutation diff card for multi-file patches', () => {
    const events: readonly ControlPlaneAgentEventItem[] = [
      createEvent(1, 'tool.result', {
        toolCallId: 'call-patch-1',
        toolName: 'apply_patch',
        content: 'Applied patch',
        metadata: {
          kind: 'patch_mutation',
          files: [
            { filePath: 'a.ts', operation: 'add', linesAdded: 4, linesRemoved: 0 },
            { filePath: 'b.ts', operation: 'update', linesAdded: 1, linesRemoved: 2 },
          ],
        },
      }),
    ]

    renderTimeline(events)

    const diffCard = screen.getByTestId(HARNESS_DIFF_CARD_TEST_ID)
    expect(diffCard.textContent).toContain('补丁')
    expect(diffCard.textContent).toContain('a.ts')
    expect(diffCard.textContent).toContain('b.ts')
  })

  it('renders todo_list card with completed ratio', () => {
    const events: readonly ControlPlaneAgentEventItem[] = [
      createEvent(1, 'tool.call', {
        toolCallId: 'call-todo-1',
        toolName: 'todo_write',
      }),
      createEvent(2, 'tool.result', {
        toolCallId: 'call-todo-1',
        toolName: 'todo_write',
        result: {
          metadata: {
            kind: 'todo_list',
            todos: [
              { id: 't1', content: '分析代码结构', status: 'completed' },
              { id: 't2', content: '实现 UI 卡片', status: 'in_progress', priority: 'high' },
              { id: 't3', content: '补充单元测试', status: 'pending' },
            ],
          },
        },
      }),
    ]

    renderTimeline(events)

    const todoCard = screen.getByTestId(HARNESS_TODO_CARD_TEST_ID)
    expect(todoCard.textContent).toContain('任务清单')
    expect(todoCard.textContent).toContain('已完成 1 / 3')
    expect(todoCard.textContent).toContain('分析代码结构')
    expect(todoCard.textContent).toContain('实现 UI 卡片')
  })

  it('renders interactive ask_user_question card and submits formatted answer', () => {
    const onSendPrompt = vi.fn()
    const events: readonly ControlPlaneAgentEventItem[] = [
      createEvent(1, 'tool.call', {
        toolCallId: 'call-q-1',
        toolName: 'ask_user_question',
      }),
      createEvent(2, 'tool.result', {
        toolCallId: 'call-q-1',
        toolName: 'ask_user_question',
        metadata: {
          kind: 'ask_user_question',
          questions: [
            {
              id: 'q1',
              question: '偏好哪种测试策略？',
              options: ['单元测试', '集成测试'],
              isMultiSelect: false,
            },
          ],
        },
      }),
    ]

    renderTimeline(events, { onSendPrompt })

    const questionCard = screen.getByTestId(HARNESS_QUESTION_CARD_TEST_ID)
    expect(questionCard.textContent).toContain('偏好哪种测试策略？')

    fireEvent.click(screen.getByRole('button', { name: '单元测试' }))
    fireEvent.change(screen.getByPlaceholderText('补充说明…'), {
      target: { value: '优先覆盖核心路径' },
    })
    const submitButton = screen.getByRole('button', { name: '提交回答' })
    fireEvent.click(submitButton)

    expect(onSendPrompt).toHaveBeenCalledTimes(1)
    expect(onSendPrompt).toHaveBeenCalledWith(
      '1. 偏好哪种测试策略？: 单元测试；补充：优先覆盖核心路径',
    )
    expect((submitButton as HTMLButtonElement).disabled).toBe(true)
  })

  it('renders plan.submitted / plan_submitted card, opens side pane, and locks executed & superseded statuses', () => {
    const onOpenPlan = vi.fn()
    const onExecutePlan = vi.fn()
    const submittedEvents: readonly ControlPlaneAgentEventItem[] = [
      createEvent(1, 'tool.call', {
        toolCallId: 'call-plan-1',
        toolName: 'exit_plan_mode',
      }),
      createEvent(2, 'tool.result', {
        toolCallId: 'call-plan-1',
        toolName: 'exit_plan_mode',
        metadata: {
          kind: 'plan_submitted',
          planId: 'plan-1',
          title: '第一版计划',
          plan: '## 步骤\n1. 旧方案',
        },
      }),
      createEvent(3, 'plan.submitted', {
        planId: 'plan-2',
        title: '重构计划',
        plan: '## 目标\n- 提取卡片组件\n- 补齐测试覆盖',
      }),
    ]

    renderTimeline(submittedEvents, { onOpenPlan, onExecutePlan })

    const planCards = screen.getAllByTestId(PLAN_CARD_TEST_ID)
    expect(planCards).toHaveLength(2)

    // Older plan is automatically superseded by the newer plan.
    expect(planCards[0]?.getAttribute('data-plan-status')).toBe('superseded')
    expect(planCards[0]?.textContent).toContain('已修订')
    expect(planCards[0]?.querySelector(`[data-testid="${EXECUTE_PLAN_BTN_TEST_ID}"]`)).toBeNull()

    // Latest plan is pending with open-pane and execute buttons.
    expect(planCards[1]?.getAttribute('data-plan-status')).toBe('pending')
    expect(planCards[1]?.textContent).toContain('重构计划')
    expect(planCards[1]?.textContent).toContain('提取卡片组件')

    const openButtons = screen.getAllByTestId(OPEN_PLAN_PANE_BTN_TEST_ID)
    fireEvent.click(openButtons[1] as HTMLElement)
    expect(onOpenPlan).toHaveBeenCalledWith('plan-2')

    fireEvent.click(screen.getByTestId(EXECUTE_PLAN_BTN_TEST_ID))
    expect(onExecutePlan).toHaveBeenCalledTimes(1)
    expect(onExecutePlan).toHaveBeenCalledWith('plan-2')

    cleanup()

    // Once plan.resolved(executed) arrives, card locks to ✓ 已执行 with no clickable execute button.
    renderTimeline(
      [
        ...submittedEvents,
        createEvent(4, 'plan.resolved', {
          planId: 'plan-2',
          resolution: 'executed',
          resolvedAt: FIXED_TIME_MS + 400,
        }),
      ],
      { onOpenPlan, onExecutePlan },
    )
    const lockedCards = screen.getAllByTestId(PLAN_CARD_TEST_ID)
    expect(lockedCards[1]?.getAttribute('data-plan-status')).toBe('executed')
    expect(screen.getByTestId(PLAN_EXECUTED_BADGE_TEST_ID).textContent).toContain('✓ 已执行')
    expect(screen.queryByTestId(EXECUTE_PLAN_BTN_TEST_ID)).toBeNull()
  })
})

describe('SuperAgentWorkbenchPane and plugin wiring', () => {
  it('registers plugin icons and default super-agent tab', () => {
    expect(resolvePluginIcon(PLUGIN_PACKAGE_HARNESS)).toBeDefined()
    expect(resolvePluginIcon(PLUGIN_PACKAGE_SUPER_AGENT)).toBeDefined()
    expect(resolveDefaultTabId(PLUGIN_PACKAGE_SUPER_AGENT)).toBe(TAB_SUPER_AGENT_TOWER)
    expect(TAB_SUPER_AGENT_AUTOMATIONS).toBe('automations')
  })

  it('includes workingDirectory in submit tuning payload only when non-empty', () => {
    expect(buildSubmitTuningPayload(DEFAULT_SESSION_TUNING).workingDirectory).toBeUndefined()
    expect(
      buildSubmitTuningPayload({ ...DEFAULT_SESSION_TUNING, workingDirectory: '   ' })
        .workingDirectory,
    ).toBeUndefined()
    expect(
      buildSubmitTuningPayload({
        ...DEFAULT_SESSION_TUNING,
        workingDirectory: '  D:\\Projects\\Demo  ',
      }).workingDirectory,
    ).toBe('D:\\Projects\\Demo')
  })

  it('renders tower mode with goals, reports, goal status update, and mark-all-read action', async () => {
    const overview: SuperAgentOverviewSnapshot = {
      automations: [
        {
          id: 'auto-1',
          name: '每日巡检',
          prompt: '检查系统健康',
          scheduleKind: 'interval',
          intervalMs: ONE_HOUR_MS,
          enabled: true,
          sessionMode: 'fresh',
          maxSteps: DEFAULT_MAX_STEPS,
          runCount: 3,
          lastStatus: 'ok',
        },
      ],
      goals: [
        {
          id: 'goal-1',
          title: '优化构建流水线',
          objective: '分析慢步骤并输出报告',
          sessionId: 'sess-goal-1',
          status: 'active',
          currentRound: 2,
          maxRounds: 5,
          createdAt: FIXED_TIME_MS,
          updatedAt: FIXED_TIME_MS,
        },
      ],
      reports: [
        {
          id: 'rep-1',
          sourceKind: 'automation',
          sourceId: 'auto-1',
          title: '巡检完成',
          sessionId: 'sess-rep-1',
          turnId: TURN_ID,
          summary: '所有核心服务运行正常',
          status: 'ok',
          isRead: false,
          createdAt: FIXED_TIME_MS,
        },
      ],
    }

    const { callRaw, rpcClient } = createMockRpcClient(overview)
    const onOpenRoute = vi.fn()

    renderWithQuery(
      <SuperAgentWorkbenchPane
        mode="tower"
        rpcClient={rpcClient}
        isReadOnly={false}
        isPluginActive
        onOpenRoute={onOpenRoute}
      />,
    )

    const pane = await screen.findByTestId('super-agent-tower-pane')
    await waitFor(() => {
      expect(pane.textContent).toContain('优化构建流水线')
      expect(pane.textContent).toContain('Round 2 / 5')
      expect(pane.textContent).toContain('所有核心服务运行正常')
    })

    fireEvent.click(screen.getByRole('button', { name: '暂停' }))
    await waitFor(() => {
      expect(callRaw).toHaveBeenCalledWith('superAgent/updateGoalStatus', {
        id: 'goal-1',
        status: 'paused',
      })
    })

    fireEvent.click(screen.getByRole('button', { name: '全部已读' }))
    await waitFor(() => {
      expect(callRaw).toHaveBeenCalledWith('superAgent/markReportRead', { markAll: true })
    })

    fireEvent.click(screen.getByRole('button', { name: '进入会话' }))
    expect(onOpenRoute).toHaveBeenCalledWith('/?session=sess-goal-1')
  })

  it('creates a new scheduled automation and runs an existing one now', async () => {
    const overview: SuperAgentOverviewSnapshot = {
      automations: [
        {
          id: 'auto-1',
          name: '每日巡检',
          prompt: '检查系统健康',
          scheduleKind: 'interval',
          intervalMs: THIRTY_MINUTES_MS,
          enabled: true,
          sessionMode: 'fresh',
          maxSteps: 12,
          runCount: 2,
          lastStatus: 'ok',
        },
      ],
      goals: [],
      reports: [],
    }

    const { callRaw, rpcClient } = createMockRpcClient(overview)

    renderWithQuery(
      <SuperAgentWorkbenchPane
        mode="automations"
        rpcClient={rpcClient}
        isReadOnly={false}
        isPluginActive
      />,
    )

    await screen.findByTestId('super-agent-automations-pane')
    await waitFor(() => {
      expect(screen.getByText('每日巡检')).toBeTruthy()
      expect(screen.getByText('每 30 分钟')).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: '立即执行' }))
    await waitFor(() => {
      expect(callRaw).toHaveBeenCalledWith('superAgent/runAutomationNow', { id: 'auto-1' })
    })

    fireEvent.click(screen.getByTestId('super-agent-new-automation-btn'))
    fireEvent.change(screen.getByLabelText('任务名称'), { target: { value: '每周周报汇总' } })
    fireEvent.change(screen.getByLabelText('执行提示词'), {
      target: { value: '汇总本周变更与告警' },
    })
    fireEvent.change(screen.getByLabelText('间隔分钟数'), { target: { value: '120' } })
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }))

    await waitFor(() => {
      expect(callRaw).toHaveBeenCalledWith('superAgent/upsertAutomation', {
        name: '每周周报汇总',
        prompt: '汇总本周变更与告警',
        scheduleKind: 'interval',
        intervalMs: TWO_HOURS_MS,
        sessionMode: 'fresh',
        maxSteps: DEFAULT_MAX_STEPS,
      })
    })
  })
})
