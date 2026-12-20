/**
 * Bridge connecting the DSL 3 compiler & VM (`src/dsl/`) to the `src/spec/`
 * `SpecExpressionCompileHook` seam so real EAPI v5 `spec.json` files execute
 * directly on `VmProgram` + `VmRuntime`.
 */

import { DEFAULT_LIMITS, type Limits } from '../core/index.ts'
import type {
  CompiledSpecExpression,
  ProtocolSpec,
  ProtocolStreamActionSpec,
  SpecEvalContext,
  SpecExpressionCompileHook,
  SpecExpressionCompileOptions,
} from '../spec/index.ts'
import {
  ABSENT_VALUE,
  createJsonLeaf,
  createJsonObjectOutput,
  escapeJsonPointerToken,
  isAbsentOutputNode,
  type JsonValue,
  renderJsonOutput,
} from '../value/index.ts'
import { createCompilerScope, DslCompiler } from './compiler.ts'
import { EMPTY_REGION_ORIGIN, type ExpressionBindingMeta } from './types.ts'
import { lowerCompiledExprToVmProgram } from './vm-lower.ts'
import { VmRuntime } from './vm-runtime.ts'

const DOCUMENT_PATH_PREFIX = '/spec/documents/'
const CONSTRAINTS_PATH_PREFIX = '/spec/constraints/'
const DEFAULT_EXPRESSIONS_PATH = '/spec/expressions'

/** Options for {@link createDslSpecExpressionCompileHook}. */
export interface DslSpecBridgeOptions {
  readonly spec?: ProtocolSpec
  readonly limits?: Limits
  readonly references?: Readonly<Record<string, JsonValue>>
  readonly isPackageRegions?: boolean
  readonly stateSlotNames?: readonly string[]
}

/** Handle returned by {@link createDslSpecExpressionCompileHook} exposing reachability checks. */
export interface DslSpecBridge {
  readonly compileExpr: SpecExpressionCompileHook
  readonly compiler: DslCompiler
  assertAllExpressionsReachable(basePath?: string): void
}

interface DocumentStateTable {
  readonly slotLookup: ReadonlyMap<string, number>
  readonly slotMetas: ReadonlyMap<string, ExpressionBindingMeta>
}

interface BindingScopeEntry {
  readonly prefix: string
  readonly bindings: ReadonlyMap<string, ExpressionBindingMeta>
}

interface SpecScopeTables {
  readonly defaultStateTable: DocumentStateTable
  readonly constraintStateTable: DocumentStateTable
  readonly documentStateTables: ReadonlyMap<string, DocumentStateTable>
  readonly bindingScopes: readonly BindingScopeEntry[]
}

function collectActionBindings(
  actions: readonly ProtocolStreamActionSpec[],
  basePath: string,
  inherited: ReadonlyMap<string, ExpressionBindingMeta>,
  entries: BindingScopeEntry[],
): void {
  actions.forEach((action, index) => {
    const actionPath = `${basePath}/${index}`
    if (inherited.size > 0) {
      entries.push({ prefix: `${actionPath}/`, bindings: inherited })
    }
    if (action.actions !== undefined && action.actions.length > 0) {
      const next = new Map(inherited)
      if (action.as) {
        next.set(action.as, {
          slot: next.size,
          result: 'any',
          schema: undefined,
          coreType: undefined,
          origin: EMPTY_REGION_ORIGIN,
          reads: { walk: 0, isWhole: false },
        })
      }
      if (action.indexAs) {
        next.set(action.indexAs, {
          slot: next.size,
          result: 'integer',
          schema: undefined,
          coreType: undefined,
          origin: EMPTY_REGION_ORIGIN,
          reads: { walk: 0, isWhole: false },
        })
      }
      collectActionBindings(action.actions, `${actionPath}/actions`, next, entries)
    }
  })
}

function buildStateTableFromRecord(
  names: readonly string[],
  schemaLookup?: (name: string) => ExpressionBindingMeta['schema'],
): DocumentStateTable {
  const slotLookup = new Map<string, number>()
  const slotMetas = new Map<string, ExpressionBindingMeta>()
  names.forEach((name, slot) => {
    slotLookup.set(name, slot)
    slotMetas.set(name, {
      slot,
      result: 'any',
      schema: schemaLookup?.(name),
      coreType: undefined,
      origin: EMPTY_REGION_ORIGIN,
      reads: { walk: 0, isWhole: false },
    })
  })
  return { slotLookup, slotMetas }
}

