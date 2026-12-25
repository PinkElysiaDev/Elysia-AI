import type {
  ControlPlaneAgentSkillItem,
  ControlPlaneAgentToolItem,
  ControlPlaneInboxMode,
  ControlPlaneLlmModelItem,
  ControlPlaneReasoningEffort,
  ControlPlaneTokenUsage,
} from '@elysia-ai/webui/contracts'
import { RotateCcw, Search, SlidersHorizontal, Star } from 'lucide-react'
import { type JSX, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  StudioBadge,
  StudioButton,
  StudioInput,
  StudioSegmentedControl,
  StudioSelect,
  type StudioSelectOptionItem,
  StudioSlideOver,
  StudioSwitch,
  StudioTextarea,
} from '../ui/index.ts'
import {
  type AgentSessionTuningState,
  countActiveTuningOverrides,
  DEFAULT_INBOX_MODE,
  formatCompactTokenCount,
  formatModelCapabilityBadge,
  STEER_INBOX_MODE,
  sumTokenUsage,
} from './agent-session-tuning.ts'

const DRAWER_WIDTH_PX = 480
const DRAWER_TEST_ID = 'agent-tuning-drawer'
const DRAWER_TITLE = '对话参数与能力调优'
const DRAWER_DESCRIPTION = '配置当前会话的模型、系统提示词、采样参数与可用工具范围'
const MODEL_SECTION_HEADING = '模型与全局默认'
const DRAWER_MODEL_SELECT_ARIA_LABEL = '抽屉内选择对话模型'
const EMPTY_MODELS_MESSAGE = '当前暂无已注册的在线模型。'
const SET_DEFAULT_MODEL_LABEL = '设为全局默认模型'
const ALREADY_DEFAULT_LABEL = '当前已是全局默认'
const SYSTEM_PROMPT_HEADING = '系统提示词 (System Prompt)'
const SYSTEM_PROMPT_ARIA_LABEL = '会话系统提示词'
const SYSTEM_PROMPT_PLACEHOLDER = '输入当前会话的附加系统指令（留空则遵循默认人设）'
const SYSTEM_PROMPT_ROWS = 4
const CLEAR_PROMPT_LABEL = '清空'
const SAMPLING_SECTION_HEADING = '推理与采样参数'
const REASONING_EFFORT_LABEL = '思考深度'
const REASONING_EFFORT_ARIA_LABEL = '思考深度'
const REASONING_LAYOUT_GROUP_ID = 'tuning-reasoning-effort'
const TEMPERATURE_LABEL = '采样温度'
const TEMPERATURE_SLIDER_ARIA_LABEL = '采样温度滑块'
const FOLLOW_DEFAULT_LABEL = '跟随默认'
const CUSTOMIZE_LABEL = '自定义'
const MAX_OUTPUT_TOKENS_LABEL = '最大输出 Token'
const MAX_OUTPUT_TOKENS_ARIA_LABEL = '最大输出 Token'
const MAX_STEPS_LABEL = '单轮最大步数'
const MAX_STEPS_ARIA_LABEL = '单轮最大工具步数'
const INBOX_MODE_HEADING = '生成中发消息策略'
const INBOX_MODE_ARIA_LABEL = '流式并发策略'
const INBOX_MODE_LAYOUT_GROUP_ID = 'tuning-inbox-mode'
const TOOLS_AND_SKILLS_HEADING = '工具、记忆与已加载技能'
const MEMORY_TITLE = '长期记忆检索与注入'
const MEMORY_DESCRIPTION = '关闭后本会话不自动检索跨会话记忆'
const MEMORY_SWITCH_ARIA_LABEL = '启用会话长期记忆'
const ENABLE_ALL_TOOLS_LABEL = '全部启用'
const DISABLE_ALL_TOOLS_LABEL = '全部禁用'
const TOOL_FILTER_PLACEHOLDER = '筛选工具名称或描述…'
const EMPTY_TOOLS_MESSAGE = '暂无可用工具'
const TOOL_SWITCH_ARIA_PREFIX = '工具开关 '
const LOADED_SKILLS_PREFIX = '已加载技能'
const EMPTY_SKILLS_MESSAGE = '暂无已加载技能'
const DEFAULT_TUNING_STATUS_LABEL = '当前使用默认参数'
const RESET_TUNING_LABEL = '恢复默认参数'
const DEFAULT_TEMPERATURE = 0.7
const MIN_TEMPERATURE = 0
const MAX_TEMPERATURE = 2
const TEMPERATURE_STEP = 0.1
const TEMPERATURE_DECIMAL_PLACES = 1
const MIN_POSITIVE_INTEGER = 1
const TOOL_FILTER_THRESHOLD = 6

