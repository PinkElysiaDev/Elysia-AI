// @vitest-environment jsdom

import type {
  BuiltinRpcContractMap,
  BuiltinRpcKey,
  ControlPlaneChannelRule,
  FilterEvalInput,
  FilterExplainNode,
  FilterNode,
} from '@elysia-ai/webui/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('vite', () => ({
  defineConfig: (config: unknown) => config,
}))
vi.mock('@vitejs/plugin-react', () => ({
  default: () => ({ name: 'mock-react' }),
}))
vi.mock('@tailwindcss/vite', () => ({
  default: () => ({ name: 'mock-tailwind' }),
}))

import { DryRunPanel } from '../src/components/DryRunPanel.tsx'
import { JsoncEditor, type JsoncEditorPatchRequest } from '../src/components/JsoncEditor.tsx'
import * as filterExplainLocal from '../src/lib/filter-explain-local.ts'
import { type ControlPlaneRpcClient, RpcClientError } from '../src/lib/rpc-client.ts'
import { ConfigPage } from '../src/pages/ConfigPage.tsx'
import { FiltersPage } from '../src/pages/FiltersPage.tsx'
import {
  CLIENT_BUILD_HASH_PLACEHOLDER,
  CLIENT_MANIFEST_FILENAME,
  computeDeterministicBuildHash,
  createClientBuildHashPlugin,
} from '../vite.config.ts'

const MAX_REDOS_REJECTION_MS = 5
const EVIL_REPEAT_COUNT = 35
const OVER_LIMIT_PATTERN_LENGTH = 257
const EXPECTED_BLOCKED_REDOS_PATTERN_COUNT = 33
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503

