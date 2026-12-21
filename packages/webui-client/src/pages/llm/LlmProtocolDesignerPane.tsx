/**
 * Protocol designer tab (`protocols`) for `@elysia-ai/plugin-llm`: lists the 4 read-only
 * built-in protocols with one-click cloning alongside user-defined custom protocols.
 */

import { useMutation, useQuery } from '@tanstack/react-query'
import { Copy, Pencil, Plus, Trash2 } from 'lucide-react'
import { motion } from 'motion/react'
import { type JSX, useMemo, useState } from 'react'
import { ConfirmDialog } from '../../components/ConfirmDialog.tsx'
import {
  LunarDiamondDot,
  type LunarTone,
  StudioButton,
  useStudioToast,
} from '../../components/ui/index.ts'
import { TRANSITION_FEATHER_SETTLE } from '../../lib/motion.ts'
import { type ControlPlaneRpcClient, defaultRpcClient } from '../../lib/rpc-client.ts'
import {
  LlmProtocolEditorModal,
  type ProtocolEditorDraftTarget,
} from './LlmProtocolEditorModal.tsx'
import {
  type BuiltinProtocolSummary,
  callGetBuiltinProtocolPackage,
  callListBuiltinProtocols,
  extractCustomProtocolDisplayName,
  formatLlmErrorMessage,
  isFullProtocolPackage,
  isPlainRecord,
  type LlmGatewayConfig,
  readTrimmedNonEmptyString,
  resolveCustomProtocolKey,
} from './llm-rpc.ts'
import {
  computeRowStaggerDelay,
  LLM_ROW_ENTRANCE_ANIMATE,
  LLM_ROW_ENTRANCE_INITIAL,
  LlmEmptyState,
} from './llm-shared.tsx'
import {
  type CustomProtocolVerificationStatus,
  useCustomProtocolVerification,
  useLlmGatewayConfig,
} from './use-llm-gateway.ts'

const INITIAL_COPY_SUFFIX = 2
const BUILTIN_PROTOCOLS_QUERY_KEY = ['webui', 'llmSource', 'listBuiltinProtocols'] as const
const CLONE_ERROR_FALLBACK = '读取内置协议失败'
const PROTOCOL_ROW_CLASS =
  'flex flex-wrap items-center justify-between gap-3 py-3 px-1 studio-hairline-b hover:bg-[var(--studio-surface-hover)] transition-colors'

/** Props accepted by {@link LlmProtocolDesignerPane}. */
export interface LlmProtocolDesignerPaneProps {
  readonly rpcClient?: ControlPlaneRpcClient
  readonly isReadOnly?: boolean
}

const TONE_BY_VERIFICATION: Readonly<Record<CustomProtocolVerificationStatus, LunarTone>> = {
  ok: 'ok',
  failed: 'danger',
  unchecked: 'idle',
}

function buildUniqueCopyId(baseId: string, existingKeys: ReadonlySet<string>): string {
  const initialCandidate = `${baseId}-copy`
  if (!existingKeys.has(initialCandidate)) return initialCandidate
  let suffix = INITIAL_COPY_SUFFIX
  while (existingKeys.has(`${initialCandidate}-${String(suffix)}`)) {
    suffix += 1
  }
  return `${initialCandidate}-${String(suffix)}`
}

function countProtocolReferences(gateway: LlmGatewayConfig, protocolKey: string): number {
  let count = 0
  for (const source of gateway.sources) {
    const isInProtocols = source.protocols.some(
      (item) => resolveCustomProtocolKey(item.protocolId) === protocolKey,
    )
    const isInModels = source.models.some(
      (entry) =>
        typeof entry !== 'string' &&
        entry.protocolId !== undefined &&
        entry.protocolId.length > 0 &&
        resolveCustomProtocolKey(entry.protocolId) === protocolKey,
    )
    if (isInProtocols || isInModels) {
      count += 1
    }
  }
  return count
}

