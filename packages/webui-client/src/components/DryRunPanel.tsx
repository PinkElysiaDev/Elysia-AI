import { AlertTriangle, Play } from 'lucide-react'
import { type JSX, useCallback, useEffect, useRef, useState } from 'react'
import { extractErrorMessage, STUDIO_TONE_CLASSES } from '../lib/display-labels.ts'
import { explainFilterAstLocal } from '../lib/filter-explain-local.ts'
import {
  describeExplainNode,
  type FilterEvalInput,
  type FilterExplainNode,
  type FilterField,
  type FilterNode,
  getFilterFieldSpec,
  getFilterOperatorLabel,
} from '../lib/filter-model.ts'
import { RpcClientError } from '../lib/rpc-client.ts'
import { LunarDiamondDot, type LunarTone, StudioButton, StudioCheckbox } from './ui/index.ts'

const TRACE_INDENT_PX = 12
const TRACE_DOT_SIZE_PX = 5
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const ERROR_CODE_SERVICE_UNAVAILABLE = 'KERNEL_SERVICE_UNAVAILABLE'
const ERROR_CODE_NETWORK_FAILURE = 'WEBUI_NETWORK_ERROR'
const SOURCE_LABEL_REMOTE = '服务端校验'
const SOURCE_LABEL_LOCAL = '本地测试'
const DEFAULT_EXPLAIN_ERROR_MESSAGE = '规则测试执行失败'
const VERDICT_ALERT_BASE_CLASS = 'p-2.5 text-xs rounded-[var(--studio-radius-sm)] border'

type TraceVisualStatus = 'matched' | 'unmatched' | 'skipped'

const TRACE_STATUS_META: Readonly<
  Record<TraceVisualStatus, { readonly dotTone: LunarTone; readonly textClass: string }>
> = {
  matched: { dotTone: 'ok', textClass: 'text-[var(--studio-ok)]' },
  unmatched: { dotTone: 'danger', textClass: 'text-[var(--studio-danger)]' },
  skipped: { dotTone: 'idle', textClass: 'text-[var(--studio-ink-muted)]' },
}

interface DryRunFormDraft {
  readonly platform: string
  readonly botId: string
  readonly scene: string
  readonly guildId: string
  readonly channelId: string
  readonly threadId: string
  readonly userId: string
  readonly text: string
  readonly level: string
  readonly isDirect: boolean
}

type TextFieldKey = Exclude<keyof DryRunFormDraft, 'isDirect'>

interface DryRunFieldDescriptor {
  readonly key: TextFieldKey
  readonly label: string
  readonly ariaLabel: string
  readonly inputType: 'text' | 'number'
  readonly placeholder?: string
}

interface DryRunErrorInfo {
  readonly code: string | null
  readonly httpStatus: number | null
  readonly message: string
}

const DRY_RUN_TEXT_FIELDS: readonly DryRunFieldDescriptor[] = [
  {
    key: 'platform',
    label: '平台',
    ariaLabel: '模拟 platform',
    inputType: 'text',
    placeholder: 'discord / onebot / telegram / bililive',
  },
  { key: 'botId', label: '机器人', ariaLabel: '模拟 botId', inputType: 'text' },
  {
    key: 'scene',
    label: '会话场景（留空自动推导）',
    ariaLabel: '模拟 scene',
    inputType: 'text',
    placeholder: 'direct / group / channel / thread / live / webui',
  },
  {
    key: 'guildId',
    label: '空间 / 群组 ID（留空即缺失）',
    ariaLabel: '模拟 guildId',
    inputType: 'text',
    placeholder: 'Discord 服务器 / QQ 群 ID',
  },
  {
    key: 'channelId',
    label: '频道 / 会话 ID',
    ariaLabel: '模拟 channelId',
    inputType: 'text',
    placeholder: '子频道 / 直播间房号',
  },
  {
    key: 'threadId',
    label: '子话题 ID（可选）',
    ariaLabel: '模拟 threadId',
    inputType: 'text',
    placeholder: '留空表示非子话题',
  },
  { key: 'userId', label: '用户', ariaLabel: '模拟 userId', inputType: 'text' },
  { key: 'level', label: '权限等级值', ariaLabel: '模拟 level', inputType: 'number' },
  {
    key: 'text',
    label: '消息内容',
    ariaLabel: '模拟 text',
    inputType: 'text',
    placeholder: '例如 /deploy prod',
  },
]

interface DryRunPreset {
  readonly id: string
  readonly label: string
  readonly form: DryRunFormDraft
}

