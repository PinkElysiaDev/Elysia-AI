/**
 * CoreControls compiler and executor matching Go `core_controls.go`:
 * supports `diagnostic`, `omit`, `auxiliary`, `set`, `each`
 * (`node`/`tool`/`tool_result`/`metadata`/`usage`/`error`), `stop`, and
 * all 7 `layout` operations via `layouts.ts`.
 */

import {
  type CoreEvent,
  type CoreNode,
  type CoreRequest,
  type CoreResponse,
  type CoreTool,
  type CoreUsage,
  DEFAULT_LIMITS,
  type DiagnosticSink,
  encodeCoreNodeToValue,
  encodeCoreUsageRaw,
  IssueCode,
  type Limits,
  NodeKind,
  type ProtocolIssue,
  parseCoreUsageFromValue,
  type ReasoningForm,
  type ReasoningIntent,
  type ResponseMetadata,
  Severity,
} from '../core/index.ts'
import {
  createCompilerScope,
  type DslCompiler,
  type DslExpression,
  DslPermission,
  EMPTY_REGION_ORIGIN,
  type ExpressionBindingMeta,
  lowerCompiledExprToVmProgram,
  type RuntimeMetadataView,
  type VmProgram,
  VmRuntime,
} from '../dsl/index.ts'
import {
  decodeStringValue,
  encodeCanonicalObject,
  encodeStringValue,
  isAbsentValue,
  isNullValue,
  isObjectValue,
  type JsonObject,
  type JsonValue,
  NULL_VALUE,
  parseJsonPointer,
  parseRawJsonValue,
  readJsonObject,
  renderJsonOutput,
  TRUE_VALUE,
} from '../value/index.ts'
import { applyContentLayout, type LayoutEvalHooks } from './layouts.ts'
import {
  CONVERSION_STAGE_DEFAULT,
  ControlEachSelect,
  type ConversionContext,
  ConversionFidelity,
  ConversionMode,
  ConversionPhase,
  type CoreDocument,
  createConversionError,
  encodeCoreDocumentToValue,
  encodeResponseMetadataToValue,
  type ProtocolContentLayout,
  type ProtocolControlDiagnostic,
  type ProtocolControlStep,
  ROOT_JSON_POINTER,
  resolveConversionDirection,
} from './types.ts'

const DEFAULT_CONTROL_BASE_PATH = '/steps'
const DEFAULT_DIAGNOSTIC_REASON = 'conversion diagnostic'
const STORAGE_ONLY_OUTPUT_LIMIT_PATH = '/outputLimitDefault'
const WIRE_ERROR_FIELD_PREFIX = 'wire:'
const INITIAL_COMPILE_DEPTH = 1

const CORE_TYPE_BY_PHASE: Readonly<Record<string, string>> = {
  [ConversionPhase.REQUEST]: 'Request',
  [ConversionPhase.RESPONSE]: 'Response',
  [ConversionPhase.EVENT]: 'Event',
}

const VALID_EACH_SELECTS: ReadonlySet<string> = new Set([
  ControlEachSelect.NODE,
  ControlEachSelect.TOOL,
  ControlEachSelect.TOOL_RESULT,
  ControlEachSelect.METADATA,
  ControlEachSelect.USAGE,
  ControlEachSelect.ERROR,
])

const ALLOWED_TOOL_OPTIONS: ReadonlySet<string> = new Set([
  'strict',
  'strictDefault',
  'eager_input_streaming',
])

const ALLOWED_ERROR_FIELDS: ReadonlySet<string> = new Set([
  'message',
  'code',
  'param',
  'details',
  'providerType',
])

/** Options passed when compiling a list of {@link ProtocolControlStep} entries. */
export interface CompileControlStepsOptions {
  readonly phase: ConversionPhase
  readonly compiler: DslCompiler
  readonly basePath?: string
  readonly allowFrameUsage?: boolean
}

/** Compiled representation of one {@link ProtocolControlStep}. */
export interface CompiledControlStep {
  readonly source: ProtocolControlStep
  readonly whenProgram: VmProgram | undefined
  readonly diagnosticSourceProgram: VmProgram | undefined
  readonly diagnosticReasonProgram: VmProgram | undefined
  readonly setPrograms: ReadonlyArray<{ readonly path: string; readonly program: VmProgram }>
  readonly each: CompiledControlEach | undefined
  readonly layout: ProtocolContentLayout | undefined
  readonly bindingNames: readonly string[]
}

/** Compiled representation of an `each` selector block. */
export interface CompiledControlEach {
  readonly select: ControlEachSelect
  readonly pathBinding: string | undefined
  readonly steps: readonly CompiledControlStep[]
}

/** Execution context for running compiled control steps on a core document. */
export interface ExecuteControlStepsOptions {
  readonly phase: ConversionPhase
  readonly mode: ConversionMode
  readonly ruleId: string
  readonly policyHash: string
  readonly policyRevision?: string
  readonly evidence?: string
  readonly route: ConversionContext
  readonly compiler: DslCompiler
  readonly limits?: Limits
  readonly sink?: DiagnosticSink
}

/** Outcome returned by executing control steps against a core document. */
export interface ControlExecutionResult {
  readonly hasChanges: boolean
  readonly hasWireChanges: boolean
  readonly shouldOmit: boolean
  readonly shouldStop: boolean
}

