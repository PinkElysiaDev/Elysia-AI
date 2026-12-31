import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Copy,
  FileDiff,
  FilePenLine,
  FilePlus2,
  HelpCircle,
  ListChecks,
  NotepadText,
  Play,
} from 'lucide-react'
import { type JSX, type MouseEvent as ReactMouseEvent, useState } from 'react'
import {
  LunarDiamondDot,
  StudioBadge,
  type StudioBadgeTone,
  StudioButton,
  StudioCollapse,
  StudioInput,
} from '../ui/index.ts'
import { AgentMarkdownContent, useClipboardCopyFeedback } from './AgentMarkdownContent.tsx'
import { isPlainRecord } from './agent-session-tuning.ts'
import {
  PLAN_STATUS_EXECUTED,
  PLAN_STATUS_PENDING,
  PLAN_STATUS_STREAMING,
  PLAN_STATUS_SUPERSEDED,
  type SessionPlanItem,
  type SessionPlanStatus,
} from './plan-projection.ts'

const DIFF_CARD_TEST_ID = 'harness-diff-card'
const TODO_CARD_TEST_ID = 'harness-todo-card'
const QUESTION_CARD_TEST_ID = 'harness-question-card'
const PLAN_ARTIFACT_CARD_TEST_ID = 'agent-plan-card'
const OPEN_PLAN_PANE_BTN_TEST_ID = 'agent-open-plan-pane-btn'
const EXECUTE_PLAN_BTN_TEST_ID = 'agent-execute-plan-btn'
const PLAN_EXECUTED_BADGE_TEST_ID = 'agent-plan-executed-badge'

const NEWLINE_CHAR = '\n'
const DIFF_ADD_PREFIX = '+'
const DIFF_ADD_HEADER_PREFIX = '+++'
const DIFF_REMOVE_PREFIX = '-'
const DIFF_REMOVE_HEADER_PREFIX = '---'
const DIFF_HUNK_PREFIX = '@@'
const DIFF_INDEX_PREFIX = 'diff '
const DIFF_INDEX_ALT_PREFIX = 'index '
const DIFF_KEY_PREFIX_LENGTH = 12

const METADATA_KIND_FILE_MUTATION = 'file_mutation' as const
const METADATA_KIND_PATCH_MUTATION = 'patch_mutation' as const
const METADATA_KIND_TODO_LIST = 'todo_list' as const
const METADATA_KIND_ASK_USER_QUESTION = 'ask_user_question' as const
const FILE_OP_WRITE = 'write' as const
const FILE_OP_EDIT = 'edit' as const
const PATCH_OPERATION_KEY = 'patch'
const DEFAULT_PATCH_OPERATION = 'update'
const TODO_STATUS_PENDING = 'pending' as const
const TODO_STATUS_IN_PROGRESS = 'in_progress' as const
const TODO_STATUS_COMPLETED = 'completed' as const

const OPERATION_BADGE_MAP: Readonly<
  Record<string, { readonly label: string; readonly tone: StudioBadgeTone }>
> = {
  [FILE_OP_WRITE]: { label: '新建/覆写', tone: 'accent' },
  [FILE_OP_EDIT]: { label: '编辑', tone: 'neutral' },
  [PATCH_OPERATION_KEY]: { label: '补丁', tone: 'accent' },
  add: { label: '新增', tone: 'ok' },
  [DEFAULT_PATCH_OPERATION]: { label: '更新', tone: 'accent' },
  delete: { label: '删除', tone: 'danger' },
}

const TODO_PRIORITY_BADGE_MAP: Readonly<
  Record<string, { readonly label: string; readonly tone: StudioBadgeTone }>
> = {
  high: { label: '高优先级', tone: 'danger' },
  medium: { label: '中优先级', tone: 'warn' },
  low: { label: '低优先级', tone: 'neutral' },
}

const TODO_HEADER_LABEL = '任务清单'
const TODO_EMPTY_LABEL = '任务清单已清空'
const TODO_COMPLETED_PREFIX = '已完成 '
const TODO_RATIO_SEPARATOR = ' / '
const QUESTION_HEADER_LABEL = '需要你的确认'
const QUESTION_MULTI_HINT = '可多选'
const QUESTION_NOTE_PLACEHOLDER = '补充说明…'
const QUESTION_NOTE_ARIA_SUFFIX = ' 补充说明'
const QUESTION_SUBMIT_LABEL = '提交回答'
const QUESTION_SUBMITTED_LABEL = '已提交回答'
const ANSWER_OPTION_SEPARATOR = '、'
const ANSWER_PART_SEPARATOR = '；'
const ANSWER_NOTE_PREFIX = '补充：'
const PLAN_EXECUTE_LABEL = '执行此计划'
const PLAN_VIEW_FULL_LABEL = '在侧栏查看完整计划 →'
const PLAN_FEEDBACK_HINT = '可在下方输入框直接提修改意见'
const PLAN_COPY_ARIA_LABEL = '复制计划 Markdown'
const PLAN_COPIED_LABEL = '已复制'
const PLAN_STREAMING_EMPTY_LABEL = '正在生成实施计划…'
const INTERACTIVE_CLICK_SELECTOR = 'button, a, input, textarea, select'
const PATCH_HEADER_PREFIX = '多文件补丁 · '
const PATCH_FILE_COUNT_SUFFIX = ' 个文件'

