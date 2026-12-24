import { AlertTriangle, Play } from 'lucide-react'
import { type JSX, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { extractErrorMessage, STUDIO_TONE_CLASSES } from '../lib/display-labels.ts'
import { explainFilterAstLocal } from '../lib/filter-explain-local.ts'
import {
  collectFilterAstMetadata,
  describeExplainNode,
  type FilterEvalInput,
  type FilterExplainNode,
  type FilterField,
  type FilterNode,
  getFilterFieldSpec,
  getFilterOperatorLabel,
} from '../lib/filter-model.ts'
import { useSimulatorDraftController } from '../lib/filter-simulator-adapters.ts'
import { type ControlPlaneRpcClient, RpcClientError } from '../lib/rpc-client.ts'
import { AdapterSimulatorFields } from './filter/AdapterSimulatorFields.tsx'
import { LunarDiamondDot, type LunarTone, StudioButton } from './ui/index.ts'

const TRACE_INDENT_PX = 12
const TRACE_DOT_SIZE_PX = 5
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503
const ERROR_CODE_SERVICE_UNAVAILABLE = 'KERNEL_SERVICE_UNAVAILABLE'
const ERROR_CODE_NETWORK_FAILURE = 'WEBUI_NETWORK_ERROR'
const SOURCE_LABEL_REMOTE = '服务端校验'
const SOURCE_LABEL_LOCAL = '本地测试'
const DEFAULT_EXPLAIN_ERROR_MESSAGE = '规则测试执行失败'
const RUNNING_DRY_RUN_HINT = '正在测试…'
const DEFAULT_DRY_RUN_HINT = '基于当前已装载适配器构造样本，验证规则命中路径'
const VERDICT_ALERT_BASE_CLASS = 'p-2.5 text-xs rounded-[var(--studio-radius-sm)] border'

type TraceVisualStatus = 'matched' | 'unmatched' | 'skipped'

const TRACE_STATUS_META: Readonly<
  Record<TraceVisualStatus, { readonly dotTone: LunarTone; readonly textClass: string }>
> = {
  matched: { dotTone: 'ok', textClass: 'text-[var(--studio-ok)]' },
  unmatched: { dotTone: 'danger', textClass: 'text-[var(--studio-danger)]' },
  skipped: { dotTone: 'idle', textClass: 'text-[var(--studio-ink-muted)]' },
}

interface DryRunErrorInfo {
  readonly code: string | null
  readonly httpStatus: number | null
  readonly message: string
}

/** Props accepted by `DryRunPanel`. */
export interface DryRunPanelProps {
  /** Validated `FilterNode` AST to evaluate, or `null` when empty or incomplete. */
  readonly ast: FilterNode | null
  /** Optional RPC client powering dynamic mounted-adapter discovery. */
  readonly rpcClient?: ControlPlaneRpcClient
  /** Optional set of rule-referenced fields forwarded from the editor tree. */
  readonly referencedFields?: ReadonlySet<FilterField>
  /** Optional positive `platform` values extracted from the active rule AST. */
  readonly preferredPlatforms?: readonly string[]
  /** Optional callback forwarding the latest `FilterEvalInput` to the Venn diagram. */
  readonly onSampleInputChange?: (evalInput: FilterEvalInput | null) => void
  /** Optional callback forwarding the latest `FilterExplainNode` tree to `RuleBuilder`. */
  readonly onExplainResult?: (explainNode: FilterExplainNode | null) => void
  /** Optional server RPC delegate (`filters.explain`); falls back locally ONLY on network/503 errors. */
  readonly requestServerExplain?: (
    ast: FilterNode,
    evalInput: FilterEvalInput,
    signal?: AbortSignal,
  ) => Promise<FilterExplainNode>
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

type ResolveDryRunOutcome =
  | {
      readonly kind: 'ok'
      readonly tree: FilterExplainNode
      readonly source: typeof SOURCE_LABEL_REMOTE | typeof SOURCE_LABEL_LOCAL
    }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'error'; readonly error: DryRunErrorInfo }

async function resolveDryRunTree(
  ast: FilterNode,
  evalInput: FilterEvalInput,
  requestServerExplain: (
    ast: FilterNode,
    evalInput: FilterEvalInput,
    signal?: AbortSignal,
  ) => Promise<FilterExplainNode>,
  signal: AbortSignal,
): Promise<ResolveDryRunOutcome> {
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
  evalInput: FilterEvalInput,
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
    async (targetAst: FilterNode, targetInput: FilterEvalInput) => {
      if (!requestServerExplain) {
        invalidatePendingRequests()
        const localTree = explainFilterAstLocal(targetAst, targetInput)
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
        targetInput,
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
    void evaluateOnce(ast, evalInput)
    return cancelActive
  }, [ast, cancelActive, evalInput, evaluateOnce, invalidatePendingRequests, onExplainResult])

  const runDryRun = (): void => {
    if (ast) void evaluateOnce(ast, evalInput)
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
      <div className={`${VERDICT_ALERT_BASE_CLASS} ${STUDIO_TONE_CLASSES.ok}`}>
        当前未设置限制条件（默认全量放行），或仍有未填写完整的草稿条件。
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
 * Interactive rule hit-test panel deriving platform options, valid scenes, and labeled inputs
 * dynamically from mounted adapters and evaluating candidate events against the active rule AST.
 *
 * @param props - Validated filter AST, optional RPC client, and result listeners.
 * @returns Dynamic adapter-driven rule hit-test panel.
 */
export function DryRunPanel(props: DryRunPanelProps): JSX.Element {
  const { ast, rpcClient, referencedFields, preferredPlatforms, onSampleInputChange } = props

  const derivedMeta = useMemo(() => collectFilterAstMetadata(ast), [ast])
  const effectiveReferencedFields = referencedFields ?? derivedMeta.fields
  const effectivePreferredPlatforms = preferredPlatforms ?? derivedMeta.platforms
  const { draft, setDraft, evalInput, context } = useSimulatorDraftController({
    rpcClient,
    preferredPlatforms: effectivePreferredPlatforms,
    referencedFields: effectiveReferencedFields,
    onSampleInputChange,
  })

  const { explainResult, sourceLabel, errorInfo, isRunning, runDryRun } = useDryRunEvaluator(
    ast,
    evalInput,
    props.onExplainResult,
    props.requestServerExplain,
  )

  return (
    <aside aria-label="规则命中测试面板" className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[11px] text-[var(--studio-ink-muted)]">
          {isRunning ? RUNNING_DRY_RUN_HINT : DEFAULT_DRY_RUN_HINT}
        </p>
        <StudioButton variant="secondary" size="xs" icon={Play} disabled={!ast} onClick={runDryRun}>
          运行测试
        </StudioButton>
      </div>
      <AdapterSimulatorFields
        draft={draft}
        onChangeDraft={setDraft}
        profiles={context.platforms}
        bots={context.bots}
        recentChannels={context.recentChannels}
        referencedFields={effectiveReferencedFields}
      />
      <DryRunVerdictCard
        explainResult={explainResult}
        sourceLabel={sourceLabel}
        errorInfo={errorInfo}
        hasValidAst={ast !== null}
      />
    </aside>
  )
}
