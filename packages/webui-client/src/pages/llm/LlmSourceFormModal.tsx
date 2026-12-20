/**
 * Modal form for creating or editing a model source inside `@elysia-ai/plugin-llm`.
 */

import { type FormEvent, type JSX, useEffect, useState } from 'react'
import { StudioButton, StudioModal } from '../../components/ui/index.ts'
import { DEFAULT_BUILTIN_LLM_PROTOCOL_ID } from '../../lib/llm-endpoint-preview.ts'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import {
  buildSourceApiKeyVaultName,
  getModelEntryId,
  HTTP_URL_PATTERN,
  hasConfiguredKeyValue,
  isPlainRecord,
  type KeyStrategy,
  LLM_SOURCE_ID_PATTERN,
  type LlmGatewayConfig,
  type LlmSourceApiKeyEntry,
  type LlmSourceConfig,
  type LlmSourceModelEntry,
  type LlmSourceProtocolItem,
  type ProtocolStrategy,
  readTrimmedNonEmptyString,
  resolveCustomProtocolKey,
  resolveKeyForDiscovery,
  slugifySourceId,
} from './llm-rpc.ts'
import {
  type DraftApiKeyItem,
  SourceConnectionSection,
  toDraftApiKeys,
} from './SourceConnectionSection.tsx'
import { SourceModelsSection } from './SourceModelsSection.tsx'
import { SourceProtocolsSection } from './SourceProtocolsSection.tsx'
import {
  buildWireOverridesFromDraft,
  SourceWireOverridesSection,
  toWireOverridesDraft,
  type WireOverridesDraft,
} from './SourceWireOverridesSection.tsx'

const SOURCE_FORM_ID = 'llm-source-form'
const DEFAULT_PRIMARY_PROTOCOL: LlmSourceProtocolItem = {
  protocolId: DEFAULT_BUILTIN_LLM_PROTOCOL_ID,
  enabled: true,
}

