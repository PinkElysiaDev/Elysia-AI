// @vitest-environment jsdom
import type {
  AgentListMemoriesInput,
  AgentUpdateMemoryInput,
  BuiltinRpcContractMap,
  BuiltinRpcKey,
  ControlPlaneAgentMemoryItem,
} from '@elysia-ai/webui/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { type ControlPlaneRpcClient, RpcClientError } from '../src/lib/rpc-client.ts'
import { MemoryPage } from '../src/pages/MemoryPage.tsx'

const SAMPLE_MEMORIES: readonly ControlPlaneAgentMemoryItem[] = [
  {
    id: 'mem_1',
    namespaceType: 'user',
    namespaceId: 'usr_alice',
    category: 'preference',
    title: '回复风格偏好',
    content: '喜欢简短直接的中文技术回答',
    visibility: 'private',
    confidence: 0.92,
    sourceSessionId: 'ses_01',
    lastRecalledAt: 1_760_000_000_000,
    createdAt: 1_760_000_000_000,
    updatedAt: 1_760_000_000_000,
  },
  {
    id: 'mem_2',
    namespaceType: 'global',
    namespaceId: '*',
    category: 'rule',
    title: '禁止泄漏内部路径',
    content: '永远不要在群聊回复中输出绝对路径',
    visibility: 'public',
    confidence: 1,
    sourceSessionId: null,
    lastRecalledAt: null,
    createdAt: 1_760_000_001_000,
    updatedAt: 1_760_000_001_000,
  },
]

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
}

function createMemoryRpcStub(options: {
  readonly items?: ControlPlaneAgentMemoryItem[]
  readonly isOffline?: boolean
  readonly onList?: (input: AgentListMemoriesInput) => void
  readonly onUpdate?: (input: AgentUpdateMemoryInput) => void
}): ControlPlaneRpcClient {
  const store = [...(options.items ?? SAMPLE_MEMORIES)]
  return {
    async call<TKey extends BuiltinRpcKey>(
      rpcKey: TKey,
      input: BuiltinRpcContractMap[TKey]['input'],
    ): Promise<BuiltinRpcContractMap[TKey]['output']> {
      if (options.isOffline) {
        throw new RpcClientError({
          status: 503,
          code: 'KERNEL_SERVICE_UNAVAILABLE',
          message: 'Agent service offline',
          isRetryable: true,
        })
      }
      if (rpcKey === 'agent/listMemories') {
        const query = input as AgentListMemoriesInput
        options.onList?.(query)
        const filtered = store.filter((item) => {
          if (query.namespaceType && item.namespaceType !== query.namespaceType) return false
          if (query.namespaceId && item.namespaceId !== query.namespaceId) return false
          if (query.category && item.category !== query.category) return false
          if (query.allowPrivate === false && item.visibility === 'private') return false
          return true
        })
        const offset = query.offset ?? 0
        const limit = query.limit ?? 20
        return {
          items: filtered.slice(offset, offset + limit),
        } as unknown as BuiltinRpcContractMap[TKey]['output']
      }
      if (rpcKey === 'agent/updateMemory') {
        const mutation = input as AgentUpdateMemoryInput
        options.onUpdate?.(mutation)
        if (mutation.delete === true) {
          const idx = store.findIndex((item) => item.id === mutation.id)
          if (idx >= 0) store.splice(idx, 1)
          return {
            memory: null,
            isDeleted: true,
          } as unknown as BuiltinRpcContractMap[TKey]['output']
        }
        const saved: ControlPlaneAgentMemoryItem = {
          id: mutation.id ?? `mem_${String(store.length + 10)}`,
          namespaceType: mutation.namespaceType ?? 'user',
          namespaceId: mutation.namespaceId ?? 'usr_new',
          category: mutation.category ?? 'fact',
          title: mutation.title ?? 'Untitled',
          content: mutation.content ?? '',
          visibility: mutation.visibility ?? 'public',
          confidence: mutation.confidence ?? 0.8,
          sourceSessionId: null,
          lastRecalledAt: null,
          createdAt: 1_760_000_005_000,
          updatedAt: 1_760_000_005_000,
        }
        const existingIdx = store.findIndex((item) => item.id === saved.id)
        if (existingIdx >= 0) store[existingIdx] = saved
        else store.push(saved)
        return {
          memory: saved,
          isDeleted: false,
        } as unknown as BuiltinRpcContractMap[TKey]['output']
      }
      throw new Error(`Unexpected RPC call: ${rpcKey}`)
    },
    getAuthStatus: async () => ({
      authMode: 'both',
      isBootstrapPending: false,
      isAuthenticated: true,
      principal: { id: 'u1', username: 'admin', role: 'owner', authMode: 'cookie' },
    }),
    login: async () => ({
      principal: { id: 'u1', username: 'admin', role: 'owner', authMode: 'cookie' },
    }),
    logout: async () => undefined,
    getManifest: async () => ({
      apiVersion: 1,
      serverEpoch: 'e1',
      clientBuildHash: 'h1',
      principalRole: 'owner',
      methods: [],
      slots: [],
      mcpApps: [],
    }),
  }
}

