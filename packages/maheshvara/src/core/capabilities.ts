/**
 * Reasoning intent validation and automatic structural cache-breakpoint synthesis
 * matching Go `capability.go` (`ValidateReasoningIntent`, `SynthesizeCacheBreakpoints`).
 */

import { decodeInt64Value, type JsonValue, parseRawJsonValue } from '../value/index.ts'
import {
  createProtocolIssue,
  type DiagnosticSink,
  Direction,
  EMPTY_IDENTITY,
  type Identity,
  IssueCode,
  ProtocolError,
  Severity,
} from './diagnostics.ts'
import {
  type CacheIntent,
  CacheIntentKind,
  type CoreNode,
  type CoreRequest,
  NodeKind,
  type ReasoningIntent,
} from './types.ts'
import {
  isJsonStringEqual,
  isNonNullJsonValue,
  isPresentJsonValue,
  tryDecodeString,
} from './value-codec.ts'

/** Maximum number of cache breakpoints permitted by the structural cache hierarchy. */
export const MAX_CACHE_BREAKPOINTS = 4

const EPHEMERAL_POLICY_RAW = '{"type":"ephemeral"}'
const EPHEMERAL_POLICY_VALUE: JsonValue = parseRawJsonValue(EPHEMERAL_POLICY_RAW)

const MIN_REASONING_BUDGET = -1n
const HISTORY_RETENTION_ALL = 'all'
const THINKING_MODE_ENABLED = 'enabled'
const THINKING_MODE_DISABLED = 'disabled'
const THINKING_MODE_AUTO = 'auto'
const EFFORT_LEVEL_NONE = 'none'
const EFFORT_SCOPE_REASONING = 'reasoning'
const SYSTEM_ROLE = 'system'
const CACHE_LOCATION_TOOL = 'tool'
const CACHE_LOCATION_BLOCK = 'block'
const CACHE_PATH = '/cache'
const STAGE_SYNTHESIS = 'synthesis'
const STAGE_REQUEST_VALIDATION = 'request.validation'

const REASONING_HISTORY_RETENTION_PATH = '/reasoning/historyRetention'
const REASONING_MODE_PATH = '/reasoning/mode'
const REASONING_EFFORT_PATH = '/reasoning/effort'
const REASONING_EFFORT_SCOPE_PATH = '/reasoning/effortScope'
const REASONING_BUDGET_PATH = '/reasoning/budget'
const REASONING_INTERLEAVED_PATH = '/reasoning/interleaved'
const REASONING_SUMMARY_PATH = '/reasoning/summary'

const VALID_THINKING_MODES = new Set([
  '',
  THINKING_MODE_ENABLED,
  THINKING_MODE_DISABLED,
  THINKING_MODE_AUTO,
  'between_tools',
])
const VALID_EFFORT_LEVELS = new Set([
  EFFORT_LEVEL_NONE,
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])
const VALID_EFFORT_SCOPES = new Set([EFFORT_SCOPE_REASONING, 'generation'])
const VALID_SUMMARY_PREFERENCES = new Set([
  'auto',
  'concise',
  'detailed',
  'summarized',
  'omitted',
  'updates',
])

/** Options controlling cache-breakpoint synthesis diagnostics. */
export interface CacheSynthesisOptions {
  protocol?: Identity
  diagnostics?: DiagnosticSink
}

/**
 * Validate a {@link ReasoningIntent} using exact Go `ValidateReasoningIntent` rules.
 * Throws a {@link ProtocolError} with `invalid_input` on any conflicting control.
 */
