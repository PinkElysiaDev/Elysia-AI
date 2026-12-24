/**
 * Per-protocol nested API Keys sublist with Vault-safe replacement,
 * sibling-protocol key reuse picker, priority reordering, and enable switches.
 */

import { ArrowDown, ArrowUp, Copy, Eye, EyeOff, Lock, Plus, Trash2 } from 'lucide-react'
import { type JSX, useState } from 'react'
import { StudioButton, StudioInput, StudioSelect, StudioSwitch } from '../../components/ui/index.ts'
import {
  type DraftProtocolKeyItem,
  extractSecretRefLabel,
  generateShortUid,
  hasConfiguredKeyValue,
} from './llm-rpc.ts'

const REUSE_PICKER_EMPTY_VALUE = ''

/** Donor protocol entry exposed to the `复用其他协议 Key` picker. */
export interface SiblingProtocolKeyDonor {
  readonly rowId: string
  readonly label: string
  readonly keys: readonly DraftProtocolKeyItem[]
}

/** Props accepted by {@link ProtocolApiKeysSublist}. */
export interface ProtocolApiKeysSublistProps {
  readonly protocolLabel: string
  readonly protocolIndex: number
  readonly keys: readonly DraftProtocolKeyItem[]
  readonly hasAnyKeyAcrossProtocols: boolean
  readonly siblingDonors: readonly SiblingProtocolKeyDonor[]
  readonly isReadOnly: boolean
  readonly onAddKey: () => void
  readonly onCopyKeysFromDonor: (donorRowId: string) => void
  readonly onUpdateKey: (keyIndex: number, patch: Partial<DraftProtocolKeyItem>) => void
  readonly onMoveKey: (keyIndex: number, delta: -1 | 1) => void
  readonly onRemoveKey: (keyIndex: number) => void
}

function ApiKeySecretInput(props: {
  readonly ariaLabel: string
  readonly value: string
  readonly placeholder: string
  readonly isReadOnly: boolean
  readonly onChange: (value: string) => void
}): JSX.Element {
  const [isVisible, setIsVisible] = useState(false)
  return (
    <StudioInput
      size="sm"
      isMono
      type={isVisible ? 'text' : 'password'}
      autoComplete="off"
      aria-label={props.ariaLabel}
      disabled={props.isReadOnly}
      value={props.value}
      placeholder={props.placeholder}
      onChange={(event) => props.onChange(event.target.value)}
      wrapperClassName="flex-1 min-w-44"
      trailing={
        <StudioButton
          variant="ghost"
          size="xs"
          isIconOnly
          icon={isVisible ? EyeOff : Eye}
          aria-label={isVisible ? '隐藏密钥' : '显示密钥'}
          onClick={() => setIsVisible((prev) => !prev)}
          className="text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)]"
        />
      }
    />
  )
}

function SavedSecretBadge(props: {
  readonly secretRef: string | null
  readonly isReadOnly: boolean
  readonly onReplace: () => void
}): JSX.Element {
  const badgeText = props.secretRef !== null ? `已存入密钥库 (${props.secretRef})` : '已保存密钥'
  return (
    <div className="flex flex-1 min-w-44 items-center justify-between gap-2 h-8 px-3 rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] text-xs">
      <span className="inline-flex items-center gap-1.5 text-[var(--studio-ink-secondary)] min-w-0 truncate">
        <Lock className="w-3.5 h-3.5 shrink-0 text-[var(--studio-ok)]" />
        <span className="truncate studio-mono text-[11px]" title={badgeText}>
          {badgeText}
        </span>
      </span>
      {!props.isReadOnly && (
        <StudioButton variant="ghost" size="xs" onClick={props.onReplace}>
          更换
        </StudioButton>
      )}
    </div>
  )
}

function ReuseKeyPicker(props: {
  readonly donors: readonly SiblingProtocolKeyDonor[]
  readonly isReadOnly: boolean
  readonly onPickDonor: (donorRowId: string) => void
}): JSX.Element | null {
  if (props.donors.length === 0 || props.isReadOnly) return null
  const [singleDonor] = props.donors
  if (props.donors.length === 1 && singleDonor !== undefined) {
    return (
      <StudioButton
        variant="ghost"
        size="xs"
        icon={Copy}
        onClick={() => props.onPickDonor(singleDonor.rowId)}
      >
        复用其他协议 Key
      </StudioButton>
    )
  }
  return (
    <StudioSelect
      size="xs"
      aria-label="复用其他协议 Key"
      value={REUSE_PICKER_EMPTY_VALUE}
      onChange={(event) => {
        const selected = event.target.value
        if (selected.length > 0) props.onPickDonor(selected)
      }}
      wrapperClassName="w-40"
    >
      <option value={REUSE_PICKER_EMPTY_VALUE}>复用其他协议 Key</option>
      {props.donors.map((donor) => (
        <option key={donor.rowId} value={donor.rowId}>
          {donor.label}（{String(donor.keys.length)}）
        </option>
      ))}
    </StudioSelect>
  )
}