const GROUP_MESSAGE_PRESET_FORM: DryRunFormDraft = {
  platform: 'onebot',
  botId: 'bot-main',
  scene: 'group',
  guildId: '10086',
  channelId: 'group:10086',
  threadId: '',
  userId: 'u_1001',
  text: 'hello elysia',
  level: '10',
  isDirect: false,
}

const DRY_RUN_PRESETS: readonly DryRunPreset[] = [
  {
    id: 'discord-channel',
    label: 'Discord 服务器频道',
    form: {
      platform: 'discord',
      botId: 'bot-discord',
      scene: 'channel',
      guildId: '90001',
      channelId: '90002',
      threadId: '',
      userId: 'u_discord',
      text: 'hello channel',
      level: '10',
      isDirect: false,
    },
  },
  {
    id: 'group-message',
    label: 'QQ / OneBot 群聊',
    form: GROUP_MESSAGE_PRESET_FORM,
  },
  {
    id: 'stranger-dm',
    label: '跨平台私聊',
    form: {
      platform: 'telegram',
      botId: 'bot-main',
      scene: 'direct',
      guildId: '',
      channelId: 'dm:42',
      threadId: '',
      userId: 'u_stranger',
      text: 'hi',
      level: '10',
      isDirect: true,
    },
  },
  {
    id: 'bililive-room',
    label: 'BiliLive 直播间',
    form: {
      platform: 'bililive',
      botId: 'bot-live',
      scene: 'live',
      guildId: '',
      channelId: '21452505',
      threadId: '',
      userId: 'u_viewer',
      text: '主播晚上好',
      level: '10',
      isDirect: false,
    },
  },
  {
    id: 'admin-group',
    label: '管理员指令',
    form: {
      platform: 'discord',
      botId: 'bot-main',
      scene: 'channel',
      guildId: '10086',
      channelId: '10087',
      threadId: '',
      userId: 'u_admin',
      text: '/deploy prod',
      level: '100',
      isDirect: false,
    },
  },
]

/** Props accepted by `DryRunPanel`. */
export interface DryRunPanelProps {
  /** Validated `FilterNode` AST to evaluate, or `null` when the editor has incomplete rows. */
  readonly ast: FilterNode | null
  /** Optional callback forwarding the latest `FilterExplainNode` tree to `RuleBuilder`. */
  readonly onExplainResult?: (explainNode: FilterExplainNode | null) => void
  /** Optional server RPC delegate (`filters.explain`); falls back locally ONLY on network/503 errors. */
  readonly requestServerExplain?: (
    ast: FilterNode,
    evalInput: FilterEvalInput,
    signal?: AbortSignal,
  ) => Promise<FilterExplainNode>
}