const PLAN_STATUS_META: Readonly<
  Record<SessionPlanStatus, { readonly label: string; readonly tone: StudioBadgeTone }>
> = {
  [PLAN_STATUS_STREAMING]: { label: '生成中…', tone: 'accent' },
  [PLAN_STATUS_PENDING]: { label: '待确认', tone: 'warn' },
  [PLAN_STATUS_EXECUTED]: { label: '✓ 已执行', tone: 'ok' },
  [PLAN_STATUS_SUPERSEDED]: { label: '已修订', tone: 'neutral' },
}

const PLAN_COPY_BUTTON_BASE_CLASS =
  'inline-flex shrink-0 items-center justify-center rounded-[var(--studio-radius-xs)] text-[var(--studio-ink-muted)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)] disabled:opacity-40 cursor-pointer transition-colors'
const PLAN_COPY_BUTTON_SM_CLASS = `${PLAN_COPY_BUTTON_BASE_CLASS} h-6 w-6`
const PLAN_COPY_BUTTON_MD_CLASS = `${PLAN_COPY_BUTTON_BASE_CLASS} h-7 w-7`

const CARD_BASE_CLASS =
  'rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline)] bg-[var(--studio-surface)] overflow-hidden'
const PLAN_CARD_CLASS =
  'rounded-[var(--studio-radius-md)] border border-[var(--studio-selenite-border)] bg-[var(--studio-surface)] overflow-hidden shadow-[var(--studio-shadow-key)]'
const PLAN_OPEN_PILL_CLASS =
  'inline-flex items-center gap-1.5 rounded-full border border-[var(--studio-selenite-border)] bg-[var(--studio-surface)]/95 px-3 py-1 text-xs font-medium text-[var(--studio-selenite)] shadow-[var(--studio-shadow-key)] backdrop-blur-sm hover:bg-[var(--studio-selenite-soft)] transition-colors cursor-pointer'
const PLAN_BODY_FADE_CLASS =
  'pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-[var(--studio-surface)] via-[var(--studio-surface)]/85 to-transparent'
const CARD_HEADER_CLASS =
  'flex items-center justify-between gap-2 px-3 py-2 text-xs text-[var(--studio-ink-secondary)]'
const DIFF_LINE_ADD_CLASS = 'bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
const DIFF_LINE_REMOVE_CLASS = 'bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]'
const DIFF_LINE_HUNK_CLASS = 'text-[var(--studio-selenite)] bg-[var(--studio-selenite-soft)]/50'
const DIFF_LINE_META_CLASS = 'text-[var(--studio-ink-muted)]'
const DIFF_LINE_CONTEXT_CLASS = 'text-[var(--studio-ink-secondary)]'
const OPTION_PILL_BASE_CLASS =
  'inline-flex items-center rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed'
const OPTION_PILL_SELECTED_CLASS =
  'border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]'
const OPTION_PILL_IDLE_CLASS =
  'border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] text-[var(--studio-ink-secondary)] hover:border-[var(--studio-accent-border)] hover:text-[var(--studio-ink-primary)]'

/** Structured metadata emitted by Harness `write` / `edit` tools. */
export interface FileMutationMetadata {
  readonly kind: 'file_mutation'
  readonly operation: 'write' | 'edit'
  readonly filePath: string
  readonly diff?: string
  readonly linesAdded?: number
  readonly linesRemoved?: number
}

/** Per-file summary item inside {@link PatchMutationMetadata}. */
export interface PatchMutationFileEntry {
  readonly filePath: string
  readonly operation: string
  readonly diff?: string
  readonly linesAdded?: number
  readonly linesRemoved?: number
}

/** Structured metadata emitted by Harness `apply_patch`. */
export interface PatchMutationMetadata {
  readonly kind: 'patch_mutation'
  readonly files: readonly PatchMutationFileEntry[]
}

/** Single checklist item inside {@link TodoListMetadata}. */
export interface TodoListItem {
  readonly id: string
  readonly content: string
  readonly status: 'pending' | 'in_progress' | 'completed'
  readonly priority?: string
}

/** Structured metadata emitted by Harness `todo_write`. */
export interface TodoListMetadata {
  readonly kind: 'todo_list'
  readonly todos: readonly TodoListItem[]
}

