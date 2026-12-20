/**
 * Static regional proof checker enforcing DSL 3 `wire` / `core` / `schema` / `value`
 * region declarations, `recur` child-edge descent, `with_input` rebasing locks,
 * `capture_native` / `capture_source` wire-read proofs, and `reject` local-guard
 * proofs matching Go `package_regions.go` and `package_owner_regions.go`.
 */

import { Direction, IssueCode, type ProtocolError } from '../core/index.ts'
import { compactJsonValue, escapeJsonPointerToken } from '../value/index.ts'
import {
  DSL_REGION,
  type DslExpression,
  DslOp,
  DslPermission,
  type DslRegionKind,
  hasExpressionField,
  ITEM_DOMAIN,
  NODE_SCOPE,
} from './ast.ts'
import {
  type CompiledExprNode,
  type CompilerScope,
  createDslError,
  EMPTY_REGION_ORIGIN,
  type RegionalReads,
  type RegionOrigin,
  type RegionScope,
} from './types.ts'

const REGION_STAGE = 'wire'
const CORE_NODE_TYPE = 'Node'
const ARRAY_TYPE_SUFFIX = '[]'
const NON_LOCAL_WALK = -1
const OWNER_METADATA_SCOPE = 'metadata'
const SCHEMA_PROPERTIES_EDGE = '/schema/properties'
const SCHEMA_ITEMS_EDGE = '/schema/items'
const SCHEMA_ENTRY_VALUE_EDGE = '/value'
const CORE_CHILDREN_EDGE = '/children'
const CORE_REASONING_EDGE = '/reasoningContent'
const EMPTY_ARRAY_JSON = '[]'
const OWNER_REGIONS_REQUEST: readonly string[] = ['/content']
const OWNER_REGIONS_RESPONSE_METADATA: readonly string[] = ['/metadata', '/content']
const OWNER_REGIONS_EVENT_METADATA: readonly string[] = [
  '/metadata',
  '/item',
  '/response/metadata',
  '/response/content',
  '/request/content',
]
const OWNER_REGIONS_EVENT_NODE: readonly string[] = [
  '/item',
  '/response/content',
  '/request/content',
]

function createRegionError(path: string, reason: string): ProtocolError {
  return createDslError(IssueCode.INVALID_DEFINITION, path, reason, { stage: REGION_STAGE })
}

const NON_LOCAL_OPS: ReadonlySet<string> = new Set([
  DslOp.RECALL,
  DslOp.INDEX_VALUES,
  DslOp.INDEX_SIZE,
  DslOp.FORGET,
  DslOp.RESOLVE_ITEM,
  DslOp.READ_DELIVERED_ITEM,
  DslOp.TRACK_TOOL,
  DslOp.TRACK_TEXT,
  DslOp.TRACK_ARRAY,
  DslOp.TRACK_POSITION,
  DslOp.PROJECT_RANGE,
  DslOp.BUFFER_TEXT,
  DslOp.BUFFER_ARRAY,
  DslOp.RESUME_TEXT,
  DslOp.RESUME_TOOL,
  DslOp.REQUIRE_DISPOSITION,
  DslOp.IS_CARRIER,
  DslOp.NATIVE_MATCHES,
  DslOp.REPLAY_NATIVE,
])

/** Create a fresh root {@link RegionScope}. */
export function createEmptyRegionScope(): RegionScope {
  return {
    input: EMPTY_REGION_ORIGIN,
    root: EMPTY_REGION_ORIGIN,
    item: EMPTY_REGION_ORIGIN,
    inputReads: { walk: 0, isWhole: false },
    itemReads: { walk: 0, isWhole: false },
    active: 0,
    kind: '',
    isRebased: false,
    hasNonlocalGuard: false,
  }
}

/** Shallow-clone a {@link RegionScope} so child scopes never mutate parent flags. */
export function cloneRegionScope(scope: RegionScope): RegionScope {
  return {
    input: scope.input,
    root: scope.root,
    item: scope.item,
    inputReads: { ...scope.inputReads },
    itemReads: { ...scope.itemReads },
    active: scope.active,
    kind: scope.kind,
    isRebased: scope.isRebased,
    hasNonlocalGuard: scope.hasNonlocalGuard,
  }
}

