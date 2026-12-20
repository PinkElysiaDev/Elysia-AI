import type {
  ControlPlaneDiscoveredModelItem,
  ControlPlaneLlmProtocolId,
  LlmQuickSetupInput,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, ArrowRight, Check, Eye, EyeOff, Lock, Search } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { type FormEvent, type JSX, useState } from 'react'
import { CrossedLatticeWatermark, LunarDiamondDot, StudioButton } from '../components/ui/index.ts'
import { SPRING_WING_UNFOLD, TAB_PANE_VARIANTS } from '../lib/motion.ts'
import {
  type ControlPlaneRpcClient,
  defaultRpcClient,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'

type LlmProtocol = Exclude<ControlPlaneLlmProtocolId, 'custom'>
type OnboardingStage = 'welcome' | 'connect'

interface ProtocolCardMeta {
  readonly id: LlmProtocol
  readonly label: string
  readonly endpointPath: string
  readonly baseUrlPlaceholder: string
  readonly modelPlaceholder: string
  /** Most relays and local runtimes speak this protocol, so it gets a hint tag. */
  readonly isUniversal: boolean
}

const PROTOCOL_CARDS: readonly ProtocolCardMeta[] = [
  {
    id: 'openai-chat-completions',
    label: 'OpenAI Chat',
    endpointPath: '/v1/chat/completions',
    baseUrlPlaceholder: 'https://api.openai.com',
    modelPlaceholder: 'gpt-4.1',
    isUniversal: true,
  },
  {
    id: 'openai-responses',
    label: 'OpenAI Responses',
    endpointPath: '/v1/responses',
    baseUrlPlaceholder: 'https://api.openai.com',
    modelPlaceholder: 'gpt-5',
    isUniversal: false,
  },
  {
    id: 'anthropic-messages',
    label: 'Anthropic Messages',
    endpointPath: '/v1/messages',
    baseUrlPlaceholder: 'https://api.anthropic.com',
    modelPlaceholder: 'claude-sonnet-4-5',
    isUniversal: false,
  },
  {
    id: 'google-generate-content',
    label: 'Google Gemini',
    endpointPath: '/v1beta/models/{model}:streamGenerateContent?alt=sse',
    baseUrlPlaceholder: 'https://generativelanguage.googleapis.com',
    modelPlaceholder: 'gemini-2.5-flash',
    isUniversal: false,
  },
]

const DEFAULT_PROTOCOL: LlmProtocol = 'openai-chat-completions'
const PROTOCOL_CARD_BY_ID = Object.fromEntries(
  PROTOCOL_CARDS.map((card) => [card.id, card]),
) as Readonly<Record<LlmProtocol, ProtocolCardMeta>>

const DEDUP_PATH_PREFIXES = ['/v1beta', '/v1'] as const
const MODEL_PLACEHOLDER_TOKEN = '{model}'
const URL_TRAILING_SLASH = '/'
const TRAILING_SLASH_PATTERN = /\/+$/
const PATH_QUERY_SEPARATOR = '?'
const MAX_VISIBLE_DISCOVERED_MODELS = 24

const INPUT_ID_BASE_URL = 'quick-setup-base-url'
const INPUT_ID_API_KEY = 'quick-setup-api-key'
const INPUT_ID_MODEL_ID = 'quick-setup-model-id'

const DISCOVER_ERROR_FALLBACK = '请检查地址与密钥'
const QUICK_SETUP_ERROR_FALLBACK = '请检查网络与接口地址'
const LABEL_CLASS = 'block text-[11px] font-medium text-[var(--studio-ink-secondary)]'
const FIELD_INPUT_CLASS = 'studio-input studio-mono h-9'
const CHIP_ACTIVE_CLASS =
  'border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]'
const CHIP_IDLE_CLASS =
  'border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-secondary)] hover:border-[var(--studio-accent-border)] hover:text-[var(--studio-ink-primary)]'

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

/** Drops a `/v1` or `/v1beta` the user already typed when the protocol path repeats it. */
function stripRedundantVersionSuffix(rawBaseUrl: string, expandedPath: string): string | null {
  if (!URL.canParse(rawBaseUrl)) return null
  const parsedUrl = new URL(rawBaseUrl)
  const cleanPathname = parsedUrl.pathname.replace(TRAILING_SLASH_PATTERN, '')
  const duplicatedPrefix = DEDUP_PATH_PREFIXES.find(
    (prefix) => cleanPathname.endsWith(prefix) && expandedPath.startsWith(`${prefix}/`),
  )
  if (duplicatedPrefix === undefined) return rawBaseUrl
  const strippedPathname = cleanPathname.slice(0, cleanPathname.length - duplicatedPrefix.length)
  return `${parsedUrl.origin}${strippedPathname}${parsedUrl.search}${parsedUrl.hash}`
}

function buildRequestPreview(
  protocol: LlmProtocol,
  rawBaseUrl: string,
  modelId: string,
): { readonly previewUrl: string; readonly isVerbatim: boolean } | null {
  const trimmedBaseUrl = rawBaseUrl.trim()
  if (trimmedBaseUrl.length === 0) return null
  if (trimmedBaseUrl.endsWith(URL_TRAILING_SLASH)) {
    return {
      previewUrl: trimmedBaseUrl.replace(TRAILING_SLASH_PATTERN, '') || URL_TRAILING_SLASH,
      isVerbatim: true,
    }
  }
  const card = PROTOCOL_CARD_BY_ID[protocol]
  const effectiveModel = modelId.trim() || card.modelPlaceholder
  const expandedPath = card.endpointPath.replace(
    MODEL_PLACEHOLDER_TOKEN,
    encodeURIComponent(effectiveModel),
  )
  const normalizedOrigin = stripRedundantVersionSuffix(trimmedBaseUrl, expandedPath)
  if (normalizedOrigin === null) return null
  return {
    previewUrl: `${normalizedOrigin.replace(TRAILING_SLASH_PATTERN, '')}${expandedPath}`,
    isVerbatim: false,
  }
}

function buildQuickSetupPayload(params: {
  readonly protocol: LlmProtocol
  readonly baseUrl: string
  readonly apiKey: string
  readonly modelId: string
  readonly discoveredModels: readonly ControlPlaneDiscoveredModelItem[]
}): LlmQuickSetupInput {
  const trimmedApiKey = params.apiKey.trim()
  const trimmedModelId = params.modelId.trim()
  const discoveredIds = params.discoveredModels.map((item) => item.id).filter(Boolean)
  return {
    protocol: params.protocol,
    baseUrl: params.baseUrl.trim(),
    ...(trimmedApiKey.length > 0 ? { apiKey: trimmedApiKey } : {}),
    ...(trimmedModelId.length > 0 ? { modelId: trimmedModelId } : {}),
    ...(discoveredIds.length > 0 ? { models: discoveredIds } : {}),
    setAsDefault: true,
  }
}

/** Faceted crest: an outlined crystal with a breathing selenite-to-crimson core. */
function SplashCrest(): JSX.Element {
  return (
    <div aria-hidden className="relative h-11 w-11">
      <span className="absolute inset-1.5 rotate-45 rounded-[5px] border border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)]" />
      <span className="absolute inset-[15px] rotate-45 rounded-[2px] bg-[linear-gradient(135deg,var(--studio-accent),var(--studio-pulse))] studio-breathing" />
    </div>
  )
}

function OnboardingSecondaryLinks(props: {
  readonly onSkipToPluginsHub: () => void
  readonly onEnterChatAnyway?: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-center gap-x-1 gap-y-2">
      <StudioButton variant="ghost" size="sm" onClick={props.onSkipToPluginsHub}>
        前往插件中心手动配置
      </StudioButton>
      {props.onEnterChatAnyway !== undefined && (
        <StudioButton variant="ghost" size="sm" onClick={props.onEnterChatAnyway}>
          先进入对话界面
        </StudioButton>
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
    <div className="flex flex-col items-center text-center gap-6 py-4">
      <SplashCrest />
      <div className="space-y-3 max-w-md">
        <div className="inline-flex items-center gap-2 studio-overline">
          <LunarDiamondDot tone="warn" sizePx={5} />
          尚未连接模型
        </div>
        <h1 className="studio-title text-2xl sm:text-[28px]">唤醒你的专属智能体</h1>
        <p className="text-sm leading-relaxed text-[var(--studio-ink-secondary)]">
          填写模型接口地址和 API Key 即可开始对话，其余设置随时可以在侧边栏调整。
        </p>
      </div>

      {props.isReadOnly && (
        <div className="px-3 py-2 rounded-[var(--studio-radius-sm)] bg-[var(--studio-warn-soft)] text-xs text-[var(--studio-warn)]">
          当前账号只能查看，无法保存模型配置。
        </div>
      )}

      <div className="flex flex-col items-center gap-3 w-full max-w-xs pt-1">
        <StudioButton
          variant="primary"
          size="lg"
          data-testid="splash-start-connect"
          disabled={props.isReadOnly}
          onClick={props.onStartConnect}
          className="w-full"
        >
          开始连接大模型
          <ArrowRight className="w-4 h-4" />
        </StudioButton>
        <OnboardingSecondaryLinks
          onSkipToPluginsHub={props.onSkipToPluginsHub}
          onEnterChatAnyway={props.onEnterChatAnyway}
        />
      </div>
    </div>
  )
}

function ProtocolCardGrid(props: {
  readonly protocol: LlmProtocol
  readonly isReadOnly: boolean
  readonly onChange: (protocol: LlmProtocol) => void
}): JSX.Element {
  return (
    <fieldset className="m-0 min-w-0 border-0 p-0 space-y-1.5">
      <legend className={`${LABEL_CLASS} mb-1.5`}>API 协议</legend>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        {PROTOCOL_CARDS.map((card) => {
          const isActive = props.protocol === card.id
          return (
            <button
              key={card.id}
              type="button"
              aria-pressed={isActive}
              disabled={props.isReadOnly}
              data-testid={`quick-setup-protocol-${card.id}`}
              onClick={() => props.onChange(card.id)}
              className={`studio-press flex items-start gap-2.5 rounded-[var(--studio-radius-md)] border px-3 py-2.5 text-left cursor-pointer disabled:cursor-not-allowed ${
                isActive
                  ? 'border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)]'
                  : 'border-[var(--studio-hairline)] bg-[var(--studio-surface)] hover:border-[var(--studio-accent-border)]'
              }`}
            >
              <LunarDiamondDot tone={isActive ? 'accent' : 'idle'} className="mt-1.5" />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 text-xs font-medium text-[var(--studio-ink-primary)]">
                  {card.label}
                  {card.isUniversal && (
                    <span className="px-1.5 rounded-[var(--studio-radius-xs)] bg-[var(--studio-surface-subtle)] text-[10px] font-normal text-[var(--studio-ink-muted)]">
                      多数服务通用
                    </span>
                  )}
                </span>
                <span className="block mt-0.5 truncate studio-mono text-[10px] text-[var(--studio-ink-faint)]">
                  {card.endpointPath.split(PATH_QUERY_SEPARATOR)[0]}
                </span>
              </span>
            </button>
          )
        })}
      </div>
    </fieldset>
  )
}

function BaseUrlField(props: {
  readonly protocol: LlmProtocol
  readonly baseUrl: string
  readonly modelId: string
  readonly isReadOnly: boolean
  readonly onChange: (nextValue: string) => void
}): JSX.Element {
  const requestPreview = buildRequestPreview(props.protocol, props.baseUrl, props.modelId)
  return (
    <div className="space-y-1.5">
      <label htmlFor={INPUT_ID_BASE_URL} className={LABEL_CLASS}>
        接口地址
      </label>
      <input
        id={INPUT_ID_BASE_URL}
        type="url"
        required
        data-testid={INPUT_ID_BASE_URL}
        disabled={props.isReadOnly}
        value={props.baseUrl}
        onChange={(event) => props.onChange(event.target.value)}
        placeholder={PROTOCOL_CARD_BY_ID[props.protocol].baseUrlPlaceholder}
        className={FIELD_INPUT_CLASS}
      />
      {requestPreview !== null && (
        <p
          data-testid="quick-setup-endpoint-preview"
          className="text-[11px] leading-relaxed text-[var(--studio-ink-muted)] break-all"
        >
          <span className="studio-mono text-[var(--studio-ink-secondary)]">
            POST {requestPreview.previewUrl}
          </span>
          <span className="text-[var(--studio-ink-faint)]">
            {requestPreview.isVerbatim ? ' · 按完整地址请求' : ' · 以 / 结尾可按完整地址请求'}
          </span>
        </p>
      )}
    </div>
  )
}

function ApiKeyField(props: {
  readonly apiKey: string
  readonly isReadOnly: boolean
  readonly canOmitApiKey: boolean
  readonly onChange: (nextValue: string) => void
}): JSX.Element {
  const [isApiKeyVisible, setIsApiKeyVisible] = useState(false)
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={INPUT_ID_API_KEY} className={LABEL_CLASS}>
          API Key
        </label>
        <span className="inline-flex items-center gap-1 text-[10px] text-[var(--studio-ink-faint)]">
          <Lock className="w-3 h-3" />
          加密保存在本机
        </span>
      </div>
      <div className="relative flex items-center">
        <input
          id={INPUT_ID_API_KEY}
          type={isApiKeyVisible ? 'text' : 'password'}
          autoComplete="off"
          data-testid={INPUT_ID_API_KEY}
          disabled={props.isReadOnly}
          value={props.apiKey}
          onChange={(event) => props.onChange(event.target.value)}
          placeholder={props.canOmitApiKey ? 'sk-...（本地模型服务可留空）' : 'sk-...'}
          className={`${FIELD_INPUT_CLASS} pr-9`}
        />
        <button
          type="button"
          aria-label={isApiKeyVisible ? '隐藏 API Key' : '显示 API Key'}
          onClick={() => setIsApiKeyVisible((isVisible) => !isVisible)}
          className="studio-press absolute right-2 inline-flex h-6 w-6 items-center justify-center rounded-[var(--studio-radius-xs)] text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)] cursor-pointer"
        >
          {isApiKeyVisible ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
        </button>
      </div>
    </div>
  )
}

function DiscoveredModelChips(props: {
  readonly models: readonly ControlPlaneDiscoveredModelItem[]
  readonly selectedModelId: string
  readonly onSelect: (modelId: string) => void
}): JSX.Element | null {
  if (props.models.length === 0) return null
  const selectedModelId = props.selectedModelId.trim()
  return (
    <div className="space-y-1.5 pt-1">
      <div className="text-[11px] text-[var(--studio-ink-muted)]">
        找到 {props.models.length} 个模型，点击即可选用
      </div>
      <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto pr-1">
        {props.models.slice(0, MAX_VISIBLE_DISCOVERED_MODELS).map((model) => {
          const isSelected = selectedModelId === model.id
          return (
            <button
              key={model.id}
              type="button"
              onClick={() => props.onSelect(model.id)}
              className={`studio-press inline-flex items-center gap-1 h-6 px-2 rounded-[var(--studio-radius-xs)] border text-[11px] studio-mono cursor-pointer ${
                isSelected ? CHIP_ACTIVE_CLASS : CHIP_IDLE_CLASS
              }`}
            >
              {isSelected && <Check className="w-3 h-3 shrink-0" />}
              {model.id}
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
  readonly discoveredModels: readonly ControlPlaneDiscoveredModelItem[]
  readonly onModelIdChange: (nextValue: string) => void
  readonly onDiscover: () => void
}): JSX.Element {
  return (
    <div className="space-y-1.5">
      <label htmlFor={INPUT_ID_MODEL_ID} className={LABEL_CLASS}>
        默认模型 <span className="font-normal text-[var(--studio-ink-faint)]">可选</span>
      </label>
      <div className="flex items-center gap-2">
        <input
          id={INPUT_ID_MODEL_ID}
          type="text"
          value={props.modelId}
          disabled={props.isReadOnly}
          onChange={(event) => props.onModelIdChange(event.target.value)}
          placeholder={props.placeholder}
          className={`${FIELD_INPUT_CLASS} flex-1 min-w-0`}
        />
        <StudioButton
          size="md"
          icon={Search}
          isLoading={props.isDiscoverPending}
          data-testid="quick-setup-discover-btn"
          disabled={!props.canDiscover}
          onClick={props.onDiscover}
          className="h-9"
        >
          获取模型列表
        </StudioButton>
      </div>
      {props.discoverError !== null && (
        <p role="alert" className="text-[11px] text-[var(--studio-warn)]">
          获取失败：{resolveErrorMessage(props.discoverError, DISCOVER_ERROR_FALLBACK)}
        </p>
      )}
      <DiscoveredModelChips
        models={props.discoveredModels}
        selectedModelId={props.modelId}
        onSelect={props.onModelIdChange}
      />
    </div>
  )
}

function useQuickConnectForm(params: {
  readonly rpcClient: ControlPlaneRpcClient
  readonly isReadOnly: boolean
  readonly onCompleteToChat: (defaultModel?: string) => void
}) {
  const queryClient = useQueryClient()
  const [protocol, setProtocol] = useState<LlmProtocol>(DEFAULT_PROTOCOL)
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [modelId, setModelId] = useState('')
  const [discoveredModels, setDiscoveredModels] = useState<
    readonly ControlPlaneDiscoveredModelItem[]
  >([])

  const discoverMutation = useMutation({
    mutationFn: () => {
      const trimmedApiKey = apiKey.trim()
      return params.rpcClient.call('llm/discoverModels', {
        protocol,
        baseUrl: baseUrl.trim(),
        ...(trimmedApiKey.length > 0 ? { apiKey: trimmedApiKey } : {}),
      })
    },
    onSuccess: (result) => {
      setDiscoveredModels(result.items)
      const firstDiscoveredId = result.items[0]?.id
      if (modelId.trim().length === 0 && firstDiscoveredId !== undefined) {
        setModelId(firstDiscoveredId)
      }
    },
  })

  const quickSetupMutation = useMutation({
    mutationFn: () =>
      params.rpcClient.call(
        'llm/quickSetup',
        buildQuickSetupPayload({ protocol, baseUrl, apiKey, modelId, discoveredModels }),
      ),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.agentOnboardingStatus })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.llmModels })
      void queryClient.invalidateQueries({ queryKey: STUDIO_QUERY_KEYS.pluginsCatalog })
      params.onCompleteToChat(result.defaultModel)
    },
  })

  const changeProtocol = (nextProtocol: LlmProtocol): void => {
    setProtocol(nextProtocol)
    setDiscoveredModels([])
    discoverMutation.reset()
  }

  const hasBaseUrl = baseUrl.trim().length > 0
  const canSubmit = !params.isReadOnly && hasBaseUrl && !quickSetupMutation.isPending

  const submitForm = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (canSubmit) quickSetupMutation.mutate()
  }

  return {
    protocol,
    baseUrl,
    apiKey,
    modelId,
    discoveredModels,
    canSubmit,
    canDiscover: !params.isReadOnly && hasBaseUrl && !discoverMutation.isPending,
    discoverMutation,
    quickSetupMutation,
    setBaseUrl,
    setApiKey,
    setModelId,
    changeProtocol,
    submitForm,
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
  const form = useQuickConnectForm({
    rpcClient: props.rpcClient,
    isReadOnly: props.isReadOnly,
    onCompleteToChat: props.onCompleteToChat,
  })
  const protocolCard = PROTOCOL_CARD_BY_ID[form.protocol]

  return (
    <form onSubmit={form.submitForm} className="space-y-5">
      <div className="space-y-2">
        <StudioButton
          variant="ghost"
          size="xs"
          icon={ArrowLeft}
          onClick={props.onBack}
          className="-ml-2"
        >
          返回
        </StudioButton>
        <h2 className="studio-title text-lg">连接大模型</h2>
      </div>

      <ProtocolCardGrid
        protocol={form.protocol}
        isReadOnly={props.isReadOnly}
        onChange={form.changeProtocol}
      />
      <BaseUrlField
        protocol={form.protocol}
        baseUrl={form.baseUrl}
        modelId={form.modelId}
        isReadOnly={props.isReadOnly}
        onChange={form.setBaseUrl}
      />
      <ApiKeyField
        apiKey={form.apiKey}
        isReadOnly={props.isReadOnly}
        canOmitApiKey={protocolCard.isUniversal}
        onChange={form.setApiKey}
      />
      <ModelDiscoveryField
        modelId={form.modelId}
        placeholder={protocolCard.modelPlaceholder}
        isReadOnly={props.isReadOnly}
        canDiscover={form.canDiscover}
        isDiscoverPending={form.discoverMutation.isPending}
        discoverError={form.discoverMutation.error}
        discoveredModels={form.discoveredModels}
        onModelIdChange={form.setModelId}
        onDiscover={() => form.discoverMutation.mutate()}
      />

      {form.quickSetupMutation.isError && (
        <p
          role="alert"
          className="px-3 py-2 rounded-[var(--studio-radius-sm)] bg-[var(--studio-danger-soft)] text-xs text-[var(--studio-danger)]"
        >
          连接失败：{resolveErrorMessage(form.quickSetupMutation.error, QUICK_SETUP_ERROR_FALLBACK)}
        </p>
      )}

      <div className="space-y-3 pt-1">
        <StudioButton
          type="submit"
          variant="primary"
          size="lg"
          data-testid="quick-setup-submit-btn"
          isLoading={form.quickSetupMutation.isPending}
          disabled={!form.canSubmit}
          className="w-full"
        >
          {form.quickSetupMutation.isPending ? '正在连接…' : '连接并开始对话'}
          {!form.quickSetupMutation.isPending && <ArrowRight className="w-4 h-4" />}
        </StudioButton>
        <OnboardingSecondaryLinks
          onSkipToPluginsHub={props.onSkipToPluginsHub}
          onEnterChatAnyway={props.onEnterChatAnyway}
        />
      </div>
    </form>
  )
}

/**
 * First-run welcome and one-step model connection, floating as a crystal card over the
 * crossed-lattice veil. The card height glides between stages instead of jumping.
 *
 * @param props - RPC client, read-only guard and post-onboarding navigation callbacks.
 * @returns Centered onboarding canvas with welcome and connect stages.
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

  return (
    <div
      data-testid="splash-onboarding-page"
      className="relative min-h-full w-full flex items-center justify-center px-4 py-10 bg-[var(--studio-canvas)] overflow-y-auto"
    >
      <CrossedLatticeWatermark hasAura />
      <motion.div
        layout
        transition={SPRING_WING_UNFOLD}
        data-testid="llm-onboarding-banner"
        data-active={stage === 'connect'}
        className="studio-crystal studio-filament-top relative w-full max-w-xl rounded-[var(--studio-radius-lg)] p-6 sm:p-8"
      >
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={stage}
            layout="position"
            variants={TAB_PANE_VARIANTS}
            initial="hidden"
            animate="visible"
            exit="exit"
          >
            {stage === 'welcome' ? (
              <WelcomeStage
                isReadOnly={isReadOnly}
                onStartConnect={() => setStage('connect')}
                onSkipToPluginsHub={onSkipToPluginsHub}
                onEnterChatAnyway={onEnterChatAnyway}
              />
            ) : (
              <QuickConnectFormStage
                rpcClient={rpcClient}
                isReadOnly={isReadOnly}
                onBack={() => setStage('welcome')}
                onCompleteToChat={onCompleteToChat}
                onSkipToPluginsHub={onSkipToPluginsHub}
                onEnterChatAnyway={onEnterChatAnyway}
              />
            )}
          </motion.div>
        </AnimatePresence>
      </motion.div>
    </div>
  )
}