/** Single clarifying question inside {@link AskUserQuestionMetadata}. */
export interface AskUserQuestionItem {
  readonly id: string
  readonly question: string
  readonly options: readonly string[]
  readonly isMultiSelect?: boolean
}

/** Structured metadata emitted by Harness `ask_user_question`. */
export interface AskUserQuestionMetadata {
  readonly kind: 'ask_user_question'
  readonly questions: readonly AskUserQuestionItem[]
}

/** Discriminated union of all structured Harness tool result metadata kinds rendered as cards. */
export type HarnessToolMetadata =
  | FileMutationMetadata
  | PatchMutationMetadata
  | TodoListMetadata
  | AskUserQuestionMetadata

function readOptionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function filterNonEmptyStrings(rawItems: unknown): readonly string[] | null {
  if (!Array.isArray(rawItems)) return null
  const items = rawItems.filter(
    (item): item is string => typeof item === 'string' && item.length > 0,
  )
  return items.length > 0 ? items : null
}

function extractDiffFields(record: Readonly<Record<string, unknown>>): {
  readonly diff?: string
  readonly linesAdded?: number
  readonly linesRemoved?: number
} {
  const diff = readOptionalString(record.diff)
  const linesAdded = readOptionalFiniteNumber(record.linesAdded)
  const linesRemoved = readOptionalFiniteNumber(record.linesRemoved)
  return {
    ...(diff !== undefined ? { diff } : {}),
    ...(linesAdded !== undefined ? { linesAdded } : {}),
    ...(linesRemoved !== undefined ? { linesRemoved } : {}),
  }
}

function parseFileMutationMetadata(
  rawMetadata: Readonly<Record<string, unknown>>,
): FileMutationMetadata | null {
  const filePath = readOptionalString(rawMetadata.filePath)
  const operation = rawMetadata.operation
  if (!filePath || (operation !== FILE_OP_WRITE && operation !== FILE_OP_EDIT)) return null
  return {
    kind: METADATA_KIND_FILE_MUTATION,
    operation,
    filePath,
    ...extractDiffFields(rawMetadata),
  }
}

function parsePatchFiles(rawFiles: unknown): readonly PatchMutationFileEntry[] | null {
  if (!Array.isArray(rawFiles)) return null
  const files: PatchMutationFileEntry[] = []
  for (const item of rawFiles) {
    if (!isPlainRecord(item)) continue
    const filePath = readOptionalString(item.filePath)
    if (!filePath) continue
    files.push({
      filePath,
      operation: readOptionalString(item.operation) ?? DEFAULT_PATCH_OPERATION,
      ...extractDiffFields(item),
    })
  }
  return files.length > 0 ? files : null
}

function parseTodoItems(rawTodos: unknown): readonly TodoListItem[] | null {
  if (!Array.isArray(rawTodos)) return null
  const todos: TodoListItem[] = []
  for (const item of rawTodos) {
    if (!isPlainRecord(item)) continue
    const id = readOptionalString(item.id)
    const content = readOptionalString(item.content)
    const status = item.status
    if (!id || !content) continue
    if (
      status !== TODO_STATUS_PENDING &&
      status !== TODO_STATUS_IN_PROGRESS &&
      status !== TODO_STATUS_COMPLETED
    ) {
      continue
    }
    const priority = readOptionalString(item.priority)
    todos.push({
      id,
      content,
      status,
      ...(priority !== undefined ? { priority } : {}),
    })
  }
  return todos
}

function parseQuestionItems(rawQuestions: unknown): readonly AskUserQuestionItem[] | null {
  if (!Array.isArray(rawQuestions)) return null
  const questions: AskUserQuestionItem[] = []
  for (const item of rawQuestions) {
    if (!isPlainRecord(item)) continue
    const id = readOptionalString(item.id)
    const question = readOptionalString(item.question)
    const options = filterNonEmptyStrings(item.options)
    if (!id || !question || !options) continue
    questions.push({
      id,
      question,
      options,
      ...(item.isMultiSelect === true ? { isMultiSelect: true } : {}),
    })
  }
  return questions.length > 0 ? questions : null
}

/**
 * Safely parse raw `tool.result` metadata into a typed {@link HarnessToolMetadata} payload.
 *
 * @param rawMetadata - Unknown metadata object carried on a settled `tool.result` event.
 * @returns Typed Harness metadata card payload, or `null` when unrecognized or incomplete.
 */
export function extractHarnessToolMetadata(rawMetadata: unknown): HarnessToolMetadata | null {
  if (!isPlainRecord(rawMetadata)) return null
  const kind = rawMetadata.kind

  if (kind === METADATA_KIND_FILE_MUTATION) {
    return parseFileMutationMetadata(rawMetadata)
  }
  if (kind === METADATA_KIND_PATCH_MUTATION) {
    const files = parsePatchFiles(rawMetadata.files)
    return files ? { kind, files } : null
  }
  if (kind === METADATA_KIND_TODO_LIST) {
    const todos = parseTodoItems(rawMetadata.todos)
    return todos ? { kind, todos } : null
  }
  if (kind === METADATA_KIND_ASK_USER_QUESTION) {
    const questions = parseQuestionItems(rawMetadata.questions)
    return questions ? { kind, questions } : null
  }

  return null
}