/** Compile a list of {@link ProtocolControlStep} declarations using a shared {@link DslCompiler}. */
export function compileControlSteps(
  steps: readonly ProtocolControlStep[],
  options: CompileControlStepsOptions,
): CompiledControlStep[] {
  const coreRoot = CORE_TYPE_BY_PHASE[options.phase] ?? 'Request'
  const basePath = options.basePath ?? DEFAULT_CONTROL_BASE_PATH
  const permissions = options.allowFrameUsage ? DslPermission.CAN_READ_FRAME_USAGE : 0
  return steps.map((step, index) =>
    compileSingleStep(step, `${basePath}/${index}`, {
      compiler: options.compiler,
      coreRoot,
      coreInput: coreRoot,
      permissions,
      bindingNames: [],
      isTopLevel: true,
    }),
  )
}

interface StepCompileEnv {
  readonly compiler: DslCompiler
  readonly coreRoot: string
  readonly coreInput: string
  readonly permissions: number
  readonly bindingNames: readonly string[]
  readonly isTopLevel: boolean
}

function buildBindingMetaMap(names: readonly string[]): Map<string, ExpressionBindingMeta> {
  const bindings = new Map<string, ExpressionBindingMeta>()
  names.forEach((name, slot) => {
    bindings.set(name, {
      slot,
      result: 'any',
      schema: undefined,
      coreType: undefined,
      origin: EMPTY_REGION_ORIGIN,
      reads: { walk: 0, isWhole: false },
    })
  })
  return bindings
}

function makeControlScope(env: StepCompileEnv): ReturnType<typeof createCompilerScope> {
  return createCompilerScope({
    hasInputScope: true,
    coreRoot: env.coreRoot,
    coreInput: env.coreInput,
    permissions: env.permissions,
    bindings: buildBindingMetaMap(env.bindingNames),
    bindingDepth: env.bindingNames.length,
  })
}

function compileExprToProgram(expr: DslExpression, path: string, env: StepCompileEnv): VmProgram {
  const scope = makeControlScope(env)
  const compiled = env.compiler.compile(expr, path, scope, INITIAL_COMPILE_DEPTH)
  return lowerCompiledExprToVmProgram(compiled)
}

function compileSingleStep(
  step: ProtocolControlStep,
  path: string,
  env: StepCompileEnv,
): CompiledControlStep {
  const whenProgram =
    step.when !== undefined ? compileExprToProgram(step.when, `${path}/when`, env) : undefined
  const diagnosticSourceProgram =
    step.diagnostic?.source !== undefined
      ? compileExprToProgram(step.diagnostic.source, `${path}/diagnostic/source`, env)
      : undefined
  const diagnosticReasonProgram =
    step.diagnostic !== undefined
      ? compileExprToProgram(step.diagnostic.reason, `${path}/diagnostic/reason`, env)
      : undefined

  const setPrograms: Array<{ path: string; program: VmProgram }> = []
  if (step.set !== undefined) {
    for (const fieldPath of Object.keys(step.set).sort()) {
      const expr = step.set[fieldPath]
      if (expr !== undefined) {
        setPrograms.push({
          path: fieldPath,
          program: compileExprToProgram(expr, `${path}/set/${fieldPath}`, env),
        })
      }
    }
  }

  let each: CompiledControlEach | undefined
  if (step.each !== undefined) {
    if (!VALID_EACH_SELECTS.has(step.each.select)) {
      throw createConversionError(
        IssueCode.INVALID_INPUT,
        `${path}/each/select`,
        `invalid each selector "${step.each.select}"`,
      )
    }
    const localBindings = step.each.pathBinding
      ? [...env.bindingNames, step.each.pathBinding]
      : [...env.bindingNames]
    const childCoreInput = resolveEachCoreType(step.each.select)
    const childEnv: StepCompileEnv = {
      compiler: env.compiler,
      coreRoot: env.coreRoot,
      coreInput: childCoreInput,
      permissions: env.permissions,
      bindingNames: localBindings,
      isTopLevel: false,
    }
    each = {
      select: step.each.select,
      pathBinding: step.each.pathBinding,
      steps: step.each.steps.map((child, stepIndex) =>
        compileSingleStep(child, `${path}/each/steps/${stepIndex}`, childEnv),
      ),
    }
  }

  return {
    source: step,
    whenProgram,
    diagnosticSourceProgram,
    diagnosticReasonProgram,
    setPrograms,
    each,
    layout: step.layout,
    bindingNames: env.bindingNames,
  }
}

function resolveEachCoreType(select: ControlEachSelect): string {
  switch (select) {
    case ControlEachSelect.METADATA:
      return 'ResponseMetadata'
    case ControlEachSelect.TOOL:
      return 'Tool'
    case ControlEachSelect.USAGE:
      return 'Usage'
    case ControlEachSelect.ERROR:
      return 'Object'
    case ControlEachSelect.NODE:
    case ControlEachSelect.TOOL_RESULT:
      return 'Node'
  }
}

/** Execute compiled control steps against a mutable {@link CoreDocument}. */
export function executeControlSteps(
  steps: readonly CompiledControlStep[],
  document: CoreDocument,
  options: ExecuteControlStepsOptions,
): ControlExecutionResult {
  const limits = options.limits ?? DEFAULT_LIMITS
  const runtimeMeta = buildControlRuntimeMeta(options.route)
  const rootValue = encodeCoreDocumentToValue(document, options.phase)
  return runCompiledStepsOnTarget(
    steps,
    {
      kind: 'root',
      phase: options.phase,
      document,
    },
    rootValue,
    rootValue,
    {},
    limits,
    runtimeMeta,
    options,
  )
}

