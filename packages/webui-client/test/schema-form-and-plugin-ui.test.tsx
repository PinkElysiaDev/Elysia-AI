// @vitest-environment jsdom

import type {
  ControlPlanePluginManifest,
  ControlPlaneProjectedConfigSchema,
} from '@elysia-ai/webui/contracts'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PluginUiHost } from '../src/components/PluginUiHost.tsx'
import { SchemaForm } from '../src/components/schema-form/index.ts'
import {
  isSafePluginUiAssetUrl,
  type PluginCustomConfigProps,
} from '../src/lib/plugin-ui-loader.ts'
import type { ControlPlaneRpcClient } from '../src/lib/rpc-client.ts'
import { evaluateUiCondition } from '../src/lib/ui-condition.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function createMockRpcClient(
  overrides?: Partial<{
    readonly call: ControlPlaneRpcClient['call']
    readonly callRaw: ControlPlaneRpcClient['callRaw']
  }>,
): ControlPlaneRpcClient {
  return {
    call:
      overrides?.call ??
      (vi.fn(async (rpcKey: string, input: Record<string, unknown>) => {
        if (rpcKey === 'secrets/listKeys') {
          return { keys: ['openai_api_key', 'deepseek_key'] }
        }
        if (rpcKey === 'secrets/setKey') {
          return { ok: true, key: String(input.key ?? '') }
        }
        return {}
      }) as unknown as ControlPlaneRpcClient['call']),
    callRaw:
      overrides?.callRaw ??
      vi.fn(async (rpcKey: string) => {
        if (rpcKey === 'llm/discoverModels') {
          return {
            endpoint: 'https://api.example.com/v1/models',
            items: [
              { id: 'deepseek-chat', displayName: 'DeepSeek Chat' },
              { id: 'gpt-4.1', displayName: 'GPT-4.1' },
            ],
          }
        }
        return {}
      }),
    getAuthStatus: vi.fn(async () => ({
      authMode: 'both' as const,
      isBootstrapPending: false,
      isAuthenticated: true,
      principal: {
        id: 'owner',
        username: 'owner',
        role: 'owner' as const,
        authMode: 'cookie' as const,
      },
    })),
    login: vi.fn(),
    logout: vi.fn(),
    getManifest: vi.fn(),
  }
}

const SAMPLE_PROJECTED_SCHEMA: ControlPlaneProjectedConfigSchema = {
  jsonSchema: {
    type: 'object',
    properties: {
      mode: {
        type: 'string',
        title: '接入模式',
        description: '选择服务运行模式',
        enum: ['local', 'remote'],
        default: 'local',
        group: 'conn',
        order: 1,
      },
      baseUrl: {
        type: 'string',
        title: '接口地址',
        placeholder: 'https://api.openai.com/v1',
        group: 'conn',
        order: 2,
        visibleWhen: { field: 'mode', eq: 'remote' },
      },
      apiKey: {
        type: 'string',
        title: 'API 密钥',
        secret: true,
        secretKeyHint: 'openai_key',
        group: 'conn',
        order: 3,
        visibleWhen: { field: 'mode', eq: 'remote' },
      },
      defaultModel: {
        type: 'string',
        title: '默认模型',
        group: 'conn',
        order: 4,
        optionsSource: {
          rpc: 'llm/discoverModels',
          paramsFromFields: ['baseUrl'],
          itemsPath: 'items',
          labelField: 'displayName',
          valueField: 'id',
        },
      },
      temperature: {
        type: 'number',
        title: '采样温度',
        minimum: 0,
        maximum: 2,
        default: 0.7,
        group: 'tuning',
        order: 1,
        advanced: true,
      },
      tags: {
        type: 'array',
        title: '允许标签',
        items: { type: 'string' },
        group: 'conn',
        order: 5,
      },
    },
    required: ['mode'],
  },
  secretPaths: ['apiKey'],
  reloadTiers: {
    mode: 'L2',
    baseUrl: 'L1',
    temperature: 'L0',
  },
  uiGroups: [
    { id: 'conn', title: '连接配置', order: 1 },
    { id: 'tuning', title: '高级调优', order: 2, advanced: true },
  ],
  uiActions: [
    {
      id: 'probe',
      label: '探测模型',
      rpc: 'llm/discoverModels',
      paramsFromFields: ['baseUrl'],
      group: 'conn',
      visibleWhen: { field: 'mode', eq: 'remote' },
    },
  ],
  uiPresets: [
    {
      id: 'deepseek',
      label: 'DeepSeek 官方',
      description: '自动填入 DeepSeek 远程接口',
      values: { mode: 'remote', baseUrl: 'https://api.deepseek.com/v1' },
    },
  ],
}

