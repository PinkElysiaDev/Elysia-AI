/**
 * Collapsible advanced request overrides and HTTP preview section inside {@link LlmSourceFormModal}.
 */

import { useMutation } from '@tanstack/react-query'
import { ChevronDown, Eye, Plus, Trash2 } from 'lucide-react'
import { type JSX, useState } from 'react'
import {
  StudioButton,
  StudioCheckbox,
  StudioCollapse,
  StudioInput,
} from '../../components/ui/index.ts'
import { DEFAULT_PREVIEW_MODEL_ID } from '../../lib/llm-endpoint-preview.ts'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import {
  callPreviewWire,
  formatLlmErrorMessage,
  type PreviewWireOutput,
  summarizeWireOverrides,
  type WireOverrideConfig,
} from './llm-rpc.ts'
import { WirePreviewPanel } from './WirePreviewPanel.tsx'

const PREVIEW_ERROR_FALLBACK = '请检查接口地址与协议'

/** Single editable key-value pair row inside {@link SourceWireOverridesSection}. */
export interface KeyValueDraftRow {
  readonly key: string
  readonly value: string
}

/** Editable form state backing {@link WireOverrideConfig} overrides. */
export interface WireOverridesDraft {
  readonly headers: readonly KeyValueDraftRow[]
  readonly query: readonly KeyValueDraftRow[]
  readonly setBody: readonly KeyValueDraftRow[]
  readonly removeBody: readonly string[]
  readonly allowUnmodeledWireFields: boolean
}

function recordToDraftRows(
  record: Readonly<Record<string, unknown>> | undefined,
): KeyValueDraftRow[] {
  if (!record) return []
  return Object.entries(record).map(([key, value]) => ({
    key,
    value: typeof value === 'string' ? value : JSON.stringify(value),
  }))
}

function parseJsonOrString(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ''
  try {
    return JSON.parse(trimmed)
  } catch {
    return raw
  }
}

/**
 * Convert persisted {@link WireOverrideConfig} into editable form rows.
 */
export function toWireOverridesDraft(
  overrides: WireOverrideConfig | undefined,
): WireOverridesDraft {
  return {
    headers: recordToDraftRows(overrides?.headers),
    query: recordToDraftRows(overrides?.query),
    setBody: recordToDraftRows(overrides?.setBody),
    removeBody: overrides?.removeBody ? [...overrides.removeBody] : [],
    allowUnmodeledWireFields: overrides?.allowUnmodeledWireFields ?? true,
  }
}

function draftRowsToRecord<TValue>(
  rows: readonly KeyValueDraftRow[],
  mapValue: (rawValue: string) => TValue,
): Record<string, TValue> {
  const result: Record<string, TValue> = {}
  for (const row of rows) {
    const trimmedKey = row.key.trim()
    if (trimmedKey.length > 0) result[trimmedKey] = mapValue(row.value)
  }
  return result
}

/**
 * Convert editable {@link WireOverridesDraft} back to {@link WireOverrideConfig},
 * returning `undefined` when no overrides are configured.
 */
export function buildWireOverridesFromDraft(
  draft: WireOverridesDraft,
  preservedTransformExpr?: unknown,
): WireOverrideConfig | undefined {
  const headers = draftRowsToRecord(draft.headers, (value) => value)
  const query = draftRowsToRecord(draft.query, (value) => value)
  const setBody = draftRowsToRecord(draft.setBody, parseJsonOrString)
  const removeBody = draft.removeBody.map((item) => item.trim()).filter((item) => item.length > 0)
  const hasHeaders = Object.keys(headers).length > 0
  const hasQuery = Object.keys(query).length > 0
  const hasSetBody = Object.keys(setBody).length > 0
  const hasRemoveBody = removeBody.length > 0
  const isDisallowingUnmodeled = !draft.allowUnmodeledWireFields
  const hasTransformExpr = preservedTransformExpr !== undefined
  if (
    !hasHeaders &&
    !hasQuery &&
    !hasSetBody &&
    !hasRemoveBody &&
    !isDisallowingUnmodeled &&
    !hasTransformExpr
  ) {
    return undefined
  }

  return {
    ...(hasHeaders ? { headers } : {}),
    ...(hasQuery ? { query } : {}),
    ...(hasSetBody ? { setBody } : {}),
    ...(hasRemoveBody ? { removeBody } : {}),
    ...(isDisallowingUnmodeled ? { allowUnmodeledWireFields: false } : {}),
    ...(hasTransformExpr ? { transformExpr: preservedTransformExpr } : {}),
  }
}

