/**
 * `ProtocolSpec` document compiler resolving acyclic `WireContractSpec.base`
 * inheritance, compiling `spec.constraints`, `schema`, `assertions`, and
 * optional `stream` lifecycle contracts.
 */

import {
  DEFAULT_LIMITS,
  type Direction,
  type Identity,
  IssueCode,
  type Limits,
} from '../core/index.ts'
import type { JsonObject, JsonValue } from '../value/index.ts'
import {
  type CompiledSpecConstraints,
  type CompiledWireAssertion,
  compileSpecConstraints,
  compileWireAssertions,
  evaluateWireAssertions,
} from './assertions.ts'
import {
  type CompiledValueSchema,
  compileValueSchema,
  validateValueAgainstSchema,
} from './schema.ts'
import { type CompiledProtocolStreamSpec, compileProtocolStreamSpec } from './stream-compile.ts'
import {
  createSpecError,
  type ProtocolSpec,
  type SpecExpressionCompileHook,
  sortStrings,
  type ValueSchema,
  WIRE_STAGE,
  type WireContractSpec,
} from './types.ts'

const DOCUMENTS_PATH = '/spec/documents'
const INITIAL_INHERITANCE_DEPTH = 1
const REASON_DOCUMENT_CYCLE = 'document reuse contains a cycle'
const REASON_DOCUMENT_DEPTH = 'document reuse exceeds the depth limit'
const REASON_SCHEMA_REQUIRED = 'wire schema is required'
const REASON_INHERITED_ASSERTIONS_ONLY = 'a reused document may only append assertions'
const REASON_BASE_UNDECLARED = 'requires a declared wire document'

/** Compiled wire document contract ready for runtime validation. */
export interface CompiledWireContract {
  readonly name: string
  readonly document: WireContractSpec
  readonly baseName: string | undefined
  readonly schema: CompiledValueSchema
  readonly assertions: readonly CompiledWireAssertion[]
  readonly stream: CompiledProtocolStreamSpec | null
}

/** Options for {@link compileProtocolSpecDocuments}. */
export interface CompileProtocolSpecOptions {
  readonly limits?: Limits
  readonly compileExpr: SpecExpressionCompileHook
  readonly shouldEnforceAllConstraintsUsed?: boolean
}

/** Options for {@link validateWireDocument}. */
export interface ValidateWireDocumentOptions {
  readonly direction: Direction
  readonly limits?: Limits
  readonly protocol?: Identity
  readonly context?: JsonObject
}

interface DocumentCompilerContext {
  readonly spec: ProtocolSpec
  readonly limits: Limits
  readonly constraints: CompiledSpecConstraints
  readonly options: CompileProtocolSpecOptions
  readonly compiled: Record<string, CompiledWireContract>
  readonly visiting: Set<string>
}

/**
 * Compile every document in `spec.documents`, resolving `WireContractSpec.base`
 * inheritance (acyclic, bounded by `limits.depth`, forbidding `schema`/`stream`
 * redeclaration, appending child `assertions`) and checking `spec.constraints`.
 */
export function compileProtocolSpecDocuments(
  spec: ProtocolSpec,
  options: CompileProtocolSpecOptions,
): Readonly<Record<string, CompiledWireContract>> {
  const limits = options.limits ?? DEFAULT_LIMITS
  const constraints = compileSpecConstraints(spec.constraints, limits)
  const compilerCtx: DocumentCompilerContext = {
    spec,
    limits,
    constraints,
    options,
    compiled: {},
    visiting: new Set<string>(),
  }

  for (const name of sortStrings(Object.keys(spec.documents))) {
    compileDocumentByName(name, INITIAL_INHERITANCE_DEPTH, compilerCtx)
  }
  if (options.shouldEnforceAllConstraintsUsed ?? true) {
    constraints.assertAllReachable()
  }
  return compilerCtx.compiled
}

function compileDocumentByName(
  name: string,
  depth: number,
  compilerCtx: DocumentCompilerContext,
): CompiledWireContract {
  const existing = compilerCtx.compiled[name]
  if (existing !== undefined) {
    return existing
  }
  const document = compilerCtx.spec.documents[name]
  const path = `${DOCUMENTS_PATH}/${name}`
  if (document === undefined) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      path,
      `wire document "${name}" is not declared`,
      { stage: WIRE_STAGE },
    )
  }
  if (compilerCtx.visiting.has(name)) {
    throw createSpecError(IssueCode.INVALID_DEFINITION, `${path}/base`, REASON_DOCUMENT_CYCLE, {
      stage: WIRE_STAGE,
    })
  }
  if (depth > compilerCtx.limits.depth) {
    throw createSpecError(IssueCode.INVALID_DEFINITION, `${path}/base`, REASON_DOCUMENT_DEPTH, {
      stage: WIRE_STAGE,
    })
  }

  compilerCtx.visiting.add(name)
  try {
    const contract =
      document.base !== undefined && document.base !== ''
        ? compileInheritedDocument(name, document, document.base, path, depth, compilerCtx)
        : compileRootDocument(name, document, path, compilerCtx)
    compilerCtx.compiled[name] = contract
    return contract
  } finally {
    compilerCtx.visiting.delete(name)
  }
}

