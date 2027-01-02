import type {
  ControlPlaneInboxMode,
  ControlPlaneLlmModelItem,
  ControlPlaneReasoningEffort,
} from '@elysia-ai/webui/contracts'
import {
  ArrowUp,
  AtSign,
  Brain,
  FileText,
  ListTodo,
  Loader2,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Upload,
  X,
  Zap,
} from 'lucide-react'
import {
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type JSX,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { StudioModal, StudioSelect, type StudioSelectOptionItem } from '../ui/index.ts'
import type { StudioIconComponent } from '../ui/ui-helpers.ts'
import {
  type AgentComposerMentionSources,
  type AgentComposerSlashHandlers,
  AgentMentionMenu,
  type AgentPageContextChip,
  AgentSlashMenu,
  buildMentionOptions,
  buildSlashOptions,
  type ComposerMentionOption,
  type ComposerSlashOption,
  detectMentionTrigger,
  detectSlashTrigger,
  SLASH_COMPACT_PROMPT,
} from './AgentComposerMenus.tsx'
import {
  type ComposerAttachmentItem,
  type ControlPlaneChatAttachment,
  extractFilesFromClipboard,
  extractFilesFromDataTransfer,
  formatAttachmentBytes,
  readFilesToComposerAttachments,
  toChatAttachmentPayload,
} from './agent-composer-attachments.ts'
import {
  ASK_BEFORE_EDITS_APPROVAL_MODE,
  buildModelSelectOption,
  type ControlPlaneApprovalMode,
  type ControlPlaneExecutionMode,
  DEFAULT_APPROVAL_MODE,
  DEFAULT_EXECUTION_MODE,
  DEFAULT_INBOX_MODE,
  DEFAULT_REASONING_EFFORT,
  FULL_CONTROL_APPROVAL_MODE,
  PLAN_EXECUTION_MODE,
  STEER_INBOX_MODE,
  toggleSessionExecutionMode,
} from './agent-session-tuning.ts'

export type { AgentComposerMentionSources, AgentComposerSlashHandlers, AgentPageContextChip }

const DEFAULT_DRAFT_SESSION_KEY = '__default__'
const INITIAL_PASTE_SEQUENCE = 1
const MIN_COMPOSER_ROWS = 2
const MAX_COMPOSER_ROWS = 8
const DEFAULT_LINE_HEIGHT_PX = 22
const MAX_COMPOSER_HEIGHT_PX = MAX_COMPOSER_ROWS * DEFAULT_LINE_HEIGHT_PX
const AUTO_HEIGHT_CSS = 'auto'
const NEWLINE_CHAR = '\n'
const SUBMIT_KEY = 'Enter'
const TAB_KEY = 'Tab'
const ESCAPE_KEY = 'Escape'
const ARROW_UP_KEY = 'ArrowUp'
const ARROW_DOWN_KEY = 'ArrowDown'
const DATA_TRANSFER_FILES_TYPE = 'Files'
const DROP_EFFECT_COPY = 'copy'
const ACTIVE_DATA_ATTR_VALUE = 'true'
const ERROR_MESSAGE_SEPARATOR = '；'
const CONTEXT_BLOCK_PREFIX = '[上下文引用: '
const CONTEXT_BLOCK_SUFFIX = ']'

const COMPOSER_DOCK_TEST_ID = 'agent-composer-dock'
const COMPOSER_INPUT_TEST_ID = 'agent-composer-input'
const COMPOSER_SEND_TEST_ID = 'agent-composer-send'
const COMPOSER_STOP_TEST_ID = 'agent-composer-stop'
const COMPOSER_PLAN_TOGGLE_TEST_ID = 'composer-plan-toggle'
const COMPOSER_APPROVAL_SELECT_TEST_ID = 'composer-approval-mode-select'
const COMPOSER_FILE_INPUT_TEST_ID = 'agent-composer-file-input'
const COMPOSER_ATTACH_BTN_TEST_ID = 'agent-composer-attach-btn'

const ACTIVE_PLACEHOLDER = '随时提问，支持粘贴/拖拽图片与文件，输入 @ 引用上下文，/ 快捷操作'
const PLAN_PLACEHOLDER = '规划模式：仅调用只读工具调研并输出分步执行计划，确认后再修改…'
const READ_ONLY_PLACEHOLDER = '只读模式下不可发送消息'
const COMPOSER_ARIA_LABEL = '对话输入框'
const COMPOSER_REGION_ARIA_LABEL = '消息输入与附件区域'
const ATTACH_FILE_ARIA_LABEL = '添加图片或文件'
const PLAN_TOGGLE_LABEL = '规划'
const PLAN_TOGGLE_ARIA_LABEL = '规划任务模式'
const APPROVAL_MODE_ARIA_LABEL = '工具审批模式'
const DRAG_DROP_HINT_LABEL = '松开以添加图片或文件附件'
const STOP_STREAMING_LABEL = '停止'
const SEND_MESSAGE_LABEL = '发送'
const QUICK_MODEL_ARIA_LABEL = '快速切换模型'
const QUICK_REASONING_ARIA_LABEL = '快速切换思考深度'
const FOLLOWUP_MODE_LABEL = '队列追加'
const STEER_MODE_LABEL = '即时插话'
const DISMISS_ERROR_ARIA_LABEL = '关闭提示'
const PREVIEW_IMAGE_ARIA_PREFIX = '预览图片 '
const REMOVE_ATTACHMENT_ARIA_PREFIX = '移除附件 '
const REMOVE_CHIP_ARIA_PREFIX = '移除上下文 '
const IMAGE_ATTACHMENT_KIND = 'image'
const INLINE_PLAN_PREFIX_PATTERN = /^\/plan\s+([\s\S]+)$/i

const QUICK_REASONING_OPTIONS: readonly StudioSelectOptionItem[] = [
  { value: DEFAULT_REASONING_EFFORT, label: '默认' },
  { value: 'off', label: '关闭' },
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
]

const APPROVAL_MODE_OPTIONS: readonly StudioSelectOptionItem[] = [
  {
    value: ASK_BEFORE_EDITS_APPROVAL_MODE,
    label: '修改前提问',
    description: '只读工具自动运行，任何修改或写入操作前先弹窗询问',
  },
  {
    value: DEFAULT_APPROVAL_MODE,
    label: '自动审批',
    description: '常规操作自动放行，高危或破坏性操作需人工确认',
  },
  {
    value: FULL_CONTROL_APPROVAL_MODE,
    label: '完全控制',
    description: '当前会话授权工具全程自动执行，无需人工审批打断',
  },
]

const APPROVAL_MODE_ICONS: Readonly<Record<ControlPlaneApprovalMode, StudioIconComponent>> = {
  [ASK_BEFORE_EDITS_APPROVAL_MODE]: ShieldAlert,
  [DEFAULT_APPROVAL_MODE]: ShieldCheck,
  [FULL_CONTROL_APPROVAL_MODE]: Zap,
}

const INBOX_TOGGLE_OPTIONS: readonly {
  readonly value: ControlPlaneInboxMode
  readonly label: string
  readonly activeClass: string
}[] = [
  {
    value: DEFAULT_INBOX_MODE,
    label: FOLLOWUP_MODE_LABEL,
    activeClass:
      'bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] font-medium shadow-[var(--studio-shadow-key)]',
  },
  {
    value: STEER_INBOX_MODE,
    label: STEER_MODE_LABEL,
    activeClass:
      'bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] font-medium shadow-[var(--studio-shadow-key)]',
  },
]

const DOCK_CARD_BASE_CLASS =
  'relative mx-auto w-full bg-[var(--studio-glass-elevated)] backdrop-blur-xl border shadow-[var(--studio-shadow-crystal)] transition-colors duration-150'
const DOCK_OUTER_REGULAR_CLASS = 'px-4 sm:px-6 pb-4 pt-2 shrink-0'
const DOCK_OUTER_COMPACT_CLASS = 'px-3 pb-3 pt-1.5 shrink-0'
const DOCK_MAX_WIDTH_REGULAR_CLASS = 'max-w-3xl'
const DOCK_MAX_WIDTH_COMPACT_CLASS = 'max-w-full'
const DOCK_RADIUS_REGULAR_CLASS = 'rounded-[22px]'
const DOCK_RADIUS_COMPACT_CLASS = 'rounded-[18px]'
const DOCK_FOCUSED_BORDER_CLASS = 'border-[var(--studio-ink-muted)]'
const DOCK_PLAN_BORDER_CLASS = 'border-[var(--studio-selenite-border)]'
const DOCK_IDLE_BORDER_CLASS = 'border-[var(--studio-hairline-strong)]'
const DOCK_DRAG_ACTIVE_CLASS =
  'border-[var(--studio-accent)] ring-2 ring-[var(--studio-accent-soft)]'
const COMPOSER_TEXTAREA_BASE_CLASS =
  'w-full resize-none text-[14px] leading-[22px] bg-transparent text-[var(--studio-ink-primary)] placeholder:text-[var(--studio-ink-faint)] outline-none focus:outline-none focus:shadow-none'
const COMPOSER_TEXTAREA_REGULAR_CLASS = 'min-h-[52px] px-4 pt-3.5 pb-1.5'
const COMPOSER_TEXTAREA_COMPACT_CLASS = 'min-h-[44px] px-3.5 pt-3 pb-1'
const GHOST_ICON_CIRCLE_CLASS =
  'h-7 w-7 rounded-full inline-flex items-center justify-center text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed'
const PLAN_TOGGLE_BASE_CLASS =
  'h-7 rounded-full px-2.5 inline-flex items-center gap-1.5 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed'
const PLAN_TOGGLE_IDLE_CLASS =
  'border border-transparent text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)]'
const PLAN_TOGGLE_ACTIVE_CLASS =
  'border border-[var(--studio-selenite-border)] bg-[var(--studio-selenite-soft)] text-[var(--studio-selenite)]'
const APPROVAL_FULL_CONTROL_CLASS =
  'text-[var(--studio-gilt)] bg-[var(--studio-gilt-soft)]/70 hover:bg-[var(--studio-gilt-soft)] hover:text-[var(--studio-gilt)]'
const INBOX_TOGGLE_BUTTON_BASE_CLASS = 'rounded-full px-2 py-0.5 cursor-pointer transition-colors'
const INBOX_TOGGLE_IDLE_CLASS =
  'text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)]'
const STOP_PILL_BUTTON_CLASS =
  'h-7 rounded-full px-2.5 inline-flex items-center gap-1.5 text-xs font-medium text-[var(--studio-danger)] hover:bg-[var(--studio-danger-soft)] transition-colors cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed'
const SEND_CIRCLE_BASE_CLASS =
  'h-7 w-7 rounded-full inline-flex items-center justify-center transition-all cursor-pointer disabled:cursor-not-allowed'
const SEND_CIRCLE_ENABLED_CLASS =
  'bg-[var(--studio-accent-solid)] text-[var(--studio-accent-on-solid)] hover:bg-[var(--studio-accent-solid-hover)] shadow-[var(--studio-shadow-key)]'
const SEND_CIRCLE_PLAN_CLASS =
  'bg-[var(--studio-selenite)] text-white hover:opacity-90 shadow-[var(--studio-shadow-key)]'
const SEND_CIRCLE_DISABLED_CLASS =
  'bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-faint)]'

const DISMISSED_CHIP_KEY_SEPARATOR = '::'
const LEADING_AT_CHAR = '@'
const draftTextBySessionKey = new Map<string, string>()
const dismissedDefaultChipKeys = new Set<string>()
let pasteSequenceCounter = INITIAL_PASTE_SEQUENCE

function buildDismissedChipKey(sessionKey: string, chipId: string): string {
  return `${sessionKey}${DISMISSED_CHIP_KEY_SEPARATOR}${chipId}`
}

/** Structured submission payload emitted by {@link AgentComposerDock} when sending a turn. */
export interface AgentComposerSubmission {
  readonly text: string
  readonly attachments?: readonly ControlPlaneChatAttachment[]
  readonly contextBlocks?: readonly string[]
  readonly executionModeOverride?: ControlPlaneExecutionMode
}

/** Props accepted by {@link AgentComposerDock}. */
export interface AgentComposerDockProps {
  readonly sessionKey?: string
  readonly isCompact?: boolean
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly isStreaming: boolean
  readonly isCancelling: boolean
  readonly onSendMessage: (text: string) => void
  readonly onSendSubmission?: (submission: AgentComposerSubmission) => void
  readonly onStopStreaming: () => void
  readonly models?: readonly ControlPlaneLlmModelItem[]
  readonly effectiveModelId?: string
  readonly onSelectModelId?: (modelId: string) => void
  readonly reasoningEffort?: '' | ControlPlaneReasoningEffort
  readonly onChangeReasoningEffort?: (nextEffort: '' | ControlPlaneReasoningEffort) => void
  readonly inboxMode?: ControlPlaneInboxMode
  readonly onChangeInboxMode?: (nextMode: ControlPlaneInboxMode) => void
  readonly approvalMode?: ControlPlaneApprovalMode
  readonly onChangeApprovalMode?: (nextMode: ControlPlaneApprovalMode) => void
  readonly executionMode?: ControlPlaneExecutionMode
  readonly onChangeExecutionMode?: (nextMode: ControlPlaneExecutionMode) => void
  readonly onTogglePlanMode?: () => void
  readonly onOpenSettings?: () => void
  readonly defaultPageContextChip?: AgentPageContextChip | null
  readonly mentionSources?: AgentComposerMentionSources
  readonly slashHandlers?: AgentComposerSlashHandlers
}

function computeRowsForText(draftText: string): number {
  const lineCount = draftText.split(NEWLINE_CHAR).length
  return Math.min(MAX_COMPOSER_ROWS, Math.max(MIN_COMPOSER_ROWS, lineCount))
}

function resizeComposerTextarea(textarea: HTMLTextAreaElement): void {
  textarea.style.height = AUTO_HEIGHT_CSS
  const lineHeightPx =
    Number.parseFloat(window.getComputedStyle(textarea).lineHeight) || DEFAULT_LINE_HEIGHT_PX
  const maxHeightPx = lineHeightPx * MAX_COMPOSER_ROWS
  textarea.style.height = `${String(Math.min(textarea.scrollHeight, maxHeightPx))}px`
}

function buildContextBlocks(chips: readonly AgentPageContextChip[]): readonly string[] {
  return chips.map(
    (chip) =>
      `${CONTEXT_BLOCK_PREFIX}${chip.label}${CONTEXT_BLOCK_SUFFIX}${NEWLINE_CHAR}${chip.summary}`,
  )
}

function formatModelShortLabel(model: ControlPlaneLlmModelItem): string {
  return model.displayName || model.modelName
}

function AttachmentThumbnailCard(props: {
  readonly attachment: ComposerAttachmentItem
  readonly previewDataUrl: string
  readonly isReadOnly: boolean
  readonly onPreviewImage: (attachment: ComposerAttachmentItem) => void
  readonly onRemoveAttachment: (attachmentId: string) => void
}): JSX.Element {
  const { attachment } = props
  return (
    <div className="group relative shrink-0">
      <button
        type="button"
        aria-label={`${PREVIEW_IMAGE_ARIA_PREFIX}${attachment.name}`}
        onClick={() => props.onPreviewImage(attachment)}
        className="relative block h-14 w-14 overflow-hidden rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface-subtle)] cursor-pointer hover:border-[var(--studio-accent-border)] transition-colors"
      >
        <img
          src={props.previewDataUrl}
          alt={attachment.name}
          className="h-full w-full object-cover"
        />
        <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-black/55 px-1 py-0.5 text-[9px] leading-tight text-white">
          {attachment.name}
        </span>
      </button>
      {!props.isReadOnly && (
        <button
          type="button"
          aria-label={`${REMOVE_ATTACHMENT_ARIA_PREFIX}${attachment.name}`}
          onClick={() => props.onRemoveAttachment(attachment.id)}
          className="absolute -top-1.5 -right-1.5 flex h-4 w-4 items-center justify-center rounded-full border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] text-[var(--studio-ink-secondary)] shadow-sm opacity-90 group-hover:opacity-100 hover:text-[var(--studio-danger)] cursor-pointer"
        >
          <X className="h-2.5 w-2.5" />
        </button>
      )}
    </div>
  )
}

function AttachmentFileChip(props: {
  readonly attachment: ComposerAttachmentItem
  readonly isReadOnly: boolean
  readonly onRemoveAttachment: (attachmentId: string) => void
}): JSX.Element {
  const { attachment } = props
  return (
    <span className="inline-flex items-center gap-1.5 max-w-[220px] rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] px-2 py-1 text-[11px] text-[var(--studio-ink-primary)]">
      <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--studio-accent)]" />
      <span className="truncate font-medium">{attachment.name}</span>
      <span className="shrink-0 text-[10px] text-[var(--studio-ink-muted)] studio-mono">
        {formatAttachmentBytes(attachment.sizeBytes)}
      </span>
      {!props.isReadOnly && (
        <button
          type="button"
          aria-label={`${REMOVE_ATTACHMENT_ARIA_PREFIX}${attachment.name}`}
          onClick={() => props.onRemoveAttachment(attachment.id)}
          className="rounded-full p-0.5 text-[var(--studio-ink-muted)] hover:text-[var(--studio-danger)] cursor-pointer"
        >
          <X className="h-2.5 w-2.5" />
        </button>
      )}
    </span>
  )
}