function classifyDiffLineClass(line: string): string {
  if (line.startsWith(DIFF_HUNK_PREFIX)) return DIFF_LINE_HUNK_CLASS
  if (
    line.startsWith(DIFF_ADD_HEADER_PREFIX) ||
    line.startsWith(DIFF_REMOVE_HEADER_PREFIX) ||
    line.startsWith(DIFF_INDEX_PREFIX) ||
    line.startsWith(DIFF_INDEX_ALT_PREFIX)
  ) {
    return DIFF_LINE_META_CLASS
  }
  if (line.startsWith(DIFF_ADD_PREFIX)) return DIFF_LINE_ADD_CLASS
  if (line.startsWith(DIFF_REMOVE_PREFIX)) return DIFF_LINE_REMOVE_CLASS
  return DIFF_LINE_CONTEXT_CLASS
}

function DiffDisclosureChevron(props: { readonly isOpen: boolean }): JSX.Element {
  return props.isOpen ? (
    <ChevronDown className="h-3.5 w-3.5 text-[var(--studio-ink-muted)]" />
  ) : (
    <ChevronRight className="h-3.5 w-3.5 text-[var(--studio-ink-muted)]" />
  )
}

function DiffCodeSection(props: { readonly diff: string }): JSX.Element {
  const lines = props.diff.split(NEWLINE_CHAR)
  return (
    <div className="studio-hairline-t bg-[var(--studio-surface-subtle)]/50">
      <pre className="studio-mono text-[11px] leading-relaxed overflow-x-auto py-1.5">
        {lines.map((line, index) => (
          <div
            key={`${String(index)}-${line.slice(0, DIFF_KEY_PREFIX_LENGTH)}`}
            className={`px-3 whitespace-pre ${classifyDiffLineClass(line)}`}
          >
            {line.length > 0 ? line : ' '}
          </div>
        ))}
      </pre>
    </div>
  )
}

function DiffLineCounts(props: {
  readonly linesAdded?: number
  readonly linesRemoved?: number
}): JSX.Element | null {
  if (props.linesAdded === undefined && props.linesRemoved === undefined) return null
  return (
    <span className="inline-flex items-center gap-1.5 studio-mono text-[11px] tabular-nums shrink-0">
      {props.linesAdded !== undefined && (
        <span className="text-[var(--studio-ok)]">+{props.linesAdded}</span>
      )}
      {props.linesRemoved !== undefined && (
        <span className="text-[var(--studio-danger)]">-{props.linesRemoved}</span>
      )}
    </span>
  )
}

function sumPatchLineCounts(files: readonly PatchMutationFileEntry[]): {
  readonly linesAdded?: number
  readonly linesRemoved?: number
} {
  let hasAdded = false
  let hasRemoved = false
  let totalAdded = 0
  let totalRemoved = 0
  for (const file of files) {
    if (file.linesAdded !== undefined) {
      hasAdded = true
      totalAdded += file.linesAdded
    }
    if (file.linesRemoved !== undefined) {
      hasRemoved = true
      totalRemoved += file.linesRemoved
    }
  }
  return {
    ...(hasAdded ? { linesAdded: totalAdded } : {}),
    ...(hasRemoved ? { linesRemoved: totalRemoved } : {}),
  }
}

function resolveOperationBadge(operation: string): {
  readonly label: string
  readonly tone: StudioBadgeTone
} {
  return OPERATION_BADGE_MAP[operation] ?? { label: operation, tone: 'neutral' }
}

function FileMutationDiffCard(props: { readonly metadata: FileMutationMetadata }): JSX.Element {
  const [isOpen, setIsOpen] = useState(true)
  const { metadata } = props
  const badge = resolveOperationBadge(metadata.operation)
  const OpIcon = metadata.operation === FILE_OP_WRITE ? FilePlus2 : FilePenLine
  const diffText = metadata.diff || undefined

  return (
    <div data-testid={DIFF_CARD_TEST_ID} className={CARD_BASE_CLASS}>
      <button
        type="button"
        aria-expanded={diffText !== undefined ? isOpen : undefined}
        disabled={diffText === undefined}
        onClick={() => setIsOpen((prev) => !prev)}
        className={`${CARD_HEADER_CLASS} w-full text-left hover:bg-[var(--studio-surface-hover)] disabled:cursor-default disabled:hover:bg-transparent cursor-pointer`}
      >
        <span className="inline-flex items-center gap-2 min-w-0">
          <OpIcon className="h-3.5 w-3.5 shrink-0 text-[var(--studio-accent)]" />
          <StudioBadge tone={badge.tone}>{badge.label}</StudioBadge>
          <span className="studio-mono text-[11px] text-[var(--studio-ink-primary)] truncate">
            {metadata.filePath}
          </span>
        </span>
        <span className="inline-flex items-center gap-2 shrink-0">
          <DiffLineCounts linesAdded={metadata.linesAdded} linesRemoved={metadata.linesRemoved} />
          {diffText !== undefined && <DiffDisclosureChevron isOpen={isOpen} />}
        </span>
      </button>
      {diffText !== undefined && (
        <StudioCollapse isOpen={isOpen}>
          <DiffCodeSection diff={diffText} />
        </StudioCollapse>
      )}
    </div>
  )
}

