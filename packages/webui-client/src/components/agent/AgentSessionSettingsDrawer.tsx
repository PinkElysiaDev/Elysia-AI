import type {
  ControlPlaneAgentSkillItem,
  ControlPlaneAgentToolItem,
  ControlPlaneTokenUsage,
} from '@elysia-ai/webui/contracts'
import { FolderOpen, RotateCcw, Search, SlidersHorizontal } from 'lucide-react'
import { type JSX, useId, useMemo, useState } from 'react'
import {
  StudioBadge,
  StudioButton,
  StudioInput,
  StudioSlideOver,
  StudioSwitch,
  StudioTextarea,
} from '../ui/index.ts'
import {
  type AgentSessionTuningState,
  countActiveTuningOverrides,
  countEnabledTools,
  formatCompactTokenCount,
  sumTokenUsage,
} from './agent-session-tuning.ts'

const DRAWER_WIDTH_PX = 460
const DRAWER_TEST_ID = 'agent-session-settings-drawer'
const WORKING_DIR_INPUT_TEST_ID = 'session-working-directory-input'
const SYSTEM_PROMPT_INPUT_TEST_ID = 'session-system-prompt-input'

const DRAWER_TITLE = '会话配置与工具'
const DRAWER_DESCRIPTION = '管理当前会话的工作目录、附加指令、采样步数限制及工具记忆开关'

const WORKING_DIR_HEADING = '会话工作目录'
const WORKING_DIR_PLACEHOLDER =
  '默认使用当前工程根目录（可填本机目录路径，如 D:\\DevProjects\\...）'
const WORKING_DIR_ARIA_LABEL = '会话工作目录路径'
const RESET_WORKING_DIR_LABEL = '恢复默认目录'

const SYSTEM_PROMPT_HEADING = '当前会话附加指令'
const SYSTEM_PROMPT_ARIA_LABEL = '当前会话附加指令'
const SYSTEM_PROMPT_PLACEHOLDER = '仅作用于当前会话的补充背景、目录说明或代码风格约束…'
const SYSTEM_PROMPT_ROWS = 4
const CLEAR_PROMPT_LABEL = '清空'

const SAMPLING_HEADING = '推理采样与步数限制'
const TEMPERATURE_LABEL = '采样温度'
const TEMPERATURE_SLIDER_ARIA_LABEL = '采样温度滑块'
const FOLLOW_DEFAULT_LABEL = '跟随默认'
const CUSTOMIZE_LABEL = '自定义'
const MAX_OUTPUT_TOKENS_LABEL = '最大输出 Token'
const MAX_OUTPUT_TOKENS_ARIA_LABEL = '最大输出 Token'
const MAX_STEPS_LABEL = '单轮最大步数'
const MAX_STEPS_ARIA_LABEL = '单轮最大步数'
const TOKEN_SUMMARY_HEADING = '会话用量'
const TOKEN_INPUT_LABEL = '输入'
const TOKEN_CACHE_READ_LABEL = '缓存读取'
const TOKEN_OUTPUT_LABEL = '输出'
const TOKEN_REASONING_LABEL = '思考'
const TOKEN_SUMMARY_SEPARATOR = ' · '

const CAPABILITIES_HEADING = '记忆、工具与技能'
const MEMORY_TITLE = '长期记忆自动召回'
const MEMORY_DESCRIPTION = '关闭后本会话不自动检索跨会话记忆'
const MEMORY_SWITCH_ARIA_LABEL = '启用会话长期记忆'
const AVAILABLE_TOOLS_LABEL = '可用工具'
const ENABLE_ALL_TOOLS_LABEL = '全部启用'
const TOOL_FILTER_PLACEHOLDER = '筛选工具名称或描述…'
const EMPTY_TOOLS_MESSAGE = '暂无可用工具'
const EMPTY_FILTERED_TOOLS_MESSAGE = '无匹配工具'
const TOOL_SWITCH_ARIA_PREFIX = '工具开关 '
const TOOL_FILTER_THRESHOLD = 6
const LOADED_SKILLS_PREFIX = '已加载技能'
const RISK_LEVEL_HIGH = 'high'

const GROUP_READ_ONLY = '只读工具'
const GROUP_MUTATING = '读写与执行'
const GROUP_HIGH_RISK = '高危工具'