/** Merge `other` regional read footprint into `target`. */
export function includeRegionalReads(target: RegionalReads, other: RegionalReads): void {
  target.isWhole = target.isWhole || other.isWhole
  if (target.walk === 0) {
    target.walk = other.walk
  } else if (other.walk !== 0 && target.walk !== other.walk) {
    target.walk = NON_LOCAL_WALK
  }
}

/** Return true when `reads` only touch data local to the specified `walk` region ID. */
export function isReadLocalToWalk(reads: RegionalReads, walk: number): boolean {
  return !reads.isWhole && (reads.walk === 0 || reads.walk === walk)
}

/** Mark the active `core` region as guarded by a non-local expression when applicable. */
export function addRegionGuard(regionScope: RegionScope, guard: CompiledExprNode): void {
  if (
    regionScope.kind === DSL_REGION.CORE &&
    !isReadLocalToWalk(guard.regionReads, regionScope.active)
  ) {
    regionScope.hasNonlocalGuard = true
  }
}

/** Aggregate child `regionReads` onto a compiled non-`read` node. */
export function collectNodeRegionReads(node: CompiledExprNode): void {
  if (node.op === DslOp.READ) {
    return
  }
  if (NON_LOCAL_OPS.has(node.op)) {
    node.regionReads.walk = NON_LOCAL_WALK
  }
  const singleChildren = [node.source, node.body, node.when, node.thenBranch, node.otherwise]
  for (const child of singleChildren) {
    if (child !== undefined) {
      includeRegionalReads(node.regionReads, child.regionReads)
    }
  }
  if (node.fields !== undefined) {
    for (const child of node.fields.values()) {
      includeRegionalReads(node.regionReads, child.regionReads)
    }
  }
  if (node.cases !== undefined) {
    for (const child of node.cases.values()) {
      includeRegionalReads(node.regionReads, child.regionReads)
    }
  }
  if (node.items !== undefined) {
    for (const child of node.items) {
      includeRegionalReads(node.regionReads, child.regionReads)
    }
  }
}

/** Derive the current input's {@link RegionOrigin} for a compile scope. */
export function getCurrentRegionOrigin(scope: CompilerScope): RegionOrigin {
  if (scope.hasInputScope) {
    return scope.regions.input
  }
  if ((scope.permissions & DslPermission.CAN_CAPTURE_WIRE) !== 0 || scope.isWireContract) {
    return { kind: DSL_REGION.WIRE, walk: 0, path: '', isWhole: true, isEntry: false }
  }
  if (scope.coreInput !== undefined) {
    return { kind: DSL_REGION.CORE, walk: 0, path: '', isWhole: true, isEntry: false }
  }
  return { kind: '', walk: 0, path: '', isWhole: true, isEntry: false }
}

/** Compute the {@link RegionOrigin} and {@link RegionalReads} produced by a `read` node. */
export function computeReadRegion(
  scope: CompilerScope,
  from: string,
  pointer: readonly string[],
  bindingName: string,
): { origin: RegionOrigin; reads: RegionalReads } {
  let origin: RegionOrigin = EMPTY_REGION_ORIGIN
  let reads: RegionalReads = { walk: NON_LOCAL_WALK, isWhole: false }

  switch (from) {
    case 'input':
      origin = getCurrentRegionOrigin(scope)
      if (scope.hasInputScope) {
        reads = { ...scope.regions.inputReads }
      }
      break
    case 'root':
      origin = scope.hasInputScope ? scope.regions.root : getCurrentRegionOrigin(scope)
      break
    case 'item':
      origin = scope.regions.item
      reads = { ...scope.regions.itemReads }
      break
    case 'binding': {
      const bound = scope.bindings.get(bindingName)
      if (bound !== undefined) {
        origin = bound.origin
        reads = { ...bound.reads }
      }
      break
    }
  }

  let nextPath = origin.path
  let nextWhole = origin.isWhole
  for (const part of pointer) {
    if (origin.kind !== '') {
      nextPath += `/${escapeJsonPointerToken(part)}`
    }
    nextWhole = false
  }
  origin = {
    kind: origin.kind,
    walk: origin.walk,
    path: nextPath,
    isWhole: nextWhole,
    isEntry: origin.isEntry,
  }

  if (origin.kind !== '' || from === 'root' || (from === 'input' && !scope.hasInputScope)) {
    reads = {
      walk: origin.kind === DSL_REGION.CORE && origin.walk !== 0 ? origin.walk : NON_LOCAL_WALK,
      isWhole: origin.isWhole,
    }
  } else if (origin.isWhole) {
    reads.isWhole = true
  }

  return { origin, reads }
}