function AttachmentAndChipStrip(props: {
  readonly attachments: readonly ComposerAttachmentItem[]
  readonly contextChips: readonly AgentPageContextChip[]
  readonly isReadOnly: boolean
  readonly onRemoveAttachment: (attachmentId: string) => void
  readonly onRemoveChip: (chipId: string) => void
  readonly onPreviewImage: (attachment: ComposerAttachmentItem) => void
}): JSX.Element | null {
  if (props.attachments.length === 0 && props.contextChips.length === 0) return null

  return (
    <div className="flex flex-wrap items-center gap-2 px-3 pt-2.5 pb-1">
      {props.contextChips.map((chip) => (
        <span
          key={chip.id}
          title={chip.summary}
          className="inline-flex items-center gap-1 max-w-[220px] rounded-full border border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--studio-accent-ink)]"
        >
          {!chip.label.startsWith(LEADING_AT_CHAR) && <AtSign className="h-3 w-3 shrink-0" />}
          <span className="truncate">{chip.label}</span>
          {!props.isReadOnly && (
            <button
              type="button"
              aria-label={`${REMOVE_CHIP_ARIA_PREFIX}${chip.label}`}
              onClick={() => props.onRemoveChip(chip.id)}
              className="ml-0.5 rounded-full p-0.5 hover:bg-black/10 cursor-pointer"
            >
              <X className="h-2.5 w-2.5" />
            </button>
          )}
        </span>
      ))}

      {props.attachments.map((attachment) =>
        attachment.kind === IMAGE_ATTACHMENT_KIND && attachment.previewDataUrl ? (
          <AttachmentThumbnailCard
            key={attachment.id}
            attachment={attachment}
            previewDataUrl={attachment.previewDataUrl}
            isReadOnly={props.isReadOnly}
            onPreviewImage={props.onPreviewImage}
            onRemoveAttachment={props.onRemoveAttachment}
          />
        ) : (
          <AttachmentFileChip
            key={attachment.id}
            attachment={attachment}
            isReadOnly={props.isReadOnly}
            onRemoveAttachment={props.onRemoveAttachment}
          />
        ),
      )}
    </div>
  )
}

