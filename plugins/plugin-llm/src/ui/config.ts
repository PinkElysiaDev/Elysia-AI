/**
 * Author-owned `inline-esm` Hybrid configuration UI for `@elysia-ai/plugin-llm`.
 *
 * Uses ONLY the host-provided `globalThis.__ELYSIA_STUDIO_SDK__.React` runtime
 * so this bundle has zero external runtime dependencies and runs directly inside
 * WebUI 2.0 `<PluginUiHost />` above the auto-projected `<SchemaForm />`.
 */

const DISCOVER_MODELS_RPC_KEY = 'llm/discoverModels'
const PREVIEW_WIRE_RPC_KEY = 'llmSource/previewWire'
const DEFAULT_BASE_URL = 'https://api.openai.com'
const DEFAULT_PROTOCOL_OPENAI_CHAT = 'openai-chat-completions'
const DEFAULT_PROTOCOL_OPENAI_RESPONSES = 'openai-responses'
const DEFAULT_PROTOCOL_ANTHROPIC = 'anthropic-messages'
const DEFAULT_PROTOCOL_GEMINI = 'google-generate-content'
const DEFAULT_OPERATION_PATH = '/v1/chat/completions'
const URL_TRAILING_SLASH = '/'
const TRAILING_SLASHES_PATTERN = /\/+$/
const MODEL_PATH_PLACEHOLDER = '{model}'
const FALLBACK_MODEL_SEGMENT = 'model'
const FALLBACK_PRIMARY_MODEL_ID = 'gpt-4.1'
const DEFAULT_HTTP_METHOD = 'POST'
const EMPTY_JSON_OBJECT = '{}'
const JSON_POINTER_PREFIX = '/'
const SECRET_SOURCE_ENV = 'env'
const SECRET_SOURCE_STORE = 'secret'
const DISCOVER_PROTOCOL_ANTHROPIC = 'anthropic'
const DISCOVER_PROTOCOL_OPENAI = 'openai-compatible'
const MAX_VISIBLE_DISCOVERED_MODELS = 60

const PANEL_CONTAINER_STYLE = Object.freeze({
  border: '1px solid var(--studio-border, #e2e8f0)',
  borderRadius: '12px',
  padding: '16px',
  background: 'var(--studio-surface, #ffffff)',
  display: 'flex',
  flexDirection: 'column',
  gap: '14px',
})

const INPUT_STYLE = Object.freeze({
  borderRadius: '6px',
  border: '1px solid var(--studio-border, #cbd5e1)',
  padding: '4px 8px',
  fontSize: '12px',
  background: 'transparent',
  color: 'var(--studio-text, #0f172a)',
})

const WIRE_PREVIEW_PRE_STYLE = Object.freeze({
  margin: 0,
  padding: '8px 10px',
  borderRadius: '8px',
  background: 'var(--studio-surface-muted, #f8fafc)',
  border: '1px solid var(--studio-border, #e2e8f0)',
  fontSize: '11px',
  overflowX: 'auto',
})

const ERROR_BANNER_STYLE = Object.freeze({
  fontSize: '12px',
  color: 'var(--studio-danger, #dc2626)',
})

type CreateElementFn = (
  type: string | ((props: Record<string, unknown>) => unknown),
  props: Record<string, unknown> | null,
  ...children: unknown[]
) => unknown

interface ReactLike {
  readonly createElement: CreateElementFn
  readonly useState: <T>(initial: T | (() => T)) => [T, (next: T | ((prev: T) => T)) => void]
}

interface StudioBrowserSdkBridge {
  readonly React: ReactLike
}

interface InputChangeEvent {
  readonly target?: { readonly value?: string }
}

/** Shape of a masked secret descriptor returned by `config/getMaskedSnapshot`. */
export interface MaskedSecretLike {
  readonly masked: true
  readonly source: 'secret' | 'env' | 'plaintext'
  readonly ref?: string
  readonly value: string
}

/** Single discovered model item returned by `llm/discoverModels`. */
export interface DiscoveredModelItem {
  readonly id: string
  readonly displayName: string
  readonly ownedBy?: string
}

/** Wire preview response returned by `llmSource/previewWire`. */
export interface WirePreviewResult {
  readonly resolvedUrl: string
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
  readonly wireBodyJson: string
  readonly diagnostics: readonly string[]
}

/** Editable protocol row inside `value.protocols`. */
export interface ProtocolRowState {
  readonly protocolId: string
  readonly enabled: boolean
  readonly baseUrl?: string
  readonly wireOverrides?: {
    readonly setBody?: Readonly<Record<string, unknown>>
    readonly removeBody?: readonly string[]
    readonly headers?: Readonly<Record<string, string>>
    readonly allowUnmodeledWireFields?: boolean
  }
}

/** Quick-start template descriptor shown at the top of the panel. */
export interface LlmSourceTemplate {
  readonly id: string
  readonly label: string
  readonly summary: string
  readonly sourceId: string
  readonly displayName: string
  readonly baseUrl: string
  readonly protocolId: string
  readonly models: readonly string[]
  readonly isApiKeyRequired: boolean
}

/** Props injected by WebUI 2.0 `<PluginUiHost />`. */
export interface LlmSourceHybridConfigProps {
  readonly value: Readonly<Record<string, unknown>>
  readonly onChange: (nextValue: Record<string, unknown>) => void
  readonly callRpc: (
    rpcKey: string,
    input?: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ) => Promise<unknown>
  readonly readOnly: boolean
  readonly notify: (level: 'info' | 'success' | 'warning' | 'error', message: string) => void
}

