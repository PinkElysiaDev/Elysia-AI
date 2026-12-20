/**
 * Connection endpoint URL and API key pool section inside {@link LlmSourceFormModal}.
 */

import { Eye, EyeOff, Lock, Plus, Trash2 } from 'lucide-react'
import { type JSX, useState } from 'react'
import {
  StudioButton,
  StudioSegmentedControl,
  type StudioSegmentOption,
} from '../../components/ui/index.ts'
import {
  BUILTIN_LLM_PROTOCOL_BY_ID,
  buildRequestPreview,
  DEFAULT_BUILTIN_LLM_PROTOCOL_ID,
  findBuiltinLlmProtocol,
  formatRequestPreviewHint,
} from '../../lib/llm-endpoint-preview.ts'
import { hasConfiguredKeyValue, type KeyStrategy, type LlmSourceApiKeyEntry } from './llm-rpc.ts'

const KEY_STRATEGY_LAYOUT_GROUP_ID = 'llm-source-key-strategy'
const DEFAULT_BASE_URL_PLACEHOLDER =
  BUILTIN_LLM_PROTOCOL_BY_ID[DEFAULT_BUILTIN_LLM_PROTOCOL_ID].baseUrlPlaceholder

const KEY_STRATEGY_OPTIONS: readonly StudioSegmentOption<KeyStrategy>[] = [
  { value: 'priority', label: '按顺序' },
  { value: 'round-robin', label: '轮流' },
  { value: 'random', label: '随机' },
]

/** Editable API key slot inside the multi-key form draft. */
export interface DraftApiKeyItem {
  readonly existingValue?: unknown
  readonly replacementSecret: string
  readonly isReplacing: boolean
  readonly note: string
  readonly enabled: boolean
}

/** Props accepted by {@link SourceConnectionSection}. */
export interface SourceConnectionSectionProps {
  readonly primaryProtocolId: string
  readonly customEndpointPath?: string
  readonly baseUrl: string
  readonly baseUrlError?: string
  readonly sampleModelId: string
  readonly hasExistingPrimaryKey: boolean
  readonly isReplacingPrimaryKey: boolean
  readonly primaryKeyInput: string
  readonly apiKeys: readonly DraftApiKeyItem[]
  readonly keyStrategy: KeyStrategy
  readonly isReadOnly: boolean
  readonly onBaseUrlChange: (value: string) => void
  readonly onStartReplacePrimaryKey: () => void
  readonly onCancelReplacePrimaryKey: () => void
  readonly onPrimaryKeyInputChange: (value: string) => void
  readonly onChangeApiKeys: (next: DraftApiKeyItem[]) => void
  readonly onChangeKeyStrategy: (next: KeyStrategy) => void
}

function ApiKeySecretInput(props: {
  readonly id?: string
  readonly ariaLabel: string
  readonly value: string
  readonly placeholder?: string
  readonly isReadOnly: boolean
  readonly onChange: (value: string) => void
}): JSX.Element {
  const [isVisible, setIsVisible] = useState(false)
  return (
    <div className="relative flex-1 min-w-0 flex items-center">
      <input
        id={props.id}
        type={isVisible ? 'text' : 'password'}
        autoComplete="off"
        aria-label={props.ariaLabel}
        disabled={props.isReadOnly}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
        placeholder={props.placeholder ?? 'sk-...'}
        className="studio-input studio-mono pr-9"
      />
      <StudioButton
        variant="ghost"
        size="xs"
        isIconOnly
        icon={isVisible ? EyeOff : Eye}
        aria-label={isVisible ? '隐藏密钥' : '显示密钥'}
        onClick={() => setIsVisible((prev) => !prev)}
        className="absolute right-1 text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)]"
      />
    </div>
  )
}

function SavedKeyBadge(props: {
  readonly isReadOnly: boolean
  readonly className?: string
  readonly onReplace: () => void
}): JSX.Element {
  return (
    <div
      className={`flex items-center justify-between gap-2 h-8 px-3 rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] text-xs${
        props.className ? ` ${props.className}` : ''
      }`}
    >
      <span className="inline-flex items-center gap-1.5 text-[var(--studio-ink-secondary)]">
        <Lock className="w-3.5 h-3.5 text-[var(--studio-ok)]" />
        已保存密钥
      </span>
      {!props.isReadOnly && (
        <StudioButton variant="ghost" size="xs" onClick={props.onReplace}>
          更换
        </StudioButton>
      )}
    </div>
  )
}

/**
 * Build initial {@link DraftApiKeyItem} entries from persisted `source.apiKeys`.
 */
export function toDraftApiKeys(
  entries: readonly LlmSourceApiKeyEntry[] | undefined,
): DraftApiKeyItem[] {
  if (!entries || entries.length === 0) return []
  return entries.map((entry) => ({
    existingValue: entry.key,
    replacementSecret: '',
    isReplacing: !hasConfiguredKeyValue(entry.key),
    note: entry.note ?? '',
    enabled: entry.enabled !== false,
  }))
}

/**
 * Endpoint URL with live request preview, primary API Key, and optional multi-key rotation pool.
 */
