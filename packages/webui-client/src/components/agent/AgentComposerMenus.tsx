import type {
  ControlPlaneAgentSkillItem,
  ControlPlaneAgentToolItem,
} from '@elysia-ai/webui/contracts'
import {
  AlertTriangle,
  AtSign,
  Blocks,
  Compass,
  Eraser,
  GitFork,
  ListTodo,
  Minimize2,
  PlusCircle,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Wrench,
  Zap,
} from 'lucide-react'
import type { JSX } from 'react'
import type { StudioIconComponent } from '../ui/ui-helpers.ts'
import type { ControlPlaneApprovalMode } from './agent-session-tuning.ts'

const MENTION_MENU_TEST_ID = 'agent-composer-mention-menu'
const SLASH_MENU_TEST_ID = 'agent-composer-slash-menu'
const MENTION_EMPTY_LABEL = '无匹配的上下文引用'
const SLASH_EMPTY_LABEL = '无匹配的快捷命令'
const MENTION_HEADER_LABEL = '引用上下文'
const SLASH_HEADER_LABEL = '快捷操作'
const MENTION_HINT_LABEL = '↑↓ 选择 · Enter 插入'
const SLASH_HINT_LABEL = '↑↓ 选择 · Enter 执行'
const MAX_ERROR_LOG_LINES = 8
const ERROR_LOG_CHIP_ID = 'recent-error-logs'
const ERROR_LOG_CHIP_LABEL = '最近错误日志'
const CURRENT_PAGE_CHIP_ID = 'current-page'
const PLUGIN_CHIP_ID_PREFIX = 'plugin:'
const TOOL_CHIP_ID_PREFIX = 'tool:'
const SKILL_CHIP_ID_PREFIX = 'skill:'
const PRESET_SLASH_ID_PREFIX = 'preset:'
const CURRENT_PAGE_CATEGORY = '当前页面'
const PLUGIN_CATEGORY = '插件'
const TOOL_CATEGORY = '工具'
const SKILL_CATEGORY = '技能'
const LOG_CATEGORY = '日志'
const TRIGGER_AT_CHAR = '@'
const TRIGGER_SLASH_CHAR = '/'
const TRIGGER_PREFIX_LENGTH = 1
const NEWLINE_CHAR = '\n'
const CHIP_LABEL_SEPARATOR = ': '
const TOOL_RISK_LEVEL_PREFIX = '风险级别: '
const SKILL_SOURCE_PREFIX = '来源: '
const WHITESPACE_PATTERN = /\s/

/** Default prompt dispatched when a user executes the `/compact` slash command. */
export const SLASH_COMPACT_PROMPT = '请总结并精简当前对话的关键上下文、已确认决定与待办事项。'

/** Shared persona prompt presets used by both the tuning drawer and `/preset:*` slash commands. */
export const AGENT_PERSONA_PRESETS: readonly {
  readonly command: string
  readonly label: string
  readonly description: string
  readonly prompt: string
}[] = [
  {
    command: '/preset:严谨',
    label: '严谨工程助手',
    description: '先核实事实与约束，给出最小改动方案',
    prompt:
      '你是一名严谨的软件工程助手。先核实事实与约束，给出结构清晰、可直接执行的最小改动方案。',
  },
  {
    command: '/preset:精炼',
    label: '精炼直答',
    description: '直接给出结论与关键步骤，减少铺垫',
    prompt: '请直接给出结论与关键步骤，避免寒暄、重复背景和不必要的铺垫。',
  },
  {
    command: '/preset:深度',
    label: '深度推理分析',
    description: '分步分析边界条件、权衡与核心假设',
    prompt: '请分步分析问题、边界条件与潜在权衡，在给出最终建议前验证核心假设。',
  },
]

/** Context chip attached to a composer message (e.g. current workspace route or `@` mention). */
export interface AgentPageContextChip {
  readonly id: string
  readonly label: string
  readonly summary: string
}

