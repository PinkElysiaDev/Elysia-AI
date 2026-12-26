import type {
  ControlPlaneInboxMode,
  ControlPlaneLlmModelItem,
  ControlPlaneReasoningEffort,
} from '@elysia-ai/webui/contracts'
import { AtSign, FileText, Plus, Send, SlidersHorizontal, Square, Upload, X } from 'lucide-react'
import {
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type JSX,
  type KeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  StudioButton,
  StudioModal,
  StudioSelect,
  type StudioSelectOptionItem,
} from '../ui/index.ts'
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
  DEFAULT_INBOX_MODE,
  formatModelCapabilityBadge,
  STEER_INBOX_MODE,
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
const COMPOSER_TUNING_BTN_TEST_ID = 'composer-open-tuning-btn'
const COMPOSER_FILE_INPUT_TEST_ID = 'agent-composer-file-input'
const COMPOSER_ATTACH_BTN_TEST_ID = 'agent-composer-attach-btn'

const ACTIVE_PLACEHOLDER = '随时提问，支持粘贴/拖拽图片与文件，输入 @ 引用上下文，/ 快捷操作'
const READ_ONLY_PLACEHOLDER = '只读模式下不可发送消息'
const COMPOSER_ARIA_LABEL = '对话输入框'
const COMPOSER_REGION_ARIA_LABEL = '消息输入与附件区域'
const ATTACH_FILE_ARIA_LABEL = '添加图片或文件'
const DRAG_DROP_HINT_LABEL = '松开以添加图片或文件附件'
const STOP_STREAMING_LABEL = '停止'
const SEND_MESSAGE_LABEL = '发送'
const QUICK_MODEL_ARIA_LABEL = '快速切换模型'
const QUICK_REASONING_ARIA_LABEL = '快速切换思考深度'
const DEFAULT_TUNING_BUTTON_LABEL = '会话参数'
const FOLLOWUP_MODE_LABEL = '队列追加'
const STEER_MODE_LABEL = '即时插话'
const DISMISS_ERROR_ARIA_LABEL = '关闭提示'
const PREVIEW_IMAGE_ARIA_PREFIX = '预览图片 '
const REMOVE_ATTACHMENT_ARIA_PREFIX = '移除附件 '
const REMOVE_CHIP_ARIA_PREFIX = '移除上下文 '

const QUICK_REASONING_OPTIONS: readonly StudioSelectOptionItem[] = [
  { value: '', label: '思考: 默认' },
  { value: 'off', label: '思考: 关闭' },
  { value: 'low', label: '思考: 低' },
  { value: 'medium', label: '思考: 中' },
  { value: 'high', label: '思考: 高' },
]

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
  'relative mx-auto w-full rounded-[var(--studio-radius-lg)] bg-[var(--studio-surface)] border shadow-[var(--studio-shadow-crystal)] transition-colors'
const DOCK_FOCUSED_BORDER_CLASS = 'border-[var(--studio-ink-muted)]'
const DOCK_IDLE_BORDER_CLASS = 'border-[var(--studio-hairline-strong)]'
const DOCK_DRAG_ACTIVE_CLASS =
  'border-[var(--studio-accent)] ring-2 ring-[var(--studio-accent-soft)] bg-[var(--studio-accent-soft)]/20'
const COMPOSER_TEXTAREA_CLASS =
  'w-full resize-none min-h-[48px] px-3 pt-2.5 pb-1.5 text-sm leading-[22px] bg-transparent text-[var(--studio-ink-primary)] placeholder:text-[var(--studio-ink-faint)] outline-none focus:outline-none focus:shadow-none'
const ACTIVE_TUNING_BUTTON_CLASS =
  'text-[var(--studio-accent-ink)] bg-[var(--studio-accent-soft)] hover:bg-[var(--studio-accent-soft)]'
const INBOX_TOGGLE_BUTTON_BASE_CLASS =
  'rounded-[var(--studio-radius-xs)] px-2 py-0.5 cursor-pointer transition-colors'