/** Selectable protocol options rendered in each row. */
export const BUILTIN_PROTOCOL_OPTIONS: readonly { readonly id: string; readonly label: string }[] =
  Object.freeze([
    Object.freeze({ id: DEFAULT_PROTOCOL_OPENAI_CHAT, label: 'OpenAI Chat Completions' }),
    Object.freeze({ id: DEFAULT_PROTOCOL_OPENAI_RESPONSES, label: 'OpenAI Responses' }),
    Object.freeze({ id: DEFAULT_PROTOCOL_ANTHROPIC, label: 'Anthropic Messages' }),
    Object.freeze({ id: DEFAULT_PROTOCOL_GEMINI, label: 'Google Gemini' }),
  ])

const OPERATION_PATH_BY_PROTOCOL: Readonly<Record<string, string>> = Object.freeze({
  [DEFAULT_PROTOCOL_OPENAI_CHAT]: DEFAULT_OPERATION_PATH,
  [DEFAULT_PROTOCOL_OPENAI_RESPONSES]: '/v1/responses',
  [DEFAULT_PROTOCOL_ANTHROPIC]: '/v1/messages',
  [DEFAULT_PROTOCOL_GEMINI]: '/v1beta/models/{model}:streamGenerateContent',
})

/** Protocol-first quick templates covering major protocols and gateways. */
export const LLM_SOURCE_TEMPLATES: readonly LlmSourceTemplate[] = Object.freeze([
  Object.freeze({
    id: 'openai-chat',
    label: 'OpenAI Chat',
    summary: 'Chat Completions · gpt-4.1',
    sourceId: 'openai',
    displayName: 'OpenAI Chat',
    baseUrl: 'https://api.openai.com',
    protocolId: DEFAULT_PROTOCOL_OPENAI_CHAT,
    models: Object.freeze(['gpt-4.1', 'gpt-4.1-mini']),
    isApiKeyRequired: true,
  }),
  Object.freeze({
    id: 'openai-responses',
    label: 'OpenAI Responses',
    summary: 'Responses API · gpt-5',
    sourceId: 'openai-responses',
    displayName: 'OpenAI Responses',
    baseUrl: 'https://api.openai.com',
    protocolId: DEFAULT_PROTOCOL_OPENAI_RESPONSES,
    models: Object.freeze(['gpt-5', 'gpt-4.1']),
    isApiKeyRequired: true,
  }),
  Object.freeze({
    id: 'anthropic',
    label: 'Anthropic Messages',
    summary: 'Claude 原生 · 自动缓存断点',
    sourceId: 'anthropic',
    displayName: 'Anthropic Claude',
    baseUrl: 'https://api.anthropic.com',
    protocolId: DEFAULT_PROTOCOL_ANTHROPIC,
    models: Object.freeze(['claude-sonnet-4-5', 'claude-opus-4-1']),
    isApiKeyRequired: true,
  }),
  Object.freeze({
    id: 'gemini',
    label: 'Google Gemini',
    summary: 'generateContent · 思考签名',
    sourceId: 'gemini',
    displayName: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    protocolId: DEFAULT_PROTOCOL_GEMINI,
    models: Object.freeze(['gemini-2.5-pro', 'gemini-2.5-flash']),
    isApiKeyRequired: true,
  }),
  Object.freeze({
    id: 'deepseek',
    label: 'DeepSeek',
    summary: 'deepseek-chat / reasoner',
    sourceId: 'deepseek',
    displayName: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    protocolId: DEFAULT_PROTOCOL_OPENAI_CHAT,
    models: Object.freeze(['deepseek-chat', 'deepseek-reasoner']),
    isApiKeyRequired: true,
  }),
  Object.freeze({
    id: 'openrouter',
    label: 'OpenRouter',
    summary: '多模型聚合网关',
    sourceId: 'openrouter',
    displayName: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api',
    protocolId: DEFAULT_PROTOCOL_OPENAI_CHAT,
    models: Object.freeze(['openai/gpt-5', 'anthropic/claude-sonnet-4-5']),
    isApiKeyRequired: true,
  }),
  Object.freeze({
    id: 'siliconflow',
    label: 'SiliconFlow',
    summary: '硅基流动 · Qwen / DeepSeek',
    sourceId: 'siliconflow',
    displayName: 'SiliconFlow',
    baseUrl: 'https://api.siliconflow.cn',
    protocolId: DEFAULT_PROTOCOL_OPENAI_CHAT,
    models: Object.freeze(['Qwen/Qwen2.5-72B-Instruct', 'deepseek-ai/DeepSeek-V3']),
    isApiKeyRequired: true,
  }),
  Object.freeze({
    id: 'ollama',
    label: 'Ollama 本地',
    summary: '127.0.0.1:11434 · 免密',
    sourceId: 'ollama',
    displayName: 'Ollama (本地)',
    baseUrl: 'http://127.0.0.1:11434',
    protocolId: DEFAULT_PROTOCOL_OPENAI_CHAT,
    models: Object.freeze(['qwen2.5:14b', 'llama3.1:8b']),
    isApiKeyRequired: false,
  }),
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isMaskedSecretLike(value: unknown): value is MaskedSecretLike {
  return isPlainObject(value) && value.masked === true
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function readModelIdFromEntry(entry: unknown): string | null {
  if (typeof entry === 'string') {
    const trimmed = entry.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (isPlainObject(entry) && typeof entry.id === 'string' && entry.id.trim().length > 0) {
    return entry.id.trim()
  }
  return null
}

/**
 * Resolve the effective outbound request URL preview matching `@elysia-ai/maheshvara`
 * trailing-slash verbatim mode semantics.
 */
export function computeActualRequestUrlPreview(
  baseUrl: string,
  protocolId: string,
  modelId: string,
): { readonly url: string; readonly isVerbatim: boolean } {
  const trimmed = baseUrl.trim() || DEFAULT_BASE_URL
  if (trimmed.endsWith(URL_TRAILING_SLASH)) {
    const stripped = trimmed.replace(TRAILING_SLASHES_PATTERN, '')
    return {
      url: stripped.length > 0 ? stripped : trimmed,
      isVerbatim: true,
    }
  }
  const operationPath = OPERATION_PATH_BY_PROTOCOL[protocolId] ?? DEFAULT_OPERATION_PATH
  const expanded = operationPath.replace(
    MODEL_PATH_PLACEHOLDER,
    encodeURIComponent(modelId || FALLBACK_MODEL_SEGMENT),
  )
  return { url: `${trimmed}${expanded}`, isVerbatim: false }
}

/**
 * Convert a live or masked `apiKey` value into an `llm/discoverModels`-compatible string.
 */
export function extractApiKeyForDiscover(rawApiKey: unknown): string | undefined {
  if (typeof rawApiKey === 'string') {
    const trimmed = rawApiKey.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (!isMaskedSecretLike(rawApiKey) || typeof rawApiKey.ref !== 'string') {
    return undefined
  }
  const refKey = rawApiKey.ref.trim()
  if (refKey.length === 0) return undefined
  if (rawApiKey.source === SECRET_SOURCE_ENV) return `\${env:${refKey}}`
  if (rawApiKey.source === SECRET_SOURCE_STORE) return `\${secret:${refKey}}`
  return undefined
}

/** Collect all currently configured model IDs from `value.models`. */
export function collectConfiguredModelIds(rawModels: unknown): ReadonlySet<string> {
  const ids = new Set<string>()
  if (!Array.isArray(rawModels)) return ids
  for (const entry of rawModels) {
    const id = readModelIdFromEntry(entry)
    if (id !== null) ids.add(id)
  }
  return ids
}

/** Normalize `value.protocols` into an editable array with at least one row. */
export function readProtocolRows(rawProtocols: unknown): ProtocolRowState[] {
  if (!Array.isArray(rawProtocols) || rawProtocols.length === 0) {
    return [{ protocolId: DEFAULT_PROTOCOL_OPENAI_CHAT, enabled: true }]
  }
  const rows: ProtocolRowState[] = []
  for (const item of rawProtocols) {
    if (!isPlainObject(item)) continue
    const protocolId =
      typeof item.protocolId === 'string' && item.protocolId.trim().length > 0
        ? item.protocolId.trim()
        : DEFAULT_PROTOCOL_OPENAI_CHAT
    const enabled = item.enabled !== false
    const baseUrl =
      typeof item.baseUrl === 'string' && item.baseUrl.trim().length > 0
        ? item.baseUrl.trim()
        : undefined
    const wireOverrides = isPlainObject(item.wireOverrides)
      ? (item.wireOverrides as ProtocolRowState['wireOverrides'])
      : undefined
    rows.push({
      protocolId,
      enabled,
      ...(baseUrl ? { baseUrl } : {}),
      ...(wireOverrides ? { wireOverrides } : {}),
    })
  }
  return rows.length > 0 ? rows : [{ protocolId: DEFAULT_PROTOCOL_OPENAI_CHAT, enabled: true }]
}

/** Apply a quick-start {@link LlmSourceTemplate} to a config value object. */
export function applyLlmSourceTemplate(
  current: Readonly<Record<string, unknown>>,
  template: LlmSourceTemplate,
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...current,
    sourceId: template.sourceId,
    displayName: template.displayName,
    baseUrl: template.baseUrl,
    protocols: [{ protocolId: template.protocolId, enabled: true }],
    models: [...template.models],
  }
  if (!template.isApiKeyRequired && current.apiKey === undefined) {
    delete next.apiKey
  }
  return next
}

/** Toggle a discovered model ID inside `current.models` while retaining at least one entry. */
export function toggleConfiguredModel(
  current: Readonly<Record<string, unknown>>,
  modelId: string,
): Record<string, unknown> | null {
  const trimmed = modelId.trim()
  if (trimmed.length === 0) return null
  const existing = Array.isArray(current.models) ? [...current.models] : []
  const matchIndex = existing.findIndex((entry) => readModelIdFromEntry(entry) === trimmed)
  if (matchIndex >= 0) {
    if (existing.length <= 1) return null
    existing.splice(matchIndex, 1)
  } else {
    existing.push(trimmed)
  }
  return { ...current, models: existing }
}

/** Parse a JSON override value string (falling back to plain string for non-JSON literals). */
export function parseOverrideJsonValue(rawText: string): unknown {
  const trimmed = rawText.trim()
  if (trimmed.length === 0) return ''
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    return trimmed
  }
}

function parseDiscoveredModelsPayload(raw: unknown): readonly DiscoveredModelItem[] {
  if (!isPlainObject(raw) || !Array.isArray(raw.items)) return []
  const items: DiscoveredModelItem[] = []
  for (const item of raw.items) {
    if (!isPlainObject(item) || typeof item.id !== 'string' || item.id.trim().length === 0) {
      continue
    }
    const id = item.id.trim()
    items.push({
      id,
      displayName:
        typeof item.displayName === 'string' && item.displayName.trim().length > 0
          ? item.displayName.trim()
          : id,
      ownedBy: typeof item.ownedBy === 'string' ? item.ownedBy : undefined,
    })
  }
  return items
}

function parseWirePreviewResult(raw: unknown): WirePreviewResult | null {
  if (!isPlainObject(raw) || typeof raw.resolvedUrl !== 'string') return null
  return {
    resolvedUrl: raw.resolvedUrl,
    method: typeof raw.method === 'string' ? raw.method : DEFAULT_HTTP_METHOD,
    headers: isPlainObject(raw.headers) ? (raw.headers as Record<string, string>) : {},
    wireBodyJson: typeof raw.wireBodyJson === 'string' ? raw.wireBodyJson : EMPTY_JSON_OBJECT,
    diagnostics: Array.isArray(raw.diagnostics)
      ? raw.diagnostics.filter((item): item is string => typeof item === 'string')
      : [],
  }
}

function readHostReact(): ReactLike {
  const sdk = (globalThis as unknown as { __ELYSIA_STUDIO_SDK__?: StudioBrowserSdkBridge })
    .__ELYSIA_STUDIO_SDK__
  if (!sdk || typeof sdk.React?.createElement !== 'function') {
    throw new Error('Elysia Studio browser SDK is unavailable in this environment')
  }
  return sdk.React
}

function updateProtocolRowAt(
  rows: readonly ProtocolRowState[],
  targetIndex: number,
  patch: Partial<ProtocolRowState>,
): ProtocolRowState[] {
  return rows.map((row, currentIndex) =>
    currentIndex === targetIndex ? { ...row, ...patch } : row,
  )
}

function moveProtocolRow(
  rows: readonly ProtocolRowState[],
  fromIndex: number,
  toIndex: number,
): ProtocolRowState[] {
  if (toIndex < 0 || toIndex >= rows.length || fromIndex === toIndex) return [...rows]
  const next = [...rows]
  const [moved] = next.splice(fromIndex, 1)
  if (moved) next.splice(toIndex, 0, moved)
  return next
}

function getSmallButtonStyle(isReadOnly: boolean): Record<string, string> {
  return {
    ...INPUT_STYLE,
    cursor: isReadOnly ? 'not-allowed' : 'pointer',
  }
}

interface WireOverrideDraftState {
  readonly draftSetKey: string
  readonly draftSetValue: string
  readonly draftRemoveKey: string
  readonly draftHeaderKey: string
  readonly draftHeaderValue: string
  readonly setDraftSetKey: (value: string) => void
  readonly setDraftSetValue: (value: string) => void
  readonly setDraftRemoveKey: (value: string) => void
  readonly setDraftHeaderKey: (value: string) => void
  readonly setDraftHeaderValue: (value: string) => void
  readonly onAddSetBody: (rowIndex: number) => void
  readonly onAddRemoveBody: (rowIndex: number) => void
  readonly onAddHeader: (rowIndex: number) => void
}

function renderPanelHeader(
  createElement: CreateElementFn,
  isReadOnly: boolean,
  isDiscovering: boolean,
  onDiscover: () => void,
): unknown {
  return createElement(
    'div',
    {
      style: {
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '8px',
      },
    },
    createElement(
      'div',
      null,
      createElement(
        'div',
        { style: { fontSize: '14px', fontWeight: 600, color: 'var(--studio-text, #0f172a)' } },
        '大模型协议接入工作台',
      ),
      createElement(
        'div',
        { style: { fontSize: '12px', color: 'var(--studio-muted, #64748b)', marginTop: '2px' } },
        '选择协议模板、编排多协议容灾顺序、注入任意请求体/请求头覆写，并实时预览最终出站请求。',
      ),
    ),
    createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'llm-source-discover-btn',
        disabled: isReadOnly || isDiscovering,
        onClick: onDiscover,
        style: {
          borderRadius: '8px',
          border: '1px solid var(--studio-accent, #6366f1)',
          background: 'var(--studio-accent-soft, rgba(99,102,241,0.1))',
          color: 'var(--studio-accent, #4f46e5)',
          padding: '6px 12px',
          fontSize: '12px',
          fontWeight: 600,
          cursor: isReadOnly || isDiscovering ? 'not-allowed' : 'pointer',
        },
      },
      isDiscovering ? '正在探测模型…' : '在线探测模型',
    ),
  )
}

function renderTemplateBar(
  createElement: CreateElementFn,
  currentBaseUrl: unknown,
  firstProtocolId: string | undefined,
  isReadOnly: boolean,
  onApplyTemplate: (template: LlmSourceTemplate) => void,
): unknown {
  return createElement(
    'div',
    { style: { display: 'flex', flexWrap: 'wrap', gap: '8px' } },
    ...LLM_SOURCE_TEMPLATES.map((template) => {
      const isActive =
        currentBaseUrl === template.baseUrl && firstProtocolId === template.protocolId
      return createElement(
        'button',
        {
          key: template.id,
          type: 'button',
          'data-testid': `llm-source-template-${template.id}`,
          disabled: isReadOnly,
          onClick: () => onApplyTemplate(template),
          style: {
            borderRadius: '8px',
            border: isActive
              ? '1px solid var(--studio-accent, #6366f1)'
              : '1px solid var(--studio-border, #cbd5e1)',
            background: isActive
              ? 'var(--studio-accent-soft, rgba(99,102,241,0.12))'
              : 'transparent',
            color: 'var(--studio-text, #0f172a)',
            padding: '6px 10px',
            fontSize: '12px',
            textAlign: 'left',
            cursor: isReadOnly ? 'not-allowed' : 'pointer',
          },
        },
        createElement('div', { style: { fontWeight: 600 } }, template.label),
        createElement(
          'div',
          { style: { fontSize: '11px', color: 'var(--studio-muted, #64748b)' } },
          template.summary,
        ),
      )
    }),
  )
}

function renderWireOverrideEditor(
  createElement: CreateElementFn,
  row: ProtocolRowState,
  rowIndex: number,
  isReadOnly: boolean,
  draft: WireOverrideDraftState,
): unknown {
  const smallButtonStyle = getSmallButtonStyle(isReadOnly)
  const setBodyCount = Object.keys(row.wireOverrides?.setBody ?? {}).length
  const removeBodyCount = (row.wireOverrides?.removeBody ?? []).length
  const headerCount = Object.keys(row.wireOverrides?.headers ?? {}).length
  const hasConfiguredOverrides = setBodyCount > 0 || removeBodyCount > 0 || headerCount > 0

  return createElement(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
    createElement(
      'div',
      { style: { fontSize: '12px', fontWeight: 600 } },
      '任意请求体 / 请求头覆写（wireOverrides）',
    ),
    createElement(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
      createElement('input', {
        type: 'text',
        value: draft.draftSetKey,
        disabled: isReadOnly,
        placeholder: 'setBody 路径（如 /chat_template_kwargs/enable_thinking）',
        onChange: (event: InputChangeEvent) => draft.setDraftSetKey(event.target?.value ?? ''),
        style: { ...INPUT_STYLE, flex: '1 1 200px' },
      }),
      createElement('input', {
        type: 'text',
        value: draft.draftSetValue,
        disabled: isReadOnly,
        placeholder: 'JSON 值（如 false）',
        onChange: (event: InputChangeEvent) => draft.setDraftSetValue(event.target?.value ?? ''),
        style: { ...INPUT_STYLE, width: '130px' },
      }),
      createElement(
        'button',
        {
          type: 'button',
          disabled: isReadOnly,
          onClick: () => draft.onAddSetBody(rowIndex),
          style: smallButtonStyle,
        },
        '+ 注入字段',
      ),
    ),
    createElement(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
      createElement('input', {
        type: 'text',
        value: draft.draftRemoveKey,
        disabled: isReadOnly,
        placeholder: 'removeBody 路径（如 /temperature）',
        onChange: (event: InputChangeEvent) => draft.setDraftRemoveKey(event.target?.value ?? ''),
        style: { ...INPUT_STYLE, flex: '1 1 200px' },
      }),
      createElement(
        'button',
        {
          type: 'button',
          disabled: isReadOnly,
          onClick: () => draft.onAddRemoveBody(rowIndex),
          style: smallButtonStyle,
        },
        '+ 移除字段',
      ),
    ),
    createElement(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
      createElement('input', {
        type: 'text',
        value: draft.draftHeaderKey,
        disabled: isReadOnly,
        placeholder: '请求头名（如 X-Vendor-Flag）',
        onChange: (event: InputChangeEvent) => draft.setDraftHeaderKey(event.target?.value ?? ''),
        style: { ...INPUT_STYLE, width: '180px' },
      }),
      createElement('input', {
        type: 'text',
        value: draft.draftHeaderValue,
        disabled: isReadOnly,
        placeholder: '请求头值',
        onChange: (event: InputChangeEvent) => draft.setDraftHeaderValue(event.target?.value ?? ''),
        style: { ...INPUT_STYLE, flex: '1 1 160px' },
      }),
      createElement(
        'button',
        {
          type: 'button',
          disabled: isReadOnly,
          onClick: () => draft.onAddHeader(rowIndex),
          style: smallButtonStyle,
        },
        '+ 添加请求头',
      ),
    ),
    hasConfiguredOverrides
      ? createElement(
          'div',
          { style: { fontSize: '11px', color: 'var(--studio-muted, #475569)' } },
          `已配置：${String(setBodyCount)} 项 setBody，${String(removeBodyCount)} 项 removeBody，${String(headerCount)} 个自定义请求头`,
        )
      : null,
  )
}

interface ProtocolRowRenderOptions {
  readonly createElement: CreateElementFn
  readonly row: ProtocolRowState
  readonly rowIndex: number
  readonly totalRows: number
  readonly defaultBaseUrl: string
  readonly primaryModelId: string
  readonly isReadOnly: boolean
  readonly previewingRowIndex: number | null
  readonly wirePreview: WirePreviewResult | undefined
  readonly draft: WireOverrideDraftState
  readonly onUpdateRow: (rowIndex: number, patch: Partial<ProtocolRowState>) => void
  readonly onMoveRow: (fromIndex: number, toIndex: number) => void
  readonly onPreviewWire: (rowIndex: number) => void
}

function renderProtocolRow(options: ProtocolRowRenderOptions): unknown {
  const { createElement, row, rowIndex, isReadOnly } = options
  const smallButtonStyle = getSmallButtonStyle(isReadOnly)
  const previewUrl = computeActualRequestUrlPreview(
    row.baseUrl ?? options.defaultBaseUrl,
    row.protocolId,
    options.primaryModelId,
  )
  const isBuiltinProtocol = BUILTIN_PROTOCOL_OPTIONS.some((option) => option.id === row.protocolId)

  return createElement(
    'div',
    {
      key: `proto-${String(rowIndex)}`,
      'data-testid': `llm-source-protocol-row-${String(rowIndex)}`,
      style: {
        border: '1px solid var(--studio-border, #cbd5e1)',
        borderRadius: '10px',
        padding: '10px',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
      },
    },
    createElement(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' } },
      createElement(
        'select',
        {
          value: row.protocolId,
          disabled: isReadOnly,
          onChange: (event: InputChangeEvent) => {
            const nextId = event.target?.value ?? DEFAULT_PROTOCOL_OPENAI_CHAT
            options.onUpdateRow(rowIndex, { protocolId: nextId })
          },
          style: INPUT_STYLE,
        },
        ...BUILTIN_PROTOCOL_OPTIONS.map((option) =>
          createElement('option', { key: option.id, value: option.id }, option.label),
        ),
        ...(isBuiltinProtocol
          ? []
          : [
              createElement(
                'option',
                { key: row.protocolId, value: row.protocolId },
                row.protocolId,
              ),
            ]),
      ),
      createElement('input', {
        type: 'url',
        value: row.baseUrl ?? '',
        disabled: isReadOnly,
        placeholder: `默认 Base URL（${options.defaultBaseUrl}）`,
        onChange: (event: InputChangeEvent) => {
          const rawValue = event.target?.value?.trim() ?? ''
          options.onUpdateRow(rowIndex, { baseUrl: rawValue.length > 0 ? rawValue : undefined })
        },
        style: { ...INPUT_STYLE, flex: '1 1 220px' },
      }),
      createElement(
        'button',
        {
          type: 'button',
          disabled: isReadOnly,
          onClick: () => options.onUpdateRow(rowIndex, { enabled: !row.enabled }),
          style: smallButtonStyle,
        },
        row.enabled ? '已启用' : '已停用',
      ),
      createElement(
        'button',
        {
          type: 'button',
          disabled: isReadOnly || rowIndex === 0,
          onClick: () => options.onMoveRow(rowIndex, rowIndex - 1),
          style: smallButtonStyle,
        },
        '↑',
      ),
      createElement(
        'button',
        {
          type: 'button',
          disabled: isReadOnly || rowIndex === options.totalRows - 1,
          onClick: () => options.onMoveRow(rowIndex, rowIndex + 1),
          style: smallButtonStyle,
        },
        '↓',
      ),
      createElement(
        'button',
        {
          type: 'button',
          'data-testid': `llm-source-preview-btn-${String(rowIndex)}`,
          disabled: options.previewingRowIndex !== null,
          onClick: () => options.onPreviewWire(rowIndex),
          style: {
            ...smallButtonStyle,
            borderColor: 'var(--studio-accent, #6366f1)',
            color: 'var(--studio-accent, #4f46e5)',
            fontWeight: 600,
          },
        },
        options.previewingRowIndex === rowIndex ? '预览中…' : '预览最终请求体',
      ),
    ),
    createElement(
      'div',
      {
        'data-testid': `llm-source-url-preview-${String(rowIndex)}`,
        style: { fontSize: '11px', color: 'var(--studio-muted, #64748b)' },
      },
      `实际请求地址预览：${previewUrl.url}${previewUrl.isVerbatim ? '（末尾斜杠原样模式）' : ''}`,
    ),
    rowIndex === 0
      ? renderWireOverrideEditor(createElement, row, rowIndex, isReadOnly, options.draft)
      : null,
    options.wirePreview
      ? createElement(
          'pre',
          {
            'data-testid': `llm-source-wire-preview-${String(rowIndex)}`,
            style: WIRE_PREVIEW_PRE_STYLE,
          },
          `${options.wirePreview.method} ${options.wirePreview.resolvedUrl}\n${options.wirePreview.wireBodyJson}`,
        )
      : null,
  )
}

function renderErrorBanner(
  createElement: CreateElementFn,
  testId: string,
  message: string | null,
): unknown {
  if (message === null) return null
  return createElement('div', { 'data-testid': testId, style: ERROR_BANNER_STYLE }, message)
}

function renderDiscoveredModelsSection(
  createElement: CreateElementFn,
  discovered: readonly DiscoveredModelItem[],
  visibleDiscovered: readonly DiscoveredModelItem[],
  configuredIds: ReadonlySet<string>,
  filterText: string,
  isReadOnly: boolean,
  onFilterChange: (nextFilter: string) => void,
  onToggleModel: (modelId: string) => void,
): unknown {
  if (discovered.length === 0) return null
  return createElement(
    'div',
    {
      'data-testid': 'llm-source-discovered-list',
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        borderTop: '1px solid var(--studio-border, #e2e8f0)',
        paddingTop: '10px',
      },
    },
    createElement(
      'div',
      {
        style: {
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
        },
      },
      createElement(
        'span',
        { style: { fontSize: '12px', fontWeight: 600 } },
        `探测结果（共 ${String(discovered.length)} 个，已选 ${String(configuredIds.size)} 个）`,
      ),
      createElement('input', {
        type: 'search',
        value: filterText,
        placeholder: '搜索模型 ID…',
        onChange: (event: InputChangeEvent) => onFilterChange(event.target?.value ?? ''),
        style: { ...INPUT_STYLE, minWidth: '180px' },
      }),
    ),
    createElement(
      'div',
      {
        style: {
          display: 'flex',
          flexWrap: 'wrap',
          gap: '6px',
          maxHeight: '180px',
          overflowY: 'auto',
        },
      },
      ...visibleDiscovered.map((item) => {
        const isSelected = configuredIds.has(item.id)
        return createElement(
          'button',
          {
            key: item.id,
            type: 'button',
            disabled: isReadOnly,
            'aria-pressed': isSelected,
            onClick: () => onToggleModel(item.id),
            style: {
              borderRadius: '999px',
              border: isSelected
                ? '1px solid var(--studio-ok, #16a34a)'
                : '1px solid var(--studio-border, #cbd5e1)',
              background: isSelected
                ? 'var(--studio-ok-soft, rgba(22,163,74,0.12))'
                : 'transparent',
              color: 'var(--studio-text, #0f172a)',
              padding: '4px 10px',
              fontSize: '12px',
              cursor: isReadOnly ? 'not-allowed' : 'pointer',
            },
          },
          `${isSelected ? '✓ ' : '+ '}${item.id}`,
        )
      }),
    ),
  )
}

