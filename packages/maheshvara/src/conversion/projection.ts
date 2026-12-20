/**
 * Request projection (`request_field` & `cache_intents`), `model_controls`
 * (`modelPolicy` with `normalize`/`steps`/`checks`/`renderChecks`),
 * `continuation_recovery`, and `provider_signature` helpers.
 */

import {
  type CoreNode,
  type CoreRequest,
  Direction,
  type IssueCode,
  type Limits,
  NodeKind,
  validateReasoningIntent,
} from '../core/index.ts'
import type { DslCompiler } from '../dsl/index.ts'
import { type JsonValue, parseJsonPointer } from '../value/index.ts'
import {
  type CompiledControlStep,
  compileControlSteps,
  executeControlSteps,
} from './core-controls.ts'
import {
  type CacheProjectionConfig,
  type ConversionContext,
  type ConversionDispositionOptions,
  ConversionMode,
  ConversionPhase,
  type CoreDocument,
  type ProtocolModelPolicy,
  type ProtocolRecoveryDisposition,
  type RequestFieldProjectionEntry,
  type RequestProjectionOptions,
  reportConversionDisposition,
} from './types.ts'

const DEFAULT_MODEL_POLICY_BASE_PATH = '/mapping/modelPolicy'
const PARAMETERS_POINTER_SEGMENT = 'parameters'
const PARAMETER_POINTER_DEPTH = 2
const CACHE_BREAKPOINT_KIND = 'breakpoint'
const RESOURCES_POINTER = '/resources'
const THOUGHT_SIGNATURE_ATTRIBUTE = 'thoughtSignature'
const DISPOSITION_DEFAULT = 'default'
const DISPOSITION_EMIT = 'emit'
const DISPOSITION_DEGRADE = 'degrade'
const DISPOSITION_REJECT = 'reject'
const DISPOSITION_PRESERVE = 'preserve'
const DISPOSITION_RECOVER = 'recover'

/** Compiled `modelPolicy` separating normalize, main steps, checks, and render checks. */
export interface CompiledModelPolicy {
  readonly normalize: readonly CompiledControlStep[]
  readonly steps: readonly CompiledControlStep[]
  readonly checks: readonly CompiledControlStep[]
  readonly renderChecks: readonly CompiledControlStep[]
}

/** Compile a {@link ProtocolModelPolicy} against a shared {@link DslCompiler}. */
export function compileModelPolicy(
  policy: ProtocolModelPolicy,
  compiler: DslCompiler,
  basePath = DEFAULT_MODEL_POLICY_BASE_PATH,
): CompiledModelPolicy {
  return {
    normalize: compileControlSteps(policy.normalize ?? [], {
      phase: ConversionPhase.REQUEST,
      compiler,
      basePath: `${basePath}/normalize`,
    }),
    steps: compileControlSteps(policy.steps ?? [], {
      phase: ConversionPhase.REQUEST,
      compiler,
      basePath: `${basePath}/steps`,
    }),
    checks: compileControlSteps(policy.checks ?? [], {
      phase: ConversionPhase.REQUEST,
      compiler,
      basePath: `${basePath}/checks`,
    }),
    renderChecks: compileControlSteps(policy.renderChecks ?? [], {
      phase: ConversionPhase.REQUEST,
      compiler,
      basePath: `${basePath}/renderChecks`,
    }),
  }
}

/**
 * Apply a compiled model policy to a mutable {@link CoreRequest}:
 * 1. `normalize` steps
 * 2. `steps` (main parameter/reasoning projection)
 * 3. `checks` (deferred post-rule validation)
 * 4. `renderChecks` (final wire readiness checks)
 */
