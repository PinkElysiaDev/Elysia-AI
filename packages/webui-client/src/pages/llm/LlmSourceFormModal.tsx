/**
 * Modal form for creating or editing a model source inside `@elysia-ai/plugin-llm`.
 * Follows EAPI's per-protocol API key & matrix discovery layout.
 */

import { type FormEvent, type JSX, useEffect, useState } from 'react'
import {
  StudioButton,
  StudioInput,
  StudioModal,
  StudioSelect,
  StudioSwitch,
} from '../../components/ui/index.ts'
import {
  BUILTIN_LLM_PROTOCOL_BY_ID,
  buildRequestPreview,
  DEFAULT_BUILTIN_LLM_PROTOCOL_ID,
  findBuiltinLlmProtocol,
  formatRequestPreviewHint,
} from '../../lib/llm-endpoint-preview.ts'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import {
  compileApiKeysPayload,
  createFetchEndpointId,
  type DraftProtocolItem,
  distributeKeysIntoProtocols,
  extractCustomProtocolPath,
  getModelEntryId,
  HTTP_URL_PATTERN,
  type KeyStrategy,
  LLM_SOURCE_ID_PATTERN,
  type LlmGatewayConfig,
  type LlmSourceApiKeyEntry,
  type LlmSourceConfig,
  type LlmSourceFetchEndpoint,
  type LlmSourceModelEntry,
  type LlmSourceProtocolItem,
  MIN_MULTI_PROTOCOL_COUNT,
  type ProtocolStrategy,
  slugifySourceId,
} from './llm-rpc.ts'
import { SourceFetchEndpointsSection } from './SourceFetchEndpointsSection.tsx'
import { SourceModelsSection } from './SourceModelsSection.tsx'
import { SourceProtocolsSection } from './SourceProtocolsSection.tsx'

const SOURCE_FORM_ID = 'llm-source-form'
const DEFAULT_KEY_STRATEGY: KeyStrategy = 'round-robin'
const DEFAULT_PROTOCOL_STRATEGY: ProtocolStrategy = 'native-first'
const DEFAULT_BASE_URL_PLACEHOLDER =
  BUILTIN_LLM_PROTOCOL_BY_ID[DEFAULT_BUILTIN_LLM_PROTOCOL_ID].baseUrlPlaceholder

const KEY_STRATEGY_OPTIONS: readonly { readonly value: KeyStrategy; readonly label: string }[] = [
  { value: 'round-robin', label: '轮询 (Round-robin)' },
  { value: 'priority', label: '故障转移 (Priority)' },
  { value: 'random', label: '随机 (Random)' },
]

interface SourceFormValidationErrors {
  readonly displayName?: string
  readonly sourceId?: string
  readonly baseUrl?: string
  readonly fetchEndpoints?: string
  readonly models?: string
}

/** Props accepted by {@link LlmSourceFormModal}. */
export interface LlmSourceFormModalProps {
  readonly isOpen: boolean
  readonly editingSource: LlmSourceConfig | null
  readonly gateway: LlmGatewayConfig
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
  readonly isSaving: boolean
  readonly onClose: () => void
  readonly onSaveSecret: (key: string, value: string) => Promise<string>
  readonly onSaveGateway: (nextGateway: LlmGatewayConfig, successMessage: string) => Promise<void>
}

function collectOtherSourceIds(
  sources: readonly LlmSourceConfig[],
  editingSource: LlmSourceConfig | null,
): Set<string> {
  const ids = new Set<string>()
  for (const source of sources) {
    if (editingSource && source.sourceId === editingSource.sourceId) continue
    ids.add(source.sourceId)
  }
  return ids
}

function markPersistedKeysInDraft(
  protocols: readonly DraftProtocolItem[],
  persistedRefs: ReadonlyMap<string, string>,
): DraftProtocolItem[] {
  return protocols.map((protocol) => ({
    ...protocol,
    keys: protocol.keys.map((keyRow) => {
      const persistedSecretRef = persistedRefs.get(keyRow.rowId)
      if (persistedSecretRef === undefined) return keyRow
      return {
        ...keyRow,
        existingValue: persistedSecretRef,
        replacementSecret: '',
        isReplacing: false,
      }
    }),
  }))
}

