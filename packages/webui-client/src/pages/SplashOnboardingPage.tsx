import type {
  ControlPlaneDiscoveredModelItem,
  LlmQuickSetupInput,
} from '@elysia-ai/webui/contracts'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, ArrowRight, Check, Eye, EyeOff, Search } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { type FormEvent, type JSX, useState } from 'react'
import { StudioButton } from '../components/ui/index.ts'
import {
  BUILTIN_LLM_PROTOCOL_BY_ID,
  BUILTIN_LLM_PROTOCOLS,
  type BuiltinLlmProtocolId,
  buildRequestPreview,
  DEFAULT_BUILTIN_LLM_PROTOCOL_ID,
  formatRequestPreviewHint,
} from '../lib/llm-endpoint-preview.ts'
import { SPRING_WING_UNFOLD, TAB_PANE_VARIANTS } from '../lib/motion.ts'
import {
  type ControlPlaneRpcClient,
  defaultRpcClient,
  STUDIO_QUERY_KEYS,
} from '../lib/rpc-client.ts'

type LlmProtocol = BuiltinLlmProtocolId

const OnboardingStage = {
  WELCOME: 'welcome',
  CONNECT: 'connect',
} as const

type OnboardingStage = (typeof OnboardingStage)[keyof typeof OnboardingStage]

const DEFAULT_PROTOCOL: LlmProtocol = DEFAULT_BUILTIN_LLM_PROTOCOL_ID
const PATH_QUERY_SEPARATOR = '?'
const MAX_VISIBLE_DISCOVERED_MODELS = 24
const REQUEST_PREVIEW_METHOD = 'POST'

const WELCOME_HEADING = '连接大模型'
const READ_ONLY_NOTICE = '当前账号只能查看，无法保存模型配置。'
const START_CONNECT_LABEL = '开始连接大模型'
const OPEN_LLM_CONFIG_LABEL = '打开大模型插件配置'
const ENTER_CHAT_LABEL = '先进入对话界面'
const BACK_BUTTON_LABEL = '返回'
const PROTOCOL_LEGEND_LABEL = 'API 协议'
const BASE_URL_LABEL = '接口地址'
const API_KEY_LABEL = 'API Key'
const API_KEY_OPTIONAL_PLACEHOLDER = 'sk-...（本地模型服务可留空）'
const API_KEY_REQUIRED_PLACEHOLDER = 'sk-...'
const HIDE_API_KEY_ARIA_LABEL = '隐藏 API Key'
const SHOW_API_KEY_ARIA_LABEL = '显示 API Key'
const AVAILABLE_MODELS_PREFIX = '可用模型'
const DEFAULT_MODEL_LABEL = '默认模型'
const OPTIONAL_BADGE_LABEL = '可选'
const DISCOVER_MODELS_LABEL = '获取模型列表'
const DISCOVER_ERROR_PREFIX = '获取失败：'
const QUICK_SETUP_ERROR_PREFIX = '连接失败：'
const CONNECTING_SUBMIT_LABEL = '正在连接…'
const CONNECT_SUBMIT_LABEL = '连接并开始对话'

const INPUT_ID_BASE_URL = 'quick-setup-base-url'
const INPUT_ID_API_KEY = 'quick-setup-api-key'
const INPUT_ID_MODEL_ID = 'quick-setup-model-id'

const DISCOVER_ERROR_FALLBACK = '请检查地址与密钥'
const QUICK_SETUP_ERROR_FALLBACK = '请检查网络与接口地址'

const SPLASH_ROOT_CLASS = 'relative flex-1 w-full flex items-center justify-center px-4 py-10'
const SPLASH_CARD_CLASS =
  'studio-crystal relative w-full max-w-xl rounded-[var(--studio-radius-lg)] p-6 sm:p-8'
const NOTICE_BOX_BASE_CLASS = 'px-3 py-2 rounded-[var(--studio-radius-sm)] text-xs'
const READ_ONLY_NOTICE_CLASS = `${NOTICE_BOX_BASE_CLASS} bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]`
const QUICK_SETUP_ERROR_CLASS = `${NOTICE_BOX_BASE_CLASS} bg-[var(--studio-danger-soft)] text-[var(--studio-danger)]`
const LABEL_CLASS = 'block text-[11px] font-medium text-[var(--studio-ink-secondary)]'
const FIELD_INPUT_CLASS = 'studio-input studio-mono h-9'
const API_KEY_TOGGLE_CLASS =
  'studio-press absolute right-2 inline-flex h-6 w-6 items-center justify-center rounded-[var(--studio-radius-xs)] text-[var(--studio-ink-muted)] hover:text-[var(--studio-ink-primary)] cursor-pointer'
const PROTOCOL_CARD_BASE_CLASS =
  'studio-press flex flex-col rounded-[var(--studio-radius-md)] border px-3 py-2.5 text-left cursor-pointer disabled:cursor-not-allowed'
const PROTOCOL_CARD_ACTIVE_CLASS =
  'border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)]'
