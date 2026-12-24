/**
 * Per-protocol cards section ("API 协议与专属密钥") matching EAPI `ProtocolSection`:
 * deduplicated protocol picker, per-protocol URL override with live preview,
 * per-protocol wire overrides, reorder/enable/delete controls, and nested API key sublist.
 */

import { ArrowDown, ArrowUp, Link2, Plus, SlidersHorizontal, Trash2 } from 'lucide-react'
import { type JSX, useState } from 'react'
import {
  StudioButton,
  StudioInput,
  StudioSegmentedControl,
  type StudioSegmentOption,
  StudioSelect,
  StudioSwitch,
  useStudioToast,
} from '../../components/ui/index.ts'
import {
  BUILTIN_LLM_PROTOCOLS,
  buildRequestPreview,
  formatLlmProtocolLabel,
  formatRequestPreviewHint,
} from '../../lib/llm-endpoint-preview.ts'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import {
  CUSTOM_PROTOCOL_PREFIX,
  cloneDraftKeyForProtocol,
  createDraftRowId,
  createEmptyDraftKey,
  type DraftProtocolItem,
  type DraftProtocolKeyItem,
  extractCustomProtocolDisplayName,
  extractCustomProtocolPath,
  hasConfiguredKeyValue,
  type ProtocolStrategy,
  resolveCustomProtocolKey,
  summarizeWireOverrides,
} from './llm-rpc.ts'
import { ProtocolApiKeysSublist, type SiblingProtocolKeyDonor } from './ProtocolApiKeysSublist.tsx'
import {
  buildWireOverridesFromDraft,
  SourceWireOverridesSection,
  toWireOverridesDraft,
} from './SourceWireOverridesSection.tsx'
import { useCustomProtocolVerification } from './use-llm-gateway.ts'

const STRATEGY_LAYOUT_GROUP_ID = 'llm-source-protocol-strategy'
const MIN_REQUIRED_PROTOCOLS = 1
const MIN_PROTOCOLS_FOR_STRATEGY = 2
const PROTOCOL_STRATEGY_OPTIONS: readonly StudioSegmentOption<ProtocolStrategy>[] = [
  { value: 'priority', label: '按顺序', hint: '按列表顺序依次尝试协议' },
  { value: 'native-first', label: '优先原生', hint: '优先使用模型自身标记的原生协议' },
]

/** Protocol dropdown option pairing a protocol identifier with its display label. */
export interface SelectableProtocolOption {
  readonly id: string
  readonly label: string
}

/** Props accepted by {@link SourceProtocolsSection}. */
export interface SourceProtocolsSectionProps {
  readonly rpcClient: ControlPlaneRpcClient
  readonly baseUrl: string
  readonly sampleModelId: string
  readonly protocols: readonly DraftProtocolItem[]
  readonly protocolStrategy: ProtocolStrategy
  readonly customProtocols: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  readonly isReadOnly: boolean
  readonly onChangeProtocols: (next: DraftProtocolItem[]) => void
  readonly onChangeStrategy: (next: ProtocolStrategy) => void
}

function buildDeduplicatedOptions(
  currentProtocolId: string,
  allRows: readonly DraftProtocolItem[],
  allOptions: readonly SelectableProtocolOption[],
): SelectableProtocolOption[] {
  const usedByOthers = new Set(
    allRows.filter((row) => row.protocolId !== currentProtocolId).map((row) => row.protocolId),
  )
  const filtered = allOptions.filter(
    (option) => option.id === currentProtocolId || !usedByOthers.has(option.id),
  )
  if (!filtered.some((option) => option.id === currentProtocolId)) {
    filtered.unshift({
      id: currentProtocolId,
      label: `${resolveCustomProtocolKey(currentProtocolId)}（未通过校验）`,
    })
  }
  return filtered
}

function isKeyDraftConfigured(keyDraft: DraftProtocolKeyItem): boolean {
  return keyDraft.isReplacing
    ? keyDraft.replacementSecret.trim().length > 0
    : hasConfiguredKeyValue(keyDraft.existingValue)
}