function buildSubmittedSource(params: {
  readonly trimmedSourceId: string
  readonly displayName: string
  readonly isEnabled: boolean
  readonly baseUrl: string
  readonly editingSource: LlmSourceConfig | null
  readonly protocols: readonly DraftProtocolItem[]
  readonly protocolStrategy: ProtocolStrategy
  readonly apiKeys: readonly LlmSourceApiKeyEntry[]
  readonly keyStrategy: KeyStrategy
  readonly isCustomFetchEnabled: boolean
  readonly fetchEndpoints: readonly LlmSourceFetchEndpoint[]
  readonly models: readonly LlmSourceModelEntry[]
}): LlmSourceConfig {
  const nextProtocols: LlmSourceProtocolItem[] = params.protocols.map((item) => {
    const trimmedUrl = item.isUrlOverrideOpen ? item.baseUrl.trim() : ''
    return {
      protocolId: item.protocolId,
      enabled: item.enabled,
      ...(trimmedUrl.length > 0 ? { baseUrl: trimmedUrl } : {}),
      ...(item.wireOverrides !== undefined ? { wireOverrides: item.wireOverrides } : {}),
    }
  })

  const nextFetchEndpoints: LlmSourceFetchEndpoint[] = params.isCustomFetchEnabled
    ? params.fetchEndpoints
        .filter((endpoint) => endpoint.url.trim().length > 0)
        .map((endpoint, index) => {
          const note = endpoint.note?.trim()
          return {
            id: endpoint.id?.trim() || createFetchEndpointId(index),
            protocolId: endpoint.protocolId,
            url: endpoint.url.trim(),
            ...(note ? { note } : {}),
            enabled: endpoint.enabled !== false,
          }
        })
    : []

  // Strip legacy top-level apiKey so apiKeys[] is the single authoritative key store.
  const {
    apiKey: _ignoredApiKey,
    apiKeys: _ignoredApiKeys,
    fetchEndpoints: _ignoredFetchEndpoints,
    ...preservedSourceFields
  } = params.editingSource ?? {}

  return {
    ...preservedSourceFields,
    sourceId: params.trimmedSourceId,
    displayName: params.displayName.trim(),
    enabled: params.isEnabled,
    baseUrl: params.baseUrl.trim(),
    protocols: nextProtocols,
    ...(nextProtocols.length >= MIN_MULTI_PROTOCOL_COUNT
      ? { protocolStrategy: params.protocolStrategy }
      : {}),
    apiKeys: params.apiKeys,
    keyStrategy: params.keyStrategy,
    ...(nextFetchEndpoints.length > 0 ? { fetchEndpoints: nextFetchEndpoints } : {}),
    models: params.models,
  }
}

function validateSourceDraft(params: {
  readonly displayName: string
  readonly sourceId: string
  readonly baseUrl: string
  readonly isCustomFetchEnabled: boolean
  readonly fetchEndpoints: readonly LlmSourceFetchEndpoint[]
  readonly models: readonly LlmSourceModelEntry[]
  readonly existingSourceIds: ReadonlySet<string>
}): SourceFormValidationErrors {
  const errors: {
    displayName?: string
    sourceId?: string
    baseUrl?: string
    fetchEndpoints?: string
    models?: string
  } = {}

  if (params.displayName.trim().length === 0) {
    errors.displayName = '请输入模型源名称'
  }

  const trimmedSourceId = params.sourceId.trim()
  if (trimmedSourceId.length === 0 || !LLM_SOURCE_ID_PATTERN.test(trimmedSourceId)) {
    errors.sourceId = '只能使用小写字母、数字、点、下划线和短横线'
  } else if (params.existingSourceIds.has(trimmedSourceId)) {
    errors.sourceId = '已有同名标识'
  }

  if (!HTTP_URL_PATTERN.test(params.baseUrl.trim())) {
    errors.baseUrl = '请输入合法的 http:// 或 https:// 地址'
  }

  if (params.isCustomFetchEnabled) {
    const enabledEndpoints = params.fetchEndpoints.filter(
      (endpoint) => endpoint.enabled !== false && endpoint.url.trim().length > 0,
    )
    if (enabledEndpoints.some((endpoint) => !HTTP_URL_PATTERN.test(endpoint.url.trim()))) {
      errors.fetchEndpoints = '自定义拉取地址必须为合法的 http:// 或 https:// 地址'
    }
  }

  if (params.models.length === 0) {
    errors.models = '请至少添加一个可用模型'
  }

  return errors
}