function compileRootDocument(
  name: string,
  document: WireContractSpec,
  path: string,
  compilerCtx: DocumentCompilerContext,
): CompiledWireContract {
  if (document.schema === undefined) {
    throw createSpecError(IssueCode.INVALID_DEFINITION, `${path}/schema`, REASON_SCHEMA_REQUIRED, {
      stage: WIRE_STAGE,
    })
  }
  const schema = compileValueSchema(document.schema, `${path}/schema`, compilerCtx.limits)
  const assertions = compileWireAssertions(document.assertions, {
    path: `${path}/assertions`,
    inputSchema: document.schema,
    rootSchema: document.schema,
    limits: compilerCtx.limits,
    constraints: compilerCtx.constraints,
    compileExpr: compilerCtx.options.compileExpr,
  })
  const stream =
    document.stream !== undefined
      ? compileProtocolStreamSpec(document.stream, {
          path: `${path}/stream`,
          limits: compilerCtx.limits,
          constraints: compilerCtx.constraints,
          compileExpr: compilerCtx.options.compileExpr,
        })
      : null
  return {
    name,
    document,
    baseName: undefined,
    schema,
    assertions,
    stream,
  }
}

function compileInheritedDocument(
  name: string,
  document: WireContractSpec,
  baseName: string,
  path: string,
  depth: number,
  compilerCtx: DocumentCompilerContext,
): CompiledWireContract {
  if (document.schema !== undefined || document.stream !== undefined) {
    throw createSpecError(
      IssueCode.INVALID_DEFINITION,
      `${path}/base`,
      REASON_INHERITED_ASSERTIONS_ONLY,
      { stage: WIRE_STAGE },
    )
  }
  if (!Object.hasOwn(compilerCtx.spec.documents, baseName)) {
    throw createSpecError(IssueCode.INVALID_DEFINITION, `${path}/base`, REASON_BASE_UNDECLARED, {
      stage: WIRE_STAGE,
    })
  }
  const parent = compileDocumentByName(baseName, depth + 1, compilerCtx)
  if (document.assertions === undefined || document.assertions.length === 0) {
    return {
      ...parent,
      name,
      baseName,
    }
  }
  const childAssertions = compileWireAssertions(document.assertions, {
    path: `${path}/assertions`,
    inputSchema: parent.schema.source,
    rootSchema: parent.schema.source,
    limits: compilerCtx.limits,
    constraints: compilerCtx.constraints,
    compileExpr: compilerCtx.options.compileExpr,
  })
  const mergedDocument: WireContractSpec = {
    schema: parent.document.schema,
    stream: parent.document.stream,
    assertions: [...(parent.document.assertions ?? []), ...document.assertions],
  }
  return {
    name,
    document: mergedDocument,
    baseName,
    schema: parent.schema,
    assertions: [...parent.assertions, ...childAssertions],
    stream: parent.stream,
  }
}

/** Resolve the root authored {@link ValueSchema} by walking `WireContractSpec.base`. */
export function resolveDocumentSchema(spec: ProtocolSpec, name: string): ValueSchema | undefined {
  let current = spec.documents[name]
  const seen = new Set<string>()
  while (current?.base !== undefined && current.base !== '') {
    if (seen.has(current.base)) {
      throw createSpecError(
        IssueCode.INVALID_DEFINITION,
        `${DOCUMENTS_PATH}/${name}/base`,
        REASON_DOCUMENT_CYCLE,
        { stage: WIRE_STAGE },
      )
    }
    seen.add(current.base)
    current = spec.documents[current.base]
  }
  return current?.schema
}

/** Validate a wire {@link JsonValue} against a compiled document's schema and assertions. */
export function validateWireDocument(
  contract: CompiledWireContract,
  value: JsonValue,
  options: ValidateWireDocumentOptions,
): void {
  const limits = options.limits ?? DEFAULT_LIMITS
  validateValueAgainstSchema(value, contract.schema, '', limits)
  evaluateWireAssertions(contract.assertions, value, value, {
    direction: options.direction,
    limits,
    protocol: options.protocol,
    context: options.context,
  })
}
