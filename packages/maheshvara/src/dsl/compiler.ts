/**
 * Static DSL 3 validator, type & schema inferrer, enum exhaustiveness checker,
 * memoized acyclic `ref` compiler with reachability verification, lexical slot
 * allocator, and regional-proof driver matching Go `expression.go`.
 */

import {
  createDefinitionLimits,
  DEFAULT_LIMITS,
  IssueCode,
  type Limits,
  type ProtocolError,
} from '../core/index.ts'
import {
  DEFINITION_IDENTIFIER_PATTERN,
  sortStrings,
  type ValueSchema,
  validateBoundaryDiagnostic,
} from '../spec/index.ts'
import {
  classifyValueType,
  decodeStringValue,
  escapeJsonPointerToken,
  isJsonTypeAssignable,
  isStringValue,
  type JsonSchemaType,
  type JsonValue,
  parseJsonPointer,
} from '../value/index.ts'
import {
  CAST_TARGET_TYPES,
  DSL_OPERATION_MAP,
  type DslExpression,
  type DslFieldDiagnostic,
  DslOp,
  DslPermission,
  hasExpressionField,
  READ_SCOPE_SET,
  RUNTIME_PATH_ALLOWLIST,
  VALID_FRAME_USAGE_KEYS,
} from './ast.ts'
import { NON_NEGATIVE_INTEGER_PATTERN } from './ops/helpers.ts'
import { parseDslExpression, validateExpressionFieldMask } from './parser.ts'
import {
  addRegionGuard,
  bindExpressionRegion,
  checkRegionalDeclaration,
  cloneRegionScope,
  collectNodeRegionReads,
  computeReadRegion,
  coreArrayElementType,
  createEmptyRegionScope,
  type RegionWalkAllocator,
} from './regions.ts'
import {
  type CompiledExprNode,
  type CompiledObjectFieldCheck,
  type CompilerScope,
  createDslError,
  EMPTY_REGION_ORIGIN,
  type ExpressionBindingMeta,
  MAX_STREAM_TRACKERS_PER_ITEM,
} from './types.ts'

const COMPILE_STAGE = 'wire'
const DEFAULT_EXPRESSIONS_PATH = '/spec/expressions'
const RUNTIME_FRAME_USAGE_PATH = '/frame/usage'
const CORE_TYPE_REQUEST = 'Request'
const CORE_TYPE_RESPONSE = 'Response'
const CORE_TYPE_EVENT = 'Event'
const CORE_TYPE_NODE = 'Node'
const CORE_TYPE_NODE_ARRAY = 'Node[]'
const CORE_TYPE_TOOL = 'Tool'
const CORE_TYPE_TOOL_ARRAY = 'Tool[]'
const CORE_TYPE_NATIVE = 'Native'
const CORE_TYPE_PROVENANCE = 'Provenance'
const CORE_TYPE_USAGE = 'Usage'
const EMPTY_ARRAY_LITERAL = '[]'
const WIRE_CAPTURE_SCOPES: ReadonlySet<string> = new Set(['input', 'root', 'item', 'binding'])
const SCOPE_INDEPENDENT_READ_SCOPES: ReadonlySet<string> = new Set([
  'input',
  'root',
  'item',
  'context',
])
const VALID_LINK_POLICIES: ReadonlySet<string> = new Set(['key', 'unique_group', 'fifo_group'])
const VALID_DELTA_POLICIES: ReadonlySet<string> = new Set(['delta', 'snapshot'])
const VALID_INDEX_POLICIES: ReadonlySet<string> = new Set(['last', 'first', 'reject'])
const VALID_RECALL_POLICIES: ReadonlySet<string> = new Set(['omit', 'reject'])
const VALID_MERGE_POLICIES: ReadonlySet<string> = new Set(['reject', 'first', 'last'])
const VALID_FROM_ENTRIES_POLICIES: ReadonlySet<string> = new Set([
  'reject',
  'identical',
  'first',
  'last',
])
const VALID_PROJECT_POLICIES: ReadonlySet<string> = new Set(['include', 'exclude'])
const VALID_FIELD_CHECK_POLICIES: ReadonlySet<string> = new Set(['member', 'leaf'])
const VALID_BUFFER_OPS: ReadonlySet<string> = new Set([
  'append',
  'snapshot',
  'read',
  'release',
  'length',
])
const VALID_INTEGER_BINARY_OPS: ReadonlySet<string> = new Set([
  'subtract',
  'multiply',
  'divide',
  'remainder',
  'lt',
  'lte',
  'gt',
  'gte',
])
const VALID_INTEGER_ARITH_OPS: ReadonlySet<string> = new Set([
  'add',
  'subtract',
  'multiply',
  'divide',
  'remainder',
])
const VALID_DIAGNOSTIC_CODES: ReadonlySet<string> = new Set([
  IssueCode.INVALID_INPUT,
  IssueCode.UNSUPPORTED_CAPABILITY,
  IssueCode.UPSTREAM_CONTRACT_VIOLATION,
  IssueCode.INVALID_ASSOCIATION,
  IssueCode.CONVERSION_REJECTED,
])
const VALID_DIAGNOSTIC_STAGES: ReadonlySet<string> = new Set([
  'wire',
  'evaluate',
  'runtime',
  'stream',
  'decode',
  'decode.error',
  'decode.event',
  'wire.output',
  'request.validation',
])

const ITERATION_OPS: ReadonlySet<string> = new Set([
  DslOp.MAP,
  DslOp.FLATMAP,
  DslOp.FILTER,
  DslOp.WALK,
  DslOp.GROUP_RUNS,
])
const STREAM_PRIMITIVE_OPS: ReadonlySet<string> = new Set([
  DslOp.RESOLVE_ITEM,
  DslOp.TRACK_TEXT,
  DslOp.TRACK_ARRAY,
  DslOp.TRACK_POSITION,
  DslOp.PROJECT_RANGE,
  DslOp.TRACK_TOOL,
  DslOp.RESUME_TEXT,
  DslOp.RESUME_TOOL,
  DslOp.BUFFER_TEXT,
  DslOp.BUFFER_ARRAY,
])
const TRACKED_CHANNEL_OPS: ReadonlySet<string> = new Set([
  DslOp.TRACK_TEXT,
  DslOp.TRACK_ARRAY,
  DslOp.TRACK_POSITION,
  DslOp.PROJECT_RANGE,
  DslOp.TRACK_TOOL,
  DslOp.RESUME_TEXT,
  DslOp.RESUME_TOOL,
  DslOp.BUFFER_TEXT,
  DslOp.BUFFER_ARRAY,
])
const DELIVERED_ITEM_OPS: ReadonlySet<string> = new Set([
  DslOp.READ_DELIVERED_ITEM,
  DslOp.RESUME_TEXT,
  DslOp.RESUME_TOOL,
])
const NON_CORE_INHERIT_OPS: ReadonlySet<string> = new Set([
  DslOp.LET,
  DslOp.REMEMBER,
  DslOp.VISIT,
  DslOp.WITH_INPUT,
])
const SCOPE_INDEPENDENT_OPS: ReadonlySet<string> = new Set([
  DslOp.OMIT,
  DslOp.LITERAL,
  DslOp.OBJECT,
  DslOp.ARRAY,
  DslOp.IF,
  DslOp.CHOOSE,
  DslOp.PROJECT,
  DslOp.KEYS,
  DslOp.LENGTH,
  DslOp.CONCAT,
  DslOp.JOIN,
  DslOp.SORT,
  DslOp.PARSE_JSON,
  DslOp.STRINGIFY_JSON,
  DslOp.SPLIT_DATA_URI,
  DslOp.EXISTS,
  DslOp.PRESENT,
  DslOp.TYPE,
  DslOp.IS_INTEGER,
  DslOp.IS_INTEGRAL,
  DslOp.INTEGER,
  DslOp.NOT,
  DslOp.ENUM,
  DslOp.CAST,
  DslOp.STRIP_PREFIX,
  DslOp.TRIM_PREFIX,
  DslOp.LOWER,
  DslOp.QUOTE_STRING,
  DslOp.HAS_PREFIX,
  DslOp.CONTAINS,
  DslOp.HAS_CONTROL,
  DslOp.MATCHES_CHARSET,
  DslOp.EQUAL,
  DslOp.EQUAL_TEXT,
  DslOp.ALL,
  DslOp.ANY,
  DslOp.ENTRIES,
  DslOp.UTF16_LENGTH,
])