const INBOX_TOGGLE_IDLE_CLASS =
  'text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)]'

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
  readonly tuningSummary?: string | null
  readonly activeOverrideCount?: number
  readonly onOpenTuning?: () => void
  readonly onOpenCapabilities?: () => void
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
        attachment.kind === 'image' && attachment.previewDataUrl ? (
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

function ComposerDragOverlay(props: { readonly isVisible: boolean }): JSX.Element | null {
  if (!props.isVisible) return null
  return (
    <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center gap-2 rounded-[var(--studio-radius-lg)] bg-[var(--studio-surface)]/90 text-xs font-medium text-[var(--studio-accent-ink)]">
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
    if (isReadOnly || !event.dataTransfer?.types?.includes(DATA_TRANSFER_FILES_TYPE)) return
    event.preventDefault()
    dragDepthRef.current += 1
    setIsDragOver(true)
  }

  const handleDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (isReadOnly || !event.dataTransfer?.types?.includes(DATA_TRANSFER_FILES_TYPE)) return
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
    readonly onOpenTuning?: () => void
    readonly onOpenCapabilities?: () => void
    readonly onClearDraft: () => void
    readonly onCompactContext: () => void
  },
): void {
  switch (option.action) {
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
    case 'params':
      ;(callbacks.slashHandlers?.onOpenTuning ?? callbacks.onOpenTuning)?.()
      return
    case 'tools':
      ;(callbacks.slashHandlers?.onOpenCapabilities ?? callbacks.onOpenCapabilities)?.()
      return
    case 'preset':
      if (option.prompt) {
        callbacks.slashHandlers?.onApplyPersonaPrompt?.(option.prompt)
      }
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

function ComposerToolbar(props: {
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly isStreaming: boolean
  readonly isCancelling: boolean
  readonly canSend: boolean
  readonly models?: readonly ControlPlaneLlmModelItem[]
  readonly effectiveModelId?: string
  readonly onSelectModelId?: (modelId: string) => void
  readonly reasoningEffort?: '' | ControlPlaneReasoningEffort
  readonly onChangeReasoningEffort?: (nextEffort: '' | ControlPlaneReasoningEffort) => void
  readonly inboxMode: ControlPlaneInboxMode
  readonly onChangeInboxMode?: (nextMode: ControlPlaneInboxMode) => void
  readonly tuningSummary?: string | null
  readonly activeOverrideCount: number
  readonly onOpenTuning?: () => void
  readonly onTriggerFilePicker: () => void
  readonly onStopStreaming: () => void
  readonly onSubmit: () => void
}): JSX.Element {
  const modelOptions: readonly StudioSelectOptionItem[] = useMemo(
    () =>
      (props.models ?? []).map((model) => {
        const capabilityBadge = formatModelCapabilityBadge(model)
        return {
          value: model.id,
          label: formatModelShortLabel(model),
          description: model.sourceDisplayName ?? model.providerId,
          ...(capabilityBadge.length > 0 ? { badge: capabilityBadge } : {}),
        }
      }),
    [props.models],
  )

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 pb-2 pt-1.5 studio-hairline-t">
      <div className="flex flex-wrap items-center gap-1 min-w-0">
        <StudioButton
          variant="ghost"
          size="xs"
          isIconOnly
          icon={Plus}
          data-testid={COMPOSER_ATTACH_BTN_TEST_ID}
          aria-label={ATTACH_FILE_ARIA_LABEL}
          disabled={props.isReadOnly}
          onClick={props.onTriggerFilePicker}
        />

        {props.models && props.models.length > 0 && props.onSelectModelId && (
          <StudioSelect
            size="xs"
            aria-label={QUICK_MODEL_ARIA_LABEL}
            disabled={props.isReadOnly}
            wrapperClassName="w-auto max-w-[180px]"
            options={modelOptions}
            value={props.effectiveModelId ?? ''}
            onValueChange={props.onSelectModelId}
          />
        )}

        {props.onChangeReasoningEffort && (
          <StudioSelect
            size="xs"
            aria-label={QUICK_REASONING_ARIA_LABEL}
            disabled={props.isReadOnly}
            wrapperClassName="w-auto"
            options={QUICK_REASONING_OPTIONS}
            value={props.reasoningEffort ?? ''}
            onValueChange={(nextValue) =>
              props.onChangeReasoningEffort?.(nextValue as '' | ControlPlaneReasoningEffort)
            }
          />
        )}

        {props.onOpenTuning && (
          <StudioButton
            variant="ghost"
            size="xs"
            icon={SlidersHorizontal}
            data-testid={COMPOSER_TUNING_BTN_TEST_ID}
            onClick={props.onOpenTuning}
            className={props.activeOverrideCount > 0 ? ACTIVE_TUNING_BUTTON_CLASS : undefined}
          >
            <span className="truncate max-w-[180px]">
              {props.tuningSummary ?? DEFAULT_TUNING_BUTTON_LABEL}
            </span>
          </StudioButton>
        )}
      </div>

      <div className="flex items-center gap-1.5 shrink-0 ml-auto">
        {props.isStreaming && !props.isReadOnly && props.onChangeInboxMode && (
          <div className="inline-flex items-center rounded-[var(--studio-radius-xs)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] p-0.5 text-[11px]">
            {INBOX_TOGGLE_OPTIONS.map((option) => {
              const isSelected = props.inboxMode === option.value
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => props.onChangeInboxMode?.(option.value)}
                  className={`${INBOX_TOGGLE_BUTTON_BASE_CLASS} ${
                    isSelected ? option.activeClass : INBOX_TOGGLE_IDLE_CLASS
                  }`}
                >
                  {option.label}
                </button>
              )
            })}
          </div>
        )}

        {props.isStreaming && !props.isReadOnly && (
          <StudioButton
            variant="danger-ghost"
            size="xs"
            icon={Square}
            data-testid={COMPOSER_STOP_TEST_ID}
            isLoading={props.isCancelling}
            onClick={props.onStopStreaming}
          >
            {STOP_STREAMING_LABEL}
          </StudioButton>
        )}

        <StudioButton
          variant="primary"
          size="xs"
          icon={Send}
          data-testid={COMPOSER_SEND_TEST_ID}
          aria-label={SEND_MESSAGE_LABEL}
          disabled={!props.canSend}
          isLoading={props.isSubmitting}
          onClick={props.onSubmit}
        >
          {SEND_MESSAGE_LABEL}
        </StudioButton>
      </div>
    </div>
  )
}

