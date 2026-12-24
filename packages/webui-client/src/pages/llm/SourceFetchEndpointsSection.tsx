/**
 * Optional custom model-discovery fetch endpoints section inside {@link LlmSourceFormModal}.
 */

import { Plus, Trash2 } from 'lucide-react'
import type { JSX } from 'react'
import { StudioButton, StudioInput, StudioSelect, StudioSwitch } from '../../components/ui/index.ts'
import {
  buildRequestPreview,
  DEFAULT_BUILTIN_LLM_PROTOCOL_ID,
  findBuiltinLlmProtocol,
  formatLlmProtocolLabel,
} from '../../lib/llm-endpoint-preview.ts'
import {
  createFetchEndpointId,
  type DraftProtocolItem,
  type LlmSourceFetchEndpoint,
} from './llm-rpc.ts'

const DEFAULT_MODELS_PATH = '/v1/models'
const MODELS_PATH_BY_PROTOCOL: Readonly<Record<string, string>> = {
  'openai-chat-completions': DEFAULT_MODELS_PATH,
  'openai-responses': DEFAULT_MODELS_PATH,
  'anthropic-messages': DEFAULT_MODELS_PATH,
  'google-generate-content': '/v1beta/models',
}

/** Props accepted by {@link SourceFetchEndpointsSection}. */
export interface SourceFetchEndpointsSectionProps {
  readonly endpoints: readonly LlmSourceFetchEndpoint[]
  readonly protocols: readonly DraftProtocolItem[]
  readonly baseUrl: string
  readonly customProtocols: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  readonly isReadOnly: boolean
  readonly onChangeEndpoints: (next: LlmSourceFetchEndpoint[]) => void
}

function formatModelsUrlPreview(
  rawUrl: string,
  protocolId: string,
): {
  readonly previewUrl: string
  readonly isVerbatim: boolean
} | null {
  const builtin = findBuiltinLlmProtocol(protocolId)
  const modelsPath = builtin ? MODELS_PATH_BY_PROTOCOL[builtin.id] : DEFAULT_MODELS_PATH
  return buildRequestPreview(protocolId, rawUrl, '', modelsPath)
}

function FetchEndpointRow(props: {
  readonly endpoint: LlmSourceFetchEndpoint
  readonly index: number
  readonly protocols: readonly DraftProtocolItem[]
  readonly customProtocols: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  readonly isReadOnly: boolean
  readonly onUpdate: (patch: Partial<LlmSourceFetchEndpoint>) => void
  readonly onRemove: () => void
}): JSX.Element {
  const rowNumber = String(props.index + 1)
  const preview = formatModelsUrlPreview(props.endpoint.url, props.endpoint.protocolId)

  return (
    <div className="space-y-1 pt-2 first:pt-0 border-t first:border-t-0 border-[var(--studio-hairline)]">
      <div className="flex flex-wrap items-center gap-2">
        <span className="w-4 shrink-0 text-center studio-mono text-[11px] text-[var(--studio-ink-faint)]">
          {rowNumber}
        </span>
        <StudioSelect
          size="sm"
          aria-label={`拉取地址 ${rowNumber} 协议`}
          disabled={props.isReadOnly}
          value={props.endpoint.protocolId}
          onChange={(event) => props.onUpdate({ protocolId: event.target.value })}
          wrapperClassName="w-40 shrink-0"
        >
          {props.protocols.map((protocol) => (
            <option key={protocol.protocolId} value={protocol.protocolId}>
              {formatLlmProtocolLabel(protocol.protocolId, props.customProtocols)}
            </option>
          ))}
        </StudioSelect>
        <StudioInput
          size="sm"
          isMono
          aria-label={`拉取地址 ${rowNumber} URL`}
          disabled={props.isReadOnly}
          value={props.endpoint.url}
          placeholder="https://api.example.com 或完整路径以 / 结尾"
          onChange={(event) => props.onUpdate({ url: event.target.value })}
          className="flex-1 min-w-44"
        />
        <StudioInput
          size="sm"
          aria-label={`拉取地址 ${rowNumber} 备注`}
          disabled={props.isReadOnly}
          value={props.endpoint.note ?? ''}
          placeholder="备注"
          onChange={(event) => props.onUpdate({ note: event.target.value })}
          className="w-24 shrink-0"
        />
        <StudioSwitch
          size="sm"
          isChecked={props.endpoint.enabled !== false}
          ariaLabel={`启用拉取地址 ${rowNumber}`}
          disabled={props.isReadOnly}
          onCheckedChange={(isEnabled) => props.onUpdate({ enabled: isEnabled })}
        />
        {!props.isReadOnly && (
          <StudioButton
            variant="danger-ghost"
            size="xs"
            isIconOnly
            icon={Trash2}
            aria-label={`删除拉取地址 ${rowNumber}`}
            onClick={props.onRemove}
          />
        )}
      </div>
      {preview !== null && (
        <p className="pl-6 studio-mono text-[10px] text-[var(--studio-ink-muted)] break-all">
          {preview.isVerbatim ? '直接请求（尾 / 不拼接路径）：' : 'GET '}
          {preview.previewUrl}
        </p>
      )}
    </div>
  )
}