function createCompileError(path: string, reason: string, cause?: unknown): ProtocolError {
  return createDslError(IssueCode.INVALID_DEFINITION, path, reason, {
    stage: COMPILE_STAGE,
    cause,
  })
}

/** Options initializing a {@link DslCompiler} instance. */
export interface DslCompilerOptions {
  readonly limits?: Limits
  readonly references?: Readonly<Record<string, JsonValue | DslExpression>>
  readonly isPackageRegions?: boolean
  readonly streamDispositions?: ReadonlySet<string>
}

interface CachedReference {
  readonly node: CompiledExprNode
  readonly expansionDepth: number
  readonly isScopeIndependent: boolean
  readonly bindings: ReadonlyMap<string, ExpressionBindingMeta>
  readonly stateSlots: ReadonlyMap<string, ExpressionBindingMeta>
  readonly indexes: ReadonlyMap<string, number>
  readonly streamIndexes: ReadonlyMap<string, number>
  readonly trackers: ReadonlySet<string>
  readonly namespaces: ReadonlyMap<string, number>
}

/** Create a root {@link CompilerScope} with optional permissions and schemas. */
export function createCompilerScope(overrides: Partial<CompilerScope> = {}): CompilerScope {
  return {
    regions: overrides.regions ?? createEmptyRegionScope(),
    permissions: overrides.permissions ?? 0,
    isWireContract: overrides.isWireContract ?? false,
    hasInputScope: overrides.hasInputScope ?? false,
    isIteration: overrides.isIteration ?? false,
    isSingleVisit: overrides.isSingleVisit ?? false,
    isWalk: overrides.isWalk ?? false,
    input: overrides.input,
    root: overrides.root,
    item: overrides.item,
    coreInput: overrides.coreInput,
    coreRoot: overrides.coreRoot,
    coreItem: overrides.coreItem,
    walkCoreItem: overrides.walkCoreItem,
    bindings: overrides.bindings ?? new Map(),
    stateSlots: overrides.stateSlots ?? new Map(),
    indexes: overrides.indexes ?? new Map(),
    streamIndexes: overrides.streamIndexes ?? new Map(),
    outputNamespaces: overrides.outputNamespaces ?? new Map(),
    trackerChannels: overrides.trackerChannels ?? new Set(),
    streamPrimitiveState: overrides.streamPrimitiveState ?? { hasUsedStreamPrimitive: false },
    bindingDepth: overrides.bindingDepth ?? 0,
    indexDepth: overrides.indexDepth ?? 0,
  }
}

/**
 * Stateful DSL 3 compiler enforcing node/depth budgets, acyclic memoized `ref`
 * resolution, reachability auditing, and static regional proofs.
 */
export class DslCompiler {
  readonly limits: Limits
  private readonly definitionLimits: Limits
  private readonly isPackageRegions: boolean
  private readonly streamDispositions: ReadonlySet<string>
  private readonly parsedReferences = new Map<string, DslExpression>()
  private readonly rawReferences: Readonly<Record<string, JsonValue | DslExpression>>
  private readonly resolving = new Set<string>()
  private readonly used = new Set<string>()
  private readonly instances = new Map<string, CachedReference[]>()
  private readonly independentReferences = new Map<string, boolean>()
  private readonly independentNodes = new WeakMap<CompiledExprNode, boolean>()
  private readonly walkAllocator: RegionWalkAllocator
  private nodes = 0
  private maximumDepth = 0

  constructor(options: DslCompilerOptions = {}) {
    this.limits = options.limits ?? DEFAULT_LIMITS
    this.definitionLimits = createDefinitionLimits(this.limits)
    this.isPackageRegions = options.isPackageRegions ?? false
    this.streamDispositions = options.streamDispositions ?? new Set()
    this.rawReferences = options.references ?? {}
    this.walkAllocator = {
      nextWalkId: 0,
      depth: this.limits.depth,
      nodes: this.limits.nodes,
    }
  }

  /** Compile a raw JSON value or parsed AST into a validated {@link CompiledExprNode}. */
  compile(
    input: JsonValue | DslExpression,
    path: string,
    scope: CompilerScope = createCompilerScope(),
    depth = 1,
  ): CompiledExprNode {
    const ast = isParsedExpression(input) ? input : parseDslExpression(input, path)
    return this.compileAst(ast, path, scope, depth)
  }

  /** Assert that every named entry in `references` was reached by at least one `ref` call. */
  assertAllExpressionsReachable(basePath = DEFAULT_EXPRESSIONS_PATH): void {
    for (const name of sortStrings(Object.keys(this.rawReferences))) {
      if (!this.used.has(name)) {
        throw createCompileError(
          `${basePath}/${escapeJsonPointerToken(name)}`,
          `named expression "${name}" is unused`,
        )
      }
    }
  }

  /** Return the list of named expressions referenced during compilation. */
  getUsedReferenceNames(): string[] {
    return sortStrings(this.used)
  }

  private compileAst(
    expression: DslExpression,
    path: string,
    scope: CompilerScope,
    depth: number,
  ): CompiledExprNode {
    this.nodes++
    if (depth > this.maximumDepth) {
      this.maximumDepth = depth
    }
    if (depth > this.limits.depth || this.nodes > this.definitionLimits.nodes) {
      throw createDslError(
        IssueCode.LIMIT_EXCEEDED,
        path,
        `expression exceeds depth or node limit (depth ${depth}/${this.limits.depth}, nodes ${this.nodes}/${this.definitionLimits.nodes})`,
        { stage: COMPILE_STAGE },
      )
    }

    const opInfo = DSL_OPERATION_MAP.get(expression.op)
    if (opInfo === undefined) {
      throw createCompileError(`${path}/op`, `unsupported mapping operation "${expression.op}"`)
    }
    validateExpressionFieldMask(expression, opInfo, path)
    checkRegionalDeclaration(expression, path, this.isPackageRegions)

    if (expression.op === DslOp.REF) {
      return this.compileReference(expression.ref ?? '', path, scope, depth)
    }

    const node = createCompiledExprNode(expression, path, opInfo.result)

    if (scope.isWireContract && node.op === DslOp.CHECK_USAGE) {
      throw createCompileError(
        path,
        'core usage checks belong to Mapping, not an external wire contract',
      )
    }
    if (
      node.op === DslOp.IS_CARRIER &&
      (scope.permissions & DslPermission.CAN_SELECT_CARRIER) === 0
    ) {
      throw createCompileError(path, 'carrier selection requires a source request mapping')
    }
    if (
      expression.onConflict !== undefined ||
      hasExpressionField(expression.presentMask, 'onConflict')
    ) {
      node.onConflict = validateFieldDiagnostic(expression.onConflict, `${path}/onConflict`)
    }

    this.compileOperationHeader(node, expression, scope, path)

    if (expression.source !== undefined) {
      node.source = this.compileAst(expression.source, `${path}/source`, scope, depth + 1)
    }
    if (
      node.op === DslOp.RECUR &&
      scope.walkCoreItem !== undefined &&
      node.source !== undefined &&
      coreArrayElementType(node.source.coreType) !== scope.walkCoreItem
    ) {
      throw createCompileError(
        `${path}/source`,
        'typed visit recursion requires an original array of the same core type',
      )
    }

    const childScope: CompilerScope = {
      ...scope,
      regions: cloneRegionScope(scope.regions),
    }

    if (this.isPackageRegions) {
      bindExpressionRegion(node, expression, scope, childScope, this.walkAllocator)
    }

    this.prepareChildScope(node, expression, scope, childScope, path)
    this.compileChildren(node, expression, scope, childScope, path, depth)
    checkCompiledExpression(node, expression)

    if (this.isPackageRegions) {
      collectNodeRegionReads(node)
    }
    inheritCoreType(node)
    return node
  }