export function applyModelPolicy(
  compiled: CompiledModelPolicy,
  request: CoreRequest,
  options: ConversionDispositionOptions & {
    readonly compiler: DslCompiler
    readonly limits?: Limits
  },
): boolean {
  const executionOptions = {
    phase: ConversionPhase.REQUEST,
    mode: options.mode,
    ruleId: options.ruleId,
    policyHash: options.policyHash,
    route: options.route,
    compiler: options.compiler,
    limits: options.limits,
    sink: options.sink,
  }
  let hasChanges = false
  const runPhaseSteps = (phaseSteps: readonly CompiledControlStep[]): void => {
    if (phaseSteps.length === 0) {
      return
    }
    const stepResult = executeControlSteps(phaseSteps, request, executionOptions)
    hasChanges = hasChanges || stepResult.hasChanges
  }

  runPhaseSteps(compiled.normalize)
  runPhaseSteps(compiled.steps)
  if (request.reasoning !== undefined) {
    validateReasoningIntent(request.reasoning)
  }
  runPhaseSteps(compiled.checks)
  runPhaseSteps(compiled.renderChecks)
  return hasChanges
}

/** Apply `request_projection` (`request_field` and `cache_intents`) dispositions to a request. */
export function applyRequestProjection(
  projection: RequestProjectionOptions,
  request: CoreRequest,
  options: ConversionDispositionOptions,
): boolean {
  const core = projection.core
  if (!core) {
    return false
  }
  let hasChanges = false
  if (core.fields !== undefined) {
    for (const field of core.fields) {
      const hasFieldChange = applyRequestFieldDisposition(field, request, options)
      hasChanges = hasChanges || hasFieldChange
    }
  }
  if (core.cache !== undefined) {
    const hasCacheChange = applyCacheProjection(core.cache, request, options)
    hasChanges = hasChanges || hasCacheChange
  }
  return hasChanges
}

function applyRequestFieldDisposition(
  field: RequestFieldProjectionEntry,
  request: CoreRequest,
  options: ConversionDispositionOptions,
): boolean {
  const tokens = parseJsonPointer(field.path)
  if (
    tokens.length !== PARAMETER_POINTER_DEPTH ||
    tokens[0] !== PARAMETERS_POINTER_SEGMENT ||
    tokens[1] === undefined
  ) {
    return false
  }
  const paramName = tokens[1]
  const current = request.parameters?.[paramName]
  if (current === undefined) {
    if (field.disposition === DISPOSITION_DEFAULT && field.defaultValue !== undefined) {
      request.parameters = { ...(request.parameters ?? {}), [paramName]: field.defaultValue }
      return true
    }
    return false
  }
  if (field.disposition === DISPOSITION_EMIT || field.disposition === DISPOSITION_DEFAULT) {
    return false
  }
  const reason = field.reason ?? `parameter "${paramName}" is not supported by target`
  const isRejected =
    field.disposition === DISPOSITION_REJECT ||
    (field.disposition === DISPOSITION_DEGRADE && options.mode === ConversionMode.STRICT)
  if (isRejected) {
    reportConversionDisposition({
      isRejected: true,
      code: field.diagnostic?.code as IssueCode | undefined,
      path: field.path,
      reason,
      direction: Direction.ENCODE_REQUEST,
      phase: ConversionPhase.REQUEST,
      options,
    })
  }
  const nextParams = { ...(request.parameters ?? {}) }
  delete nextParams[paramName]
  request.parameters = Object.keys(nextParams).length > 0 ? nextParams : undefined
  if (field.disposition === DISPOSITION_DEGRADE) {
    reportConversionDisposition({
      isRejected: false,
      path: field.path,
      reason,
      direction: Direction.ENCODE_REQUEST,
      phase: ConversionPhase.REQUEST,
      options,
    })
  }
  return true
}

