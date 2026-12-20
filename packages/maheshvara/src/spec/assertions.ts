/**
 * `spec.constraints` and `WireAssertion` compiler and evaluator matching Go
 * `wire_contract.go` (`wire_constraint.go` and `wire_contract_spec.go`).
 */

import {
  DEFAULT_LIMITS,
  type Direction,
  type Identity,
  IssueCode,
  type Limits,
  ProtocolError,
} from '../core/index.ts'
import {
  decodeBooleanValue,
  decodeStringValue,
  escapeJsonPointerToken,
  isAbsentValue,
  JSON_SCHEMA_TYPES,
  type JsonObject,
  type JsonValue,
  readJsonArray,
  readValueAtPointer,
} from '../value/index.ts'
import {
  type CompiledValueSchema,
  compileValueSchema,
  resolveSchemaAtPointer,
  validateValueAgainstSchema,
} from './schema.ts'
import {
  type CompiledSpecExpression,
  createBoundarySpecError,
  createSpecError,
  DEFINITION_IDENTIFIER_PATTERN,
  parseSpecJsonPointer,
  type RejectDiagnosticSpec,
  type SpecEvalContext,
  type SpecExpressionCompileHook,
  sortStrings,
  VALID_BOUNDARY_CODES,
  type ValueSchema,
  validateBoundaryDiagnostic,
  WIRE_STAGE,
  type WireAssertion,
} from './types.ts'

const CONSTRAINTS_PATH = '/spec/constraints'
const ROOT_PATH = '/'
const INITIAL_COMPILE_DEPTH = 1

const REASON_CONSTRAINT_DEPTH = 'constraint call exceeds the depth limit'
const REASON_ASSERTION_BUDGET = 'exceeds assertion depth or node limit'
const REASON_INVALID_ASSERTION_CODE =
  'expected an input, capability, association or wire-contract diagnostic'
const REASON_MISSING_SCHEMA_REQUIRES_CHECK =
  'an assertion without schema requires check and cannot use each'
const REASON_EACH_REQUIRES_ARRAY = 'requires a non-nullable array schema'
const REASON_REF_OVERRIDE = 'a constraint call cannot override its declaration'
const REASON_REASON_REQUIRED = 'diagnostic text or reasonExpression is required'
const REASON_REASON_CONFLICT = 'cannot be combined with reason'
const REASON_CONDITION_BOOLEAN = 'condition must produce a boolean'

/** Compiled representation of a single {@link WireAssertion} or constraint call group. */
export interface CompiledWireAssertion {
  readonly group: readonly CompiledWireAssertion[] | null
  readonly path: string
  readonly pointer: readonly string[]
  readonly when: CompiledSpecExpression | null
  readonly schema: CompiledValueSchema | null
  readonly code: IssueCode | undefined
  readonly reason: string
  readonly reasonExpression: CompiledSpecExpression | null
  readonly check: CompiledSpecExpression | null
  readonly each: readonly CompiledWireAssertion[] | null
  readonly diagnostic: RejectDiagnosticSpec | undefined
}

/** Options controlling assertion and constraint compilation. */
export interface AssertionCompileOptions {
  readonly path: string
  readonly inputSchema: ValueSchema | undefined
  readonly rootSchema: ValueSchema | undefined
  readonly limits?: Limits
  readonly canReadState?: boolean
  readonly hasItem?: boolean
  readonly constraints?: CompiledSpecConstraints
  readonly compileExpr: SpecExpressionCompileHook
}

/** Runtime context for evaluating compiled {@link WireAssertion} lists. */
export interface AssertionEvalOptions {
  readonly direction: Direction
  readonly limits?: Limits
  readonly protocol?: Identity
  readonly context?: JsonObject
  readonly state?: Readonly<Record<string, JsonValue>>
  readonly bindings?: Readonly<Record<string, JsonValue>>
  readonly pathPrefix?: string
}

/** Compiled registry enforcing acyclic, non-empty, 100%-reachable `spec.constraints`. */
export interface CompiledSpecConstraints {
  readonly names: readonly string[]
  compileRef(
    name: string,
    callPath: string,
    selectedSchema: ValueSchema | undefined,
    rootSchema: ValueSchema | undefined,
    depth: number,
    options: Pick<AssertionCompileOptions, 'canReadState' | 'hasItem' | 'compileExpr'>,
  ): readonly CompiledWireAssertion[]
  assertAllReachable(): void
}

