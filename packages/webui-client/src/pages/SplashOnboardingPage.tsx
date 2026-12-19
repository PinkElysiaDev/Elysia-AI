import type {
  ControlPlaneDiscoveredModelItem,
  LlmQuickSetupInput,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  Search,
  Sparkles,
} from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { type FormEvent, type JSX, useState } from 'react'
import {
  type ControlPlaneRpcClient,
  defaultRpcClient,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'

type LlmProtocol = 'openai-compatible' | 'anthropic'
type OnboardingStage = 'welcome' | 'connect'

interface ProviderQuickPreset {
  readonly id: string
  readonly label: string
  readonly protocol: LlmProtocol
  readonly baseUrl: string
  readonly providerId: string
  readonly defaultModelHint: string
  readonly isApiKeyRequired: boolean
}

const DEFAULT_PROVIDER_PRESET: ProviderQuickPreset = {
  id: 'deepseek',
  label: 'DeepSeek',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.deepseek.com/v1',
  providerId: 'deepseek',
  defaultModelHint: 'deepseek-chat',
  isApiKeyRequired: true,
}

const PROVIDER_QUICK_PRESETS: readonly ProviderQuickPreset[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    providerId: 'openai',
    defaultModelHint: 'gpt-4.1',
    isApiKeyRequired: true,
  },
  DEFAULT_PROVIDER_PRESET,
  {
    id: 'siliconflow',
    label: 'SiliconFlow 硅基流动',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.siliconflow.cn/v1',
    providerId: 'siliconflow',
    defaultModelHint: 'Qwen/Qwen2.5-72B-Instruct',
    isApiKeyRequired: true,
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    protocol: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    providerId: 'openrouter',
    defaultModelHint: 'openai/gpt-4.1',
    isApiKeyRequired: true,
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    providerId: 'anthropic',
    defaultModelHint: 'claude-sonnet-4-5',
    isApiKeyRequired: true,
  },
  {
    id: 'ollama',
    label: '本地 Ollama',
    protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:11434/v1',
    providerId: 'ollama',
    defaultModelHint: 'qwen2.5:14b',
    isApiKeyRequired: false,
  },
]

const PROTOCOL_OPTIONS: readonly { readonly id: LlmProtocol; readonly label: string }[] = [
  { id: 'openai-compatible', label: 'OpenAI 兼容接口' },
  { id: 'anthropic', label: 'Anthropic Messages' },
]

const MAX_VISIBLE_DISCOVERED_MODELS = 24
const STAGE_TRANSITION_SECONDS = 0.22
const STAGE_MOTION_OFFSET_PX = 12

const INPUT_ID_BASE_URL = 'quick-setup-base-url'
const INPUT_ID_API_KEY = 'quick-setup-api-key'
const INPUT_ID_MODEL_ID = 'quick-setup-model-id'

const DEFAULT_BASE_URL_PLACEHOLDER = 'https://api.openai.com/v1'
const DEFAULT_MODEL_PLACEHOLDER = '例如 gpt-4.1 / deepseek-chat'
const DISCOVER_ERROR_FALLBACK = '请检查地址与密钥'
const QUICK_SETUP_ERROR_FALLBACK = '请检查网络与接口参数'
const SECRET_CAPTION_TEXT =
  '密钥将自动加密写入本地 data/secrets.json 密钥库，绝不以明文落入配置文件'
const RADIAL_GLOW_BACKGROUND =
  'radial-gradient(640px circle at 50% 24%, var(--studio-accent-soft), transparent 72%)'

const TEXT_INPUT_CLASS =
  'h-9 rounded-lg border border-[var(--studio-hairline)] bg-[var(--studio-canvas)] text-xs studio-mono text-[var(--studio-ink-primary)] placeholder:text-[var(--studio-ink-muted)] focus:outline-none focus:border-[var(--studio-accent)]'
const CHIP_ACTIVE_CLASS =
  'border-[var(--studio-accent)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]'
const CHIP_IDLE_CLASS =
  'border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)]'

