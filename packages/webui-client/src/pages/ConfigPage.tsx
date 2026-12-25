import type {
  ControlPlaneConfigPatchResult,
  ControlPlaneConfigRevision,
  ControlPlaneConfigValidationIssue,
  ControlPlaneEntryRecord,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Power, RotateCw } from 'lucide-react'
import { type JSX, useState } from 'react'
import { JsoncEditor, type JsoncEditorPatchRequest } from '../components/JsoncEditor.tsx'
import {
  LunarDiamondDot,
  StudioBadge,
  StudioButton,
  StudioPageContainer,
  StudioPageHeader,
  StudioSectionCard,
  useStudioToast,
} from '../components/ui/index.ts'
import { ENTRY_STATUS_META, extractErrorMessage } from '../lib/display-labels.ts'
import {
  type ControlPlaneRpcClient,
  invalidateStudioQueryKeys,
  isConfigConflictError,
  RpcClientError,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'
import { useStudioStore } from '../lib/store.ts'

const REVISIONS_FETCH_LIMIT = 15
const PLUGINS_FETCH_LIMIT = 100
const PLUGIN_STATUS_DOT_SIZE_PX = 5
const CONFIG_PATCH_ERROR_FALLBACK = '配置提交失败'
const CONFIG_SAVE_INVALIDATE_KEYS: readonly (readonly unknown[])[] = [
  STUDIO_QUERY_KEYS.configMasked,
  STUDIO_QUERY_KEYS.configRevisions,
]

/** Props accepted by `ConfigPage`. */
export interface ConfigPageProps {
  /** Strongly typed RPC client for config, secrets, and plugin controls. */
  readonly rpcClient: ControlPlaneRpcClient
  /** Restricts write mutations when the current user has `observer` role. */
  readonly isReadOnly?: boolean
}

function extractValidationIssuesFromError(
  error: unknown,
): readonly ControlPlaneConfigValidationIssue[] {
  if (!(error instanceof RpcClientError) || !error.details) return []
  const rawIssues = error.details.issues
  if (!Array.isArray(rawIssues)) return []
  return rawIssues.filter(
    (item): item is ControlPlaneConfigValidationIssue =>
      item !== null &&
      typeof item === 'object' &&
      typeof (item as Readonly<Record<string, unknown>>).message === 'string' &&
      typeof (item as Readonly<Record<string, unknown>>).code === 'string',
  )
}

function PluginControlList(props: {
  readonly entries: readonly ControlPlaneEntryRecord[]
  readonly isReadOnly: boolean
  readonly onToggle: (id: string, isEnabled: boolean) => void
  readonly onReload: (id: string) => void
}): JSX.Element {
  return (
    <div className="divide-y divide-[var(--studio-hairline)]">
      {props.entries.map((entry) => {
        const statusMeta = ENTRY_STATUS_META[entry.status]
        return (
          <div key={entry.id} className="py-2 flex items-center justify-between gap-2 text-xs">
            <div className="min-w-0">
              <div className="studio-mono font-medium truncate">{entry.id}</div>
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--studio-ink-muted)] truncate">
                <LunarDiamondDot tone={statusMeta.tone} sizePx={PLUGIN_STATUS_DOT_SIZE_PX} />
                <span>{statusMeta.label}</span>
                <span className="truncate">· {entry.plugin}</span>
              </div>
            </div>
            {!props.isReadOnly && (
              <div className="shrink-0 flex items-center gap-1">
                <StudioButton
                  variant="ghost"
                  size="xs"
                  isIconOnly
                  icon={RotateCw}
                  aria-label={`热重载 ${entry.id}`}
                  title="重新加载此插件配置"
                  onClick={() => props.onReload(entry.id)}
                />
                <StudioButton
                  variant="ghost"
                  size="xs"
                  isIconOnly
                  icon={Power}
                  aria-label={`启停 ${entry.id}`}
                  title={entry.enabled ? '停用此插件条目' : '启用此插件条目'}
                  onClick={() => props.onToggle(entry.id, !entry.enabled)}
                  className={
                    entry.enabled ? 'text-[var(--studio-ok)]' : 'text-[var(--studio-ink-muted)]'
                  }
                />
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

function buildRevisionInspectorRecord(revision: ControlPlaneConfigRevision) {
  return {
    title: `修订版 #${String(revision.rev)}`,
    subtitle: `${revision.actor} · ${new Date(revision.createdAt).toLocaleString()}`,
    fields: {
      summary: revision.summary,
      changes: revision.patch,
    },
  }
}

function RevisionHistoryRail(props: {
  readonly source: 'db' | 'backup'
  readonly revisions: readonly ControlPlaneConfigRevision[]
  readonly onInspectRevision: (revision: ControlPlaneConfigRevision) => void
}): JSX.Element {
  const sourceLabel = props.source === 'db' ? '数据库' : '本地备份'
  return (
    <StudioSectionCard title={`修订历史 (${sourceLabel})`} isDivided bodyClassName="px-5 py-1">
      {props.revisions.map((revision) => {
        const hasDiff = revision.patch.length > 0
        const content = (
          <>
            <div className="flex items-center justify-between studio-mono">
              <span>修订版 #{revision.rev}</span>
              <span className="text-[11px] text-[var(--studio-ink-muted)]">{revision.actor}</span>
            </div>
            <div className="text-[11px] text-[var(--studio-ink-secondary)] truncate mt-0.5">
              {revision.summary}
            </div>
          </>
        )
        return hasDiff ? (
          <button
            key={revision.rev}
            type="button"
            onClick={() => props.onInspectRevision(revision)}
            className="w-full py-2.5 text-left text-xs hover:bg-[var(--studio-surface-hover)] rounded-[var(--studio-radius-xs)] px-1.5 -mx-1.5 cursor-pointer"
          >
            {content}
          </button>
        ) : (
          <div key={revision.rev} className="py-2.5 text-xs">
            {content}
          </div>
        )
      })}
    </StudioSectionCard>
  )
}

function useConfigMutations(rpcClient: ControlPlaneRpcClient) {
  const queryClient = useQueryClient()
  const toast = useStudioToast()
  const [previewResult, setPreviewResult] = useState<ControlPlaneConfigPatchResult | null>(null)
  const [validationIssues, setValidationIssues] = useState<
    readonly ControlPlaneConfigValidationIssue[]
  >([])
  const [conflictMessage, setConflictMessage] = useState<string | null>(null)
  const [lastCommittedRev, setLastCommittedRev] = useState<number | null>(null)

  const patchMutation = useMutation({
    mutationFn: (request: JsoncEditorPatchRequest) => {
      const rpcKey = request.isDryRun ? 'config/previewPatch' : 'config/patch'
      return 'rawJsonc' in request
        ? rpcClient.call(rpcKey, {
            expectedRev: request.expectedRev,
            summary: request.summary,
            rawJsonc: request.rawJsonc,
          })
        : rpcClient.call(rpcKey, {
            expectedRev: request.expectedRev,
            summary: request.summary,
            edits: request.edits,
          })
    },
    onSuccess: (result, variables) => {
      setConflictMessage(null)
      setValidationIssues([])
      setPreviewResult(result)
      if (!variables.isDryRun) {
        setLastCommittedRev(result.rev)
        toast({ tone: 'success', message: `已保存配置（修订版 #${String(result.rev)}）` })
        invalidateStudioQueryKeys(queryClient, CONFIG_SAVE_INVALIDATE_KEYS)
      }
    },
    onError: (error) => {
      const issues = extractValidationIssuesFromError(error)
      if (issues.length > 0) setValidationIssues(issues)
      if (isConfigConflictError(error)) {
        setConflictMessage(`配置已被其他人修改，请同步最新基线后重试：${error.message}`)
        void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.configMasked })
        return
      }
      setConflictMessage(extractErrorMessage(error, CONFIG_PATCH_ERROR_FALLBACK))
    },
  })

  return {
    previewResult,
    validationIssues,
    conflictMessage,
    lastCommittedRev,
    setValidationIssues,
    clearConflict: () => setConflictMessage(null),
    patchMutation,
  }
}

function usePluginControlMutations(rpcClient: ControlPlaneRpcClient) {
  const queryClient = useQueryClient()
  const toast = useStudioToast()
  const refreshPlugins = (): void => {
    void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.diagnosticsPlugins })
  }

  const toggleMutation = useMutation({
    mutationFn: (payload: { readonly id: string; readonly enabled: boolean }) =>
      rpcClient.call('plugins/toggle', payload),
    onSuccess: (_result, variables) => {
      toast({
        tone: 'success',
        message: `插件「${variables.id}」已${variables.enabled ? '启用' : '停用'}`,
      })
      refreshPlugins()
    },
  })
  const reloadMutation = useMutation({
    mutationFn: (id: string) => rpcClient.call('plugins/reload', { id }),
    onSuccess: (_result, id) => {
      toast({ tone: 'success', message: `已重新加载插件「${id}」` })
      refreshPlugins()
    },
  })
  const secretMutation = useMutation({
    mutationFn: (payload: { readonly key: string; readonly value: string }) =>
      rpcClient.call('secrets/setKey', payload),
    onSuccess: (_result, variables) => {
      toast({ tone: 'success', message: `已更新密钥「${variables.key}」` })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.configMasked })
    },
  })
  return { toggleMutation, reloadMutation, secretMutation }
}

function useConfigPageQueries(rpcClient: ControlPlaneRpcClient) {
  const configQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.configMasked,
    queryFn: ({ signal }) => rpcClient.call('config/getMasked', {}, signal),
  })
  const revisionsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.configRevisions,
    queryFn: ({ signal }) =>
      rpcClient.call('config/revisions', { limit: REVISIONS_FETCH_LIMIT }, signal),
  })
  const pluginsQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.diagnosticsPlugins,
    queryFn: ({ signal }) =>
      rpcClient.call('diagnostics/plugins', { limit: PLUGINS_FETCH_LIMIT }, signal),
  })
  return { configQuery, revisionsQuery, pluginsQuery }
}