afterEach(() => {
  cleanup()
})

describe('MemoryPage (442 View 5 four-dimension Memory Browser)', () => {
  it('filters across four scopes, category, and private toggle, and supports create/edit/confirmed-delete CRUD', async () => {
    const listCalls: AgentListMemoriesInput[] = []
    const updateCalls: AgentUpdateMemoryInput[] = []
    const rpcClient = createMemoryRpcStub({
      onList: (input) => listCalls.push(input),
      onUpdate: (input) => updateCalls.push(input),
    })

    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <MemoryPage rpcClient={rpcClient} />
      </QueryClientProvider>,
    )

    expect(await screen.findByTestId('memory-card-mem_1')).toBeTruthy()
    expect(screen.getByTestId('memory-card-mem_2')).toBeTruthy()

    // Switch dimension tab to global -> only global memory remains
    fireEvent.click(screen.getByRole('tab', { name: '全局 (global)' }))
    await waitFor(() => {
      expect(screen.queryByTestId('memory-card-mem_1')).toBeNull()
      expect(screen.getByTestId('memory-card-mem_2')).toBeTruthy()
    })
    expect(listCalls.at(-1)?.namespaceType).toBe('global')

    // Switch back to all and hide private memories
    fireEvent.click(screen.getByRole('tab', { name: '全部维度' }))
    expect(await screen.findByTestId('memory-card-mem_1')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('包含私密记忆'))
    await waitFor(() => {
      expect(screen.queryByTestId('memory-card-mem_1')).toBeNull()
      expect(screen.getByTestId('memory-card-mem_2')).toBeTruthy()
    })
    expect(listCalls.at(-1)?.allowPrivate).toBe(false)

    // Create a new memory via modal
    fireEvent.click(screen.getByTestId('memory-create-button'))
    fireEvent.change(screen.getByLabelText('记忆命名空间 ID'), {
      target: { value: 'onebot:10086' },
    })
    fireEvent.change(screen.getByLabelText('记忆标题'), {
      target: { value: '频道播报规则' },
    })
    fireEvent.change(screen.getByLabelText('记忆正文'), {
      target: { value: '每日 20:00 汇总日程' },
    })
    fireEvent.click(screen.getByTestId('memory-save-button'))

    await waitFor(() => expect(updateCalls).toHaveLength(1))
    expect(updateCalls[0]).toMatchObject({
      namespaceId: 'onebot:10086',
      title: '频道播报规则',
      content: '每日 20:00 汇总日程',
    })
    expect(await screen.findByText('频道播报规则')).toBeTruthy()

    // Delete requires explicit confirmation dialog before invoking RPC
    fireEvent.click(screen.getByLabelText('删除记忆 禁止泄漏内部路径'))
    expect(screen.getByTestId('studio-confirm-dialog')).toBeTruthy()
    expect(updateCalls).toHaveLength(1)

    fireEvent.click(screen.getByTestId('studio-confirm-accept'))
    await waitFor(() => expect(updateCalls).toHaveLength(2))
    expect(updateCalls[1]).toEqual({ id: 'mem_2', delete: true })
    await waitFor(() => expect(screen.queryByTestId('memory-card-mem_2')).toBeNull())
  })

  it('hides mutation controls in observer read-only mode and degrades gracefully when Agent is offline (503)', async () => {
    const readOnlyRpc = createMemoryRpcStub({})
    const { unmount } = render(
      <QueryClientProvider client={createTestQueryClient()}>
        <MemoryPage rpcClient={readOnlyRpc} isReadOnly />
      </QueryClientProvider>,
    )

    expect(await screen.findByTestId('memory-card-mem_1')).toBeTruthy()
    expect(screen.queryByTestId('memory-create-button')).toBeNull()
    expect(screen.queryByLabelText('删除记忆 回复风格偏好')).toBeNull()
    unmount()

    const offlineRpc = createMemoryRpcStub({ isOffline: true })
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <MemoryPage rpcClient={offlineRpc} />
      </QueryClientProvider>,
    )
    expect(await screen.findByTestId('memory-agent-offline-banner')).toBeTruthy()
  })
})