/**
 * Hybrid protocol-centric configuration panel mounted above `<SchemaForm />`
 * for `@elysia-ai/plugin-llm`.
 */
export function LlmSourceHybridConfigPanel(props: LlmSourceHybridConfigProps): unknown {
  const React = readHostReact()
  const createElement = React.createElement

  const [isDiscovering, setIsDiscovering] = React.useState(false)
  const [discovered, setDiscovered] = React.useState<readonly DiscoveredModelItem[]>([])
  const [discoverError, setDiscoverError] = React.useState<string | null>(null)
  const [filterText, setFilterText] = React.useState('')

  const [previewByIndex, setPreviewByIndex] = React.useState<
    Readonly<Record<number, WirePreviewResult>>
  >({})
  const [previewError, setPreviewError] = React.useState<string | null>(null)
  const [previewingRowIndex, setPreviewingRowIndex] = React.useState<number | null>(null)

  const [draftSetKey, setDraftSetKey] = React.useState('')
  const [draftSetValue, setDraftSetValue] = React.useState('')
  const [draftRemoveKey, setDraftRemoveKey] = React.useState('')
  const [draftHeaderKey, setDraftHeaderKey] = React.useState('')
  const [draftHeaderValue, setDraftHeaderValue] = React.useState('')

  const baseUrl =
    typeof props.value.baseUrl === 'string' && props.value.baseUrl.trim().length > 0
      ? props.value.baseUrl.trim()
      : DEFAULT_BASE_URL
  const protocols = readProtocolRows(props.value.protocols)
  const configuredIds = collectConfiguredModelIds(props.value.models)
  const primaryModelId = [...configuredIds][0] ?? FALLBACK_PRIMARY_MODEL_ID

  const writeProtocols = (nextRows: ProtocolRowState[]): void => {
    if (props.readOnly) return
    props.onChange({ ...props.value, protocols: nextRows })
  }

  const handleApplyTemplate = (template: LlmSourceTemplate): void => {
    if (props.readOnly) return
    props.onChange(applyLlmSourceTemplate(props.value, template))
    setPreviewByIndex({})
    props.notify('success', `已应用「${template.label}」模板`)
  }

  const handleDiscoverModels = async (): Promise<void> => {
    if (props.readOnly || isDiscovering) return
    setIsDiscovering(true)
    setDiscoverError(null)
    try {
      const firstProtocolId = protocols[0]?.protocolId ?? DEFAULT_PROTOCOL_OPENAI_CHAT
      const discoverProtocol =
        firstProtocolId === DEFAULT_PROTOCOL_ANTHROPIC
          ? DISCOVER_PROTOCOL_ANTHROPIC
          : DISCOVER_PROTOCOL_OPENAI
      const apiKey = extractApiKeyForDiscover(props.value.apiKey)
      const payload: Record<string, unknown> = { protocol: discoverProtocol, baseUrl }
      if (apiKey !== undefined) payload.apiKey = apiKey
      const response = await props.callRpc(DISCOVER_MODELS_RPC_KEY, payload)
      const items = parseDiscoveredModelsPayload(response)
      setDiscovered(items)
      props.notify(
        items.length > 0 ? 'success' : 'warning',
        items.length > 0
          ? `已探测到 ${String(items.length)} 个模型，点击标签即可加入或移除`
          : '端点已连接，但未返回任何模型',
      )
    } catch (error: unknown) {
      const message = formatErrorMessage(error)
      setDiscoverError(message)
      props.notify('error', `在线探测模型失败：${message}`)
    } finally {
      setIsDiscovering(false)
    }
  }

  const handlePreviewWire = async (rowIndex: number): Promise<void> => {
    const row = protocols[rowIndex]
    if (!row || previewingRowIndex !== null) return
    setPreviewingRowIndex(rowIndex)
    setPreviewError(null)
    try {
      const payload: Record<string, unknown> = {
        protocolId: row.protocolId,
        baseUrl: row.baseUrl ?? baseUrl,
        model: primaryModelId,
        ...(row.wireOverrides ? { wireOverrides: row.wireOverrides } : {}),
        ...(isPlainObject(props.value.customProtocols)
          ? { customProtocols: props.value.customProtocols }
          : {}),
      }
      const parsed = parseWirePreviewResult(await props.callRpc(PREVIEW_WIRE_RPC_KEY, payload))
      if (parsed) {
        setPreviewByIndex((prev) => ({ ...prev, [rowIndex]: parsed }))
      }
    } catch (error: unknown) {
      const message = formatErrorMessage(error)
      setPreviewError(message)
      props.notify('error', `预览请求体失败：${message}`)
    } finally {
      setPreviewingRowIndex(null)
    }
  }

  const handleAddSetBodyEntry = (rowIndex: number): void => {
    const pointer = draftSetKey.trim()
    if (props.readOnly || !pointer.startsWith(JSON_POINTER_PREFIX)) {
      props.notify('warning', '请输入以 "/" 开头的 JSON Pointer（例如 /temperature）')
      return
    }
    const row = protocols[rowIndex]
    if (!row) return
    writeProtocols(
      updateProtocolRowAt(protocols, rowIndex, {
        wireOverrides: {
          ...(row.wireOverrides ?? {}),
          setBody: {
            ...(row.wireOverrides?.setBody ?? {}),
            [pointer]: parseOverrideJsonValue(draftSetValue),
          },
        },
      }),
    )
    setDraftSetKey('')
    setDraftSetValue('')
  }

  const handleAddRemoveBodyEntry = (rowIndex: number): void => {
    const pointer = draftRemoveKey.trim()
    if (props.readOnly || !pointer.startsWith(JSON_POINTER_PREFIX)) {
      props.notify('warning', '请输入以 "/" 开头的 JSON Pointer')
      return
    }
    const row = protocols[rowIndex]
    if (!row) return
    const existing = row.wireOverrides?.removeBody ?? []
    const nextRemove = existing.includes(pointer) ? [...existing] : [...existing, pointer]
    writeProtocols(
      updateProtocolRowAt(protocols, rowIndex, {
        wireOverrides: { ...(row.wireOverrides ?? {}), removeBody: nextRemove },
      }),
    )
    setDraftRemoveKey('')
  }

  const handleAddHeaderEntry = (rowIndex: number): void => {
    const headerName = draftHeaderKey.trim()
    const row = protocols[rowIndex]
    if (props.readOnly || headerName.length === 0 || !row) return
    writeProtocols(
      updateProtocolRowAt(protocols, rowIndex, {
        wireOverrides: {
          ...(row.wireOverrides ?? {}),
          headers: { ...(row.wireOverrides?.headers ?? {}), [headerName]: draftHeaderValue },
        },
      }),
    )
    setDraftHeaderKey('')
    setDraftHeaderValue('')
  }

  const handleToggleModel = (modelId: string): void => {
    if (props.readOnly) return
    const next = toggleConfiguredModel(props.value, modelId)
    if (next === null) {
      props.notify('warning', '至少需要保留 1 个可用模型')
      return
    }
    props.onChange(next)
  }

  const normalizedFilter = filterText.trim().toLowerCase()
  const visibleDiscovered = discovered
    .filter((item) =>
      normalizedFilter.length === 0
        ? true
        : item.id.toLowerCase().includes(normalizedFilter) ||
          item.displayName.toLowerCase().includes(normalizedFilter),
    )
    .slice(0, MAX_VISIBLE_DISCOVERED_MODELS)

  const wireOverrideDraft: WireOverrideDraftState = {
    draftSetKey,
    draftSetValue,
    draftRemoveKey,
    draftHeaderKey,
    draftHeaderValue,
    setDraftSetKey,
    setDraftSetValue,
    setDraftRemoveKey,
    setDraftHeaderKey,
    setDraftHeaderValue,
    onAddSetBody: handleAddSetBodyEntry,
    onAddRemoveBody: handleAddRemoveBodyEntry,
    onAddHeader: handleAddHeaderEntry,
  }

  return createElement(
    'section',
    { 'data-testid': 'llm-source-hybrid-panel', style: PANEL_CONTAINER_STYLE },
    renderPanelHeader(createElement, props.readOnly, isDiscovering, () => {
      void handleDiscoverModels()
    }),
    renderTemplateBar(
      createElement,
      props.value.baseUrl,
      protocols[0]?.protocolId,
      props.readOnly,
      handleApplyTemplate,
    ),
    createElement(
      'div',
      {
        'data-testid': 'llm-source-protocols-editor',
        style: { display: 'flex', flexDirection: 'column', gap: '10px' },
      },
      ...protocols.map((row, rowIndex) =>
        renderProtocolRow({
          createElement,
          row,
          rowIndex,
          totalRows: protocols.length,
          defaultBaseUrl: baseUrl,
          primaryModelId,
          isReadOnly: props.readOnly,
          previewingRowIndex,
          wirePreview: previewByIndex[rowIndex],
          draft: wireOverrideDraft,
          onUpdateRow: (index, patch) =>
            writeProtocols(updateProtocolRowAt(protocols, index, patch)),
          onMoveRow: (fromIndex, toIndex) =>
            writeProtocols(moveProtocolRow(protocols, fromIndex, toIndex)),
          onPreviewWire: (index) => {
            void handlePreviewWire(index)
          },
        }),
      ),
      createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'llm-source-add-protocol-btn',
          disabled: props.readOnly,
          onClick: () =>
            writeProtocols([
              ...protocols,
              { protocolId: DEFAULT_PROTOCOL_OPENAI_CHAT, enabled: true },
            ]),
          style: { ...getSmallButtonStyle(props.readOnly), alignSelf: 'flex-start' },
        },
        '+ 添加容灾协议端点',
      ),
    ),
    renderErrorBanner(createElement, 'llm-source-preview-error', previewError),
    renderErrorBanner(createElement, 'llm-source-discover-error', discoverError),
    renderDiscoveredModelsSection(
      createElement,
      discovered,
      visibleDiscovered,
      configuredIds,
      filterText,
      props.readOnly,
      setFilterText,
      handleToggleModel,
    ),
  )
}

export default LlmSourceHybridConfigPanel