const PROTOCOL_CARD_IDLE_CLASS =
  'border-[var(--studio-hairline)] bg-[var(--studio-surface)] hover:border-[var(--studio-accent-border)]'
const MODEL_CHIP_BASE_CLASS =
  'studio-press inline-flex items-center gap-1 h-6 px-2 rounded-[var(--studio-radius-xs)] border text-[11px] studio-mono cursor-pointer'
const CHIP_ACTIVE_CLASS =
  'border-[var(--studio-accent-border)] bg-[var(--studio-accent-soft)] text-[var(--studio-accent-ink)]'
const CHIP_IDLE_CLASS =
  'border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] text-[var(--studio-ink-secondary)] hover:border-[var(--studio-accent-border)] hover:text-[var(--studio-ink-primary)]'

const POST_SETUP_INVALIDATION_KEYS = [
  STUDIO_QUERY_KEYS.agentOnboardingStatus,
  STUDIO_QUERY_KEYS.llmModels,
  STUDIO_QUERY_KEYS.pluginsCatalog,
] as const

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

function buildEndpointConnectionInput(params: {
  readonly protocol: LlmProtocol
  readonly baseUrl: string
  readonly apiKey: string
}): {
  readonly protocol: LlmProtocol
  readonly baseUrl: string
  readonly apiKey?: string
} {
  const trimmedApiKey = params.apiKey.trim()
  return {
    protocol: params.protocol,
    baseUrl: params.baseUrl.trim(),
    ...(trimmedApiKey.length > 0 ? { apiKey: trimmedApiKey } : {}),
  }
}

function buildQuickSetupPayload(params: {
  readonly protocol: LlmProtocol
  readonly baseUrl: string
  readonly apiKey: string
  readonly modelId: string
  readonly discoveredModels: readonly ControlPlaneDiscoveredModelItem[]
}): LlmQuickSetupInput {
  const trimmedModelId = params.modelId.trim()
  const discoveredIds = params.discoveredModels.map((model) => model.id).filter(Boolean)
  return {
    ...buildEndpointConnectionInput(params),
    ...(trimmedModelId.length > 0 ? { modelId: trimmedModelId } : {}),
    ...(discoveredIds.length > 0 ? { models: discoveredIds } : {}),
    setAsDefault: true,
  }
}