/**
 * Integrated two-tier Columbina ADE multimodal composer card supporting drag-and-drop and pasted
 * image/file attachments, `@` context mentions, `/` slash quick actions, per-session draft
 * preservation, inline model/effort controls, and durable inbox streaming controls.
 */
export function AgentComposerDock(props: AgentComposerDockProps): JSX.Element {
  const effectiveSessionKey = props.sessionKey ?? DEFAULT_DRAFT_SESSION_KEY
  const [draftText, setDraftText] = useState(
    () => draftTextBySessionKey.get(effectiveSessionKey) ?? '',
  )
  const [cursorPosition, setCursorPosition] = useState(0)
  const [isFocused, setIsFocused] = useState(false)
  const [attachments, setAttachments] = useState<readonly ComposerAttachmentItem[]>([])
  const [manualChips, setManualChips] = useState<readonly AgentPageContextChip[]>([])
  const [dismissedDefaultChipIds, setDismissedDefaultChipIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  )
  const [attachmentError, setAttachmentError] = useState<string | null>(null)
  const [activeMenuIndex, setActiveMenuIndex] = useState(0)
  const [isMenuDismissed, setIsMenuDismissed] = useState(false)
  const [previewImage, setPreviewImage] = useState<ComposerAttachmentItem | null>(null)

  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    const savedDraft = draftTextBySessionKey.get(effectiveSessionKey) ?? ''
    setDraftText(savedDraft)
    setCursorPosition(savedDraft.length)
    setIsMenuDismissed(false)
    setActiveMenuIndex(0)
    if (textareaRef.current) {
      resizeComposerTextarea(textareaRef.current)
    }
  }, [effectiveSessionKey])

  const incomingDefaultChip = props.defaultPageContextChip ?? null
  const isDefaultChipDismissed =
    incomingDefaultChip !== null &&
    (dismissedDefaultChipIds.has(
      buildDismissedChipKey(effectiveSessionKey, incomingDefaultChip.id),
    ) ||
      dismissedDefaultChipKeys.has(
        buildDismissedChipKey(effectiveSessionKey, incomingDefaultChip.id),
      ))
  const defaultChip = incomingDefaultChip && !isDefaultChipDismissed ? incomingDefaultChip : null

  const activeContextChips = useMemo<readonly AgentPageContextChip[]>(() => {
    if (!defaultChip) return manualChips
    return [defaultChip, ...manualChips.filter((chip) => chip.id !== defaultChip.id)]
  }, [defaultChip, manualChips])

  const mentionMatch = useMemo(
    () =>
      props.isReadOnly || isMenuDismissed ? null : detectMentionTrigger(draftText, cursorPosition),
    [cursorPosition, draftText, isMenuDismissed, props.isReadOnly],
  )
  const slashMatch = useMemo(
    () =>
      props.isReadOnly || isMenuDismissed || mentionMatch
        ? null
        : detectSlashTrigger(draftText, cursorPosition),
    [cursorPosition, draftText, isMenuDismissed, mentionMatch, props.isReadOnly],
  )

  const mentionOptions = useMemo(
    () => (mentionMatch ? buildMentionOptions(props.mentionSources, mentionMatch.query) : []),
    [mentionMatch, props.mentionSources],
  )
  const slashOptions = useMemo(
    () => (slashMatch ? buildSlashOptions(slashMatch.query) : []),
    [slashMatch],
  )

  const appendFiles = async (files: readonly File[]): Promise<void> => {
    if (props.isReadOnly || files.length === 0) return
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

  const dragDrop = useComposerDragDrop(props.isReadOnly, (droppedFiles) => {
    void appendFiles(droppedFiles)
  })

  const trimmedText = draftText.trim()
  const canSend =
    !props.isReadOnly && !props.isSubmitting && (trimmedText.length > 0 || attachments.length > 0)
  const rowCount = computeRowsForText(draftText)
  const dockMaxWidthClass = props.isCompact ? 'max-w-full' : 'max-w-3xl'
  const dockStateClass = dragDrop.isDragOver
    ? DOCK_DRAG_ACTIVE_CLASS
    : isFocused
      ? DOCK_FOCUSED_BORDER_CLASS
      : DOCK_IDLE_BORDER_CLASS

  const updateDraft = (nextText: string, nextCursor?: number): void => {
    setDraftText(nextText)
    draftTextBySessionKey.set(effectiveSessionKey, nextText)
    setIsMenuDismissed(false)
    setActiveMenuIndex(0)
    if (nextCursor !== undefined) {
      setCursorPosition(nextCursor)
    }
    if (textareaRef.current) {
      resizeComposerTextarea(textareaRef.current)
    }
  }

  const clearDraftAndAttachments = (): void => {
    setDraftText('')
    draftTextBySessionKey.delete(effectiveSessionKey)
    setCursorPosition(0)
    setAttachments([])
    setAttachmentError(null)
    setIsMenuDismissed(false)
    setActiveMenuIndex(0)
    setManualChips([])
    if (textareaRef.current) {
      textareaRef.current.style.height = AUTO_HEIGHT_CSS
    }
  }

  const dispatchSubmission = (
    textToSend: string,
    attachmentList: readonly ComposerAttachmentItem[],
    chipList: readonly AgentPageContextChip[],
  ): void => {
    const contextBlocks = buildContextBlocks(chipList)
    const payloadAttachments = attachmentList.map(toChatAttachmentPayload)
    if (props.onSendSubmission) {
      props.onSendSubmission({
        text: textToSend,
        ...(payloadAttachments.length > 0 ? { attachments: payloadAttachments } : {}),
        ...(contextBlocks.length > 0 ? { contextBlocks } : {}),
      })
    } else {
      props.onSendMessage(textToSend)
    }
  }

  const submitMessage = (): void => {
    if (!canSend) return
    dispatchSubmission(trimmedText, attachments, activeContextChips)
    clearDraftAndAttachments()
  }

  const handleSelectMention = (option: ComposerMentionOption): void => {
    if (!mentionMatch) return
    const textBeforeMention = draftText.slice(0, mentionMatch.startIndex)
    const textAfterMention = draftText.slice(mentionMatch.endIndex)
    const nextCursor = textBeforeMention.length
    setManualChips((current) => {
      if (current.some((chip) => chip.id === option.id)) return current
      return [...current, { id: option.id, label: option.chipLabel, summary: option.summary }]
    })
    updateDraft(`${textBeforeMention}${textAfterMention}`, nextCursor)
    requestAnimationFrame(() => {
      textareaRef.current?.focus()
      textareaRef.current?.setSelectionRange(nextCursor, nextCursor)
    })
  }

  const handleSelectSlash = (option: ComposerSlashOption): void => {
    updateDraft('', 0)
    dispatchSlashOption(option, {
      slashHandlers: props.slashHandlers,
      onOpenTuning: props.onOpenTuning,
      onOpenCapabilities: props.onOpenCapabilities,
      onClearDraft: clearDraftAndAttachments,
      onCompactContext: () => {
        dispatchSubmission(SLASH_COMPACT_PROMPT, [], activeContextChips)
        clearDraftAndAttachments()
      },
    })
  }

  const handleRemoveChip = (chipId: string): void => {
    if (defaultChip && chipId === defaultChip.id) {
      const dismissedKey = buildDismissedChipKey(effectiveSessionKey, defaultChip.id)
      dismissedDefaultChipKeys.add(dismissedKey)
      setDismissedDefaultChipIds((current) => {
        const next = new Set(current)
        next.add(dismissedKey)
        return next
      })
    }
    setManualChips((current) => current.filter((chip) => chip.id !== chipId))
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing) return

    if (mentionMatch) {
      const isHandled = handleMenuKeyNavigation({
        event,
        optionCount: mentionOptions.length,
        activeIndex: activeMenuIndex,
        onDismiss: () => setIsMenuDismissed(true),
        onChangeIndex: setActiveMenuIndex,
        onConfirm: (index) => {
          const selectedOption = mentionOptions[index]
          if (selectedOption) handleSelectMention(selectedOption)
        },
      })
      if (isHandled) return
    }

    if (slashMatch) {
      const isHandled = handleMenuKeyNavigation({
        event,
        optionCount: slashOptions.length,
        activeIndex: activeMenuIndex,
        onDismiss: () => setIsMenuDismissed(true),
        onChangeIndex: setActiveMenuIndex,
        onConfirm: (index) => {
          const selectedOption = slashOptions[index]
          if (selectedOption) handleSelectSlash(selectedOption)
        },
      })
      if (isHandled) return
    }

    if (event.key !== SUBMIT_KEY || event.shiftKey) return
    event.preventDefault()
    submitMessage()
  }

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (props.isReadOnly) return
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

  const syncCursorFromTextarea = (target: HTMLTextAreaElement): void => {
    setCursorPosition(target.selectionStart ?? target.value.length)
  }

  return (
    <div
      className={props.isCompact ? 'px-3 pb-3 pt-1.5 shrink-0' : 'px-4 sm:px-6 pb-4 pt-2 shrink-0'}
    >
      <section
        aria-label={COMPOSER_REGION_ARIA_LABEL}
        data-testid={COMPOSER_DOCK_TEST_ID}
        data-active={isFocused ? ACTIVE_DATA_ATTR_VALUE : undefined}
        onDragEnter={dragDrop.handleDragEnter}
        onDragOver={dragDrop.handleDragOver}
        onDragLeave={dragDrop.handleDragLeave}
        onDrop={dragDrop.handleDrop}
        className={`${DOCK_CARD_BASE_CLASS} ${dockMaxWidthClass} ${dockStateClass}`}
      >
        <ComposerCommandPopover
          isMentionActive={mentionMatch !== null}
          isSlashActive={slashMatch !== null}
          mentionOptions={mentionOptions}
          slashOptions={slashOptions}
          activeIndex={activeMenuIndex}
          onHoverIndex={setActiveMenuIndex}
          onSelectMention={handleSelectMention}
          onSelectSlash={handleSelectSlash}
        />

        <ComposerDragOverlay isVisible={dragDrop.isDragOver} />

        <input
          ref={fileInputRef}
          type="file"
          multiple
          data-testid={COMPOSER_FILE_INPUT_TEST_ID}
          className="hidden"
          onChange={handleFileInputChange}
        />

        <ComposerErrorBanner message={attachmentError} onDismiss={() => setAttachmentError(null)} />

        <AttachmentAndChipStrip
          attachments={attachments}
          contextChips={activeContextChips}
          isReadOnly={props.isReadOnly}
          onRemoveAttachment={(attachmentId) =>
            setAttachments((current) =>
              current.filter((attachment) => attachment.id !== attachmentId),
            )
          }
          onRemoveChip={handleRemoveChip}
          onPreviewImage={setPreviewImage}
        />

        <textarea
          ref={textareaRef}
          data-testid={COMPOSER_INPUT_TEST_ID}
          aria-label={COMPOSER_ARIA_LABEL}
          disabled={props.isReadOnly}
          value={draftText}
          onFocus={() => setIsFocused(true)}
          onBlur={() => setIsFocused(false)}
          onChange={(event) =>
            updateDraft(
              event.target.value,
              event.target.selectionStart ?? event.target.value.length,
            )
          }
          onClick={(event) => syncCursorFromTextarea(event.currentTarget)}
          onKeyUp={(event) => syncCursorFromTextarea(event.currentTarget)}
          onSelect={(event) => syncCursorFromTextarea(event.currentTarget)}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          rows={rowCount}
          placeholder={props.isReadOnly ? READ_ONLY_PLACEHOLDER : ACTIVE_PLACEHOLDER}
          style={{ maxHeight: MAX_COMPOSER_HEIGHT_PX }}
          className={COMPOSER_TEXTAREA_CLASS}
        />

        <ComposerToolbar
          isReadOnly={props.isReadOnly}
          isSubmitting={props.isSubmitting}
          isStreaming={props.isStreaming}
          isCancelling={props.isCancelling}
          canSend={canSend}
          models={props.models}
          effectiveModelId={props.effectiveModelId}
          onSelectModelId={props.onSelectModelId}
          reasoningEffort={props.reasoningEffort}
          onChangeReasoningEffort={props.onChangeReasoningEffort}
          inboxMode={props.inboxMode ?? DEFAULT_INBOX_MODE}
          onChangeInboxMode={props.onChangeInboxMode}
          tuningSummary={props.tuningSummary}
          activeOverrideCount={props.activeOverrideCount ?? 0}
          onOpenTuning={props.onOpenTuning}
          onTriggerFilePicker={() => fileInputRef.current?.click()}
          onStopStreaming={props.onStopStreaming}
          onSubmit={submitMessage}
        />
      </section>

      <AttachmentPreviewModal previewImage={previewImage} onClose={() => setPreviewImage(null)} />
    </div>
  )
}