const PERSONA_PRESETS: readonly { readonly label: string; readonly prompt: string }[] = [
  {
    label: '严谨工程助手',
    prompt:
      '你是一名严谨的软件工程助手。先核实事实与约束，给出结构清晰、可直接执行的最小改动方案。',
  },
  {
    label: '精炼直答',
    prompt: '请直接给出结论与关键步骤，避免寒暄、重复背景和不必要的铺垫。',
  },
  {
    label: '深度推理分析',
    prompt: '请分步分析问题、边界条件与潜在权衡，在给出最终建议前验证核心假设。',
  },
]

const REASONING_OPTIONS: readonly {
  readonly value: '' | ControlPlaneReasoningEffort
  readonly label: string
}[] = [
  { value: '', label: '默认' },
  { value: 'off', label: '关闭' },
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
]

const INBOX_MODE_OPTIONS: readonly {
  readonly value: ControlPlaneInboxMode
  readonly label: string
}[] = [
  { value: DEFAULT_INBOX_MODE, label: '队列追加' },
  { value: STEER_INBOX_MODE, label: '即时插话' },
]

const SECTION_CARD_CLASS =
  'rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline)] bg-[var(--studio-surface)]/80 p-3.5 space-y-3'

/** Optional section focus target when opening {@link AgentTuningDrawer}. */
export type AgentTuningDrawerFocusSection = 'model' | 'tools'

/** Props accepted by {@link AgentTuningDrawer}. */
export interface AgentTuningDrawerProps {
  readonly isOpen: boolean
  readonly onClose: () => void
  readonly focusSection?: AgentTuningDrawerFocusSection
  readonly isReadOnly: boolean
  readonly models: readonly ControlPlaneLlmModelItem[]
  readonly effectiveModelId: string
  readonly configuredDefaultModel: string
  readonly isSettingDefaultModel: boolean
  readonly onSelectModelId: (modelId: string) => void
  readonly onSetDefaultModel: (modelId: string) => void
  readonly tuning: AgentSessionTuningState
  readonly onUpdateTuning: (
    updater: (current: AgentSessionTuningState) => AgentSessionTuningState,
  ) => void
  readonly onResetTuning: () => void
  readonly tools: readonly ControlPlaneAgentToolItem[]
  readonly skills: readonly ControlPlaneAgentSkillItem[]
  readonly tokenUsage?: ControlPlaneTokenUsage
}

