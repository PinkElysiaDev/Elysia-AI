/**
 * Shared HTTP request preview block displaying resolved method, URL, redacted
 * headers table, formatted request body, and diagnostic notes.
 */

import type { JSX } from 'react'
import {
  StudioTable,
  StudioTableBody,
  StudioTableCell,
  StudioTableRow,
} from '../../components/ui/index.ts'
import type { PreviewWireOutput } from './llm-rpc.ts'

const HEADER_CELL_BASE_CLASS = 'px-2 py-1.5 studio-mono text-[11px]'

/** Props accepted by {@link WirePreviewPanel}. */
export interface WirePreviewPanelProps {
  readonly preview: PreviewWireOutput
}

/**
 * Render the result returned by `llmSource/previewWire`.
 */
export function WirePreviewPanel(props: WirePreviewPanelProps): JSX.Element {
  const { preview } = props
  const headerEntries = Object.entries(preview.headers)

  return (
    <div
      data-testid="llm-wire-preview-panel"
      className="space-y-3 rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] p-3 text-xs"
    >
      <div className="flex flex-wrap items-baseline gap-2 break-all">
        <span className="px-1.5 py-0.5 rounded-[var(--studio-radius-xs)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] studio-mono text-[11px] font-semibold">
          {preview.method}
        </span>
        <span className="studio-mono text-[11px] text-[var(--studio-ink-primary)]">
          {preview.resolvedUrl}
        </span>
      </div>

      {headerEntries.length > 0 && (
        <div className="space-y-1">
          <div className="studio-overline">请求头</div>
          <StudioTable className="text-[11px]">
            <StudioTableBody>
              {headerEntries.map(([name, value]) => (
                <StudioTableRow key={name}>
                  <StudioTableCell
                    className={`${HEADER_CELL_BASE_CLASS} text-[var(--studio-ink-secondary)] whitespace-nowrap`}
                  >
                    {name}
                  </StudioTableCell>
                  <StudioTableCell
                    className={`${HEADER_CELL_BASE_CLASS} text-[var(--studio-ink-muted)] break-all`}
                  >
                    {value}
                  </StudioTableCell>
                </StudioTableRow>
              ))}
            </StudioTableBody>
          </StudioTable>
        </div>
      )}

      <div className="space-y-1">
        <div className="studio-overline">请求体</div>
        <pre className="max-h-48 overflow-auto rounded-[var(--studio-radius-xs)] bg-[var(--studio-surface)] p-2.5 studio-mono text-[11px] leading-5 text-[var(--studio-ink-primary)]">
          {preview.wireBodyJson}
        </pre>
      </div>

      {preview.diagnostics.length > 0 && (
        <ul className="space-y-0.5 text-[11px] text-[var(--studio-ink-muted)] list-disc pl-4">
          {preview.diagnostics.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
    </div>
  )
}