function PatchMutationDiffCard(props: { readonly metadata: PatchMutationMetadata }): JSX.Element {
  const [isOpen, setIsOpen] = useState(true)
  const { metadata } = props
  const patchBadge = resolveOperationBadge(PATCH_OPERATION_KEY)
  const totals = sumPatchLineCounts(metadata.files)

  return (
    <div data-testid={DIFF_CARD_TEST_ID} className={CARD_BASE_CLASS}>
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setIsOpen((prev) => !prev)}
        className={`${CARD_HEADER_CLASS} w-full text-left hover:bg-[var(--studio-surface-hover)] cursor-pointer`}
      >
        <span className="inline-flex items-center gap-2 min-w-0">
          <FileDiff className="h-3.5 w-3.5 shrink-0 text-[var(--studio-accent)]" />
          <StudioBadge tone={patchBadge.tone}>{patchBadge.label}</StudioBadge>
          <span className="text-[11px] font-medium text-[var(--studio-ink-primary)] truncate">
            {`${PATCH_HEADER_PREFIX}${String(metadata.files.length)}${PATCH_FILE_COUNT_SUFFIX}`}
          </span>
        </span>
        <span className="inline-flex items-center gap-2 shrink-0">
          <DiffLineCounts linesAdded={totals.linesAdded} linesRemoved={totals.linesRemoved} />
          <DiffDisclosureChevron isOpen={isOpen} />
        </span>
      </button>
      <StudioCollapse isOpen={isOpen}>
        <div className="studio-hairline-t divide-y divide-[var(--studio-hairline)]">
          {metadata.files.map((file, index) => {
            const fileBadge = resolveOperationBadge(file.operation)
            return (
              <div key={`${file.filePath}-${String(index)}`}>
                <div className="flex items-center justify-between gap-2 px-3 py-1.5 text-[11px]">
                  <span className="inline-flex items-center gap-2 min-w-0">
                    <StudioBadge tone={fileBadge.tone}>{fileBadge.label}</StudioBadge>
                    <span className="studio-mono text-[var(--studio-ink-primary)] truncate">
                      {file.filePath}
                    </span>
                  </span>
                  <DiffLineCounts linesAdded={file.linesAdded} linesRemoved={file.linesRemoved} />
                </div>
                {file.diff ? <DiffCodeSection diff={file.diff} /> : null}
              </div>
            )
          })}
        </div>
      </StudioCollapse>
    </div>
  )
}

/**
 * Collapsible diff card rendering `file_mutation` (`write` / `edit`) and
 * `patch_mutation` (`apply_patch`) results with syntax-colored mono diff lines.
 */
export function HarnessDiffCard(props: {
  readonly metadata: FileMutationMetadata | PatchMutationMetadata
}): JSX.Element {
  return props.metadata.kind === METADATA_KIND_FILE_MUTATION ? (
    <FileMutationDiffCard metadata={props.metadata} />
  ) : (
    <PatchMutationDiffCard metadata={props.metadata} />
  )
}

function TodoStatusIcon(props: { readonly status: TodoListItem['status'] }): JSX.Element {
  if (props.status === TODO_STATUS_COMPLETED) {
    return <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--studio-ok)]" />
  }
  if (props.status === TODO_STATUS_IN_PROGRESS) {
    return (
      <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center">
        <LunarDiamondDot tone="accent" isBreathing />
      </span>
    )
  }
  return <Circle className="h-3.5 w-3.5 shrink-0 text-[var(--studio-ink-faint)]" />
}

function resolveTodoContentClass(status: TodoListItem['status']): string {
  if (status === TODO_STATUS_COMPLETED) return 'line-through text-[var(--studio-ink-muted)]'
  if (status === TODO_STATUS_IN_PROGRESS) return 'font-medium text-[var(--studio-ink-primary)]'
  return 'text-[var(--studio-ink-secondary)]'
}

