import { AlertTriangle, CheckCircle2, MinusCircle, Play, XCircle } from 'lucide-react'
import { type JSX, useCallback, useEffect, useRef, useState } from 'react'
import { explainFilterAstLocal } from '../lib/filter-explain-local.ts'
import type { FilterEvalInput, FilterExplainNode, FilterNode } from '../lib/filter-model.ts'
import { RpcClientError } from '../lib/rpc-client.ts'

const TRACE_INDENT_PX = 12
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const ERROR_CODE_SERVICE_UNAVAILABLE = 'KERNEL_SERVICE_UNAVAILABLE'
const ERROR_CODE_NETWORK_FAILURE = 'WEBUI_NETWORK_ERROR'

interface DryRunFormDraft {
  readonly platform: string
  readonly botId: string
  readonly guildId: string
  readonly channelId: string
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
  { key: 'platform', label: 'platform', ariaLabel: '模拟 platform', inputType: 'text' },
  { key: 'botId', label: 'botId', ariaLabel: '模拟 botId', inputType: 'text' },
  {
    key: 'guildId',
    label: 'guildId（留空即缺失）',
    ariaLabel: '模拟 guildId',
    inputType: 'text',
    placeholder: 'undefined',
  },
  { key: 'channelId', label: 'channelId', ariaLabel: '模拟 channelId', inputType: 'text' },
  { key: 'userId', label: 'userId', ariaLabel: '模拟 userId', inputType: 'text' },
  { key: 'level', label: 'principal.level', ariaLabel: '模拟 level', inputType: 'number' },
]

interface DryRunPreset {
  readonly id: string
  readonly label: string
  readonly form: DryRunFormDraft
}

const GROUP_MESSAGE_PRESET_FORM: DryRunFormDraft = {
  platform: 'onebot',
  botId: 'bot-main',
  guildId: '10086',
  channelId: 'group:10086',
  userId: 'u_1001',
  text: 'hello elysia',
  level: '10',
  isDirect: false,
}