function parsePositiveIntegerOrNull(rawValue: string): number | null {
  const trimmed = rawValue.trim()
  if (trimmed.length === 0) return null
  const parsed = Number.parseInt(trimmed, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

function ModelSection(props: {
  readonly isReadOnly: boolean
  readonly models: readonly ControlPlaneLlmModelItem[]
  readonly effectiveModelId: string
  readonly configuredDefaultModel: string
  readonly isSettingDefaultModel: boolean
  readonly onSelectModelId: (modelId: string) => void
  readonly onSetDefaultModel: (modelId: string) => void
}): JSX.Element {
  const isCurrentDefault =
    props.effectiveModelId.length > 0 && props.effectiveModelId === props.configuredDefaultModel
  const modelOptions: readonly StudioSelectOptionItem[] = useMemo(
    () =>
      props.models.map((model) => {
        const badge = formatModelCapabilityBadge(model)
        return {
          value: model.id,
          label: model.displayName,
          description: model.sourceDisplayName ?? model.providerId,
          ...(badge.length > 0 ? { badge } : {}),
        }
      }),
    [props.models],
  )

  return (
    <section className={SECTION_CARD_CLASS}>
      <div className="flex items-center justify-between gap-2">
        <span className="studio-overline">{MODEL_SECTION_HEADING}</span>
        {isCurrentDefault && (
          <StudioBadge tone="gilt" hasStar>
            {ALREADY_DEFAULT_LABEL}
          </StudioBadge>
        )}
      </div>
      {props.models.length > 0 ? (
        <StudioSelect
          aria-label={DRAWER_MODEL_SELECT_ARIA_LABEL}
          size="sm"
          isMono
          options={modelOptions}
          value={props.effectiveModelId}
          onValueChange={props.onSelectModelId}
        />
      ) : (
        <p className="text-xs text-[var(--studio-ink-muted)]">{EMPTY_MODELS_MESSAGE}</p>
      )}
      <div className="flex items-center justify-end">
        <StudioButton
          variant="secondary"
          size="xs"
          icon={Star}
          isLoading={props.isSettingDefaultModel}
          disabled={props.isReadOnly || !props.effectiveModelId || isCurrentDefault}
          onClick={() => props.onSetDefaultModel(props.effectiveModelId)}
        >
          {SET_DEFAULT_MODEL_LABEL}
        </StudioButton>
      </div>
    </section>
  )
}

function SystemPromptSection(props: {
  readonly isReadOnly: boolean
  readonly systemPrompt: string
  readonly onUpdateTuning: AgentTuningDrawerProps['onUpdateTuning']
}): JSX.Element {
  return (
    <section className={SECTION_CARD_CLASS}>
      <div className="flex items-center justify-between gap-2">
        <span className="studio-overline">{SYSTEM_PROMPT_HEADING}</span>
        {props.systemPrompt.length > 0 && (
          <StudioButton
            variant="ghost"
            size="xs"
            disabled={props.isReadOnly}
            onClick={() => props.onUpdateTuning((current) => ({ ...current, systemPrompt: '' }))}
          >
            {CLEAR_PROMPT_LABEL}
          </StudioButton>
        )}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {PERSONA_PRESETS.map((preset) => (
          <StudioButton
            key={preset.label}
            variant="secondary"
            size="xs"
            disabled={props.isReadOnly}
            onClick={() =>
              props.onUpdateTuning((current) => ({ ...current, systemPrompt: preset.prompt }))
            }
          >
            {preset.label}
          </StudioButton>
        ))}
      </div>
      <StudioTextarea
        aria-label={SYSTEM_PROMPT_ARIA_LABEL}
        rows={SYSTEM_PROMPT_ROWS}
        disabled={props.isReadOnly}
        value={props.systemPrompt}
        placeholder={SYSTEM_PROMPT_PLACEHOLDER}
        onChange={(event) =>
          props.onUpdateTuning((current) => ({ ...current, systemPrompt: event.target.value }))
        }
      />
    </section>
  )
}

function TemperatureControl(props: {
  readonly isReadOnly: boolean
  readonly temperature: number | null
  readonly onUpdateTuning: AgentTuningDrawerProps['onUpdateTuning']
}): JSX.Element {
  const hasCustomTemperature = props.temperature !== null
  const displayTemperature = props.temperature ?? DEFAULT_TEMPERATURE

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-[var(--studio-ink-secondary)]">
          {TEMPERATURE_LABEL}
        </span>
        <div className="flex items-center gap-2">
          <StudioBadge tone={hasCustomTemperature ? 'accent' : 'neutral'}>
            {hasCustomTemperature
              ? displayTemperature.toFixed(TEMPERATURE_DECIMAL_PLACES)
              : FOLLOW_DEFAULT_LABEL}
          </StudioBadge>
          <StudioButton
            variant="ghost"
            size="xs"
            disabled={props.isReadOnly}
            onClick={() =>
              props.onUpdateTuning((current) => ({
                ...current,
                temperature: current.temperature === null ? DEFAULT_TEMPERATURE : null,
              }))
            }
          >
            {hasCustomTemperature ? FOLLOW_DEFAULT_LABEL : CUSTOMIZE_LABEL}
          </StudioButton>
        </div>
      </div>
      {hasCustomTemperature && (
        <input
          type="range"
          min={MIN_TEMPERATURE}
          max={MAX_TEMPERATURE}
          step={TEMPERATURE_STEP}
          aria-label={TEMPERATURE_SLIDER_ARIA_LABEL}
          disabled={props.isReadOnly}
          value={displayTemperature}
          onChange={(event) =>
            props.onUpdateTuning((current) => ({
              ...current,
              temperature: Number.parseFloat(event.target.value),
            }))
          }
          className="studio-range w-full"
        />
      )}
    </div>
  )
}

function PositiveIntegerTuningField(props: {
  readonly label: string
  readonly ariaLabel: string
  readonly value: number | null
  readonly isReadOnly: boolean
  readonly onChange: (nextValue: number | null) => void
}): JSX.Element {
  const inputId = useId()
  return (
    <label htmlFor={inputId} className="space-y-1">
      <span className="block text-xs text-[var(--studio-ink-secondary)]">{props.label}</span>
      <StudioInput
        id={inputId}
        type="number"
        size="sm"
        isMono
        min={MIN_POSITIVE_INTEGER}
        aria-label={props.ariaLabel}
        placeholder={FOLLOW_DEFAULT_LABEL}
        disabled={props.isReadOnly}
        value={props.value ?? ''}
        onChange={(event) => props.onChange(parsePositiveIntegerOrNull(event.target.value))}
      />
    </label>
  )
}

function SamplingSection(props: {
  readonly isReadOnly: boolean
  readonly tuning: AgentSessionTuningState
  readonly onUpdateTuning: AgentTuningDrawerProps['onUpdateTuning']
}): JSX.Element {
  const { tuning } = props

  return (
    <section className={SECTION_CARD_CLASS}>
      <span className="studio-overline block">{SAMPLING_SECTION_HEADING}</span>

      <div className="space-y-1.5">
        <div className="text-xs font-medium text-[var(--studio-ink-secondary)]">
          {REASONING_EFFORT_LABEL}
        </div>
        <StudioSegmentedControl
          layoutGroupId={REASONING_LAYOUT_GROUP_ID}
          ariaLabel={REASONING_EFFORT_ARIA_LABEL}
          size="xs"
          isFullWidth
          options={REASONING_OPTIONS}
          value={tuning.reasoningEffort}
          onChange={(nextEffort) => {
            if (props.isReadOnly) return
            props.onUpdateTuning((current) => ({ ...current, reasoningEffort: nextEffort }))
          }}
        />
      </div>

      <TemperatureControl
        isReadOnly={props.isReadOnly}
        temperature={tuning.temperature}
        onUpdateTuning={props.onUpdateTuning}
      />

      <div className="grid grid-cols-2 gap-3">
        <PositiveIntegerTuningField
          label={MAX_OUTPUT_TOKENS_LABEL}
          ariaLabel={MAX_OUTPUT_TOKENS_ARIA_LABEL}
          value={tuning.maxOutputTokens}
          isReadOnly={props.isReadOnly}
          onChange={(nextMaxTokens) =>
            props.onUpdateTuning((current) => ({ ...current, maxOutputTokens: nextMaxTokens }))
          }
        />
        <PositiveIntegerTuningField
          label={MAX_STEPS_LABEL}
          ariaLabel={MAX_STEPS_ARIA_LABEL}
          value={tuning.maxSteps}
          isReadOnly={props.isReadOnly}
          onChange={(nextMaxSteps) =>
            props.onUpdateTuning((current) => ({ ...current, maxSteps: nextMaxSteps }))
          }
        />
      </div>

      <div className="space-y-1.5">
        <div className="text-xs font-medium text-[var(--studio-ink-secondary)]">
          {INBOX_MODE_HEADING}
        </div>
        <StudioSegmentedControl
          layoutGroupId={INBOX_MODE_LAYOUT_GROUP_ID}
          ariaLabel={INBOX_MODE_ARIA_LABEL}
          size="xs"
          isFullWidth
          options={INBOX_MODE_OPTIONS}
          value={tuning.inboxMode}
          onChange={(nextMode) => {
            if (props.isReadOnly) return
            props.onUpdateTuning((current) => ({ ...current, inboxMode: nextMode }))
          }}
        />
      </div>
    </section>
  )
}

function MemoryToggleCard(props: {
  readonly isReadOnly: boolean
  readonly isMemoryEnabled: boolean
  readonly onChange: (isNextEnabled: boolean) => void
}): JSX.Element {
  return (
    <div className="flex items-center justify-between gap-3 rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)]/70 px-3 py-2">
      <div>
        <div className="text-xs font-medium text-[var(--studio-ink-primary)]">{MEMORY_TITLE}</div>
        <div className="text-[11px] text-[var(--studio-ink-muted)]">{MEMORY_DESCRIPTION}</div>
      </div>
      <StudioSwitch
        size="sm"
        ariaLabel={MEMORY_SWITCH_ARIA_LABEL}
        isChecked={props.isMemoryEnabled}
        disabled={props.isReadOnly}
        onCheckedChange={props.onChange}
      />
    </div>
  )
}

function ToolToggleList(props: {
  readonly isReadOnly: boolean
  readonly disabledTools: readonly string[]
  readonly tools: readonly ControlPlaneAgentToolItem[]
  readonly onUpdateTuning: AgentTuningDrawerProps['onUpdateTuning']
}): JSX.Element {
  const [toolFilter, setToolFilter] = useState('')
  const disabledSet = useMemo(() => new Set(props.disabledTools), [props.disabledTools])
  const filteredTools = useMemo(() => {
    const query = toolFilter.trim().toLowerCase()
    if (query.length === 0) return props.tools
    return props.tools.filter(
      (tool) =>
        tool.name.toLowerCase().includes(query) || tool.description.toLowerCase().includes(query),
    )
  }, [props.tools, toolFilter])
  const enabledCount = props.tools.filter((tool) => !disabledSet.has(tool.name)).length

  const handleToggleTool = (toolName: string, shouldEnable: boolean): void => {
    props.onUpdateTuning((current) => {
      const nextDisabled = new Set(current.disabledTools)
      if (shouldEnable) nextDisabled.delete(toolName)
      else nextDisabled.add(toolName)
      return { ...current, disabledTools: Array.from(nextDisabled) }
    })
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-[var(--studio-ink-secondary)]">
          可用工具 ({enabledCount}/{props.tools.length})
        </span>
        {props.tools.length > 0 && (
          <div className="flex items-center gap-1">
            <StudioButton
              variant="ghost"
              size="xs"
              disabled={props.isReadOnly || enabledCount === props.tools.length}
              onClick={() => props.onUpdateTuning((current) => ({ ...current, disabledTools: [] }))}
            >
              {ENABLE_ALL_TOOLS_LABEL}
            </StudioButton>
            <StudioButton
              variant="ghost"
              size="xs"
              disabled={props.isReadOnly || enabledCount === 0}
              onClick={() =>
                props.onUpdateTuning((current) => ({
                  ...current,
                  disabledTools: props.tools.map((tool) => tool.name),
                }))
              }
            >
              {DISABLE_ALL_TOOLS_LABEL}
            </StudioButton>
          </div>
        )}
      </div>

      {props.tools.length > TOOL_FILTER_THRESHOLD && (
        <StudioInput
          size="sm"
          icon={Search}
          value={toolFilter}
          placeholder={TOOL_FILTER_PLACEHOLDER}
          onChange={(event) => setToolFilter(event.target.value)}
        />
      )}

      {props.tools.length === 0 ? (
        <p className="text-xs text-[var(--studio-ink-muted)]">{EMPTY_TOOLS_MESSAGE}</p>
      ) : (
        <div className="space-y-1.5">
          {filteredTools.map((tool) => {
            const isEnabled = !disabledSet.has(tool.name)
            return (
              <div
                key={tool.name}
                className="flex items-start justify-between gap-3 rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface)] px-3 py-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="studio-mono text-xs font-medium text-[var(--studio-ink-primary)] truncate">
                    {tool.name}
                  </div>
                  {tool.description && (
                    <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--studio-ink-muted)]">
                      {tool.description}
                    </div>
                  )}
                </div>
                <StudioSwitch
                  size="sm"
                  ariaLabel={`${TOOL_SWITCH_ARIA_PREFIX}${tool.name}`}
                  isChecked={isEnabled}
                  disabled={props.isReadOnly}
                  onCheckedChange={(shouldEnable) => handleToggleTool(tool.name, shouldEnable)}
                />
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function LoadedSkillsList(props: {
  readonly skills: readonly ControlPlaneAgentSkillItem[]
}): JSX.Element {
  return (
    <div className="space-y-2 pt-1 studio-hairline-t">
      <div className="text-xs font-medium text-[var(--studio-ink-secondary)]">
        {LOADED_SKILLS_PREFIX} ({props.skills.length})
      </div>
      {props.skills.length === 0 ? (
        <p className="text-xs text-[var(--studio-ink-muted)]">{EMPTY_SKILLS_MESSAGE}</p>
      ) : (
        <div className="space-y-1.5">
          {props.skills.map((skill) => (
            <div
              key={skill.name}
              className="rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)]/65 px-3 py-2"
            >
              <div className="text-xs font-medium text-[var(--studio-ink-primary)]">
                {skill.name}
              </div>
              {skill.description && (
                <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--studio-ink-muted)]">
                  {skill.description}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function ToolsAndSkillsSection(props: {
  readonly isReadOnly: boolean
  readonly tuning: AgentSessionTuningState
  readonly tools: readonly ControlPlaneAgentToolItem[]
  readonly skills: readonly ControlPlaneAgentSkillItem[]
  readonly onUpdateTuning: AgentTuningDrawerProps['onUpdateTuning']
}): JSX.Element {
  return (
    <section className={SECTION_CARD_CLASS}>
      <div className="flex items-center justify-between gap-2">
        <span className="studio-overline">{TOOLS_AND_SKILLS_HEADING}</span>
      </div>
      <MemoryToggleCard
        isReadOnly={props.isReadOnly}
        isMemoryEnabled={props.tuning.isMemoryEnabled}
        onChange={(isNextEnabled) =>
          props.onUpdateTuning((current) => ({ ...current, isMemoryEnabled: isNextEnabled }))
        }
      />
      <ToolToggleList
        isReadOnly={props.isReadOnly}
        disabledTools={props.tuning.disabledTools}
        tools={props.tools}
        onUpdateTuning={props.onUpdateTuning}
      />
      <LoadedSkillsList skills={props.skills} />
    </section>
  )
}

function TokenUsageSummary(props: { readonly usage: ControlPlaneTokenUsage }): JSX.Element {
  const { usage } = props
  const totalInput = usage.uncachedInput + usage.cacheWrite
  return (
    <div className="min-w-0 flex-1 text-[11px] text-[var(--studio-ink-muted)] studio-mono truncate">
      输入 {formatCompactTokenCount(totalInput)} · 缓存命中{' '}
      {formatCompactTokenCount(usage.cacheRead)} · 思考 {formatCompactTokenCount(usage.reasoning)} ·
      输出 {formatCompactTokenCount(usage.output)}
    </div>
  )
}

/**
 * Slide-over workbench for per-session model selection, global default assignment, system prompt
 * presets, reasoning/sampling controls, durable inbox strategy, memory toggle, and tool switches.
 */
export function AgentTuningDrawer(props: AgentTuningDrawerProps): JSX.Element {
  const toolsAnchorRef = useRef<HTMLDivElement | null>(null)
  const availableToolNames = useMemo(
    () => new Set(props.tools.map((tool) => tool.name)),
    [props.tools],
  )
  const overrideCount = countActiveTuningOverrides(props.tuning, availableToolNames)
  const totalTokens = sumTokenUsage(props.tokenUsage)

  useEffect(() => {
    if (!props.isOpen || props.focusSection !== 'tools') return
    toolsAnchorRef.current?.scrollIntoView?.({ block: 'start' })
  }, [props.focusSection, props.isOpen])

  const footer = (
    <div className="w-full flex items-center justify-between gap-3">
      {props.tokenUsage && totalTokens > 0 ? (
        <TokenUsageSummary usage={props.tokenUsage} />
      ) : (
        <span className="text-[11px] text-[var(--studio-ink-muted)]">
          {overrideCount > 0
            ? `已自定义 ${String(overrideCount)} 项参数`
            : DEFAULT_TUNING_STATUS_LABEL}
        </span>
      )}
      <StudioButton
        variant="secondary"
        size="sm"
        icon={RotateCcw}
        disabled={props.isReadOnly || overrideCount === 0}
        onClick={props.onResetTuning}
      >
        {RESET_TUNING_LABEL}
      </StudioButton>
    </div>
  )

  return (
    <StudioSlideOver
      isOpen={props.isOpen}
      onClose={props.onClose}
      widthPx={DRAWER_WIDTH_PX}
      icon={SlidersHorizontal}
      title={DRAWER_TITLE}
      description={DRAWER_DESCRIPTION}
      testId={DRAWER_TEST_ID}
      footer={footer}
    >
      <div className="space-y-4">
        <ModelSection
          isReadOnly={props.isReadOnly}
          models={props.models}
          effectiveModelId={props.effectiveModelId}
          configuredDefaultModel={props.configuredDefaultModel}
          isSettingDefaultModel={props.isSettingDefaultModel}
          onSelectModelId={props.onSelectModelId}
          onSetDefaultModel={props.onSetDefaultModel}
        />
        <SystemPromptSection
          isReadOnly={props.isReadOnly}
          systemPrompt={props.tuning.systemPrompt}
          onUpdateTuning={props.onUpdateTuning}
        />
        <SamplingSection
          isReadOnly={props.isReadOnly}
          tuning={props.tuning}
          onUpdateTuning={props.onUpdateTuning}
        />
        <div ref={toolsAnchorRef}>
          <ToolsAndSkillsSection
            isReadOnly={props.isReadOnly}
            tuning={props.tuning}
            tools={props.tools}
            skills={props.skills}
            onUpdateTuning={props.onUpdateTuning}
          />
        </div>
      </div>
    </StudioSlideOver>
  )
}