  private compileOperationHeader(
    node: CompiledExprNode,
    expression: DslExpression,
    scope: CompilerScope,
    path: string,
  ): void {
    if (node.op === DslOp.READ) {
      this.compileReadHeader(node, expression, scope, path)
      return
    }
    if (node.op === DslOp.LITERAL) {
      node.result = expression.value !== undefined ? classifyValueType(expression.value) : 'any'
      return
    }
    if (node.op === DslOp.INDEX && (!scope.isIteration || scope.isSingleVisit)) {
      throw createCompileError(path, 'index requires an array iteration')
    }
    if (node.op === DslOp.RECUR && !scope.isWalk) {
      throw createCompileError(path, 'recur requires an enclosing walk body')
    }
    if (
      (node.op === DslOp.CAPTURE_NATIVE || node.op === DslOp.CAPTURE_SOURCE) &&
      (scope.permissions & DslPermission.CAN_CAPTURE_WIRE) === 0
    ) {
      throw createCompileError(path, 'native capture requires a package wire decoder')
    }
    if (
      (node.op === DslOp.REPLAY_NATIVE || node.op === DslOp.NATIVE_MATCHES) &&
      (scope.permissions & DslPermission.CAN_READ_NATIVE) === 0
    ) {
      throw createCompileError(path, 'native target operations require a package encode program')
    }
    if (DELIVERED_ITEM_OPS.has(node.op)) {
      this.compileDeliveredItemHeader(node, expression, scope, path)
    }
    if (node.op === DslOp.REQUIRE_DISPOSITION) {
      const name = expression.name ?? ''
      if (
        (scope.permissions & DslPermission.CAN_REQUIRE_DISPOSITION) === 0 ||
        !this.streamDispositions.has(name)
      ) {
        throw createCompileError(
          `${path}/name`,
          'requires a declared stream disposition in a target event program',
        )
      }
      node.literalText = name
      scope.streamPrimitiveState.hasUsedStreamPrimitive = true
    }
    if (STREAM_PRIMITIVE_OPS.has(node.op)) {
      this.compileStreamPrimitiveHeader(node, expression, scope, path)
    }
    this.compileIndexOpHeader(node, expression, scope, path)
  }

  private compileDeliveredItemHeader(
    node: CompiledExprNode,
    expression: DslExpression,
    scope: CompilerScope,
    path: string,
  ): void {
    const canReadOut = (scope.permissions & DslPermission.CAN_READ_OUTPUT_STREAM) !== 0
    const canReadNative = (scope.permissions & DslPermission.CAN_READ_NATIVE_FRAME) !== 0
    if (!canReadOut || canReadNative) {
      throw createCompileError(
        path,
        'delivered item access requires an event encoder, outside native observation',
      )
    }
    const namespace = expression.namespace ?? ''
    if (!DEFINITION_IDENTIFIER_PATTERN.test(namespace)) {
      throw createCompileError(`${path}/namespace`, 'requires a fixed namespace identifier')
    }
    if (!scope.outputNamespaces.has(namespace)) {
      throw createCompileError(
        `${path}/namespace`,
        'namespace is not declared by the final wire contract',
      )
    }
    node.streamNamespace = namespace
  }

  private compileStreamPrimitiveHeader(
    node: CompiledExprNode,
    expression: DslExpression,
    scope: CompilerScope,
    path: string,
  ): void {
    const canUse = (scope.permissions & DslPermission.CAN_USE_STREAM_PRIMITIVES) !== 0
    const canWrite = (scope.permissions & DslPermission.CAN_WRITE_STREAM_INDEXES) !== 0
    if (!canUse || !canWrite) {
      throw createCompileError(path, 'stream primitives require an event program')
    }
    scope.streamPrimitiveState.hasUsedStreamPrimitive = true
    if (!TRACKED_CHANNEL_OPS.has(node.op)) {
      return
    }
    const name = expression.name ?? ''
    if (!DEFINITION_IDENTIFIER_PATTERN.test(name)) {
      throw createCompileError(`${path}/name`, 'expected a fixed tracker channel identifier')
    }
    let channelPrefix = node.op
    if (node.op === DslOp.PROJECT_RANGE) {
      channelPrefix = DslOp.TRACK_POSITION
    } else if (node.op === DslOp.RESUME_TEXT) {
      channelPrefix = DslOp.TRACK_TEXT
    } else if (node.op === DslOp.RESUME_TOOL) {
      channelPrefix = DslOp.TRACK_TOOL
    }
    const channelKey = `${channelPrefix}:${name}`
    if (
      !scope.trackerChannels.has(channelKey) &&
      scope.trackerChannels.size >= MAX_STREAM_TRACKERS_PER_ITEM
    ) {
      throw createCompileError(
        `${path}/name`,
        `stream programs support at most ${MAX_STREAM_TRACKERS_PER_ITEM} fixed tracker channels`,
      )
    }
    scope.trackerChannels.add(channelKey)
    node.trackerName = name
  }

  private compileIndexOpHeader(
    node: CompiledExprNode,
    expression: DslExpression,
    scope: CompilerScope,
    path: string,
  ): void {
    if (node.op === DslOp.INDEX_VALUES) {
      const slot = scope.streamIndexes.get(expression.name ?? '')
      if (slot === undefined) {
        throw createCompileError(
          `${path}/name`,
          'index_values requires a declared persistent index',
        )
      }
      node.storageSlot = slot
      node.isStreamIndex = true
      return
    }
    if (
      node.op !== DslOp.REMEMBER &&
      node.op !== DslOp.RECALL &&
      node.op !== DslOp.FORGET &&
      node.op !== DslOp.INDEX_SIZE
    ) {
      return
    }
    const name = expression.name ?? ''
    let slot = scope.indexes.get(name)
    if (slot === undefined) {
      if (node.op === DslOp.FORGET) {
        throw createCompileError(`${path}/name`, 'forget requires a lexical index')
      }
      slot = scope.streamIndexes.get(name)
      if (slot === undefined) {
        throw createCompileError(`${path}/name`, 'index is not declared in this scope')
      }
      if (
        node.op === DslOp.REMEMBER &&
        (scope.permissions & DslPermission.CAN_WRITE_STREAM_INDEXES) === 0
      ) {
        throw createCompileError(
          `${path}/name`,
          'persistent index writes require the event program',
        )
      }
      node.isStreamIndex = true
    }
    node.storageSlot = slot
  }

  private compileReadHeader(
    node: CompiledExprNode,
    expression: DslExpression,
    scope: CompilerScope,
    path: string,
  ): void {
    let pointer: readonly string[]
    try {
      pointer = parseJsonPointer(expression.path ?? '')
    } catch (error) {
      throw createCompileError(
        `${path}/path`,
        error instanceof Error ? error.message : 'invalid JSON pointer',
        error,
      )
    }
    node.from = node.from || 'input'
    if (!READ_SCOPE_SET.has(node.from)) {
      throw createCompileError(`${path}/from`, 'unknown input scope')
    }
    if (node.from === 'item' && !scope.isIteration) {
      throw createCompileError(`${path}/from`, 'item requires an array iteration')
    }

    let schema = scope.input
    let coreType = scope.coreInput

    switch (node.from) {
      case 'root':
        if (scope.hasInputScope) {
          schema = scope.root
          coreType = scope.coreRoot
        } else if (scope.root !== undefined) {
          schema = scope.root
        }
        break
      case 'item':
        schema = scope.item
        coreType = scope.coreItem
        break
      case 'context':
        schema = undefined
        coreType = undefined
        break
      case 'state': {
        const [slotName] = pointer
        if (slotName === undefined) {
          throw createCompileError(`${path}/path`, 'state reads require a declared slot')
        }
        const slot = scope.stateSlots.get(slotName)
        if (slot === undefined) {
          throw createCompileError(
            `${path}/path`,
            'state slot is not declared in this event direction',
          )
        }
        node.storageSlot = slot.slot
        node.bindingName = slotName
        schema = slot.schema
        coreType = undefined
        pointer = pointer.slice(1)
        break
      }
      case 'runtime': {
        const runtimeResult = resolveRuntimeReadType(expression.path ?? '', pointer, scope, path)
        node.result = runtimeResult.result
        schema = undefined
        coreType = runtimeResult.coreType
        pointer = runtimeResult.pointer
        break
      }
      case 'binding': {
        const name = expression.name ?? ''
        const binding = scope.bindings.get(name)
        if (binding === undefined) {
          throw createCompileError(`${path}/name`, 'binding is not declared in this scope')
        }
        node.storageSlot = binding.slot
        node.bindingName = name
        schema = binding.schema
        coreType = binding.coreType
        if (pointer.length === 0) {
          node.result = binding.result
        }
        break
      }
    }

    node.pointer = pointer
    const fieldSchema = resolveDslSchemaAtPointer(schema, pointer, `${path}/path`)
    if (fieldSchema !== undefined) {
      node.result = fieldSchema.type
      node.schema = fieldSchema
    }
    node.coreType = resolveCoreTypeAtPointer(coreType, pointer)
    if (this.isPackageRegions) {
      const readInfo = computeReadRegion(scope, node.from, node.pointer, node.bindingName)
      node.origin = readInfo.origin
      node.regionReads = readInfo.reads
    }
  }