function KeyValueListEditor(props: {
  readonly title: string
  readonly addLabel: string
  readonly keyPlaceholder: string
  readonly valuePlaceholder: string
  readonly rows: readonly KeyValueDraftRow[]
  readonly isReadOnly: boolean
  readonly onChange: (next: KeyValueDraftRow[]) => void
}): JSX.Element {
  const updateRow = (index: number, patch: Partial<KeyValueDraftRow>): void => {
    props.onChange(props.rows.map((row, idx) => (idx === index ? { ...row, ...patch } : row)))
  }
  const removeRow = (index: number): void => {
    props.onChange(props.rows.filter((_, idx) => idx !== index))
  }
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-[var(--studio-ink-secondary)]">
          {props.title}
        </span>
        {!props.isReadOnly && (
          <StudioButton
            variant="ghost"
            size="xs"
            icon={Plus}
            onClick={() => props.onChange([...props.rows, { key: '', value: '' }])}
          >
            {props.addLabel}
          </StudioButton>
        )}
      </div>
      {props.rows.map((row, index) => (
        <div key={String(index)} className="flex items-center gap-2">
          <StudioInput
            size="sm"
            isMono
            aria-label={`${props.title} 键 ${String(index + 1)}`}
            disabled={props.isReadOnly}
            value={row.key}
            onChange={(event) => updateRow(index, { key: event.target.value })}
            placeholder={props.keyPlaceholder}
            className="w-44 shrink-0"
          />
          <StudioInput
            size="sm"
            isMono
            aria-label={`${props.title} 值 ${String(index + 1)}`}
            disabled={props.isReadOnly}
            value={row.value}
            onChange={(event) => updateRow(index, { value: event.target.value })}
            placeholder={props.valuePlaceholder}
            className="flex-1 min-w-0"
          />
          {!props.isReadOnly && (
            <StudioButton
              variant="danger-ghost"
              size="sm"
              isIconOnly
              icon={Trash2}
              aria-label={`删除 ${props.title} ${String(index + 1)}`}
              onClick={() => removeRow(index)}
            />
          )}
        </div>
      ))}
    </div>
  )
}

function RemoveBodyPathList(props: {
  readonly paths: readonly string[]
  readonly isReadOnly: boolean
  readonly onChange: (next: string[]) => void
}): JSX.Element {
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-[var(--studio-ink-secondary)]">
          删除请求体字段
        </span>
        {!props.isReadOnly && (
          <StudioButton
            variant="ghost"
            size="xs"
            icon={Plus}
            onClick={() => props.onChange([...props.paths, ''])}
          >
            添加路径
          </StudioButton>
        )}
      </div>
      {props.paths.map((path, index) => (
        <div key={String(index)} className="flex items-center gap-2">
          <StudioInput
            size="sm"
            isMono
            aria-label={`删除请求体字段 ${String(index + 1)}`}
            disabled={props.isReadOnly}
            value={path}
            onChange={(event) =>
              props.onChange(
                props.paths.map((item, idx) => (idx === index ? event.target.value : item)),
              )
            }
            placeholder="/max_tokens"
            className="flex-1 min-w-0"
          />
          {!props.isReadOnly && (
            <StudioButton
              variant="danger-ghost"
              size="sm"
              isIconOnly
              icon={Trash2}
              aria-label={`删除字段路径 ${String(index + 1)}`}
              onClick={() => props.onChange(props.paths.filter((_, idx) => idx !== index))}
            />
          )}
        </div>
      ))}
    </div>
  )
}

/** Props accepted by {@link SourceWireOverridesSection}. */
export interface SourceWireOverridesSectionProps {
  readonly rpcClient: ControlPlaneRpcClient
  readonly draft: WireOverridesDraft
  readonly preservedTransformExpr?: unknown
  readonly protocolId: string
  readonly effectiveBaseUrl: string
  readonly sampleModelId: string
  readonly customProtocols: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  readonly isReadOnly: boolean
  readonly isEmbedded?: boolean
  readonly onChange: (next: WireOverridesDraft) => void
}