interface SourceFormValidationErrors {
  readonly displayName?: string
  readonly sourceId?: string
  readonly baseUrl?: string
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

function extractCustomProtocolPath(
  protocolId: string,
  customProtocols: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): string | undefined {
  const entry = customProtocols[resolveCustomProtocolKey(protocolId)]
  if (!entry) return undefined
  const directPath = readTrimmedNonEmptyString(entry.basePath)
  if (directPath !== undefined) return directPath
  if (!isPlainRecord(entry.spec) || !isPlainRecord(entry.spec.operations)) return undefined
  const generateOp = entry.spec.operations.generate
  return isPlainRecord(generateOp) ? readTrimmedNonEmptyString(generateOp.path) : undefined
}

async function resolveSubmittedApiKeys(params: {
  readonly sourceId: string
  readonly editingSource: LlmSourceConfig | null
  readonly isReplacingPrimaryKey: boolean
  readonly primaryKeyInput: string
  readonly apiKeys: readonly DraftApiKeyItem[]
  readonly onSaveSecret: (key: string, value: string) => Promise<string>
}): Promise<{
  readonly primaryKey: unknown
  readonly poolKeys: LlmSourceApiKeyEntry[]
}> {
  let primaryKey: unknown
  if (params.isReplacingPrimaryKey) {
    const trimmedSecret = params.primaryKeyInput.trim()
    if (trimmedSecret.length > 0) {
      primaryKey = await params.onSaveSecret(
        buildSourceApiKeyVaultName(params.sourceId),
        trimmedSecret,
      )
    }
  } else if (params.editingSource?.apiKey !== undefined) {
    primaryKey = params.editingSource.apiKey
  }

  const poolKeys: LlmSourceApiKeyEntry[] = []
  for (const [index, entry] of params.apiKeys.entries()) {
    let resolvedKey: unknown
    if (entry.isReplacing) {
      const trimmedPoolSecret = entry.replacementSecret.trim()
      if (trimmedPoolSecret.length === 0) continue
      resolvedKey = await params.onSaveSecret(
        buildSourceApiKeyVaultName(params.sourceId, index),
        trimmedPoolSecret,
      )
    } else if (hasConfiguredKeyValue(entry.existingValue)) {
      resolvedKey = entry.existingValue
    } else {
      continue
    }
    poolKeys.push({
      key: resolvedKey,
      enabled: entry.enabled,
      ...(entry.note.trim().length > 0 ? { note: entry.note.trim() } : {}),
    })
  }
  return { primaryKey, poolKeys }
}

function buildSubmittedSource(params: {
  readonly trimmedSourceId: string
  readonly displayName: string
  readonly baseUrl: string
  readonly editingSource: LlmSourceConfig | null
  readonly protocols: readonly LlmSourceProtocolItem[]
  readonly protocolStrategy: ProtocolStrategy
  readonly wireOverridesDraft: WireOverridesDraft
  readonly primaryKey: unknown
  readonly poolKeys: readonly LlmSourceApiKeyEntry[]
  readonly keyStrategy: KeyStrategy
  readonly models: readonly LlmSourceModelEntry[]
}): LlmSourceConfig {
  const firstWireOverrides = buildWireOverridesFromDraft(
    params.wireOverridesDraft,
    params.editingSource?.protocols[0]?.wireOverrides?.transformExpr,
  )
  const nextProtocols: LlmSourceProtocolItem[] = params.protocols.map((item, index) => {
    const effectiveOverrides = index === 0 ? firstWireOverrides : item.wireOverrides
    return {
      protocolId: item.protocolId,
      enabled: item.enabled !== false,
      ...(item.baseUrl?.trim() ? { baseUrl: item.baseUrl.trim() } : {}),
      ...(effectiveOverrides !== undefined ? { wireOverrides: effectiveOverrides } : {}),
    }
  })

  const {
    apiKey: _ignoredApiKey,
    apiKeys: _ignoredApiKeys,
    ...preservedSourceFields
  } = params.editingSource ?? {}
  return {
    ...preservedSourceFields,
    sourceId: params.trimmedSourceId,
    displayName: params.displayName.trim(),
    enabled: params.editingSource?.enabled ?? true,
    baseUrl: params.baseUrl.trim(),
    protocols: nextProtocols,
    ...(nextProtocols.length > 1 ? { protocolStrategy: params.protocolStrategy } : {}),
    ...(params.primaryKey !== undefined ? { apiKey: params.primaryKey } : {}),
    ...(params.poolKeys.length > 0
      ? { apiKeys: params.poolKeys, keyStrategy: params.keyStrategy }
      : {}),
    models: params.models,
  }
}

function SourceBasicInfoSection(props: {
  readonly displayName: string
  readonly sourceId: string
  readonly displayNameError?: string
  readonly sourceIdError?: string
  readonly isReadOnly: boolean
  readonly onDisplayNameChange: (value: string) => void
  readonly onSourceIdChange: (value: string) => void
}): JSX.Element {
  return (
    <section className="space-y-3">
      <h3 className="studio-overline">基本信息</h3>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <label
            htmlFor="llm-source-display-name"
            className="block text-xs font-medium text-[var(--studio-ink-secondary)]"
          >
            名称
          </label>
          <input
            id="llm-source-display-name"
            type="text"
            required
            disabled={props.isReadOnly}
            value={props.displayName}
            onChange={(event) => props.onDisplayNameChange(event.target.value)}
            placeholder="例如 OpenAI 官方"
            className="studio-input"
          />
          {props.displayNameError !== undefined && (
            <p role="alert" className="text-[11px] text-[var(--studio-danger)]">
              {props.displayNameError}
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
          <input
            id="llm-source-id"
            type="text"
            required
            disabled={props.isReadOnly}
            value={props.sourceId}
            onChange={(event) => props.onSourceIdChange(event.target.value)}
            placeholder="openai"
            className="studio-input studio-mono"
          />
          {props.sourceIdError !== undefined && (
            <p role="alert" className="text-[11px] text-[var(--studio-danger)]">
              {props.sourceIdError}
            </p>
          )}
        </div>
      </div>
    </section>
  )
}

function validateSourceDraft(params: {
  readonly displayName: string
  readonly sourceId: string
  readonly baseUrl: string
  readonly models: readonly LlmSourceModelEntry[]
  readonly existingSourceIds: ReadonlySet<string>
}): SourceFormValidationErrors {
  const errors: {
    displayName?: string
    sourceId?: string
    baseUrl?: string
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

  if (params.models.length === 0) {
    errors.models = '请至少添加一个可用模型'
  }

  return errors
}

/**
 * Modal dialog for adding or editing a model source, including protocol list,
 * endpoint & encrypted API key management, model discovery, and HTTP overrides.
 */
export function LlmSourceFormModal(props: LlmSourceFormModalProps): JSX.Element {
  const isEditing = props.editingSource !== null
  const [displayName, setDisplayName] = useState('')
  const [sourceId, setSourceId] = useState('')
  const [isSourceIdTouched, setIsSourceIdTouched] = useState(false)
  const [protocols, setProtocols] = useState<LlmSourceProtocolItem[]>([
    { ...DEFAULT_PRIMARY_PROTOCOL },
  ])
  const [protocolStrategy, setProtocolStrategy] = useState<ProtocolStrategy>('priority')
  const [baseUrl, setBaseUrl] = useState('')
  const [isReplacingPrimaryKey, setIsReplacingPrimaryKey] = useState(true)
  const [primaryKeyInput, setPrimaryKeyInput] = useState('')
  const [apiKeys, setApiKeys] = useState<DraftApiKeyItem[]>([])
  const [keyStrategy, setKeyStrategy] = useState<KeyStrategy>('priority')
  const [models, setModels] = useState<LlmSourceModelEntry[]>([])
  const [wireOverridesDraft, setWireOverridesDraft] = useState<WireOverridesDraft>(() =>
    toWireOverridesDraft(undefined),
  )
  const [errors, setErrors] = useState<SourceFormValidationErrors>({})
  const [isSubmitting, setIsSubmitting] = useState(false)

  useEffect(() => {
    if (!props.isOpen) return
    const source = props.editingSource
    setDisplayName(source?.displayName ?? '')
    setSourceId(source?.sourceId ?? '')
    setIsSourceIdTouched(source !== null)
    setProtocols(
      source && source.protocols.length > 0
        ? source.protocols.map((item) => ({ ...item }))
        : [{ ...DEFAULT_PRIMARY_PROTOCOL }],
    )
    setProtocolStrategy(source?.protocolStrategy ?? 'priority')
    setBaseUrl(source?.baseUrl ?? '')
    const hasSavedPrimary = source !== null && hasConfiguredKeyValue(source.apiKey)
    setIsReplacingPrimaryKey(!hasSavedPrimary)
    setPrimaryKeyInput('')
    setApiKeys(toDraftApiKeys(source?.apiKeys))
    setKeyStrategy(source?.keyStrategy ?? 'priority')
    setModels(source ? [...source.models] : [])
    setWireOverridesDraft(toWireOverridesDraft(source?.protocols[0]?.wireOverrides))
    setErrors({})
    setIsSubmitting(false)
  }, [props.editingSource, props.isOpen])

  const isBusy = props.isSaving || isSubmitting
  const hasExistingPrimaryKey =
    props.editingSource !== null && hasConfiguredKeyValue(props.editingSource.apiKey)
  const primaryProtocol = protocols[0] ?? DEFAULT_PRIMARY_PROTOCOL
  const effectiveDiscoveryUrl = (primaryProtocol.baseUrl || baseUrl).trim()
  const effectiveDiscoveryKey =
    isReplacingPrimaryKey && primaryKeyInput.trim().length > 0
      ? primaryKeyInput.trim()
      : resolveKeyForDiscovery(props.editingSource?.apiKey)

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

  const resolveOtherSourceIds = (): Set<string> => {
    const ids = new Set<string>()
    for (const source of props.gateway.sources) {
      if (props.editingSource && source.sourceId === props.editingSource.sourceId) continue
      ids.add(source.sourceId)
    }
    return ids
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (props.isReadOnly || isBusy) return

    const nextErrors = validateSourceDraft({
      displayName,
      sourceId,
      baseUrl,
      models,
      existingSourceIds: resolveOtherSourceIds(),
    })
    setErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0) return

    setIsSubmitting(true)
    try {
      const trimmedSourceId = sourceId.trim()
      const { primaryKey, poolKeys } = await resolveSubmittedApiKeys({
        sourceId: trimmedSourceId,
        editingSource: props.editingSource,
        isReplacingPrimaryKey,
        primaryKeyInput,
        apiKeys,
        onSaveSecret: props.onSaveSecret,
      })
      const nextSource = buildSubmittedSource({
        trimmedSourceId,
        displayName,
        baseUrl,
        editingSource: props.editingSource,
        protocols,
        protocolStrategy,
        wireOverridesDraft,
        primaryKey,
        poolKeys,
        keyStrategy,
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
      // Errors are surfaced via global toast inside useLlmGatewayConfig.
    } finally {
      setIsSubmitting(false)
    }
  }

  const firstModelSample = models[0] ? getModelEntryId(models[0]) : ''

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
      <form id={SOURCE_FORM_ID} onSubmit={(e) => void handleSubmit(e)} className="space-y-5 pt-1">
        <SourceBasicInfoSection
          displayName={displayName}
          sourceId={sourceId}
          displayNameError={errors.displayName}
          sourceIdError={errors.sourceId}
          isReadOnly={props.isReadOnly}
          onDisplayNameChange={handleDisplayNameChange}
          onSourceIdChange={handleSourceIdChange}
        />

        <div className="pt-4 studio-hairline-t">
          <SourceProtocolsSection
            rpcClient={props.rpcClient}
            protocols={protocols}
            protocolStrategy={protocolStrategy}
            customProtocols={props.gateway.customProtocols}
            isReadOnly={props.isReadOnly}
            onChangeProtocols={setProtocols}
            onChangeStrategy={setProtocolStrategy}
          />
        </div>

        <SourceConnectionSection
          primaryProtocolId={primaryProtocol.protocolId}
          customEndpointPath={extractCustomProtocolPath(
            primaryProtocol.protocolId,
            props.gateway.customProtocols,
          )}
          baseUrl={baseUrl}
          baseUrlError={errors.baseUrl}
          sampleModelId={firstModelSample}
          hasExistingPrimaryKey={hasExistingPrimaryKey}
          isReplacingPrimaryKey={isReplacingPrimaryKey}
          primaryKeyInput={primaryKeyInput}
          apiKeys={apiKeys}
          keyStrategy={keyStrategy}
          isReadOnly={props.isReadOnly}
          onBaseUrlChange={setBaseUrl}
          onStartReplacePrimaryKey={() => setIsReplacingPrimaryKey(true)}
          onCancelReplacePrimaryKey={() => {
            setIsReplacingPrimaryKey(false)
            setPrimaryKeyInput('')
          }}
          onPrimaryKeyInputChange={setPrimaryKeyInput}
          onChangeApiKeys={setApiKeys}
          onChangeKeyStrategy={setKeyStrategy}
        />

        <SourceModelsSection
          rpcClient={props.rpcClient}
          models={models}
          modelsError={errors.models}
          protocolId={primaryProtocol.protocolId}
          effectiveBaseUrl={effectiveDiscoveryUrl}
          discoveryApiKey={effectiveDiscoveryKey}
          customProtocols={props.gateway.customProtocols}
          isReadOnly={props.isReadOnly}
          onChangeModels={setModels}
        />

        <SourceWireOverridesSection
          rpcClient={props.rpcClient}
          draft={wireOverridesDraft}
          preservedTransformExpr={props.editingSource?.protocols[0]?.wireOverrides?.transformExpr}
          protocolId={primaryProtocol.protocolId}
          effectiveBaseUrl={effectiveDiscoveryUrl}
          sampleModelId={firstModelSample}
          customProtocols={props.gateway.customProtocols}
          isReadOnly={props.isReadOnly}
          onChange={setWireOverridesDraft}
        />
      </form>
    </StudioModal>
  )
}