  private prepareChildScope(
    node: CompiledExprNode,
    expression: DslExpression,
    scope: CompilerScope,
    childScope: CompilerScope,
    path: string,
  ): void {
    if (node.op === DslOp.WITH_INPUT && node.source !== undefined) {
      if (!scope.hasInputScope) {
        childScope.coreRoot = scope.coreInput
        if (childScope.root === undefined) {
          childScope.root = scope.input
        }
        childScope.hasInputScope = true
      }
      childScope.input = node.source.schema
      childScope.coreInput = node.source.coreType
    }
    if (node.op === DslOp.WITH_INDEX) {
      const name = expression.name ?? ''
      if (!DEFINITION_IDENTIFIER_PATTERN.test(name)) {
        throw createCompileError(`${path}/name`, 'expected an index identifier')
      }
      node.storageSlot = scope.indexDepth
      const nextIndexes = new Map(scope.indexes)
      nextIndexes.set(name, node.storageSlot)
      childScope.indexDepth = scope.indexDepth + 1
      childScope.indexes = nextIndexes
    }
    if (node.op === DslOp.WALK || node.op === DslOp.VISIT) {
      childScope.isWalk = true
      childScope.walkCoreItem = undefined
    }
    if (node.op === DslOp.VISIT && node.source !== undefined) {
      childScope.isIteration = true
      childScope.item = node.source.schema
      childScope.coreItem = node.source.coreType
      childScope.walkCoreItem = node.source.coreType
      childScope.isSingleVisit = true
    }
    if (node.op === DslOp.LET && node.source !== undefined) {
      const name = expression.name ?? ''
      if (!DEFINITION_IDENTIFIER_PATTERN.test(name)) {
        throw createCompileError(`${path}/name`, 'expected a binding identifier')
      }
      node.storageSlot = scope.bindingDepth
      const nextBindings = new Map(scope.bindings)
      nextBindings.set(name, {
        slot: node.storageSlot,
        result: node.source.result,
        schema: node.source.schema,
        coreType: node.source.coreType,
        origin: node.source.origin,
        reads: { ...node.source.regionReads },
      })
      childScope.bindingDepth = scope.bindingDepth + 1
      childScope.bindings = nextBindings
    }
    if (ITERATION_OPS.has(node.op) && node.source !== undefined) {
      if (!isJsonTypeAssignable(node.source.result, 'array')) {
        throw createCompileError(`${path}/source`, 'source must produce an array')
      }
      childScope.isIteration = true
      childScope.isSingleVisit = false
      childScope.item = undefined
      childScope.coreItem = undefined
      if (
        node.op !== DslOp.WALK ||
        (this.isPackageRegions &&
          (childScope.regions.kind === 'core' ||
            node.source.coreType === CORE_TYPE_NODE_ARRAY ||
            node.source.coreType === CORE_TYPE_TOOL_ARRAY))
      ) {
        childScope.coreItem = coreArrayElementType(node.source.coreType)
      }
      if (
        (expression.source?.op === DslOp.READ || node.source.op === DslOp.KEYS) &&
        node.source.schema !== undefined
      ) {
        childScope.item = node.source.schema.items
      }
    }
  }

  private compileChildren(
    node: CompiledExprNode,
    expression: DslExpression,
    scope: CompilerScope,
    childScope: CompilerScope,
    path: string,
    depth: number,
  ): void {
    if (expression.body !== undefined) {
      node.body = this.compileAst(expression.body, `${path}/body`, childScope, depth + 1)
    }
    if (expression.when !== undefined) {
      node.when = this.compileAst(expression.when, `${path}/when`, childScope, depth + 1)
      if (this.isPackageRegions && node.op === DslOp.IF) {
        addRegionGuard(childScope.regions, node.when)
      }
    }
    if (expression.thenBranch !== undefined) {
      node.thenBranch = this.compileAst(
        expression.thenBranch,
        `${path}/then`,
        childScope,
        depth + 1,
      )
    }
    if (expression.otherwise !== undefined) {
      node.otherwise = this.compileAst(
        expression.otherwise,
        `${path}/otherwise`,
        childScope,
        depth + 1,
      )
    }
    if (expression.fields !== undefined) {
      const sortedKeys = sortStrings(Object.keys(expression.fields))
      const compiledFields = new Map<string, CompiledExprNode>()
      for (const key of sortedKeys) {
        const fieldExpression = expression.fields[key]
        if (fieldExpression === undefined) {
          continue
        }
        compiledFields.set(
          key,
          this.compileAst(
            fieldExpression,
            `${path}/fields/${escapeJsonPointerToken(key)}`,
            scope,
            depth + 1,
          ),
        )
      }
      node.fieldKeys = sortedKeys
      node.fields = compiledFields
    }
    if (expression.items !== undefined) {
      node.items = expression.items.map((item, index) =>
        this.compileAst(item, `${path}/items/${index}`, scope, depth + 1),
      )
    }
    if (expression.cases !== undefined) {
      const compiledCases = new Map<string, CompiledExprNode>()
      for (const key of sortStrings(Object.keys(expression.cases))) {
        const caseExpression = expression.cases[key]
        if (caseExpression === undefined) {
          continue
        }
        compiledCases.set(
          key,
          this.compileAst(
            caseExpression,
            `${path}/cases/${escapeJsonPointerToken(key)}`,
            childScope,
            depth + 1,
          ),
        )
      }
      node.cases = compiledCases
    }
    if (expression.values !== undefined) {
      const valueMap = new Map<string, JsonValue>()
      for (const [key, entryValue] of Object.entries(expression.values)) {
        valueMap.set(key, entryValue)
      }
      node.values = valueMap
    }
  }

  private compileReference(
    name: string,
    callPath: string,
    scope: CompilerScope,
    depth: number,
  ): CompiledExprNode {
    const rawDef = this.rawReferences[name]
    if (rawDef === undefined || this.resolving.has(name)) {
      throw createCompileError(`${callPath}/ref`, `unknown or recursive expression "${name}"`)
    }
    this.used.add(name)
    let definition = this.parsedReferences.get(name)
    if (definition === undefined) {
      const defPath = `${DEFAULT_EXPRESSIONS_PATH}/${escapeJsonPointerToken(name)}`
      definition = isParsedExpression(rawDef) ? rawDef : parseDslExpression(rawDef, defPath)
      this.parsedReferences.set(name, definition)
    }

    const cacheKey = this.buildReferenceCacheKey(name, scope)
    const bucket = this.instances.get(cacheKey)
    if (bucket !== undefined) {
      for (const cached of bucket) {
        if (!matchesReferenceScope(cached, scope)) {
          continue
        }
        const maxDepth = depth + cached.expansionDepth
        if (maxDepth > this.limits.depth) {
          throw createDslError(
            IssueCode.LIMIT_EXCEEDED,
            callPath,
            `referenced program exceeds expression depth limit (${maxDepth}/${this.limits.depth})`,
            { stage: COMPILE_STAGE },
          )
        }
        if (maxDepth > this.maximumDepth) {
          this.maximumDepth = maxDepth
        }
        return cached.node
      }
    }

    this.resolving.add(name)
    const parentDepth = this.maximumDepth
    this.maximumDepth = depth
    let compiled: CompiledExprNode
    try {
      const refPath = formatReferencePath(callPath, name)
      compiled = this.compileAst(definition, refPath, scope, depth + 1)
    } finally {
      this.resolving.delete(name)
    }
    const expansionDepth = this.maximumDepth - depth
    this.maximumDepth = Math.max(parentDepth, this.maximumDepth)

    const isIndependent = this.checkScopeIndependence(compiled)
    this.independentReferences.set(name, isIndependent)
    const entry: CachedReference = {
      node: compiled,
      expansionDepth,
      isScopeIndependent: isIndependent,
      bindings: scope.bindings,
      stateSlots: scope.stateSlots,
      indexes: scope.indexes,
      streamIndexes: scope.streamIndexes,
      trackers: new Set(scope.trackerChannels),
      namespaces: scope.outputNamespaces,
    }
    const finalKey = this.buildReferenceCacheKey(name, scope)
    const targetBucket = this.instances.get(finalKey)
    if (targetBucket !== undefined) {
      targetBucket.push(entry)
    } else {
      this.instances.set(finalKey, [entry])
    }
    return compiled
  }