function TodoItemRow(props: { readonly todo: TodoListItem }): JSX.Element {
  const { todo } = props
  const priorityBadge =
    todo.priority !== undefined ? TODO_PRIORITY_BADGE_MAP[todo.priority] : undefined

  return (
    <li className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
      <span className="inline-flex items-center gap-2 min-w-0">
        <TodoStatusIcon status={todo.status} />
        <span className={`break-words ${resolveTodoContentClass(todo.status)}`}>
          {todo.content}
        </span>
      </span>
      {priorityBadge && <StudioBadge tone={priorityBadge.tone}>{priorityBadge.label}</StudioBadge>}
    </li>
  )
}

/**
 * Structured task checklist card rendering `todo_write` snapshots with completion count.
 */
export function HarnessTodoCard(props: { readonly metadata: TodoListMetadata }): JSX.Element {
  const { todos } = props.metadata
  const completedCount = todos.filter((todo) => todo.status === TODO_STATUS_COMPLETED).length
  const isAllCompleted = todos.length > 0 && completedCount === todos.length

  return (
    <div data-testid={TODO_CARD_TEST_ID} className={CARD_BASE_CLASS}>
      <div className={`${CARD_HEADER_CLASS} studio-hairline-b`}>
        <span className="inline-flex items-center gap-2 font-medium text-[var(--studio-ink-primary)]">
          <ListChecks className="h-3.5 w-3.5 shrink-0 text-[var(--studio-accent)]" />
          <span>{TODO_HEADER_LABEL}</span>
        </span>
        <StudioBadge tone={isAllCompleted ? 'ok' : 'neutral'}>
          {`${TODO_COMPLETED_PREFIX}${String(completedCount)}${TODO_RATIO_SEPARATOR}${String(todos.length)}`}
        </StudioBadge>
      </div>
      {todos.length > 0 ? (
        <ul className="divide-y divide-[var(--studio-hairline)]">
          {todos.map((todo) => (
            <TodoItemRow key={todo.id} todo={todo} />
          ))}
        </ul>
      ) : (
        <div className="px-3 py-2.5 text-xs text-[var(--studio-ink-muted)]">{TODO_EMPTY_LABEL}</div>
      )}
    </div>
  )
}

function formatQuestionAnswers(
  questions: readonly AskUserQuestionItem[],
  selectedById: Readonly<Record<string, readonly string[]>>,
  notesById: Readonly<Record<string, string>>,
): string {
  const lines: string[] = []
  for (const [index, item] of questions.entries()) {
    const selected = selectedById[item.id] ?? []
    const note = (notesById[item.id] ?? '').trim()
    if (selected.length === 0 && note.length === 0) continue
    const answerParts: string[] = []
    if (selected.length > 0) answerParts.push(selected.join(ANSWER_OPTION_SEPARATOR))
    if (note.length > 0) answerParts.push(`${ANSWER_NOTE_PREFIX}${note}`)
    lines.push(`${String(index + 1)}. ${item.question}: ${answerParts.join(ANSWER_PART_SEPARATOR)}`)
  }
  return lines.join(NEWLINE_CHAR)
}

function QuestionItemBlock(props: {
  readonly item: AskUserQuestionItem
  readonly index: number
  readonly selected: readonly string[]
  readonly note: string
  readonly isLocked: boolean
  readonly onToggleOption: (item: AskUserQuestionItem, option: string) => void
  readonly onChangeNote: (questionId: string, nextNote: string) => void
}): JSX.Element {
  const { item } = props
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-[var(--studio-ink-primary)]">
        <span>{`${String(props.index + 1)}. ${item.question}`}</span>
        {item.isMultiSelect && <StudioBadge tone="neutral">{QUESTION_MULTI_HINT}</StudioBadge>}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {item.options.map((option) => {
          const isSelected = props.selected.includes(option)
          return (
            <button
              key={option}
              type="button"
              aria-pressed={isSelected}
              disabled={props.isLocked}
              onClick={() => props.onToggleOption(item, option)}
              className={`${OPTION_PILL_BASE_CLASS} ${isSelected ? OPTION_PILL_SELECTED_CLASS : OPTION_PILL_IDLE_CLASS}`}
            >
              {option}
            </button>
          )
        })}
      </div>
      <StudioInput
        size="xs"
        aria-label={`${item.question}${QUESTION_NOTE_ARIA_SUFFIX}`}
        placeholder={QUESTION_NOTE_PLACEHOLDER}
        disabled={props.isLocked}
        value={props.note}
        onChange={(event) => props.onChangeNote(item.id, event.target.value)}
      />
    </div>
  )
}

/**
 * Interactive clarifying-question card rendering `ask_user_question` options with
 * single/multi-select pills, optional note input, and one-click answer submission.
 */