const RESET_ALL_LABEL = '恢复默认会话配置'
const DEFAULT_STATUS_LABEL = '当前使用默认会话配置'
const CUSTOM_OVERRIDE_PREFIX = '已自定义 '
const CUSTOM_OVERRIDE_SUFFIX = ' 项会话配置'

const DECIMAL_RADIX = 10
const DEFAULT_TEMPERATURE = 0.7
const MIN_TEMPERATURE = 0
const MAX_TEMPERATURE = 2
const TEMPERATURE_STEP = 0.1
const TEMPERATURE_DECIMAL_PLACES = 1
const MIN_POSITIVE_INTEGER = 1

const SECTION_CARD_CLASS =
  'rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline)] bg-[var(--studio-surface)]/80 p-3.5 space-y-3'
const ITEM_ROW_CLASS =
  'rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface)] px-3'

/** Props accepted by {@link AgentSessionSettingsDrawer}. */
export interface AgentSessionSettingsDrawerProps {
  readonly isOpen: boolean
  readonly onClose: () => void
  readonly isReadOnly: boolean
  readonly tuning: AgentSessionTuningState
  readonly onUpdateTuning: (
    updater: (current: AgentSessionTuningState) => AgentSessionTuningState,
  ) => void
  readonly onResetTuning: () => void
  readonly defaultSystemPromptPlaceholder?: string
  readonly tools: readonly ControlPlaneAgentToolItem[]
  readonly skills: readonly ControlPlaneAgentSkillItem[]
  readonly tokenUsage?: ControlPlaneTokenUsage
}

interface ToolCategoryGroup {
  readonly label: string
  readonly tools: readonly ControlPlaneAgentToolItem[]
}

function parsePositiveIntegerOrNull(rawInput: string): number | null {
  const trimmedInput = rawInput.trim()
  if (trimmedInput.length === 0) return null
  const parsedValue = Number.parseInt(trimmedInput, DECIMAL_RADIX)
  return Number.isFinite(parsedValue) && parsedValue >= MIN_POSITIVE_INTEGER ? parsedValue : null
}

function groupToolsByCategory(
  tools: readonly ControlPlaneAgentToolItem[],
): readonly ToolCategoryGroup[] {
  const readOnlyTools: ControlPlaneAgentToolItem[] = []
  const mutatingTools: ControlPlaneAgentToolItem[] = []
  const highRiskTools: ControlPlaneAgentToolItem[] = []

  for (const tool of tools) {
    if (tool.isReadOnly) {
      readOnlyTools.push(tool)
    } else if (tool.riskLevel === RISK_LEVEL_HIGH) {
      highRiskTools.push(tool)
    } else {
      mutatingTools.push(tool)
    }
  }

  return [
    { label: GROUP_READ_ONLY, tools: readOnlyTools },
    { label: GROUP_MUTATING, tools: mutatingTools },
    { label: GROUP_HIGH_RISK, tools: highRiskTools },
  ].filter((group) => group.tools.length > 0)
}

function WorkingDirectorySection(props: {
  readonly isReadOnly: boolean
  readonly workingDirectory: string
  readonly onUpdateTuning: AgentSessionSettingsDrawerProps['onUpdateTuning']
}): JSX.Element {
  const hasCustomDirectory = props.workingDirectory.trim().length > 0

  return (
    <section className={SECTION_CARD_CLASS}>
      <div className="flex items-center justify-between gap-2">
        <span className="studio-overline inline-flex items-center gap-1.5">
          <FolderOpen className="h-3 w-3 shrink-0" />
          <span>{WORKING_DIR_HEADING}</span>
        </span>
        {hasCustomDirectory && (
          <StudioButton
            variant="ghost"
            size="xs"
            disabled={props.isReadOnly}
            onClick={() =>
              props.onUpdateTuning((current) => ({ ...current, workingDirectory: '' }))
            }
          >
            {RESET_WORKING_DIR_LABEL}
          </StudioButton>
        )}
      </div>
      <StudioInput
        data-testid={WORKING_DIR_INPUT_TEST_ID}
        size="sm"
        isMono
        aria-label={WORKING_DIR_ARIA_LABEL}
        disabled={props.isReadOnly}
        value={props.workingDirectory}
        placeholder={WORKING_DIR_PLACEHOLDER}
        onChange={(event) =>
          props.onUpdateTuning((current) => ({ ...current, workingDirectory: event.target.value }))
        }
      />
    </section>
  )
}