function ComposerCommandPopover(props: {
  readonly isMentionActive: boolean
  readonly isSlashActive: boolean
  readonly mentionOptions: readonly ComposerMentionOption[]
  readonly slashOptions: readonly ComposerSlashOption[]
  readonly activeIndex: number
  readonly onHoverIndex: (index: number) => void
  readonly onSelectMention: (option: ComposerMentionOption) => void
  readonly onSelectSlash: (option: ComposerSlashOption) => void
}): JSX.Element | null {
  if (!props.isMentionActive && !props.isSlashActive) return null
  return (
    <div className="absolute bottom-full left-0 right-0 mb-2 z-30">
      {props.isMentionActive ? (
        <AgentMentionMenu
          options={props.mentionOptions}
          activeIndex={props.activeIndex}
          onHoverIndex={props.onHoverIndex}
          onSelect={props.onSelectMention}
        />
      ) : (
        <AgentSlashMenu
          options={props.slashOptions}
          activeIndex={props.activeIndex}
          onHoverIndex={props.onHoverIndex}
          onSelect={props.onSelectSlash}
        />
      )}
    </div>
  )
}

function ComposerDragOverlay(props: {
  readonly isVisible: boolean
  readonly radiusClass: string
}): JSX.Element | null {
  if (!props.isVisible) return null
  return (
    <div
      className={`pointer-events-none absolute inset-0 z-20 flex items-center justify-center gap-2 ${props.radiusClass} bg-[var(--studio-surface)]/92 text-xs font-medium text-[var(--studio-accent-ink)]`}
    >
      <Upload className="h-4 w-4 text-[var(--studio-accent)]" />
      <span>{DRAG_DROP_HINT_LABEL}</span>
    </div>
  )
}