function SourceBasicInfoSection(props: {
  readonly displayName: string
  readonly sourceId: string
  readonly baseUrl: string
  readonly keyStrategy: KeyStrategy
  readonly isEnabled: boolean
  readonly primaryProtocolId: string
  readonly customEndpointPath?: string
  readonly sampleModelId: string
  readonly errors: SourceFormValidationErrors
  readonly isReadOnly: boolean
  readonly onDisplayNameChange: (value: string) => void
  readonly onSourceIdChange: (value: string) => void
  readonly onBaseUrlChange: (value: string) => void
  readonly onKeyStrategyChange: (value: KeyStrategy) => void
  readonly onEnabledChange: (isEnabled: boolean) => void
}): JSX.Element {
  const builtinMeta = findBuiltinLlmProtocol(props.primaryProtocolId)
  const baseUrlPlaceholder = builtinMeta?.baseUrlPlaceholder ?? DEFAULT_BASE_URL_PLACEHOLDER
  const preview = buildRequestPreview(
    props.primaryProtocolId,
    props.baseUrl,
    props.sampleModelId,
    props.customEndpointPath,
  )

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="studio-overline">基本信息</h3>
        <span className="inline-flex items-center gap-2 text-xs text-[var(--studio-ink-secondary)]">
          启用此源
          <StudioSwitch
            size="sm"
            isChecked={props.isEnabled}
            ariaLabel="启用此模型源"
            disabled={props.isReadOnly}
            onCheckedChange={props.onEnabledChange}
          />
        </span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <label
            htmlFor="llm-source-display-name"
            className="block text-xs font-medium text-[var(--studio-ink-secondary)]"
          >
            名称
          </label>
          <StudioInput
            id="llm-source-display-name"
            size="sm"
            required
            disabled={props.isReadOnly}
            value={props.displayName}
            onChange={(event) => props.onDisplayNameChange(event.target.value)}
            placeholder="例如 OpenAI 官方"
          />
          {props.errors.displayName !== undefined && (
            <p role="alert" className="text-[11px] text-[var(--studio-danger)]">
              {props.errors.displayName}
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="llm-source-id"
            className="block text-xs font-medium text-[var(--studio-ink-secondary)]"
          >
            标识
          </label>
          <StudioInput
            id="llm-source-id"
            size="sm"
            isMono
            required
            disabled={props.isReadOnly}
            value={props.sourceId}
            onChange={(event) => props.onSourceIdChange(event.target.value)}
            placeholder="openai"
          />
          {props.errors.sourceId !== undefined && (
            <p role="alert" className="text-[11px] text-[var(--studio-danger)]">
              {props.errors.sourceId}
            </p>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-[1fr_12rem] gap-3">
        <div className="space-y-1.5 min-w-0">
          <label
            htmlFor="llm-source-base-url"
            className="block text-xs font-medium text-[var(--studio-ink-secondary)]"
          >
            接口地址
          </label>
          <StudioInput
            id="llm-source-base-url"
            size="sm"
            isMono
            type="url"
            required
            disabled={props.isReadOnly}
            value={props.baseUrl}
            onChange={(event) => props.onBaseUrlChange(event.target.value)}
            placeholder={baseUrlPlaceholder}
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
          {props.errors.baseUrl !== undefined && (
            <p role="alert" className="text-[11px] text-[var(--studio-danger)]">
              {props.errors.baseUrl}
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="llm-source-key-strategy"
            className="block text-xs font-medium text-[var(--studio-ink-secondary)]"
          >
            密钥轮换策略
          </label>
          <StudioSelect
            id="llm-source-key-strategy"
            size="sm"
            disabled={props.isReadOnly}
            value={props.keyStrategy}
            onChange={(event) => props.onKeyStrategyChange(event.target.value as KeyStrategy)}
          >
            {KEY_STRATEGY_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </StudioSelect>
        </div>
      </div>
    </section>
  )
}

/**
 * Modal dialog for adding or editing a model source, with per-protocol API key isolation,
 * optional custom model-discovery URLs, and matrix model discovery.
 */
export function LlmSourceFormModal(props: LlmSourceFormModalProps): JSX.Element {
  const isEditing = props.editingSource !== null
  const [displayName, setDisplayName] = useState('')
  const [sourceId, setSourceId] = useState('')
  const [isSourceIdTouched, setIsSourceIdTouched] = useState(false)
  const [isEnabled, setIsEnabled] = useState(true)
  const [baseUrl, setBaseUrl] = useState('')
  const [keyStrategy, setKeyStrategy] = useState<KeyStrategy>(DEFAULT_KEY_STRATEGY)
  const [protocols, setProtocols] = useState<DraftProtocolItem[]>(() =>
    distributeKeysIntoProtocols(null, DEFAULT_BUILTIN_LLM_PROTOCOL_ID),
  )
  const [protocolStrategy, setProtocolStrategy] =
    useState<ProtocolStrategy>(DEFAULT_PROTOCOL_STRATEGY)
  const [isCustomFetchEnabled, setIsCustomFetchEnabled] = useState(false)
  const [fetchEndpoints, setFetchEndpoints] = useState<LlmSourceFetchEndpoint[]>([])
  const [models, setModels] = useState<LlmSourceModelEntry[]>([])
  const [errors, setErrors] = useState<SourceFormValidationErrors>({})
  const [isSubmitting, setIsSubmitting] = useState(false)

  useEffect(() => {
    if (!props.isOpen) return
    const source = props.editingSource
    setDisplayName(source?.displayName ?? '')
    setSourceId(source?.sourceId ?? '')
    setIsSourceIdTouched(source !== null)
    setIsEnabled(source?.enabled !== false)
    setBaseUrl(source?.baseUrl ?? '')
    setKeyStrategy(source?.keyStrategy ?? DEFAULT_KEY_STRATEGY)
    setProtocols(distributeKeysIntoProtocols(source, DEFAULT_BUILTIN_LLM_PROTOCOL_ID))
    setProtocolStrategy(source?.protocolStrategy ?? DEFAULT_PROTOCOL_STRATEGY)
    const savedEndpoints = source?.fetchEndpoints ? [...source.fetchEndpoints] : []
    setFetchEndpoints(savedEndpoints)
    setIsCustomFetchEnabled(savedEndpoints.length > 0)
    setModels(source ? [...source.models] : [])
    setErrors({})
    setIsSubmitting(false)
  }, [props.editingSource, props.isOpen])

  const isBusy = props.isSaving || isSubmitting
  const primaryProtocolId = protocols[0]?.protocolId ?? DEFAULT_BUILTIN_LLM_PROTOCOL_ID
  const firstModelSample = models[0] ? getModelEntryId(models[0]) : ''

  const handleDisplayNameChange = (nextName: string): void => {
    setDisplayName(nextName)
    if (!isSourceIdTouched) {
      setSourceId(slugifySourceId(nextName))
    }
  }

  const handleSourceIdChange = (nextId: string): void => {
    setIsSourceIdTouched(true)
    setSourceId(nextId)
  }

  const handleToggleCustomFetch = (isChecked: boolean): void => {
    setIsCustomFetchEnabled(isChecked)
    if (isChecked && fetchEndpoints.length === 0) {
      setFetchEndpoints([
        {
          id: createFetchEndpointId(0),
          protocolId: primaryProtocolId,
          url: baseUrl.trim(),
          note: '',
          enabled: true,
        },
      ])
    }
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (props.isReadOnly || isBusy) return

    const nextErrors = validateSourceDraft({
      displayName,
      sourceId,
      baseUrl,
      isCustomFetchEnabled,
      fetchEndpoints,
      models,
      existingSourceIds: collectOtherSourceIds(props.gateway.sources, props.editingSource),
    })
    setErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0) return

    setIsSubmitting(true)
    const persistedRefs = new Map<string, string>()
    try {
      const trimmedSourceId = sourceId.trim()
      const apiKeys = await compileApiKeysPayload({
        sourceId: trimmedSourceId,
        protocols,
        onSaveSecret: props.onSaveSecret,
        onKeyPersisted: (keyRowId, secretRef) => {
          persistedRefs.set(keyRowId, secretRef)
        },
      })
      const nextSource = buildSubmittedSource({
        trimmedSourceId,
        displayName,
        isEnabled,
        baseUrl,
        editingSource: props.editingSource,
        protocols,
        protocolStrategy,
        apiKeys,
        keyStrategy,
        isCustomFetchEnabled,
        fetchEndpoints,
        models,
      })
      const nextSources = props.editingSource
        ? props.gateway.sources.map((item) =>
            item.sourceId === props.editingSource?.sourceId ? nextSource : item,
          )
        : [...props.gateway.sources, nextSource]

      await props.onSaveGateway(
        { ...props.gateway, sources: nextSources },
        isEditing
          ? `已更新模型源「${nextSource.displayName}」`
          : `已添加模型源「${nextSource.displayName}」`,
      )
      props.onClose()
    } catch {
      if (persistedRefs.size > 0) {
        // Mark uploaded secrets as already saved so retries never re-write Vault keys.
        setProtocols((previousProtocols) =>
          markPersistedKeysInDraft(previousProtocols, persistedRefs),
        )
      }
      // Errors are surfaced via global toast inside useLlmGatewayConfig.
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <StudioModal
      isOpen={props.isOpen}
      onClose={props.onClose}
      isDismissible={!isBusy}
      size="xl"
      title={isEditing ? '编辑模型源' : '添加模型源'}
      testId="llm-source-form-modal"
      footer={
        <>
          <StudioButton variant="secondary" size="sm" disabled={isBusy} onClick={props.onClose}>
            取消
          </StudioButton>
          {!props.isReadOnly && (
            <StudioButton
              type="submit"
              form={SOURCE_FORM_ID}
              variant="primary"
              size="sm"
              isLoading={isBusy}
              data-testid="llm-source-save-btn"
            >
              保存
            </StudioButton>
          )}
        </>
      }
    >
      <form
        id={SOURCE_FORM_ID}
        onSubmit={(event) => void handleSubmit(event)}
        className="space-y-5 pt-1"
      >
        <SourceBasicInfoSection
          displayName={displayName}
          sourceId={sourceId}
          baseUrl={baseUrl}
          keyStrategy={keyStrategy}
          isEnabled={isEnabled}
          primaryProtocolId={primaryProtocolId}
          customEndpointPath={extractCustomProtocolPath(
            primaryProtocolId,
            props.gateway.customProtocols,
          )}
          sampleModelId={firstModelSample}
          errors={errors}
          isReadOnly={props.isReadOnly}
          onDisplayNameChange={handleDisplayNameChange}
          onSourceIdChange={handleSourceIdChange}
          onBaseUrlChange={setBaseUrl}
          onKeyStrategyChange={setKeyStrategy}
          onEnabledChange={setIsEnabled}
        />

        <div className="pt-4 studio-hairline-t">
          <SourceProtocolsSection
            rpcClient={props.rpcClient}
            baseUrl={baseUrl}
            sampleModelId={firstModelSample}
            protocols={protocols}
            protocolStrategy={protocolStrategy}
            customProtocols={props.gateway.customProtocols}
            isReadOnly={props.isReadOnly}
            onChangeProtocols={setProtocols}
            onChangeStrategy={setProtocolStrategy}
          />
        </div>

        <section className="pt-4 studio-hairline-t space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="studio-overline">自定义模型拉取地址</h3>
            <span className="inline-flex items-center gap-2 text-xs text-[var(--studio-ink-secondary)]">
              启用自定义
              <StudioSwitch
                size="sm"
                isChecked={isCustomFetchEnabled}
                ariaLabel="启用自定义模型拉取地址"
                disabled={props.isReadOnly}
                onCheckedChange={handleToggleCustomFetch}
              />
            </span>
          </div>
          {isCustomFetchEnabled && (
            <SourceFetchEndpointsSection
              endpoints={fetchEndpoints}
              protocols={protocols}
              baseUrl={baseUrl}
              customProtocols={props.gateway.customProtocols}
              isReadOnly={props.isReadOnly}
              onChangeEndpoints={setFetchEndpoints}
            />
          )}
          {errors.fetchEndpoints !== undefined && (
            <p role="alert" className="text-[11px] text-[var(--studio-danger)]">
              {errors.fetchEndpoints}
            </p>
          )}
        </section>

        <SourceModelsSection
          rpcClient={props.rpcClient}
          models={models}
          modelsError={errors.models}
          baseUrl={baseUrl}
          protocols={protocols}
          fetchEndpoints={fetchEndpoints}
          isCustomFetchEnabled={isCustomFetchEnabled}
          customProtocols={props.gateway.customProtocols}
          isReadOnly={props.isReadOnly}
          onChangeModels={setModels}
        />
      </form>
    </StudioModal>
  )
}