function buildSpecScopeTables(
  spec: ProtocolSpec | undefined,
  stateSlotNames: readonly string[],
): SpecScopeTables {
  const defaultStateTable = buildStateTableFromRecord(stateSlotNames)
  const documentStateTables = new Map<string, DocumentStateTable>()
  const constraintStateNames = new Set<string>(stateSlotNames)
  const constraintStateSchemas = new Map<string, ExpressionBindingMeta['schema']>()
  const bindingScopes: BindingScopeEntry[] = []

  if (spec !== undefined) {
    for (const [docName, doc] of Object.entries(spec.documents)) {
      const stateRecord = doc.stream?.state
      if (stateRecord !== undefined) {
        const names = Object.keys(stateRecord).sort()
        documentStateTables.set(
          docName,
          buildStateTableFromRecord(names, (name) => stateRecord[name]?.schema),
        )
        for (const name of names) {
          constraintStateNames.add(name)
          if (!constraintStateSchemas.has(name)) {
            constraintStateSchemas.set(name, stateRecord[name]?.schema)
          }
        }
      }
      const events = doc.stream?.events
      if (events !== undefined) {
        for (const [eventName, actions] of Object.entries(events)) {
          collectActionBindings(
            actions,
            `${DOCUMENT_PATH_PREFIX}${escapeJsonPointerToken(docName)}/stream/events/${escapeJsonPointerToken(eventName)}`,
            new Map(),
            bindingScopes,
          )
        }
      }
    }
  }
  bindingScopes.sort((left, right) => right.prefix.length - left.prefix.length)

  const constraintStateTable = buildStateTableFromRecord(
    Array.from(constraintStateNames).sort(),
    (name) => constraintStateSchemas.get(name),
  )

  return { defaultStateTable, constraintStateTable, documentStateTables, bindingScopes }
}

function resolveScopeBindings(
  bindingScopes: readonly BindingScopeEntry[],
  path: string,
): ReadonlyMap<string, ExpressionBindingMeta> {
  for (const entry of bindingScopes) {
    if (path.startsWith(entry.prefix)) {
      return entry.bindings
    }
  }
  return new Map()
}

function resolveDocumentStateTable(tables: SpecScopeTables, path: string): DocumentStateTable {
  if (path.startsWith(DOCUMENT_PATH_PREFIX)) {
    const rest = path.slice(DOCUMENT_PATH_PREFIX.length)
    const slashIndex = rest.indexOf('/')
    const docName = slashIndex === -1 ? rest : rest.slice(0, slashIndex)
    const table = tables.documentStateTables.get(docName)
    if (table !== undefined) {
      return table
    }
  }
  if (path.startsWith(CONSTRAINTS_PATH_PREFIX)) {
    return tables.constraintStateTable
  }
  return tables.defaultStateTable
}

/**
 * Create a {@link SpecExpressionCompileHook} backed by a shared {@link DslCompiler}
 * and lowered {@link VmProgram} bytecode evaluators.
 */
export function createDslSpecExpressionCompileHook(
  options: DslSpecBridgeOptions = {},
): DslSpecBridge {
  const limits = options.limits ?? DEFAULT_LIMITS
  const compiler = new DslCompiler({
    limits,
    references:
      options.references ??
      (options.spec?.expressions as Readonly<Record<string, JsonValue>> | undefined),
    isPackageRegions: options.isPackageRegions ?? false,
  })
  const scopeTables = buildSpecScopeTables(options.spec, options.stateSlotNames ?? [])

  const compileExpr: SpecExpressionCompileHook = (
    rawExpr: JsonValue,
    compileOptions: SpecExpressionCompileOptions,
  ): CompiledSpecExpression => {
    const stateTable = compileOptions.canReadState
      ? resolveDocumentStateTable(scopeTables, compileOptions.path)
      : scopeTables.defaultStateTable
    const bindingMetas = resolveScopeBindings(scopeTables.bindingScopes, compileOptions.path)
    const scope = createCompilerScope({
      isWireContract: true,
      isIteration: compileOptions.hasItem === true,
      stateSlots: compileOptions.canReadState ? stateTable.slotMetas : new Map(),
      bindings: bindingMetas,
      bindingDepth: bindingMetas.size,
    })

    const compiledAst = compiler.compile(rawExpr, compileOptions.path, scope)
    const program = lowerCompiledExprToVmProgram(compiledAst)

    return (evalContext: SpecEvalContext): JsonValue => {
      const stateValues: JsonValue[] = []
      if (evalContext.state !== undefined) {
        for (const [name, slot] of stateTable.slotLookup) {
          const slotValue = evalContext.state[name]
          if (slotValue !== undefined) {
            stateValues[slot] = slotValue
          }
        }
      }
      const bindingValues: JsonValue[] = []
      if (evalContext.bindings !== undefined) {
        for (const [name, meta] of bindingMetas) {
          const bindingValue = evalContext.bindings[name]
          if (bindingValue !== undefined) {
            bindingValues[meta.slot] = bindingValue
          }
        }
      }
      const contextNode =
        evalContext.context !== undefined
          ? createJsonObjectOutput(
              Object.entries(evalContext.context).map(([key, entryValue]) => ({
                key,
                value: createJsonLeaf(entryValue),
              })),
            )
          : undefined
      const runtime = new VmRuntime(program, {
        input: evalContext.input,
        root: evalContext.root,
        item: evalContext.item,
        index: evalContext.index,
        context: contextNode !== undefined ? renderJsonOutput(contextNode) : undefined,
        stateSlots: stateValues,
        bindings: bindingValues,
        limits,
      })
      const output = runtime.run()
      return isAbsentOutputNode(output) ? ABSENT_VALUE : renderJsonOutput(output)
    }
  }

  return {
    compileExpr,
    compiler,
    assertAllExpressionsReachable(basePath = DEFAULT_EXPRESSIONS_PATH): void {
      compiler.assertAllExpressionsReachable(basePath)
    },
  }
}