type MutationTarget =
  | { readonly kind: 'root'; readonly phase: ConversionPhase; readonly document: CoreDocument }
  | { readonly kind: 'node'; readonly node: CoreNode; readonly isToolResult: boolean }
  | { readonly kind: 'tool'; readonly tool: CoreTool }
  | { readonly kind: 'metadata'; readonly meta: ResponseMetadata }
  | { readonly kind: 'usage'; readonly usage: CoreUsage }
  | { readonly kind: 'error'; readonly fields: JsonObject }

function runCompiledStepsOnTarget(
  steps: readonly CompiledControlStep[],
  target: MutationTarget,
  inputValue: JsonValue,
  rootValue: JsonValue,
  bindings: Readonly<Record<string, JsonValue>>,
  limits: Limits,
  runtimeMeta: RuntimeMetadataView,
  options: ExecuteControlStepsOptions,
): ControlExecutionResult {
  let hasChanges = false
  let hasWireChanges = false
  let shouldOmit = false
  let shouldStop = false

  for (const step of steps) {
    const bindingArray = step.bindingNames.map((name) => bindings[name] ?? NULL_VALUE)
    const currentInput =
      target.kind === 'root' ? encodeCoreDocumentToValue(target.document, target.phase) : inputValue
    const currentRoot = target.kind === 'root' ? currentInput : rootValue

    if (step.whenProgram !== undefined) {
      const result = runProgram(
        step.whenProgram,
        currentInput,
        currentRoot,
        bindingArray,
        limits,
        runtimeMeta,
      )
      if (!isTrueJsonValue(result)) {
        continue
      }
    }

    if (step.source.diagnostic !== undefined && step.diagnosticReasonProgram !== undefined) {
      emitControlDiagnostic(
        step.source.diagnostic,
        step.diagnosticSourceProgram,
        step.diagnosticReasonProgram,
        currentInput,
        currentRoot,
        bindingArray,
        limits,
        runtimeMeta,
        options,
      )
    }

    if (step.source.omit) {
      shouldOmit = true
      return { hasChanges: true, hasWireChanges: true, shouldOmit: true, shouldStop }
    }

    if (step.each !== undefined && target.kind === 'root') {
      const hasEachChanges = applyEachBlock(
        step.each,
        target.document,
        target.phase,
        currentRoot,
        bindings,
        limits,
        runtimeMeta,
        options,
      )
      if (hasEachChanges) {
        hasChanges = true
        hasWireChanges = true
      }
    }

    if (step.layout !== undefined && target.kind === 'root') {
      const hasLayoutChanges = applyLayoutOnDocument(
        step.layout,
        target.document,
        target.phase,
        currentRoot,
        limits,
        runtimeMeta,
        options,
      )
      if (hasLayoutChanges) {
        hasChanges = true
        hasWireChanges = true
      }
    }

    if (step.setPrograms.length > 0) {
      const setOutcome = evaluateAndApplySetters(
        step.setPrograms,
        target,
        currentInput,
        currentRoot,
        bindingArray,
        limits,
        runtimeMeta,
      )
      hasChanges = hasChanges || setOutcome.hasChanges
      hasWireChanges = hasWireChanges || setOutcome.hasWireChanges
    }

    if (step.source.stop) {
      shouldStop = true
      break
    }
  }

  return { hasChanges, hasWireChanges, shouldOmit, shouldStop }
}

function evaluateAndApplySetters(
  setPrograms: CompiledControlStep['setPrograms'],
  target: MutationTarget,
  input: JsonValue,
  root: JsonValue,
  bindingArray: readonly JsonValue[],
  limits: Limits,
  runtimeMeta: RuntimeMetadataView,
): { readonly hasChanges: boolean; readonly hasWireChanges: boolean } {
  const evaluated = setPrograms.map((entry) => ({
    path: entry.path,
    value: runProgram(entry.program, input, root, bindingArray, limits, runtimeMeta),
  }))
  let hasChanges = false
  let hasWireChanges = false
  for (const entry of evaluated) {
    if (applyControlSetter(target, entry.path, entry.value)) {
      hasChanges = true
      if (!isStorageOnlyPath(target, entry.path)) {
        hasWireChanges = true
      }
    }
  }
  return { hasChanges, hasWireChanges }
}

function bindControlPath(
  outerBindings: Readonly<Record<string, JsonValue>>,
  pathBinding: string | undefined,
  path: string,
): Readonly<Record<string, JsonValue>> {
  return pathBinding ? { ...outerBindings, [pathBinding]: encodeStringValue(path) } : outerBindings
}

function applyEachBlock(
  each: CompiledControlEach,
  document: CoreDocument,
  phase: ConversionPhase,
  rootValue: JsonValue,
  outerBindings: Readonly<Record<string, JsonValue>>,
  limits: Limits,
  runtimeMeta: RuntimeMetadataView,
  options: ExecuteControlStepsOptions,
): boolean {
  switch (each.select) {
    case ControlEachSelect.NODE:
    case ControlEachSelect.TOOL_RESULT:
      return applyEachNode(
        each,
        document,
        phase,
        rootValue,
        outerBindings,
        limits,
        runtimeMeta,
        options,
      )
    case ControlEachSelect.TOOL:
      return applyEachTool(
        each,
        document as CoreRequest,
        rootValue,
        outerBindings,
        limits,
        runtimeMeta,
        options,
      )
    case ControlEachSelect.METADATA:
      return applyEachMetadata(
        each,
        document,
        phase,
        rootValue,
        outerBindings,
        limits,
        runtimeMeta,
        options,
      )
    case ControlEachSelect.USAGE:
      return applyEachUsage(
        each,
        document,
        phase,
        rootValue,
        outerBindings,
        limits,
        runtimeMeta,
        options,
      )
    case ControlEachSelect.ERROR:
      return applyEachError(
        each,
        document,
        phase,
        rootValue,
        outerBindings,
        limits,
        runtimeMeta,
        options,
      )
  }
}

