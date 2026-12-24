/**
 * Dual-mode custom protocol designer modal (`快速映射` and `完整协议包`) with
 * offline verification, clickable issue navigation, and live HTTP request preview.
 */

import { useMutation } from '@tanstack/react-query'
import { Eye, ShieldCheck } from 'lucide-react'
import { type JSX, useEffect, useState } from 'react'
import {
  LunarDiamondDot,
  StudioButton,
  StudioInput,
  StudioModal,
  StudioSegmentedControl,
  type StudioSegmentOption,
} from '../../components/ui/index.ts'
import { DEFAULT_PREVIEW_MODEL_ID } from '../../lib/llm-endpoint-preview.ts'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import {
  CUSTOM_PROTOCOL_PREFIX,
  callPreviewWire,
  callVerifyCustomProtocol,
  formatLlmErrorMessage,
  isFullProtocolPackage,
  isPlainRecord,
  type LlmGatewayConfig,
  type PreviewWireOutput,
  readTrimmedNonEmptyString,
  resolveCustomProtocolKey,
  type SimpleCustomProtocolSpec,
  type VerifyCustomProtocolOutput,
} from './llm-rpc.ts'
import { ProtocolPackageEditor, type ProtocolPackageTab } from './ProtocolPackageEditor.tsx'
import {
  createDefaultQuickProtocolDraft,
  fromSimpleCustomProtocolSpec,
  ProtocolQuickForm,
  type QuickProtocolFormDraft,
  toSimpleCustomProtocolSpec,
} from './ProtocolQuickForm.tsx'
import { WirePreviewPanel } from './WirePreviewPanel.tsx'

/** Active editing mode inside {@link LlmProtocolEditorModal}. */
export type ProtocolEditorMode = 'quick' | 'full'

const EDITOR_MODE_LAYOUT_GROUP = 'protocol-editor-mode'
const JSON_INDENT_SPACES = 2
const HASH_PREVIEW_LENGTH = 8
const DEFAULT_PREVIEW_BASE_URL = 'https://api.example.com'
const DEFAULT_CUSTOM_PROTOCOL_KEY = 'custom-protocol'
const VERIFY_ERROR_FALLBACK = '请检查协议定义'
const PREVIEW_ERROR_FALLBACK = '请检查协议映射与测试地址'

const EDITOR_MODE_OPTIONS: readonly StudioSegmentOption<ProtocolEditorMode>[] = [
  { value: 'quick', label: '快速映射' },
  { value: 'full', label: '完整协议包' },
]

const EMPTY_FULL_PACKAGE = {
  schemaVersion: 5,
  spec: {
    id: 'my-custom-protocol',
    name: '自定义协议',
    version: '1.0.0',
    family: 'custom_protocol',
    wireVersion: 'v1',
    documents: {},
    operations: {},
  },
  mapping: {
    coreVersion: 2,
    dslVersion: 3,
    native: { preserve: false },
    capabilities: {},
    directions: {},
    operations: {},
    samples: [],
  },
}

/** Initial payload describing whether the modal creates, clones, or edits a protocol. */
export interface ProtocolEditorDraftTarget {
  readonly mode: ProtocolEditorMode
  readonly editingKey: string | null
  readonly initialPackage: Readonly<Record<string, unknown>> | null
}

/** Props accepted by {@link LlmProtocolEditorModal}. */
export interface LlmProtocolEditorModalProps {
  readonly isOpen: boolean
  readonly target: ProtocolEditorDraftTarget | null
  readonly gateway: LlmGatewayConfig
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
  readonly isSaving: boolean
  readonly onClose: () => void
  readonly onSaveGateway: (nextGateway: LlmGatewayConfig, successMessage: string) => Promise<void>
}

function formatJson(value: unknown): string {
  return JSON.stringify(value, null, JSON_INDENT_SPACES)
}

function tryParseJsonObject(raw: string):
  | {
      readonly isOk: true
      readonly value: Record<string, unknown>
    }
  | {
      readonly isOk: false
      readonly error: string
    } {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainRecord(parsed)) {
      return { isOk: false, error: '根节点必须是 JSON 对象' }
    }
    return { isOk: true, value: parsed }
  } catch (error: unknown) {
    return { isOk: false, error: formatLlmErrorMessage(error, 'JSON 语法错误') }
  }
}

function resolveTabForIssuePath(path: string): ProtocolPackageTab {
  if (path.startsWith('/spec')) return 'spec'
  if (path.startsWith('/mapping')) return 'mapping'
  return 'full'
}