interface ConstraintCompilerState {
  nodes: number
  readonly limits: Limits
  readonly definitions: Readonly<Record<string, readonly WireAssertion[]>>
  readonly used: Set<string>
  readonly resolving: Set<string>
  readonly cache: Map<string, readonly CompiledWireAssertion[]>
}

type ResolvedAssertionCompileOptions = AssertionCompileOptions & { readonly limits: Limits }

/**
 * Create a {@link CompiledSpecConstraints} registry from `spec.constraints`.
 * Validates identifier format and non-emptiness upfront; tracks cycles and
 * reachability as assertions invoke `ref`.
 */
export function compileSpecConstraints(
  definitions: Readonly<Record<string, readonly WireAssertion[]>> | undefined,
  limits: Limits = DEFAULT_LIMITS,
): CompiledSpecConstraints {
  const registry: Readonly<Record<string, readonly WireAssertion[]>> = definitions ?? {}
  const names = sortStrings(Object.keys(registry))
  for (const name of names) {
    const body = registry[name]
    if (!DEFINITION_IDENTIFIER_PATTERN.test(name) || body === undefined || body.length === 0) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${CONSTRAINTS_PATH}/${escapeJsonPointerToken(name)}`,
        `constraint "${name}" requires a valid identifier and nonempty assertion list`,
        { stage: WIRE_STAGE },
      )
    }
  }

  const state: ConstraintCompilerState = {
    nodes: 0,
    limits,
    definitions: registry,
    used: new Set(),
    resolving: new Set(),
    cache: new Map(),
  }

  const self: CompiledSpecConstraints = {
    names,
    compileRef(name, callPath, selectedSchema, rootSchema, depth, options) {
      return compileConstraintReference(
        self,
        state,
        name,
        callPath,
        selectedSchema,
        rootSchema,
        depth,
        options,
      )
    },
    assertAllReachable(): void {
      for (const name of names) {
        if (!state.used.has(name)) {
          throw createSpecError(
            IssueCode.INVALID_DEFINITION,
            `${CONSTRAINTS_PATH}/${escapeJsonPointerToken(name)}`,
            `constraint "${name}" is declared but never referenced`,
            { stage: WIRE_STAGE },
          )
        }
      }
    },
  }

  return self
}

function compileConstraintReference(
  registry: CompiledSpecConstraints,
  state: ConstraintCompilerState,
  name: string,
  callPath: string,
  selectedSchema: ValueSchema | undefined,
  rootSchema: ValueSchema | undefined,
  depth: number,
  options: Pick<AssertionCompileOptions, 'canReadState' | 'hasItem' | 'compileExpr'>,
): readonly CompiledWireAssertion[] {
  const body = state.definitions[name]
  if (!DEFINITION_IDENTIFIER_PATTERN.test(name) || body === undefined || body.length === 0) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${callPath}/ref`,
      `requires a nonempty, nonrecursive Spec constraint "${name}"`,
      { stage: WIRE_STAGE },
    )
  }
  if (state.resolving.has(name)) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${callPath}/ref`,
      `recursive Spec constraint "${name}" is not allowed`,
      { stage: WIRE_STAGE },
    )
  }
  if (depth + 1 > state.limits.depth) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${callPath}/ref`,
      REASON_CONSTRAINT_DEPTH,
      {
        stage: WIRE_STAGE,
      },
    )
  }
  state.used.add(name)
  // Cache per constraint name only when the caller has no contextual schema narrowing.
  const cacheKey = `${name}:${options.canReadState ? '1' : '0'}:${options.hasItem ? '1' : '0'}`
  const canUseCache = selectedSchema === undefined && rootSchema === undefined
  if (canUseCache) {
    const cached = state.cache.get(cacheKey)
    if (cached !== undefined) {
      return cached
    }
  }

  const constraintPath = `${CONSTRAINTS_PATH}/${escapeJsonPointerToken(name)}`
  state.resolving.add(name)
  try {
    const compiled = compileAssertionList(
      body,
      constraintPath,
      selectedSchema,
      rootSchema,
      depth + 1,
      {
        path: constraintPath,
        inputSchema: selectedSchema,
        rootSchema,
        limits: state.limits,
        canReadState: options.canReadState,
        hasItem: options.hasItem,
        constraints: registry,
        compileExpr: options.compileExpr,
      },
      state,
    )
    if (canUseCache) {
      state.cache.set(cacheKey, compiled)
    }
    return compiled
  } finally {
    state.resolving.delete(name)
  }
}

