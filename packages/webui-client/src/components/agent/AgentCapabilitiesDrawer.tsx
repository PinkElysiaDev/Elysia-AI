import type {
  ControlPlaneAgentSkillItem,
  ControlPlaneAgentToolItem,
} from '@elysia-ai/webui/contracts'
import { RotateCcw, Search, Wrench } from 'lucide-react'
import { type JSX, useMemo, useState } from 'react'
import { StudioButton, StudioInput, StudioSlideOver, StudioSwitch } from '../ui/index.ts'
import type { AgentSessionTuningState } from './agent-session-tuning.ts'

const DRAWER_WIDTH_PX = 480
const DRAWER_TEST_ID = 'agent-capabilities-drawer'
const DRAWER_TITLE = '工具与技能'
const DRAWER_DESCRIPTION = '管理当前会话的长期记忆检索、可用工具开关与已加载技能'
const MEMORY_TITLE = '长期记忆检索与注入'
const MEMORY_DESCRIPTION = '关闭后本会话不自动检索跨会话记忆'
const MEMORY_SWITCH_ARIA_LABEL = '启用会话长期记忆'
const AVAILABLE_TOOLS_LABEL = '可用工具'
const ENABLE_ALL_TOOLS_LABEL = '全部启用'
const DISABLE_ALL_TOOLS_LABEL = '全部禁用'
const TOOL_FILTER_PLACEHOLDER = '筛选工具名称或描述…'
const EMPTY_TOOLS_MESSAGE = '暂无可用工具'
const EMPTY_FILTERED_TOOLS_MESSAGE = '无匹配工具'
const TOOL_SWITCH_ARIA_PREFIX = '工具开关 '
const LOADED_SKILLS_PREFIX = '已加载技能'
const EMPTY_SKILLS_MESSAGE = '暂无已加载技能'
const FOOTER_TOOLS_LABEL = '工具'
const FOOTER_SKILLS_LABEL = '技能'
const RESET_CAPABILITIES_LABEL = '恢复全部工具与记忆'
const TOOL_FILTER_THRESHOLD = 6

const SECTION_CARD_CLASS =
  'rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline)] bg-[var(--studio-surface)]/80 p-3.5 space-y-3'

/** Props accepted by {@link AgentCapabilitiesDrawer}. */
export interface AgentCapabilitiesDrawerProps {
  readonly isOpen: boolean
  readonly onClose: () => void
  readonly isReadOnly: boolean
  readonly tuning: AgentSessionTuningState
  readonly onUpdateTuning: (
    updater: (current: AgentSessionTuningState) => AgentSessionTuningState,
  ) => void
  readonly tools: readonly ControlPlaneAgentToolItem[]
  readonly skills: readonly ControlPlaneAgentSkillItem[]
}

function MemoryToggleCard(props: {
  readonly isReadOnly: boolean
  readonly isMemoryEnabled: boolean
  readonly onChange: (isNextEnabled: boolean) => void
}): JSX.Element {
  return (
    <section className={SECTION_CARD_CLASS}>
      <div className="flex items-center justify-between gap-3">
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
          onCheckedChange={props.onChange}
        />
      </div>
    </section>
  )
}

function countEnabledTools(
  tools: readonly ControlPlaneAgentToolItem[],
  disabledToolSet: ReadonlySet<string>,
): number {
  let enabledCount = 0
  for (const tool of tools) {
    if (!disabledToolSet.has(tool.name)) enabledCount += 1
  }
  return enabledCount
}