function applyEachNode(
  each: CompiledControlEach,
  document: CoreDocument,
  phase: ConversionPhase,
  rootValue: JsonValue,
  outerBindings: Readonly<Record<string, JsonValue>>,
  limits: Limits,
  runtimeMeta: RuntimeMetadataView,
  options: ExecuteControlStepsOptions,
): boolean {
  const isToolResult = each.select === ControlEachSelect.TOOL_RESULT
  let hasChanges = false

  const visitSlice = (nodes: CoreNode[], basePath: string): void => {
    for (let index = 0; index < nodes.length; index++) {
      const node = nodes[index]
      if (node !== undefined) {
        visitNode(node, `${basePath}/${index}`)
      }
    }
  }

  const visitNode = (node: CoreNode, path: string): void => {
    if (!isToolResult || node.kind === NodeKind.TOOL_RESULT) {
      const bindings = bindControlPath(outerBindings, each.pathBinding, path)
      const result = runCompiledStepsOnTarget(
        each.steps,
        { kind: 'node', node, isToolResult },
        encodeCoreNodeToValue(node),
        rootValue,
        bindings,
        limits,
        runtimeMeta,
        options,
      )
      if (result.hasChanges) {
        node.native = undefined
        hasChanges = true
      }
    }
    if (node.children) {
      visitSlice(node.children, `${path}/children`)
    }
    if (node.reasoningContent) {
      visitSlice(node.reasoningContent, `${path}/reasoningContent`)
    }
  }

  if (phase === ConversionPhase.REQUEST) {
    visitSlice((document as CoreRequest).content, '/content')
  } else if (phase === ConversionPhase.RESPONSE) {
    visitSlice((document as CoreResponse).content, '/content')
  } else {
    const event = document as CoreEvent
    if (event.item) {
      visitNode(event.item, '/item')
    }
    if (event.response) {
      visitSlice(event.response.content, '/response/content')
    }
    if (event.request) {
      visitSlice(event.request.content, '/request/content')
    }
  }

  return hasChanges
}

function applyEachTool(
  each: CompiledControlEach,
  request: CoreRequest,
  rootValue: JsonValue,
  outerBindings: Readonly<Record<string, JsonValue>>,
  limits: Limits,
  runtimeMeta: RuntimeMetadataView,
  options: ExecuteControlStepsOptions,
): boolean {
  if (!request.tools) {
    return false
  }
  let hasChanges = false
  for (let index = 0; index < request.tools.length; index++) {
    const tool = request.tools[index]
    if (tool === undefined) {
      continue
    }
    const bindings = bindControlPath(outerBindings, each.pathBinding, `/tools/${index}`)
    const result = runCompiledStepsOnTarget(
      each.steps,
      { kind: 'tool', tool },
      encodeToolToValue(tool),
      rootValue,
      bindings,
      limits,
      runtimeMeta,
      options,
    )
    if (result.hasChanges) {
      hasChanges = true
    }
  }
  return hasChanges
}

function applyEachMetadata(
  each: CompiledControlEach,
  document: CoreDocument,
  phase: ConversionPhase,
  rootValue: JsonValue,
  outerBindings: Readonly<Record<string, JsonValue>>,
  limits: Limits,
  runtimeMeta: RuntimeMetadataView,
  options: ExecuteControlStepsOptions,
): boolean {
  let hasChanges = false

  const processList = (
    items: ResponseMetadata[] | undefined,
    basePath: string,
  ): ResponseMetadata[] | undefined => {
    if (!items || items.length === 0) {
      return items
    }
    const kept: ResponseMetadata[] = []
    for (let index = 0; index < items.length; index++) {
      const metadataEntry = items[index]
      if (metadataEntry === undefined) {
        continue
      }
      const bindings = bindControlPath(outerBindings, each.pathBinding, `${basePath}/${index}`)
      const result = runCompiledStepsOnTarget(
        each.steps,
        { kind: 'metadata', meta: metadataEntry },
        encodeResponseMetadataToValue(metadataEntry),
        rootValue,
        bindings,
        limits,
        runtimeMeta,
        options,
      )
      if (result.hasChanges || result.shouldOmit) {
        hasChanges = true
      }
      if (!result.shouldOmit) {
        kept.push(metadataEntry)
      }
    }
    return kept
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
      const path = `${basePath}/${index}`
      if (node.metadata) {
        node.metadata = processList(node.metadata, `${path}/metadata`)
      }
      visitNodes(node.children, `${path}/children`)
      visitNodes(node.reasoningContent, `${path}/reasoningContent`)
    }
  }

  if (phase === ConversionPhase.REQUEST) {
    visitNodes((document as CoreRequest).content, '/content')
  } else if (phase === ConversionPhase.RESPONSE) {
    const response = document as CoreResponse
    if (response.metadata) {
      response.metadata = processList(response.metadata, '/metadata')
    }
    visitNodes(response.content, '/content')
  } else {
    const event = document as CoreEvent
    if (event.metadata) {
      event.metadata = processList(event.metadata, '/metadata')
    }
    if (event.item) {
      if (event.item.metadata) {
        event.item.metadata = processList(event.item.metadata, '/item/metadata')
      }
      visitNodes(event.item.children, '/item/children')
      visitNodes(event.item.reasoningContent, '/item/reasoningContent')
    }
    if (event.response) {
      if (event.response.metadata) {
        event.response.metadata = processList(event.response.metadata, '/response/metadata')
      }
      visitNodes(event.response.content, '/response/content')
    }
    if (event.request) {
      visitNodes(event.request.content, '/request/content')
    }
  }

  return hasChanges
}