/**
 * Compile an array of {@link WireAssertion} entries against input/root schemas
 * using the supplied {@link SpecExpressionCompileHook}.
 */
export function compileWireAssertions(
  assertions: readonly WireAssertion[] | undefined,
  options: AssertionCompileOptions,
): readonly CompiledWireAssertion[] {
  if (assertions === undefined || assertions.length === 0) {
    return []
  }
  const limits = options.limits ?? DEFAULT_LIMITS
  const state: ConstraintCompilerState = {
    nodes: 0,
    limits,
    definitions: {},
    used: new Set(),
    resolving: new Set(),
    cache: new Map(),
  }
  return compileAssertionList(
    assertions,
    options.path,
    options.inputSchema,
    options.rootSchema,
    INITIAL_COMPILE_DEPTH,
    { ...options, limits },
    state,
  )
}

function compileAssertionList(
  assertions: readonly WireAssertion[],
  path: string,
  inputSchema: ValueSchema | undefined,
  rootSchema: ValueSchema | undefined,
  depth: number,
  options: ResolvedAssertionCompileOptions,
  state: ConstraintCompilerState,
): readonly CompiledWireAssertion[] {
  if (depth > options.limits.depth || assertions.length > options.limits.nodes - state.nodes) {
    throw createSpecError(IssueCode.INVALID_DEFINITION, path, REASON_ASSERTION_BUDGET, {
      stage: WIRE_STAGE,
    })
  }
  state.nodes += assertions.length

  const compiled: CompiledWireAssertion[] = []
  for (const [index, assertion] of assertions.entries()) {
    compiled.push(
      compileSingleAssertion(
        assertion,
        `${path}/${index}`,
        inputSchema,
        rootSchema,
        depth,
        options,
        state,
      ),
    )
  }
  return compiled
}

function compileSingleAssertion(
  assertion: WireAssertion,
  assertionLocation: string,
  inputSchema: ValueSchema | undefined,
  rootSchema: ValueSchema | undefined,
  depth: number,
  options: ResolvedAssertionCompileOptions,
  state: ConstraintCompilerState,
): CompiledWireAssertion {
  const assertionPath = assertion.path ?? ''
  const pointer = parseSpecJsonPointer(assertionPath, `${assertionLocation}/path`, WIRE_STAGE)
  const canReadState = Boolean(options.canReadState)
  const hasItem = Boolean(options.hasItem)

  if (assertion.ref !== undefined && assertion.ref !== '') {
    return compileConstraintCall(
      assertion,
      assertion.ref,
      assertionPath,
      pointer,
      assertionLocation,
      inputSchema,
      rootSchema,
      depth,
      options,
      canReadState,
      hasItem,
    )
  }

  if (assertion.code !== undefined && !VALID_BOUNDARY_CODES.has(assertion.code)) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${assertionLocation}/code`,
      REASON_INVALID_ASSERTION_CODE,
      { stage: WIRE_STAGE },
    )
  }

  const reasonExpression = compileAssertionReason(
    assertion,
    assertionLocation,
    options.compileExpr,
    canReadState,
    hasItem,
  )
  if (assertion.diagnostic !== undefined) {
    validateBoundaryDiagnostic(assertion.diagnostic, `${assertionLocation}/diagnostic`)
  }
  const when = compileOptionalPredicate(
    assertion.when,
    `${assertionLocation}/when`,
    options.compileExpr,
    canReadState,
    hasItem,
  )
  const { compiledSchema, each } = compileAssertionSchemaAndEach(
    assertion,
    assertionLocation,
    pointer,
    inputSchema,
    rootSchema,
    depth,
    options,
    state,
  )
  const check = compileOptionalPredicate(
    assertion.check,
    `${assertionLocation}/check`,
    options.compileExpr,
    canReadState,
    hasItem,
  )

  return {
    group: null,
    path: assertionPath,
    pointer,
    when,
    schema: compiledSchema,
    code: assertion.code,
    reason: assertion.reason ?? '',
    reasonExpression,
    check,
    each,
    diagnostic: assertion.diagnostic ? { ...assertion.diagnostic } : undefined,
  }
}

function compileAssertionSchemaAndEach(
  assertion: WireAssertion,
  assertionLocation: string,
  pointer: readonly string[],
  inputSchema: ValueSchema | undefined,
  rootSchema: ValueSchema | undefined,
  depth: number,
  options: ResolvedAssertionCompileOptions,
  state: ConstraintCompilerState,
): { compiledSchema: CompiledValueSchema | null; each: readonly CompiledWireAssertion[] | null } {
  const hasEach = assertion.each !== undefined && assertion.each.length > 0
  if (assertion.schema === undefined) {
    if (assertion.check === undefined || hasEach) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        assertionLocation,
        REASON_MISSING_SCHEMA_REQUIRES_CHECK,
        { stage: WIRE_STAGE },
      )
    }
    resolveSchemaAtPointer(inputSchema, pointer)
    return { compiledSchema: null, each: null }
  }

  const compiledSchema = compileValueSchema(
    assertion.schema,
    `${assertionLocation}/schema`,
    options.limits,
  )
  if (!hasEach || assertion.each === undefined) {
    return { compiledSchema, each: null }
  }
  if (assertion.schema.type !== JSON_SCHEMA_TYPES.ARRAY || assertion.schema.nullable) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${assertionLocation}/each`,
      REASON_EACH_REQUIRES_ARRAY,
      { stage: WIRE_STAGE },
    )
  }
  const each = compileAssertionList(
    assertion.each,
    `${assertionLocation}/each`,
    assertion.schema.items,
    rootSchema,
    depth + 1,
    { ...options, path: `${assertionLocation}/each`, inputSchema: assertion.schema.items },
    state,
  )
  return { compiledSchema, each }
}