const PREFAULT_DEFAULT_HOST = '127.0.0.1'
const PREFAULT_DEFAULT_PORT = 19_276
const PREFAULT_DEFAULT_BG_COLOR = '#000000'

const PREFAULT_PROJECTED_SCHEMA: ControlPlaneProjectedConfigSchema = {
  jsonSchema: {
    type: 'object',
    properties: {
      standaloneEnabled: {
        type: 'boolean',
        title: '启用独立服务',
        default: true,
        order: 1,
      },
      host: {
        type: 'string',
        title: '监听主机',
        default: PREFAULT_DEFAULT_HOST,
        order: 2,
        visibleWhen: { field: 'standaloneEnabled', eq: true },
      },
      port: {
        type: 'integer',
        title: '监听端口',
        default: PREFAULT_DEFAULT_PORT,
        order: 3,
        visibleWhen: { field: 'standaloneEnabled', eq: true },
      },
      stage: {
        type: 'object',
        title: '舞台设置',
        default: {},
        order: 4,
        properties: {
          bgMode: {
            type: 'string',
            title: '背景模式',
            enum: ['transparent', 'color'],
            default: 'transparent',
            order: 1,
          },
          bgColor: {
            type: 'string',
            title: '背景颜色',
            default: PREFAULT_DEFAULT_BG_COLOR,
            order: 2,
            visibleWhen: { field: 'bgMode', eq: 'color' },
          },
        },
      },
    },
  },
  secretPaths: [],
  reloadTiers: {},
  uiGroups: [],
  uiActions: [],
  uiPresets: [],
}

const SAMPLE_MANIFEST: ControlPlanePluginManifest = {
  manifestVersion: 1,
  name: '@elysia-ai/plugin-llm',
  version: '0.1.0',
  kind: 'provider',
  category: 'llm',
  displayName: 'OpenAI 兼容大模型',
  description: 'OpenAI 协议大模型接入',
  bootStage: 'business',
  protected: false,
  reusable: true,
  ownedTables: [],
  services: { provide: ['llm'], inject: [], optional: [] },
  ui: {
    mode: 'hybrid',
    entry: './dist/ui/config.js',
    sandbox: 'inline-esm',
  },
}

function HybridCustomBanner(props: PluginCustomConfigProps) {
  return (
    <div data-testid="custom-hybrid-banner">
      自定义面板：{props.manifest.displayName}（当前模型：{String(props.value.defaultModel ?? '')}）
    </div>
  )
}

function CrashingCustomPlugin(): never {
  throw new Error('Synthetic third-party UI crash')
}

function StatefulSchemaFormHarness(props: {
  readonly initial: Record<string, unknown>
  readonly rpcClient: ControlPlaneRpcClient
  readonly projectedSchema?: ControlPlaneProjectedConfigSchema
  readonly onSnapshot?: (nextDraft: Record<string, unknown>) => void
}) {
  const [draft, setDraft] = useState<Record<string, unknown>>(props.initial)
  return (
    <SchemaForm
      projectedSchema={props.projectedSchema ?? SAMPLE_PROJECTED_SCHEMA}
      value={draft}
      onChange={(next) => {
        setDraft(next)
        props.onSnapshot?.(next)
      }}
      rpcClient={props.rpcClient}
      entryId="llm-main"
    />
  )
}