  private buildReferenceCacheKey(name: string, scope: CompilerScope): string {
    const isIndependent = this.independentReferences.get(name) === true
    const bindDepth = isIndependent ? 0 : scope.bindingDepth
    const idxDepth = isIndependent ? 0 : scope.indexDepth
    const regionPart = `${scope.regions.kind}:${scope.regions.active}:${scope.regions.isRebased ? 1 : 0}:${scope.regions.hasNonlocalGuard ? 1 : 0}`
    const flags = `${scope.permissions}:${scope.isWireContract ? 1 : 0}:${scope.hasInputScope ? 1 : 0}:${scope.isIteration ? 1 : 0}:${scope.isSingleVisit ? 1 : 0}:${scope.isWalk ? 1 : 0}`
    return `${name}|${flags}|${bindDepth}|${idxDepth}|${regionPart}|${scope.coreInput ?? ''}|${scope.coreItem ?? ''}|${scope.walkCoreItem ?? ''}`
  }

  private checkScopeIndependence(node: CompiledExprNode | undefined): boolean {
    if (node === undefined) {
      return true
    }
    const cached = this.independentNodes.get(node)
    if (cached !== undefined) {
      return cached
    }
    this.independentNodes.set(node, false)
    if (node.op === DslOp.READ) {
      if (!SCOPE_INDEPENDENT_READ_SCOPES.has(node.from)) {
        return false
      }
    } else if (!SCOPE_INDEPENDENT_OPS.has(node.op)) {
      return false
    }
    for (const child of [node.source, node.body, node.when, node.thenBranch, node.otherwise]) {
      if (!this.checkScopeIndependence(child)) {
        return false
      }
    }
    if (node.fields !== undefined) {
      for (const child of node.fields.values()) {
        if (!this.checkScopeIndependence(child)) {
          return false
        }
      }
    }
    if (node.items !== undefined) {
      for (const child of node.items) {
        if (!this.checkScopeIndependence(child)) {
          return false
        }
      }
    }
    if (node.cases !== undefined) {
      for (const child of node.cases.values()) {
        if (!this.checkScopeIndependence(child)) {
          return false
        }
      }
    }
    this.independentNodes.set(node, true)
    return true
  }
}

function createCompiledExprNode(
  expression: DslExpression,
  path: string,
  result: JsonSchemaType,
): CompiledExprNode {
  return {
    op: expression.op,
    path,
    rawPath: expression.path ?? '',
    pointer: [],
    from: expression.from ?? '',
    bindingName: '',
    storageSlot: 0,
    isStreamIndex: false,
    isRequired: expression.required === true,
    value: expression.value,
    literalText: '',
    keys: [],
    values: undefined,
    to: expression.to,
    policy: expression.policy ?? '',
    operation: expression.operation ?? '',
    trackerName: '',
    streamNamespace: '',
    onConflict: undefined,
    fieldCheck: undefined,
    nativeLocation: undefined,
    rejection: undefined,
    result,
    schema: undefined,
    coreType: undefined,
    origin: EMPTY_REGION_ORIGIN,
    regionReads: { walk: 0, isWhole: false },
    region: undefined,
    source: undefined,
    body: undefined,
    when: undefined,
    thenBranch: undefined,
    otherwise: undefined,
    fields: undefined,
    fieldKeys: [],
    items: undefined,
    cases: undefined,
  }
}

function isParsedExpression(value: JsonValue | DslExpression): value is DslExpression {
  return typeof value === 'object' && value !== null && 'presentMask' in value && 'op' in value
}

function matchesReferenceScope(cached: CachedReference, scope: CompilerScope): boolean {
  if (cached.isScopeIndependent) {
    return true
  }
  return (
    areMapsShallowEqual(cached.bindings, scope.bindings) &&
    areMapsShallowEqual(cached.stateSlots, scope.stateSlots) &&
    areMapsShallowEqual(cached.indexes, scope.indexes) &&
    areMapsShallowEqual(cached.streamIndexes, scope.streamIndexes) &&
    areSetsEqual(cached.trackers, scope.trackerChannels) &&
    areMapsShallowEqual(cached.namespaces, scope.outputNamespaces)
  )
}

function areMapsShallowEqual<K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>): boolean {
  if (left.size !== right.size) {
    return false
  }
  for (const [key, value] of left) {
    if (right.get(key) !== value) {
      return false
    }
  }
  return true
}

function areSetsEqual<T>(left: ReadonlySet<T>, right: ReadonlySet<T>): boolean {
  if (left.size !== right.size) {
    return false
  }
  for (const item of left) {
    if (!right.has(item)) {
      return false
    }
  }
  return true
}

function formatReferencePath(callPath: string, name: string): string {
  let base = '/expressions/'
  if (callPath.startsWith('/spec/')) {
    base = '/spec/expressions/'
  } else if (callPath.startsWith('/mapping/')) {
    base = '/mapping/expressions/'
  }
  return `${base}${escapeJsonPointerToken(name)}`
}

function resolveRuntimeReadType(
  rawPath: string,
  pointer: readonly string[],
  scope: CompilerScope,
  exprPath: string,
): { result: JsonSchemaType; coreType: string | undefined; pointer: string[] } {
  const canReadRuntime = (scope.permissions & DslPermission.CAN_READ_RUNTIME) !== 0
  let matched: (typeof RUNTIME_PATH_ALLOWLIST)[number] | undefined
  for (const spec of RUNTIME_PATH_ALLOWLIST) {
    const isMatch = spec.isPrefix
      ? rawPath === spec.path || rawPath.startsWith(`${spec.path}/`)
      : rawPath === spec.path
    if (!isMatch) {
      continue
    }
    const hasSpecificPerm = (scope.permissions & spec.permission) !== 0
    const isAllowed = spec.shouldRequireRuntimeFallback
      ? canReadRuntime && hasSpecificPerm
      : canReadRuntime || hasSpecificPerm
    if (!isAllowed) {
      throw createCompileError(
        `${exprPath}/from`,
        'runtime metadata requires a package mapping program or effect',
      )
    }
    matched = spec
    break
  }
  if (matched === undefined) {
    if (!canReadRuntime) {
      throw createCompileError(
        `${exprPath}/from`,
        'runtime metadata requires a package mapping program or effect',
      )
    }
    throw createCompileError(`${exprPath}/path`, 'unknown runtime metadata field')
  }
  if (matched.path === RUNTIME_FRAME_USAGE_PATH) {
    const tail = pointer.slice(2)
    const [usageField] = tail
    if (usageField !== undefined && !VALID_FRAME_USAGE_KEYS.has(usageField)) {
      throw createCompileError(
        `${exprPath}/path`,
        'frame usage exposes only declared numeric counters',
      )
    }
    return { result: 'any', coreType: CORE_TYPE_USAGE, pointer: tail }
  }
  return { result: matched.result, coreType: undefined, pointer: [...pointer] }
}

function resolveDslSchemaAtPointer(
  schema: ValueSchema | undefined,
  pointer: readonly string[],
  errorPath: string,
): ValueSchema | undefined {
  let current = schema
  for (const token of pointer) {
    if (current === undefined || current.type === 'any') {
      return undefined
    }
    if (current.type === 'array') {
      if (!NON_NEGATIVE_INTEGER_PATTERN.test(token)) {
        throw createCompileError(errorPath, 'array pointer index must be a nonnegative integer')
      }
      current = current.items
      continue
    }
    if (current.type !== 'object') {
      throw createCompileError(errorPath, 'cannot traverse scalar field')
    }
    const child = current.properties?.[token]
    if (child === undefined) {
      if (current.allowUnknown === true) {
        return undefined
      }
      throw createCompileError(errorPath, `field "${token}" is not declared by the input schema`)
    }
    current = child
  }
  return current
}