export function validateReasoningIntent(intent: ReasoningIntent | undefined): void {
  if (intent === undefined) {
    return
  }
  if (
    isPresentJsonValue(intent.historyRetention) &&
    !isJsonStringEqual(intent.historyRetention, HISTORY_RETENTION_ALL)
  ) {
    throw createReasoningValidationError(
      REASONING_HISTORY_RETENTION_PATH,
      'history retention must be all when present',
    )
  }
  const mode = intent.mode ?? ''
  if (!VALID_THINKING_MODES.has(mode)) {
    throw createReasoningValidationError(REASONING_MODE_PATH, 'unknown thinking mode')
  }
  const effortText = parseReasoningEffort(intent)
  const budgetValue = parseReasoningBudget(intent.budget)
  const hasBudget = budgetValue !== null

  if (
    hasBudget &&
    ((mode === THINKING_MODE_DISABLED && budgetValue !== 0n) ||
      (mode === THINKING_MODE_AUTO && budgetValue !== MIN_REASONING_BUDGET))
  ) {
    throw createReasoningValidationError(
      REASONING_BUDGET_PATH,
      'budget conflicts with thinking mode',
    )
  }
  if (
    effortText !== '' &&
    intent.effortScope === EFFORT_SCOPE_REASONING &&
    mode === THINKING_MODE_DISABLED &&
    effortText !== EFFORT_LEVEL_NONE
  ) {
    throw createReasoningValidationError(
      REASONING_EFFORT_PATH,
      'reasoning effort conflicts with disabled mode',
    )
  }
  if (hasBudget && mode === THINKING_MODE_ENABLED && budgetValue <= 0n) {
    throw createReasoningValidationError(
      REASONING_BUDGET_PATH,
      'enabled thinking requires a positive budget',
    )
  }
  if (intent.interleaved && (mode !== THINKING_MODE_ENABLED || !hasBudget || budgetValue <= 0n)) {
    throw createReasoningValidationError(
      REASONING_INTERLEAVED_PATH,
      'interleaved thinking requires manual thinking with a positive budget',
    )
  }
  validateReasoningSummary(intent.summary)
}

function parseReasoningEffort(intent: ReasoningIntent): string {
  if (!isNonNullJsonValue(intent.effort)) {
    return ''
  }
  const effortText = tryDecodeString(intent.effort)
  if (effortText === null || !VALID_EFFORT_LEVELS.has(effortText)) {
    throw createReasoningValidationError(REASONING_EFFORT_PATH, 'unknown or non-string effort')
  }
  if (intent.effortScope === undefined || !VALID_EFFORT_SCOPES.has(intent.effortScope)) {
    throw createReasoningValidationError(
      REASONING_EFFORT_SCOPE_PATH,
      'effort requires its reasoning or generation scope',
    )
  }
  return effortText
}

function parseReasoningBudget(budget: JsonValue | undefined): bigint | null {
  if (!isNonNullJsonValue(budget)) {
    return null
  }
  let budgetValue: bigint
  try {
    budgetValue = decodeInt64Value(budget)
  } catch {
    throw createReasoningValidationError(
      REASONING_BUDGET_PATH,
      'budget must be an integer >= -1 without overflow',
    )
  }
  if (budgetValue < MIN_REASONING_BUDGET) {
    throw createReasoningValidationError(
      REASONING_BUDGET_PATH,
      'budget must be an integer >= -1 without overflow',
    )
  }
  return budgetValue
}

function validateReasoningSummary(summary: JsonValue | undefined): void {
  if (!isNonNullJsonValue(summary)) {
    return
  }
  const summaryText = tryDecodeString(summary)
  if (summaryText === null || !VALID_SUMMARY_PREFERENCES.has(summaryText)) {
    throw createReasoningValidationError(
      REASONING_SUMMARY_PATH,
      'unknown or non-string summary preference',
    )
  }
}

/**
 * Automatically inject `{"type":"ephemeral"}` cache breakpoints into a decoded
 * {@link CoreRequest} when `hasBreakpointCapability` is true and existing markers
 * leave room under {@link MAX_CACHE_BREAKPOINTS} (4).
 *
 * Hierarchy order:
 * 1. Last tool in `request.tools` (`location: 'tool'`)
 * 2. Last cacheable non-reasoning child of the last `system` message (`location: 'block'`)
 * 3. Last cacheable non-reasoning child of the tail message (`location: 'block'`)
 *
 * Existing markers are never modified; when more than 4 already exist, emits a
 * warning diagnostic and returns `0`.
 */