function SystemPromptSection(props: {
  readonly isReadOnly: boolean
  readonly systemPrompt: string
  readonly placeholder: string
  readonly onUpdateTuning: AgentSessionSettingsDrawerProps['onUpdateTuning']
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
      <StudioTextarea
        data-testid={SYSTEM_PROMPT_INPUT_TEST_ID}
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
  readonly onUpdateTuning: AgentSessionSettingsDrawerProps['onUpdateTuning']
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

function PositiveIntegerField(props: {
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

function TokenUsageSummaryRow(props: { readonly usage: ControlPlaneTokenUsage }): JSX.Element {
  const { usage } = props
  const totalInput = usage.uncachedInput + usage.cacheWrite
  const summaryText = [
    `${TOKEN_INPUT_LABEL} ${formatCompactTokenCount(totalInput)}`,
    `${TOKEN_CACHE_READ_LABEL} ${formatCompactTokenCount(usage.cacheRead)}`,
    `${TOKEN_OUTPUT_LABEL} ${formatCompactTokenCount(usage.output)}`,
    `${TOKEN_REASONING_LABEL} ${formatCompactTokenCount(usage.reasoning)}`,
  ].join(TOKEN_SUMMARY_SEPARATOR)

  return (
    <div className="pt-2 studio-hairline-t flex items-center justify-between gap-2 text-[11px]">
      <span className="text-[var(--studio-ink-muted)] shrink-0">{TOKEN_SUMMARY_HEADING}</span>
      <span className="studio-mono text-[var(--studio-ink-secondary)] truncate">{summaryText}</span>
    </div>
  )
}

function SamplingLimitsSection(props: {
  readonly isReadOnly: boolean
  readonly tuning: AgentSessionTuningState
  readonly tokenUsage?: ControlPlaneTokenUsage
  readonly onUpdateTuning: AgentSessionSettingsDrawerProps['onUpdateTuning']
}): JSX.Element {
  const totalTokens = sumTokenUsage(props.tokenUsage)

  return (
    <section className={SECTION_CARD_CLASS}>
      <span className="studio-overline block">{SAMPLING_HEADING}</span>

      <TemperatureControl
        isReadOnly={props.isReadOnly}
        temperature={props.tuning.temperature}
        onUpdateTuning={props.onUpdateTuning}
      />

      <div className="grid grid-cols-2 gap-3">
        <PositiveIntegerField
          label={MAX_OUTPUT_TOKENS_LABEL}
          ariaLabel={MAX_OUTPUT_TOKENS_ARIA_LABEL}
          value={props.tuning.maxOutputTokens}
          isReadOnly={props.isReadOnly}
          onChange={(nextMaxTokens) =>
            props.onUpdateTuning((current) => ({ ...current, maxOutputTokens: nextMaxTokens }))
          }
        />
        <PositiveIntegerField
          label={MAX_STEPS_LABEL}
          ariaLabel={MAX_STEPS_ARIA_LABEL}
          value={props.tuning.maxSteps}
          isReadOnly={props.isReadOnly}
          onChange={(nextMaxSteps) =>
            props.onUpdateTuning((current) => ({ ...current, maxSteps: nextMaxSteps }))
          }
        />
      </div>

      {props.tokenUsage && totalTokens > 0 && <TokenUsageSummaryRow usage={props.tokenUsage} />}
    </section>
  )
}

function ToolToggleRow(props: {
  readonly tool: ControlPlaneAgentToolItem
  readonly isEnabled: boolean
  readonly isReadOnly: boolean
  readonly onToggle: (toolName: string, shouldEnable: boolean) => void
}): JSX.Element {
  const { tool } = props
  return (
    <div className={`${ITEM_ROW_CLASS} flex items-start justify-between gap-3 py-2`}>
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
        isChecked={props.isEnabled}
        disabled={props.isReadOnly}
        onCheckedChange={(shouldEnable) => props.onToggle(tool.name, shouldEnable)}
      />
    </div>
  )
}

function SkillSummaryCard(props: { readonly skill: ControlPlaneAgentSkillItem }): JSX.Element {
  const { skill } = props
  const sourcePath = skill.sourcePath?.trim()
  return (
    <div className="rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)]/65 px-3 py-2">
      <div className="text-xs font-medium text-[var(--studio-ink-primary)]">{skill.name}</div>
      {skill.description && (
        <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--studio-ink-muted)]">
          {skill.description}
        </div>
      )}
      {sourcePath && (
        <div className="mt-1 studio-mono text-[10px] text-[var(--studio-ink-faint)] break-all">
          {sourcePath}
        </div>
      )}
    </div>
  )
}

function MemoryToggleCard(props: {
  readonly isMemoryEnabled: boolean
  readonly isReadOnly: boolean
  readonly onToggleMemory: (isNextEnabled: boolean) => void
}): JSX.Element {
  return (
    <div className={`${ITEM_ROW_CLASS} flex items-center justify-between gap-3 py-2.5`}>
      <div className="min-w-0">
        <div className="text-xs font-medium text-[var(--studio-ink-primary)]">{MEMORY_TITLE}</div>
        <div className="mt-0.5 text-[11px] text-[var(--studio-ink-muted)]">
          {MEMORY_DESCRIPTION}
        </div>
      </div>
      <StudioSwitch
        size="sm"
        ariaLabel={MEMORY_SWITCH_ARIA_LABEL}
        isChecked={props.isMemoryEnabled}
        disabled={props.isReadOnly}
        onCheckedChange={props.onToggleMemory}
      />
    </div>
  )
}

function ToolGroupList(props: {
  readonly totalToolCount: number
  readonly groupedTools: readonly ToolCategoryGroup[]
  readonly disabledToolSet: ReadonlySet<string>
  readonly isReadOnly: boolean
  readonly onToggleTool: (toolName: string, shouldEnable: boolean) => void
}): JSX.Element {
  if (props.totalToolCount === 0) {
    return <p className="text-xs text-[var(--studio-ink-muted)]">{EMPTY_TOOLS_MESSAGE}</p>
  }
  if (props.groupedTools.length === 0) {
    return <p className="text-xs text-[var(--studio-ink-muted)]">{EMPTY_FILTERED_TOOLS_MESSAGE}</p>
  }
  return (
    <div className="space-y-3">
      {props.groupedTools.map((group) => (
        <div key={group.label} className="space-y-1.5">
          <div className="text-[11px] font-medium text-[var(--studio-ink-muted)]">
            {group.label} ({group.tools.length})
          </div>
          <div className="space-y-1.5">
            {group.tools.map((tool) => (
              <ToolToggleRow
                key={tool.name}
                tool={tool}
                isEnabled={!props.disabledToolSet.has(tool.name)}
                isReadOnly={props.isReadOnly}
                onToggle={props.onToggleTool}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

function LoadedSkillsSection(props: {
  readonly skills: readonly ControlPlaneAgentSkillItem[]
}): JSX.Element | null {
  if (props.skills.length === 0) return null
  return (
    <div className="space-y-1.5 pt-2 studio-hairline-t">
      <div className="text-xs font-medium text-[var(--studio-ink-secondary)]">
        {LOADED_SKILLS_PREFIX} ({props.skills.length})
      </div>
      <div className="space-y-1.5">
        {props.skills.map((skill) => (
          <SkillSummaryCard key={skill.name} skill={skill} />
        ))}
      </div>
    </div>
  )
}

function CapabilitiesSection(props: {
  readonly isReadOnly: boolean
  readonly tuning: AgentSessionTuningState
  readonly tools: readonly ControlPlaneAgentToolItem[]
  readonly skills: readonly ControlPlaneAgentSkillItem[]
  readonly onUpdateTuning: AgentSessionSettingsDrawerProps['onUpdateTuning']
}): JSX.Element {
  const [filterQuery, setFilterQuery] = useState('')
  const disabledToolSet = useMemo(
    () => new Set(props.tuning.disabledTools),
    [props.tuning.disabledTools],
  )
  const enabledCount = useMemo(
    () => countEnabledTools(props.tools, disabledToolSet),
    [disabledToolSet, props.tools],
  )
  const groupedTools = useMemo(() => {
    const normalizedQuery = filterQuery.trim().toLowerCase()
    const filtered =
      normalizedQuery.length === 0
        ? props.tools
        : props.tools.filter(
            (tool) =>
              tool.name.toLowerCase().includes(normalizedQuery) ||
              tool.description.toLowerCase().includes(normalizedQuery),
          )
    return groupToolsByCategory(filtered)
  }, [props.tools, filterQuery])

  const handleToggleTool = (toolName: string, shouldEnable: boolean): void => {
    props.onUpdateTuning((current) => {
      const nextDisabled = new Set(current.disabledTools)
      if (shouldEnable) nextDisabled.delete(toolName)
      else nextDisabled.add(toolName)
      return { ...current, disabledTools: Array.from(nextDisabled) }
    })
  }

  return (
    <section className={SECTION_CARD_CLASS}>
      <span className="studio-overline block">{CAPABILITIES_HEADING}</span>

      <MemoryToggleCard
        isMemoryEnabled={props.tuning.isMemoryEnabled}
        isReadOnly={props.isReadOnly}
        onToggleMemory={(isNextEnabled) =>
          props.onUpdateTuning((current) => ({ ...current, isMemoryEnabled: isNextEnabled }))
        }
      />

      <div className="space-y-2 pt-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-[var(--studio-ink-secondary)]">
            {AVAILABLE_TOOLS_LABEL} ({enabledCount}/{props.tools.length})
          </span>
          {props.tools.length > 0 && (
            <StudioButton
              variant="ghost"
              size="xs"
              disabled={props.isReadOnly || enabledCount === props.tools.length}
              onClick={() => props.onUpdateTuning((current) => ({ ...current, disabledTools: [] }))}
            >
              {ENABLE_ALL_TOOLS_LABEL}
            </StudioButton>
          )}
        </div>

        {props.tools.length > TOOL_FILTER_THRESHOLD && (
          <StudioInput
            size="sm"
            icon={Search}
            value={filterQuery}
            placeholder={TOOL_FILTER_PLACEHOLDER}
            onChange={(event) => setFilterQuery(event.target.value)}
          />
        )}

        <ToolGroupList
          totalToolCount={props.tools.length}
          groupedTools={groupedTools}
          disabledToolSet={disabledToolSet}
          isReadOnly={props.isReadOnly}
          onToggleTool={handleToggleTool}
        />
      </div>

      <LoadedSkillsSection skills={props.skills} />
    </section>
  )
}

/**
 * Unified slide-over drawer ("会话配置与工具") consolidating only session-scoped controls
 * not already present in the composer bar: working directory, extra system instructions,
 * sampling/step limits, token usage summary, memory toggle, categorized tools, and loaded skills.
 */
export function AgentSessionSettingsDrawer(props: AgentSessionSettingsDrawerProps): JSX.Element {
  const availableToolNames = useMemo(
    () => new Set(props.tools.map((tool) => tool.name)),
    [props.tools],
  )
  const overrideCount = countActiveTuningOverrides(props.tuning, availableToolNames)
  const promptPlaceholder =
    props.defaultSystemPromptPlaceholder?.trim() || SYSTEM_PROMPT_PLACEHOLDER

  const footer = (
    <div className="w-full flex items-center justify-between gap-3">
      <span className="min-w-0 truncate text-[11px] text-[var(--studio-ink-muted)]">
        {overrideCount > 0
          ? `${CUSTOM_OVERRIDE_PREFIX}${String(overrideCount)}${CUSTOM_OVERRIDE_SUFFIX}`
          : DEFAULT_STATUS_LABEL}
      </span>
      <StudioButton
        variant="secondary"
        size="sm"
        icon={RotateCcw}
        disabled={props.isReadOnly || overrideCount === 0}
        onClick={props.onResetTuning}
      >
        {RESET_ALL_LABEL}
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
        <WorkingDirectorySection
          isReadOnly={props.isReadOnly}
          workingDirectory={props.tuning.workingDirectory}
          onUpdateTuning={props.onUpdateTuning}
        />
        <SystemPromptSection
          isReadOnly={props.isReadOnly}
          systemPrompt={props.tuning.systemPrompt}
          placeholder={promptPlaceholder}
          onUpdateTuning={props.onUpdateTuning}
        />
        <SamplingLimitsSection
          isReadOnly={props.isReadOnly}
          tuning={props.tuning}
          tokenUsage={props.tokenUsage}
          onUpdateTuning={props.onUpdateTuning}
        />
        <CapabilitiesSection
          isReadOnly={props.isReadOnly}
          tuning={props.tuning}
          tools={props.tools}
          skills={props.skills}
          onUpdateTuning={props.onUpdateTuning}
        />
      </div>
    </StudioSlideOver>
  )
}