function CustomProtocolRow(props: {
  readonly protocolKey: string
  readonly rawEntry: Readonly<Record<string, unknown>>
  readonly index: number
  readonly status: CustomProtocolVerificationStatus
  readonly refCount: number
  readonly isReadOnly: boolean
  readonly isSaving: boolean
  readonly onEdit: () => void
  readonly onDelete: () => void
}): JSX.Element {
  const displayName = extractCustomProtocolDisplayName(props.protocolKey, props.rawEntry)
  const staggerDelay = computeRowStaggerDelay(props.index)

  return (
    <motion.div
      initial={LLM_ROW_ENTRANCE_INITIAL}
      animate={LLM_ROW_ENTRANCE_ANIMATE}
      transition={{ ...TRANSITION_FEATHER_SETTLE, delay: staggerDelay }}
      data-testid={`custom-protocol-row-${props.protocolKey}`}
      className={PROTOCOL_ROW_CLASS}
    >
      <div className="flex items-center gap-3 min-w-0">
        <LunarDiamondDot tone={TONE_BY_VERIFICATION[props.status]} />
        <div className="min-w-0">
          <div className="text-xs font-semibold text-[var(--studio-ink-primary)] truncate">
            {displayName}
          </div>
          <div className="studio-mono text-[11px] text-[var(--studio-ink-faint)] truncate">
            {props.protocolKey}
          </div>
        </div>
      </div>

      <div className="flex items-center gap-3">
        <span className="text-xs text-[var(--studio-ink-muted)] tabular-nums">
          被 {props.refCount} 个模型源使用
        </span>
        <StudioButton
          variant="ghost"
          size="sm"
          isIconOnly
          icon={Pencil}
          aria-label={`编辑协议 ${displayName}`}
          title="编辑"
          onClick={props.onEdit}
        />
        <StudioButton
          variant="danger-ghost"
          size="sm"
          isIconOnly
          icon={Trash2}
          disabled={props.isReadOnly || props.refCount > 0 || props.isSaving}
          aria-label={`删除协议 ${displayName}`}
          title={props.refCount > 0 ? '仍有模型源在使用' : '删除'}
          onClick={props.onDelete}
        />
      </div>
    </motion.div>
  )
}

function BuiltinProtocolRow(props: {
  readonly item: BuiltinProtocolSummary
  readonly index: number
  readonly isCloning: boolean
  readonly isReadOnly: boolean
  readonly onClone: (item: BuiltinProtocolSummary) => void
}): JSX.Element {
  const staggerDelay = computeRowStaggerDelay(props.index)
  return (
    <motion.div
      initial={LLM_ROW_ENTRANCE_INITIAL}
      animate={LLM_ROW_ENTRANCE_ANIMATE}
      transition={{ ...TRANSITION_FEATHER_SETTLE, delay: staggerDelay }}
      data-testid={`builtin-protocol-row-${props.item.protocolId}`}
      className={PROTOCOL_ROW_CLASS}
    >
      <div className="flex flex-wrap items-center gap-3 min-w-0">
        <span className="text-xs font-semibold text-[var(--studio-ink-primary)] w-40">
          {props.item.displayName}
        </span>
        <span className="studio-mono text-[11px] text-[var(--studio-ink-muted)] truncate">
          {props.item.family} · {props.item.generationPath}
        </span>
      </div>
      <div className="flex items-center gap-3">
        <span className="text-[11px] text-[var(--studio-ink-faint)]">
          {props.item.requiresApiKey ? '需要 API Key' : '可免密钥'}
        </span>
        <StudioButton
          variant="ghost"
          size="xs"
          icon={Copy}
          isLoading={props.isCloning}
          disabled={props.isReadOnly}
          onClick={() => props.onClone(props.item)}
        >
          创建副本
        </StudioButton>
      </div>
    </motion.div>
  )
}

/**
 * Protocol designer pane surfacing built-in protocols (with one-click copy) and
 * custom protocol packages managed inside `@elysia-ai/plugin-llm`.
 */
