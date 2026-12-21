/**
 * Multi-tab JSON package editor (`协议定义` / `映射规则` / `完整 JSON`) inside {@link LlmProtocolEditorModal}.
 */

import type { JSX, KeyboardEvent } from 'react'
import { type StudioTabItem, StudioTabStrip } from '../../components/ui/index.ts'

/** Sub-tab identifier inside the full protocol package editor. */
export type ProtocolPackageTab = 'spec' | 'mapping' | 'full'

const PACKAGE_TABS: readonly StudioTabItem[] = [
  { id: 'spec', label: '协议定义' },
  { id: 'mapping', label: '映射规则' },
  { id: 'full', label: '完整 JSON' },
]

const PACKAGE_EDITOR_LAYOUT_GROUP = 'protocol-editor'
const TAB_SPACES = '  '
const EDITOR_ROWS = 16

/** Props accepted by {@link ProtocolPackageEditor}. */
export interface ProtocolPackageEditorProps {
  readonly activeTab: ProtocolPackageTab
  readonly text: string
  readonly syntaxError: string | null
  readonly isReadOnly: boolean
  readonly onSelectTab: (tab: ProtocolPackageTab) => void
  readonly onChangeText: (nextText: string) => void
}

/**
 * Monospace JSON editor with line-number gutter, two-space Tab indentation, and live
 * syntax diagnostics underneath.
 */
export function ProtocolPackageEditor(props: ProtocolPackageEditorProps): JSX.Element {
  const lineCount = Math.max(EDITOR_ROWS, props.text.split('\n').length)
  const lineNumbers = Array.from({ length: lineCount }, (_, index) => index + 1)

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Tab' || props.isReadOnly) return
    event.preventDefault()
    const target = event.currentTarget
    const start = target.selectionStart
    const end = target.selectionEnd
    const nextValue = `${props.text.slice(0, start)}${TAB_SPACES}${props.text.slice(end)}`
    const nextCursorOffset = start + TAB_SPACES.length
    props.onChangeText(nextValue)
    window.requestAnimationFrame(() => {
      target.selectionStart = nextCursorOffset
      target.selectionEnd = nextCursorOffset
    })
  }

  return (
    <div className="space-y-2">
      <StudioTabStrip
        items={PACKAGE_TABS}
        activeId={props.activeTab}
        onSelect={(tabId) => props.onSelectTab(tabId as ProtocolPackageTab)}
        layoutGroupId={PACKAGE_EDITOR_LAYOUT_GROUP}
        ariaLabel="协议包编辑视图"
        testId="protocol-package-tabs"
      />

      <div className="flex max-h-80 overflow-hidden rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline-strong)] bg-[var(--studio-surface)] focus-within:border-[var(--studio-ink-muted)]">
        <div
          aria-hidden
          className="select-none py-2.5 px-2.5 text-right studio-mono text-[11px] leading-5 text-[var(--studio-ink-faint)] bg-[var(--studio-surface-subtle)] studio-hairline-r overflow-hidden"
        >
          {lineNumbers.map((line) => (
            <div key={line}>{line}</div>
          ))}
        </div>
        <textarea
          aria-label="协议 JSON 内容"
          rows={EDITOR_ROWS}
          spellCheck={false}
          disabled={props.isReadOnly}
          value={props.text}
          onKeyDown={handleKeyDown}
          onChange={(event) => props.onChangeText(event.target.value)}
          className="flex-1 min-w-0 p-2.5 bg-transparent studio-mono text-[11px] leading-5 text-[var(--studio-ink-primary)] resize-none outline-none focus:outline-none focus:shadow-none overflow-y-auto"
        />
      </div>

      {props.syntaxError !== null && (
        <p role="alert" className="text-[11px] text-[var(--studio-danger)]">
          JSON 语法错误：{props.syntaxError}
        </p>
      )}
    </div>
  )
}
