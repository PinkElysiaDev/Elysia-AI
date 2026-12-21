import type {
  ControlPlanePluginEntryView,
  PluginsGetDetailOutput,
} from '@elysia-ai/webui/contracts'
import { useMutation } from '@tanstack/react-query'
import type { SchemaFormNotifyFn } from '../../components/schema-form/index.ts'
import { extractErrorMessage } from '../../lib/display-labels.ts'
import { type ControlPlaneRpcClient, isConfigConflictError } from '../../lib/rpc-client.ts'
import { type PreviewImpactState, resolveImpactLevelLabel } from './helpers.ts'

function notifyMutationError(
  notify: SchemaFormNotifyFn,
  error: unknown,
  fallbackMessage: string,
): void {
  notify(extractErrorMessage(error, fallbackMessage), 'error')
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
  readonly onSelectEntryId: (entryId: string | null) => void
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
  const handleEntryAdded = (entryId: string, successMessage: string): void => {
    params.onCloseDialogs()
    params.onSelectEntryId(entryId)
    params.notify(successMessage, 'success')
    params.invalidatePluginQueries()
  }

  const updateMutation = useMutation({
    mutationFn: async (options: {
      readonly isDryRun: boolean
      readonly shouldEnable?: boolean
    }) => {
      if (!params.detail || !params.activeEntry) throw new Error('尚未选择可编辑的插件实例')
      return params.rpcClient.call('plugins/updateEntry', {
        expectedRev: params.detail.rev,
        entryId: params.activeEntry.id,
        dryRun: options.isDryRun,
        summary: options.shouldEnable
          ? `Save and enable plugin "${params.activeEntry.id}" via Studio`
          : `Update plugin "${params.activeEntry.id}" config via Studio`,
        patch: options.shouldEnable
          ? { enabled: true, config: params.draftConfig }
          : { config: params.draftConfig },
      })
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
    onError: (error: unknown) => {
      if (isConfigConflictError(error)) {
        params.notify('配置已被其他人修改，请刷新后重试', 'warn')
        return
      }
      notifyMutationError(params.notify, error, '保存配置失败')
    },
  })

  const createEntryMutation = useMutation({
    mutationFn: async (input: {
      readonly entryId: string
      readonly isEnabled: boolean
      readonly config: Record<string, unknown>
      readonly isAdditionalDraft?: boolean
    }) => {
      if (!params.detail) throw new Error('插件详情未加载')
      return params.rpcClient.call('plugins/createEntry', {
        expectedRev: params.detail.rev,
        summary: `Add plugin entry "${input.entryId}" (${params.detail.packageName})`,
        entry: {
          id: input.entryId,
          plugin: params.detail.packageName,
          enabled: input.isEnabled,
          config: input.config,
        },
      })
    },
    onSuccess: (_result, input) => {
      const successMessage = input.isAdditionalDraft
        ? `已创建草稿实例「${input.entryId}」，填写配置后点击保存并启用`
        : input.isEnabled
          ? `已创建并启用实例「${input.entryId}」`
          : `已保存草稿实例「${input.entryId}」`
      handleEntryAdded(input.entryId, successMessage)
    },
    onError: (error: unknown) => notifyMutationError(params.notify, error, '创建实例失败'),
  })

  const cloneEntryMutation = useMutation({
    mutationFn: async (newEntryId: string) => {
      if (!params.detail || !params.activeEntry) throw new Error('未选择源实例')
      return params.rpcClient.call('plugins/cloneEntry', {
        expectedRev: params.detail.rev,
        sourceEntryId: params.activeEntry.id,
        newEntryId,
        enabled: true,
      })
    },
    onSuccess: (_result, newEntryId) =>
      handleEntryAdded(newEntryId, `已克隆新实例 "${newEntryId}"`),
    onError: (error: unknown) => notifyMutationError(params.notify, error, '克隆实例失败'),
  })

  const toggleMutation = useMutation({
    mutationFn: async (isEnabled: boolean) => {
      if (!params.activeEntry) throw new Error('未选择实例')
      return params.rpcClient.call('plugins/toggle', {
        id: params.activeEntry.id,
        enabled: isEnabled,
      })
    },
    onSuccess: (_result, isEnabled) => {
      params.notify(isEnabled ? '已启用该插件实例' : '已停用该插件实例', 'success')
      params.invalidatePluginQueries()
    },
    onError: (error: unknown) => notifyMutationError(params.notify, error, '切换状态失败'),
  })

  const reloadMutation = useMutation({
    mutationFn: async () => {
      if (!params.activeEntry) throw new Error('未选择实例')
      return params.rpcClient.call('plugins/reload', { id: params.activeEntry.id })
    },
    onSuccess: () => {
      params.notify('插件实例已重新加载', 'success')
      params.invalidatePluginQueries()
    },
    onError: (error: unknown) => notifyMutationError(params.notify, error, '重载失败'),
  })

  const deleteEntryMutation = useMutation({
    mutationFn: async () => {
      if (!params.detail || !params.activeEntry) throw new Error('未选择实例')
      return params.rpcClient.call('plugins/deleteEntry', {
        expectedRev: params.detail.rev,
        entryId: params.activeEntry.id,
      })
    },
    onSuccess: () => {
      params.onCloseDialogs()
      params.onSelectEntryId(null)
      params.notify('已移除插件配置实例', 'success')
      params.invalidatePluginQueries()
    },
    onError: (error: unknown) => {
      params.onCloseDialogs()
      notifyMutationError(params.notify, error, '删除实例失败')
    },
  })

  const uninstallMutation = useMutation({
    mutationFn: async () => {
      if (!params.detail) throw new Error('插件详情未加载')
      return params.rpcClient.call('plugins/uninstall', {
        packageName: params.detail.packageName,
        removeEntries: true,
      })
    },
    onSuccess: () => {
      params.onCloseDialogs()
      params.invalidatePluginQueries()
      params.onPluginUninstalled?.()
    },
    onError: (error: unknown) => {
      params.onCloseDialogs()
      notifyMutationError(params.notify, error, '卸载插件失败')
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
    onError: (error: unknown) => notifyMutationError(params.notify, error, '请求重启失败'),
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