/** Validate declared `domain`, `scope`, and `region` attributes before compiling children. */
export function checkRegionalDeclaration(
  expression: DslExpression,
  path: string,
  isPackageRegions: boolean,
): void {
  if (expression.op === DslOp.VISIT) {
    if (expression.domain || hasExpressionField(expression.presentMask, 'domain')) {
      if (expression.domain !== ITEM_DOMAIN || !isPackageRegions) {
        throw createRegionError(
          `${path}/domain`,
          'visit domain must be "item" in a DSL 3 regional program',
        )
      }
    }
    return
  }
  if (expression.op !== DslOp.REJECT) {
    return
  }
  const hasScope = Boolean(expression.scope) || hasExpressionField(expression.presentMask, 'scope')
  if (!hasScope) {
    if (expression.region || hasExpressionField(expression.presentMask, 'region')) {
      throw createRegionError(`${path}/region`, 'reject region requires scope "node"')
    }
    return
  }
  if (expression.scope !== NODE_SCOPE || !isPackageRegions) {
    throw createRegionError(
      `${path}/scope`,
      'reject scope must be "node" in a DSL 3 regional program',
    )
  }
  if (expression.region !== DSL_REGION.CORE) {
    throw createRegionError(`${path}/region`, 'node rejection requires region "core"')
  }
}

/** Mutable counter allocating unique lexical traversal IDs during compilation. */
export interface RegionWalkAllocator {
  nextWalkId: number
  readonly depth: number
  readonly nodes: number
}

/** Return the element core type for `T[]` encoded as `"Node[]"` etc. */
export function coreArrayElementType(coreType: string | undefined): string | undefined {
  if (coreType === undefined || !coreType.endsWith(ARRAY_TYPE_SUFFIX)) {
    return undefined
  }
  return coreType.slice(0, -ARRAY_TYPE_SUFFIX.length)
}

/** Bind regional proofs onto `compiled` and update `childScope.regions` for child compilation. */
export function bindExpressionRegion(
  compiled: CompiledExprNode,
  authored: DslExpression,
  scope: CompilerScope,
  childScope: CompilerScope,
  allocator: RegionWalkAllocator,
): void {
  const source = compiled.source
  switch (compiled.op) {
    case DslOp.CHOOSE:
    case DslOp.ENUM:
      if (source !== undefined) {
        addRegionGuard(childScope.regions, source)
      }
      return
    case DslOp.REJECT:
      bindRejectRegion(compiled, authored, scope, allocator)
      return
    case DslOp.WITH_INPUT:
      if (source === undefined) {
        return
      }
      if (!scope.hasInputScope) {
        childScope.regions.root = getCurrentRegionOrigin(scope)
      }
      childScope.regions.input = source.origin
      childScope.regions.inputReads = { ...source.regionReads }
      childScope.regions.isRebased = scope.regions.active !== 0
      if (source.origin.kind === DSL_REGION.WIRE && source.op !== DslOp.READ) {
        childScope.regions.input = EMPTY_REGION_ORIGIN
      }
      return
    case DslOp.MAP:
    case DslOp.FLATMAP:
    case DslOp.FILTER:
    case DslOp.GROUP_RUNS:
      bindIterationRegion(compiled, scope, childScope)
      return
    case DslOp.CAPTURE_NATIVE:
    case DslOp.CAPTURE_SOURCE:
      if (
        source === undefined ||
        source.op !== DslOp.READ ||
        source.origin.kind !== DSL_REGION.WIRE
      ) {
        throw createRegionError(
          `${compiled.path}/source`,
          'capture requires a fixed read with original wire provenance',
        )
      }
      declareRegionProof(compiled, authored, DSL_REGION.WIRE, scope.regions.active, allocator)
      return
    case DslOp.WALK:
    case DslOp.VISIT:
      bindTraversalRegion(compiled, authored, childScope, allocator)
      return
    case DslOp.RECUR: {
      const kind = scope.regions.kind
      const active = scope.regions.active
      if (scope.regions.isRebased) {
        throw createRegionError(
          `${compiled.path}/source`,
          'recur cannot re-enter its enclosing region with a rebound input',
        )
      }
      if (active === 0 || kind === '' || !provesRegionalDescent(source, kind, active)) {
        throw createRegionError(
          `${compiled.path}/source`,
          'recur must select a strict child edge of its enclosing region',
        )
      }
      declareRegionProof(compiled, authored, kind, active, allocator)
      return
    }
  }
}