function applyEachUsage(
  each: CompiledControlEach,
  document: CoreDocument,
  phase: ConversionPhase,
  rootValue: JsonValue,
  outerBindings: Readonly<Record<string, JsonValue>>,
  limits: Limits,
  runtimeMeta: RuntimeMetadataView,
  options: ExecuteControlStepsOptions,
): boolean {
  let hasChanges = false
  const visitUsage = (usage: CoreUsage | undefined, path: string): void => {
    if (!usage) {
      return
    }
    const bindings = bindControlPath(outerBindings, each.pathBinding, path)
    const result = runCompiledStepsOnTarget(
      each.steps,
      { kind: 'usage', usage },
      parseRawJsonValue(encodeCoreUsageRaw(usage)),
      rootValue,
      bindings,
      limits,
      runtimeMeta,
      options,
    )
    if (result.hasChanges) {
      hasChanges = true
    }
  }

  if (phase === ConversionPhase.RESPONSE) {
    visitUsage((document as CoreResponse).usage, '/usage')
  } else if (phase === ConversionPhase.EVENT) {
    const event = document as CoreEvent
    visitUsage(event.usage, '/usage')
    if (event.response) {
      visitUsage(event.response.usage, '/response/usage')
    }
  }
  return hasChanges
}

function applyEachError(
  each: CompiledControlEach,
  document: CoreDocument,
  phase: ConversionPhase,
  rootValue: JsonValue,
  outerBindings: Readonly<Record<string, JsonValue>>,
  limits: Limits,
  runtimeMeta: RuntimeMetadataView,
  options: ExecuteControlStepsOptions,
): boolean {
  let hasChanges = false
  const visitError = (owner: { error?: JsonValue }, path: string): void => {
    if (!owner.error || isAbsentValue(owner.error) || isNullValue(owner.error)) {
      return
    }
    if (!isObjectValue(owner.error)) {
      throw createConversionError(IssueCode.INVALID_INPUT, path, 'error controls require an object')
    }
    const fields: JsonObject = { ...readJsonObject(owner.error) }
    const bindings = bindControlPath(outerBindings, each.pathBinding, path)
    const result = runCompiledStepsOnTarget(
      each.steps,
      { kind: 'error', fields },
      owner.error,
      rootValue,
      bindings,
      limits,
      runtimeMeta,
      options,
    )
    if (result.hasChanges) {
      owner.error = encodeCanonicalObject(fields)
      hasChanges = true
    }
  }

  if (phase === ConversionPhase.RESPONSE) {
    visitError(document as CoreResponse, '/error')
  } else if (phase === ConversionPhase.EVENT) {
    const event = document as CoreEvent
    visitError(event, '/error')
    if (event.response) {
      visitError(event.response, '/response/error')
    }
  }
  return hasChanges
}

function applyLayoutOnDocument(
  layout: ProtocolContentLayout,
  document: CoreDocument,
  phase: ConversionPhase,
  rootValue: JsonValue,
  limits: Limits,
  runtimeMeta: RuntimeMetadataView,
  options: ExecuteControlStepsOptions,
): boolean {
  if (phase !== ConversionPhase.REQUEST && phase !== ConversionPhase.RESPONSE) {
    return false
  }
  const targetDocument = document as CoreRequest | CoreResponse
  const coreRoot = CORE_TYPE_BY_PHASE[phase] ?? 'Request'

  const evaluateLayoutExpression = (
    expr: unknown,
    exprPath: string,
    input: JsonValue,
    root: JsonValue,
    bindings: Readonly<Record<string, JsonValue>>,
  ): JsonValue => {
    const bindingKeys = Object.keys(bindings)
    const compiled = options.compiler.compile(
      expr as DslExpression,
      exprPath,
      createCompilerScope({
        hasInputScope: true,
        coreRoot,
        coreInput: 'Node',
        bindings: buildBindingMetaMap(bindingKeys),
        bindingDepth: bindingKeys.length,
      }),
      INITIAL_COMPILE_DEPTH,
    )
    const program = lowerCompiledExprToVmProgram(compiled)
    const bindingValues = bindingKeys.map((key) => bindings[key] ?? NULL_VALUE)
    return runProgram(program, input, root, bindingValues, limits, runtimeMeta)
  }

  const hooks: LayoutEvalHooks = {
    limits,
    rootValue,
    evaluateBoolean(expr, input, root, bindings) {
      return isTrueJsonValue(evaluateLayoutExpression(expr, '/layout/when', input, root, bindings))
    },
    evaluateValue(expr, input, root, bindings) {
      const value = evaluateLayoutExpression(expr, '/layout/expr', input, root, bindings)
      return isAbsentValue(value) ? undefined : value
    },
    runSteps(node, bindings, path) {
      if (!layout.steps || layout.steps.length === 0) {
        return { hasChanges: false }
      }
      const env: StepCompileEnv = {
        compiler: options.compiler,
        coreRoot,
        coreInput: 'Node',
        permissions: 0,
        bindingNames: Object.keys(bindings),
        isTopLevel: false,
      }
      const compiled = layout.steps.map((step, stepIndex) =>
        compileSingleStep(step, `${path}/steps/${stepIndex}`, env),
      )
      return runCompiledStepsOnTarget(
        compiled,
        { kind: 'node', node, isToolResult: false },
        encodeCoreNodeToValue(node),
        rootValue,
        bindings,
        limits,
        runtimeMeta,
        options,
      )
    },
  }
  const result = applyContentLayout(layout, targetDocument.content, hooks)
  if (result.hasChanges) {
    targetDocument.content = result.content
    targetDocument.native = undefined
  }
  return result.hasChanges
}