/** Data sources exposed to the `@` context mention popover inside the composer. */
export interface AgentComposerMentionSources {
  readonly currentPage?: AgentPageContextChip | null
  readonly plugins?: readonly {
    readonly id: string
    readonly label: string
    readonly summary: string
  }[]
  readonly tools?: readonly ControlPlaneAgentToolItem[]
  readonly skills?: readonly ControlPlaneAgentSkillItem[]
  readonly recentErrorLogs?: readonly string[]
}

/** Action handlers invoked by `/` slash commands inside the composer. */
export interface AgentComposerSlashHandlers {
  readonly onNewSession?: () => void
  readonly onForkSession?: () => void
  readonly onOpenTuning?: () => void
  readonly onOpenCapabilities?: () => void
  readonly onApplyPersonaPrompt?: (prompt: string) => void
  readonly onTogglePlanMode?: () => void
  readonly onChangeApprovalMode?: (mode: ControlPlaneApprovalMode) => void
}

/** Active `@<query>` token span within the composer textarea. */
export interface MentionTriggerMatch {
  readonly startIndex: number
  readonly endIndex: number
  readonly query: string
}

/** Active leading `/<query>` token within the composer textarea. */
export interface SlashTriggerMatch {
  readonly query: string
}

/** Selectable item rendered in the `@` mention menu. */
export interface ComposerMentionOption {
  readonly id: string
  readonly category: string
  readonly label: string
  readonly chipLabel: string
  readonly summary: string
  readonly icon: StudioIconComponent
}

/** Action identifiers supported by the `/` slash quick action menu. */
export type ComposerSlashActionId =
  | 'plan'
  | 'mode-ask'
  | 'mode-auto'
  | 'mode-full'
  | 'new'
  | 'fork'
  | 'clear'
  | 'compact'
  | 'params'
  | 'tools'
  | 'preset'

/** Selectable item rendered in the `/` slash action menu. */
export interface ComposerSlashOption {
  readonly id: string
  readonly action: ComposerSlashActionId
  readonly command: string
  readonly label: string
  readonly description: string
  readonly icon: StudioIconComponent
  readonly prompt?: string
}

const MENU_PANEL_CLASS =
  'rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] shadow-[var(--studio-shadow-crystal)] overflow-hidden'
const MENU_HEADER_CLASS =
  'px-3 py-1.5 studio-hairline-b bg-[var(--studio-surface-subtle)]/75 text-[11px] font-medium text-[var(--studio-ink-muted)] flex items-center justify-between'
const MENU_LIST_CLASS = 'max-h-56 overflow-y-auto py-1'
const MENU_OPTION_BASE_CLASS =
  'w-full flex items-center gap-2.5 px-3 py-1.5 text-left transition-colors cursor-pointer'
const MENU_OPTION_ACTIVE_CLASS = 'bg-[var(--studio-accent-soft)] text-[var(--studio-ink-primary)]'
const MENU_OPTION_IDLE_CLASS =
  'text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)]'