/**
 * Configuration & Plugin Management Studio with dual-view Form + JSONC editor,
 * impact preview, conflict protection, and clickable revision history.
 *
 * @param props - RPC client and RBAC read-only flag.
 * @returns Split borderless configuration workbench.
 */
export function ConfigPage(props: ConfigPageProps): JSX.Element {
  const { rpcClient, isReadOnly = false } = props
  const openInspector = useStudioStore((state) => state.openInspector)
  const configMutations = useConfigMutations(rpcClient)
  const controls = usePluginControlMutations(rpcClient)
  const { configQuery, revisionsQuery, pluginsQuery } = useConfigPageQueries(rpcClient)
  const validateMutation = useMutation({
    mutationFn: (rawJsonc: string) => rpcClient.call('config/validate', { rawJsonc }),
    onSuccess: (result) => configMutations.setValidationIssues(result.issues),
  })

  return (
    <StudioPageContainer>
      <StudioPageHeader
        title="全局配置"
        badge={isReadOnly ? <StudioBadge tone="neutral">只读模式</StudioBadge> : undefined}
      />
      <div className="grid grid-cols-1 xl:grid-cols-[1fr_340px] gap-6 items-start">
        <StudioSectionCard bodyClassName="p-5">
          <JsoncEditor
            snapshot={configQuery.data ?? null}
            isReadOnly={isReadOnly}
            previewResult={configMutations.previewResult}
            validationIssues={configMutations.validationIssues}
            conflictMessage={configMutations.conflictMessage}
            lastCommittedRev={configMutations.lastCommittedRev}
            onValidateJsonc={validateMutation.mutate}
            onSubmitPatch={configMutations.patchMutation.mutate}
            onReplaceSecret={(key, value) => controls.secretMutation.mutate({ key, value })}
            onDismissConflict={configMutations.clearConflict}
          />
        </StudioSectionCard>
        <aside className="space-y-6">
          <StudioSectionCard title="插件运行控制" bodyClassName="px-5 py-1">
            <PluginControlList
              entries={pluginsQuery.data?.items ?? []}
              isReadOnly={isReadOnly}
              onToggle={(id, isEnabled) =>
                controls.toggleMutation.mutate({ id, enabled: isEnabled })
              }
              onReload={(id) => controls.reloadMutation.mutate(id)}
            />
          </StudioSectionCard>
          <RevisionHistoryRail
            source={revisionsQuery.data?.source ?? 'backup'}
            revisions={revisionsQuery.data?.items ?? []}
            onInspectRevision={(revision) => openInspector(buildRevisionInspectorRecord(revision))}
          />
        </aside>
      </div>
    </StudioPageContainer>
  )
}