function emitControlDiagnostic(
  diagnostic: ProtocolControlDiagnostic,
  sourceProgram: VmProgram | undefined,
  reasonProgram: VmProgram,
  input: JsonValue,
  root: JsonValue,
  bindings: readonly JsonValue[],
  limits: Limits,
  runtimeMeta: RuntimeMetadataView,
  options: ExecuteControlStepsOptions,
): void {
  let diagPath = diagnostic.path ?? ROOT_JSON_POINTER
  if (sourceProgram !== undefined) {
    const rawPath = runProgram(sourceProgram, input, root, bindings, limits, runtimeMeta)
    if (!isAbsentValue(rawPath)) {
      diagPath = decodeStringValue(rawPath)
    }
  }
  const rawReason = runProgram(reasonProgram, input, root, bindings, limits, runtimeMeta)
  const reason = !isAbsentValue(rawReason)
    ? decodeStringValue(rawReason)
    : DEFAULT_DIAGNOSTIC_REASON
  const stage = `${CONVERSION_STAGE_DEFAULT}.${options.phase}`

  if (diagnostic.kind === 'invalid') {
    throw createConversionError(
      (diagnostic.code ?? IssueCode.INVALID_INPUT) as IssueCode,
      diagPath,
      reason,
      {
        direction: resolveConversionDirection(options.phase, false),
        stage: diagnostic.stage ?? stage,
        suggestion: diagnostic.suggestion ?? '',
      },
    )
  }

  const isSource = diagnostic.attribution === 'source'
  const isNormalize = diagnostic.kind === 'normalize'
  const isRejected = diagnostic.kind === 'reject' || options.mode === ConversionMode.STRICT
  const issue: ProtocolIssue = {
    code: isNormalize
      ? IssueCode.CONVERSION_NORMALIZED
      : isRejected
        ? IssueCode.CONVERSION_REJECTED
        : IssueCode.CONVERSION_DEGRADED,
    severity: isNormalize ? Severity.INFO : isRejected ? Severity.ERROR : Severity.WARNING,
    fidelity: isNormalize
      ? ConversionFidelity.PRESERVED
      : isRejected
        ? ConversionFidelity.REJECTED
        : ConversionFidelity.LOSSY_COMPATIBLE,
    protocol: isSource ? options.route.source : options.route.target,
    direction: resolveConversionDirection(options.phase, isSource),
    stage,
    path: diagPath,
    reason,
    suggestion: '',
    ruleId: options.ruleId,
    policyHash: options.policyHash,
    policyRevision: options.policyRevision,
    evidence: options.evidence,
  }

  if (
    diagnostic.kind === 'reject' ||
    (diagnostic.kind === 'degrade' && options.mode === ConversionMode.STRICT)
  ) {
    throw createConversionError(issue.code, diagPath, reason, issue)
  }
  options.sink?.add(issue)
}

function applyControlSetter(target: MutationTarget, path: string, value: JsonValue): boolean {
  const isOmit = isAbsentValue(value)
  switch (target.kind) {
    case 'root':
      return applyRootSetter(target.document, target.phase, path, value, isOmit)
    case 'node':
      return applyNodeSetter(target.node, target.isToolResult, path, value, isOmit)
    case 'tool':
      return applyToolSetter(target.tool, path, value, isOmit)
    case 'metadata':
      return applyMetadataSetter(target.meta, path, value, isOmit)
    case 'usage':
      return applyUsageSetter(target.usage, path, value, isOmit)
    case 'error':
      return applyErrorSetter(target.fields, path, value, isOmit)
  }
}

function applyRootSetter(
  document: CoreDocument,
  phase: ConversionPhase,
  path: string,
  value: JsonValue,
  isOmit: boolean,
): boolean {
  if (phase === ConversionPhase.REQUEST) {
    return applyRequestRootSetter(document as CoreRequest, path, value, isOmit)
  }
  if (phase === ConversionPhase.RESPONSE) {
    return applyResponseRootSetter(document as CoreResponse, path, value, isOmit)
  }
  return applyEventRootSetter(document as CoreEvent, path, value, isOmit)
}