function resolveCorePropertyType(current: string, part: string): string | undefined {
  switch (current) {
    case CORE_TYPE_REQUEST:
    case CORE_TYPE_RESPONSE:
      if (part === 'tools' && current === CORE_TYPE_REQUEST) return CORE_TYPE_TOOL_ARRAY
      if (part === 'content') return CORE_TYPE_NODE_ARRAY
      if (part === 'native') return CORE_TYPE_NATIVE
      if (part === 'usage') return CORE_TYPE_USAGE
      return undefined
    case CORE_TYPE_TOOL:
      return part === 'native' ? CORE_TYPE_NATIVE : undefined
    case CORE_TYPE_EVENT:
      if (part === 'item') return CORE_TYPE_NODE
      if (part === 'request') return CORE_TYPE_REQUEST
      if (part === 'response') return CORE_TYPE_RESPONSE
      if (part === 'native') return CORE_TYPE_NATIVE
      if (part === 'usage') return CORE_TYPE_USAGE
      return undefined
    case CORE_TYPE_NODE:
      if (part === 'children' || part === 'reasoningContent') return CORE_TYPE_NODE_ARRAY
      if (part === 'native') return CORE_TYPE_NATIVE
      if (part === 'source' || part === 'provenance') return CORE_TYPE_PROVENANCE
      return undefined
    case CORE_TYPE_NATIVE:
      return part === 'source' ? CORE_TYPE_PROVENANCE : undefined
    default:
      return undefined
  }
}

function resolveCoreTypeAtPointer(
  coreType: string | undefined,
  pointer: readonly string[],
): string | undefined {
  if (coreType === undefined || pointer.length === 0) {
    return coreType
  }
  let current: string | undefined = coreType
  for (const part of pointer) {
    if (current === undefined) {
      return undefined
    }
    if (current.endsWith('[]')) {
      current = NON_NEGATIVE_INTEGER_PATTERN.test(part) ? current.slice(0, -2) : undefined
      continue
    }
    current = resolveCorePropertyType(current, part)
  }
  return current
}

function isEmptyArrayExprNode(branch: CompiledExprNode | undefined): boolean {
  return (
    branch !== undefined &&
    ((branch.op === DslOp.ARRAY && (branch.items?.length ?? 0) === 0) ||
      (branch.op === DslOp.LITERAL && branch.value?.raw.trim() === EMPTY_ARRAY_LITERAL))
  )
}

function inheritCoreType(node: CompiledExprNode): void {
  if (NON_CORE_INHERIT_OPS.has(node.op) && node.body !== undefined) {
    node.coreType = node.body.coreType
  } else if (
    (node.op === DslOp.CHECK_USAGE || node.op === DslOp.FILTER) &&
    node.source !== undefined
  ) {
    node.coreType = node.source.coreType
  } else if (node.op === DslOp.GROUP_RUNS && node.source?.coreType !== undefined) {
    node.coreType = `${node.source.coreType}[]`
  } else if (node.op === DslOp.IF && node.thenBranch !== undefined) {
    const thenCore = node.thenBranch.coreType
    const elseCore = node.otherwise?.coreType
    if (
      thenCore !== undefined &&
      (elseCore === thenCore ||
        node.otherwise === undefined ||
        isEmptyArrayExprNode(node.otherwise))
    ) {
      node.coreType = thenCore
    } else if (elseCore !== undefined && isEmptyArrayExprNode(node.thenBranch)) {
      node.coreType = elseCore
    }
  }
}

function validateFieldDiagnostic(
  diagnostic: DslFieldDiagnostic | undefined,
  path: string,
): DslFieldDiagnostic {
  if (diagnostic === undefined) {
    throw createCompileError(path, 'requires a diagnostic object')
  }
  if (!VALID_DIAGNOSTIC_CODES.has(diagnostic.code)) {
    throw createCompileError(`${path}/code`, 'unsupported diagnostic classification')
  }
  if (!VALID_DIAGNOSTIC_STAGES.has(diagnostic.stage)) {
    throw createCompileError(`${path}/stage`, 'requires wire, evaluate or runtime')
  }
  try {
    parseJsonPointer(diagnostic.pathPrefix)
  } catch (error) {
    throw createCompileError(
      `${path}/pathPrefix`,
      error instanceof Error ? error.message : 'invalid JSON pointer',
      error,
    )
  }
  if (diagnostic.reason.trim().length === 0) {
    throw createCompileError(`${path}/reason`, 'requires a static explanation')
  }
  return diagnostic
}

function compileFieldCheck(expression: DslExpression, path: string): CompiledObjectFieldCheck {
  const policy = expression.policy ?? ''
  if (!VALID_FIELD_CHECK_POLICIES.has(policy)) {
    throw createCompileError(`${path}/policy`, 'expected member or leaf')
  }
  const diagnostic = validateFieldDiagnostic(expression.onUnknown, `${path}/onUnknown`)
  const keys = new Set<string>()
  for (const key of expression.keys ?? []) {
    if (keys.has(key)) {
      throw createCompileError(`${path}/keys`, 'duplicate member name')
    }
    keys.add(key)
  }
  const prefixes: string[] = []
  for (const prefix of expression.prefixes ?? []) {
    if (prefix.length === 0 || prefixes.includes(prefix)) {
      throw createCompileError(`${path}/prefixes`, 'prefixes must be nonempty and unique')
    }
    prefixes.push(prefix)
  }
  return { keys, prefixes, isLeaf: policy === 'leaf', diagnostic }
}

function checkCompiledExpression(node: CompiledExprNode, expression: DslExpression): void {
  if (node.when !== undefined && !isJsonTypeAssignable(node.when.result, 'boolean')) {
    throw createCompileError(node.path, 'condition must produce a boolean')
  }
  if (checkStreamAndSemanticExpression(node)) {
    return
  }
  if (checkControlAndNativeExpression(node, expression)) {
    return
  }
  if (checkStringAndPredicateExpression(node)) {
    return
  }
  checkContainerExpression(node, expression)
}