/** Props accepted by {@link SplashOnboardingPage}. */
export interface SplashOnboardingPageProps {
  /** Strongly typed control plane RPC client; defaults to {@link defaultRpcClient}. */
  readonly rpcClient?: ControlPlaneRpcClient
  /** Disables write submissions when viewing as a read-only `observer` principal. */
  readonly isReadOnly?: boolean
  /** Callback invoked after `llm/quickSetup` succeeds with the newly active default model ID. */
  readonly onCompleteToChat: (defaultModel?: string) => void
  /** Callback jumping directly to the full Plugins Hub for manual provider configuration. */
  readonly onSkipToPluginsHub: () => void
  /** Optional escape hatch entering the Agent chat workspace without connecting a model yet. */
  readonly onEnterChatAnyway?: () => void
}

function resolveErrorMessage(error: unknown, fallbackMessage: string): string {
  return error instanceof Error ? error.message : fallbackMessage
}

function buildQuickSetupPayload(params: {
  readonly protocol: LlmProtocol
  readonly baseUrl: string
  readonly apiKey: string
  readonly modelId: string
  readonly activePreset: ProviderQuickPreset | null
  readonly discoveredModels: readonly ControlPlaneDiscoveredModelItem[]
}): LlmQuickSetupInput {
  const trimmedBaseUrl = params.baseUrl.trim()
  const trimmedApiKey = params.apiKey.trim()
  const trimmedModelId = params.modelId.trim()
  const discoveredIds = params.discoveredModels.map((item) => item.id).filter(Boolean)

  return {
    protocol: params.protocol,
    baseUrl: trimmedBaseUrl,
    ...(trimmedApiKey.length > 0 ? { apiKey: trimmedApiKey } : {}),
    ...(trimmedModelId.length > 0 ? { modelId: trimmedModelId } : {}),
    ...(discoveredIds.length > 0 ? { models: discoveredIds } : {}),
    ...(params.activePreset !== null
      ? {
          providerId: params.activePreset.providerId,
          displayName: params.activePreset.label,
        }
      : {}),
    setAsDefault: true,
  }
}

function OnboardingSecondaryLinks(props: {
  readonly onSkipToPluginsHub: () => void
  readonly onEnterChatAnyway?: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-xs">
      <button
        type="button"
        onClick={props.onSkipToPluginsHub}
        className="text-[var(--studio-ink-secondary)] hover:text-[var(--studio-ink-primary)] transition-colors cursor-pointer"
      >
        前往插件中心手动配置
      </button>
      {props.onEnterChatAnyway && (
        <button
          type="button"
          onClick={props.onEnterChatAnyway}
          className="text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)] transition-colors cursor-pointer"
        >
          先进入对话界面
        </button>
      )}
    </div>
  )
}

function WelcomeStage(props: {
  readonly isReadOnly: boolean
  readonly onStartConnect: () => void
  readonly onSkipToPluginsHub: () => void
  readonly onEnterChatAnyway?: () => void
}): JSX.Element {
  return (
    <div className="flex flex-col items-center text-center space-y-6 py-4">
      <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full border border-[var(--studio-hairline)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)] text-xs font-medium">
        <Sparkles className="w-3.5 h-3.5" />
        <span>Elysia Agent Core</span>
        <span className="opacity-40">·</span>
        <span className="text-[var(--studio-warn)]">尚未配置大模型</span>
      </div>

      <div className="space-y-3 max-w-md">
        <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-[var(--studio-ink-primary)]">
          唤醒你的专属智能体
        </h1>
        <p className="text-sm leading-relaxed text-[var(--studio-ink-secondary)]">
          只需填入模型接口地址与 API
          Key，即可直接进入对话空间；其余插件与细节随时展开侧边栏按需配置。
        </p>
      </div>

      {props.isReadOnly && (
        <div className="px-3 py-2 rounded-lg border border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-xs text-[var(--studio-warn)]">
          当前为只读观察者模式，无法写入大模型配置；请联系管理员完成连接。
        </div>
      )}

      <div className="flex flex-col items-center gap-3 w-full max-w-xs pt-2">
        <button
          type="button"
          data-testid="splash-start-connect"
          disabled={props.isReadOnly}
          onClick={props.onStartConnect}
          className="w-full inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-lg bg-[var(--studio-accent)] text-white text-sm font-medium hover:opacity-92 transition-opacity disabled:opacity-45 cursor-pointer"
        >
          <span>开始连接大模型</span>
          <ArrowRight className="w-4 h-4" />
        </button>

        <OnboardingSecondaryLinks
          onSkipToPluginsHub={props.onSkipToPluginsHub}
          onEnterChatAnyway={props.onEnterChatAnyway}
        />
      </div>
    </div>
  )
}