function bindRejectRegion(
  compiled: CompiledExprNode,
  authored: DslExpression,
  scope: CompilerScope,
  allocator: RegionWalkAllocator,
): void {
  if (authored.scope !== NODE_SCOPE) {
    return
  }
  const { kind, active, hasNonlocalGuard } = scope.regions
  if (kind !== DSL_REGION.CORE || active === 0) {
    throw createRegionError(
      `${compiled.path}/scope`,
      'node rejection requires an enclosing proven Core2 node visit or walk',
    )
  }
  if (hasNonlocalGuard) {
    throw createRegionError(
      `${compiled.path}/scope`,
      'node rejection cannot be selected by reads outside its Core2 node region',
    )
  }
  if (compiled.source !== undefined && !isReadLocalToWalk(compiled.source.regionReads, active)) {
    throw createRegionError(
      `${compiled.path}/source`,
      'node rejection diagnostic pointer cannot read outside its Core2 node region',
    )
  }
  declareRegionProof(compiled, authored, kind, active, allocator)
}

function bindIterationRegion(
  compiled: CompiledExprNode,
  scope: CompilerScope,
  childScope: CompilerScope,
): void {
  const source = compiled.source
  if (source === undefined) {
    return
  }
  addRegionGuard(childScope.regions, source)
  childScope.regions.item = EMPTY_REGION_ORIGIN
  childScope.regions.itemReads = { ...source.regionReads }
  const { origin } = selectRegionOrigin(source)
  if (
    compiled.op !== DslOp.GROUP_RUNS &&
    (source.op === DslOp.READ || origin.kind === DSL_REGION.CORE)
  ) {
    childScope.regions.item = {
      kind: origin.kind,
      walk: origin.walk,
      path: origin.walk !== 0 ? `${origin.path}/[]` : origin.path,
      isWhole: false,
      isEntry: origin.isEntry,
    }
  } else if (
    source.op === DslOp.ENTRIES &&
    isSchemaEdge(source.source, scope.regions.active, SCHEMA_PROPERTIES_EDGE)
  ) {
    childScope.regions.item = {
      kind: DSL_REGION.SCHEMA,
      walk: scope.regions.active,
      path: '',
      isWhole: false,
      isEntry: true,
    }
  }
  if (compiled.op === DslOp.FILTER && origin.kind === DSL_REGION.CORE) {
    compiled.origin = origin
  }
}