function checkStreamAndSemanticExpression(node: CompiledExprNode): boolean {
  const sourceNode = node.source
  const items = node.items ?? []
  switch (node.op) {
    case DslOp.CHECK_LINKS:
      if (
        !sourceNode ||
        !isJsonTypeAssignable(sourceNode.result, 'array') ||
        !VALID_LINK_POLICIES.has(node.policy)
      ) {
        throw createCompileError(
          node.path,
          'check_links requires an ordered record array and key, unique_group or fifo_group policy',
        )
      }
      return true
    case DslOp.CHECK_USAGE:
      if (
        !sourceNode ||
        (!isJsonTypeAssignable(sourceNode.result, 'object') && sourceNode.result !== 'null')
      ) {
        throw createCompileError(node.path, 'check_usage requires a core usage object or null')
      }
      node.result = sourceNode.result
      node.schema = sourceNode.schema
      node.coreType = sourceNode.coreType
      return true
    case DslOp.MERGE_USAGE:
      if (items.length < 2) {
        throw createCompileError(node.path, 'merge_usage requires at least two snapshots')
      }
      for (const item of items) {
        if (!isJsonTypeAssignable(item.result, 'object') && item.result !== 'null') {
          throw createCompileError(
            node.path,
            'merge_usage snapshots must be core usage objects or null',
          )
        }
      }
      return true
    case DslOp.READ_DELIVERED_ITEM:
      if (!sourceNode || !isJsonTypeAssignable(sourceNode.result, 'string')) {
        throw createCompileError(node.path, 'read_delivered_item requires a string wire identity')
      }
      return true
    case DslOp.POINTER_JOIN:
      if (!sourceNode || !isJsonTypeAssignable(sourceNode.result, 'string')) {
        throw createCompileError(node.path, 'pointer_join requires a string pointer prefix')
      }
      for (const item of items) {
        if (!isJsonTypeAssignable(item.result, 'string')) {
          throw createCompileError(node.path, 'pointer_join segments must be strings')
        }
      }
      return true
    case DslOp.RESUME_TEXT:
    case DslOp.RESUME_TOOL:
      if (
        !sourceNode ||
        !isJsonTypeAssignable(sourceNode.result, 'string') ||
        !node.body ||
        !isJsonTypeAssignable(node.body.result, 'string')
      ) {
        throw createCompileError(
          node.path,
          `${node.op} requires string tracker and wire identities`,
        )
      }
      return true
    case DslOp.TRACK_TOOL:
      if (
        !sourceNode ||
        !isJsonTypeAssignable(sourceNode.result, 'string') ||
        !node.body ||
        !isJsonTypeAssignable(node.body.result, 'object')
      ) {
        throw createCompileError(
          node.path,
          'track_tool requires a string key and an observation object',
        )
      }
      return true
    case DslOp.BUFFER_TEXT:
    case DslOp.BUFFER_ARRAY: {
      const expected = node.op === DslOp.BUFFER_ARRAY ? 'array' : 'string'
      if (!sourceNode || !isJsonTypeAssignable(sourceNode.result, 'string')) {
        throw createCompileError(node.path, 'buffer requires a string item key')
      }
      if (!VALID_BUFFER_OPS.has(node.operation)) {
        throw createCompileError(node.path, `unknown buffer operation "${node.operation}"`)
      }
      if (node.operation === 'append' || node.operation === 'snapshot') {
        if (!node.body || !isJsonTypeAssignable(node.body.result, expected)) {
          throw createCompileError(node.path, `buffer update requires a ${expected} body`)
        }
        node.result = expected
      } else {
        if (node.body !== undefined) {
          throw createCompileError(node.path, 'buffer observation cannot declare a body')
        }
        node.result =
          node.operation === 'length' ? 'integer' : node.operation === 'release' ? 'any' : expected
      }
      return true
    }
    case DslOp.TRACK_TEXT:
      if (
        !sourceNode ||
        !isJsonTypeAssignable(sourceNode.result, 'string') ||
        !node.body ||
        !isJsonTypeAssignable(node.body.result, 'string') ||
        !VALID_DELTA_POLICIES.has(node.policy)
      ) {
        throw createCompileError(
          node.path,
          'track_text requires a string key, text body and explicit delta or snapshot policy',
        )
      }
      return true
    case DslOp.TRACK_ARRAY:
      if (
        !sourceNode ||
        !isJsonTypeAssignable(sourceNode.result, 'string') ||
        !node.body ||
        !isJsonTypeAssignable(node.body.result, 'array') ||
        !VALID_DELTA_POLICIES.has(node.policy)
      ) {
        throw createCompileError(
          node.path,
          'track_array requires a string key, array body and explicit delta or snapshot policy',
        )
      }
      return true
    case DslOp.REQUIRE_DISPOSITION:
      if (!sourceNode || !isJsonTypeAssignable(sourceNode.result, 'string')) {
        throw createCompileError(node.path, 'require_disposition requires a diagnostic path string')
      }
      return true
    case DslOp.TRACK_POSITION:
      if (
        !sourceNode ||
        !isJsonTypeAssignable(sourceNode.result, 'string') ||
        !node.body ||
        !isJsonTypeAssignable(node.body.result, 'integer')
      ) {
        throw createCompileError(
          node.path,
          'track_position requires a string key and an integer length',
        )
      }
      return true
    case DslOp.PROJECT_RANGE:
      if (
        !sourceNode ||
        !isJsonTypeAssignable(sourceNode.result, 'string') ||
        !node.body ||
        !isJsonTypeAssignable(node.body.result, 'object')
      ) {
        throw createCompileError(
          node.path,
          'project_range requires a string key and a range object',
        )
      }
      return true
    case DslOp.RESOLVE_ITEM:
      if (!sourceNode || !isJsonTypeAssignable(sourceNode.result, 'object')) {
        throw createCompileError(node.path, 'resolve_item requires an identity object')
      }
      return true
    default:
      return false
  }
}

function checkControlAndNativeExpression(
  node: CompiledExprNode,
  expression: DslExpression,
): boolean {
  const sourceNode = node.source
  switch (node.op) {
    case DslOp.REJECT: {
      const diagnosticSpec = expression.diagnostic
      const reason = expression.reason
      if (diagnosticSpec === undefined || !reason || reason.trim().length === 0) {
        throw createCompileError(node.path, 'reject requires a static diagnostic and reason')
      }
      const hasPath = Boolean(expression.path) || hasExpressionField(expression.presentMask, 'path')
      if (hasPath === (sourceNode !== undefined)) {
        throw createCompileError(node.path, 'reject requires exactly one of path or source')
      }
      if (sourceNode !== undefined && !isJsonTypeAssignable(sourceNode.result, 'string')) {
        throw createCompileError(
          node.path,
          'reject source must produce a diagnostic pointer string',
        )
      }
      if (diagnosticSpec.path) {
        throw createCompileError(
          node.path,
          'reject uses path on the expression, not inside diagnostic',
        )
      }
      const diagnostic = { ...diagnosticSpec, path: expression.path }
      validateBoundaryDiagnostic(diagnostic, `${node.path}/diagnostic`)
      node.rejection = { diagnostic, reason }
      return true
    }
    case DslOp.REPLAY_NATIVE:
    case DslOp.NATIVE_MATCHES: {
      if (!sourceNode || !isJsonTypeAssignable(sourceNode.result, 'object')) {
        throw createCompileError(node.path, 'native source must produce an object')
      }
      const expectedCore =
        node.op === DslOp.NATIVE_MATCHES ? CORE_TYPE_PROVENANCE : CORE_TYPE_NATIVE
      if (sourceNode.coreType !== expectedCore) {
        throw createCompileError(
          node.path,
          `native target source requires an unchanged core ${expectedCore} read`,
        )
      }
      if (node.op === DslOp.NATIVE_MATCHES) {
        if (node.operation !== 'array_item' && node.operation !== 'array_item_field') {
          throw createCompileError(
            node.path,
            'native_matches requires array_item or array_item_field operation',
          )
        }
        if ((node.operation === 'array_item_field') !== Boolean(expression.name)) {
          throw createCompileError(
            node.path,
            'native_matches name is required only for array_item_field',
          )
        }
        parseJsonPointer(expression.path ?? '')
        node.nativeLocation = {
          prefix: `${expression.path ?? ''}/`,
          suffix:
            node.operation === 'array_item_field'
              ? `/${escapeJsonPointerToken(expression.name ?? '')}`
              : '',
        }
      }
      return true
    }
    case DslOp.CAPTURE_NATIVE:
    case DslOp.CAPTURE_SOURCE:
    case DslOp.IS_CARRIER:
      if (
        !sourceNode ||
        sourceNode.op !== DslOp.READ ||
        !WIRE_CAPTURE_SCOPES.has(sourceNode.from)
      ) {
        throw createCompileError(node.path, 'native capture requires a read from the original wire')
      }
      return true
    case DslOp.LET:
    case DslOp.REMEMBER:
    case DslOp.VISIT:
    case DslOp.WITH_INPUT:
      if (node.body !== undefined) {
        node.result = node.body.result
        node.schema = node.body.schema
      }
      return true
    case DslOp.WITH_INDEX:
      if (expression.keyMode !== 'raw_json' || !VALID_INDEX_POLICIES.has(node.policy)) {
        throw createCompileError(
          node.path,
          'with_index requires raw_json keys and last, first or reject duplicate policy',
        )
      }
      if (node.body !== undefined) {
        node.result = node.body.result
        node.schema = node.body.schema
      }
      return true
    case DslOp.RECALL:
      if (!VALID_RECALL_POLICIES.has(node.policy)) {
        throw createCompileError(node.path, 'recall requires omit or reject missing-key policy')
      }
      return true
    case DslOp.RECUR:
      if (!sourceNode || !isJsonTypeAssignable(sourceNode.result, 'array')) {
        throw createCompileError(node.path, 'recur source must produce an array')
      }
      return true
    case DslOp.FLATMAP:
      if (!node.body || !isJsonTypeAssignable(node.body.result, 'array')) {
        throw createCompileError(node.path, 'flatmap body must produce an array')
      }
      return true
    case DslOp.CHOOSE:
    case DslOp.ENUM:
      if (!sourceNode || !isJsonTypeAssignable(sourceNode.result, 'string')) {
        throw createCompileError(node.path, 'type/enum discriminator must be a string')
      }
      if (sourceNode.schema?.enum !== undefined && node.otherwise === undefined) {
        for (const member of sourceNode.schema.enum) {
          if (!isStringValue(member)) {
            throw createCompileError(node.path, 'discriminator enum must contain strings')
          }
          const name = decodeStringValue(member)
          const hasBranch =
            node.op === DslOp.CHOOSE
              ? node.cases?.has(name) === true
              : node.values?.has(name) === true
          if (!hasBranch) {
            throw createCompileError(
              node.path,
              `declared discriminator value has no branch: ${name}`,
            )
          }
        }
      }
      return true
    default:
      return false
  }
}

