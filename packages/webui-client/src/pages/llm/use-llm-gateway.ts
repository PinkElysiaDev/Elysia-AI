/**
 * Shared TanStack Query hook managing the unified `@elysia-ai/plugin-llm` gateway config
 * (`sources[]` + `customProtocols`) with optimistic concurrency conflict recovery.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useStudioToast } from '../../components/ui/index.ts'
import {
  type ControlPlaneRpcClient,
  defaultRpcClient,
  isConfigConflictError,
  STUDIO_QUERY_KEYS,
} from '../../lib/rpc-client.ts'
import {
  buildSecretRef,
  formatLlmErrorMessage,
  type LlmGatewayConfig,
  normalizeLlmGatewayConfig,
  PLUGIN_LLM_DEFAULT_ENTRY_ID,
  PLUGIN_LLM_PACKAGE_NAME,
  serializeLlmGatewayConfig,
  verifyCustomProtocolEntry,
} from './llm-rpc.ts'

const INITIAL_CONFIG_REV = 1
const DEFAULT_SAVE_TOAST = '已保存'
const CONFLICT_TOAST = '配置已被其他人修改，已为你刷新'
const SAVE_ERROR_FALLBACK = '保存失败，请检查配置后重试'

/** Verification result cached per custom protocol key. */
export type CustomProtocolVerificationStatus = 'ok' | 'failed' | 'unchecked'

/** Value returned by {@link useLlmGatewayConfig}. */
export interface UseLlmGatewayConfigResult {
  readonly entryId: string | null
  readonly rev: number
  readonly gateway: LlmGatewayConfig
  readonly isLoading: boolean
  readonly error: unknown
  readonly isSaving: boolean
  readonly refetch: () => Promise<unknown>
  readonly saveGateway: (
    nextConfig: LlmGatewayConfig,
    options?: { readonly successMessage?: string },
  ) => Promise<void>
  readonly saveSecret: (key: string, value: string) => Promise<string>
}

interface SaveGatewayVariables {
  readonly nextConfig: LlmGatewayConfig
  readonly successMessage?: string
}

/**
 * Load, normalize, and save the single `@elysia-ai/plugin-llm` gateway entry.
 * Automatically creates entry `'llm'` when none exists yet, and recovers gracefully
 * on `409 CONFIG_CONFLICT` by refreshing the detail query.
 */
export function useLlmGatewayConfig(
  rpcClient: ControlPlaneRpcClient = defaultRpcClient,
): UseLlmGatewayConfigResult {
  const queryClient = useQueryClient()
  const pushToast = useStudioToast()

  const detailQuery = useQuery({
    queryKey: STUDIO_QUERY_KEYS.pluginDetail(PLUGIN_LLM_PACKAGE_NAME),
    queryFn: ({ signal }) =>
      rpcClient.call('plugins/getDetail', { pluginOrEntryId: PLUGIN_LLM_PACKAGE_NAME }, signal),
  })

  const firstEntry = detailQuery.data?.entries[0] ?? null
  const entryId = firstEntry?.id ?? null
  const rev = detailQuery.data?.rev ?? INITIAL_CONFIG_REV

  const gateway = useMemo(() => normalizeLlmGatewayConfig(firstEntry?.config), [firstEntry?.config])

  const invalidateGatewayQueries = useCallback(() => {
    const keys = [
      STUDIO_QUERY_KEYS.pluginDetail(PLUGIN_LLM_PACKAGE_NAME),
      STUDIO_QUERY_KEYS.pluginsCatalog,
      STUDIO_QUERY_KEYS.llmModels,
      STUDIO_QUERY_KEYS.agentOnboardingStatus,
    ]
    for (const queryKey of keys) {
      void queryClient.invalidateQueries({ queryKey })
    }
  }, [queryClient])

  const saveMutation = useMutation({
    mutationFn: async (variables: SaveGatewayVariables) => {
      const serialized = serializeLlmGatewayConfig(variables.nextConfig)
      if (entryId !== null) {
        return rpcClient.call('plugins/updateEntry', {
          expectedRev: rev,
          entryId,
          summary: '更新大模型协议接入配置',
          patch: { config: serialized },
        })
      }
      return rpcClient.call('plugins/createEntry', {
        expectedRev: rev,
        summary: '初始化大模型协议接入配置',
        entry: {
          id: PLUGIN_LLM_DEFAULT_ENTRY_ID,
          plugin: PLUGIN_LLM_PACKAGE_NAME,
          enabled: true,
          config: serialized,
        },
      })
    },
    onSuccess: (_result, variables) => {
      invalidateGatewayQueries()
      pushToast({ message: variables.successMessage ?? DEFAULT_SAVE_TOAST, tone: 'success' })
    },
    onError: (error: unknown) => {
      if (isConfigConflictError(error)) {
        pushToast({ message: CONFLICT_TOAST, tone: 'warn' })
        void detailQuery.refetch()
        return
      }
      pushToast({
        message: formatLlmErrorMessage(error, SAVE_ERROR_FALLBACK),
        tone: 'error',
      })
    },
  })

  const saveGateway = useCallback(
    async (nextConfig: LlmGatewayConfig, options?: { readonly successMessage?: string }) => {
      await saveMutation.mutateAsync({
        nextConfig,
        successMessage: options?.successMessage,
      })
    },
    [saveMutation],
  )

  const saveSecret = useCallback(
    async (key: string, value: string): Promise<string> => {
      await rpcClient.call('secrets/setKey', { key, value })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.secretsKeys })
      return buildSecretRef(key)
    },
    [queryClient, rpcClient],
  )

  return {
    entryId,
    rev,
    gateway,
    isLoading: detailQuery.isPending,
    error: detailQuery.error,
    isSaving: saveMutation.isPending,
    refetch: detailQuery.refetch,
    saveGateway,
    saveSecret,
  }
}

/**
 * Verify all entries in `customProtocols` via `llmSource/verifyCustomProtocol`
 * and return a status map keyed by protocol ID.
 */
export function useCustomProtocolVerification(
  rpcClient: ControlPlaneRpcClient,
  customProtocols: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): Readonly<Record<string, CustomProtocolVerificationStatus>> {
  const [statuses, setStatuses] = useState<
    Readonly<Record<string, CustomProtocolVerificationStatus>>
  >({})
  const serialized = JSON.stringify(customProtocols)

  useEffect(() => {
    const parsedProtocols = JSON.parse(serialized) as Record<
      string,
      Readonly<Record<string, unknown>>
    >
    const entries = Object.entries(parsedProtocols)
    if (entries.length === 0) {
      setStatuses({})
      return
    }
    const controller = new AbortController()
    void Promise.all(
      entries.map(async ([key, rawEntry]) => {
        try {
          const result = await verifyCustomProtocolEntry(rpcClient, rawEntry, controller.signal)
          return [key, result.isOk ? 'ok' : 'failed'] as const
        } catch {
          return [key, 'unchecked'] as const
        }
      }),
    ).then((pairs) => {
      if (controller.signal.aborted) return
      setStatuses(Object.fromEntries(pairs))
    })
    return () => controller.abort()
  }, [rpcClient, serialized])

  return statuses
}