function ProtocolApiKeyRow(props: {
  readonly protocolLabel: string
  readonly protocolNumber: string
  readonly keyDraft: DraftProtocolKeyItem
  readonly keyIndex: number
  readonly totalKeyCount: number
  readonly isReadOnly: boolean
  readonly onUpdate: (patch: Partial<DraftProtocolKeyItem>) => void
  readonly onMove: (delta: -1 | 1) => void
  readonly onRemove: () => void
}): JSX.Element {
  const { keyDraft, keyIndex, protocolNumber } = props
  const keyNumber = String(keyIndex + 1)
  const isSaved = hasConfiguredKeyValue(keyDraft.existingValue) && !keyDraft.isReplacing
  const secretRef = extractSecretRefLabel(keyDraft.existingValue)

  return (
    <div className="flex flex-wrap items-center gap-2 py-1">
      <span className="w-4 shrink-0 text-center studio-mono text-[11px] text-[var(--studio-ink-faint)]">
        {keyNumber}
      </span>

      {isSaved ? (
        <SavedSecretBadge
          secretRef={secretRef}
          isReadOnly={props.isReadOnly}
          onReplace={() =>
            props.onUpdate({
              isReplacing: true,
              replacementSecret: '',
              // Always allocate a fresh Vault UID so shared sibling refs are never mutated.
              vaultUid: generateShortUid(),
            })
          }
        />
      ) : (
        <ApiKeySecretInput
          ariaLabel={`${props.protocolLabel} API Key ${keyNumber}`}
          value={keyDraft.replacementSecret}
          placeholder={`sk-${keyNumber}...`}
          isReadOnly={props.isReadOnly}
          onChange={(value) => props.onUpdate({ replacementSecret: value })}
        />
      )}

      <StudioInput
        size="sm"
        aria-label={`协议 ${protocolNumber} 密钥备注 ${keyNumber}`}
        disabled={props.isReadOnly}
        value={keyDraft.note}
        onChange={(event) => props.onUpdate({ note: event.target.value })}
        placeholder="备注"
        className="w-28 shrink-0"
      />

      <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] text-[var(--studio-ink-muted)]">
        启用
        <StudioSwitch
          size="sm"
          isChecked={keyDraft.enabled}
          ariaLabel={`启用协议 ${protocolNumber} 密钥 ${keyNumber}`}
          disabled={props.isReadOnly}
          onCheckedChange={(isEnabled) => props.onUpdate({ enabled: isEnabled })}
        />
      </span>

      <div className="flex shrink-0 items-center gap-0.5">
        <StudioButton
          variant="ghost"
          size="xs"
          isIconOnly
          icon={ArrowUp}
          aria-label={`上移协议 ${protocolNumber} 密钥 ${keyNumber}`}
          title="上移"
          disabled={props.isReadOnly || keyIndex === 0}
          onClick={() => props.onMove(-1)}
        />
        <StudioButton
          variant="ghost"
          size="xs"
          isIconOnly
          icon={ArrowDown}
          aria-label={`下移协议 ${protocolNumber} 密钥 ${keyNumber}`}
          title="下移"
          disabled={props.isReadOnly || keyIndex === props.totalKeyCount - 1}
          onClick={() => props.onMove(1)}
        />
        <StudioButton
          variant="danger-ghost"
          size="xs"
          isIconOnly
          icon={Trash2}
          aria-label={`删除协议 ${protocolNumber} 密钥 ${keyNumber}`}
          title="删除"
          disabled={props.isReadOnly}
          onClick={props.onRemove}
        />
      </div>
    </div>
  )
}

/**
 * Nested per-protocol API key list with count badge, sibling reuse, and Vault-safe replacement.
 */
export function ProtocolApiKeysSublist(props: ProtocolApiKeysSublistProps): JSX.Element {
  const protocolNumber = String(props.protocolIndex + 1)
  const emptyHint = props.hasAnyKeyAcrossProtocols
    ? '未配置 Key（此协议暂不参与调度）'
    : '留空 = 无鉴权（本地模型服务适用）'

  return (
    <div className="ml-2.5 pl-3.5 border-l border-[var(--studio-hairline)] space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[11px] font-medium text-[var(--studio-ink-secondary)]">API Keys</span>
        <span className="inline-flex items-center h-4 px-1.5 rounded-[var(--studio-radius-xs)] bg-[var(--studio-surface-subtle)] border border-[var(--studio-hairline)] text-[10px] tabular-nums text-[var(--studio-ink-muted)]">
          {String(props.keys.length)}
        </span>
        {props.keys.length === 0 && (
          <span className="text-[11px] text-[var(--studio-ink-faint)]">{emptyHint}</span>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <ReuseKeyPicker
            donors={props.siblingDonors}
            isReadOnly={props.isReadOnly}
            onPickDonor={props.onCopyKeysFromDonor}
          />
          {!props.isReadOnly && (
            <StudioButton variant="secondary" size="xs" icon={Plus} onClick={props.onAddKey}>
              添加 Key
            </StudioButton>
          )}
        </div>
      </div>

      {props.keys.length > 0 && (
        <div className="space-y-1.5">
          {props.keys.map((keyDraft, keyIndex) => (
            <ProtocolApiKeyRow
              key={keyDraft.rowId}
              protocolLabel={props.protocolLabel}
              protocolNumber={protocolNumber}
              keyDraft={keyDraft}
              keyIndex={keyIndex}
              totalKeyCount={props.keys.length}
              isReadOnly={props.isReadOnly}
              onUpdate={(patch) => props.onUpdateKey(keyIndex, patch)}
              onMove={(delta) => props.onMoveKey(keyIndex, delta)}
              onRemove={() => props.onRemoveKey(keyIndex)}
            />
          ))}
        </div>
      )}
    </div>
  )
}