const DRY_RUN_PRESETS: readonly DryRunPreset[] = [
  {
    id: 'group-message',
    label: '典型群聊消息',
    form: GROUP_MESSAGE_PRESET_FORM,
  },
  {
    id: 'stranger-dm',
    label: '陌生人私聊 (guildId 缺失)',
    form: {
      platform: 'onebot',
      botId: 'bot-main',
      guildId: '',
      channelId: 'dm:42',
      userId: 'u_stranger',
      text: 'hi',
      level: '10',
      isDirect: true,
    },
  },
  {
    id: 'admin-group',
    label: '管理员群聊',
    form: {
      platform: 'onebot',
      botId: 'bot-main',
      guildId: '10086',
      channelId: 'group:10086',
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

function buildEvalInput(form: DryRunFormDraft): FilterEvalInput {
  const parsedLevel = form.level.trim().length > 0 ? Number(form.level) : undefined
  return {
    ...(form.platform.trim() ? { platform: form.platform.trim() } : {}),
    ...(form.botId.trim() ? { botId: form.botId.trim() } : {}),
    ...(form.guildId.trim() ? { guildId: form.guildId.trim() } : {}),
    ...(form.channelId.trim() ? { channelId: form.channelId.trim() } : {}),
    ...(form.userId.trim() ? { userId: form.userId.trim() } : {}),
    ...(form.text.trim() ? { text: form.text.trim() } : {}),
    isDirect: form.isDirect,
    ...(parsedLevel !== undefined && Number.isFinite(parsedLevel)
      ? { principal: { level: parsedLevel } }
      : {}),
  }
}

function readExplainErrorInfo(error: unknown): DryRunErrorInfo {
  if (error instanceof RpcClientError) {
    return { code: error.code, httpStatus: error.status, message: error.message }
  }
  if (error !== null && typeof error === 'object') {
    const record = error as Readonly<Record<string, unknown>>
    const code = typeof record.code === 'string' ? record.code : null
    const httpStatus =
      typeof record.httpStatus === 'number'
        ? record.httpStatus
        : typeof record.status === 'number'
          ? record.status
          : null
    const message =
      typeof record.message === 'string' && record.message.length > 0
        ? record.message
        : error instanceof Error
          ? error.message
          : '过滤器校验或演练失败'
    return { code, httpStatus, message }
  }
  return {
    code: null,
    httpStatus: null,
    message: error instanceof Error ? error.message : '过滤器校验或演练失败',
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

function ExplainTraceItem(props: {
  readonly node: FilterExplainNode
  readonly depth: number
}): JSX.Element {
  const { node, depth } = props
  const status = node.isShortCircuited ? 'skipped' : node.matched ? 'matched' : 'unmatched'
  const statusTone =
    status === 'matched'
      ? 'text-[var(--studio-ok)]'
      : status === 'unmatched'
        ? 'text-[var(--studio-danger)]'
        : 'text-[var(--studio-ink-muted)]'

  return (
    <div
      data-trace-status={status}
      style={{ paddingLeft: `${depth * TRACE_INDENT_PX}px` }}
      className="py-1 text-xs studio-hairline-b last:border-b-0"
    >
      <div className="flex items-center gap-1.5">
        {status === 'matched' ? (
          <CheckCircle2 className={`w-3.5 h-3.5 shrink-0 ${statusTone}`} />
        ) : status === 'unmatched' ? (
          <XCircle className={`w-3.5 h-3.5 shrink-0 ${statusTone}`} />
        ) : (
          <MinusCircle className={`w-3.5 h-3.5 shrink-0 ${statusTone}`} />
        )}
        <span className={`font-medium studio-mono ${statusTone}`}>{node.op}</span>
        {node.field && (
          <span className="studio-mono text-[var(--studio-ink-primary)]">{node.field}</span>
        )}
        <span className="text-[var(--studio-ink-secondary)] truncate">{node.reason}</span>
      </div>
      {node.children?.map((child, childIdx) => (
        <ExplainTraceItem
          key={`${node.op}-${child.op}-${child.field ?? 'group'}-${String(childIdx)}`}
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
            className="w-full px-2 py-1 studio-mono border border-[var(--studio-hairline)] rounded bg-[var(--studio-canvas)]"
          />
        </label>
      ))}
      <label className="col-span-2 flex items-center gap-2 text-xs cursor-pointer pt-1">
        <input
          type="checkbox"
          aria-label="模拟 isDirect"
          checked={form.isDirect}
          onChange={(event) => onChangeForm({ ...form, isDirect: event.target.checked })}
        />
        <span>私聊消息 (isDirect)</span>
      </label>
    </div>
  )
}

type ResolveDryRunOutcome =
  | {
      readonly kind: 'ok'
      readonly tree: FilterExplainNode
      readonly source: 'RPC filters.explain' | '本地预演'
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
    return { kind: 'ok', tree, source: 'RPC filters.explain' }
  } catch (error: unknown) {
    if (isAbortLikeError(error, signal)) return { kind: 'aborted' }
    const info = readExplainErrorInfo(error)
    if (isLocalFallbackEligibleError(info)) {
      return { kind: 'ok', tree: explainFilterAstLocal(ast, evalInput), source: '本地预演' }
    }
    return { kind: 'error', error: info }
  }
}

interface DryRunState {
  readonly explainResult: FilterExplainNode | null
  readonly sourceLabel: 'RPC filters.explain' | '本地预演'
  readonly errorInfo: DryRunErrorInfo | null
  readonly isRunning: boolean
}

const INITIAL_DRY_RUN_STATE: DryRunState = {
  explainResult: null,
  sourceLabel: '本地预演',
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
        sourceLabel: 'RPC filters.explain',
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

function useAbortableSeqTracker() {
  const requestSeqRef = useRef(0)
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

  const beginRequest = useCallback((shouldCreateAbortController: boolean) => {
    abortControllerRef.current?.abort()
    requestSeqRef.current += 1
    const seq = requestSeqRef.current
    const controller = shouldCreateAbortController ? new AbortController() : null
    abortControllerRef.current = controller
    const isLatest = (): boolean => isMountedRef.current && requestSeqRef.current === seq
    return { controller, isLatest }
  }, [])

  const cancelActive = useCallback(() => {
    abortControllerRef.current?.abort()
    abortControllerRef.current = null
  }, [])

  return { beginRequest, cancelActive }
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
  const { beginRequest, cancelActive } = useAbortableSeqTracker()

  const evaluateOnce = useCallback(
    async (targetAst: FilterNode, targetForm: DryRunFormDraft) => {
      const { controller, isLatest } = beginRequest(Boolean(requestServerExplain))
      if (!requestServerExplain || !controller) {
        const localTree = explainFilterAstLocal(targetAst, buildEvalInput(targetForm))
        setState({
          explainResult: localTree,
          sourceLabel: '本地预演',
          errorInfo: null,
          isRunning: false,
        })
        onExplainResult?.(localTree)
        return
      }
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
    [beginRequest, onExplainResult, requestServerExplain],
  )

  useEffect(() => {
    if (!ast) {
      beginRequest(false)
      setState(INITIAL_DRY_RUN_STATE)
      onExplainResult?.(null)
      return
    }
    void evaluateOnce(ast, form)
    return cancelActive
  }, [ast, beginRequest, cancelActive, evaluateOnce, form, onExplainResult])

  const runNow = (): void => {
    if (ast) void evaluateOnce(ast, form)
  }
  return { ...state, runNow }
}

function DryRunVerdictCard(props: {
  readonly explainResult: FilterExplainNode | null
  readonly sourceLabel: 'RPC filters.explain' | '本地预演'
  readonly errorInfo: DryRunErrorInfo | null
  readonly hasValidAst: boolean
}): JSX.Element | null {
  if (!props.hasValidAst) {
    return (
      <div className="p-2.5 text-xs rounded border border-[var(--studio-warn-border)] bg-[var(--studio-warn-soft)] text-[var(--studio-warn)]">
        左侧规则包含未填完的草稿行，补全后将自动实时演练。
      </div>
    )
  }
  if (props.errorInfo) {
    return (
      <div
        role="alert"
        data-testid="dry-run-error-banner"
        className="p-2.5 text-xs rounded border border-[var(--studio-danger-border)] bg-[var(--studio-danger-soft)] text-[var(--studio-danger)] space-y-1"
      >
        <div className="flex items-center gap-1.5 font-semibold">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>规则校验错误{props.errorInfo.code ? ` (${props.errorInfo.code})` : ''}</span>
        </div>
        <div className="studio-mono text-[11px] break-all">{props.errorInfo.message}</div>
      </div>
    )
  }
  if (!props.explainResult) return null
  return (
    <div className="space-y-2 pt-2 studio-hairline-t">
      <div className="flex items-center justify-between">
        <span
          data-testid="dry-run-verdict"
          className={`inline-flex items-center gap-1.5 text-xs font-semibold ${
            props.explainResult.matched ? 'text-[var(--studio-ok)]' : 'text-[var(--studio-danger)]'
          }`}
        >
          {props.explainResult.matched ? '放行 (MATCHED)' : '拦截 (UNMATCHED)'}
        </span>
        <span className="text-[11px] text-[var(--studio-ink-muted)] studio-mono">
          {props.sourceLabel}
        </span>
      </div>
      <div className="border border-[var(--studio-hairline)] rounded px-2.5 py-1 bg-[var(--studio-surface)]">
        <ExplainTraceItem node={props.explainResult} depth={0} />
      </div>
    </div>
  )
}

/**
 * Interactive Filter Dry-Run simulation panel executing `filters.explain` (with strictly
 * gated 503/network-only local fallback and monotonic abortable race control) and
 * displaying per-node matched/unmatched/short-circuited traces.
 *
 * @param props - Validated filter AST, optional server explain delegate, and result listener.
 * @returns Dry-Run sidebar panel.
 */
export function DryRunPanel(props: DryRunPanelProps): JSX.Element {
  const [form, setForm] = useState<DryRunFormDraft>(GROUP_MESSAGE_PRESET_FORM)
  const { explainResult, sourceLabel, errorInfo, isRunning, runNow } = useDryRunEvaluator(
    props.ast,
    form,
    props.onExplainResult,
    props.requestServerExplain,
  )

  return (
    <aside aria-label="Dry-Run 模拟演练面板" className="space-y-3">
      <div className="flex items-center justify-between pb-2 studio-hairline-b">
        <div>
          <h2 className="text-sm font-medium">Dry-Run 沙箱演练</h2>
          <p className="text-[11px] text-[var(--studio-ink-muted)]">
            {isRunning ? '正在执行远端演练…' : '逐节点验证命中轨迹与空值防穿透'}
          </p>
        </div>
        <button
          type="button"
          disabled={!props.ast}
          onClick={runNow}
          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded border border-[var(--studio-hairline-strong)] hover:bg-[var(--studio-surface-hover)] disabled:opacity-50 cursor-pointer"
        >
          <Play className="w-3 h-3" />
          运行演练
        </button>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {DRY_RUN_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            onClick={() => setForm(preset.form)}
            className="px-2 py-1 text-[11px] rounded border border-[var(--studio-hairline)] bg-[var(--studio-surface)] hover:bg-[var(--studio-surface-hover)] cursor-pointer"
          >
            {preset.label}
          </button>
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