function applyRequestRootSetter(
  request: CoreRequest,
  path: string,
  value: JsonValue,
  isOmit: boolean,
): boolean {
  switch (path) {
    case '/model':
      request.model = isOmit ? undefined : value
      return true
    case '/toolChoice':
      request.toolChoice = isOmit ? undefined : value
      return true
    case STORAGE_ONLY_OUTPUT_LIMIT_PATH: {
      const next = !isOmit && isTrueJsonValue(value)
      const hasChanged = request.outputLimitDefault !== next
      request.outputLimitDefault = next
      return hasChanged
    }
    case '/reasoning': {
      if (isOmit) {
        const hadReasoning = request.reasoning !== undefined
        request.reasoning = undefined
        return hadReasoning
      }
      request.reasoning = JSON.parse(value.raw) as ReasoningIntent
      return true
    }
    case '/parameters':
      request.parameters = isOmit ? undefined : { ...readJsonObject(value) }
      return true
  }
  const tokens = parseJsonPointer(path)
  if (tokens.length !== 2 || tokens[1] === undefined) {
    return false
  }
  if (tokens[0] === 'parameters') {
    const paramName = tokens[1]
    const previous = request.parameters?.[paramName]
    if (isOmit) {
      if (!request.parameters || !(paramName in request.parameters)) {
        return false
      }
      request.parameters = setObjectKey(request.parameters, paramName, value, true)
      return true
    }
    request.parameters = { ...(request.parameters ?? {}), [paramName]: value }
    return previous?.raw !== value.raw
  }
  if (tokens[0] === 'reasoning') {
    const field = tokens[1]
    const current: Record<string, unknown> = { ...(request.reasoning ?? {}) }
    if (isOmit) {
      delete current[field]
    } else {
      current[field] = JSON.parse(value.raw) as unknown
    }
    request.reasoning = Object.keys(current).length > 0 ? (current as ReasoningIntent) : undefined
    return true
  }
  return false
}

function applyResponseRootSetter(
  response: CoreResponse,
  path: string,
  value: JsonValue,
  isOmit: boolean,
): boolean {
  switch (path) {
    case '/model':
      response.model = isOmit ? undefined : value
      return true
    case '/id':
      response.id = isOmit ? undefined : value
      return true
    case '/usage':
      response.usage = isOmit ? undefined : parseCoreUsageFromValue(value, '/usage')
      return true
    case '/attributes':
      response.attributes = isOmit ? undefined : { ...readJsonObject(value) }
      return true
  }
  const tokens = parseJsonPointer(path)
  if (tokens.length === 2 && tokens[0] === 'attributes' && tokens[1] !== undefined) {
    response.attributes = setObjectKey(response.attributes, tokens[1], value, isOmit)
    return true
  }
  return false
}

function applyEventRootSetter(
  event: CoreEvent,
  path: string,
  value: JsonValue,
  isOmit: boolean,
): boolean {
  switch (path) {
    case '/usage':
      event.usage = isOmit ? undefined : parseCoreUsageFromValue(value, '/usage')
      return true
    case '/responseId':
      event.responseId = isOmit ? undefined : value
      return true
    case '/collection':
      event.collection = isOmit ? undefined : decodeStringValue(value)
      return true
    case '/response/id':
      if (!event.response) return false
      event.response.id = isOmit ? undefined : value
      return true
    case '/response/model':
      if (!event.response) return false
      event.response.model = isOmit ? undefined : value
      return true
    case '/response/attributes':
      if (!event.response) return false
      event.response.attributes = isOmit ? undefined : { ...readJsonObject(value) }
      return true
  }
  const tokens = parseJsonPointer(path)
  if (
    tokens.length === 3 &&
    tokens[0] === 'response' &&
    tokens[1] === 'attributes' &&
    tokens[2] !== undefined &&
    event.response
  ) {
    event.response.attributes = setObjectKey(event.response.attributes, tokens[2], value, isOmit)
    return true
  }
  return false
}

function applyNodeSetter(
  node: CoreNode,
  isToolResult: boolean,
  path: string,
  value: JsonValue,
  isOmit: boolean,
): boolean {
  if (isToolResult) {
    if (path === '/payload') {
      node.payload = isOmit ? undefined : value
      return true
    }
    if (path === '/status') {
      node.status = isOmit ? undefined : value
      return true
    }
    if (path === '/children') {
      node.children = undefined
      return true
    }
    if (path === '/childrenPrefix') {
      const prefix: CoreNode = { kind: NodeKind.TEXT, payload: value }
      node.children = [prefix, ...(node.children ?? [])]
      return true
    }
    return false
  }
  switch (path) {
    case '/id':
      node.id = isOmit ? undefined : value
      return true
    case '/status':
      node.status = isOmit ? undefined : value
      return true
    case '/payload':
      node.payload = isOmit ? undefined : value
      return true
    case '/role':
      node.role = isOmit ? undefined : value
      return true
    case '/attributes':
      node.attributes = isOmit ? undefined : { ...readJsonObject(value) }
      return true
    case '/reasoningForm':
      node.reasoningForm = isOmit ? '' : (decodeStringValue(value) as ReasoningForm)
      return true
    case '/children':
      node.children = undefined
      return true
    case '/reasoningContent':
      node.reasoningContent = undefined
      return true
    default:
      return false
  }
}