function checkStringAndPredicateExpression(node: CompiledExprNode): boolean {
  const sourceNode = node.source
  const items = node.items ?? []
  switch (node.op) {
    case DslOp.STRIP_PREFIX:
    case DslOp.TRIM_PREFIX: {
      const literalValue = node.value
      if (
        literalValue === undefined ||
        !isStringValue(literalValue) ||
        !sourceNode ||
        !isJsonTypeAssignable(sourceNode.result, 'string')
      ) {
        throw createCompileError(
          node.path,
          `${node.op} requires a nonempty literal string prefix and a string source`,
        )
      }
      const prefix = decodeStringValue(literalValue)
      if (prefix.length === 0) {
        throw createCompileError(
          node.path,
          `${node.op} requires a nonempty literal string prefix and a string source`,
        )
      }
      node.literalText = prefix
      return true
    }
    case DslOp.HAS_PREFIX:
    case DslOp.CONTAINS:
    case DslOp.MATCHES_CHARSET: {
      const literalValue = node.value
      if (
        literalValue === undefined ||
        !isStringValue(literalValue) ||
        !sourceNode ||
        !isJsonTypeAssignable(sourceNode.result, 'string')
      ) {
        throw createCompileError(
          node.path,
          `${node.op} requires a literal string and a string source`,
        )
      }
      const text = decodeStringValue(literalValue)
      if (node.op === DslOp.MATCHES_CHARSET) {
        node.keys = sortStrings(new Set(Array.from(text)))
      } else {
        node.literalText = text
      }
      return true
    }
    case DslOp.LOWER:
    case DslOp.QUOTE_STRING:
    case DslOp.HAS_CONTROL:
    case DslOp.UTF16_LENGTH:
    case DslOp.SPLIT_DATA_URI:
      if (!sourceNode || !isJsonTypeAssignable(sourceNode.result, 'string')) {
        throw createCompileError(node.path, `${node.op} source must produce a string`)
      }
      return true
    case DslOp.EQUAL_TEXT:
      if (items.length !== 2) {
        throw createCompileError(node.path, 'equal_text requires exactly two operands')
      }
      for (const item of items) {
        if (
          !isJsonTypeAssignable(item.result, 'string') &&
          !isJsonTypeAssignable(item.result, 'array')
        ) {
          throw createCompileError(
            node.path,
            'equal_text operands must be strings or arrays of strings',
          )
        }
      }
      return true
    case DslOp.CAST: {
      const targetType = node.to
      if (targetType === undefined || !CAST_TARGET_TYPES.has(targetType)) {
        throw createCompileError(node.path, 'cast supports scalar types only')
      }
      node.result = targetType
      return true
    }
    case DslOp.EQUAL:
      if (items.length !== 2) {
        throw createCompileError(node.path, 'equal requires exactly two operands')
      }
      return true
    case DslOp.INTEGER:
      if (node.operation === 'add') {
        if (items.length < 2) {
          throw createCompileError(node.path, 'integer add requires at least two operands')
        }
        node.result = 'integer'
      } else if (VALID_INTEGER_BINARY_OPS.has(node.operation)) {
        if (items.length !== 2) {
          throw createCompileError(
            node.path,
            `integer ${node.operation} requires exactly two operands`,
          )
        }
        node.result = VALID_INTEGER_ARITH_OPS.has(node.operation) ? 'integer' : 'boolean'
      } else {
        throw createCompileError(
          node.path,
          'integer operation must be add, subtract, multiply, divide, remainder, lt, lte, gt or gte',
        )
      }
      for (const item of items) {
        if (!isJsonTypeAssignable(item.result, 'number')) {
          throw createCompileError(node.path, 'integer operands must produce numbers')
        }
      }
      return true
    case DslOp.ALL:
    case DslOp.ANY:
      for (const item of items) {
        if (!isJsonTypeAssignable(item.result, 'boolean')) {
          throw createCompileError(node.path, 'boolean operands required')
        }
      }
      return true
    case DslOp.NOT:
      if (!sourceNode || !isJsonTypeAssignable(sourceNode.result, 'boolean')) {
        throw createCompileError(node.path, 'boolean operand required')
      }
      return true
    case DslOp.PARSE_JSON:
      if (!sourceNode || !isJsonTypeAssignable(sourceNode.result, 'string')) {
        throw createCompileError(node.path, 'parse_json requires a string')
      }
      return true
    default:
      return false
  }
}

function checkContainerExpression(node: CompiledExprNode, expression: DslExpression): void {
  const sourceNode = node.source
  const items = node.items ?? []
  switch (node.op) {
    case DslOp.CHECK_FIELDS:
      if (!sourceNode || !isJsonTypeAssignable(sourceNode.result, 'object')) {
        throw createCompileError(node.path, 'check_fields requires an object source')
      }
      node.fieldCheck = compileFieldCheck(expression, node.path)
      return
    case DslOp.MERGE:
    case DslOp.MERGE_DEEP:
      if (node.op === DslOp.MERGE && !VALID_MERGE_POLICIES.has(node.policy)) {
        throw createCompileError(node.path, 'merge requires reject, first or last policy')
      }
      for (const item of items) {
        if (!isJsonTypeAssignable(item.result, 'object')) {
          throw createCompileError(node.path, `${node.op} inputs must be objects`)
        }
      }
      return
    case DslOp.KEYS:
    case DslOp.ENTRIES:
      if (!sourceNode || !isJsonTypeAssignable(sourceNode.result, 'object')) {
        throw createCompileError(node.path, `${node.op} source must be an object`)
      }
      if (node.op === DslOp.ENTRIES) {
        if (node.policy !== '' && node.policy !== 'preserve') {
          throw createCompileError(node.path, 'entries policy must be preserve or omitted')
        }
        node.schema = {
          type: 'array',
          items: {
            type: 'object',
            required: ['key', 'value'],
            properties: {
              key: { type: 'string' },
              value: { type: 'any' },
            },
          },
        }
      } else {
        node.schema = { type: 'array', items: { type: 'string' } }
      }
      return
    case DslOp.FROM_ENTRIES:
      if (
        !sourceNode ||
        !isJsonTypeAssignable(sourceNode.result, 'array') ||
        !VALID_FROM_ENTRIES_POLICIES.has(node.policy)
      ) {
        throw createCompileError(
          node.path,
          'from_entries requires an array and reject, identical, first or last duplicate policy',
        )
      }
      if ((node.policy === 'last' || node.policy === 'first') && node.onConflict !== undefined) {
        throw createCompileError(
          node.path,
          `${node.policy} duplicate policy cannot produce a conflict diagnostic`,
        )
      }
      return
    case DslOp.LENGTH:
      if (!sourceNode || !isJsonTypeAssignable(sourceNode.result, 'array')) {
        throw createCompileError(node.path, 'length requires an array')
      }
      return
    case DslOp.PROJECT: {
      if (!sourceNode || !isJsonTypeAssignable(sourceNode.result, 'object')) {
        throw createCompileError(node.path, 'project source must be an object')
      }
      if (!VALID_PROJECT_POLICIES.has(node.policy)) {
        throw createCompileError(node.path, 'project requires include or exclude policy')
      }
      const sorted = sortStrings(expression.keys ?? [])
      for (let index = 1; index < sorted.length; index++) {
        if (sorted[index] === sorted[index - 1]) {
          throw createCompileError(node.path, 'project keys must be unique')
        }
      }
      node.keys = sorted
      return
    }
    case DslOp.CONCAT:
      for (const item of items) {
        if (!isJsonTypeAssignable(item.result, 'array')) {
          throw createCompileError(node.path, 'concat inputs must be arrays')
        }
      }
      return
    case DslOp.JOIN: {
      const hasItems = Boolean(expression.hasItemsField) || expression.items !== undefined
      if (hasItems === (sourceNode !== undefined)) {
        throw createCompileError(node.path, 'join requires exactly one of items or source')
      }
      if (sourceNode !== undefined && !isJsonTypeAssignable(sourceNode.result, 'array')) {
        throw createCompileError(node.path, 'join source must be an array of strings')
      }
      for (const item of items) {
        if (!isJsonTypeAssignable(item.result, 'string')) {
          throw createCompileError(node.path, 'join inputs must be strings')
        }
      }
      return
    }
    case DslOp.SORT:
    case DslOp.ASSOCIATE:
      if (!sourceNode || !isJsonTypeAssignable(sourceNode.result, 'array')) {
        throw createCompileError(node.path, 'source must be an array')
      }
      node.pointer = parseJsonPointer(expression.key ?? '')
      return
  }
}