function ToolToggleRow(props: {
  readonly tool: ControlPlaneAgentToolItem
  readonly isEnabled: boolean
  readonly isReadOnly: boolean
  readonly onToggle: (toolName: string, shouldEnable: boolean) => void
}): JSX.Element {
  const { tool } = props
  return (
    <div className="flex items-start justify-between gap-3 rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface)] px-3 py-2">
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

function ToolListBody(props: {
  readonly totalToolCount: number
  readonly filteredTools: readonly ControlPlaneAgentToolItem[]
  readonly disabledToolSet: ReadonlySet<string>
  readonly isReadOnly: boolean
  readonly onToggleTool: (toolName: string, shouldEnable: boolean) => void
}): JSX.Element {
  if (props.totalToolCount === 0) {
    return <p className="text-xs text-[var(--studio-ink-muted)]">{EMPTY_TOOLS_MESSAGE}</p>
  }
  if (props.filteredTools.length === 0) {
    return <p className="text-xs text-[var(--studio-ink-muted)]">{EMPTY_FILTERED_TOOLS_MESSAGE}</p>
  }
  return (
    <div className="space-y-1.5">
      {props.filteredTools.map((tool) => (
        <ToolToggleRow
          key={tool.name}
          tool={tool}
          isEnabled={!props.disabledToolSet.has(tool.name)}
          isReadOnly={props.isReadOnly}
          onToggle={props.onToggleTool}
        />
      ))}
    </div>
  )
}

function ToolToggleList(props: {
  readonly isReadOnly: boolean
  readonly disabledToolSet: ReadonlySet<string>
  readonly enabledCount: number
  readonly tools: readonly ControlPlaneAgentToolItem[]
  readonly onUpdateTuning: AgentCapabilitiesDrawerProps['onUpdateTuning']
}): JSX.Element {
  const [filterQuery, setFilterQuery] = useState('')
  const filteredTools = useMemo(() => {
    const normalizedQuery = filterQuery.trim().toLowerCase()
    if (normalizedQuery.length === 0) return props.tools
    return props.tools.filter(
      (tool) =>
        tool.name.toLowerCase().includes(normalizedQuery) ||
        tool.description.toLowerCase().includes(normalizedQuery),
    )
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
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-[var(--studio-ink-secondary)]">
          {AVAILABLE_TOOLS_LABEL} ({props.enabledCount}/{props.tools.length})
        </span>
        {props.tools.length > 0 && (
          <div className="flex items-center gap-1">
            <StudioButton
              variant="ghost"
              size="xs"
              disabled={props.isReadOnly || props.enabledCount === props.tools.length}
              onClick={() => props.onUpdateTuning((current) => ({ ...current, disabledTools: [] }))}
            >
              {ENABLE_ALL_TOOLS_LABEL}
            </StudioButton>
            <StudioButton
              variant="ghost"
              size="xs"
              disabled={props.isReadOnly || props.enabledCount === 0}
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
          value={filterQuery}
          placeholder={TOOL_FILTER_PLACEHOLDER}
          onChange={(event) => setFilterQuery(event.target.value)}
        />
      )}

      <ToolListBody
        totalToolCount={props.tools.length}
        filteredTools={filteredTools}
        disabledToolSet={props.disabledToolSet}
        isReadOnly={props.isReadOnly}
        onToggleTool={handleToggleTool}
      />
    </section>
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

function LoadedSkillsList(props: {
  readonly skills: readonly ControlPlaneAgentSkillItem[]
}): JSX.Element {
  return (
    <section className={SECTION_CARD_CLASS}>
      <div className="text-xs font-medium text-[var(--studio-ink-secondary)]">
        {LOADED_SKILLS_PREFIX} ({props.skills.length})
      </div>
      {props.skills.length === 0 ? (
        <p className="text-xs text-[var(--studio-ink-muted)]">{EMPTY_SKILLS_MESSAGE}</p>
      ) : (
        <div className="space-y-1.5">
          {props.skills.map((skill) => (
            <SkillSummaryCard key={skill.name} skill={skill} />
          ))}
        </div>
      )}
    </section>
  )
}

/**
 * Slide-over workbench dedicated to per-session long-term memory injection, available tool
 * switches, and inspection of loaded `SKILL.md` skills.
 */
export function AgentCapabilitiesDrawer(props: AgentCapabilitiesDrawerProps): JSX.Element {
  const disabledToolSet = useMemo(
    () => new Set(props.tuning.disabledTools),
    [props.tuning.disabledTools],
  )
  const enabledToolCount = useMemo(
    () => countEnabledTools(props.tools, disabledToolSet),
    [disabledToolSet, props.tools],
  )
  const isDefaultCapabilities =
    props.tuning.isMemoryEnabled && enabledToolCount === props.tools.length

  const footer = (
    <div className="w-full flex items-center justify-between gap-3">
      <span className="min-w-0 truncate text-[11px] text-[var(--studio-ink-muted)] studio-mono">
        {FOOTER_TOOLS_LABEL} {enabledToolCount}/{props.tools.length} · {FOOTER_SKILLS_LABEL}{' '}
        {props.skills.length}
      </span>
      <StudioButton
        variant="secondary"
        size="sm"
        icon={RotateCcw}
        disabled={props.isReadOnly || isDefaultCapabilities}
        onClick={() =>
          props.onUpdateTuning((current) => ({
            ...current,
            isMemoryEnabled: true,
            disabledTools: [],
          }))
        }
      >
        {RESET_CAPABILITIES_LABEL}
      </StudioButton>
    </div>
  )

  return (
    <StudioSlideOver
      isOpen={props.isOpen}
      onClose={props.onClose}
      widthPx={DRAWER_WIDTH_PX}
      icon={Wrench}
      title={DRAWER_TITLE}
      description={DRAWER_DESCRIPTION}
      testId={DRAWER_TEST_ID}
      footer={footer}
    >
      <div className="space-y-4">
        <MemoryToggleCard
          isReadOnly={props.isReadOnly}
          isMemoryEnabled={props.tuning.isMemoryEnabled}
          onChange={(isNextEnabled) =>
            props.onUpdateTuning((current) => ({ ...current, isMemoryEnabled: isNextEnabled }))
          }
        />
        <ToolToggleList
          isReadOnly={props.isReadOnly}
          disabledToolSet={disabledToolSet}
          enabledCount={enabledToolCount}
          tools={props.tools}
          onUpdateTuning={props.onUpdateTuning}
        />
        <LoadedSkillsList skills={props.skills} />
      </div>
    </StudioSlideOver>
  )
}