export function LlmProtocolDesignerPane(props: LlmProtocolDesignerPaneProps): JSX.Element {
  const rpcClient = props.rpcClient ?? defaultRpcClient
  const isReadOnly = props.isReadOnly ?? false
  const pushToast = useStudioToast()
  const { gateway, isSaving, saveGateway } = useLlmGatewayConfig(rpcClient)

  const [cloningProtocolId, setCloningProtocolId] = useState<string | null>(null)
  const [editorTarget, setEditorTarget] = useState<ProtocolEditorDraftTarget | null>(null)
  const [deletingKey, setDeletingKey] = useState<string | null>(null)

  const builtinQuery = useQuery({
    queryKey: BUILTIN_PROTOCOLS_QUERY_KEY,
    queryFn: ({ signal }) => callListBuiltinProtocols(rpcClient, signal),
  })

  const customStatuses = useCustomProtocolVerification(rpcClient, gateway.customProtocols)
  const customEntries = useMemo(
    () => Object.entries(gateway.customProtocols),
    [gateway.customProtocols],
  )
  const existingKeys = useMemo(
    () => new Set(Object.keys(gateway.customProtocols)),
    [gateway.customProtocols],
  )

  const cloneMutation = useMutation({
    mutationFn: async (item: BuiltinProtocolSummary) => {
      setCloningProtocolId(item.protocolId)
      const pkg = await callGetBuiltinProtocolPackage(rpcClient, item.protocolId)
      return { item, pkg }
    },
    onSuccess: ({ item, pkg }) => {
      const parsed = JSON.parse(pkg.packageJson) as Record<string, unknown>
      const spec = isPlainRecord(parsed.spec) ? parsed.spec : {}
      const baseId = readTrimmedNonEmptyString(spec.id) ?? item.protocolId
      const copyId = buildUniqueCopyId(baseId, existingKeys)
      const clonedPackage: Record<string, unknown> = {
        ...parsed,
        spec: {
          ...spec,
          id: copyId,
          name: `${item.displayName} 副本`,
        },
      }
      setEditorTarget({
        mode: 'full',
        editingKey: null,
        initialPackage: clonedPackage,
      })
    },
    onError: (error: unknown) => {
      pushToast({
        message: formatLlmErrorMessage(error, CLONE_ERROR_FALLBACK),
        tone: 'error',
      })
    },
    onSettled: () => {
      setCloningProtocolId(null)
    },
  })

  const handleConfirmDelete = async (): Promise<void> => {
    if (deletingKey === null) return
    const nextProtocols = { ...gateway.customProtocols }
    delete nextProtocols[deletingKey]
    try {
      await saveGateway(
        { ...gateway, customProtocols: nextProtocols },
        { successMessage: `已删除自定义协议「${deletingKey}」` },
      )
      setDeletingKey(null)
    } catch {
      // Toast handled by useLlmGatewayConfig.
    }
  }

  const builtinItems = builtinQuery.data?.items ?? []
  const deletingProtocolName =
    deletingKey !== null
      ? extractCustomProtocolDisplayName(deletingKey, gateway.customProtocols[deletingKey] ?? {})
      : ''

  return (
    <div className="space-y-8" data-testid="llm-protocol-designer-pane">
      <section className="space-y-2">
        <h3 className="studio-overline">内置协议</h3>
        <div className="studio-hairline-t">
          {builtinItems.map((item, index) => (
            <BuiltinProtocolRow
              key={item.protocolId}
              item={item}
              index={index}
              isCloning={cloningProtocolId === item.protocolId}
              isReadOnly={isReadOnly}
              onClone={(target) => cloneMutation.mutate(target)}
            />
          ))}
        </div>
      </section>

      <section className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h3 className="studio-overline">自定义协议</h3>
          <StudioButton
            variant="primary"
            size="sm"
            icon={Plus}
            disabled={isReadOnly}
            onClick={() =>
              setEditorTarget({
                mode: 'quick',
                editingKey: null,
                initialPackage: null,
              })
            }
          >
            新建协议
          </StudioButton>
        </div>

        {customEntries.length === 0 ? (
          <LlmEmptyState title="还没有自定义协议" headingLevel="h4" isCompact />
        ) : (
          <div className="studio-hairline-t">
            {customEntries.map(([key, rawEntry], index) => (
              <CustomProtocolRow
                key={key}
                protocolKey={key}
                rawEntry={rawEntry}
                index={index}
                status={customStatuses[key] ?? 'unchecked'}
                refCount={countProtocolReferences(gateway, key)}
                isReadOnly={isReadOnly}
                isSaving={isSaving}
                onEdit={() =>
                  setEditorTarget({
                    mode: isFullProtocolPackage(rawEntry) ? 'full' : 'quick',
                    editingKey: key,
                    initialPackage: rawEntry,
                  })
                }
                onDelete={() => setDeletingKey(key)}
              />
            ))}
          </div>
        )}
      </section>

      <LlmProtocolEditorModal
        isOpen={editorTarget !== null}
        target={editorTarget}
        gateway={gateway}
        rpcClient={rpcClient}
        isReadOnly={isReadOnly}
        isSaving={isSaving}
        onClose={() => setEditorTarget(null)}
        onSaveGateway={async (nextGateway, successMessage) => {
          await saveGateway(nextGateway, { successMessage })
        }}
      />

      <ConfirmDialog
        isOpen={deletingKey !== null}
        title={`删除自定义协议「${deletingProtocolName}」？`}
        description="删除后该协议将不可再被模型源选用。"
        confirmLabel="确认删除"
        tone="danger"
        isPending={isSaving}
        onCancel={() => setDeletingKey(null)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </div>
  )
}