export function HarnessQuestionCard(props: {
  readonly metadata: AskUserQuestionMetadata
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly onSendPrompt?: (prompt: string) => void
}): JSX.Element {
  const { questions } = props.metadata
  const [selectedById, setSelectedById] = useState<Readonly<Record<string, readonly string[]>>>({})
  const [notesById, setNotesById] = useState<Readonly<Record<string, string>>>({})
  const [isAnswered, setIsAnswered] = useState(false)

  const isLocked = props.isReadOnly || props.isSubmitting || isAnswered || !props.onSendPrompt
  const formattedAnswer = formatQuestionAnswers(questions, selectedById, notesById)
  const canSubmit = !isLocked && formattedAnswer.length > 0

  const handleToggleOption = (item: AskUserQuestionItem, option: string): void => {
    if (isLocked) return
    setSelectedById((previous) => {
      const current = previous[item.id] ?? []
      if (item.isMultiSelect) {
        const next = current.includes(option)
          ? current.filter((existing) => existing !== option)
          : [...current, option]
        return { ...previous, [item.id]: next }
      }
      return { ...previous, [item.id]: current.includes(option) ? [] : [option] }
    })
  }

  const handleChangeNote = (questionId: string, nextNote: string): void => {
    setNotesById((previous) => ({ ...previous, [questionId]: nextNote }))
  }

  const handleSubmit = (): void => {
    if (!canSubmit || !props.onSendPrompt) return
    setIsAnswered(true)
    props.onSendPrompt(formattedAnswer)
  }

  return (
    <div data-testid={QUESTION_CARD_TEST_ID} className={CARD_BASE_CLASS}>
      <div className={`${CARD_HEADER_CLASS} studio-hairline-b`}>
        <span className="inline-flex items-center gap-2 font-medium text-[var(--studio-ink-primary)]">
          <HelpCircle className="h-3.5 w-3.5 shrink-0 text-[var(--studio-accent)]" />
          <span>{QUESTION_HEADER_LABEL}</span>
        </span>
        {isAnswered && <StudioBadge tone="ok">{QUESTION_SUBMITTED_LABEL}</StudioBadge>}
      </div>

      <div className="p-3 space-y-3">
        {questions.map((item, index) => (
          <QuestionItemBlock
            key={item.id}
            item={item}
            index={index}
            selected={selectedById[item.id] ?? []}
            note={notesById[item.id] ?? ''}
            isLocked={isLocked}
            onToggleOption={handleToggleOption}
            onChangeNote={handleChangeNote}
          />
        ))}

        <div className="flex justify-end pt-1">
          <StudioButton variant="primary" size="xs" disabled={!canSubmit} onClick={handleSubmit}>
            {QUESTION_SUBMIT_LABEL}
          </StudioButton>
        </div>
      </div>
    </div>
  )
}

/**
 * Render the lifecycle badge shared by inline {@link PlanArtifactCard} and {@link PlanDetailPane}.
 */
export function PlanStatusBadge(props: {
  readonly status: SessionPlanStatus
  readonly testId?: string
}): JSX.Element {
  const meta = PLAN_STATUS_META[props.status]
  return (
    <span data-testid={props.testId} className="inline-flex shrink-0">
      <StudioBadge tone={meta.tone}>{meta.label}</StudioBadge>
    </span>
  )
}

/**
 * Shared copy-Markdown icon button with transient checkmark feedback used by
 * {@link PlanArtifactCard} and {@link PlanDetailPane}.
 */
export function PlanCopyButton(props: {
  readonly markdown: string
  readonly size?: 'sm' | 'md'
}): JSX.Element {
  const { isCopied, copyText } = useClipboardCopyFeedback()
  const label = isCopied ? PLAN_COPIED_LABEL : PLAN_COPY_ARIA_LABEL
  const sizeClass = props.size === 'md' ? PLAN_COPY_BUTTON_MD_CLASS : PLAN_COPY_BUTTON_SM_CLASS

  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={props.markdown.length === 0}
      onClick={() => copyText(props.markdown)}
      className={sizeClass}
    >
      {isCopied ? (
        <Check className="h-3.5 w-3.5 text-[var(--studio-ok)]" />
      ) : (
        <Copy className="h-3.5 w-3.5" />
      )}
    </button>
  )
}

function isInteractiveClickTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(INTERACTIVE_CLICK_SELECTOR) !== null
}