function trimNonEmpty(rawText: string): string | undefined {
  const trimmed = rawText.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function buildEvalInput(form: DryRunFormDraft): FilterEvalInput {
  const platform = trimNonEmpty(form.platform)
  const botId = trimNonEmpty(form.botId)
  const scene = trimNonEmpty(form.scene)
  const guildId = trimNonEmpty(form.guildId)
  const channelId = trimNonEmpty(form.channelId)
  const threadId = trimNonEmpty(form.threadId)
  const userId = trimNonEmpty(form.userId)
  const text = trimNonEmpty(form.text)
  const rawLevel = trimNonEmpty(form.level)
  const parsedLevel = rawLevel !== undefined ? Number(rawLevel) : undefined
  return {
    ...(platform !== undefined ? { platform } : {}),
    ...(botId !== undefined ? { botId } : {}),
    ...(scene !== undefined ? { scene } : {}),
    ...(guildId !== undefined ? { guildId } : {}),
    ...(channelId !== undefined ? { channelId } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
    ...(userId !== undefined ? { userId } : {}),
    ...(text !== undefined ? { text } : {}),
    isDirect: form.isDirect,
    ...(parsedLevel !== undefined && Number.isFinite(parsedLevel)
      ? { principal: { level: parsedLevel } }
      : {}),
  }
}

function readNumericStatus(record: Readonly<Record<string, unknown>>): number | null {
  if (typeof record.httpStatus === 'number') return record.httpStatus
  if (typeof record.status === 'number') return record.status
  return null
}

function readExplainErrorInfo(error: unknown): DryRunErrorInfo {
  if (error instanceof RpcClientError) {
    return { code: error.code, httpStatus: error.status, message: error.message }
  }
  if (error !== null && typeof error === 'object') {
    const record = error as Readonly<Record<string, unknown>>
    const code = typeof record.code === 'string' ? record.code : null
    const httpStatus = readNumericStatus(record)
    const message =
      typeof record.message === 'string' && record.message.length > 0
        ? record.message
        : extractErrorMessage(error, DEFAULT_EXPLAIN_ERROR_MESSAGE)
    return { code, httpStatus, message }
  }
  return {
    code: null,
    httpStatus: null,
    message: extractErrorMessage(error, DEFAULT_EXPLAIN_ERROR_MESSAGE),
  }
}

function isAbortLikeError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true
  if (typeof DOMException !== 'undefined' && error instanceof DOMException) {
    return error.name === 'AbortError'
  }
  return error instanceof Error && error.name === 'AbortError'
}

function isLocalFallbackEligibleError(info: DryRunErrorInfo): boolean {
  return (
    info.code === ERROR_CODE_SERVICE_UNAVAILABLE ||
    info.code === ERROR_CODE_NETWORK_FAILURE ||
    info.httpStatus === HTTP_STATUS_SERVICE_UNAVAILABLE
  )
}

function resolveTraceStatus(node: FilterExplainNode): TraceVisualStatus {
  if (node.isShortCircuited) return 'skipped'
  return node.matched ? 'matched' : 'unmatched'
}

function ExplainTraceItem(props: {
  readonly node: FilterExplainNode
  readonly depth: number
}): JSX.Element {
  const { node, depth } = props
  const status = resolveTraceStatus(node)
  const statusMeta = TRACE_STATUS_META[status]
  const opLabel = getFilterOperatorLabel(node.op)
  const fieldLabel = node.field
    ? (getFilterFieldSpec(node.field as FilterField)?.label ?? node.field)
    : null

  return (
    <div
      data-trace-status={status}
      style={{ paddingLeft: `${depth * TRACE_INDENT_PX}px` }}
      className="py-1.5 text-xs studio-hairline-b last:border-b-0"
    >
      <div className="flex items-center gap-1.5">
        <LunarDiamondDot tone={statusMeta.dotTone} sizePx={TRACE_DOT_SIZE_PX} />
        <span className={`font-medium shrink-0 ${statusMeta.textClass}`}>{opLabel}</span>
        {fieldLabel !== null && (
          <span className="text-[var(--studio-ink-primary)] shrink-0">{fieldLabel}</span>
        )}
        <span className="text-[var(--studio-ink-secondary)] truncate">
          {describeExplainNode(node)}
        </span>
      </div>
      {node.children?.map((child, childIndex) => (
        <ExplainTraceItem
          key={`${node.op}-${child.op}-${child.field ?? 'group'}-${String(childIndex)}`}
          node={child}
          depth={depth + 1}
        />
      ))}
    </div>
  )
}

function DryRunFieldGrid(props: {
  readonly form: DryRunFormDraft
  readonly onChangeForm: (next: DryRunFormDraft) => void
}): JSX.Element {
  const { form, onChangeForm } = props
  return (
    <div className="grid grid-cols-2 gap-2">
      {DRY_RUN_TEXT_FIELDS.map((field) => (
        <label key={field.key} className="space-y-1 text-xs">
          <span className="text-[var(--studio-ink-muted)]">{field.label}</span>
          <input
            type={field.inputType}
            aria-label={field.ariaLabel}
            value={form[field.key]}
            placeholder={field.placeholder}
            onChange={(event) => onChangeForm({ ...form, [field.key]: event.target.value })}
            className="studio-input studio-mono"
          />
        </label>
      ))}
      <div className="col-span-2 pt-1">
        <StudioCheckbox
          isChecked={form.isDirect}
          onCheckedChange={(isDirect) => onChangeForm({ ...form, isDirect })}
          ariaLabel="模拟 isDirect"
          label="私聊消息"
        />
      </div>
    </div>
  )
}

type ResolveDryRunOutcome =
  | {
      readonly kind: 'ok'
      readonly tree: FilterExplainNode
      readonly source: typeof SOURCE_LABEL_REMOTE | typeof SOURCE_LABEL_LOCAL
    }
  | {
      readonly kind: 'aborted'
    }
  | {
      readonly kind: 'error'
      readonly error: DryRunErrorInfo
    }

async function resolveDryRunTree(
  ast: FilterNode,
  form: DryRunFormDraft,
  requestServerExplain: (
    ast: FilterNode,
    evalInput: FilterEvalInput,
    signal?: AbortSignal,
  ) => Promise<FilterExplainNode>,
  signal: AbortSignal,
): Promise<ResolveDryRunOutcome> {
  const evalInput = buildEvalInput(form)
  try {
    const tree = await requestServerExplain(ast, evalInput, signal)
    if (signal.aborted) return { kind: 'aborted' }
    return { kind: 'ok', tree, source: SOURCE_LABEL_REMOTE }
  } catch (error: unknown) {
    if (isAbortLikeError(error, signal)) return { kind: 'aborted' }
    const info = readExplainErrorInfo(error)
    if (isLocalFallbackEligibleError(info)) {
      return { kind: 'ok', tree: explainFilterAstLocal(ast, evalInput), source: SOURCE_LABEL_LOCAL }
    }
    return { kind: 'error', error: info }
  }
}

interface DryRunState {
  readonly explainResult: FilterExplainNode | null
  readonly sourceLabel: typeof SOURCE_LABEL_REMOTE | typeof SOURCE_LABEL_LOCAL
  readonly errorInfo: DryRunErrorInfo | null
  readonly isRunning: boolean
}

const INITIAL_DRY_RUN_STATE: DryRunState = {
  explainResult: null,
  sourceLabel: SOURCE_LABEL_LOCAL,
  errorInfo: null,
  isRunning: false,
}

function buildStateFromDryRunOutcome(
  outcome: Exclude<ResolveDryRunOutcome, { readonly kind: 'aborted' }>,
): { readonly nextState: DryRunState; readonly explainTree: FilterExplainNode | null } {
  if (outcome.kind === 'error') {
    return {
      nextState: {
        explainResult: null,
        sourceLabel: SOURCE_LABEL_REMOTE,
        errorInfo: outcome.error,
        isRunning: false,
      },
      explainTree: null,
    }
  }
  return {
    nextState: {
      explainResult: outcome.tree,
      sourceLabel: outcome.source,
      errorInfo: null,
      isRunning: false,
    },
    explainTree: outcome.tree,
  }
}

function useAbortableRequestTracker() {
  const requestSequenceRef = useRef(0)
  const abortControllerRef = useRef<AbortController | null>(null)
  const isMountedRef = useRef(true)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      abortControllerRef.current?.abort()
      abortControllerRef.current = null
    }
  }, [])

  const invalidatePendingRequests = useCallback(() => {
    abortControllerRef.current?.abort()
    abortControllerRef.current = null
    requestSequenceRef.current += 1
  }, [])

  const beginAbortableRequest = useCallback(() => {
    abortControllerRef.current?.abort()
    requestSequenceRef.current += 1
    const sequence = requestSequenceRef.current
    const controller = new AbortController()
    abortControllerRef.current = controller
    const isLatest = (): boolean => isMountedRef.current && requestSequenceRef.current === sequence
    return { controller, isLatest }
  }, [])

  const cancelActive = useCallback(() => {
    abortControllerRef.current?.abort()
    abortControllerRef.current = null
  }, [])

  return { invalidatePendingRequests, beginAbortableRequest, cancelActive }
}