/**
 * Editable list of explicit model-discovery URLs with protocol selector, trailing-`/` hint,
 * note input, enable toggle, and one-click seeding from configured protocols.
 */
export function SourceFetchEndpointsSection(props: SourceFetchEndpointsSectionProps): JSX.Element {
  const defaultProtocolId = props.protocols[0]?.protocolId ?? DEFAULT_BUILTIN_LLM_PROTOCOL_ID

  const seedFromProtocols = (): void => {
    const derived: LlmSourceFetchEndpoint[] = props.protocols
      .filter((item) => item.enabled)
      .map((item, index) => ({
        id: createFetchEndpointId(index),
        protocolId: item.protocolId,
        url: item.baseUrl.trim() || props.baseUrl.trim(),
        note: '',
        enabled: true,
      }))
    if (derived.length > 0) {
      props.onChangeEndpoints(derived)
    }
  }

  const addEndpoint = (): void => {
    props.onChangeEndpoints([
      ...props.endpoints,
      {
        id: createFetchEndpointId(props.endpoints.length),
        protocolId: defaultProtocolId,
        url: '',
        note: '',
        enabled: true,
      },
    ])
  }

  const updateEndpoint = (index: number, patch: Partial<LlmSourceFetchEndpoint>): void => {
    props.onChangeEndpoints(
      props.endpoints.map((item, idx) => (idx === index ? { ...item, ...patch } : item)),
    )
  }

  const removeEndpoint = (index: number): void => {
    props.onChangeEndpoints(props.endpoints.filter((_, idx) => idx !== index))
  }

  return (
    <div className="space-y-2.5 rounded-[var(--studio-radius-sm)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[11px] text-[var(--studio-ink-muted)]">
          从下方启用地址并发拉取并合并去重；URL 以 / 结尾时直接请求，不追加协议路径。
        </p>
        {!props.isReadOnly && (
          <div className="flex items-center gap-1.5">
            {props.protocols.some((item) => item.enabled) && (
              <StudioButton variant="ghost" size="xs" onClick={seedFromProtocols}>
                从协议填入
              </StudioButton>
            )}
            <StudioButton variant="secondary" size="xs" icon={Plus} onClick={addEndpoint}>
              添加地址
            </StudioButton>
          </div>
        )}
      </div>

      {props.endpoints.length === 0 ? (
        <p className="py-1 text-xs text-[var(--studio-ink-faint)]">
          暂无自定义拉取地址，点击右上角「添加地址」或「从协议填入」。
        </p>
      ) : (
        <div className="space-y-2">
          {props.endpoints.map((endpoint, index) => (
            <FetchEndpointRow
              key={endpoint.id ?? String(index + 1)}
              endpoint={endpoint}
              index={index}
              protocols={props.protocols}
              customProtocols={props.customProtocols}
              isReadOnly={props.isReadOnly}
              onUpdate={(patch) => updateEndpoint(index, patch)}
              onRemove={() => removeEndpoint(index)}
            />
          ))}
        </div>
      )}
    </div>
  )
}
