import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyLlmSourceTemplate,
  collectConfiguredModelIds,
  computeActualRequestUrlPreview,
  extractApiKeyForDiscover,
  LLM_SOURCE_TEMPLATES,
  LlmSourceHybridConfigPanel,
  parseOverrideJsonValue,
  toggleConfiguredModel,
} from '../src/ui/config.ts'

interface FakeVNode {
  readonly type: unknown
  readonly props: Record<string, unknown> | null
  readonly children: readonly unknown[]
}

function installFakeStudioReact(): { readonly resetState: () => void } {
  const states: unknown[] = []
  let cursor = 0
  const React = {
    createElement(
      type: unknown,
      props: Record<string, unknown> | null,
      ...children: unknown[]
    ): FakeVNode {
      return { type, props, children }
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const slot = cursor
      cursor += 1
      if (!(slot in states)) {
        states[slot] = typeof initial === 'function' ? (initial as () => T)() : initial
      }
      const setState = (next: T | ((prev: T) => T)): void => {
        states[slot] =
          typeof next === 'function' ? (next as (prev: T) => T)(states[slot] as T) : next
      }
      return [states[slot] as T, setState]
    },
  }
  ;(globalThis as unknown as { __ELYSIA_STUDIO_SDK__: unknown }).__ELYSIA_STUDIO_SDK__ = { React }
  return {
    resetState(): void {
      cursor = 0
    },
  }
}

function findByTestId(node: unknown, targetId: string): FakeVNode | null {
  if (node === null || node === undefined || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findByTestId(item, targetId)
      if (found) return found
    }
    return null
  }
  const vnode = node as FakeVNode
  if (vnode.props?.['data-testid'] === targetId) return vnode
  for (const child of vnode.children ?? []) {
    const found = findByTestId(child, targetId)
    if (found) return found
  }
  return null
}

function collectText(node: unknown): string {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(collectText).join('')
  const vnode = node as FakeVNode
  return (vnode.children ?? []).map(collectText).join('')
}

describe('LlmSourceHybridConfigPanel', () => {
  afterEach(() => {
    delete (globalThis as unknown as { __ELYSIA_STUDIO_SDK__?: unknown }).__ELYSIA_STUDIO_SDK__
  })

  it('computes standard and trailing-slash verbatim URL previews accurately', () => {
    expect(
      computeActualRequestUrlPreview(
        'https://api.openai.com',
        'openai-chat-completions',
        'gpt-4.1',
      ),
    ).toEqual({
      url: 'https://api.openai.com/v1/chat/completions',
      isVerbatim: false,
    })
    expect(
      computeActualRequestUrlPreview(
        'https://proxy.example.com/chat/',
        'openai-chat-completions',
        'gpt-4.1',
      ),
    ).toEqual({
      url: 'https://proxy.example.com/chat',
      isVerbatim: true,
    })
    expect(
      computeActualRequestUrlPreview(
        'https://generativelanguage.googleapis.com',
        'google-generate-content',
        'gemini-2.5-pro',
      ),
    ).toEqual({
      url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent',
      isVerbatim: false,
    })
  })

  it('extracts masked secret references and toggles models preserving at least one', () => {
    expect(
      extractApiKeyForDiscover({ masked: true, source: 'secret', ref: 'my_key', value: '***' }),
    ).toBe(`\${secret:my_key}`)
    expect(
      extractApiKeyForDiscover({
        masked: true,
        source: 'env',
        ref: 'OPENAI_API_KEY',
        value: '***',
      }),
    ).toBe(`\${env:OPENAI_API_KEY}`)
    expect(extractApiKeyForDiscover('sk-raw')).toBe('sk-raw')

    expect(parseOverrideJsonValue('false')).toBe(false)
    expect(parseOverrideJsonValue('{"a":1}')).toEqual({ a: 1 })
    expect(parseOverrideJsonValue('plain-text')).toBe('plain-text')

    const ollama = LLM_SOURCE_TEMPLATES.find((item) => item.id === 'ollama')
    if (!ollama) throw new Error('missing ollama template')
    const applied = applyLlmSourceTemplate({ sourceId: 'old' }, ollama)
    expect(applied.sourceId).toBe('ollama')
    expect(applied.baseUrl).toBe('http://127.0.0.1:11434')

    const single = { models: ['only-one'] }
    expect(toggleConfiguredModel(single, 'only-one')).toBeNull()
    const added = toggleConfiguredModel(single, 'second')
    expect(collectConfiguredModelIds(added?.models)).toEqual(new Set(['only-one', 'second']))
  })

  it('renders panel, applies templates, previews wire body, and discovers remote models', async () => {
    const harness = installFakeStudioReact()
    const onChange = vi.fn()
    const notify = vi.fn()
    const callRpc = vi.fn(async (rpcKey: string) => {
      if (rpcKey === 'llmSource/previewWire') {
        return {
          resolvedUrl: 'https://api.openai.com/v1/chat/completions',
          method: 'POST',
          headers: { Authorization: 'Bearer [REDACTED]' },
          wireBodyJson: '{\n  "model": "gpt-4.1"\n}',
          diagnostics: [],
        }
      }
      return {
        endpoint: 'https://api.openai.com/v1/models',
        items: [
          { id: 'gpt-4.1', displayName: 'GPT-4.1' },
          { id: 'o4-mini', displayName: 'o4-mini' },
        ],
      }
    })

    let value: Record<string, unknown> = {
      sourceId: 'openai',
      baseUrl: 'https://api.openai.com',
      apiKey: { masked: true, source: 'secret', ref: 'openai_key', value: '***' },
      protocols: [{ protocolId: 'openai-chat-completions', enabled: true }],
      models: ['gpt-4.1'],
    }
    const render = (): FakeVNode => {
      harness.resetState()
      return LlmSourceHybridConfigPanel({
        value,
        onChange: (next) => {
          value = next
          onChange(next)
        },
        callRpc,
        readOnly: false,
        notify,
      }) as FakeVNode
    }

    const tree = render()
    expect(findByTestId(tree, 'llm-source-hybrid-panel')).not.toBeNull()
    expect(collectText(findByTestId(tree, 'llm-source-url-preview-0'))).toContain(
      'https://api.openai.com/v1/chat/completions',
    )

    const previewBtn = findByTestId(tree, 'llm-source-preview-btn-0')
    if (typeof previewBtn?.props?.onClick !== 'function') {
      throw new Error('missing preview button onClick handler')
    }
    ;(previewBtn.props.onClick as () => void)()
    await vi.waitFor(() => {
      expect(callRpc).toHaveBeenCalledWith(
        'llmSource/previewWire',
        expect.objectContaining({
          protocolId: 'openai-chat-completions',
        }),
      )
    })

    const afterPreview = render()
    expect(collectText(findByTestId(afterPreview, 'llm-source-wire-preview-0'))).toContain(
      '"model": "gpt-4.1"',
    )

    const discoverBtn = findByTestId(afterPreview, 'llm-source-discover-btn')
    if (typeof discoverBtn?.props?.onClick !== 'function') {
      throw new Error('missing discover button onClick handler')
    }
    ;(discoverBtn.props.onClick as () => void)()
    await vi.waitFor(() => {
      expect(callRpc).toHaveBeenCalledWith('llm/discoverModels', {
        protocol: 'openai-compatible',
        baseUrl: 'https://api.openai.com',
        apiKey: `\${secret:openai_key}`,
      })
    })

    const afterDiscover = render()
    expect(collectText(findByTestId(afterDiscover, 'llm-source-discovered-list'))).toContain(
      'o4-mini',
    )
    expect(notify).toHaveBeenCalled()
  })
})