function useDryRunEvaluator(
  ast: FilterNode | null,
  form: DryRunFormDraft,
  onExplainResult?: (explainNode: FilterExplainNode | null) => void,
  requestServerExplain?: (
    ast: FilterNode,
    evalInput: FilterEvalInput,
    signal?: AbortSignal,
  ) => Promise<FilterExplainNode>,
) {
  const [state, setState] = useState<DryRunState>(INITIAL_DRY_RUN_STATE)
  const { invalidatePendingRequests, beginAbortableRequest, cancelActive } =
    useAbortableRequestTracker()

  const evaluateOnce = useCallback(
    async (targetAst: FilterNode, targetForm: DryRunFormDraft) => {
      if (!requestServerExplain) {
        invalidatePendingRequests()
        const localTree = explainFilterAstLocal(targetAst, buildEvalInput(targetForm))
        setState({
          explainResult: localTree,
          sourceLabel: SOURCE_LABEL_LOCAL,
          errorInfo: null,
          isRunning: false,
        })
        onExplainResult?.(localTree)
        return
      }
      const { controller, isLatest } = beginAbortableRequest()
      setState((prev) => ({ ...prev, isRunning: true, errorInfo: null }))
      const outcome = await resolveDryRunTree(
        targetAst,
        targetForm,
        requestServerExplain,
        controller.signal,
      )
      if (!isLatest() || outcome.kind === 'aborted') return
      const { nextState, explainTree } = buildStateFromDryRunOutcome(outcome)
      setState(nextState)
      onExplainResult?.(explainTree)
    },
    [beginAbortableRequest, invalidatePendingRequests, onExplainResult, requestServerExplain],
  )

  useEffect(() => {
    if (!ast) {
      invalidatePendingRequests()
      setState(INITIAL_DRY_RUN_STATE)
      onExplainResult?.(null)
      return
    }
    void evaluateOnce(ast, form)
    return cancelActive
  }, [ast, cancelActive, evaluateOnce, form, invalidatePendingRequests, onExplainResult])

  const runDryRun = (): void => {
    if (ast) void evaluateOnce(ast, form)
  }
  return { ...state, runDryRun }
}

