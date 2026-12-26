import { Check, Copy, FileJson } from 'lucide-react'
import { type JSX, useEffect, useState } from 'react'
import type { StudioInspectorRecord } from '../../lib/store.ts'
import { SlotHost, SlotKind, SlotScope } from '../../slots/index.ts'
import { StudioButton, StudioSlideOver, useStudioToast } from '../ui/index.ts'

const INSPECTOR_SLIDE_OVER_WIDTH_PX = 460
const INSPECTOR_SLIDE_OVER_TEST_ID = 'record-inspector-slide-over'
const JSON_INDENT_SPACES = 2
const COPY_FEEDBACK_DURATION_MS = 1_800
const SLOT_INSPECTOR_PANEL = 'inspector.panel'
const ROOT_SLOT_CONTEXT = { scope: SlotScope.ROOT } as const
const COPY_JSON_LABEL = '复制 JSON'
const COPIED_JSON_LABEL = '已复制'
const COPY_FAILED_MESSAGE = '复制失败，请检查剪贴板权限'
const FIELDS_HEADING = '结构化字段'
const RAW_JSON_HEADING = '原始 JSON'
const EMPTY_FIELDS_LABEL = '暂无可展示的字段'
const NULL_VALUE_LABEL = 'null'
const UNDEFINED_VALUE_LABEL = '—'
const EMPTY_JSON_FALLBACK = '{}'

/** Props accepted by {@link RecordInspectorSlideOver}. */
export interface RecordInspectorSlideOverProps {
  /** Whether the slide-over inspector drawer is currently visible. */
  readonly isOpen: boolean
  /** Structured record selected for contextual inspection. */
  readonly record: StudioInspectorRecord | null
  /** Callback closing the slide-over drawer. */
  readonly onClose: () => void
}

function formatFieldSummaryValue(value: unknown): string {
  if (value === null) return NULL_VALUE_LABEL
  if (value === undefined) return UNDEFINED_VALUE_LABEL
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function serializeRecordFields(fields: Readonly<Record<string, unknown>>): string {
  try {
    return JSON.stringify(fields, null, JSON_INDENT_SPACES)
  } catch {
    return EMPTY_JSON_FALLBACK
  }
}

async function writeTextToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard === undefined) return false
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

function StructuredFieldsGrid(props: {
  readonly fields: Readonly<Record<string, unknown>>
}): JSX.Element {
  const entries = Object.entries(props.fields)
  if (entries.length === 0) {
    return <p className="text-xs text-[var(--studio-ink-muted)]">{EMPTY_FIELDS_LABEL}</p>
  }
  return (
    <dl className="divide-y divide-[var(--studio-hairline)] rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline)] bg-[var(--studio-surface)]/80">
      {entries.map(([key, value]) => (
        <div key={key} className="grid grid-cols-[minmax(96px,32%)_1fr] gap-2 px-3 py-2 text-xs">
          <dt className="studio-mono text-[var(--studio-ink-muted)] break-all">{key}</dt>
          <dd className="studio-mono text-[var(--studio-ink-primary)] break-all whitespace-pre-wrap">
            {formatFieldSummaryValue(value)}
          </dd>
        </div>
      ))}
    </dl>
  )
}

/**
 * Contextual slide-over inspector drawer displaying structured fields, raw JSON copy action,
 * and plugin-contributed `inspector.panel` slot panels when inspecting logs or diagnostic rows.
 *
 * @param props - Visibility state, structured record, and close handler.
 * @returns Contextual inspector slide-over drawer, or `null` when closed.
 */
export function RecordInspectorSlideOver(props: RecordInspectorSlideOverProps): JSX.Element | null {
  const pushToast = useStudioToast()
  const [copiedRecord, setCopiedRecord] = useState<StudioInspectorRecord | null>(null)
  const hasCopiedJson = props.record !== null && copiedRecord === props.record

  useEffect(() => {
    if (!hasCopiedJson) return
    const timerId = window.setTimeout(() => setCopiedRecord(null), COPY_FEEDBACK_DURATION_MS)
    return () => window.clearTimeout(timerId)
  }, [hasCopiedJson])

  if (!props.isOpen || props.record === null) return null

  const currentRecord = props.record
  const formattedJson = serializeRecordFields(currentRecord.fields)

  const handleCopyJson = async (): Promise<void> => {
    const hasCopied = await writeTextToClipboard(formattedJson)
    if (hasCopied) {
      setCopiedRecord(currentRecord)
      return
    }
    pushToast({ tone: 'error', message: COPY_FAILED_MESSAGE })
  }

  return (
    <StudioSlideOver
      isOpen={props.isOpen}
      onClose={props.onClose}
      widthPx={INSPECTOR_SLIDE_OVER_WIDTH_PX}
      testId={INSPECTOR_SLIDE_OVER_TEST_ID}
      icon={FileJson}
      title={currentRecord.title}
      description={currentRecord.subtitle}
      footer={
        <StudioButton
          variant="secondary"
          size="sm"
          icon={hasCopiedJson ? Check : Copy}
          onClick={() => void handleCopyJson()}
        >
          {hasCopiedJson ? COPIED_JSON_LABEL : COPY_JSON_LABEL}
        </StudioButton>
      }
    >
      <div className="space-y-4">
        <section className="space-y-2">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-[var(--studio-ink-muted)]">
            {FIELDS_HEADING}
          </h3>
          <StructuredFieldsGrid fields={currentRecord.fields} />
        </section>

        <section className="space-y-2">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-[var(--studio-ink-muted)]">
            {RAW_JSON_HEADING}
          </h3>
          <pre className="studio-mono p-3 rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-[11px] leading-relaxed overflow-x-auto whitespace-pre-wrap break-all">
            {formattedJson}
          </pre>
        </section>

        <SlotHost
          targetSlot={SLOT_INSPECTOR_PANEL}
          kind={SlotKind.LIST}
          context={ROOT_SLOT_CONTEXT}
        />
      </div>
    </StudioSlideOver>
  )
}
