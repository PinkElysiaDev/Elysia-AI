import type {
  ControlPlanePluginEntryView,
  PluginsGetDetailOutput,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { SchemaFormNotifyFn } from '../../components/schema-form/index.ts'
import {
  executeWithNonConflictingRevRetry,
  isPluginEntryAbsent,
  isPluginEntryUnchangedInDetail,
  resolveConfigMutationError,
} from '../../lib/config-conflict-retry.ts'
import type { ControlPlaneRpcClient } from '../../lib/rpc-client.ts'
import type { DraftGuardBypassOptions } from '../../lib/unsaved-draft-diff.ts'
import { type PreviewImpactState, resolveImpactLevelLabel } from './helpers.ts'

const SAVE_CONFIG_ERROR_FALLBACK = '保存配置失败'
const CREATE_ENTRY_ERROR_FALLBACK = '创建实例失败'
const CLONE_ENTRY_ERROR_FALLBACK = '克隆实例失败'
const TOGGLE_ENTRY_ERROR_FALLBACK = '切换状态失败'
const RELOAD_ENTRY_ERROR_FALLBACK = '重载失败'
const DELETE_ENTRY_ERROR_FALLBACK = '删除实例失败'
const UNINSTALL_PLUGIN_ERROR_FALLBACK = '卸载插件失败'
const RESTART_REQUEST_ERROR_FALLBACK = '请求重启失败'
const NO_EDITABLE_ENTRY_ERROR = '尚未选择可编辑的插件实例'
const PLUGIN_DETAIL_NOT_LOADED_ERROR = '插件详情未加载'
const NO_SOURCE_ENTRY_ERROR = '未选择源实例'
const NO_SELECTED_ENTRY_ERROR = '未选择实例'
const BYPASS_DRAFT_GUARD_OPTIONS: DraftGuardBypassOptions = { shouldBypassDraftGuard: true }

function notifyMutationError(
  notify: SchemaFormNotifyFn,
  error: unknown,
  fallbackMessage: string,
): void {
  const feedback = resolveConfigMutationError(error, fallbackMessage)
  notify(feedback.message, feedback.tone)
}

/** Parameters accepted by {@link usePluginWorkbenchMutations}. */
export interface UsePluginWorkbenchMutationsParams {
  readonly rpcClient: ControlPlaneRpcClient
  readonly pluginOrEntryId: string
  readonly detail: PluginsGetDetailOutput | undefined
  readonly activeEntry: ControlPlanePluginEntryView | null
  readonly draftConfig: Record<string, unknown>
  readonly notify: SchemaFormNotifyFn
  readonly invalidatePluginQueries: () => void
  readonly onSelectEntryId: (entryId: string | null, options?: DraftGuardBypassOptions) => void
  readonly onPluginUninstalled?: () => void
  readonly onSetPreview: (next: PreviewImpactState | null) => void
  readonly onAfterSaveSync: () => void
  readonly onCloseDialogs: () => void
}

/**
 * Encapsulate control-plane mutations powering the plugin workbench (save, create, clone,
 * toggle, reload, delete, uninstall, and restart requests).
 */
export function usePluginWorkbenchMutations(params: UsePluginWorkbenchMutationsParams) {
  const queryClient = useQueryClient()

  const runWithRevRetry = <TResult>(
    detail: PluginsGetDetailOutput,
    execute: (expectedRev: number) => Promise<TResult>,
    canRetryWithFreshDetail: (freshDetail: PluginsGetDetailOutput) => boolean,
  ): Promise<TResult> =>
    executeWithNonConflictingRevRetry({
      rpcClient: params.rpcClient,
      queryClient,
      pluginOrEntryId: detail.packageName,
      cacheKeyPluginId: params.pluginOrEntryId,
      initialRev: detail.rev,
      execute,
      canRetryWithFreshDetail,
    })

  const handleEntryAdded = (
    entryId: string,
    successMessage: string,
    options?: DraftGuardBypassOptions,
  ): void => {
    params.onCloseDialogs()
    params.onSelectEntryId(entryId, options)
    params.notify(successMessage, 'success')
    params.invalidatePluginQueries()
  }

  const updateMutation = useMutation({
    mutationFn: async (options: {
      readonly isDryRun: boolean
      readonly shouldEnable?: boolean
    }) => {
      const { detail, activeEntry } = params
      if (!detail || !activeEntry) throw new Error(NO_EDITABLE_ENTRY_ERROR)
      return runWithRevRetry(
        detail,
        (expectedRev) =>
          params.rpcClient.call('plugins/updateEntry', {
            expectedRev,
            entryId: activeEntry.id,
            dryRun: options.isDryRun,
            summary: options.shouldEnable
              ? `Save and enable plugin "${activeEntry.id}" via Studio`
              : `Update plugin "${activeEntry.id}" config via Studio`,
            patch: options.shouldEnable
              ? { enabled: true, config: params.draftConfig }
              : { config: params.draftConfig },
          }),
        (freshDetail) => isPluginEntryUnchangedInDetail(freshDetail, activeEntry),
      )
    },
    onSuccess: (result, variables) => {
      params.onSetPreview({ result, isApplied: !variables.isDryRun })
      if (variables.isDryRun) return
      const levelText = resolveImpactLevelLabel(result.level)
      const displayName = params.detail?.manifest.displayName ?? params.activeEntry?.id
      params.notify(
        variables.shouldEnable
          ? `已保存并启用「${displayName}」（${levelText}）`
          : `已保存「${displayName}」配置（${levelText}）`,
        'success',
      )
      params.onAfterSaveSync()
      params.invalidatePluginQueries()
    },
    onError: (error: unknown) =>
      notifyMutationError(params.notify, error, SAVE_CONFIG_ERROR_FALLBACK),
  })

  const createEntryMutation = useMutation({
    mutationFn: async (input: {
      readonly entryId: string
      readonly isEnabled: boolean
      readonly config: Record<string, unknown>
      readonly isAdditionalDraft?: boolean
    }) => {
      const { detail } = params
      if (!detail) throw new Error(PLUGIN_DETAIL_NOT_LOADED_ERROR)
      return runWithRevRetry(
        detail,
        (expectedRev) =>
          params.rpcClient.call('plugins/createEntry', {
            expectedRev,
            summary: `Add plugin entry "${input.entryId}" (${detail.packageName})`,
            entry: {
              id: input.entryId,
              plugin: detail.packageName,
              enabled: input.isEnabled,
              config: input.config,
            },
          }),
        (freshDetail) => isPluginEntryAbsent(freshDetail, input.entryId),
      )
    },
    onSuccess: (_result, input) => {
      const successMessage = input.isAdditionalDraft
        ? `已创建草稿实例「${input.entryId}」，填写配置后点击保存并启用`
        : input.isEnabled
          ? `已创建并启用实例「${input.entryId}」`
          : `已保存草稿实例「${input.entryId}」`
      if (!input.isAdditionalDraft) {
        params.onAfterSaveSync()
      }
      handleEntryAdded(
        input.entryId,
        successMessage,
        input.isAdditionalDraft ? undefined : BYPASS_DRAFT_GUARD_OPTIONS,
      )
    },
    onError: (error: unknown) =>
      notifyMutationError(params.notify, error, CREATE_ENTRY_ERROR_FALLBACK),
  })

  const cloneEntryMutation = useMutation({
    mutationFn: async (newEntryId: string) => {
      const { detail, activeEntry } = params
      if (!detail || !activeEntry) throw new Error(NO_SOURCE_ENTRY_ERROR)
      return runWithRevRetry(
        detail,
        (expectedRev) =>
          params.rpcClient.call('plugins/cloneEntry', {
            expectedRev,
            sourceEntryId: activeEntry.id,
            newEntryId,
            enabled: true,
          }),
        (freshDetail) =>
          isPluginEntryAbsent(freshDetail, newEntryId) &&
          isPluginEntryUnchangedInDetail(freshDetail, activeEntry),
      )
    },
    onSuccess: (_result, newEntryId) =>
      handleEntryAdded(newEntryId, `已克隆新实例 "${newEntryId}"`),
    onError: (error: unknown) =>
      notifyMutationError(params.notify, error, CLONE_ENTRY_ERROR_FALLBACK),
  })

  const toggleMutation = useMutation({
    mutationFn: async (isEnabled: boolean) => {
      if (!params.activeEntry) throw new Error(NO_SELECTED_ENTRY_ERROR)
      return params.rpcClient.call('plugins/toggle', {
        id: params.activeEntry.id,
        enabled: isEnabled,
      })
    },
    onSuccess: (_result, isEnabled) => {
      params.notify(isEnabled ? '已启用该插件实例' : '已停用该插件实例', 'success')
      params.invalidatePluginQueries()
    },
    onError: (error: unknown) =>
      notifyMutationError(params.notify, error, TOGGLE_ENTRY_ERROR_FALLBACK),
  })

  const reloadMutation = useMutation({
    mutationFn: async () => {
      if (!params.activeEntry) throw new Error(NO_SELECTED_ENTRY_ERROR)
      return params.rpcClient.call('plugins/reload', { id: params.activeEntry.id })
    },
    onSuccess: () => {
      params.notify('插件实例已重新加载', 'success')
      params.invalidatePluginQueries()
    },
    onError: (error: unknown) =>
      notifyMutationError(params.notify, error, RELOAD_ENTRY_ERROR_FALLBACK),
  })

  const deleteEntryMutation = useMutation({
    mutationFn: async () => {
      const { detail, activeEntry } = params
      if (!detail || !activeEntry) throw new Error(NO_SELECTED_ENTRY_ERROR)
      return runWithRevRetry(
        detail,
        (expectedRev) =>
          params.rpcClient.call('plugins/deleteEntry', {
            expectedRev,
            entryId: activeEntry.id,
          }),
        (freshDetail) => isPluginEntryUnchangedInDetail(freshDetail, activeEntry),
      )
    },
    onSuccess: () => {
      params.onCloseDialogs()
      params.onAfterSaveSync()
      params.onSelectEntryId(null, BYPASS_DRAFT_GUARD_OPTIONS)
      params.notify('已移除插件配置实例', 'success')
      params.invalidatePluginQueries()
    },
    onError: (error: unknown) => {
      params.onCloseDialogs()
      notifyMutationError(params.notify, error, DELETE_ENTRY_ERROR_FALLBACK)
    },
  })

  const uninstallMutation = useMutation({
    mutationFn: async () => {
      if (!params.detail) throw new Error(PLUGIN_DETAIL_NOT_LOADED_ERROR)
      return params.rpcClient.call('plugins/uninstall', {
        packageName: params.detail.packageName,
        removeEntries: true,
      })
    },
    onSuccess: () => {
      params.onCloseDialogs()
      params.onAfterSaveSync()
      params.invalidatePluginQueries()
      params.onPluginUninstalled?.()
    },
    onError: (error: unknown) => {
      params.onCloseDialogs()
      notifyMutationError(params.notify, error, UNINSTALL_PLUGIN_ERROR_FALLBACK)
    },
  })

  const restartMutation = useMutation({
    mutationFn: () =>
      params.rpcClient.call('system/requestL2Restart', {
        reason: `Apply L2 plugin config changes for ${params.detail?.packageName ?? params.pluginOrEntryId}`,
      }),
    onSuccess: () => {
      params.notify('已提交重启请求，服务正在重新启动…', 'info')
    },
    onError: (error: unknown) =>
      notifyMutationError(params.notify, error, RESTART_REQUEST_ERROR_FALLBACK),
  })

  return {
    updateMutation,
    createEntryMutation,
    cloneEntryMutation,
    toggleMutation,
    reloadMutation,
    deleteEntryMutation,
    uninstallMutation,
    restartMutation,
  }
}