function ProtocolSegmentedToggle(props: {
  readonly protocol: LlmProtocol
  readonly onChange: (protocol: LlmProtocol) => void
}): JSX.Element {
  return (
    <div
      role="tablist"
      aria-label="模型协议类型"
      className="grid grid-cols-2 gap-1 p-1 rounded-lg bg-[var(--studio-surface-subtle)] border border-[var(--studio-hairline)]"
    >
      {PROTOCOL_OPTIONS.map((option) => {
        const isActive = props.protocol === option.id
        return (
          <button
            key={option.id}
            type="button"
            role="tab"
            aria-selected={isActive}
            onClick={() => props.onChange(option.id)}
            className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer ${
              isActive
                ? 'bg-[var(--studio-surface)] text-[var(--studio-ink-primary)] shadow-xs border border-[var(--studio-hairline)]'
                : 'text-[var(--studio-ink-secondary)] hover:text-[var(--studio-ink-primary)] border border-transparent'
            }`}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

function ProviderPresetSelector(props: {
  readonly selectedPresetId: string | null
  readonly onSelectPreset: (preset: ProviderQuickPreset) => void
}): JSX.Element {
  return (
    <div className="space-y-2">
      <div className="text-[11px] font-medium text-[var(--studio-ink-secondary)]">常用预设</div>
      <div className="flex flex-wrap gap-1.5">
        {PROVIDER_QUICK_PRESETS.map((preset) => {
          const isActive = preset.id === props.selectedPresetId
          return (
            <button
              key={preset.id}
              type="button"
              onClick={() => props.onSelectPreset(preset)}
              className={`px-2.5 py-1.5 rounded-lg border text-xs font-medium transition-colors cursor-pointer ${
                isActive ? CHIP_ACTIVE_CLASS : CHIP_IDLE_CLASS
              }`}
            >
              {preset.label}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function ProviderCredentialsFields(props: {
  readonly baseUrl: string
  readonly apiKey: string
  readonly isReadOnly: boolean
  readonly isApiKeyOptional: boolean
  readonly isApiKeyVisible: boolean
  readonly onBaseUrlChange: (nextValue: string) => void
  readonly onApiKeyChange: (nextValue: string) => void
  readonly onToggleApiKeyVisibility: () => void
}): JSX.Element {
  return (
    <>
      <div className="space-y-1.5">
        <label
          htmlFor={INPUT_ID_BASE_URL}
          className="block text-[11px] font-medium text-[var(--studio-ink-secondary)]"
        >
          接口地址 (Base URL)
        </label>
        <input
          id={INPUT_ID_BASE_URL}
          type="url"
          required
          aria-label="模型接口地址 Base URL"
          data-testid={INPUT_ID_BASE_URL}
          disabled={props.isReadOnly}
          value={props.baseUrl}
          onChange={(event) => props.onBaseUrlChange(event.target.value)}
          placeholder={DEFAULT_BASE_URL_PLACEHOLDER}
          className={`w-full px-3 ${TEXT_INPUT_CLASS}`}
        />
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor={INPUT_ID_API_KEY}
            className="text-[11px] font-medium text-[var(--studio-ink-secondary)]"
          >
            API Key {props.isApiKeyOptional ? '（本地 Ollama 可留空）' : ''}
          </label>
          <span className="inline-flex items-center gap-1 text-[10px] text-[var(--studio-ok)]">
            <Lock className="w-3 h-3" />
            加密存储
          </span>
        </div>
        <div className="relative flex items-center">
          <input
            id={INPUT_ID_API_KEY}
            type={props.isApiKeyVisible ? 'text' : 'password'}
            autoComplete="off"
            aria-label="模型 API Key"
            data-testid={INPUT_ID_API_KEY}
            disabled={props.isReadOnly}
            value={props.apiKey}
            onChange={(event) => props.onApiKeyChange(event.target.value)}
            placeholder={props.isApiKeyOptional ? '本地服务无需 API Key' : 'sk-...'}
            className={`w-full pl-3 pr-9 ${TEXT_INPUT_CLASS}`}
          />
          <button
            type="button"
            aria-label={props.isApiKeyVisible ? '隐藏 API Key' : '显示 API Key'}
            onClick={props.onToggleApiKeyVisibility}
            className="absolute right-2.5 text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)] cursor-pointer"
          >
            {props.isApiKeyVisible ? (
              <EyeOff className="w-3.5 h-3.5" />
            ) : (
              <Eye className="w-3.5 h-3.5" />
            )}
          </button>
        </div>
        <p className="text-[11px] text-[var(--studio-ink-muted)]">{SECRET_CAPTION_TEXT}</p>
      </div>
    </>
  )
}

function DiscoveredModelChips(props: {
  readonly models: readonly ControlPlaneDiscoveredModelItem[]
  readonly selectedModelId: string
  readonly onSelect: (modelId: string) => void
}): JSX.Element | null {
  if (props.models.length === 0) return null
  const visibleModels = props.models.slice(0, MAX_VISIBLE_DISCOVERED_MODELS)
  return (
    <div className="space-y-1.5 pt-1">
      <div className="text-[11px] text-[var(--studio-ink-muted)]">
        已探测到 {props.models.length} 个模型（点击直接填入）
      </div>
      <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto pr-1">
        {visibleModels.map((model) => {
          const isSelected = props.selectedModelId.trim() === model.id
          return (
            <button
              key={model.id}
              type="button"
              onClick={() => props.onSelect(model.id)}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded border text-[11px] studio-mono transition-colors cursor-pointer ${
                isSelected ? CHIP_ACTIVE_CLASS : CHIP_IDLE_CLASS
              }`}
            >
              {isSelected && <Check className="w-3 h-3 shrink-0" />}
              <span>{model.id}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

function ModelDiscoveryField(props: {
  readonly modelId: string
  readonly placeholder: string
  readonly isReadOnly: boolean
  readonly canDiscover: boolean
  readonly isDiscoverPending: boolean
  readonly discoverError: unknown
  readonly hasDiscoverError: boolean
  readonly discoveredModels: readonly ControlPlaneDiscoveredModelItem[]
  readonly onModelIdChange: (nextValue: string) => void
  readonly onDiscover: () => void
}): JSX.Element {
  return (
    <div className="space-y-1.5">
      <label
        htmlFor={INPUT_ID_MODEL_ID}
        className="block text-[11px] font-medium text-[var(--studio-ink-secondary)]"
      >
        默认模型 ID（可选，留空将自动探测或使用预设）
      </label>
      <div className="flex items-center gap-2">
        <input
          id={INPUT_ID_MODEL_ID}
          type="text"
          value={props.modelId}
          disabled={props.isReadOnly}
          onChange={(event) => props.onModelIdChange(event.target.value)}
          placeholder={props.placeholder}
          className={`flex-1 min-w-0 px-3 ${TEXT_INPUT_CLASS}`}
        />
        <button
          type="button"
          data-testid="quick-setup-discover-btn"
          disabled={!props.canDiscover}
          onClick={props.onDiscover}
          className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] text-xs font-medium text-[var(--studio-ink-primary)] hover:bg-[var(--studio-surface-hover)] disabled:opacity-45 shrink-0 cursor-pointer"
        >
          {props.isDiscoverPending ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Search className="w-3.5 h-3.5" />
          )}
          <span>探测模型</span>
        </button>
      </div>
      {props.hasDiscoverError && (
        <div
          role="alert"
          className="px-2.5 py-1.5 rounded-md border border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[11px] text-[var(--studio-warn)]"
        >
          模型探测未成功：{resolveErrorMessage(props.discoverError, DISCOVER_ERROR_FALLBACK)}
        </div>
      )}
      <DiscoveredModelChips
        models={props.discoveredModels}
        selectedModelId={props.modelId}
        onSelect={props.onModelIdChange}
      />
    </div>
  )
}

function useQuickConnectMutations(params: {
  readonly rpcClient: ControlPlaneRpcClient
  readonly protocol: LlmProtocol
  readonly baseUrl: string
  readonly apiKey: string
  readonly modelId: string
  readonly activePreset: ProviderQuickPreset | null
  readonly discoveredModels: readonly ControlPlaneDiscoveredModelItem[]
  readonly onDiscoveredModels: (items: readonly ControlPlaneDiscoveredModelItem[]) => void
  readonly onCompleteToChat: (defaultModel?: string) => void
}) {
  const queryClient = useQueryClient()

  const discoverMutation = useMutation({
    mutationFn: () => {
      const trimmedApiKey = params.apiKey.trim()
      return params.rpcClient.call('llm/discoverModels', {
        protocol: params.protocol,
        baseUrl: params.baseUrl.trim(),
        ...(trimmedApiKey.length > 0 ? { apiKey: trimmedApiKey } : {}),
      })
    },
    onSuccess: (result) => {
      params.onDiscoveredModels(result.items)
    },
  })

  const quickSetupMutation = useMutation({
    mutationFn: () =>
      params.rpcClient.call(
        'llm/quickSetup',
        buildQuickSetupPayload({
          protocol: params.protocol,
          baseUrl: params.baseUrl,
          apiKey: params.apiKey,
          modelId: params.modelId,
          activePreset: params.activePreset,
          discoveredModels: params.discoveredModels,
        }),
      ),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.agentOnboardingStatus })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.llmModels })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.pluginsCatalog })
      params.onCompleteToChat(result.defaultModel)
    },
  })

  return { discoverMutation, quickSetupMutation }
}

