import type {
  ControlPlaneConfigPatchResult,
  ControlPlaneConfigRevision,
  ControlPlaneConfigValidationIssue,
  ControlPlaneEntryRecord,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { History, Power, RotateCw } from 'lucide-react'
import { type JSX, useState } from 'react'
import { JsoncEditor, type JsoncEditorPatchRequest } from '../components/JsoncEditor.tsx'
import {
  type ControlPlaneRpcClient,
  isConfigConflictError,
  RpcClientError,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'

const REVISIONS_FETCH_LIMIT = 15
const PLUGINS_FETCH_LIMIT = 100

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
      {props.entries.map((entry) => (
        <div key={entry.id} className="py-2 flex items-center justify-between gap-2 text-xs">
          <div className="min-w-0">
            <div className="studio-mono font-medium truncate">{entry.id}</div>
            <div className="text-[11px] text-[var(--studio-ink-muted)] truncate">
              {entry.plugin} · {entry.status}
            </div>
          </div>
          {!props.isReadOnly && (
            <div className="shrink-0 flex items-center gap-1">
              <button
                type="button"
                aria-label={`热重载 ${entry.id}`}
                onClick={() => props.onReload(entry.id)}
                className="p-1 rounded border border-[var(--studio-hairline)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
              >
                <RotateCw className="w-3 h-3" />
              </button>
              <button
                type="button"
                aria-label={`启停 ${entry.id}`}
                onClick={() => props.onToggle(entry.id, !entry.enabled)}
                className={`p-1 rounded border cursor-pointer ${
                  entry.enabled
                    ? 'border-[var(--studio-ok-border)] text-[var(--studio-ok)]'
                    : 'border-[var(--studio-hairline)] text-[var(--studio-ink-muted)]'
                }`}
              >
                <Power className="w-3 h-3" />
              </button>
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

function RevisionHistoryRail(props: {
  readonly source: 'db' | 'backup'
  readonly revisions: readonly ControlPlaneConfigRevision[]
}): JSX.Element {
  return (
    <div className="space-y-2 pt-4 studio-hairline-t">
      <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--studio-ink-muted)] flex items-center gap-1.5">
        <History className="w-3.5 h-3.5" />
        修订历史 ({props.source})
      </h2>
      <div className="divide-y divide-[var(--studio-hairline)]">
        {props.revisions.map((revision) => (
          <div key={revision.rev} className="py-2 text-xs">
            <div className="flex items-center justify-between studio-mono">
              <span>rev #{revision.rev}</span>
              <span className="text-[11px] text-[var(--studio-ink-muted)]">{revision.actor}</span>
            </div>
            <div className="text-[11px] text-[var(--studio-ink-secondary)] truncate mt-0.5">
              {revision.summary}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

function useConfigMutations(rpcClient: ControlPlaneRpcClient) {
  const queryClient = useQueryClient()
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
        void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.configMasked })
        void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.configRevisions })
      }
    },
    onError: (error) => {
      const issues = extractValidationIssuesFromError(error)
      if (issues.length > 0) setValidationIssues(issues)
      const message = isConfigConflictError(error)
        ? `并发写入冲突 (409 CONFIG_CONFLICT)：${error.message}`
        : error instanceof Error
          ? error.message
          : '配置提交失败'
      setConflictMessage(message)
      if (isConfigConflictError(error)) {
        void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.configMasked })
      }
    },
  })

  return {
    previewResult,
    validationIssues,
    conflictMessage,
    lastCommittedRev,
    setValidationIssues,
    patchMutation,
  }
}

function usePluginControlMutations(rpcClient: ControlPlaneRpcClient) {
  const queryClient = useQueryClient()
  const refreshPlugins = () =>
    void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.diagnosticsPlugins })

  const toggleMutation = useMutation({
    mutationFn: (payload: { readonly id: string; readonly enabled: boolean }) =>
      rpcClient.call('plugins/toggle', payload),
    onSuccess: refreshPlugins,
  })
  const reloadMutation = useMutation({
    mutationFn: (id: string) => rpcClient.call('plugins/reload', { id }),
    onSuccess: refreshPlugins,
  })
  const secretMutation = useMutation({
    mutationFn: (payload: { readonly key: string; readonly value: string }) =>
      rpcClient.call('secrets/setKey', payload),
    onSuccess: () =>
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.configMasked }),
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
 * View 2: Configuration & Plugin Management Studio with Form + JSONC editor, L0/L1/L2 preview,
 * `409 CONFIG_CONFLICT` protection, and revision history fallback (`db` or local backup).
 *
 * @param props - RPC client and RBAC read-only flag.
 * @returns Split borderless configuration workbench.
 */
export function ConfigPage(props: ConfigPageProps): JSX.Element {
  const { rpcClient, isReadOnly = false } = props
  const configMutations = useConfigMutations(rpcClient)
  const controls = usePluginControlMutations(rpcClient)
  const { configQuery, revisionsQuery, pluginsQuery } = useConfigPageQueries(rpcClient)
  const validateMutation = useMutation({
    mutationFn: (rawJsonc: string) => rpcClient.call('config/validate', { rawJsonc }),
    onSuccess: (result) => configMutations.setValidationIssues(result.issues),
  })

  return (
    <div className="grid grid-cols-1 xl:grid-cols-[1fr_340px] min-h-full">
      <div className="p-6 xl:studio-hairline-r">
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
        />
      </div>
      <aside className="p-5 space-y-6 bg-[var(--studio-surface)]">
        <div className="space-y-2">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--studio-ink-muted)]">
            插件条目与 L1 单子树重载
          </h2>
          <PluginControlList
            entries={pluginsQuery.data?.items ?? []}
            isReadOnly={isReadOnly}
            onToggle={(id, enabled) => controls.toggleMutation.mutate({ id, enabled })}
            onReload={(id) => controls.reloadMutation.mutate(id)}
          />
        </div>
        <RevisionHistoryRail
          source={revisionsQuery.data?.source ?? 'backup'}
          revisions={revisionsQuery.data?.items ?? []}
        />
      </aside>
    </div>
  )
}