function ComposerErrorBanner(props: {
  readonly message: string | null
  readonly onDismiss: () => void
}): JSX.Element | null {
  if (!props.message) return null
  return (
    <div className="mx-3 mt-2 flex items-center justify-between gap-2 rounded-[var(--studio-radius-sm)] border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] px-2.5 py-1.5 text-[11px] text-[var(--studio-danger)]">
      <span className="min-w-0 truncate">{props.message}</span>
      <button
        type="button"
        aria-label={DISMISS_ERROR_ARIA_LABEL}
        onClick={props.onDismiss}
        className="shrink-0 rounded-full p-0.5 hover:bg-black/10 cursor-pointer"
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  )
}

function AttachmentPreviewModal(props: {
  readonly previewImage: ComposerAttachmentItem | null
  readonly onClose: () => void
}): JSX.Element {
  return (
    <StudioModal
      isOpen={props.previewImage !== null}
      onClose={props.onClose}
      size="lg"
      title={props.previewImage?.name ?? ''}
    >
      {props.previewImage?.previewDataUrl && (
        <div className="flex items-center justify-center">
          <img
            src={props.previewImage.previewDataUrl}
            alt={props.previewImage.name}
            className="max-h-[60vh] w-auto rounded-[var(--studio-radius-sm)] object-contain"
          />
        </div>
      )}
    </StudioModal>
  )
}

function hasDraggedFiles(event: DragEvent<HTMLDivElement>): boolean {
  return Boolean(event.dataTransfer?.types?.includes(DATA_TRANSFER_FILES_TYPE))
}

function useComposerDragDrop(
  isReadOnly: boolean,
  onDropFiles: (files: readonly File[]) => void,
): {
  readonly isDragOver: boolean
  readonly handleDragEnter: (event: DragEvent<HTMLDivElement>) => void
  readonly handleDragOver: (event: DragEvent<HTMLDivElement>) => void
  readonly handleDragLeave: (event: DragEvent<HTMLDivElement>) => void
  readonly handleDrop: (event: DragEvent<HTMLDivElement>) => void
} {
  const [isDragOver, setIsDragOver] = useState(false)
  const dragDepthRef = useRef(0)

  const handleDragEnter = (event: DragEvent<HTMLDivElement>): void => {
    if (isReadOnly || !hasDraggedFiles(event)) return
    event.preventDefault()
    dragDepthRef.current += 1
    setIsDragOver(true)
  }

  const handleDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (isReadOnly || !hasDraggedFiles(event)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = DROP_EFFECT_COPY
  }

  const handleDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    if (isReadOnly) return
    event.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) {
      setIsDragOver(false)
    }
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>): void => {
    if (isReadOnly) return
    event.preventDefault()
    dragDepthRef.current = 0
    setIsDragOver(false)
    const droppedFiles = extractFilesFromDataTransfer(event.dataTransfer)
    if (droppedFiles.length > 0) {
      onDropFiles(droppedFiles)
    }
  }

  return { isDragOver, handleDragEnter, handleDragOver, handleDragLeave, handleDrop }
}

function dispatchSlashOption(
  option: ComposerSlashOption,
  callbacks: {
    readonly slashHandlers?: AgentComposerSlashHandlers
    readonly onOpenSettings?: () => void
    readonly onTogglePlanMode?: () => void
    readonly onChangeApprovalMode?: (mode: ControlPlaneApprovalMode) => void
    readonly onClearDraft: () => void
    readonly onCompactContext: () => void
  },
): void {
  const changeApprovalMode =
    callbacks.slashHandlers?.onChangeApprovalMode ?? callbacks.onChangeApprovalMode
  switch (option.action) {
    case 'plan':
      ;(callbacks.slashHandlers?.onTogglePlanMode ?? callbacks.onTogglePlanMode)?.()
      return
    case 'mode-ask':
      changeApprovalMode?.(ASK_BEFORE_EDITS_APPROVAL_MODE)
      return
    case 'mode-auto':
      changeApprovalMode?.(DEFAULT_APPROVAL_MODE)
      return
    case 'mode-full':
      changeApprovalMode?.(FULL_CONTROL_APPROVAL_MODE)
      return
    case 'new':
      callbacks.slashHandlers?.onNewSession?.()
      return
    case 'fork':
      callbacks.slashHandlers?.onForkSession?.()
      return
    case 'clear':
      callbacks.onClearDraft()
      return
    case 'compact':
      callbacks.onCompactContext()
      return
    case 'settings':
    case 'tools':
      ;(callbacks.slashHandlers?.onOpenSettings ?? callbacks.onOpenSettings)?.()
      return
  }
}

function handleMenuKeyNavigation(params: {
  readonly event: KeyboardEvent<HTMLTextAreaElement>
  readonly optionCount: number
  readonly activeIndex: number
  readonly onDismiss: () => void
  readonly onChangeIndex: (updater: (current: number) => number) => void
  readonly onConfirm: (index: number) => void
}): boolean {
  const { event, optionCount } = params
  if (event.key === ESCAPE_KEY) {
    event.preventDefault()
    params.onDismiss()
    return true
  }
  if (optionCount === 0) return false
  if (event.key === ARROW_DOWN_KEY) {
    event.preventDefault()
    params.onChangeIndex((current) => (current + 1) % optionCount)
    return true
  }
  if (event.key === ARROW_UP_KEY) {
    event.preventDefault()
    params.onChangeIndex((current) => (current - 1 + optionCount) % optionCount)
    return true
  }
  if (event.key === SUBMIT_KEY || event.key === TAB_KEY) {
    event.preventDefault()
    params.onConfirm(Math.min(params.activeIndex, optionCount - 1))
    return true
  }
  return false
}