function useQuickConnectFormState(params: {
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
  readonly onCompleteToChat: (defaultModel?: string) => void
}) {
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(
    DEFAULT_PROVIDER_PRESET.id,
  )
  const [protocol, setProtocol] = useState<LlmProtocol>(DEFAULT_PROVIDER_PRESET.protocol)
  const [baseUrl, setBaseUrl] = useState(DEFAULT_PROVIDER_PRESET.baseUrl)
  const [apiKey, setApiKey] = useState('')
  const [isApiKeyVisible, setIsApiKeyVisible] = useState(false)
  const [modelId, setModelId] = useState('')
  const [discoveredModels, setDiscoveredModels] = useState<
    readonly ControlPlaneDiscoveredModelItem[]
  >([])

  const activePreset =
    PROVIDER_QUICK_PRESETS.find((preset) => preset.id === selectedPresetId) ?? null
  const isApiKeyOptional = activePreset?.isApiKeyRequired === false

  const handleDiscoveredModels = (items: readonly ControlPlaneDiscoveredModelItem[]): void => {
    setDiscoveredModels(items)
    const firstDiscoveredId = items[0]?.id
    if (modelId.trim().length === 0 && firstDiscoveredId) {
      setModelId(firstDiscoveredId)
    }
  }

  const { discoverMutation, quickSetupMutation } = useQuickConnectMutations({
    rpcClient: params.rpcClient,
    protocol,
    baseUrl,
    apiKey,
    modelId,
    activePreset,
    discoveredModels,
    onDiscoveredModels: handleDiscoveredModels,
    onCompleteToChat: params.onCompleteToChat,
  })

  const applyPreset = (preset: ProviderQuickPreset): void => {
    setSelectedPresetId(preset.id)
    setProtocol(preset.protocol)
    setBaseUrl(preset.baseUrl)
    setDiscoveredModels([])
    discoverMutation.reset()
    quickSetupMutation.reset()
  }

  const handleProtocolChange = (nextProtocol: LlmProtocol): void => {
    setProtocol(nextProtocol)
    if (activePreset && activePreset.protocol !== nextProtocol) {
      setSelectedPresetId(null)
    }
    setDiscoveredModels([])
    discoverMutation.reset()
  }

  const handleBaseUrlChange = (nextValue: string): void => {
    setBaseUrl(nextValue)
    if (activePreset && activePreset.baseUrl !== nextValue.trim()) {
      setSelectedPresetId(null)
    }
  }

  const hasBaseUrl = baseUrl.trim().length > 0
  const canDiscover = !params.isReadOnly && hasBaseUrl && !discoverMutation.isPending
  const canSubmit = !params.isReadOnly && hasBaseUrl && !quickSetupMutation.isPending

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (!canSubmit) return
    quickSetupMutation.mutate()
  }

  return {
    selectedPresetId,
    protocol,
    baseUrl,
    apiKey,
    isApiKeyVisible,
    modelId,
    discoveredModels,
    activePreset,
    isApiKeyOptional,
    canDiscover,
    canSubmit,
    discoverMutation,
    quickSetupMutation,
    setApiKey,
    setModelId,
    toggleApiKeyVisibility: () => setIsApiKeyVisible((isVisible) => !isVisible),
    applyPreset,
    handleProtocolChange,
    handleBaseUrlChange,
    handleSubmit,
  }
}