export function SourceConnectionSection(props: SourceConnectionSectionProps): JSX.Element {
  const [isPoolExpanded, setIsPoolExpanded] = useState(() => props.apiKeys.length > 0)
  const builtinMeta = findBuiltinLlmProtocol(props.primaryProtocolId)
  const baseUrlPlaceholder = builtinMeta?.baseUrlPlaceholder ?? DEFAULT_BASE_URL_PLACEHOLDER
  const preview = buildRequestPreview(
    props.primaryProtocolId,
    props.baseUrl,
    props.sampleModelId,
    props.customEndpointPath,
  )

  const addPoolKey = (): void => {
    setIsPoolExpanded(true)
    props.onChangeApiKeys([
      ...props.apiKeys,
      { replacementSecret: '', isReplacing: true, note: '', enabled: true },
    ])
  }

  const updatePoolKey = (index: number, patch: Partial<DraftApiKeyItem>): void => {
    props.onChangeApiKeys(
      props.apiKeys.map((item, idx) => (idx === index ? { ...item, ...patch } : item)),
    )
  }

  const removePoolKey = (index: number): void => {
    props.onChangeApiKeys(props.apiKeys.filter((_, idx) => idx !== index))
  }

  return (
    <section className="space-y-3.5 pt-4 studio-hairline-t">
      <h3 className="studio-overline">连接</h3>

      <div className="space-y-1.5">
        <label
          htmlFor="llm-source-base-url"
          className="block text-xs font-medium text-[var(--studio-ink-secondary)]"
        >
          接口地址
        </label>
        <input
          id="llm-source-base-url"
          type="url"
          required
          disabled={props.isReadOnly}
          value={props.baseUrl}
          onChange={(event) => props.onBaseUrlChange(event.target.value)}
          placeholder={baseUrlPlaceholder}
          className="studio-input studio-mono"
        />
        {preview !== null && (
          <p className="text-[11px] leading-relaxed text-[var(--studio-ink-muted)] break-all">
            <span className="studio-mono text-[var(--studio-ink-secondary)]">
              POST {preview.previewUrl}
            </span>
            <span className="text-[var(--studio-ink-faint)]">
              {formatRequestPreviewHint(preview.isVerbatim)}
            </span>
          </p>
        )}
        {props.baseUrlError !== undefined && (
          <p role="alert" className="text-[11px] text-[var(--studio-danger)]">
            {props.baseUrlError}
          </p>
        )}
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor="llm-source-api-key"
            className="block text-xs font-medium text-[var(--studio-ink-secondary)]"
          >
            API Key
          </label>
          {!props.isReadOnly && (
            <StudioButton variant="ghost" size="xs" icon={Plus} onClick={addPoolKey}>
              添加更多密钥
            </StudioButton>
          )}
        </div>

        {props.hasExistingPrimaryKey && !props.isReplacingPrimaryKey ? (
          <SavedKeyBadge isReadOnly={props.isReadOnly} onReplace={props.onStartReplacePrimaryKey} />
        ) : (
          <div className="flex items-center gap-2">
            <ApiKeySecretInput
              id="llm-source-api-key"
              ariaLabel="API Key"
              value={props.primaryKeyInput}
              placeholder="sk-...（本地服务可留空）"
              isReadOnly={props.isReadOnly}
              onChange={props.onPrimaryKeyInputChange}
            />
            {props.hasExistingPrimaryKey && (
              <StudioButton variant="ghost" size="sm" onClick={props.onCancelReplacePrimaryKey}>
                保持原密钥
              </StudioButton>
            )}
          </div>
        )}
      </div>

      {(isPoolExpanded || props.apiKeys.length > 0) && (
        <div className="space-y-2.5 pt-1">
          {props.apiKeys.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-[var(--studio-ink-secondary)]">轮换方式</span>
              <StudioSegmentedControl
                options={KEY_STRATEGY_OPTIONS}
                value={props.keyStrategy}
                onChange={props.onChangeKeyStrategy}
                layoutGroupId={KEY_STRATEGY_LAYOUT_GROUP_ID}
                ariaLabel="密钥轮换方式"
                size="sm"
              />
            </div>
          )}

          {props.apiKeys.map((item, index) => (
            <div key={String(index)} className="flex flex-wrap items-center gap-2">
              {hasConfiguredKeyValue(item.existingValue) && !item.isReplacing ? (
                <SavedKeyBadge
                  isReadOnly={props.isReadOnly}
                  className="flex-1 min-w-44"
                  onReplace={() => updatePoolKey(index, { isReplacing: true })}
                />
              ) : (
                <ApiKeySecretInput
                  ariaLabel={`备用密钥 ${String(index + 1)}`}
                  value={item.replacementSecret}
                  isReadOnly={props.isReadOnly}
                  onChange={(value) => updatePoolKey(index, { replacementSecret: value })}
                />
              )}
              <input
                type="text"
                aria-label={`密钥备注 ${String(index + 1)}`}
                disabled={props.isReadOnly}
                value={item.note}
                onChange={(event) => updatePoolKey(index, { note: event.target.value })}
                placeholder="备注（可选）"
                className="studio-input w-36"
              />
              <StudioButton
                variant="danger-ghost"
                size="sm"
                isIconOnly
                icon={Trash2}
                aria-label={`删除密钥 ${String(index + 1)}`}
                disabled={props.isReadOnly}
                onClick={() => removePoolKey(index)}
              />
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