function compileConstraintCall(
  assertion: WireAssertion,
  refName: string,
  assertionPath: string,
  pointer: readonly string[],
  assertionLocation: string,
  inputSchema: ValueSchema | undefined,
  rootSchema: ValueSchema | undefined,
  depth: number,
  options: ResolvedAssertionCompileOptions,
  canReadState: boolean,
  hasItem: boolean,
): CompiledWireAssertion {
  if (
    assertion.schema !== undefined ||
    assertion.code !== undefined ||
    (assertion.reason !== undefined && assertion.reason !== '') ||
    assertion.check !== undefined ||
    (assertion.each !== undefined && assertion.each.length > 0) ||
    assertion.reasonExpression !== undefined ||
    assertion.diagnostic !== undefined
  ) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${assertionLocation}/ref`,
      REASON_REF_OVERRIDE,
      { stage: WIRE_STAGE },
    )
  }
  if (options.constraints === undefined) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${assertionLocation}/ref`,
      `requires a nonempty, nonrecursive Spec constraint "${refName}"`,
      { stage: WIRE_STAGE },
    )
  }
  const when = compileOptionalPredicate(
    assertion.when,
    `${assertionLocation}/when`,
    options.compileExpr,
    canReadState,
    hasItem,
  )
  const selectedSchema = resolveSchemaAtPointer(inputSchema, pointer)
  const group = options.constraints.compileRef(
    refName,
    assertionLocation,
    selectedSchema,
    rootSchema,
    depth,
    { canReadState, hasItem, compileExpr: options.compileExpr },
  )
  return {
    group,
    path: assertionPath,
    pointer,
    when,
    schema: null,
    code: undefined,
    reason: '',
    reasonExpression: null,
    check: null,
    each: null,
    diagnostic: undefined,
  }
}

function compileAssertionReason(
  assertion: WireAssertion,
  assertionLocation: string,
  compileExpr: SpecExpressionCompileHook,
  canReadState: boolean,
  hasItem: boolean,
): CompiledSpecExpression | null {
  if (assertion.reasonExpression === undefined) {
    if (assertion.reason === undefined || assertion.reason.trim() === '') {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${assertionLocation}/reason`,
        REASON_REASON_REQUIRED,
        { stage: WIRE_STAGE },
      )
    }
    return null
  }
  if (assertion.reason !== undefined && assertion.reason !== '') {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${assertionLocation}/reasonExpression`,
      REASON_REASON_CONFLICT,
      { stage: WIRE_STAGE },
    )
  }
  return compileExpr(assertion.reasonExpression, {
    path: `${assertionLocation}/reasonExpression`,
    canReadState,
    hasItem,
    expectedType: JSON_SCHEMA_TYPES.STRING,
  })
}