function QuickConnectFormStage(props: {
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
  readonly onBack: () => void
  readonly onCompleteToChat: (defaultModel?: string) => void
  readonly onSkipToPluginsHub: () => void
  readonly onEnterChatAnyway?: () => void
}): JSX.Element {
  const form = useQuickConnectFormState({
    rpcClient: props.rpcClient,
    isReadOnly: props.isReadOnly,
    onCompleteToChat: props.onCompleteToChat,
  })

  return (
    <form onSubmit={form.handleSubmit} className="space-y-5">
      <div className="space-y-1">
        <button
          type="button"
          onClick={props.onBack}
          className="inline-flex items-center gap-1 text-xs text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)] transition-colors cursor-pointer"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>返回欢迎页</span>
        </button>
        <h2 className="text-lg font-semibold text-[var(--studio-ink-primary)]">
          一步连接大模型服务
        </h2>
        <p className="text-xs text-[var(--studio-ink-secondary)]">
          尚未配置大模型 · 选择常用供应商预设，或手动填入任意兼容接口地址。
        </p>
      </div>

      <ProviderPresetSelector
        selectedPresetId={form.selectedPresetId}
        onSelectPreset={form.applyPreset}
      />

      <div className="space-y-1.5">
        <div className="text-[11px] font-medium text-[var(--studio-ink-secondary)]">接口协议</div>
        <ProtocolSegmentedToggle protocol={form.protocol} onChange={form.handleProtocolChange} />
      </div>

      <ProviderCredentialsFields
        baseUrl={form.baseUrl}
        apiKey={form.apiKey}
        isReadOnly={props.isReadOnly}
        isApiKeyOptional={form.isApiKeyOptional}
        isApiKeyVisible={form.isApiKeyVisible}
        onBaseUrlChange={form.handleBaseUrlChange}
        onApiKeyChange={form.setApiKey}
        onToggleApiKeyVisibility={form.toggleApiKeyVisibility}
      />

      <ModelDiscoveryField
        modelId={form.modelId}
        placeholder={form.activePreset?.defaultModelHint ?? DEFAULT_MODEL_PLACEHOLDER}
        isReadOnly={props.isReadOnly}
        canDiscover={form.canDiscover}
        isDiscoverPending={form.discoverMutation.isPending}
        discoverError={form.discoverMutation.error}
        hasDiscoverError={form.discoverMutation.isError}
        discoveredModels={form.discoveredModels}
        onModelIdChange={form.setModelId}
        onDiscover={() => form.discoverMutation.mutate()}
      />

      {form.quickSetupMutation.isError && (
        <div
          role="alert"
          className="px-3 py-2 rounded-lg border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-xs text-[var(--studio-danger)]"
        >
          连接失败：
          {resolveErrorMessage(form.quickSetupMutation.error, QUICK_SETUP_ERROR_FALLBACK)}
        </div>
      )}

      <div className="space-y-3 pt-1">
        <button
          type="submit"
          data-testid="quick-setup-submit-btn"
          disabled={!form.canSubmit}
          className="w-full inline-flex items-center justify-center gap-2 h-10 px-4 rounded-lg bg-[var(--studio-accent)] text-white text-sm font-medium hover:opacity-92 transition-opacity disabled:opacity-45 cursor-pointer"
        >
          {form.quickSetupMutation.isPending ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>正在连接并写入密钥库…</span>
            </>
          ) : (
            <>
              <span>连接并进入 Agent 对话</span>
              <ArrowRight className="w-4 h-4" />
            </>
          )}
        </button>

        <OnboardingSecondaryLinks
          onSkipToPluginsHub={props.onSkipToPluginsHub}
          onEnterChatAnyway={props.onEnterChatAnyway}
        />
      </div>
    </form>
  )
}