function DryRunVerdictCard(props: {
  readonly explainResult: FilterExplainNode | null
  readonly sourceLabel: typeof SOURCE_LABEL_REMOTE | typeof SOURCE_LABEL_LOCAL
  readonly errorInfo: DryRunErrorInfo | null
  readonly hasValidAst: boolean
}): JSX.Element | null {
  if (!props.hasValidAst) {
    return (
      <div className={`${VERDICT_ALERT_BASE_CLASS} ${STUDIO_TONE_CLASSES.warn}`}>
        条件尚未填写完整，补全后将自动显示测试结果。
      </div>
    )
  }
  if (props.errorInfo) {
    return (
      <div
        role="alert"
        data-testid="dry-run-error-banner"
        className={`${VERDICT_ALERT_BASE_CLASS} ${STUDIO_TONE_CLASSES.danger} space-y-1`}
      >
        <div className="flex items-center gap-1.5 font-semibold">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>规则格式有误{props.errorInfo.code ? ` (${props.errorInfo.code})` : ''}</span>
        </div>
        <div className="studio-mono text-[11px] break-all">{props.errorInfo.message}</div>
      </div>
    )
  }
  if (!props.explainResult) return null
  const isMatched = props.explainResult.matched
  return (
    <div className="space-y-2 pt-2 studio-hairline-t">
      <div className="flex items-center justify-between">
        <span
          data-testid="dry-run-verdict"
          className={`inline-flex items-center gap-1.5 text-xs font-semibold ${
            isMatched ? 'text-[var(--studio-ok)]' : 'text-[var(--studio-danger)]'
          }`}
        >
          <LunarDiamondDot tone={isMatched ? 'ok' : 'danger'} />
          {isMatched ? '放行' : '拦截'}
        </span>
        <span className="text-[11px] text-[var(--studio-ink-muted)]">{props.sourceLabel}</span>
      </div>
      <div className="studio-hairline-t pt-1">
        <ExplainTraceItem node={props.explainResult} depth={0} />
      </div>
    </div>
  )
}

/**
 * Interactive rule hit-test panel evaluating candidate message attributes against
 * the current filter rule and highlighting per-condition outcomes.
 *
 * @param props - Validated filter AST, optional server explain delegate, and result listener.
 * @returns Rule hit-test panel.
 */
export function DryRunPanel(props: DryRunPanelProps): JSX.Element {
  const [form, setForm] = useState<DryRunFormDraft>(GROUP_MESSAGE_PRESET_FORM)
  const { explainResult, sourceLabel, errorInfo, isRunning, runDryRun } = useDryRunEvaluator(
    props.ast,
    form,
    props.onExplainResult,
    props.requestServerExplain,
  )

  return (
    <aside aria-label="规则命中测试面板" className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="studio-title text-sm">规则命中测试</h2>
          <p className="text-[11px] text-[var(--studio-ink-muted)]">
            {isRunning ? '正在测试…' : '模拟消息属性以验证规则结果'}
          </p>
        </div>
        <StudioButton
          variant="secondary"
          size="xs"
          icon={Play}
          disabled={!props.ast}
          onClick={runDryRun}
        >
          运行测试
        </StudioButton>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {DRY_RUN_PRESETS.map((preset) => (
          <StudioButton
            key={preset.id}
            variant="ghost"
            size="xs"
            onClick={() => setForm(preset.form)}
            className="border border-[var(--studio-hairline)]"
          >
            {preset.label}
          </StudioButton>
        ))}
      </div>
      <DryRunFieldGrid form={form} onChangeForm={setForm} />
      <DryRunVerdictCard
        explainResult={explainResult}
        sourceLabel={sourceLabel}
        errorInfo={errorInfo}
        hasValidAst={props.ast !== null}
      />
    </aside>
  )
}