function applyToolSetter(tool: CoreTool, path: string, value: JsonValue, isOmit: boolean): boolean {
  const tokens = parseJsonPointer(path)
  if (tokens.length !== 2 || tokens[0] !== 'options' || tokens[1] === undefined) {
    throw createConversionError(
      IssueCode.INVALID_INPUT,
      path,
      'tool controls can update only declared options',
    )
  }
  if (!ALLOWED_TOOL_OPTIONS.has(tokens[1])) {
    throw createConversionError(
      IssueCode.INVALID_INPUT,
      path,
      `tool controls cannot update option ${tokens[1]}`,
    )
  }
  tool.options = setObjectKey(tool.options, tokens[1], value, isOmit)
  return true
}

function applyMetadataSetter(
  meta: ResponseMetadata,
  path: string,
  value: JsonValue,
  isOmit: boolean,
): boolean {
  switch (path) {
    case '/value':
      if (isOmit) {
        throw createConversionError(
          IssueCode.INVALID_INPUT,
          path,
          'metadata values must remain present; omit the entry explicitly',
        )
      }
      meta.value = value
      return true
    case '/codec':
      meta.codec = decodeStringValue(value)
      return true
    case '/location':
      meta.location = decodeStringValue(value)
      return true
    case '/name':
      meta.name = decodeStringValue(value)
      return true
    case '/update':
      meta.update = isOmit ? undefined : decodeStringValue(value)
      return true
    default:
      return false
  }
}

function applyUsageSetter(
  usage: CoreUsage,
  path: string,
  value: JsonValue,
  isOmit: boolean,
): boolean {
  const tokens = parseJsonPointer(path)
  if (tokens.length === 2 && tokens[0] === 'details' && tokens[1] !== undefined) {
    if (isOmit) {
      if (usage.details) {
        const next = { ...usage.details }
        delete next[tokens[1]]
        usage.details = Object.keys(next).length > 0 ? next : undefined
      }
      return true
    }
    const parsed = parseCoreUsageFromValue({ raw: `{"input":${value.raw}}` }, path)
    if (parsed.input) {
      usage.details = { ...(usage.details ?? {}), [tokens[1]]: parsed.input }
    }
    return true
  }
  switch (path) {
    case '/attribution':
      usage.attribution = isOmit ? undefined : value
      return true
    case '/cacheBilling':
      usage.cacheBilling = isOmit ? undefined : value
      return true
    case '/executionSpeed':
      usage.executionSpeed = isOmit ? undefined : value
      return true
    case '/executions':
      usage.executions = isOmit ? undefined : value
      return true
    case '/input':
    case '/output':
    case '/total':
    case '/cacheRead':
    case '/cacheCreation': {
      const key = path.slice(1) as 'input' | 'output' | 'total' | 'cacheRead' | 'cacheCreation'
      if (isOmit) {
        usage[key] = undefined
      } else {
        const parsed = parseCoreUsageFromValue({ raw: `{"input":${value.raw}}` }, path)
        usage[key] = parsed.input
      }
      return true
    }
    default:
      return false
  }
}

function applyErrorSetter(
  fields: JsonObject,
  path: string,
  value: JsonValue,
  isOmit: boolean,
): boolean {
  if (path === '') {
    for (const key of Object.keys(fields)) {
      delete fields[key]
    }
    if (!isOmit) {
      Object.assign(fields, readJsonObject(value))
    }
    return true
  }
  const tokens = parseJsonPointer(path)
  if (tokens.length !== 1 || tokens[0] === undefined) {
    return false
  }
  const name = tokens[0]
  if (!ALLOWED_ERROR_FIELDS.has(name) && !name.startsWith(WIRE_ERROR_FIELD_PREFIX)) {
    return false
  }
  if (isOmit) {
    delete fields[name]
  } else {
    fields[name] = value
  }
  return true
}

function isStorageOnlyPath(target: MutationTarget, path: string): boolean {
  return target.kind === 'root' && path === STORAGE_ONLY_OUTPUT_LIMIT_PATH
}

function setObjectKey(
  record: JsonObject | undefined,
  key: string,
  value: JsonValue,
  isOmit: boolean,
): JsonObject | undefined {
  if (isOmit) {
    if (!record || !(key in record)) {
      return record
    }
    const next = { ...record }
    delete next[key]
    return Object.keys(next).length > 0 ? next : undefined
  }
  return { ...(record ?? {}), [key]: value }
}

function runProgram(
  program: VmProgram,
  input: JsonValue,
  root: JsonValue,
  bindings: readonly JsonValue[],
  limits: Limits,
  runtimeMeta: RuntimeMetadataView,
): JsonValue {
  const vm = new VmRuntime(program, {
    input,
    root,
    bindings,
    runtime: runtimeMeta,
    limits,
  })
  return renderJsonOutput(vm.run())
}

function buildControlRuntimeMeta(route: ConversionContext): RuntimeMetadataView {
  return {
    operationId: route.operation,
    model: route.model,
    isInterleavedThinking: route.interleavedThinking,
    frameUsage: route.frameUsage,
  }
}

function encodeToolToValue(tool: CoreTool): JsonValue {
  const fields: JsonObject = {
    kind: encodeStringValue(tool.kind),
  }
  if (tool.name !== undefined) fields.name = tool.name
  if (tool.description !== undefined) fields.description = tool.description
  if (tool.inputSchema !== undefined) fields.inputSchema = tool.inputSchema
  if (tool.format !== undefined) fields.format = tool.format
  if (tool.options !== undefined) fields.options = encodeCanonicalObject(tool.options)
  return encodeCanonicalObject(fields)
}

function isTrueJsonValue(value: JsonValue): boolean {
  return value.raw.trim() === TRUE_VALUE.raw
}