/**
 * Agent-first Splash welcome & 1-step LLM quick-connect onboarding page.
 * Renders smoothly in both light and dark Studio themes using `--studio-*` semantic tokens.
 *
 * @param props - Optional RPC client, read-only guard, and post-onboarding navigation callbacks.
 * @returns Centered atmospheric onboarding canvas with welcome and quick-connect stages.
 */
export function SplashOnboardingPage(props: SplashOnboardingPageProps): JSX.Element {
  const {
    rpcClient = defaultRpcClient,
    isReadOnly = false,
    onCompleteToChat,
    onSkipToPluginsHub,
    onEnterChatAnyway,
  } = props
  const [stage, setStage] = useState<OnboardingStage>('welcome')
  const shouldReduceMotion = useReducedMotion()

  const stageMotion = shouldReduceMotion
    ? { initial: { opacity: 1 }, animate: { opacity: 1 }, exit: { opacity: 1 } }
    : {
        initial: { opacity: 0, y: STAGE_MOTION_OFFSET_PX },
        animate: { opacity: 1, y: 0 },
        exit: { opacity: 0, y: -STAGE_MOTION_OFFSET_PX },
      }

  return (
    <div
      data-testid="splash-onboarding-page"
      className="relative min-h-full w-full flex items-center justify-center px-4 py-10 bg-[var(--studio-canvas)] overflow-y-auto"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 opacity-60"
        style={{ background: RADIAL_GLOW_BACKGROUND }}
      />

      <div
        data-testid="llm-onboarding-banner"
        className="relative w-full max-w-xl rounded-2xl border border-[var(--studio-hairline)] bg-[var(--studio-surface)] p-6 sm:p-8 shadow-sm"
      >
        <AnimatePresence mode="wait" initial={false}>
          {stage === 'welcome' ? (
            <motion.div
              key="welcome"
              {...stageMotion}
              transition={{ duration: STAGE_TRANSITION_SECONDS }}
            >
              <WelcomeStage
                isReadOnly={isReadOnly}
                onStartConnect={() => setStage('connect')}
                onSkipToPluginsHub={onSkipToPluginsHub}
                onEnterChatAnyway={onEnterChatAnyway}
              />
            </motion.div>
          ) : (
            <motion.div
              key="connect"
              {...stageMotion}
              transition={{ duration: STAGE_TRANSITION_SECONDS }}
            >
              <QuickConnectFormStage
                rpcClient={rpcClient}
                isReadOnly={isReadOnly}
                onBack={() => setStage('welcome')}
                onCompleteToChat={onCompleteToChat}
                onSkipToPluginsHub={onSkipToPluginsHub}
                onEnterChatAnyway={onEnterChatAnyway}
              />
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  )
}