function bindTraversalRegion(
  compiled: CompiledExprNode,
  authored: DslExpression,
  childScope: CompilerScope,
  allocator: RegionWalkAllocator,
): void {
  const source = compiled.source
  if (source === undefined) {
    return
  }
  const { origin, hasOrigin } = selectRegionOrigin(source)
  if (source.regionReads.isWhole || (hasOrigin && origin.isWhole)) {
    throw createRegionError(
      `${compiled.path}/source`,
      'traversal must not select the whole input document',
    )
  }
  let kind: DslRegionKind | '' = origin.kind
  if (kind === DSL_REGION.CORE) {
    const selectedType =
      compiled.op === DslOp.WALK ? coreArrayElementType(source.coreType) : source.coreType
    if (selectedType !== CORE_NODE_TYPE) {
      kind = ''
    }
  }
  if (compiled.op === DslOp.WALK && isSchemaRegionSeed(source)) {
    kind = DSL_REGION.SCHEMA
  }
  if (compiled.op === DslOp.VISIT && (kind === '' || authored.region === DSL_REGION.VALUE)) {
    kind = DSL_REGION.VALUE
  }
  if (kind === '') {
    throw createRegionError(
      `${compiled.path}/source`,
      'recursive traversal requires a fixed wire, Core2, or schema region',
    )
  }
  if (kind === DSL_REGION.WIRE && source.op !== DslOp.READ) {
    throw createRegionError(
      `${compiled.path}/source`,
      'wire traversal requires a fixed original wire read',
    )
  }
  allocator.nextWalkId++
  const walkId = allocator.nextWalkId
  childScope.regions.active = walkId
  childScope.regions.kind = kind
  childScope.regions.isRebased = false
  childScope.regions.hasNonlocalGuard = false
  childScope.regions.item =
    kind === DSL_REGION.VALUE
      ? EMPTY_REGION_ORIGIN
      : { kind, walk: walkId, path: '', isWhole: false, isEntry: false }
  childScope.regions.itemReads = { ...source.regionReads }

  declareRegionProof(compiled, authored, kind, walkId, allocator)
  if (compiled.op === DslOp.VISIT && authored.domain !== ITEM_DOMAIN) {
    throw createRegionError(`${compiled.path}/domain`, 'visit requires domain "item"')
  }
}

function declareRegionProof(
  compiled: CompiledExprNode,
  authored: DslExpression,
  kind: DslRegionKind,
  walk: number,
  allocator: RegionWalkAllocator,
): void {
  if (authored.region !== kind) {
    throw createRegionError(
      `${compiled.path}/region`,
      `${compiled.op} requires region "${kind}" for this source`,
    )
  }
  compiled.region = {
    kind,
    walk,
    depth: allocator.depth,
    nodes: allocator.nodes,
    hasRetainedWire: compiled.op === DslOp.CAPTURE_NATIVE,
  }
}

function selectRegionOrigin(node: CompiledExprNode): { origin: RegionOrigin; hasOrigin: boolean } {
  if (node.op === DslOp.IF && isEmptyRegionArray(node.otherwise) && node.thenBranch !== undefined) {
    return selectRegionOrigin(node.thenBranch)
  }
  return { origin: node.origin, hasOrigin: node.origin.kind !== '' }
}

function isEmptyRegionArray(node: CompiledExprNode | undefined): boolean {
  if (node === undefined) {
    return false
  }
  if (node.op === DslOp.LITERAL && node.value !== undefined) {
    return compactJsonValue(node.value) === EMPTY_ARRAY_JSON
  }
  return node.op === DslOp.ARRAY && (node.items === undefined || node.items.length === 0)
}

function isSchemaRegionSeed(node: CompiledExprNode): boolean {
  if (node.op !== DslOp.ARRAY || node.items === undefined || node.items.length !== 1) {
    return false
  }
  const seed = node.items[0]
  if (
    seed === undefined ||
    seed.op !== DslOp.OBJECT ||
    seed.fields === undefined ||
    seed.fields.size !== 2
  ) {
    return false
  }
  const schemaField = seed.fields.get('schema')
  return schemaField !== undefined && schemaField.op === DslOp.READ && seed.fields.has('path')
}

function isSchemaEdge(node: CompiledExprNode | undefined, walk: number, path: string): boolean {
  if (node === undefined || walk === 0) {
    return false
  }
  return (
    node.origin.kind === DSL_REGION.SCHEMA &&
    node.origin.walk === walk &&
    node.origin.path === path &&
    node.origin.isEntry === (path === SCHEMA_ENTRY_VALUE_EDGE)
  )
}

function isChildSchemaRecord(
  node: CompiledExprNode | undefined,
  walk: number,
  edge: string,
): boolean {
  if (
    node === undefined ||
    node.op !== DslOp.OBJECT ||
    node.fields === undefined ||
    node.fields.size !== 2
  ) {
    return false
  }
  return node.fields.has('path') && isSchemaEdge(node.fields.get('schema'), walk, edge)
}