describe('SchemaForm & declarative UI conditions', () => {
  it('evaluates nested, relative, and ReDoS-safe UI conditions accurately', () => {
    const draft = { mode: 'remote', auth: { enabled: true, token: 'abc-123' }, retries: 3 }
    expect(evaluateUiCondition({ field: 'mode', eq: 'remote' }, draft)).toBe(true)
    expect(evaluateUiCondition({ field: 'retries', gte: 2, lte: 5 }, draft)).toBe(true)
    expect(evaluateUiCondition({ field: '../mode', eq: 'remote' }, draft, ['auth'])).toBe(true)
    expect(evaluateUiCondition({ field: 'token', matches: '^abc-\\d+$' }, draft, ['auth'])).toBe(
      true,
    )
    // Unsafe nested quantifier must fail closed.
    expect(evaluateUiCondition({ field: 'token', matches: '(a+)+$' }, draft, ['auth'])).toBe(false)
  })

  it('toggles visibleWhen fields, applies presets, writes Vault secrets via RPC, and expands advanced settings', async () => {
    const callSpy = vi.fn(async (rpcKey: string, input: Record<string, unknown>) => {
      if (rpcKey === 'secrets/listKeys') return { keys: ['existing_key'] }
      if (rpcKey === 'secrets/setKey') return { ok: true, key: String(input.key ?? '') }
      return {}
    })
    const rpcClient = createMockRpcClient({
      call: callSpy as unknown as ControlPlaneRpcClient['call'],
    })
    let latestDraft: Record<string, unknown> = { mode: 'local' }

    render(
      <StatefulSchemaFormHarness
        initial={{ mode: 'local' }}
        rpcClient={rpcClient}
        onSnapshot={(nextDraft) => {
          latestDraft = nextDraft
        }}
      />,
    )

    // Initially mode === 'local', so remote-only baseUrl is hidden and advanced collapse is closed
    expect(screen.queryByText('接口地址')).toBeNull()
    expect(screen.getByTestId('schema-advanced-collapse').getAttribute('data-state')).toBe('closed')

    // Apply preset -> switches mode to 'remote' and populates baseUrl
    fireEvent.click(screen.getByText('DeepSeek 官方'))
    expect(screen.getByText('接口地址')).toBeTruthy()
    expect(latestDraft.mode).toBe('remote')
    expect(latestDraft.baseUrl).toBe('https://api.deepseek.com/v1')

    // Write a new secret directly into Vault without putting plaintext into config draft
    fireEvent.click(screen.getByText('录入新密钥'))
    fireEvent.change(screen.getByPlaceholderText('例如 openai_api_key'), {
      target: { value: 'deepseek_prod' },
    })
    fireEvent.change(screen.getByPlaceholderText('sk-...'), {
      target: { value: 'sk-super-secret-value' },
    })
    fireEvent.click(screen.getByText('存入密钥库并绑定'))

    await waitFor(() => {
      expect(callSpy).toHaveBeenCalledWith('secrets/setKey', {
        key: 'deepseek_prod',
        value: 'sk-super-secret-value',
      })
    })
    expect(latestDraft.apiKey).toBe(`\${secret:deepseek_prod}`)

    // Reveal advanced group
    fireEvent.click(screen.getByText('显示高级配置'))
    expect(screen.getByTestId('schema-advanced-collapse').getAttribute('data-state')).toBe('open')
    expect(screen.getByText('采样温度')).toBeTruthy()
  })

  it('invokes live RPC optionsSource and form action buttons', async () => {
    const callRawSpy = vi.fn(async () => ({
      items: [{ id: 'gpt-4.1', displayName: 'GPT-4.1 Live' }],
    }))
    const rpcClient = createMockRpcClient({ callRaw: callRawSpy })

    render(
      <StatefulSchemaFormHarness
        initial={{ mode: 'remote', baseUrl: 'https://api.openai.com/v1' }}
        rpcClient={rpcClient}
      />,
    )

    await waitFor(() => {
      expect(callRawSpy).toHaveBeenCalledWith('llm/discoverModels', {
        baseUrl: 'https://api.openai.com/v1',
      })
    })

    // Trigger explicit form action button
    fireEvent.click(screen.getByText('探测模型'))
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain('「探测模型」执行成功')
    })
  })

  it('merges schema and .prefault({}) nested defaults for visibility and display without snapping cleared text inputs back', () => {
    const rpcClient = createMockRpcClient()
    const onChangeSpy = vi.fn()

    render(
      <StatefulSchemaFormHarness
        initial={{}}
        projectedSchema={PREFAULT_PROJECTED_SCHEMA}
        rpcClient={rpcClient}
        onSnapshot={onChangeSpy}
      />,
    )

    const hostInput = screen.getByLabelText('监听主机') as HTMLInputElement
    const portInput = screen.getByLabelText('监听端口') as HTMLInputElement
    expect(hostInput.value).toBe(PREFAULT_DEFAULT_HOST)
    expect(portInput.value).toBe(String(PREFAULT_DEFAULT_PORT))
    expect(screen.queryByLabelText('背景颜色')).toBeNull()
    expect(onChangeSpy).not.toHaveBeenCalled()

    fireEvent.change(hostInput, { target: { value: '' } })
    expect(onChangeSpy).toHaveBeenCalledTimes(1)
    expect(onChangeSpy).toHaveBeenLastCalledWith({ host: '' })
    expect((screen.getByLabelText('监听主机') as HTMLInputElement).value).toBe('')
  })
})