export function synthesizeCacheBreakpoints(
  request: CoreRequest | undefined,
  hasBreakpointCapability: boolean,
  options: CacheSynthesisOptions = {},
): number {
  if (request === undefined || !hasBreakpointCapability) {
    return 0
  }
  const existing = countRequestCacheBreakpoints(request)
  if (existing >= MAX_CACHE_BREAKPOINTS) {
    if (existing > MAX_CACHE_BREAKPOINTS) {
      options.diagnostics?.add(
        createProtocolIssue(
          IssueCode.UNSUPPORTED_CAPABILITY,
          CACHE_PATH,
          'caller supplied more cache breakpoints than the provider accepts',
          {
            severity: Severity.WARNING,
            protocol: options.protocol ?? EMPTY_IDENTITY,
            direction: Direction.ENCODE_REQUEST,
            stage: STAGE_SYNTHESIS,
            suggestion:
              "Reduce the caller's own breakpoints; synthesis never edits a marker it did not place.",
          },
        ),
      )
    }
    return 0
  }
  const candidates: Array<{
    target: { cache?: CacheIntent[] } | null | undefined
    location: string
  }> = [
    {
      target:
        request.tools !== undefined && request.tools.length > 0
          ? request.tools[request.tools.length - 1]
          : undefined,
      location: CACHE_LOCATION_TOOL,
    },
    { target: findAnchorNode(request.content, true), location: CACHE_LOCATION_BLOCK },
    { target: findAnchorNode(request.content, false), location: CACHE_LOCATION_BLOCK },
  ]

  let remainingBudget = MAX_CACHE_BREAKPOINTS - existing
  let injected = 0
  for (const candidate of candidates) {
    if (remainingBudget <= 0) {
      break
    }
    if (attachCacheBreakpoint(candidate.target, candidate.location)) {
      remainingBudget -= 1
      injected += 1
    }
  }
  return injected
}

function attachCacheBreakpoint(
  target: { cache?: CacheIntent[] } | null | undefined,
  location: string,
): boolean {
  if (target === null || target === undefined) {
    return false
  }
  if (target.cache !== undefined && target.cache.length > 0) {
    return false
  }
  target.cache = [
    {
      kind: CacheIntentKind.BREAKPOINT,
      location,
      value: EPHEMERAL_POLICY_VALUE,
    },
  ]
  return true
}

function findAnchorNode(nodes: CoreNode[], isSystem: boolean): CoreNode | null {
  const index = isSystem ? findLastSystemIndex(nodes) : nodes.length - 1
  if (index < 0) {
    return null
  }
  const node = nodes[index]
  if (node === undefined) {
    return null
  }
  const children = node.children
  if (children !== undefined) {
    for (let childIndex = children.length - 1; childIndex >= 0; childIndex -= 1) {
      const child = children[childIndex]
      if (child !== undefined && isCacheableBlock(child)) {
        return child
      }
    }
  }
  if (node.kind === NodeKind.MESSAGE) {
    return null
  }
  return node
}

function findLastSystemIndex(nodes: readonly CoreNode[]): number {
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index]
    if (
      node !== undefined &&
      node.kind === NodeKind.MESSAGE &&
      tryDecodeString(node.role) === SYSTEM_ROLE
    ) {
      return index
    }
  }
  return -1
}

function isCacheableBlock(node: CoreNode): boolean {
  return node.kind !== NodeKind.REASONING
}

function countRequestCacheBreakpoints(request: CoreRequest): number {
  let count = request.cache?.length ?? 0
  if (request.tools !== undefined) {
    for (const tool of request.tools) {
      count += tool.cache?.length ?? 0
    }
  }
  count += countNodeCacheIntents(request.content)
  return count
}

function countNodeCacheIntents(nodes: readonly CoreNode[] | undefined): number {
  if (nodes === undefined) {
    return 0
  }
  let count = 0
  for (const node of nodes) {
    count += node.cache?.length ?? 0
    count += countNodeCacheIntents(node.children)
    count += countNodeCacheIntents(node.reasoningContent)
  }
  return count
}

function createReasoningValidationError(path: string, reason: string): ProtocolError {
  return new ProtocolError([
    createProtocolIssue(IssueCode.INVALID_INPUT, path, reason, {
      stage: STAGE_REQUEST_VALIDATION,
      suggestion: `correct the request controls or declared ${path} rule`,
    }),
  ])
}