const STATIC_SLASH_OPTIONS: readonly ComposerSlashOption[] = [
  {
    id: 'plan',
    action: 'plan',
    command: '/plan',
    label: '切换规划任务模式 (Plan)',
    description: '仅调用只读工具调研并输出分步执行计划',
    icon: ListTodo,
  },
  {
    id: 'mode-ask',
    action: 'mode-ask',
    command: '/mode:ask',
    label: '切换为修改前提问',
    description: '任何修改或写入操作前先请求确认',
    icon: ShieldAlert,
  },
  {
    id: 'mode-auto',
    action: 'mode-auto',
    command: '/mode:auto',
    label: '切换为自动审批',
    description: '常规操作自动放行，高危操作需确认',
    icon: ShieldCheck,
  },
  {
    id: 'mode-full',
    action: 'mode-full',
    command: '/mode:full',
    label: '切换为完全控制',
    description: '当前会话工具全程自动执行，免审批打断',
    icon: Zap,
  },
  {
    id: 'new',
    action: 'new',
    command: '/new',
    label: '开启新对话',
    description: '创建一个全新的空白会话',
    icon: PlusCircle,
  },
  {
    id: 'fork',
    action: 'fork',
    command: '/fork',
    label: '分叉支线对话',
    description: '从当前最新回复分叉支线对话',
    icon: GitFork,
  },
  {
    id: 'clear',
    action: 'clear',
    command: '/clear',
    label: '清空草稿与附件',
    description: '清空输入框草稿与已选附件',
    icon: Eraser,
  },
  {
    id: 'compact',
    action: 'compact',
    command: '/compact',
    label: '精简上下文',
    description: '请求总结并精简当前对话上下文',
    icon: Minimize2,
  },
  {
    id: 'params',
    action: 'params',
    command: '/params',
    label: '对话参数',
    description: '打开对话参数抽屉',
    icon: SlidersHorizontal,
  },
  {
    id: 'tools',
    action: 'tools',
    command: '/tools',
    label: '工具与技能',
    description: '打开工具与技能抽屉',
    icon: Wrench,
  },
  ...AGENT_PERSONA_PRESETS.map((preset) => ({
    id: `${PRESET_SLASH_ID_PREFIX}${preset.command}`,
    action: 'preset' as const,
    command: preset.command,
    label: preset.label,
    description: preset.description,
    icon: Sparkles,
    prompt: preset.prompt,
  })),
]

/**
 * Detect whether the cursor sits inside an active `@<query>` mention token.
 * Requires `@` to be at the start of text or immediately preceded by whitespace so email
 * addresses never trigger the popover.
 *
 * @param text - Full textarea draft text.
 * @param cursorPosition - Current selection start offset.
 * @returns Token span and query text, or `null` when inactive.
 */
export function detectMentionTrigger(
  text: string,
  cursorPosition: number,
): MentionTriggerMatch | null {
  const safeCursor = Math.max(0, Math.min(cursorPosition, text.length))
  const textBeforeCursor = text.slice(0, safeCursor)
  const lastAtIndex = textBeforeCursor.lastIndexOf(TRIGGER_AT_CHAR)
  if (
    lastAtIndex < 0 ||
    (lastAtIndex > 0 && !WHITESPACE_PATTERN.test(textBeforeCursor.charAt(lastAtIndex - 1)))
  ) {
    return null
  }
  const query = textBeforeCursor.slice(lastAtIndex + TRIGGER_PREFIX_LENGTH)
  return WHITESPACE_PATTERN.test(query)
    ? null
    : { startIndex: lastAtIndex, endIndex: safeCursor, query }
}

/**
 * Detect whether a single-line composer draft begins with an active `/<query>` slash command.
 *
 * @param text - Full textarea draft text.
 * @param cursorPosition - Current selection start offset.
 * @returns Query string after `/`, or `null` when inactive.
 */
export function detectSlashTrigger(text: string, cursorPosition: number): SlashTriggerMatch | null {
  if (
    text.includes(NEWLINE_CHAR) ||
    !text.startsWith(TRIGGER_SLASH_CHAR) ||
    cursorPosition < TRIGGER_PREFIX_LENGTH
  ) {
    return null
  }
  const safeCursor = Math.min(cursorPosition, text.length)
  const query = text.slice(TRIGGER_PREFIX_LENGTH, safeCursor)
  return WHITESPACE_PATTERN.test(query) ? null : { query }
}

function matchesSearchQuery(query: string, fields: readonly string[]): boolean {
  if (query.length === 0) return true
  const normalized = query.toLowerCase()
  return fields.some((field) => field.toLowerCase().includes(normalized))
}

/**
 * Build filtered `@` context mention options from the supplied mention sources.
 *
 * @param sources - Optional context sources provided by the host workspace or companion pane.
 * @param query - Active query string following `@`.
 * @returns Ordered list of matching mention options.
 */
