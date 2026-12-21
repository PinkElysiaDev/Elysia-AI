/**
 * Protocol list and routing-strategy section inside {@link LlmSourceFormModal}.
 */

import { Link2, Plus, Trash2 } from 'lucide-react'
import { type JSX, useState } from 'react'
import {
  StudioButton,
  StudioSegmentedControl,
  type StudioSegmentOption,
  StudioSelect,
  StudioSwitch,
} from '../../components/ui/index.ts'
import {
  BUILTIN_LLM_PROTOCOLS,
  DEFAULT_BUILTIN_LLM_PROTOCOL_ID,
} from '../../lib/llm-endpoint-preview.ts'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import {
  CUSTOM_PROTOCOL_PREFIX,
  extractCustomProtocolDisplayName,
  type LlmSourceProtocolItem,
  type ProtocolStrategy,
  resolveCustomProtocolKey,
} from './llm-rpc.ts'
import { useCustomProtocolVerification } from './use-llm-gateway.ts'

const STRATEGY_LAYOUT_GROUP_ID = 'llm-source-protocol-strategy'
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
  readonly protocols: readonly LlmSourceProtocolItem[]
  readonly protocolStrategy: ProtocolStrategy
  readonly customProtocols: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  readonly isReadOnly: boolean
  readonly onChangeProtocols: (next: LlmSourceProtocolItem[]) => void
  readonly onChangeStrategy: (next: ProtocolStrategy) => void
}

function ProtocolEntryRow(props: {
  readonly item: LlmSourceProtocolItem
  readonly index: number
  readonly totalCount: number
  readonly isUrlVisible: boolean
  readonly isReadOnly: boolean
  readonly builtinOptions: readonly SelectableProtocolOption[]
  readonly verifiedCustomOptions: readonly SelectableProtocolOption[]
  readonly allOptions: readonly SelectableProtocolOption[]
  readonly onUpdate: (patch: Partial<LlmSourceProtocolItem>) => void
  readonly onToggleCustomUrl: () => void
  readonly onRemove: () => void
}): JSX.Element {
  const { item, index } = props
  const isRowEnabled = item.enabled !== false
  const hasMissingOption = !props.allOptions.some((opt) => opt.id === item.protocolId)
  const customKey = resolveCustomProtocolKey(item.protocolId)
  const rowNumber = String(index + 1)

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <StudioSelect
          aria-label={`协议 ${rowNumber}`}
          size="sm"
          disabled={props.isReadOnly}
          value={item.protocolId}
          onChange={(event) => props.onUpdate({ protocolId: event.target.value })}
          wrapperClassName="flex-1 min-w-44"
        >
          {props.builtinOptions.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
          {props.verifiedCustomOptions.length > 0 && (
            <optgroup label="自定义协议">
              {props.verifiedCustomOptions.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </optgroup>
          )}
          {hasMissingOption && <option value={item.protocolId}>{customKey}（未通过校验）</option>}
        </StudioSelect>

        <StudioButton
          variant={props.isUrlVisible ? 'secondary' : 'ghost'}
          size="sm"
          icon={Link2}
          disabled={props.isReadOnly}
          onClick={props.onToggleCustomUrl}
        >
          单独地址
        </StudioButton>

        <span aria-hidden className="h-4 w-px bg-[var(--studio-hairline)]" />
        <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--studio-ink-muted)]">
          启用
          <StudioSwitch
            size="sm"
            isChecked={isRowEnabled}
            ariaLabel={`启用协议 ${rowNumber}`}
            disabled={props.isReadOnly}
            onCheckedChange={(isEnabled) => props.onUpdate({ enabled: isEnabled })}
          />
        </span>

        <StudioButton
          variant="danger-ghost"
          size="sm"
          isIconOnly
          icon={Trash2}
          aria-label={`删除协议 ${rowNumber}`}
          disabled={props.isReadOnly || props.totalCount <= 1}
          onClick={props.onRemove}
        />
      </div>

      {props.isUrlVisible && (
        <input
          type="url"
          aria-label={`协议 ${rowNumber} 单独地址`}
          disabled={props.isReadOnly}
          value={item.baseUrl ?? ''}
          onChange={(event) =>
            props.onUpdate({
              baseUrl: event.target.value.length > 0 ? event.target.value : undefined,
            })
          }
          placeholder="https://..."
          className="studio-input studio-mono"
        />
      )}
    </div>
  )
}

/**
 * Editable protocol list with optional per-protocol endpoint overrides and routing strategy.
 */
export function SourceProtocolsSection(props: SourceProtocolsSectionProps): JSX.Element {
  const [urlOverrideRowIndices, setUrlOverrideRowIndices] = useState<ReadonlySet<number>>(
    () => new Set(props.protocols.flatMap((item, index) => (item.baseUrl ? [index] : []))),
  )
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

  const updateRow = (index: number, patch: Partial<LlmSourceProtocolItem>): void => {
    props.onChangeProtocols(
      props.protocols.map((row, idx) => (idx === index ? { ...row, ...patch } : row)),
    )
  }

  const toggleCustomUrl = (index: number): void => {
    setUrlOverrideRowIndices((prev) => {
      const next = new Set(prev)
      if (next.has(index)) {
        next.delete(index)
        updateRow(index, { baseUrl: undefined })
      } else {
        next.add(index)
      }
      return next
    })
  }

  const addProtocolRow = (): void => {
    const usedIds = new Set(props.protocols.map((item) => item.protocolId))
    const nextCandidate =
      allOptions.find((option) => !usedIds.has(option.id))?.id ?? DEFAULT_BUILTIN_LLM_PROTOCOL_ID
    props.onChangeProtocols([...props.protocols, { protocolId: nextCandidate, enabled: true }])
  }

  const removeProtocolRow = (index: number): void => {
    if (props.protocols.length <= 1) return
    props.onChangeProtocols(props.protocols.filter((_, idx) => idx !== index))
    setUrlOverrideRowIndices((prev) => {
      const next = new Set<number>()
      for (const idx of prev) {
        if (idx < index) next.add(idx)
        else if (idx > index) next.add(idx - 1)
      }
      return next
    })
  }

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="studio-overline">协议</h3>
        <StudioButton
          variant="ghost"
          size="xs"
          icon={Plus}
          disabled={props.isReadOnly}
          onClick={addProtocolRow}
        >
          添加协议
        </StudioButton>
      </div>

      <div className="space-y-2">
        {props.protocols.map((item, index) => (
          <ProtocolEntryRow
            key={`${item.protocolId}-${String(index)}`}
            item={item}
            index={index}
            totalCount={props.protocols.length}
            isUrlVisible={urlOverrideRowIndices.has(index) || Boolean(item.baseUrl)}
            isReadOnly={props.isReadOnly}
            builtinOptions={builtinOptions}
            verifiedCustomOptions={verifiedCustomOptions}
            allOptions={allOptions}
            onUpdate={(patch) => updateRow(index, patch)}
            onToggleCustomUrl={() => toggleCustomUrl(index)}
            onRemove={() => removeProtocolRow(index)}
          />
        ))}
      </div>

      {props.protocols.length >= MIN_PROTOCOLS_FOR_STRATEGY && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span className="text-xs text-[var(--studio-ink-secondary)]">协议选择方式</span>
          <StudioSegmentedControl
            options={PROTOCOL_STRATEGY_OPTIONS}
            value={props.protocolStrategy}
            onChange={props.onChangeStrategy}
            layoutGroupId={STRATEGY_LAYOUT_GROUP_ID}
            ariaLabel="协议选择方式"
            size="sm"
          />
        </div>
      )}
    </section>
  )
}