function applyCacheProjection(
  cache: CacheProjectionConfig,
  request: CoreRequest,
  options: ConversionDispositionOptions,
): boolean {
  const supported = cache.supportedKinds ? new Set(cache.supportedKinds) : undefined
  let hasChanges = false
  let breakpoints = 0

  const filterIntents = <T extends { kind: string }>(
    items: readonly T[] | undefined,
    path: string,
  ): T[] | undefined => {
    if (!items || items.length === 0) {
      return items as T[] | undefined
    }
    const kept: T[] = []
    for (const intent of items) {
      const isSupportedKind = supported === undefined || supported.has(intent.kind)
      const isWithinLimit =
        intent.kind !== CACHE_BREAKPOINT_KIND ||
        cache.maxBreakpoints === undefined ||
        breakpoints < cache.maxBreakpoints
      if (isSupportedKind && isWithinLimit) {
        if (intent.kind === CACHE_BREAKPOINT_KIND) {
          breakpoints++
        }
        kept.push(intent)
        continue
      }
      hasChanges = true
      const reason = cache.reason ?? `cache intent "${intent.kind}" cannot be represented on target`
      const isRejected =
        cache.unsupportedDisposition === DISPOSITION_REJECT ||
        (cache.unsupportedDisposition === DISPOSITION_DEGRADE &&
          options.mode === ConversionMode.STRICT)
      if (isRejected || cache.unsupportedDisposition === DISPOSITION_DEGRADE) {
        reportConversionDisposition({
          isRejected,
          path,
          reason,
          direction: Direction.ENCODE_REQUEST,
          phase: ConversionPhase.REQUEST,
          options,
        })
      }
    }
    return kept.length > 0 ? kept : undefined
  }

  request.cache = filterIntents(request.cache, '/cache')
  if (request.tools) {
    request.tools = request.tools.map((tool, index) => ({
      ...tool,
      cache: filterIntents(tool.cache, `/tools/${index}/cache`),
    }))
  }
  const visitNodes = (nodes: CoreNode[] | undefined, basePath: string): void => {
    if (!nodes) {
      return
    }
    for (let index = 0; index < nodes.length; index++) {
      const node = nodes[index]
      if (node === undefined) {
        continue
      }
      node.cache = filterIntents(node.cache, `${basePath}/${index}/cache`)
      visitNodes(node.children, `${basePath}/${index}/children`)
    }
  }
  visitNodes(request.content, '/content')
  return hasChanges
}

/**
 * Apply `continuation_recovery` disposition to protected resources in a core
 * document when host-authenticated continuation recovery evidence is consulted.
 */
export function applyContinuationRecovery(
  recovery: ProtocolRecoveryDisposition,
  document: CoreDocument,
  phase: ConversionPhase,
  options: ConversionDispositionOptions,
): boolean {
  if (phase !== ConversionPhase.REQUEST) {
    return false
  }
  const request = document as CoreRequest
  if (
    !request.resources ||
    request.resources.length === 0 ||
    recovery.disposition === DISPOSITION_PRESERVE ||
    recovery.disposition === DISPOSITION_RECOVER
  ) {
    return false
  }
  let hasChanges = false
  const kept = request.resources.filter((resource) => {
    if (recovery.kind && resource.kind !== recovery.kind) {
      return true
    }
    const reason = recovery.reason ?? `protected resource "${resource.kind}" requires recovery`
    reportConversionDisposition({
      isRejected:
        recovery.disposition === DISPOSITION_REJECT || options.mode === ConversionMode.STRICT,
      path: recovery.path ?? RESOURCES_POINTER,
      reason,
      direction: Direction.ENCODE_REQUEST,
      phase,
      options,
    })
    hasChanges = true
    return false
  })
  if (hasChanges) {
    request.resources = kept.length > 0 ? kept : undefined
  }
  return hasChanges
}

/** Attach a verified provider signature value to matching `tool_call` nodes in a request. */
export function applyProviderSignature(
  request: CoreRequest,
  signatureValue: JsonValue,
  targetFamily: string,
  route: ConversionContext,
): boolean {
  if (route.target.family !== targetFamily) {
    return false
  }
  let hasChanges = false
  const visitNodes = (nodes: CoreNode[] | undefined): void => {
    if (!nodes) {
      return
    }
    for (const node of nodes) {
      if (
        node.kind === NodeKind.TOOL_CALL &&
        node.attributes?.[THOUGHT_SIGNATURE_ATTRIBUTE] === undefined
      ) {
        node.attributes = {
          ...(node.attributes ?? {}),
          [THOUGHT_SIGNATURE_ATTRIBUTE]: signatureValue,
        }
        hasChanges = true
      }
      visitNodes(node.children)
    }
  }
  visitNodes(request.content)
  return hasChanges
}