function ComposerInboxModeToggle(props: {
  readonly inboxMode: ControlPlaneInboxMode
  readonly onChangeInboxMode: (nextMode: ControlPlaneInboxMode) => void
}): JSX.Element {
  return (
    <div className="inline-flex items-center rounded-full border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] p-0.5 text-[11px]">
      {INBOX_TOGGLE_OPTIONS.map((option) => {
        const isSelected = props.inboxMode === option.value
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={isSelected}
            onClick={() => props.onChangeInboxMode(option.value)}
            className={`${INBOX_TOGGLE_BUTTON_BASE_CLASS} ${
              isSelected ? option.activeClass : INBOX_TOGGLE_IDLE_CLASS
            }`}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

function resolveSendButtonClass(canSend: boolean, isPlanMode: boolean): string {
  if (!canSend) return SEND_CIRCLE_DISABLED_CLASS
  return isPlanMode ? SEND_CIRCLE_PLAN_CLASS : SEND_CIRCLE_ENABLED_CLASS
}

function ComposerRightActions(props: {
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly isStreaming: boolean
  readonly isCancelling: boolean
  readonly isPlanMode: boolean
  readonly canSend: boolean
  readonly inboxMode: ControlPlaneInboxMode
  readonly onChangeInboxMode?: (nextMode: ControlPlaneInboxMode) => void
  readonly onStopStreaming: () => void
  readonly onSubmit: () => void
}): JSX.Element {
  const sendButtonClass = resolveSendButtonClass(props.canSend, props.isPlanMode)

  return (
    <div className="flex items-center gap-1.5 shrink-0 ml-auto">
      {props.isStreaming && !props.isReadOnly && props.onChangeInboxMode && (
        <ComposerInboxModeToggle
          inboxMode={props.inboxMode}
          onChangeInboxMode={props.onChangeInboxMode}
        />
      )}

      {props.isStreaming && !props.isReadOnly && (
        <button
          type="button"
          data-testid={COMPOSER_STOP_TEST_ID}
          disabled={props.isCancelling}
          onClick={props.onStopStreaming}
          className={STOP_PILL_BUTTON_CLASS}
        >
          {props.isCancelling ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
          ) : (
            <Square className="h-3 w-3 fill-current shrink-0" />
          )}
          <span>{STOP_STREAMING_LABEL}</span>
        </button>
      )}

      <button
        type="button"
        data-testid={COMPOSER_SEND_TEST_ID}
        aria-label={SEND_MESSAGE_LABEL}
        disabled={!props.canSend}
        onClick={props.onSubmit}
        className={`${SEND_CIRCLE_BASE_CLASS} ${sendButtonClass}`}
      >
        {props.isSubmitting ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <ArrowUp className="h-4 w-4 stroke-[2.25]" />
        )}
      </button>
    </div>
  )
}

function ComposerToolbar(props: {
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly isStreaming: boolean
  readonly isCancelling: boolean
  readonly isPlanMode: boolean
  readonly canSend: boolean
  readonly models?: readonly ControlPlaneLlmModelItem[]
  readonly effectiveModelId?: string
  readonly onSelectModelId?: (modelId: string) => void
  readonly reasoningEffort?: '' | ControlPlaneReasoningEffort
  readonly onChangeReasoningEffort?: (nextEffort: '' | ControlPlaneReasoningEffort) => void
  readonly inboxMode: ControlPlaneInboxMode
  readonly onChangeInboxMode?: (nextMode: ControlPlaneInboxMode) => void
  readonly approvalMode: ControlPlaneApprovalMode
  readonly onChangeApprovalMode?: (nextMode: ControlPlaneApprovalMode) => void
  readonly canTogglePlanMode: boolean
  readonly onTogglePlanMode: () => void
  readonly onTriggerFilePicker: () => void
  readonly onStopStreaming: () => void
  readonly onSubmit: () => void
}): JSX.Element {
  const modelOptions: readonly StudioSelectOptionItem[] = useMemo(
    () =>
      (props.models ?? []).map((model) =>
        buildModelSelectOption(model, formatModelShortLabel(model)),
      ),
    [props.models],
  )
  const ApprovalIcon = APPROVAL_MODE_ICONS[props.approvalMode]

  return (
    <div className="px-3 pb-2.5 pt-1 flex flex-wrap items-center justify-between gap-1.5">
      <div className="flex flex-wrap items-center gap-1 min-w-0">
        <button
          type="button"
          data-testid={COMPOSER_ATTACH_BTN_TEST_ID}
          aria-label={ATTACH_FILE_ARIA_LABEL}
          disabled={props.isReadOnly}
          onClick={props.onTriggerFilePicker}
          className={GHOST_ICON_CIRCLE_CLASS}
        >
          <Plus className="h-4 w-4" />
        </button>

        {props.canTogglePlanMode && (
          <button
            type="button"
            data-testid={COMPOSER_PLAN_TOGGLE_TEST_ID}
            aria-label={PLAN_TOGGLE_ARIA_LABEL}
            aria-pressed={props.isPlanMode}
            disabled={props.isReadOnly}
            onClick={props.onTogglePlanMode}
            className={`${PLAN_TOGGLE_BASE_CLASS} ${
              props.isPlanMode ? PLAN_TOGGLE_ACTIVE_CLASS : PLAN_TOGGLE_IDLE_CLASS
            }`}
          >
            <ListTodo className="h-3.5 w-3.5 shrink-0" />
            <span>{PLAN_TOGGLE_LABEL}</span>
          </button>
        )}

        {props.onChangeApprovalMode && (
          <StudioSelect
            variant="ghost"
            size="xs"
            testId={COMPOSER_APPROVAL_SELECT_TEST_ID}
            aria-label={APPROVAL_MODE_ARIA_LABEL}
            leadingIcon={ApprovalIcon}
            disabled={props.isReadOnly}
            wrapperClassName="w-auto"
            options={APPROVAL_MODE_OPTIONS}
            value={props.approvalMode}
            onValueChange={(nextValue) =>
              props.onChangeApprovalMode?.(nextValue as ControlPlaneApprovalMode)
            }
            className={
              props.approvalMode === FULL_CONTROL_APPROVAL_MODE
                ? APPROVAL_FULL_CONTROL_CLASS
                : undefined
            }
          />
        )}

        {props.models && props.models.length > 0 && props.onSelectModelId && (
          <StudioSelect
            variant="ghost"
            size="xs"
            aria-label={QUICK_MODEL_ARIA_LABEL}
            leadingIcon={Sparkles}
            disabled={props.isReadOnly}
            wrapperClassName="w-auto max-w-[190px]"
            options={modelOptions}
            value={props.effectiveModelId ?? ''}
            onValueChange={props.onSelectModelId}
          />
        )}

        {props.onChangeReasoningEffort && (
          <StudioSelect
            variant="ghost"
            size="xs"
            aria-label={QUICK_REASONING_ARIA_LABEL}
            leadingIcon={Brain}
            disabled={props.isReadOnly}
            wrapperClassName="w-auto"
            options={QUICK_REASONING_OPTIONS}
            value={props.reasoningEffort ?? DEFAULT_REASONING_EFFORT}
            onValueChange={(nextValue) =>
              props.onChangeReasoningEffort?.(nextValue as '' | ControlPlaneReasoningEffort)
            }
          />
        )}
      </div>

      <ComposerRightActions
        isReadOnly={props.isReadOnly}
        isSubmitting={props.isSubmitting}
        isStreaming={props.isStreaming}
        isCancelling={props.isCancelling}
        isPlanMode={props.isPlanMode}
        canSend={props.canSend}
        inboxMode={props.inboxMode}
        onChangeInboxMode={props.onChangeInboxMode}
        onStopStreaming={props.onStopStreaming}
        onSubmit={props.onSubmit}
      />
    </div>
  )
}

function useComposerAttachments(isReadOnly: boolean) {
  const [attachments, setAttachments] = useState<readonly ComposerAttachmentItem[]>([])
  const [attachmentError, setAttachmentError] = useState<string | null>(null)
  const [previewImage, setPreviewImage] = useState<ComposerAttachmentItem | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const appendFiles = async (files: readonly File[]): Promise<void> => {
    if (isReadOnly || files.length === 0) return
    const existingBytes = attachments.reduce(
      (totalBytes, attachment) => totalBytes + attachment.sizeBytes,
      0,
    )
    const readOutcome = await readFilesToComposerAttachments(files, {
      existingCount: attachments.length,
      existingBytes,
    })
    if (readOutcome.items.length > 0) {
      setAttachments((current) => [...current, ...readOutcome.items])
    }
    setAttachmentError(
      readOutcome.errors.length > 0 ? readOutcome.errors.join(ERROR_MESSAGE_SEPARATOR) : null,
    )
  }

  const dragDrop = useComposerDragDrop(isReadOnly, (droppedFiles) => {
    void appendFiles(droppedFiles)
  })

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (isReadOnly) return
    const { files, hasText } = extractFilesFromClipboard(event.clipboardData, pasteSequenceCounter)
    if (files.length === 0) return
    pasteSequenceCounter += files.length
    if (!hasText) {
      event.preventDefault()
    }
    void appendFiles(files)
  }

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const selectedFiles = event.target.files ? Array.from(event.target.files) : []
    event.target.value = ''
    if (selectedFiles.length > 0) {
      void appendFiles(selectedFiles)
    }
  }

  const removeAttachment = (attachmentId: string): void => {
    setAttachments((current) => current.filter((attachment) => attachment.id !== attachmentId))
  }

  const clearAttachments = (): void => {
    setAttachments([])
    setAttachmentError(null)
  }

  return {
    attachments,
    attachmentError,
    dismissAttachmentError: () => setAttachmentError(null),
    previewImage,
    openPreviewImage: setPreviewImage,
    closePreviewImage: () => setPreviewImage(null),
    fileInputRef,
    triggerFilePicker: () => fileInputRef.current?.click(),
    dragDrop,
    handlePaste,
    handleFileInputChange,
    removeAttachment,
    clearAttachments,
  }
}

function useComposerContextChips(
  effectiveSessionKey: string,
  incomingDefaultChip: AgentPageContextChip | null,
) {
  const [manualChips, setManualChips] = useState<readonly AgentPageContextChip[]>([])
  const [dismissedDefaultChipIds, setDismissedDefaultChipIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  )

  const defaultChipDismissedKey = incomingDefaultChip
    ? buildDismissedChipKey(effectiveSessionKey, incomingDefaultChip.id)
    : null
  const isDefaultChipDismissed =
    defaultChipDismissedKey !== null &&
    (dismissedDefaultChipIds.has(defaultChipDismissedKey) ||
      dismissedDefaultChipKeys.has(defaultChipDismissedKey))
  const defaultChip = incomingDefaultChip && !isDefaultChipDismissed ? incomingDefaultChip : null

  const activeContextChips = useMemo<readonly AgentPageContextChip[]>(() => {
    if (!defaultChip) return manualChips
    return [defaultChip, ...manualChips.filter((chip) => chip.id !== defaultChip.id)]
  }, [defaultChip, manualChips])

  const addManualChip = (chip: AgentPageContextChip): void => {
    setManualChips((current) =>
      current.some((existing) => existing.id === chip.id) ? current : [...current, chip],
    )
  }

  const removeChip = (chipId: string): void => {
    if (defaultChip && chipId === defaultChip.id) {
      const dismissedKey = buildDismissedChipKey(effectiveSessionKey, defaultChip.id)
      dismissedDefaultChipKeys.add(dismissedKey)
      setDismissedDefaultChipIds((current) => new Set(current).add(dismissedKey))
    }
    setManualChips((current) => current.filter((chip) => chip.id !== chipId))
  }

  const clearManualChips = (): void => {
    setManualChips([])
  }

  return { activeContextChips, addManualChip, removeChip, clearManualChips }
}

function resolveDockStateClass(params: {
  readonly isDragOver: boolean
  readonly isPlanMode: boolean
  readonly isFocused: boolean
}): string {
  if (params.isDragOver) return DOCK_DRAG_ACTIVE_CLASS
  if (params.isPlanMode) return DOCK_PLAN_BORDER_CLASS
  return params.isFocused ? DOCK_FOCUSED_BORDER_CLASS : DOCK_IDLE_BORDER_CLASS
}

function resolveComposerPlaceholder(isReadOnly: boolean, isPlanMode: boolean): string {
  if (isReadOnly) return READ_ONLY_PLACEHOLDER
  return isPlanMode ? PLAN_PLACEHOLDER : ACTIVE_PLACEHOLDER
}

function useComposerDraftState(effectiveSessionKey: string) {
  const [draftText, setDraftText] = useState(
    () => draftTextBySessionKey.get(effectiveSessionKey) ?? '',
  )
  const [cursorPosition, setCursorPosition] = useState(0)
  const [activeMenuIndex, setActiveMenuIndex] = useState(0)
  const [isMenuDismissed, setIsMenuDismissed] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  const resetMenuState = useCallback((): void => {
    setIsMenuDismissed(false)
    setActiveMenuIndex(0)
  }, [])

  useEffect(() => {
    const savedDraft = draftTextBySessionKey.get(effectiveSessionKey) ?? ''
    setDraftText(savedDraft)
    setCursorPosition(savedDraft.length)
    resetMenuState()
    if (textareaRef.current) {
      resizeComposerTextarea(textareaRef.current)
    }
  }, [effectiveSessionKey, resetMenuState])

  const updateDraft = (nextText: string, nextCursor?: number): void => {
    setDraftText(nextText)
    draftTextBySessionKey.set(effectiveSessionKey, nextText)
    resetMenuState()
    if (nextCursor !== undefined) {
      setCursorPosition(nextCursor)
    }
    if (textareaRef.current) {
      resizeComposerTextarea(textareaRef.current)
    }
  }

  const resetDraft = (): void => {
    setDraftText('')
    draftTextBySessionKey.delete(effectiveSessionKey)
    setCursorPosition(0)
    resetMenuState()
    if (textareaRef.current) {
      textareaRef.current.style.height = AUTO_HEIGHT_CSS
    }
  }

  const syncCursorFromTextarea = (target: HTMLTextAreaElement): void => {
    setCursorPosition(target.selectionStart)
  }

  return {
    draftText,
    cursorPosition,
    activeMenuIndex,
    setActiveMenuIndex,
    isMenuDismissed,
    dismissMenu: () => setIsMenuDismissed(true),
    textareaRef,
    updateDraft,
    resetDraft,
    syncCursorFromTextarea,
  }
}

function useComposerCommandMenus(params: {
  readonly isReadOnly: boolean
  readonly isMenuDismissed: boolean
  readonly draftText: string
  readonly cursorPosition: number
  readonly mentionSources?: AgentComposerMentionSources
}) {
  const isMenuSuppressed = params.isReadOnly || params.isMenuDismissed
  const mentionMatch = useMemo(
    () => (isMenuSuppressed ? null : detectMentionTrigger(params.draftText, params.cursorPosition)),
    [isMenuSuppressed, params.cursorPosition, params.draftText],
  )
  const slashMatch = useMemo(
    () =>
      isMenuSuppressed || mentionMatch
        ? null
        : detectSlashTrigger(params.draftText, params.cursorPosition),
    [isMenuSuppressed, mentionMatch, params.cursorPosition, params.draftText],
  )
  const mentionOptions = useMemo(
    () => (mentionMatch ? buildMentionOptions(params.mentionSources, mentionMatch.query) : []),
    [mentionMatch, params.mentionSources],
  )
  const slashOptions = useMemo(
    () => (slashMatch ? buildSlashOptions(slashMatch.query) : []),
    [slashMatch],
  )
  return { mentionMatch, slashMatch, mentionOptions, slashOptions }
}

function dispatchComposerSubmission(params: {
  readonly textToSend: string
  readonly attachments: readonly ComposerAttachmentItem[]
  readonly contextChips: readonly AgentPageContextChip[]
  readonly executionModeOverride?: ControlPlaneExecutionMode
  readonly onSendMessage: (text: string) => void
  readonly onSendSubmission?: (submission: AgentComposerSubmission) => void
}): void {
  const contextBlocks = buildContextBlocks(params.contextChips)
  const payloadAttachments = params.attachments.map(toChatAttachmentPayload)
  if (params.onSendSubmission) {
    params.onSendSubmission({
      text: params.textToSend,
      ...(payloadAttachments.length > 0 ? { attachments: payloadAttachments } : {}),
      ...(contextBlocks.length > 0 ? { contextBlocks } : {}),
      ...(params.executionModeOverride !== undefined
        ? { executionModeOverride: params.executionModeOverride }
        : {}),
    })
    return
  }
  params.onSendMessage(params.textToSend)
}

function useComposerInteractionHandlers(params: {
  readonly props: AgentComposerDockProps
  readonly executionMode: ControlPlaneExecutionMode
  readonly isPlanMode: boolean
  readonly trimmedText: string
  readonly canSend: boolean
  readonly draftState: ReturnType<typeof useComposerDraftState>
  readonly attachmentState: ReturnType<typeof useComposerAttachments>
  readonly chipState: ReturnType<typeof useComposerContextChips>
  readonly menus: ReturnType<typeof useComposerCommandMenus>
}) {
  const { props, draftState, attachmentState, chipState, menus } = params

  const activatePlanMode = (): void => {
    if (props.onChangeExecutionMode) {
      props.onChangeExecutionMode(PLAN_EXECUTION_MODE)
      return
    }
    props.onTogglePlanMode?.()
  }

  const handleTogglePlanMode = (): void => {
    if (props.onTogglePlanMode) {
      props.onTogglePlanMode()
      return
    }
    props.onChangeExecutionMode?.(toggleSessionExecutionMode(params.executionMode))
  }

  const clearDraftAndAttachments = (): void => {
    draftState.resetDraft()
    attachmentState.clearAttachments()
    chipState.clearManualChips()
  }

  const submitMessage = (): void => {
    if (!params.canSend) return
    const inlinePlanMatch = INLINE_PLAN_PREFIX_PATTERN.exec(params.trimmedText)
    const inlinePlanPrompt = inlinePlanMatch?.[1]?.trim()
    if (inlinePlanPrompt) {
      if (!params.isPlanMode) activatePlanMode()
      dispatchComposerSubmission({
        textToSend: inlinePlanPrompt,
        attachments: attachmentState.attachments,
        contextChips: chipState.activeContextChips,
        executionModeOverride: PLAN_EXECUTION_MODE,
        onSendMessage: props.onSendMessage,
        onSendSubmission: props.onSendSubmission,
      })
    } else {
      dispatchComposerSubmission({
        textToSend: params.trimmedText,
        attachments: attachmentState.attachments,
        contextChips: chipState.activeContextChips,
        onSendMessage: props.onSendMessage,
        onSendSubmission: props.onSendSubmission,
      })
    }
    clearDraftAndAttachments()
  }

  const handleSelectMention = (option: ComposerMentionOption): void => {
    if (!menus.mentionMatch) return
    const textBeforeMention = draftState.draftText.slice(0, menus.mentionMatch.startIndex)
    const textAfterMention = draftState.draftText.slice(menus.mentionMatch.endIndex)
    const nextCursor = textBeforeMention.length
    chipState.addManualChip({
      id: option.id,
      label: option.chipLabel,
      summary: option.summary,
    })
    draftState.updateDraft(`${textBeforeMention}${textAfterMention}`, nextCursor)
    requestAnimationFrame(() => {
      draftState.textareaRef.current?.focus()
      draftState.textareaRef.current?.setSelectionRange(nextCursor, nextCursor)
    })
  }

  const handleSelectSlash = (option: ComposerSlashOption): void => {
    draftState.updateDraft('', 0)
    dispatchSlashOption(option, {
      slashHandlers: props.slashHandlers,
      onOpenSettings: props.onOpenSettings,
      onTogglePlanMode: handleTogglePlanMode,
      onChangeApprovalMode: props.onChangeApprovalMode,
      onClearDraft: clearDraftAndAttachments,
      onCompactContext: () => {
        dispatchComposerSubmission({
          textToSend: SLASH_COMPACT_PROMPT,
          attachments: [],
          contextChips: chipState.activeContextChips,
          onSendMessage: props.onSendMessage,
          onSendSubmission: props.onSendSubmission,
        })
        clearDraftAndAttachments()
      },
    })
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing) return

    if (menus.mentionMatch || menus.slashMatch) {
      const isHandled = handleMenuKeyNavigation({
        event,
        optionCount: menus.mentionMatch ? menus.mentionOptions.length : menus.slashOptions.length,
        activeIndex: draftState.activeMenuIndex,
        onDismiss: draftState.dismissMenu,
        onChangeIndex: draftState.setActiveMenuIndex,
        onConfirm: (index) => {
          if (menus.mentionMatch) {
            const selectedOption = menus.mentionOptions[index]
            if (selectedOption) handleSelectMention(selectedOption)
            return
          }
          const selectedOption = menus.slashOptions[index]
          if (selectedOption) handleSelectSlash(selectedOption)
        },
      })
      if (isHandled) return
    }

    if (event.key !== SUBMIT_KEY || event.shiftKey) return
    event.preventDefault()
    submitMessage()
  }

  return {
    handleTogglePlanMode,
    submitMessage,
    handleSelectMention,
    handleSelectSlash,
    handleKeyDown,
  }
}