function WireOverridesEditorBody(props: {
  readonly draft: WireOverridesDraft
  readonly isReadOnly: boolean
  readonly canPreview: boolean
  readonly isPreviewPending: boolean
  readonly previewError: Error | null
  readonly previewData: PreviewWireOutput | undefined
  readonly onChange: (next: WireOverridesDraft) => void
  readonly onPreview: () => void
}): JSX.Element {
  return (
    <div className="space-y-4 pt-1">
      <KeyValueListEditor
        title="附加请求头"
        addLabel="添加请求头"
        keyPlaceholder="X-Custom-Header"
        valuePlaceholder="value"
        rows={props.draft.headers}
        isReadOnly={props.isReadOnly}
        onChange={(headers) => props.onChange({ ...props.draft, headers })}
      />

      <KeyValueListEditor
        title="附加查询参数"
        addLabel="添加参数"
        keyPlaceholder="api-version"
        valuePlaceholder="2025-01-01"
        rows={props.draft.query}
        isReadOnly={props.isReadOnly}
        onChange={(query) => props.onChange({ ...props.draft, query })}
      />

      <KeyValueListEditor
        title="覆盖请求体字段"
        addLabel="添加覆盖"
        keyPlaceholder="/temperature"
        valuePlaceholder="0.7"
        rows={props.draft.setBody}
        isReadOnly={props.isReadOnly}
        onChange={(setBody) => props.onChange({ ...props.draft, setBody })}
      />

      <RemoveBodyPathList
        paths={props.draft.removeBody}
        isReadOnly={props.isReadOnly}
        onChange={(removeBody) => props.onChange({ ...props.draft, removeBody })}
      />

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <StudioCheckbox
          disabled={props.isReadOnly}
          isChecked={props.draft.allowUnmodeledWireFields}
          onCheckedChange={(isAllowed) =>
            props.onChange({
              ...props.draft,
              allowUnmodeledWireFields: isAllowed,
            })
          }
          label={
            <span className="text-xs font-normal text-[var(--studio-ink-secondary)]">
              允许发送协议未定义的字段
            </span>
          }
        />

        <StudioButton
          variant="secondary"
          size="sm"
          icon={Eye}
          isLoading={props.isPreviewPending}
          disabled={!props.canPreview}
          onClick={props.onPreview}
        >
          预览请求
        </StudioButton>
      </div>

      {props.previewError !== null && (
        <p role="alert" className="text-xs text-[var(--studio-danger)]">
          预览失败：{formatLlmErrorMessage(props.previewError, PREVIEW_ERROR_FALLBACK)}
        </p>
      )}

      {props.previewData !== undefined && <WirePreviewPanel preview={props.previewData} />}
    </div>
  )
}

/**
 * Collapsible advanced HTTP request customization editor + live `llmSource/previewWire` panel.
 */
export function SourceWireOverridesSection(props: SourceWireOverridesSectionProps): JSX.Element {
  const [isOpen, setIsOpen] = useState(Boolean(props.isEmbedded))
  const compiledOverrides = buildWireOverridesFromDraft(props.draft, props.preservedTransformExpr)
  const overrideCount = summarizeWireOverrides(compiledOverrides).total

  const previewMutation = useMutation({
    mutationFn: () =>
      callPreviewWire(props.rpcClient, {
        protocolId: props.protocolId,
        baseUrl: props.effectiveBaseUrl.trim(),
        model: props.sampleModelId.trim() || DEFAULT_PREVIEW_MODEL_ID,
        wireOverrides: compiledOverrides,
        customProtocols: props.customProtocols,
      }),
  })

  const canPreview = props.effectiveBaseUrl.trim().length > 0 && !previewMutation.isPending
  const editorBody = (
    <WireOverridesEditorBody
      draft={props.draft}
      isReadOnly={props.isReadOnly}
      canPreview={canPreview}
      isPreviewPending={previewMutation.isPending}
      previewError={previewMutation.error}
      previewData={previewMutation.data}
      onChange={props.onChange}
      onPreview={() => previewMutation.mutate()}
    />
  )

  if (props.isEmbedded) {
    return (
      <div className="rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] p-3 space-y-2">
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-medium text-[var(--studio-ink-secondary)]">
            协议请求微调
          </span>
          {overrideCount > 0 && (
            <span className="px-1.5 py-0.5 rounded-[var(--studio-radius-xs)] bg-[var(--studio-surface-raised)] border border-[var(--studio-hairline)] text-[10px] tabular-nums text-[var(--studio-ink-secondary)]">
              {overrideCount} 项
            </span>
          )}
        </div>
        {editorBody}
      </div>
    )
  }

  return (
    <section className="pt-4 studio-hairline-t space-y-3">
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setIsOpen((prev) => !prev)}
        className="w-full flex items-center justify-between gap-2 py-1 text-left cursor-pointer group"
      >
        <div className="flex items-center gap-2">
          <ChevronDown
            className={`w-3.5 h-3.5 text-[var(--studio-ink-muted)] transition-transform ${
              isOpen ? 'rotate-180' : ''
            }`}
          />
          <span className="studio-overline group-hover:text-[var(--studio-ink-secondary)]">
            高级请求调整
          </span>
          {overrideCount > 0 && (
            <span className="px-1.5 py-0.5 rounded-[var(--studio-radius-xs)] bg-[var(--studio-surface-subtle)] border border-[var(--studio-hairline)] text-[10px] tabular-nums text-[var(--studio-ink-secondary)]">
              {overrideCount} 项
            </span>
          )}
        </div>
      </button>

      <StudioCollapse isOpen={isOpen}>{editorBody}</StudioCollapse>
    </section>
  )
}