/**
 * Prove that `source` represents a strictly descending child edge within `kind`/`walk`.
 * Supports empty arrays, `if`/`choose` all-branch proofs, `schema` `items`/`properties`,
 * `core` `/children`|`/reasoningContent`, and strict descendant pointers on `wire`.
 */
export function provesRegionalDescent(
  source: CompiledExprNode | undefined,
  kind: DslRegionKind,
  walk: number,
): boolean {
  if (source === undefined || kind === DSL_REGION.VALUE) {
    return false
  }
  if (isEmptyRegionArray(source)) {
    return true
  }
  if (kind === DSL_REGION.WIRE && source.op !== DslOp.READ) {
    return false
  }
  if (source.op === DslOp.IF) {
    return (
      provesRegionalDescent(source.thenBranch, kind, walk) &&
      provesRegionalDescent(source.otherwise, kind, walk)
    )
  }
  if (source.op === DslOp.CHOOSE) {
    if (!provesRegionalDescent(source.otherwise, kind, walk)) {
      return false
    }
    if (source.cases !== undefined) {
      for (const branch of source.cases.values()) {
        if (!provesRegionalDescent(branch, kind, walk)) {
          return false
        }
      }
    }
    return true
  }
  if (kind === DSL_REGION.SCHEMA) {
    if (source.op === DslOp.ARRAY) {
      return (
        source.items !== undefined &&
        source.items.length === 1 &&
        isChildSchemaRecord(source.items[0], walk, SCHEMA_ITEMS_EDGE)
      )
    }
    if (source.op === DslOp.MAP && source.source !== undefined) {
      return (
        source.source.op === DslOp.ENTRIES &&
        isSchemaEdge(source.source.source, walk, SCHEMA_PROPERTIES_EDGE) &&
        isChildSchemaRecord(source.body, walk, SCHEMA_ENTRY_VALUE_EDGE)
      )
    }
    return false
  }
  if (source.op !== DslOp.READ || source.origin.kind !== kind || source.origin.walk !== walk) {
    return false
  }
  if (kind === DSL_REGION.CORE) {
    return source.origin.path === CORE_CHILDREN_EDGE || source.origin.path === CORE_REASONING_EDGE
  }
  return kind === DSL_REGION.WIRE && source.origin.path.startsWith('/')
}

/** Return the ordered canonical Core2 owner region catalog for encode `reject` effects. */
export function getOwnerRegionCatalog(direction: Direction, scope: string): readonly string[] {
  switch (direction) {
    case Direction.ENCODE_REQUEST:
      return OWNER_REGIONS_REQUEST
    case Direction.ENCODE_RESPONSE:
      return scope === OWNER_METADATA_SCOPE
        ? OWNER_REGIONS_RESPONSE_METADATA
        : OWNER_REGIONS_REQUEST
    case Direction.ENCODE_EVENT:
    case Direction.ENCODE_UPSTREAM_EVENT:
      return scope === OWNER_METADATA_SCOPE
        ? OWNER_REGIONS_EVENT_METADATA
        : OWNER_REGIONS_EVENT_NODE
    default:
      return []
  }
}

/** Validate that declared Core2 owner regions are unique and strictly ordered for `direction`/`scope`. */
export function validateOwnerRegions(
  direction: Direction,
  scope: string,
  regions: readonly string[] | undefined,
  path: string,
): readonly string[] {
  if (scope !== NODE_SCOPE && scope !== OWNER_METADATA_SCOPE) {
    if (regions !== undefined) {
      throw createRegionError(`${path}/regions`, 'regions require a node or metadata rejection')
    }
    return []
  }
  if (regions === undefined || regions.length === 0) {
    throw createRegionError(`${path}/regions`, 'requires explicit Core2 owner regions')
  }
  let catalog = getOwnerRegionCatalog(direction, scope)
  for (const [index, name] of regions.entries()) {
    const matchIndex = catalog.indexOf(name)
    if (matchIndex === -1) {
      throw createRegionError(
        `${path}/regions/${index}`,
        `"${name}" is not an ordered, unique Core2 region for ${direction} ${scope}`,
      )
    }
    catalog = catalog.slice(matchIndex + 1)
  }
  return regions
}