export function buildMentionOptions(
  sources: AgentComposerMentionSources | undefined,
  query: string,
): readonly ComposerMentionOption[] {
  if (!sources) return []
  const options: ComposerMentionOption[] = []

  if (sources.currentPage) {
    options.push({
      id: CURRENT_PAGE_CHIP_ID,
      category: CURRENT_PAGE_CATEGORY,
      label: sources.currentPage.label,
      chipLabel: `${CURRENT_PAGE_CATEGORY}${CHIP_LABEL_SEPARATOR}${sources.currentPage.label}`,
      summary: sources.currentPage.summary,
      icon: Compass,
    })
  }

  for (const plugin of sources.plugins ?? []) {
    options.push({
      id: `${PLUGIN_CHIP_ID_PREFIX}${plugin.id}`,
      category: PLUGIN_CATEGORY,
      label: plugin.label,
      chipLabel: `${PLUGIN_CATEGORY}${CHIP_LABEL_SEPARATOR}${plugin.label}`,
      summary: plugin.summary,
      icon: Blocks,
    })
  }

  for (const tool of sources.tools ?? []) {
    options.push({
      id: `${TOOL_CHIP_ID_PREFIX}${tool.name}`,
      category: TOOL_CATEGORY,
      label: tool.name,
      chipLabel: `${TOOL_CATEGORY}${CHIP_LABEL_SEPARATOR}${tool.name}`,
      summary: tool.description || `${TOOL_RISK_LEVEL_PREFIX}${tool.riskLevel}`,
      icon: Wrench,
    })
  }

  for (const skill of sources.skills ?? []) {
    const sourceSuffix = skill.sourcePath
      ? `${NEWLINE_CHAR}${SKILL_SOURCE_PREFIX}${skill.sourcePath}`
      : ''
    options.push({
      id: `${SKILL_CHIP_ID_PREFIX}${skill.name}`,
      category: SKILL_CATEGORY,
      label: skill.name,
      chipLabel: `${SKILL_CATEGORY}${CHIP_LABEL_SEPARATOR}${skill.name}`,
      summary: `${skill.description || skill.name}${sourceSuffix}`,
      icon: Sparkles,
    })
  }

  if (sources.recentErrorLogs && sources.recentErrorLogs.length > 0) {
    const recentSlice = sources.recentErrorLogs.slice(-MAX_ERROR_LOG_LINES)
    options.push({
      id: ERROR_LOG_CHIP_ID,
      category: LOG_CATEGORY,
      label: ERROR_LOG_CHIP_LABEL,
      chipLabel: ERROR_LOG_CHIP_LABEL,
      summary: recentSlice.join(NEWLINE_CHAR),
      icon: AlertTriangle,
    })
  }

  return options.filter((option) =>
    matchesSearchQuery(query, [option.category, option.label, option.chipLabel, option.summary]),
  )
}

/**
 * Build filtered `/` slash command options matching the active query.
 *
 * @param query - Active query string following leading `/`.
 * @returns Ordered list of matching slash actions.
 */
export function buildSlashOptions(query: string): readonly ComposerSlashOption[] {
  return STATIC_SLASH_OPTIONS.filter((option) =>
    matchesSearchQuery(query, [option.command, option.label, option.description]),
  )
}

function ComposerCommandMenu<
  TOption extends { readonly id: string; readonly icon: StudioIconComponent },