function createMockRpcClient(
  callHandler: <TKey extends BuiltinRpcKey>(
    rpcKey: TKey,
    input: BuiltinRpcContractMap[TKey]['input'],
    signal?: AbortSignal,
  ) => Promise<BuiltinRpcContractMap[TKey]['output']>,
): ControlPlaneRpcClient {
  return {
    call: callHandler,
    getAuthStatus: async () => ({
      authMode: 'token',
      isBootstrapPending: false,
      isAuthenticated: true,
      principal: { id: 'u-owner', username: 'owner', role: 'owner', authMode: 'cookie' },
    }),
    login: async () => ({
      principal: { id: 'u-owner', username: 'owner', role: 'owner', authMode: 'cookie' },
    }),
    logout: async () => undefined,
    getManifest: async () => ({
      apiVersion: 1,
      serverEpoch: 'epoch-1',
      clientBuildHash: 'hash-1',
      principalRole: 'owner',
      methods: [],
      slots: [],
      mcpApps: [],
    }),
  }
}

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('FiltersPage persisted channel_rules CRUD (W2-H1)', () => {
  it('loads persisted rules, saves via filters/saveChannelRule RPC, forwards AbortSignal to filters/explain, and supports delete', async () => {
    const storedRules: ControlPlaneChannelRule[] = [
      {
        id: 'rule-existing-1',
        scopeType: 'guild',
        scopeId: '10086',
        pluginId: 'plugin-jukebox',
        enabled: true,
        filter: { op: 'eq', field: 'platform', value: 'onebot' },
        updatedBy: 'webui:owner',
        updatedAt: 1000,
      },
    ]
    const savedCalls: unknown[] = []
    const deletedCalls: unknown[] = []
    const explainSignals: Array<AbortSignal | undefined> = []

    const rpcClient = createMockRpcClient(async (rpcKey, input, signal) => {
      if (rpcKey === 'filters/listChannelRules') {
        return { items: [...storedRules] } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'plugins/catalog') {
        return {
          rev: 1,
          schemaVersion: 2,
          items: [
            {
              manifest: { displayName: '点歌台' },
              entries: [{ id: 'plugin-jukebox' }],
            },
            {
              manifest: { displayName: '语音合成' },
              entries: [{ id: 'plugin-tts' }],
            },
          ],
        } as unknown as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'filters/saveChannelRule') {
        const payload = input as BuiltinRpcContractMap['filters/saveChannelRule']['input']
        savedCalls.push(payload)
        const nextRule: ControlPlaneChannelRule = {
          id: `rule-${payload.scopeType}-${payload.scopeId}-${payload.pluginId}`,
          scopeType: payload.scopeType,
          scopeId: payload.scopeId,
          pluginId: payload.pluginId,
          enabled: payload.enabled,
          filter: payload.filter ?? null,
          updatedBy: 'webui:owner',
          updatedAt: 2000,
        }
        const existingIndex = storedRules.findIndex(
          (item) =>
            item.scopeType === nextRule.scopeType &&
            item.scopeId === nextRule.scopeId &&
            item.pluginId === nextRule.pluginId,
        )
        if (existingIndex >= 0) storedRules[existingIndex] = nextRule
        else storedRules.push(nextRule)
        return { rule: nextRule } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'filters/deleteChannelRule') {
        const payload = input as BuiltinRpcContractMap['filters/deleteChannelRule']['input']
        deletedCalls.push(payload)
        const targetIndex = storedRules.findIndex(
          (item) =>
            item.scopeType === payload.scopeType &&
            item.scopeId === payload.scopeId &&
            item.pluginId === payload.pluginId,
        )
        if (targetIndex >= 0) storedRules.splice(targetIndex, 1)
        return {
          isDeleted: targetIndex >= 0,
          scopeType: payload.scopeType,
          scopeId: payload.scopeId,
          pluginId: payload.pluginId,
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'filters/explain') {
        explainSignals.push(signal)
        const explainInput = input as BuiltinRpcContractMap['filters/explain']['input']
        const tree = filterExplainLocal.explainFilterAstLocal(explainInput.ast, explainInput.input)
        return {
          matched: tree.matched,
          elapsedUs: 10,
          tree,
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      throw new Error(`Unexpected RPC: ${rpcKey}`)
    })

    const queryClient = createTestQueryClient()
    render(
      <QueryClientProvider client={queryClient}>
        <FiltersPage rpcClient={rpcClient} />
      </QueryClientProvider>,
    )

    expect(await screen.findByText('plugin-jukebox')).toBeTruthy()
    expect(document.querySelectorAll('[data-explain-status]')).toHaveLength(0)
    expect(explainSignals).toHaveLength(0)

    fireEvent.click(screen.getByTestId('filter-simulator-toggle-btn'))
    await waitFor(() => expect(explainSignals.length).toBeGreaterThan(0))
    expect(explainSignals[0]).toBeInstanceOf(AbortSignal)

    // Selecting an existing rule loads its scope & pluginId into the metadata bar
    fireEvent.click(screen.getByText('plugin-jukebox'))
    expect((screen.getByLabelText('规则作用域') as HTMLSelectElement).value).toBe('guild')
    expect((screen.getByLabelText('作用域 ID') as HTMLInputElement).value).toBe('10086')
    expect((screen.getByLabelText('插件条目 ID') as HTMLSelectElement).value).toBe('plugin-jukebox')

    // Switching from guild:10086 to global resets scopeId to '*' and blocks non-'*' global saves
    fireEvent.change(screen.getByLabelText('规则作用域'), { target: { value: 'global' } })
    expect((screen.getByLabelText('作用域 ID') as HTMLInputElement).value).toBe('*')
    fireEvent.change(screen.getByLabelText('作用域 ID'), { target: { value: '10086' } })
    fireEvent.click(screen.getByText('保存规则'))
    expect(screen.getByTestId('filter-save-error').textContent).toContain('*')
    expect(savedCalls).toHaveLength(0)

    // Create a new rule and confirm discarding dirty edits first, then guard blank metadata fields
    fireEvent.click(screen.getByText('新建规则'))
    fireEvent.click(screen.getByTestId('studio-confirm-accept'))
    fireEvent.click(screen.getByText('保存规则'))
    expect(screen.getByTestId('filter-save-error')).toBeTruthy()
    expect(savedCalls).toHaveLength(0)

    fireEvent.change(screen.getByLabelText('规则作用域'), { target: { value: 'channel' } })
    fireEvent.change(screen.getByLabelText('作用域 ID'), { target: { value: 'group:20002' } })
    fireEvent.change(screen.getByLabelText('插件条目 ID'), { target: { value: 'plugin-tts' } })
    fireEvent.click(screen.getByText('保存规则'))

    await waitFor(() => expect(savedCalls).toHaveLength(1))
    expect(savedCalls[0]).toMatchObject({
      scopeType: 'channel',
      scopeId: 'group:20002',
      pluginId: 'plugin-tts',
      enabled: true,
      filter: {
        op: 'and',
        children: [
          { op: 'in', field: 'platform', values: ['discord', 'telegram', 'onebot'] },
          { op: 'eq', field: 'isDirect', value: false },
        ],
      },
    })

    expect(await screen.findByTestId('filter-save-feedback')).toBeTruthy()
    expect(await screen.findByText('plugin-tts')).toBeTruthy()

    fireEvent.click(screen.getByLabelText('删除规则 plugin-jukebox'))
    expect(screen.getByTestId('studio-confirm-dialog')).toBeTruthy()
    expect(deletedCalls).toHaveLength(0)
    fireEvent.click(screen.getByTestId('studio-confirm-accept'))
    await waitFor(() => expect(deletedCalls).toHaveLength(1))
    expect(deletedCalls[0]).toEqual({
      scopeType: 'guild',
      scopeId: '10086',
      pluginId: 'plugin-jukebox',
    })
    await waitFor(() => expect(screen.queryByText('plugin-jukebox')).toBeNull())
  })

  it('returns FiltersPage to clean non-dirty state after rule edit A -> B -> A despite monotonic _uid changes', async () => {
    const storedRule: ControlPlaneChannelRule = {
      id: 'rule-clean-1',
      scopeType: 'guild',
      scopeId: '10086',
      pluginId: 'plugin-jukebox',
      enabled: true,
      filter: { op: 'eq', field: 'platform', value: 'onebot' },
      updatedBy: 'webui:owner',
      updatedAt: 1000,
    }
    const rpcClient = createMockRpcClient(async (rpcKey, input) => {
      if (rpcKey === 'filters/listChannelRules') {
        return { items: [storedRule] } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'plugins/catalog') {
        return {
          rev: 1,
          schemaVersion: 2,
          items: [
            {
              manifest: { displayName: '点歌台' },
              entries: [{ id: 'plugin-jukebox' }],
            },
          ],
        } as unknown as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'filters/explain') {
        const explainInput = input as BuiltinRpcContractMap['filters/explain']['input']
        const tree = filterExplainLocal.explainFilterAstLocal(explainInput.ast, explainInput.input)
        return {
          matched: tree.matched,
          elapsedUs: 5,
          tree,
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      throw new Error(`Unexpected RPC: ${rpcKey}`)
    })

    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <FiltersPage rpcClient={rpcClient} />
      </QueryClientProvider>,
    )

    fireEvent.click(await screen.findByText('plugin-jukebox'))

    // Edit value A -> B -> A and verify semantic dirty state resets cleanly.
    const valueInput = screen.getByLabelText('条件值')
    fireEvent.change(valueInput, { target: { value: 'discord' } })
    fireEvent.change(valueInput, { target: { value: 'onebot' } })

    // Because semantic AST matches baseline, clicking 新建规则 must NOT open the discard dialog.
    fireEvent.click(screen.getByText('新建规则'))
    expect(screen.queryByTestId('studio-confirm-dialog')).toBeNull()

    // Select rule again, delete leaf and re-add identical leaf (fresh monotonic _uid), still clean!
    fireEvent.click(screen.getByText('plugin-jukebox'))
    fireEvent.click(screen.getByLabelText('删除条件'))
    fireEvent.click(screen.getByRole('button', { name: '添加条件' }))
    fireEvent.change(screen.getByLabelText('条件字段'), { target: { value: 'platform' } })
    fireEvent.change(screen.getByLabelText('条件值'), { target: { value: 'onebot' } })
    fireEvent.click(screen.getByText('新建规则'))
    expect(screen.queryByTestId('studio-confirm-dialog')).toBeNull()
  })
})

describe('W2-N1 local regex safety guard calibration & 33-case ReDoS suite', () => {
  it('permits anchored disjoint-separator email/semver patterns while blocking all 33 ReDoS & bypass patterns', () => {
    expect(filterExplainLocal.validateLocalRegexSafety('^[\\w.-]+@[\\w.-]+\\.\\w+$')).toEqual({
      isSafe: true,
    })
    expect(
      filterExplainLocal.validateLocalRegexSafety('^[\\w.-]+@[\\w.-]+\\.[a-z]{2,10}$', 'i'),
    ).toEqual({ isSafe: true })
    expect(filterExplainLocal.validateLocalRegexSafety('^v?\\d+\\.\\d+$')).toEqual({
      isSafe: true,
    })

    const blockedPatterns: readonly string[] = [
      '(a+)+$',
      '([a-zA-Z]+)*$',
      '(a|aa)+$',
      '(a|a?)+$',
      '((a+)+)+b',
      '(a*)*b',
      '(.*a){20}',
      '(\\w+\\s?)*$',
      '^(\\w+\\s?)*\\w+$',
      '^(([a-z])+.)+[A-Z]([a-z])+$',
      '(a+){2,10}b',
      '(a|b|ab)+$',
      '(?:a+)+!',
      '(?:\\d+)+x',
      '(?:\\w+\\w+)+$',
      '(?:\\s*\\w+)+$',
      'a+a+b',
      '\\w+\\w+!',
      '\\d+\\d+!',
      '.*.*x',
      'a*a*a*b',
      '[a-z]+[a-z]+!',
      '^[\\w.-]+\\.[\\w.-]+$',
      '^[\\w.-]+\\.\\w+\\.[\\w.-]+$',
      '[\\w.-]+\\.\\w+!',
      '(?=a+)a+',
      '(?!a)a+',
      '(?<=a)b',
      '(?<!a)b',
      '(a)\\1+',
      'a{1,1001}',
      '(((((((((((((((((a)))))))))))))))))',
      'a'.repeat(OVER_LIMIT_PATTERN_LENGTH),
    ]
    expect(blockedPatterns).toHaveLength(EXPECTED_BLOCKED_REDOS_PATTERN_COUNT)
    for (const pattern of blockedPatterns) {
      const verdict = filterExplainLocal.validateLocalRegexSafety(pattern)
      expect(verdict.isSafe, `expected ReDoS/unsafe pattern blocked: ${pattern}`).toBe(false)
    }
  })
})

describe('DryRunPanel & filter-explain-local ReDoS defense and race control (W2-M2 / W2-M4)', () => {
  it('blocks local fallback on 400 FILTER_UNSAFE_REGEX and shows inline validation error banner', async () => {
    const localExplainSpy = vi.spyOn(filterExplainLocal, 'explainFilterAstLocal')
    const ast: FilterNode = { op: 'regex', field: 'text', pattern: '(a+)+$' }

    const requestServerExplain = vi.fn(async () => {
      throw new RpcClientError({
        status: HTTP_STATUS_BAD_REQUEST,
        code: 'FILTER_UNSAFE_REGEX',
        message: 'Nested quantifier detected inside repetition',
        isRetryable: false,
      })
    })

    render(<DryRunPanel ast={ast} requestServerExplain={requestServerExplain} />)

    const errorBanner = await screen.findByTestId('dry-run-error-banner')
    expect(errorBanner.textContent).toContain('FILTER_UNSAFE_REGEX')
    expect(errorBanner.textContent).toContain('Nested quantifier')
    expect(localExplainSpy).toHaveBeenCalledTimes(0)
    expect(screen.queryByTestId('dry-run-verdict')).toBeNull()
  })

  it('blocks local fallback on 400 FILTER_SYNTAX_ERROR and FILTER_COMPLEXITY_EXCEEDED', async () => {
    const localExplainSpy = vi.spyOn(filterExplainLocal, 'explainFilterAstLocal')
    const ast: FilterNode = { op: 'eq', field: 'platform', value: 'onebot' }

    const requestServerExplain = vi.fn(async () => {
      throw new RpcClientError({
        status: HTTP_STATUS_BAD_REQUEST,
        code: 'FILTER_COMPLEXITY_EXCEEDED',
        message: 'AST depth exceeded limit',
        isRetryable: false,
      })
    })

    render(<DryRunPanel ast={ast} requestServerExplain={requestServerExplain} />)

    const errorBanner = await screen.findByTestId('dry-run-error-banner')
    expect(errorBanner.textContent).toContain('FILTER_COMPLEXITY_EXCEEDED')
    expect(localExplainSpy).toHaveBeenCalledTimes(0)
  })

  it('allows local fallback ONLY on 503 KERNEL_SERVICE_UNAVAILABLE or WEBUI_NETWORK_ERROR', async () => {
    const localExplainSpy = vi.spyOn(filterExplainLocal, 'explainFilterAstLocal')
    const ast: FilterNode = { op: 'eq', field: 'platform', value: 'onebot' }

    const requestServerExplain = vi.fn(async () => {
      throw new RpcClientError({
        status: HTTP_STATUS_SERVICE_UNAVAILABLE,
        code: 'KERNEL_SERVICE_UNAVAILABLE',
        message: 'Filter service offline',
        isRetryable: true,
      })
    })

    render(<DryRunPanel ast={ast} requestServerExplain={requestServerExplain} />)

    const verdict = await screen.findByTestId('dry-run-verdict')
    expect(verdict.textContent).toContain('放行')
    expect(localExplainSpy).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('dry-run-error-banner')).toBeNull()
  })

  it('rejects ReDoS patterns in explainFilterAstLocal in < 5ms without calling RegExp', () => {
    const regExpSpy = vi.spyOn(globalThis, 'RegExp')
    const evilInput = `${'a'.repeat(EVIL_REPEAT_COUNT)}!`
    const ast: FilterNode = { op: 'regex', field: 'text', pattern: '(a+)+$' }

    const startedAt = performance.now()
    const result = filterExplainLocal.explainFilterAstLocal(ast, { text: evilInput })
    const elapsedMs = performance.now() - startedAt

    expect(elapsedMs).toBeLessThan(MAX_REDOS_REJECTION_MS)
    expect(result.matched).toBe(false)
    expect(result.reason).toContain('FILTER_UNSAFE_REGEX')
    expect(regExpSpy).toHaveBeenCalledTimes(0)
    regExpSpy.mockRestore()

    expect(filterExplainLocal.validateLocalRegexSafety('(a|a)+').isSafe).toBe(false)
    expect(filterExplainLocal.validateLocalRegexSafety('(a|ab)+').isSafe).toBe(false)
    expect(filterExplainLocal.validateLocalRegexSafety('(a)\\1').isSafe).toBe(false)
    expect(filterExplainLocal.validateLocalRegexSafety('(?<g>a)\\k<g>').isSafe).toBe(false)
    expect(filterExplainLocal.validateLocalRegexSafety('(?=foo)bar').isSafe).toBe(false)
    expect(filterExplainLocal.validateLocalRegexSafety('(?<=foo)bar').isSafe).toBe(false)
    expect(filterExplainLocal.validateLocalRegexSafety('a+a+').isSafe).toBe(false)
    expect(
      filterExplainLocal.validateLocalRegexSafety('a'.repeat(OVER_LIMIT_PATTERN_LENGTH)).isSafe,
    ).toBe(false)

    expect(filterExplainLocal.validateLocalRegexSafety('^order-[0-9]{4}$').isSafe).toBe(true)
    const safeResult = filterExplainLocal.explainFilterAstLocal(
      { op: 'regex', field: 'text', pattern: '^order-[0-9]{4}$' },
      { text: 'order-2026' },
    )
    expect(safeResult.matched).toBe(true)
    expect(filterExplainLocal.validateLocalRegexSafety('^/deploy\\s+(prod|staging)$').isSafe).toBe(
      true,
    )
  })

  it('aborts superseded DryRun requests and drops stale slow responses so newer results win', async () => {
    const ast: FilterNode = { op: 'eq', field: 'guildId', value: '10086' }
    const resolvers: Array<(tree: FilterExplainNode) => void> = []
    const capturedSignals: Array<AbortSignal | undefined> = []

    const requestServerExplain = vi.fn(
      (_targetAst: FilterNode, _evalInput: FilterEvalInput, signal?: AbortSignal) => {
        capturedSignals.push(signal)
        return new Promise<FilterExplainNode>((resolve) => {
          resolvers.push(resolve)
        })
      },
    )

    render(<DryRunPanel ast={ast} requestServerExplain={requestServerExplain} />)

    await waitFor(() => expect(resolvers).toHaveLength(1))
    expect(capturedSignals[0]?.aborted).toBe(false)

    // Trigger second rapid DryRun before first finishes
    fireEvent.change(screen.getByLabelText('模拟 guildId'), { target: { value: '20002' } })
    await waitFor(() => expect(resolvers).toHaveLength(2))
    expect(capturedSignals[0]?.aborted).toBe(true)
    expect(capturedSignals[1]?.aborted).toBe(false)

    // Newer second request resolves first as 拦截
    await act(async () => {
      resolvers[1]?.({
        op: 'eq',
        field: 'guildId',
        matched: false,
        reason: 'new-fast-unmatched',
      })
    })
    expect((await screen.findByTestId('dry-run-verdict')).textContent).toContain('拦截')
    expect(document.body.textContent).toContain('new-fast-unmatched')

    // Stale first slow request resolves later as 放行 — MUST be discarded
    await act(async () => {
      resolvers[0]?.({
        op: 'eq',
        field: 'guildId',
        matched: true,
        reason: 'stale-slow-matched',
      })
    })
    expect(screen.getByTestId('dry-run-verdict').textContent).toContain('拦截')
    expect(document.body.textContent).not.toContain('stale-slow-matched')
  })
})

describe('JsoncEditor & ConfigPage rawJsonc submission and port validation (W2-M3)', () => {
  it('submits rawJsonc payload from JSONC source tab while preserving comments and blocks invalid ports', async () => {
    const submittedPatches: JsoncEditorPatchRequest[] = []
    const initialRaw = '{\n  // keep my comment\n  "webui": { "port": 5140 }\n}'

    render(
      <JsoncEditor
        snapshot={{
          rev: 7,
          snapshotHash: 'snap-7',
          rawJsonc: initialRaw,
          data: { webui: { host: '127.0.0.1', port: 5140 }, runtime: { log: { level: 'info' } } },
          secretKeys: [],
        }}
        onSubmitPatch={(request) => submittedPatches.push(request)}
      />,
    )

    // Invalid port blocks save even when another valid field is modified
    const portInput = screen.getByLabelText('webui.port') as HTMLInputElement
    const logSelect = screen.getByLabelText('runtime.log.level') as HTMLSelectElement
    const saveButton = screen.getByText('保存配置') as HTMLButtonElement

    fireEvent.change(logSelect, { target: { value: 'debug' } })
    expect(saveButton.disabled).toBe(false)

    for (const invalidPort of ['5140.5', '0', '-1', '70000', 'abc', '']) {
      fireEvent.change(portInput, { target: { value: invalidPort } })
      expect(screen.getByTestId('webui-port-error')).toBeTruthy()
      expect(portInput.getAttribute('aria-invalid')).toBe('true')
      expect(saveButton.disabled).toBe(true)
    }

    fireEvent.click(saveButton)
    expect(submittedPatches).toHaveLength(0)

    // Fixing port to a valid integer clears error and allows form submission
    fireEvent.change(portInput, { target: { value: '8080' } })
    expect(screen.queryByTestId('webui-port-error')).toBeNull()
    expect(saveButton.disabled).toBe(false)
    fireEvent.click(saveButton)
    expect(submittedPatches).toHaveLength(1)
    expect(submittedPatches[0]).toEqual({
      expectedRev: 7,
      summary: 'WebUI Studio 配置更新',
      edits: [
        { path: ['webui', 'port'], value: 8080 },
        { path: ['runtime', 'log', 'level'], value: 'debug' },
      ],
      isDryRun: false,
    })

    // Switch to JSONC source tab and edit with comments
    fireEvent.click(screen.getByText('JSONC 源码视图'))
    const jsoncTextarea = (await screen.findByLabelText('JSONC 配置源码')) as HTMLTextAreaElement
    expect(saveButton.disabled).toBe(true)

    const editedRaw = '{\n  // keep my comment\n  // added note\n  "webui": { "port": 5141 }\n}'
    fireEvent.change(jsoncTextarea, { target: { value: editedRaw } })

    const previewButton = screen.getByText('预览影响') as HTMLButtonElement
    expect(previewButton.disabled).toBe(false)
    expect(saveButton.disabled).toBe(false)

    fireEvent.click(previewButton)
    fireEvent.click(saveButton)

    expect(submittedPatches.slice(1)).toEqual([
      {
        expectedRev: 7,
        summary: 'WebUI Studio 配置更新',
        rawJsonc: editedRaw,
        isDryRun: true,
      },
      {
        expectedRev: 7,
        summary: 'WebUI Studio 配置更新',
        rawJsonc: editedRaw,
        isDryRun: false,
      },
    ])
  })

  it('forwards rawJsonc patch through ConfigPage, syncs baselineRev cleanly after save, and still preserves drafts on external drift', async () => {
    const patchPayloads: unknown[] = []
    let currentRev = 4
    let currentRaw = '{\n  // original comment\n  "runtime": { "log": { "level": "info" } }\n}'
    const updatedRaw1 = '{\n  // original comment\n  "runtime": { "log": { "level": "warn" } }\n}'
    const updatedRaw2 = '{\n  // original comment\n  "runtime": { "log": { "level": "error" } }\n}'
    const unsavedLocalDraft =
      '{\n  // unsaved local draft\n  "runtime": { "log": { "level": "debug" } }\n}'

    const rpcClient = createMockRpcClient(async (rpcKey, input) => {
      if (rpcKey === 'config/getMasked') {
        return {
          rev: currentRev,
          snapshotHash: `snap-${String(currentRev)}`,
          rawJsonc: currentRaw,
          data: { runtime: { log: { level: 'info' } } },
          secretKeys: [],
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'config/revisions') {
        return {
          items: [],
          source: 'backup',
          isDbAvailable: false,
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'diagnostics/plugins') {
        return { items: [], nextCursor: null } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      if (rpcKey === 'config/patch') {
        const patchInput = input as BuiltinRpcContractMap['config/patch']['input']
        patchPayloads.push(patchInput)
        currentRev += 1
        if ('rawJsonc' in patchInput && typeof patchInput.rawJsonc === 'string') {
          currentRaw = patchInput.rawJsonc
        }
        return {
          rev: currentRev,
          snapshotHash: `snap-${String(currentRev)}`,
          level: 'L0',
          restartRequired: false,
          changedPointers: ['/runtime/log/level'],
          affectedEntryIds: [],
          redactedPatch: [],
          reconciledAt: 1000,
        } as BuiltinRpcContractMap[typeof rpcKey]['output']
      }
      throw new Error(`Unexpected RPC: ${rpcKey}`)
    })

    const queryClient = createTestQueryClient()
    render(
      <QueryClientProvider client={queryClient}>
        <ConfigPage rpcClient={rpcClient} />
      </QueryClientProvider>,
    )

    fireEvent.click(screen.getByText('JSONC 源码视图'))
    const textarea = (await screen.findByLabelText('JSONC 配置源码')) as HTMLTextAreaElement
    await waitFor(() => expect(textarea.value).toBe(currentRaw))

    // First save: rev 4 -> 5
    fireEvent.change(textarea, { target: { value: updatedRaw1 } })
    fireEvent.click(screen.getByText('保存配置'))

    await waitFor(() => expect(patchPayloads).toHaveLength(1))
    expect(patchPayloads[0]).toEqual({
      expectedRev: 4,
      summary: 'WebUI Studio 配置更新',
      rawJsonc: updatedRaw1,
    })

    // After refetch returns rev 5, baseline syncs cleanly without false remote-drift alert
    await waitFor(() => expect(screen.getByText('修订版 #5')).toBeTruthy())
    expect(document.body.textContent).not.toContain('远端配置已更新')
    expect((screen.getByText('保存配置') as HTMLButtonElement).disabled).toBe(true)

    // Second save must carry expectedRev: 5 (no 409 conflict)
    fireEvent.change(textarea, { target: { value: updatedRaw2 } })
    fireEvent.click(screen.getByText('保存配置'))

    await waitFor(() => expect(patchPayloads).toHaveLength(2))
    expect(patchPayloads[1]).toEqual({
      expectedRev: 5,
      summary: 'WebUI Studio 配置更新',
      rawJsonc: updatedRaw2,
    })
    await waitFor(() => expect(screen.getByText('修订版 #6')).toBeTruthy())

    // External remote update to rev 7 while local draft is dirty MUST preserve local draft & warn
    fireEvent.change(textarea, { target: { value: unsavedLocalDraft } })
    currentRev = 7
    currentRaw = '{\n  // external change\n  "runtime": { "log": { "level": "fatal" } }\n}'
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['webui', 'config', 'masked'] })
    })

    await waitFor(() => expect(document.body.textContent).toContain('远端配置已更新至修订版 #7'))
    expect(textarea.value).toBe(unsavedLocalDraft)
  })
})

describe('vite.config.ts deterministic clientBuildHash plugin (W2-M1)', () => {
  it('injects __ELYSIA_CLIENT_BUILD_HASH__ and emits matching client-manifest.json in generateBundle', () => {
    const plugin = createClientBuildHashPlugin()
    const configHook = typeof plugin.config === 'function' ? plugin.config : plugin.config?.handler
    expect(configHook).toBeTypeOf('function')

    const serveConfig = configHook?.call(
      {} as never,
      {},
      { command: 'serve', mode: 'development', isSsrBuild: false, isPreview: false },
    ) as { readonly define?: Readonly<Record<string, string>> } | undefined
    expect(serveConfig?.define?.__ELYSIA_CLIENT_BUILD_HASH__).toBe(JSON.stringify('dev-local'))

    const buildConfig = configHook?.call(
      {} as never,
      {},
      { command: 'build', mode: 'production', isSsrBuild: false, isPreview: false },
    ) as { readonly define?: Readonly<Record<string, string>> } | undefined
    expect(buildConfig?.define?.__ELYSIA_CLIENT_BUILD_HASH__).toBe(
      JSON.stringify(CLIENT_BUILD_HASH_PLACEHOLDER),
    )

    const bundleA = {
      'assets/index-abc.js': {
        type: 'chunk' as const,
        code: `const HASH = "${CLIENT_BUILD_HASH_PLACEHOLDER}"; export { HASH };`,
      },
      'index.html': {
        type: 'asset' as const,
        source: '<!doctype html><html></html>',
      },
    }
    const bundleAClone = {
      'assets/index-abc.js': {
        type: 'chunk' as const,
        code: `const HASH = "${CLIENT_BUILD_HASH_PLACEHOLDER}"; export { HASH };`,
      },
      'index.html': {
        type: 'asset' as const,
        source: '<!doctype html><html></html>',
      },
    }
    const bundleB = {
      'assets/index-abc.js': {
        type: 'chunk' as const,
        code: `const HASH = "${CLIENT_BUILD_HASH_PLACEHOLDER}"; console.log("v2");`,
      },
      'index.html': {
        type: 'asset' as const,
        source: '<!doctype html><html></html>',
      },
    }

    const hashA1 = computeDeterministicBuildHash(bundleA)
    const hashA2 = computeDeterministicBuildHash(bundleAClone)
    const hashB = computeDeterministicBuildHash(bundleB)
    expect(hashA1).toMatch(/^[0-9a-f]{32}$/)
    expect(hashA1).toBe(hashA2)
    expect(hashA1).not.toBe(hashB)

    const emittedAssets: Array<{ readonly fileName: string; readonly source: string }> = []
    const generateBundleHook =
      typeof plugin.generateBundle === 'function'
        ? plugin.generateBundle
        : plugin.generateBundle?.handler
    expect(generateBundleHook).toBeTypeOf('function')

    generateBundleHook?.call(
      {
        emitFile: (asset: { readonly fileName: string; readonly source: string }) => {
          emittedAssets.push(asset)
        },
      } as never,
      {} as never,
      bundleA as never,
      false,
    )

    expect(emittedAssets).toHaveLength(1)
    expect(emittedAssets[0]?.fileName).toBe(CLIENT_MANIFEST_FILENAME)
    const manifest = JSON.parse(emittedAssets[0]?.source ?? '{}') as {
      readonly clientBuildHash?: string
    }
    expect(manifest.clientBuildHash).toBe(hashA1)
    expect(bundleA['assets/index-abc.js'].code).toContain(hashA1)
    expect(bundleA['assets/index-abc.js'].code).not.toContain(CLIENT_BUILD_HASH_PLACEHOLDER)
  })
})