function moveArrayItem<TItem>(
  items: readonly TItem[],
  index: number,
  delta: -1 | 1,
): TItem[] | null {
  const targetIndex = index + delta
  if (targetIndex < 0 || targetIndex >= items.length) return null
  const next = [...items]
  const currentItem = next[index]
  const targetItem = next[targetIndex]
  if (currentItem === undefined || targetItem === undefined) return null
  next[index] = targetItem
  next[targetIndex] = currentItem
  return next
}

function buildSiblingKeyDonors(
  protocols: readonly DraftProtocolItem[],
  currentIndex: number,
  customProtocols: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): SiblingProtocolKeyDonor[] {
  return protocols
    .filter(
      (other, otherIndex) => otherIndex !== currentIndex && other.keys.some(isKeyDraftConfigured),
    )
    .map((other) => ({
      rowId: other.rowId,
      label: formatLlmProtocolLabel(other.protocolId, customProtocols),
      keys: other.keys.filter(isKeyDraftConfigured),
    }))
}

function ProtocolCardHeader(props: {
  readonly item: DraftProtocolItem
  readonly index: number
  readonly totalCount: number
  readonly options: readonly SelectableProtocolOption[]
  readonly wireOverrideCount: number
  readonly isWireOverrideOpen: boolean
  readonly isReadOnly: boolean
  readonly onUpdate: (patch: Partial<DraftProtocolItem>) => void
  readonly onToggleUrlOverride: () => void
  readonly onToggleWireOverride: () => void
  readonly onMoveProtocol: (delta: -1 | 1) => void
  readonly onRemoveProtocol: () => void
}): JSX.Element {
  const { item, index, wireOverrideCount } = props
  const rowNumber = String(index + 1)

  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="w-5 shrink-0 text-center studio-mono text-xs text-[var(--studio-ink-muted)]">
        {rowNumber}
      </span>

      <StudioSelect
        aria-label={`协议 ${rowNumber}`}
        size="sm"
        disabled={props.isReadOnly}
        value={item.protocolId}
        onChange={(event) => props.onUpdate({ protocolId: event.target.value })}
        wrapperClassName="w-48 sm:w-56 shrink-0"
      >
        {props.options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.label}
          </option>
        ))}
      </StudioSelect>

      <StudioButton
        variant={item.isUrlOverrideOpen ? 'secondary' : 'ghost'}
        size="xs"
        icon={Link2}
        disabled={props.isReadOnly}
        onClick={props.onToggleUrlOverride}
      >
        覆写地址
      </StudioButton>

      <StudioButton
        variant={props.isWireOverrideOpen || wireOverrideCount > 0 ? 'secondary' : 'ghost'}
        size="xs"
        icon={SlidersHorizontal}
        disabled={props.isReadOnly && wireOverrideCount === 0}
        onClick={props.onToggleWireOverride}
      >
        请求微调{wireOverrideCount > 0 ? ` (${String(wireOverrideCount)})` : ''}
      </StudioButton>

      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {props.totalCount >= MIN_PROTOCOLS_FOR_STRATEGY && (
          <div className="flex items-center gap-0.5">
            <StudioButton
              variant="ghost"
              size="xs"
              isIconOnly
              icon={ArrowUp}
              aria-label={`上移协议 ${rowNumber}`}
              title="协议上移"
              disabled={props.isReadOnly || index === 0}
              onClick={() => props.onMoveProtocol(-1)}
            />
            <StudioButton
              variant="ghost"
              size="xs"
              isIconOnly
              icon={ArrowDown}
              aria-label={`下移协议 ${rowNumber}`}
              title="协议下移"
              disabled={props.isReadOnly || index === props.totalCount - 1}
              onClick={() => props.onMoveProtocol(1)}
            />
          </div>
        )}

        <span aria-hidden className="h-4 w-px bg-[var(--studio-hairline)]" />

        <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--studio-ink-muted)]">
          启用
          <StudioSwitch
            size="sm"
            isChecked={item.enabled}
            ariaLabel={`启用协议 ${rowNumber}`}
            disabled={props.isReadOnly}
            onCheckedChange={(isEnabled) => props.onUpdate({ enabled: isEnabled })}
          />
        </span>

        <StudioButton
          variant="danger-ghost"
          size="xs"
          isIconOnly
          icon={Trash2}
          aria-label={`删除协议 ${rowNumber}`}
          title="删除协议"
          disabled={props.isReadOnly || props.totalCount <= MIN_REQUIRED_PROTOCOLS}
          onClick={props.onRemoveProtocol}
        />
      </div>
    </div>
  )
}

