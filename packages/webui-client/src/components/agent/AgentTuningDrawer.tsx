import type {
  ControlPlaneAgentSkillItem,
  ControlPlaneAgentToolItem,
  ControlPlaneInboxMode,
  ControlPlaneLlmModelItem,
  ControlPlaneReasoningEffort,
  ControlPlaneTokenUsage,
} from '@elysia-ai/webui/contracts'
import { Check, RotateCcw, SlidersHorizontal, Star } from 'lucide-react'
import { type JSX, useId, useMemo } from 'react'
import {
  StudioBadge,
  StudioButton,
  StudioInput,
  StudioSegmentedControl,
  StudioSelect,
  type StudioSelectOptionItem,
  StudioSlideOver,
  StudioTextarea,
} from '../ui/index.ts'
import { AGENT_PERSONA_PRESETS } from './AgentComposerMenus.tsx'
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
const DRAWER_TITLE = '对话参数'
const DRAWER_DESCRIPTION = '配置当前会话的模型、系统提示词与推理采样参数'
const MODEL_SECTION_HEADING = '模型与全局默认'
const DRAWER_MODEL_SELECT_ARIA_LABEL = '抽屉内选择对话模型'
const EMPTY_MODELS_MESSAGE = '当前暂无已注册的在线模型。'
const SET_DEFAULT_MODEL_LABEL = '设为全局默认模型'
const ALREADY_DEFAULT_MODEL_LABEL = '已设为全局默认模型'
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
const DEFAULT_TUNING_STATUS_LABEL = '当前使用默认参数'
const RESET_TUNING_LABEL = '恢复默认参数'
const TOKEN_INPUT_LABEL = '输入'
const TOKEN_CACHE_READ_LABEL = '缓存命中'
const TOKEN_REASONING_LABEL = '思考'
const TOKEN_OUTPUT_LABEL = '输出'
const CUSTOM_OVERRIDE_PREFIX = '已自定义 '
const CUSTOM_OVERRIDE_SUFFIX = ' 项参数'
const DECIMAL_RADIX = 10
const DEFAULT_TEMPERATURE = 0.7
const MIN_TEMPERATURE = 0
const MAX_TEMPERATURE = 2
const TEMPERATURE_STEP = 0.1
const TEMPERATURE_DECIMAL_PLACES = 1
const MIN_POSITIVE_INTEGER = 1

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

/** Optional section focus target kept for backward compatibility with existing callers. */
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
  readonly defaultSystemPromptPlaceholder?: string
  readonly tools?: readonly ControlPlaneAgentToolItem[]
  readonly skills?: readonly ControlPlaneAgentSkillItem[]
  readonly tokenUsage?: ControlPlaneTokenUsage
}

function parsePositiveIntegerOrNull(rawInput: string): number | null {
  const trimmedInput = rawInput.trim()
  if (trimmedInput.length === 0) return null
  const parsedValue = Number.parseInt(trimmedInput, DECIMAL_RADIX)
  return Number.isFinite(parsedValue) && parsedValue >= MIN_POSITIVE_INTEGER ? parsedValue : null
}

function formatCustomOverrideCountLabel(overrideCount: number): string {
  return `${CUSTOM_OVERRIDE_PREFIX}${String(overrideCount)}${CUSTOM_OVERRIDE_SUFFIX}`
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
        const capabilityBadge = formatModelCapabilityBadge(model)
        return {
          value: model.id,
          label: model.displayName,
          description: model.sourceDisplayName ?? model.providerId,
          ...(capabilityBadge.length > 0 ? { badge: capabilityBadge } : {}),
        }
      }),
    [props.models],
  )

  return (
    <section className={SECTION_CARD_CLASS}>
      <div className="flex items-center justify-between gap-2">
        <span className="studio-overline">{MODEL_SECTION_HEADING}</span>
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
          icon={isCurrentDefault ? Check : Star}
          isLoading={props.isSettingDefaultModel}
          disabled={props.isReadOnly || !props.effectiveModelId || isCurrentDefault}
          onClick={() => props.onSetDefaultModel(props.effectiveModelId)}
        >
          {isCurrentDefault ? ALREADY_DEFAULT_MODEL_LABEL : SET_DEFAULT_MODEL_LABEL}
        </StudioButton>
      </div>
    </section>
  )
}

function SystemPromptSection(props: {
  readonly isReadOnly: boolean
  readonly systemPrompt: string
  readonly placeholder: string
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
        {AGENT_PERSONA_PRESETS.map((preset) => (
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
        placeholder={props.placeholder}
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

function TokenUsageSummary(props: { readonly usage: ControlPlaneTokenUsage }): JSX.Element {
  const { usage } = props
  const totalInput = usage.uncachedInput + usage.cacheWrite
  return (
    <div className="min-w-0 flex-1 text-[11px] text-[var(--studio-ink-muted)] studio-mono truncate">
      {TOKEN_INPUT_LABEL} {formatCompactTokenCount(totalInput)} · {TOKEN_CACHE_READ_LABEL}{' '}
      {formatCompactTokenCount(usage.cacheRead)} · {TOKEN_REASONING_LABEL}{' '}
      {formatCompactTokenCount(usage.reasoning)} · {TOKEN_OUTPUT_LABEL}{' '}
      {formatCompactTokenCount(usage.output)}
    </div>
  )
}

/**
 * Slide-over workbench for per-session model selection, global default assignment, system prompt
 * presets, reasoning/sampling controls, and durable inbox strategy.
 */
export function AgentTuningDrawer(props: AgentTuningDrawerProps): JSX.Element {
  const availableToolNames = useMemo(
    () => (props.tools ? new Set(props.tools.map((tool) => tool.name)) : undefined),
    [props.tools],
  )
  const overrideCount = countActiveTuningOverrides(props.tuning, availableToolNames)
  const totalTokens = sumTokenUsage(props.tokenUsage)
  const promptPlaceholder =
    props.defaultSystemPromptPlaceholder?.trim() || SYSTEM_PROMPT_PLACEHOLDER

  const footer = (
    <div className="w-full flex items-center justify-between gap-3">
      {props.tokenUsage && totalTokens > 0 ? (
        <TokenUsageSummary usage={props.tokenUsage} />
      ) : (
        <span className="text-[11px] text-[var(--studio-ink-muted)]">
          {overrideCount > 0
            ? formatCustomOverrideCountLabel(overrideCount)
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
          placeholder={promptPlaceholder}
          onUpdateTuning={props.onUpdateTuning}
        />
        <SamplingSection
          isReadOnly={props.isReadOnly}
          tuning={props.tuning}
          onUpdateTuning={props.onUpdateTuning}
        />
      </div>
    </StudioSlideOver>
  )
}