describe('PluginUiHost dual-track loader & ErrorBoundary fallback', () => {
  it('validates safe /api/plugin-ui/ URLs and rejects traversal or scheme injection', () => {
    expect(isSafePluginUiAssetUrl('/api/plugin-ui/@elysia-ai%2Fplugin-llm/dist/ui/config.js')).toBe(
      true,
    )
    expect(isSafePluginUiAssetUrl('https://evil.example/a.js')).toBe(false)
    expect(isSafePluginUiAssetUrl('/api/plugin-ui/foo/../../etc/passwd')).toBe(false)
    expect(isSafePluginUiAssetUrl('/api/plugin-ui/foo/%2e%2e/secret.js')).toBe(false)
  })

  it('renders a hybrid inline-esm React plugin above SchemaForm and exposes window.__ELYSIA_STUDIO_SDK__', async () => {
    const rpcClient = createMockRpcClient()
    const importer = vi.fn(async () => ({ default: HybridCustomBanner }))

    render(
      <PluginUiHost
        pluginId={SAMPLE_MANIFEST.name}
        manifest={SAMPLE_MANIFEST}
        customEntryUrl="/api/plugin-ui/@elysia-ai%2Fplugin-llm/dist/ui/config.js"
        entry={null}
        value={{ mode: 'local', defaultModel: 'gpt-4.1' }}
        onChange={vi.fn()}
        projectedSchema={SAMPLE_PROJECTED_SCHEMA}
        rpcClient={rpcClient}
        moduleImporter={importer}
      />,
    )

    await waitFor(() => {
      expect(screen.getByTestId('custom-hybrid-banner').textContent).toContain('gpt-4.1')
    })
    // Hybrid mode auto-renders SchemaForm below when embedsSchemaForm !== true
    expect(screen.getAllByText('接入模式').length).toBeGreaterThan(0)
    expect(
      (globalThis as { __ELYSIA_STUDIO_SDK__?: { version: number } }).__ELYSIA_STUDIO_SDK__
        ?.version,
    ).toBe(1)
  })

  it('isolates crashing custom plugin render inside ErrorBoundary and offers one-click SchemaForm & JSONC fallback', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const rpcClient = createMockRpcClient()
    const onFallbackSchema = vi.fn()
    const onFallbackJsonc = vi.fn()
    const importer = vi.fn(async () => ({ default: CrashingCustomPlugin }))

    render(
      <PluginUiHost
        pluginId={SAMPLE_MANIFEST.name}
        manifest={{ ...SAMPLE_MANIFEST, ui: { ...SAMPLE_MANIFEST.ui, mode: 'custom' } }}
        customEntryUrl="/api/plugin-ui/@elysia-ai%2Fplugin-llm/dist/ui/config.js"
        entry={null}
        value={{ mode: 'local' }}
        onChange={vi.fn()}
        projectedSchema={SAMPLE_PROJECTED_SCHEMA}
        rpcClient={rpcClient}
        onFallbackToSchema={onFallbackSchema}
        onFallbackToJsonc={onFallbackJsonc}
        moduleImporter={importer}
      />,
    )

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('Synthetic third-party UI crash')
    })
    fireEvent.click(screen.getByText('切回 Schema 表单'))
    fireEvent.click(screen.getByText('切回 JSONC 源码'))
    expect(onFallbackSchema).toHaveBeenCalledTimes(1)
    expect(onFallbackJsonc).toHaveBeenCalledTimes(1)
    consoleErrorSpy.mockRestore()
  })
})