>(props: {
  readonly testId: string
  readonly headerTitle: JSX.Element
  readonly hintLabel: string
  readonly emptyLabel: string
  readonly options: readonly TOption[]
  readonly activeIndex: number
  readonly onHoverIndex: (index: number) => void
  readonly onSelect: (option: TOption) => void
  readonly renderOptionBody: (option: TOption) => JSX.Element
}): JSX.Element {
  return (
    <div role="listbox" data-testid={props.testId} className={MENU_PANEL_CLASS}>
      <div className={MENU_HEADER_CLASS}>
        {props.headerTitle}
        <span className="text-[10px]">{props.hintLabel}</span>
      </div>
      {props.options.length === 0 ? (
        <div className="px-3 py-2.5 text-xs text-[var(--studio-ink-muted)]">{props.emptyLabel}</div>
      ) : (
        <div className={MENU_LIST_CLASS}>
          {props.options.map((option, index) => {
            const Icon = option.icon
            const isActive = index === props.activeIndex
            return (
              <button
                key={option.id}
                type="button"
                role="option"
                aria-selected={isActive}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => props.onHoverIndex(index)}
                onClick={() => props.onSelect(option)}
                className={`${MENU_OPTION_BASE_CLASS} ${
                  isActive ? MENU_OPTION_ACTIVE_CLASS : MENU_OPTION_IDLE_CLASS
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0 text-[var(--studio-accent)]" />
                {props.renderOptionBody(option)}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

/** Props accepted by {@link AgentMentionMenu}. */
export interface AgentMentionMenuProps {
  readonly options: readonly ComposerMentionOption[]
  readonly activeIndex: number
  readonly onHoverIndex: (index: number) => void
  readonly onSelect: (option: ComposerMentionOption) => void
}

/** Floating Columbina menu rendering `@` context mention suggestions above the composer. */
export function AgentMentionMenu(props: AgentMentionMenuProps): JSX.Element {
  return (
    <ComposerCommandMenu
      testId={MENTION_MENU_TEST_ID}
      headerTitle={
        <span className="inline-flex items-center gap-1">
          <AtSign className="h-3 w-3" />
          <span>{MENTION_HEADER_LABEL}</span>
        </span>
      }
      hintLabel={MENTION_HINT_LABEL}
      emptyLabel={MENTION_EMPTY_LABEL}
      options={props.options}
      activeIndex={props.activeIndex}
      onHoverIndex={props.onHoverIndex}
      onSelect={props.onSelect}
      renderOptionBody={(option) => (
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="text-[10px] font-medium px-1.5 py-0.25 rounded-[var(--studio-radius-xs)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-muted)] shrink-0">
              {option.category}
            </span>
            <span className="text-xs font-medium text-[var(--studio-ink-primary)] truncate">
              {option.label}
            </span>
          </div>
          <div className="text-[11px] text-[var(--studio-ink-muted)] truncate">
            {option.summary.split(NEWLINE_CHAR)[0]}
          </div>
        </div>
      )}
    />
  )
}

/** Props accepted by {@link AgentSlashMenu}. */
export interface AgentSlashMenuProps {
  readonly options: readonly ComposerSlashOption[]
  readonly activeIndex: number
  readonly onHoverIndex: (index: number) => void
  readonly onSelect: (option: ComposerSlashOption) => void
}

/** Floating Columbina menu rendering `/` slash quick actions above the composer. */
export function AgentSlashMenu(props: AgentSlashMenuProps): JSX.Element {
  return (
    <ComposerCommandMenu
      testId={SLASH_MENU_TEST_ID}
      headerTitle={<span>{SLASH_HEADER_LABEL}</span>}
      hintLabel={SLASH_HINT_LABEL}
      emptyLabel={SLASH_EMPTY_LABEL}
      options={props.options}
      activeIndex={props.activeIndex}
      onHoverIndex={props.onHoverIndex}
      onSelect={props.onSelect}
      renderOptionBody={(option) => (
        <div className="min-w-0 flex-1 flex items-center gap-2">
          <span className="studio-mono text-[11px] font-medium px-1.5 py-0.5 rounded-[var(--studio-radius-xs)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-primary)] shrink-0">
            {option.command}
          </span>
          <div className="min-w-0 flex-1">
            <span className="text-xs font-medium text-[var(--studio-ink-primary)] mr-1.5">
              {option.label}
            </span>
            <span className="text-[11px] text-[var(--studio-ink-muted)] truncate">
              {option.description}
            </span>
          </div>
        </div>
      )}
    />
  )
}