function OnboardingSecondaryLinks(props: {
  readonly onSkipToPluginsHub: () => void
  readonly onEnterChatAnyway?: () => void
}): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-center gap-x-1 gap-y-2">
      <StudioButton variant="ghost" size="sm" onClick={props.onSkipToPluginsHub}>
        {OPEN_LLM_CONFIG_LABEL}
      </StudioButton>
      {props.onEnterChatAnyway !== undefined && (
        <StudioButton variant="ghost" size="sm" onClick={props.onEnterChatAnyway}>
          {ENTER_CHAT_LABEL}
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
      <h1 className="studio-display-title text-2xl sm:text-[26px]">{WELCOME_HEADING}</h1>

      {props.isReadOnly && <div className={READ_ONLY_NOTICE_CLASS}>{READ_ONLY_NOTICE}</div>}

      <div className="flex flex-col items-center gap-3 w-full max-w-xs pt-1">
        <StudioButton
          variant="crest"
          size="lg"
          data-testid="splash-start-connect"
          disabled={props.isReadOnly}
          onClick={props.onStartConnect}
          className="w-full"
        >
          {START_CONNECT_LABEL}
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
      <legend className={`${LABEL_CLASS} mb-1.5`}>{PROTOCOL_LEGEND_LABEL}</legend>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        {BUILTIN_LLM_PROTOCOLS.map((protocolOption) => {
          const isActive = props.protocol === protocolOption.id
          const stateClass = isActive ? PROTOCOL_CARD_ACTIVE_CLASS : PROTOCOL_CARD_IDLE_CLASS
          return (
            <button
              key={protocolOption.id}
              type="button"
              aria-pressed={isActive}
              disabled={props.isReadOnly}
              data-testid={`quick-setup-protocol-${protocolOption.id}`}
              onClick={() => props.onChange(protocolOption.id)}
              className={`${PROTOCOL_CARD_BASE_CLASS} ${stateClass}`}
            >
              <span className="text-xs font-medium text-[var(--studio-ink-primary)]">
                {protocolOption.label}
              </span>
              <span className="mt-0.5 truncate studio-mono text-[10px] text-[var(--studio-ink-faint)]">
                {protocolOption.endpointPath.split(PATH_QUERY_SEPARATOR)[0]}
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
        {BASE_URL_LABEL}
      </label>
      <input
        id={INPUT_ID_BASE_URL}
        type="url"
        required
        data-testid={INPUT_ID_BASE_URL}
        disabled={props.isReadOnly}
        value={props.baseUrl}
        onChange={(event) => props.onChange(event.target.value)}
        placeholder={BUILTIN_LLM_PROTOCOL_BY_ID[props.protocol].baseUrlPlaceholder}
        className={FIELD_INPUT_CLASS}
      />
      {requestPreview !== null && (
        <p
          data-testid="quick-setup-endpoint-preview"
          className="text-[11px] leading-relaxed text-[var(--studio-ink-muted)] break-all"
        >
          <span className="studio-mono text-[var(--studio-ink-secondary)]">
            {REQUEST_PREVIEW_METHOD} {requestPreview.previewUrl}
          </span>
          <span className="text-[var(--studio-ink-faint)]">
            {formatRequestPreviewHint(requestPreview.isVerbatim)}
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
      <label htmlFor={INPUT_ID_API_KEY} className={LABEL_CLASS}>
        {API_KEY_LABEL}
      </label>
      <div className="relative flex items-center">
        <input
          id={INPUT_ID_API_KEY}
          type={isApiKeyVisible ? 'text' : 'password'}
          autoComplete="off"
          data-testid={INPUT_ID_API_KEY}
          disabled={props.isReadOnly}
          value={props.apiKey}
          onChange={(event) => props.onChange(event.target.value)}
          placeholder={
            props.canOmitApiKey ? API_KEY_OPTIONAL_PLACEHOLDER : API_KEY_REQUIRED_PLACEHOLDER
          }
          className={`${FIELD_INPUT_CLASS} pr-9`}
        />
        <button
          type="button"
          aria-label={isApiKeyVisible ? HIDE_API_KEY_ARIA_LABEL : SHOW_API_KEY_ARIA_LABEL}
          onClick={() => setIsApiKeyVisible((isVisible) => !isVisible)}
          className={API_KEY_TOGGLE_CLASS}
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
        {AVAILABLE_MODELS_PREFIX} ({props.models.length})
      </div>
      <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto pr-1">
        {props.models.slice(0, MAX_VISIBLE_DISCOVERED_MODELS).map((model) => {
          const isSelected = selectedModelId === model.id
          return (
            <button
              key={model.id}
              type="button"
              onClick={() => props.onSelect(model.id)}
              className={`${MODEL_CHIP_BASE_CLASS} ${isSelected ? CHIP_ACTIVE_CLASS : CHIP_IDLE_CLASS}`}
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
        {DEFAULT_MODEL_LABEL}{' '}
        <span className="font-normal text-[var(--studio-ink-faint)]">{OPTIONAL_BADGE_LABEL}</span>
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
          {DISCOVER_MODELS_LABEL}
        </StudioButton>
      </div>
      {props.discoverError !== null && (
        <p role="alert" className="text-[11px] text-[var(--studio-warn)]">
          {DISCOVER_ERROR_PREFIX}
          {resolveErrorMessage(props.discoverError, DISCOVER_ERROR_FALLBACK)}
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
    mutationFn: () =>
      params.rpcClient.call(
        'llm/discoverModels',
        buildEndpointConnectionInput({ protocol, baseUrl, apiKey }),
      ),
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
      for (const queryKey of POST_SETUP_INVALIDATION_KEYS) {
        void queryClient.invalidateQueries({ queryKey })
      }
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
  const protocolCard = BUILTIN_LLM_PROTOCOL_BY_ID[form.protocol]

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
          {BACK_BUTTON_LABEL}
        </StudioButton>
        <h2 className="studio-display-title text-xl">{WELCOME_HEADING}</h2>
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
        <p role="alert" className={QUICK_SETUP_ERROR_CLASS}>
          {QUICK_SETUP_ERROR_PREFIX}
          {resolveErrorMessage(form.quickSetupMutation.error, QUICK_SETUP_ERROR_FALLBACK)}
        </p>
      )}

      <div className="space-y-3 pt-1">
        <StudioButton
          type="submit"
          variant="crest"
          size="lg"
          data-testid="quick-setup-submit-btn"
          isLoading={form.quickSetupMutation.isPending}
          disabled={!form.canSubmit}
          className="w-full"
        >
          {form.quickSetupMutation.isPending ? CONNECTING_SUBMIT_LABEL : CONNECT_SUBMIT_LABEL}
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
 * First-run welcome and one-step model connection rendered inside a centered crystal card.
 * Card height transitions smoothly between welcome and connect stages.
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
  const [stage, setStage] = useState<OnboardingStage>(OnboardingStage.WELCOME)

  return (
    <div data-testid="splash-onboarding-page" className={SPLASH_ROOT_CLASS}>
      <motion.div
        layout
        transition={SPRING_WING_UNFOLD}
        data-testid="llm-onboarding-banner"
        data-active={stage === OnboardingStage.CONNECT}
        className={SPLASH_CARD_CLASS}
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
            {stage === OnboardingStage.WELCOME ? (
              <WelcomeStage
                isReadOnly={isReadOnly}
                onStartConnect={() => setStage(OnboardingStage.CONNECT)}
                onSkipToPluginsHub={onSkipToPluginsHub}
                onEnterChatAnyway={onEnterChatAnyway}
              />
            ) : (
              <QuickConnectFormStage
                rpcClient={rpcClient}
                isReadOnly={isReadOnly}
                onBack={() => setStage(OnboardingStage.WELCOME)}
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