function ProtocolCard(props: {
  readonly rpcClient: ControlPlaneRpcClient
  readonly baseUrl: string
  readonly sampleModelId: string
  readonly item: DraftProtocolItem
  readonly index: number
  readonly totalCount: number
  readonly options: readonly SelectableProtocolOption[]
  readonly siblingDonors: readonly SiblingProtocolKeyDonor[]
  readonly hasAnyKeyAcrossProtocols: boolean
  readonly isWireOverrideOpen: boolean
  readonly customProtocols: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  readonly isReadOnly: boolean
  readonly onUpdate: (patch: Partial<DraftProtocolItem>) => void
  readonly onToggleUrlOverride: () => void
  readonly onToggleWireOverride: () => void
  readonly onMoveProtocol: (delta: -1 | 1) => void
  readonly onRemoveProtocol: () => void
  readonly onAddKey: () => void
  readonly onCopyKeysFromDonor: (donorRowId: string) => void
  readonly onUpdateKey: (keyIndex: number, patch: Partial<DraftProtocolKeyItem>) => void
  readonly onMoveKey: (keyIndex: number, delta: -1 | 1) => void
  readonly onRemoveKey: (keyIndex: number) => void
}): JSX.Element {
  const { item, index } = props
  const rowNumber = String(index + 1)
  const protocolLabel = formatLlmProtocolLabel(item.protocolId, props.customProtocols)
  const effectiveBaseUrl = (item.isUrlOverrideOpen && item.baseUrl.trim()) || props.baseUrl.trim()
  const urlPreview = item.isUrlOverrideOpen
    ? buildRequestPreview(
        item.protocolId,
        item.baseUrl,
        props.sampleModelId,
        extractCustomProtocolPath(item.protocolId, props.customProtocols),
      )
    : null
  const wireOverrideCount = summarizeWireOverrides(item.wireOverrides).total

  return (
    <div
      data-testid={`llm-protocol-card-${item.protocolId}`}
      className="rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-raised)] p-3 space-y-3"
    >
      <ProtocolCardHeader
        item={item}
        index={index}
        totalCount={props.totalCount}
        options={props.options}
        wireOverrideCount={wireOverrideCount}
        isWireOverrideOpen={props.isWireOverrideOpen}
        isReadOnly={props.isReadOnly}
        onUpdate={props.onUpdate}
        onToggleUrlOverride={props.onToggleUrlOverride}
        onToggleWireOverride={props.onToggleWireOverride}
        onMoveProtocol={props.onMoveProtocol}
        onRemoveProtocol={props.onRemoveProtocol}
      />

      {item.isUrlOverrideOpen && (
        <div className="pl-7 space-y-1">
          <StudioInput
            size="sm"
            isMono
            type="url"
            aria-label={`协议 ${rowNumber} 覆写地址`}
            disabled={props.isReadOnly}
            value={item.baseUrl}
            onChange={(event) => props.onUpdate({ baseUrl: event.target.value })}
            placeholder="覆写 Base URL，如 https://api.deepseek.com/anthropic（末尾 / 不拼接路径）"
          />
          {urlPreview !== null && (
            <p className="text-[11px] text-[var(--studio-ink-muted)] break-all">
              <span className="studio-mono text-[var(--studio-ink-secondary)]">
                POST {urlPreview.previewUrl}
              </span>
              <span className="text-[var(--studio-ink-faint)]">
                {formatRequestPreviewHint(urlPreview.isVerbatim)}
              </span>
            </p>
          )}
        </div>
      )}

      {props.isWireOverrideOpen && (
        <div className="pl-2">
          <SourceWireOverridesSection
            rpcClient={props.rpcClient}
            draft={toWireOverridesDraft(item.wireOverrides)}
            preservedTransformExpr={item.wireOverrides?.transformExpr}
            protocolId={item.protocolId}
            effectiveBaseUrl={effectiveBaseUrl}
            sampleModelId={props.sampleModelId}
            customProtocols={props.customProtocols}
            isReadOnly={props.isReadOnly}
            isEmbedded
            onChange={(nextDraft) => {
              const compiled = buildWireOverridesFromDraft(
                nextDraft,
                item.wireOverrides?.transformExpr,
              )
              props.onUpdate({ wireOverrides: compiled })
            }}
          />
        </div>
      )}

      <ProtocolApiKeysSublist
        protocolLabel={protocolLabel}
        protocolIndex={index}
        keys={item.keys}
        hasAnyKeyAcrossProtocols={props.hasAnyKeyAcrossProtocols}
        siblingDonors={props.siblingDonors}
        isReadOnly={props.isReadOnly}
        onAddKey={props.onAddKey}
        onCopyKeysFromDonor={props.onCopyKeysFromDonor}
        onUpdateKey={props.onUpdateKey}
        onMoveKey={props.onMoveKey}
        onRemoveKey={props.onRemoveKey}
      />
    </div>
  )
}