/**
 * Integrated two-tier Columbina ADE multimodal composer card supporting drag-and-drop and pasted
 * image/file attachments, `@` context mentions, `/` slash quick actions, per-session draft
 * preservation, inline model/effort controls, and durable inbox streaming controls.
 *
 * @param props - Session key, streaming/submission handlers, tuning controls, and mention/slash sources.
 * @returns Multimodal composer dock region and image preview modal.
 */
export function AgentComposerDock(props: AgentComposerDockProps): JSX.Element {
  const effectiveSessionKey = props.sessionKey ?? DEFAULT_DRAFT_SESSION_KEY
  const [isFocused, setIsFocused] = useState(false)
  const draftState = useComposerDraftState(effectiveSessionKey)
  const attachmentState = useComposerAttachments(props.isReadOnly)
  const chipState = useComposerContextChips(
    effectiveSessionKey,
    props.defaultPageContextChip ?? null,
  )
  const menus = useComposerCommandMenus({
    isReadOnly: props.isReadOnly,
    isMenuDismissed: draftState.isMenuDismissed,
    draftText: draftState.draftText,
    cursorPosition: draftState.cursorPosition,
    mentionSources: props.mentionSources,
  })

  const isCompact = props.isCompact ?? false
  const executionMode = props.executionMode ?? DEFAULT_EXECUTION_MODE
  const approvalMode = props.approvalMode ?? DEFAULT_APPROVAL_MODE
  const isPlanMode = executionMode === PLAN_EXECUTION_MODE
  const canTogglePlanMode =
    props.onTogglePlanMode !== undefined || props.onChangeExecutionMode !== undefined

  const trimmedText = draftState.draftText.trim()
  const canSend =
    !props.isReadOnly &&
    !props.isSubmitting &&
    (trimmedText.length > 0 || attachmentState.attachments.length > 0)
  const dockRadiusClass = isCompact ? DOCK_RADIUS_COMPACT_CLASS : DOCK_RADIUS_REGULAR_CLASS
  const dockMaxWidthClass = isCompact ? DOCK_MAX_WIDTH_COMPACT_CLASS : DOCK_MAX_WIDTH_REGULAR_CLASS
  const dockStateClass = resolveDockStateClass({
    isDragOver: attachmentState.dragDrop.isDragOver,
    isPlanMode,
    isFocused,
  })
  const placeholderText = resolveComposerPlaceholder(props.isReadOnly, isPlanMode)

  const handlers = useComposerInteractionHandlers({
    props,
    executionMode,
    isPlanMode,
    trimmedText,
    canSend,
    draftState,
    attachmentState,
    chipState,
    menus,
  })

  return (
    <div className={isCompact ? DOCK_OUTER_COMPACT_CLASS : DOCK_OUTER_REGULAR_CLASS}>
      <section
        aria-label={COMPOSER_REGION_ARIA_LABEL}
        data-testid={COMPOSER_DOCK_TEST_ID}
        data-active={isFocused ? ACTIVE_DATA_ATTR_VALUE : undefined}
        onDragEnter={attachmentState.dragDrop.handleDragEnter}
        onDragOver={attachmentState.dragDrop.handleDragOver}
        onDragLeave={attachmentState.dragDrop.handleDragLeave}
        onDrop={attachmentState.dragDrop.handleDrop}
        className={`${DOCK_CARD_BASE_CLASS} ${dockRadiusClass} ${dockMaxWidthClass} ${dockStateClass}`}
      >
        <ComposerCommandPopover
          isMentionActive={menus.mentionMatch !== null}
          isSlashActive={menus.slashMatch !== null}
          mentionOptions={menus.mentionOptions}
          slashOptions={menus.slashOptions}
          activeIndex={draftState.activeMenuIndex}
          onHoverIndex={draftState.setActiveMenuIndex}
          onSelectMention={handlers.handleSelectMention}
          onSelectSlash={handlers.handleSelectSlash}
        />

        <ComposerDragOverlay
          isVisible={attachmentState.dragDrop.isDragOver}
          radiusClass={dockRadiusClass}
        />

        <input
          ref={attachmentState.fileInputRef}
          type="file"
          multiple
          data-testid={COMPOSER_FILE_INPUT_TEST_ID}
          className="hidden"
          onChange={attachmentState.handleFileInputChange}
        />

        <ComposerErrorBanner
          message={attachmentState.attachmentError}
          onDismiss={attachmentState.dismissAttachmentError}
        />

        <AttachmentAndChipStrip
          attachments={attachmentState.attachments}
          contextChips={chipState.activeContextChips}
          isReadOnly={props.isReadOnly}
          onRemoveAttachment={attachmentState.removeAttachment}
          onRemoveChip={chipState.removeChip}
          onPreviewImage={attachmentState.openPreviewImage}
        />

        <textarea
          ref={draftState.textareaRef}
          data-testid={COMPOSER_INPUT_TEST_ID}
          aria-label={COMPOSER_ARIA_LABEL}
          disabled={props.isReadOnly}
          value={draftState.draftText}
          onFocus={() => setIsFocused(true)}
          onBlur={() => setIsFocused(false)}
          onChange={(event) =>
            draftState.updateDraft(event.target.value, event.target.selectionStart)
          }
          onClick={(event) => draftState.syncCursorFromTextarea(event.currentTarget)}
          onKeyUp={(event) => draftState.syncCursorFromTextarea(event.currentTarget)}
          onSelect={(event) => draftState.syncCursorFromTextarea(event.currentTarget)}
          onKeyDown={handlers.handleKeyDown}
          onPaste={attachmentState.handlePaste}
          rows={computeRowsForText(draftState.draftText)}
          placeholder={placeholderText}
          style={{ maxHeight: MAX_COMPOSER_HEIGHT_PX }}
          className={`${COMPOSER_TEXTAREA_BASE_CLASS} ${
            isCompact ? COMPOSER_TEXTAREA_COMPACT_CLASS : COMPOSER_TEXTAREA_REGULAR_CLASS
          }`}
        />

        <ComposerToolbar
          isReadOnly={props.isReadOnly}
          isSubmitting={props.isSubmitting}
          isStreaming={props.isStreaming}
          isCancelling={props.isCancelling}
          isPlanMode={isPlanMode}
          canSend={canSend}
          models={props.models}
          effectiveModelId={props.effectiveModelId}
          onSelectModelId={props.onSelectModelId}
          reasoningEffort={props.reasoningEffort}
          onChangeReasoningEffort={props.onChangeReasoningEffort}
          inboxMode={props.inboxMode ?? DEFAULT_INBOX_MODE}
          onChangeInboxMode={props.onChangeInboxMode}
          approvalMode={approvalMode}
          onChangeApprovalMode={props.onChangeApprovalMode}
          canTogglePlanMode={canTogglePlanMode}
          onTogglePlanMode={handlers.handleTogglePlanMode}
          onTriggerFilePicker={attachmentState.triggerFilePicker}
          onStopStreaming={props.onStopStreaming}
          onSubmit={handlers.submitMessage}
        />
      </section>

      <AttachmentPreviewModal
        previewImage={attachmentState.previewImage}
        onClose={attachmentState.closePreviewImage}
      />
    </div>
  )
}