function compileOptionalPredicate(
  expr: JsonValue | undefined,
  path: string,
  compileExpr: SpecExpressionCompileHook,
  canReadState: boolean,
  hasItem: boolean,
): CompiledSpecExpression | null {
  if (expr === undefined) {
    return null
  }
  return compileExpr(expr, {
    path,
    canReadState,
    hasItem,
    expectedType: JSON_SCHEMA_TYPES.BOOLEAN,
  })
}

/**
 * Evaluate compiled {@link WireAssertion} checks against `input` while keeping
 * `root` bound to the original document. `reasonExpression` is evaluated lazily
 * only after an assertion fails, and `ProtocolError` thrown by `check`
 * (e.g. a `reject` expression) propagates untouched.
 */
export function evaluateWireAssertions(
  assertions: readonly CompiledWireAssertion[],
  input: JsonValue,
  root: JsonValue,
  options: AssertionEvalOptions,
): void {
  if (assertions.length === 0) {
    return
  }
  const limits = options.limits ?? DEFAULT_LIMITS
  const pathPrefix = options.pathPrefix ?? ''
  const containerCtx: SpecEvalContext = {
    input,
    root,
    context: options.context,
    state: options.state,
    bindings: options.bindings,
  }

  for (const assertion of assertions) {
    if (assertion.when !== null && !isPredicateTrue(assertion.when, containerCtx)) {
      continue
    }
    const effectivePath = `${pathPrefix}${assertion.path}`
    const selected = selectPointerValue(input, assertion.path)

    if (assertion.group !== null) {
      evaluateWireAssertions(assertion.group, selected, root, {
        ...options,
        limits,
        pathPrefix: effectivePath,
      })
      continue
    }

    if (assertion.schema !== null) {
      try {
        validateValueAgainstSchema(selected, assertion.schema, effectivePath, limits)
      } catch (error) {
        throw createAssertionFailure(assertion, containerCtx, effectivePath, error, options)
      }
    }

    if (assertion.check !== null) {
      const checkCtx: SpecEvalContext = { ...containerCtx, input: selected }
      let isPassed: boolean
      try {
        isPassed = isPredicateTrue(assertion.check, checkCtx)
      } catch (error) {
        // Explicit `reject` expressions throw ProtocolError with their own diagnostic.
        if (error instanceof ProtocolError) {
          throw error
        }
        throw createAssertionFailure(assertion, containerCtx, effectivePath, error, options)
      }
      if (!isPassed) {
        throw createAssertionFailure(assertion, containerCtx, effectivePath, undefined, options)
      }
    }

    if (assertion.each !== null && assertion.each.length > 0) {
      const items = readJsonArray(selected)
      for (const [index, item] of items.entries()) {
        evaluateWireAssertions(assertion.each, item, root, {
          ...options,
          limits,
          pathPrefix: `${effectivePath}/${index}`,
        })
      }
    }
  }
}

function selectPointerValue(value: JsonValue, pointer: string): JsonValue {
  return pointer === '' ? value : readValueAtPointer(value, pointer)
}

function isPredicateTrue(expr: CompiledSpecExpression, ctx: SpecEvalContext): boolean {
  const result = expr(ctx)
  if (isAbsentValue(result)) {
    throw createSpecError(IssueCode.INVALID_INPUT, ROOT_PATH, REASON_CONDITION_BOOLEAN, {
      stage: WIRE_STAGE,
    })
  }
  return decodeBooleanValue(result)
}

function createAssertionFailure(
  assertion: CompiledWireAssertion,
  containerCtx: SpecEvalContext,
  path: string,
  cause: unknown,
  options: AssertionEvalOptions,
): ProtocolError {
  const reason =
    assertion.reasonExpression !== null
      ? decodeStringValue(assertion.reasonExpression(containerCtx))
      : assertion.reason
  return createBoundarySpecError(assertion.diagnostic, path, reason, {
    direction: options.direction,
    fallbackCode: assertion.code,
    fallbackStage: WIRE_STAGE,
    protocol: options.protocol,
    cause,
  })
}