function ProtocolVerifyResultBanner(props: {
  readonly result: VerifyCustomProtocolOutput
  readonly mode: ProtocolEditorMode
  readonly onSelectIssueTab: (tab: ProtocolPackageTab) => void
}): JSX.Element {
  const { result } = props
  return (
    <div
      data-testid="llm-protocol-verify-result"
      className={`rounded-[var(--studio-radius-sm)] border p-3 text-xs space-y-1.5 ${
        result.isOk
          ? 'border-[var(--studio-ok-border)] bg-[var(--studio-ok-soft)] text-[var(--studio-ok)]'
          : 'border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]'
      }`}
    >
      {result.isOk ? (
        <div className="flex items-center gap-2 font-medium">
          <LunarDiamondDot tone="ok" />
          <span>
            校验通过
            {result.hash ? ` · ${result.hash.slice(0, HASH_PREVIEW_LENGTH)}` : ''}
          </span>
        </div>
      ) : (
        <ul className="space-y-1">
          {result.issues.map((issue, index) => (
            <li key={`${issue.path}-${String(index)}`}>
              <button
                type="button"
                onClick={() => {
                  if (props.mode === 'full') {
                    props.onSelectIssueTab(resolveTabForIssuePath(issue.path))
                  }
                }}
                className="text-left hover:underline cursor-pointer"
              >
                <span className="studio-mono font-semibold">{issue.path}</span> · {issue.reason}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function ProtocolVerificationSection(props: {
  readonly mode: ProtocolEditorMode
  readonly previewModel: string
  readonly previewBaseUrl: string
  readonly isDisabled: boolean
  readonly isVerifying: boolean
  readonly isPreviewing: boolean
  readonly verifyError: Error | null
  readonly verifyResult: VerifyCustomProtocolOutput | null
  readonly previewError: Error | null
  readonly previewData?: PreviewWireOutput
  readonly onPreviewModelChange: (value: string) => void
  readonly onPreviewBaseUrlChange: (value: string) => void
  readonly onVerify: () => void
  readonly onPreview: () => void
  readonly onSelectIssueTab: (tab: ProtocolPackageTab) => void
}): JSX.Element {
  return (
    <div className="pt-4 studio-hairline-t space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <StudioButton
          variant="secondary"
          size="sm"
          icon={ShieldCheck}
          isLoading={props.isVerifying}
          disabled={props.isDisabled}
          data-testid="llm-protocol-verify-btn"
          onClick={props.onVerify}
        >
          校验
        </StudioButton>

        <StudioInput
          size="sm"
          isMono
          aria-label="预览测试模型标识"
          value={props.previewModel}
          onChange={(event) => props.onPreviewModelChange(event.target.value)}
          placeholder="模型标识"
          className="w-32"
        />
        <StudioInput
          size="sm"
          isMono
          type="url"
          aria-label="预览测试接口地址"
          value={props.previewBaseUrl}
          onChange={(event) => props.onPreviewBaseUrlChange(event.target.value)}
          placeholder={DEFAULT_PREVIEW_BASE_URL}
          className="w-56"
        />
        <StudioButton
          variant="ghost"
          size="sm"
          icon={Eye}
          isLoading={props.isPreviewing}
          disabled={props.isDisabled}
          onClick={props.onPreview}
        >
          预览请求
        </StudioButton>
      </div>

      {props.verifyError !== null && (
        <p role="alert" className="text-xs text-[var(--studio-danger)]">
          校验请求失败：{formatLlmErrorMessage(props.verifyError, VERIFY_ERROR_FALLBACK)}
        </p>
      )}

      {props.verifyResult !== null && (
        <ProtocolVerifyResultBanner
          result={props.verifyResult}
          mode={props.mode}
          onSelectIssueTab={props.onSelectIssueTab}
        />
      )}

      {props.previewError !== null && (
        <p role="alert" className="text-xs text-[var(--studio-danger)]">
          预览请求失败：{formatLlmErrorMessage(props.previewError, PREVIEW_ERROR_FALLBACK)}
        </p>
      )}

      {props.previewData !== undefined && <WirePreviewPanel preview={props.previewData} />}
    </div>
  )
}

/**
 * Dual-mode custom protocol editor enforcing offline verification prior to saving.
 */
export function LlmProtocolEditorModal(props: LlmProtocolEditorModalProps): JSX.Element {
  const [mode, setMode] = useState<ProtocolEditorMode>('quick')
  const [quickDraft, setQuickDraft] = useState<QuickProtocolFormDraft>(
    createDefaultQuickProtocolDraft,
  )
  const [activePackageTab, setActivePackageTab] = useState<ProtocolPackageTab>('spec')
  const [fullJsonText, setFullJsonText] = useState(() => formatJson(EMPTY_FULL_PACKAGE))
  const [specJsonText, setSpecJsonText] = useState(() => formatJson(EMPTY_FULL_PACKAGE.spec))
  const [mappingJsonText, setMappingJsonText] = useState(() =>
    formatJson(EMPTY_FULL_PACKAGE.mapping),
  )
  const [jsonSyntaxError, setJsonSyntaxError] = useState<string | null>(null)
  const [verifyResult, setVerifyResult] = useState<VerifyCustomProtocolOutput | null>(null)
  const [isEditedSinceVerify, setIsEditedSinceVerify] = useState(false)
  const [previewBaseUrl, setPreviewBaseUrl] = useState(DEFAULT_PREVIEW_BASE_URL)
  const [previewModel, setPreviewModel] = useState(DEFAULT_PREVIEW_MODEL_ID)

  const { isOpen, target } = props
  useEffect(() => {
    if (!isOpen || !target) return
    setMode(target.mode)
    setVerifyResult(null)
    setIsEditedSinceVerify(false)
    setJsonSyntaxError(null)
    setActivePackageTab('spec')

    const initial = target.initialPackage
    const isFull = initial !== null && isFullProtocolPackage(initial)
    const nextPackage = isFull ? initial : EMPTY_FULL_PACKAGE
    setFullJsonText(formatJson(nextPackage))
    setSpecJsonText(formatJson(nextPackage.spec))
    setMappingJsonText(formatJson(nextPackage.mapping))
    setQuickDraft(
      !isFull && initial
        ? fromSimpleCustomProtocolSpec(initial as unknown as SimpleCustomProtocolSpec)
        : createDefaultQuickProtocolDraft(),
    )
  }, [isOpen, target])

  const markDraftEdited = (): void => {
    if (verifyResult !== null) {
      setIsEditedSinceVerify(true)
    }
  }

  const verifyMutation = useMutation({
    mutationFn: () => {
      if (mode === 'quick') {
        return callVerifyCustomProtocol(props.rpcClient, {
          simpleSpec: toSimpleCustomProtocolSpec(quickDraft),
        })
      }
      return callVerifyCustomProtocol(props.rpcClient, { rawJson: fullJsonText })
    },
    onSuccess: (result) => {
      setVerifyResult(result)
      setIsEditedSinceVerify(false)
    },
  })

  const buildCurrentPackageDraft = (): {
    readonly key: string
    readonly payload: Record<string, unknown>
  } | null => {
    if (mode === 'quick') {
      const spec = toSimpleCustomProtocolSpec(quickDraft)
      return {
        key: spec.id,
        payload: spec as unknown as Record<string, unknown>,
      }
    }
    const parsed = tryParseJsonObject(fullJsonText)
    if (!parsed.isOk) return null
    const specId = isPlainRecord(parsed.value.spec)
      ? readTrimmedNonEmptyString(parsed.value.spec.id)
      : undefined
    const fallbackId = verifyResult?.protocolId
      ? resolveCustomProtocolKey(verifyResult.protocolId)
      : DEFAULT_CUSTOM_PROTOCOL_KEY
    return { key: specId ?? fallbackId, payload: parsed.value }
  }

  const previewMutation = useMutation({
    mutationFn: () => {
      const draft = buildCurrentPackageDraft()
      if (!draft?.key) {
        throw new Error('请先填写有效的协议标识或协议包 JSON')
      }
      return callPreviewWire(props.rpcClient, {
        protocolId: `${CUSTOM_PROTOCOL_PREFIX}${draft.key}`,
        baseUrl: previewBaseUrl.trim() || DEFAULT_PREVIEW_BASE_URL,
        model: previewModel.trim() || DEFAULT_PREVIEW_MODEL_ID,
        customProtocols: { [draft.key]: draft.payload },
      })
    },
  })

  const handleModeChange = (nextMode: ProtocolEditorMode): void => {
    if (nextMode === mode) return
    setMode(nextMode)
    setJsonSyntaxError(null)
    markDraftEdited()
  }

  const handlePackageTabChange = (nextTab: ProtocolPackageTab): void => {
    setActivePackageTab(nextTab)
    setJsonSyntaxError(null)
  }

  const handlePackageTextChange = (nextText: string): void => {
    markDraftEdited()
    if (activePackageTab === 'full') {
      setFullJsonText(nextText)
      const parsed = tryParseJsonObject(nextText)
      if (!parsed.isOk) {
        setJsonSyntaxError(parsed.error)
        return
      }
      setJsonSyntaxError(null)
      if (parsed.value.spec !== undefined) setSpecJsonText(formatJson(parsed.value.spec))
      if (parsed.value.mapping !== undefined) setMappingJsonText(formatJson(parsed.value.mapping))
      return
    }

    if (activePackageTab === 'spec') {
      setSpecJsonText(nextText)
    } else {
      setMappingJsonText(nextText)
    }

    const parsedPart = tryParseJsonObject(nextText)
    if (!parsedPart.isOk) {
      setJsonSyntaxError(parsedPart.error)
      return
    }
    const parsedFull = tryParseJsonObject(fullJsonText)
    const basePackage = parsedFull.isOk ? parsedFull.value : { ...EMPTY_FULL_PACKAGE }
    const nextPackage = {
      ...basePackage,
      [activePackageTab === 'spec' ? 'spec' : 'mapping']: parsedPart.value,
    }
    setJsonSyntaxError(null)
    setFullJsonText(formatJson(nextPackage))
  }

  const activePackageText =
    activePackageTab === 'spec'
      ? specJsonText
      : activePackageTab === 'mapping'
        ? mappingJsonText
        : fullJsonText

  const canSave =
    !props.isReadOnly &&
    !props.isSaving &&
    jsonSyntaxError === null &&
    verifyResult?.isOk === true &&
    !isEditedSinceVerify

  const handleSave = async (): Promise<void> => {
    if (!canSave) return
    const draft = buildCurrentPackageDraft()
    if (!draft?.key) return

    const nextProtocols = { ...props.gateway.customProtocols }
    const editingKey = props.target?.editingKey ?? null
    if (editingKey !== null && editingKey !== draft.key) {
      delete nextProtocols[editingKey]
    }
    nextProtocols[draft.key] = draft.payload

    try {
      await props.onSaveGateway(
        { ...props.gateway, customProtocols: nextProtocols },
        `已保存自定义协议「${draft.key}」`,
      )
      props.onClose()
    } catch {
      // Toast handled by useLlmGatewayConfig.
    }
  }

  const isEditingExisting = Boolean(props.target?.editingKey)

  return (
    <StudioModal
      isOpen={props.isOpen}
      onClose={props.onClose}
      isDismissible={!props.isSaving}
      size="xl"
      title={isEditingExisting ? '编辑自定义协议' : '新建自定义协议'}
      testId="llm-protocol-editor-modal"
      footer={
        <>
          <StudioButton
            variant="secondary"
            size="sm"
            disabled={props.isSaving}
            onClick={props.onClose}
          >
            取消
          </StudioButton>
          {!props.isReadOnly && (
            <StudioButton
              variant="primary"
              size="sm"
              isLoading={props.isSaving}
              disabled={!canSave}
              data-testid="llm-protocol-save-btn"
              onClick={() => void handleSave()}
            >
              保存
            </StudioButton>
          )}
        </>
      }
    >
      <div className="space-y-4 pt-1">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <StudioSegmentedControl
            options={EDITOR_MODE_OPTIONS}
            value={mode}
            onChange={handleModeChange}
            layoutGroupId={EDITOR_MODE_LAYOUT_GROUP}
            ariaLabel="协议编辑模式"
            size="sm"
            testId="protocol-editor-mode"
          />
          {isEditedSinceVerify && (
            <span className="text-xs text-[var(--studio-warn)]">内容已修改，请重新校验</span>
          )}
        </div>

        {mode === 'quick' ? (
          <ProtocolQuickForm
            draft={quickDraft}
            isReadOnly={props.isReadOnly}
            onChange={(next) => {
              setQuickDraft(next)
              markDraftEdited()
            }}
          />
        ) : (
          <ProtocolPackageEditor
            activeTab={activePackageTab}
            text={activePackageText}
            syntaxError={jsonSyntaxError}
            isReadOnly={props.isReadOnly}
            onSelectTab={handlePackageTabChange}
            onChangeText={handlePackageTextChange}
          />
        )}

        <ProtocolVerificationSection
          mode={mode}
          previewModel={previewModel}
          previewBaseUrl={previewBaseUrl}
          isDisabled={jsonSyntaxError !== null}
          isVerifying={verifyMutation.isPending}
          isPreviewing={previewMutation.isPending}
          verifyError={verifyMutation.error}
          verifyResult={verifyResult}
          previewError={previewMutation.error}
          previewData={previewMutation.data}
          onPreviewModelChange={setPreviewModel}
          onPreviewBaseUrlChange={setPreviewBaseUrl}
          onVerify={() => verifyMutation.mutate()}
          onPreview={() => previewMutation.mutate()}
          onSelectIssueTab={setActivePackageTab}
        />
      </div>
    </StudioModal>
  )
}