/**
 * Editable multi-protocol section where each protocol card owns its own URL override,
 * wire-override rules, and isolated API Keys sublist.
 */
export function SourceProtocolsSection(props: SourceProtocolsSectionProps): JSX.Element {
  const pushToast = useStudioToast()
  const [openWireRowIds, setOpenWireRowIds] = useState<ReadonlySet<string>>(() => new Set())
  const verificationStatuses = useCustomProtocolVerification(props.rpcClient, props.customProtocols)

  const verifiedCustomOptions: readonly SelectableProtocolOption[] = Object.keys(
    props.customProtocols,
  )
    .filter((key) => verificationStatuses[key] === 'ok')
    .map((key) => ({
      id: `${CUSTOM_PROTOCOL_PREFIX}${key}`,
      label: extractCustomProtocolDisplayName(key, props.customProtocols[key] ?? {}),
    }))

  const builtinOptions: readonly SelectableProtocolOption[] = BUILTIN_LLM_PROTOCOLS.map((item) => ({
    id: item.id,
    label: item.label,
  }))
  const allOptions: readonly SelectableProtocolOption[] = [
    ...builtinOptions,
    ...verifiedCustomOptions,
  ]

  const usedProtocolIds = new Set(props.protocols.map((item) => item.protocolId))
  const nextUnusedOption = allOptions.find((option) => !usedProtocolIds.has(option.id))
  const hasAnyKeyAcrossProtocols = props.protocols.some((row) =>
    row.keys.some(isKeyDraftConfigured),
  )

  const updateProtocolRow = (index: number, patch: Partial<DraftProtocolItem>): void => {
    props.onChangeProtocols(
      props.protocols.map((row, idx) => (idx === index ? { ...row, ...patch } : row)),
    )
  }

  const addProtocolRow = (): void => {
    if (!nextUnusedOption) return
    props.onChangeProtocols([
      ...props.protocols,
      {
        rowId: createDraftRowId('proto'),
        protocolId: nextUnusedOption.id,
        enabled: true,
        baseUrl: '',
        isUrlOverrideOpen: false,
        keys: [],
      },
    ])
  }

  const moveProtocolRow = (index: number, delta: -1 | 1): void => {
    const reordered = moveArrayItem(props.protocols, index, delta)
    if (reordered !== null) props.onChangeProtocols(reordered)
  }

  const removeProtocolRow = (index: number): void => {
    if (props.protocols.length <= MIN_REQUIRED_PROTOCOLS) return
    const removedRowId = props.protocols[index]?.rowId
    props.onChangeProtocols(props.protocols.filter((_, idx) => idx !== index))
    if (removedRowId) {
      setOpenWireRowIds((prev) => {
        if (!prev.has(removedRowId)) return prev
        const next = new Set(prev)
        next.delete(removedRowId)
        return next
      })
    }
  }

  const toggleWireOverride = (rowId: string): void => {
    setOpenWireRowIds((prev) => {
      const next = new Set(prev)
      if (next.has(rowId)) next.delete(rowId)
      else next.add(rowId)
      return next
    })
  }

  const copyKeysFromDonor = (targetIndex: number, donorRowId: string): void => {
    const donor = props.protocols.find((row) => row.rowId === donorRowId)
    if (!donor) return
    const configuredKeys = donor.keys.filter(isKeyDraftConfigured)
    if (configuredKeys.length === 0) return
    const clonedKeys = configuredKeys.map(cloneDraftKeyForProtocol)
    updateProtocolRow(targetIndex, { keys: clonedKeys })
    const donorLabel = formatLlmProtocolLabel(donor.protocolId, props.customProtocols)
    pushToast({
      message: `已复用「${donorLabel}」的 ${String(clonedKeys.length)} 个 Key`,
      tone: 'success',
    })
  }

  const updateKeyInProtocol = (
    protoIndex: number,
    keyIndex: number,
    patch: Partial<DraftProtocolKeyItem>,
  ): void => {
    const current = props.protocols[protoIndex]
    if (!current) return
    updateProtocolRow(protoIndex, {
      keys: current.keys.map((keyItem, idx) =>
        idx === keyIndex ? { ...keyItem, ...patch } : keyItem,
      ),
    })
  }

  const moveKeyInProtocol = (protoIndex: number, keyIndex: number, delta: -1 | 1): void => {
    const current = props.protocols[protoIndex]
    if (!current) return
    const reorderedKeys = moveArrayItem(current.keys, keyIndex, delta)
    if (reorderedKeys !== null) updateProtocolRow(protoIndex, { keys: reorderedKeys })
  }

  const removeKeyInProtocol = (protoIndex: number, keyIndex: number): void => {
    const current = props.protocols[protoIndex]
    if (!current) return
    updateProtocolRow(protoIndex, {
      keys: current.keys.filter((_, idx) => idx !== keyIndex),
    })
  }

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h3 className="studio-overline">API 协议与专属密钥</h3>
          <p className="text-[11px] text-[var(--studio-ink-muted)]">
            每条协议独立管理覆写地址、请求微调与专属 API Keys。
          </p>
        </div>
        <StudioButton
          variant="secondary"
          size="xs"
          icon={Plus}
          disabled={props.isReadOnly || !nextUnusedOption}
          title={nextUnusedOption ? undefined : '所有可用协议均已添加'}
          onClick={addProtocolRow}
        >
          添加协议
        </StudioButton>
      </div>

      {props.protocols.length >= MIN_PROTOCOLS_FOR_STRATEGY && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-[var(--studio-ink-secondary)]">协议路由策略</span>
          <StudioSegmentedControl
            options={PROTOCOL_STRATEGY_OPTIONS}
            value={props.protocolStrategy}
            onChange={props.onChangeStrategy}
            layoutGroupId={STRATEGY_LAYOUT_GROUP_ID}
            ariaLabel="协议路由策略"
            size="sm"
          />
        </div>
      )}

      <div className="space-y-2.5">
        {props.protocols.map((item, index) => (
          <ProtocolCard
            key={item.rowId}
            rpcClient={props.rpcClient}
            baseUrl={props.baseUrl}
            sampleModelId={props.sampleModelId}
            item={item}
            index={index}
            totalCount={props.protocols.length}
            options={buildDeduplicatedOptions(item.protocolId, props.protocols, allOptions)}
            siblingDonors={buildSiblingKeyDonors(props.protocols, index, props.customProtocols)}
            hasAnyKeyAcrossProtocols={hasAnyKeyAcrossProtocols}
            isWireOverrideOpen={openWireRowIds.has(item.rowId)}
            customProtocols={props.customProtocols}
            isReadOnly={props.isReadOnly}
            onUpdate={(patch) => updateProtocolRow(index, patch)}
            onToggleUrlOverride={() =>
              updateProtocolRow(index, {
                isUrlOverrideOpen: !item.isUrlOverrideOpen,
                ...(item.isUrlOverrideOpen ? { baseUrl: '' } : {}),
              })
            }
            onToggleWireOverride={() => toggleWireOverride(item.rowId)}
            onMoveProtocol={(delta) => moveProtocolRow(index, delta)}
            onRemoveProtocol={() => removeProtocolRow(index)}
            onAddKey={() =>
              updateProtocolRow(index, { keys: [...item.keys, createEmptyDraftKey()] })
            }
            onCopyKeysFromDonor={(donorRowId) => copyKeysFromDonor(index, donorRowId)}
            onUpdateKey={(keyIndex, patch) => updateKeyInProtocol(index, keyIndex, patch)}
            onMoveKey={(keyIndex, delta) => moveKeyInProtocol(index, keyIndex, delta)}
            onRemoveKey={(keyIndex) => removeKeyInProtocol(index, keyIndex)}
          />
        ))}
      </div>
    </section>
  )
}