function PlanArtifactFooter(props: {
  readonly planId: string
  readonly status: SessionPlanStatus
  readonly canExecute: boolean
  readonly onExecutePlan?: (planId: string) => void
}): JSX.Element | null {
  if (props.status === PLAN_STATUS_STREAMING) return null

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 studio-hairline-t bg-[var(--studio-surface-subtle)]/50">
      {props.status === PLAN_STATUS_PENDING && (
        <>
          <span className="text-[11px] text-[var(--studio-ink-muted)]">{PLAN_FEEDBACK_HINT}</span>
          <StudioButton
            variant="primary"
            size="xs"
            icon={Play}
            data-testid={EXECUTE_PLAN_BTN_TEST_ID}
            disabled={!props.canExecute}
            onClick={() => props.onExecutePlan?.(props.planId)}
          >
            {PLAN_EXECUTE_LABEL}
          </StudioButton>
        </>
      )}
      {props.status === PLAN_STATUS_EXECUTED && (
        <span className="ml-auto inline-flex">
          <PlanStatusBadge status={PLAN_STATUS_EXECUTED} testId={PLAN_EXECUTED_BADGE_TEST_ID} />
        </span>
      )}
      {props.status === PLAN_STATUS_SUPERSEDED && (
        <span className="ml-auto inline-flex">
          <PlanStatusBadge status={PLAN_STATUS_SUPERSEDED} />
        </span>
      )}
    </div>
  )
}

/**
 * Inline ZCode-style plan artifact card replacing raw `exit_plan_mode` tool rows.
 * Renders a clipped Markdown preview, a floating trigger opening the peer detail pane,
 * and a single-use execution lock footer.
 */
export function PlanArtifactCard(props: {
  readonly plan: Pick<SessionPlanItem, 'planId' | 'title' | 'plan' | 'status'>
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly onOpenPlan?: (planId: string) => void
  readonly onExecutePlan?: (planId: string) => void
}): JSX.Element {
  const { plan } = props
  const canOpenPane = props.onOpenPlan !== undefined
  const canExecute =
    plan.status === PLAN_STATUS_PENDING &&
    !props.isReadOnly &&
    !props.isSubmitting &&
    props.onExecutePlan !== undefined

  const handleOpenPane = (): void => {
    props.onOpenPlan?.(plan.planId)
  }

  const handleBodyClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (!canOpenPane || isInteractiveClickTarget(event.target)) return
    handleOpenPane()
  }

  return (
    <div
      data-testid={PLAN_ARTIFACT_CARD_TEST_ID}
      data-plan-id={plan.planId}
      data-plan-status={plan.status}
      className={PLAN_CARD_CLASS}
    >
      <div className={`${CARD_HEADER_CLASS} border-b border-[var(--studio-selenite-border)]/70`}>
        <span className="inline-flex items-center gap-2 font-medium text-[var(--studio-ink-primary)] min-w-0">
          <NotepadText className="h-3.5 w-3.5 shrink-0 text-[var(--studio-selenite)]" />
          <span className="truncate">{plan.title}</span>
        </span>
        <span className="inline-flex items-center gap-1.5 shrink-0">
          <PlanStatusBadge status={plan.status} />
          <PlanCopyButton markdown={plan.plan} size="sm" />
        </span>
      </div>

      {/* biome-ignore lint/a11y/noStaticElementInteractions: delegates non-button preview clicks to the explicit floating button */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: keyboard activation is handled by the nested floating button */}
      <div
        onClick={handleBodyClick}
        className={`relative max-h-56 overflow-hidden px-3.5 pt-3 pb-10 text-xs ${canOpenPane ? 'cursor-pointer' : ''}`}
      >
        {plan.plan.length > 0 ? (
          <AgentMarkdownContent text={plan.plan} />
        ) : (
          <p className="text-[var(--studio-ink-muted)]">{PLAN_STREAMING_EMPTY_LABEL}</p>
        )}
        <div aria-hidden className={PLAN_BODY_FADE_CLASS} />
        {canOpenPane && (
          <div className="absolute inset-x-0 bottom-2.5 flex justify-center">
            <button
              type="button"
              data-testid={OPEN_PLAN_PANE_BTN_TEST_ID}
              onClick={handleOpenPane}
              className={PLAN_OPEN_PILL_CLASS}
            >
              {PLAN_VIEW_FULL_LABEL}
            </button>
          </div>
        )}
      </div>

      <PlanArtifactFooter
        planId={plan.planId}
        status={plan.status}
        canExecute={canExecute}
        onExecutePlan={props.onExecutePlan}
      />
    </div>
  )
}

/**
 * Dispatcher rendering the appropriate rich inline Harness card for a parsed metadata payload.
 */
export function HarnessToolCard(props: {
  readonly metadata: HarnessToolMetadata
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly onSendPrompt?: (prompt: string) => void
}): JSX.Element {
  const { metadata } = props
  if (
    metadata.kind === METADATA_KIND_FILE_MUTATION ||
    metadata.kind === METADATA_KIND_PATCH_MUTATION
  ) {
    return <HarnessDiffCard metadata={metadata} />
  }
  if (metadata.kind === METADATA_KIND_TODO_LIST) {
    return <HarnessTodoCard metadata={metadata} />
  }
  return (
    <HarnessQuestionCard
      metadata={metadata}
      isReadOnly={props.isReadOnly}
      isSubmitting={props.isSubmitting}
      onSendPrompt={props.onSendPrompt}
    />
  )
}
