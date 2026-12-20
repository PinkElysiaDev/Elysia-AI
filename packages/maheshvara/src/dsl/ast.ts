/**
 * Authoritative DSL 3 AST types, all 84 operation constants, 31-field expression
 * presence masks, runtime metadata allowlist, and static operation catalog
 * matching Go `authoring.go`, `expression.go`, and `definition.go`.
 */

import type { RejectDiagnosticSpec } from '../spec/index.ts'
import type { JsonSchemaType, JsonValue } from '../value/index.ts'

/** All 84 DSL 3 expression operation names. */
export const DslOp = {
  READ: 'read',
  LET: 'let',
  WITH_INPUT: 'with_input',
  TRACK_TOOL: 'track_tool',
  TRACK_TEXT: 'track_text',
  TRACK_ARRAY: 'track_array',
  REQUIRE_DISPOSITION: 'require_disposition',
  TRACK_POSITION: 'track_position',
  PROJECT_RANGE: 'project_range',
  JSON_DIGEST: 'json_digest',
  BUFFER_TEXT: 'buffer_text',
  BUFFER_ARRAY: 'buffer_array',
  READ_DELIVERED_ITEM: 'read_delivered_item',
  RESUME_TEXT: 'resume_text',
  RESUME_TOOL: 'resume_tool',
  POINTER_JOIN: 'pointer_join',
  RESOLVE_ITEM: 'resolve_item',
  INDEX_VALUES: 'index_values',
  WITH_INDEX: 'with_index',
  REMEMBER: 'remember',
  RECALL: 'recall',
  FORGET: 'forget',
  INDEX_SIZE: 'index_size',
  INDEX: 'index',
  LITERAL: 'literal',
  OMIT: 'omit',
  REJECT: 'reject',
  OBJECT: 'object',
  CHECK_FIELDS: 'check_fields',
  ARRAY: 'array',
  LENGTH: 'length',
  UTF16_LENGTH: 'utf16_length',
  MAP: 'map',
  WALK: 'walk',
  VISIT: 'visit',
  RECUR: 'recur',
  CAPTURE_NATIVE: 'capture_native',
  CAPTURE_SOURCE: 'capture_source',
  IS_CARRIER: 'is_carrier',
  REPLAY_NATIVE: 'replay_native',
  NATIVE_MATCHES: 'native_matches',
  FLATMAP: 'flatmap',
  FILTER: 'filter',
  GROUP_RUNS: 'group_runs',
  CHOOSE: 'choose',
  IF: 'if',
  ENUM: 'enum',
  CAST: 'cast',
  MERGE: 'merge',
  MERGE_DEEP: 'merge_deep',
  CHECK_USAGE: 'check_usage',
  CHECK_LINKS: 'check_links',
  MERGE_USAGE: 'merge_usage',
  PROJECT: 'project',
  KEYS: 'keys',
  ENTRIES: 'entries',
  FROM_ENTRIES: 'from_entries',
  CONCAT: 'concat',
  JOIN: 'join',
  SORT: 'sort',
  ASSOCIATE: 'associate',
  EXISTS: 'exists',
  PRESENT: 'present',
  TYPE: 'type',
  IS_INTEGER: 'is_integer',
  IS_INTEGRAL: 'is_integral',
  INTEGER: 'integer',
  EQUAL: 'equal',
  EQUAL_TEXT: 'equal_text',
  ALL: 'all',
  ANY: 'any',
  NOT: 'not',
  PARSE_JSON: 'parse_json',
  STRINGIFY_JSON: 'stringify_json',
  SPLIT_DATA_URI: 'split_data_uri',
  STRIP_PREFIX: 'strip_prefix',
  TRIM_PREFIX: 'trim_prefix',
  LOWER: 'lower',
  HAS_CONTROL: 'has_control',
  QUOTE_STRING: 'quote_string',
  HAS_PREFIX: 'has_prefix',
  CONTAINS: 'contains',
  MATCHES_CHARSET: 'matches_charset',
  REF: 'ref',
} as const

/** Union of all 84 DSL 3 operation names. */
export type DslOp = (typeof DslOp)[keyof typeof DslOp]

/** Exact 31 expression field names in bit-index order matching Go `expressionFieldNames`. */
export const EXPRESSION_FIELD_NAMES = [
  'op',
  'operation',
  'name',
  'namespace',
  'keyMode',
  'from',
  'path',
  'value',
  'fields',
  'items',
  'source',
  'body',
  'when',
  'then',
  'otherwise',
  'cases',
  'values',
  'to',
  'key',
  'keys',
  'prefixes',
  'policy',
  'onConflict',
  'onUnknown',
  'diagnostic',
  'reason',
  'ref',
  'required',
  'region',
  'scope',
  'domain',
] as const

/** Union of all 31 expression field names. */
export type ExpressionFieldName = (typeof EXPRESSION_FIELD_NAMES)[number]

/** Bitmask covering all 31 allowed expression fields. */
export const EXPRESSION_FIELD_BITS: Readonly<Record<ExpressionFieldName, number>> = (() => {
  const bits = {} as Record<ExpressionFieldName, number>
  EXPRESSION_FIELD_NAMES.forEach((fieldName, index) => {
    bits[fieldName] = 1 << index
  })
  return bits
})()

/** Valid `read.from` scopes in DSL 3. */
export const READ_SCOPES = [
  'input',
  'root',
  'item',
  'context',
  'runtime',
  'state',
  'binding',
] as const

/** Union of valid `read.from` scope names. */
export type ReadScope = (typeof READ_SCOPES)[number]

/** Fast membership set for valid `read.from` scopes. */
export const READ_SCOPE_SET: ReadonlySet<string> = new Set(READ_SCOPES)

/** Regional proof domain constants matching Go `package_regions.go`. */
export const DSL_REGION = {
  WIRE: 'wire',
  CORE: 'core',
  SCHEMA: 'schema',
  VALUE: 'value',
} as const

/** Union of valid DSL 3 region names. */
export type DslRegionKind = (typeof DSL_REGION)[keyof typeof DSL_REGION]

/** Declared traversal domain for `visit`. */
export const ITEM_DOMAIN = 'item'

/** Declared local-guard scope for `reject`. */
export const NODE_SCOPE = 'node'

/** Diagnostic metadata for `merge_deep`, `from_entries`, and `check_fields`. */
export interface DslFieldDiagnostic {
  readonly code: string
  readonly stage: string
  readonly pathPrefix: string
  readonly reason: string
  readonly suggestion?: string
}

/** Parsed, field-mask-validated DSL 3 expression AST node. */
export interface DslExpression {
  readonly presentMask: number
  readonly unknownKeys: readonly string[]
  readonly isCompactRead: boolean
  readonly op: string
  readonly operation?: string
  readonly name?: string
  readonly namespace?: string
  readonly keyMode?: string
  readonly from?: string
  readonly path?: string
  readonly value?: JsonValue
  readonly fields?: Readonly<Record<string, DslExpression>>
  readonly items?: readonly DslExpression[]
  readonly hasItemsField?: boolean
  readonly source?: DslExpression
  readonly body?: DslExpression
  readonly when?: DslExpression
  readonly thenBranch?: DslExpression
  readonly otherwise?: DslExpression
  readonly cases?: Readonly<Record<string, DslExpression>>
  readonly values?: Readonly<Record<string, JsonValue>>
  readonly to?: JsonSchemaType
  readonly key?: string
  readonly keys?: readonly string[]
  readonly hasKeysField?: boolean
  readonly prefixes?: readonly string[]
  readonly hasPrefixesField?: boolean
  readonly policy?: string
  readonly onConflict?: DslFieldDiagnostic
  readonly onUnknown?: DslFieldDiagnostic
  readonly diagnostic?: RejectDiagnosticSpec
  readonly reason?: string
  readonly ref?: string
  readonly required?: boolean
  readonly region?: string
  readonly scope?: string
  readonly domain?: string
}

/** Static metadata contract for a single DSL 3 operation. */
export interface DslOperationInfo {
  readonly name: DslOp
  readonly fields: readonly ExpressionFieldName[]
  readonly required: readonly ExpressionFieldName[]
  readonly result: JsonSchemaType
  readonly allowedMask: number
  readonly requiredMask: number
}

function buildOperationInfo(
  name: DslOp,
  fields: readonly ExpressionFieldName[],
  required: readonly ExpressionFieldName[],
  result: JsonSchemaType,
): DslOperationInfo {
  let allowedMask = EXPRESSION_FIELD_BITS.op
  for (const field of fields) {
    allowedMask |= EXPRESSION_FIELD_BITS[field]
  }
  let requiredMask = 0
  for (const field of required) {
    requiredMask |= EXPRESSION_FIELD_BITS[field]
  }
  return { name, fields, required, result, allowedMask, requiredMask }
}

const ANY: JsonSchemaType = 'any'
const ARR: JsonSchemaType = 'array'
const BOOL: JsonSchemaType = 'boolean'
const INT: JsonSchemaType = 'integer'
const OBJ: JsonSchemaType = 'object'
const STR: JsonSchemaType = 'string'

/** Complete authoritative catalog of all 84 DSL 3 operations. */
export const DSL_OPERATION_CATALOG: readonly DslOperationInfo[] = [
  buildOperationInfo(DslOp.READ, ['from', 'name', 'path', 'required'], [], ANY),
  buildOperationInfo(DslOp.LET, ['name', 'source', 'body'], ['name', 'source', 'body'], ANY),
  buildOperationInfo(DslOp.WITH_INPUT, ['source', 'body'], ['source', 'body'], ANY),
  buildOperationInfo(DslOp.TRACK_TOOL, ['name', 'source', 'body'], ['name', 'source', 'body'], STR),
  buildOperationInfo(
    DslOp.TRACK_TEXT,
    ['name', 'source', 'body', 'policy'],
    ['name', 'source', 'body', 'policy'],
    STR,
  ),
  buildOperationInfo(
    DslOp.TRACK_ARRAY,
    ['name', 'source', 'body', 'policy'],
    ['name', 'source', 'body', 'policy'],
    ARR,
  ),
  buildOperationInfo(DslOp.REQUIRE_DISPOSITION, ['name', 'source'], ['name', 'source'], BOOL),
  buildOperationInfo(
    DslOp.TRACK_POSITION,
    ['name', 'source', 'body'],
    ['name', 'source', 'body'],
    INT,
  ),
  buildOperationInfo(
    DslOp.PROJECT_RANGE,
    ['name', 'source', 'body'],
    ['name', 'source', 'body'],
    OBJ,
  ),
  buildOperationInfo(DslOp.JSON_DIGEST, ['source'], ['source'], STR),
  buildOperationInfo(
    DslOp.BUFFER_TEXT,
    ['name', 'source', 'body', 'operation'],
    ['name', 'source', 'operation'],
    STR,
  ),
  buildOperationInfo(
    DslOp.BUFFER_ARRAY,
    ['name', 'source', 'body', 'operation'],
    ['name', 'source', 'operation'],
    ARR,
  ),
  buildOperationInfo(
    DslOp.READ_DELIVERED_ITEM,
    ['namespace', 'source'],
    ['namespace', 'source'],
    OBJ,
  ),
  buildOperationInfo(
    DslOp.RESUME_TEXT,
    ['namespace', 'name', 'source', 'body'],
    ['namespace', 'name', 'source', 'body'],
    ANY,
  ),
  buildOperationInfo(
    DslOp.RESUME_TOOL,
    ['namespace', 'name', 'source', 'body'],
    ['namespace', 'name', 'source', 'body'],
    ANY,
  ),
  buildOperationInfo(DslOp.POINTER_JOIN, ['source', 'items'], ['source', 'items'], STR),
  buildOperationInfo(DslOp.RESOLVE_ITEM, ['source'], ['source'], OBJ),
  buildOperationInfo(DslOp.INDEX_VALUES, ['name'], ['name'], ARR),
  buildOperationInfo(
    DslOp.WITH_INDEX,
    ['name', 'keyMode', 'policy', 'body'],
    ['name', 'keyMode', 'policy', 'body'],
    ANY,
  ),
  buildOperationInfo(DslOp.REMEMBER, ['name', 'source', 'body'], ['name', 'source', 'body'], ANY),
  buildOperationInfo(DslOp.RECALL, ['name', 'source', 'policy'], ['name', 'source', 'policy'], ANY),
  buildOperationInfo(DslOp.FORGET, ['name', 'source'], ['name', 'source'], BOOL),
  buildOperationInfo(DslOp.INDEX_SIZE, ['name'], ['name'], INT),
  buildOperationInfo(DslOp.INDEX, [], [], INT),
  buildOperationInfo(DslOp.LITERAL, ['value'], ['value'], ANY),
  buildOperationInfo(DslOp.OMIT, [], [], ANY),
  buildOperationInfo(
    DslOp.REJECT,
    ['path', 'source', 'reason', 'diagnostic', 'scope', 'region'],
    ['reason', 'diagnostic'],
    ANY,
  ),
  buildOperationInfo(DslOp.OBJECT, ['fields'], [], OBJ),
  buildOperationInfo(
    DslOp.CHECK_FIELDS,
    ['source', 'keys', 'prefixes', 'policy', 'onUnknown'],
    ['source', 'keys', 'policy', 'onUnknown'],
    OBJ,
  ),
  buildOperationInfo(DslOp.ARRAY, ['items'], [], ARR),
  buildOperationInfo(DslOp.LENGTH, ['source'], ['source'], INT),
  buildOperationInfo(DslOp.UTF16_LENGTH, ['source'], ['source'], INT),
  buildOperationInfo(DslOp.MAP, ['source', 'body'], ['source', 'body'], ARR),
  buildOperationInfo(DslOp.WALK, ['source', 'body', 'region'], ['source', 'body', 'region'], ARR),
  buildOperationInfo(
    DslOp.VISIT,
    ['source', 'body', 'region', 'domain'],
    ['source', 'body', 'region', 'domain'],
    ANY,
  ),
  buildOperationInfo(DslOp.RECUR, ['source', 'region'], ['source', 'region'], ARR),
  buildOperationInfo(DslOp.CAPTURE_NATIVE, ['source', 'region'], ['source', 'region'], OBJ),
  buildOperationInfo(DslOp.CAPTURE_SOURCE, ['source', 'region'], ['source', 'region'], OBJ),
  buildOperationInfo(DslOp.IS_CARRIER, ['source'], ['source'], BOOL),
  buildOperationInfo(DslOp.REPLAY_NATIVE, ['source'], ['source'], ANY),
  buildOperationInfo(
    DslOp.NATIVE_MATCHES,
    ['source', 'path', 'operation', 'name'],
    ['source', 'operation'],
    BOOL,
  ),
  buildOperationInfo(DslOp.FLATMAP, ['source', 'body'], ['source', 'body'], ARR),
  buildOperationInfo(DslOp.FILTER, ['source', 'when'], ['source', 'when'], ARR),
  buildOperationInfo(DslOp.GROUP_RUNS, ['source', 'when'], ['source', 'when'], ARR),
  buildOperationInfo(DslOp.CHOOSE, ['source', 'cases', 'otherwise'], ['source', 'cases'], ANY),
  buildOperationInfo(DslOp.IF, ['when', 'then', 'otherwise'], ['when', 'then'], ANY),
  buildOperationInfo(DslOp.ENUM, ['source', 'values', 'otherwise'], ['source', 'values'], ANY),
  buildOperationInfo(DslOp.CAST, ['source', 'to'], ['source', 'to'], ANY),
  buildOperationInfo(DslOp.MERGE, ['items', 'policy'], ['items', 'policy'], OBJ),
  buildOperationInfo(DslOp.MERGE_DEEP, ['items', 'onConflict'], ['items'], OBJ),
  buildOperationInfo(DslOp.CHECK_USAGE, ['source'], ['source'], ANY),
  buildOperationInfo(
    DslOp.CHECK_LINKS,
    ['source', 'policy', 'required'],
    ['source', 'policy'],
    BOOL,
  ),
  buildOperationInfo(DslOp.MERGE_USAGE, ['items'], ['items'], OBJ),
  buildOperationInfo(
    DslOp.PROJECT,
    ['source', 'keys', 'policy'],
    ['source', 'keys', 'policy'],
    OBJ,
  ),
  buildOperationInfo(DslOp.KEYS, ['source'], ['source'], ARR),
  buildOperationInfo(DslOp.ENTRIES, ['source', 'policy'], ['source'], ARR),
  buildOperationInfo(
    DslOp.FROM_ENTRIES,
    ['source', 'policy', 'onConflict'],
    ['source', 'policy'],
    OBJ,
  ),
  buildOperationInfo(DslOp.CONCAT, ['items'], ['items'], ARR),
  buildOperationInfo(DslOp.JOIN, ['items', 'source'], [], STR),
  buildOperationInfo(DslOp.SORT, ['source', 'key'], ['source', 'key'], ARR),
  buildOperationInfo(DslOp.ASSOCIATE, ['source', 'key'], ['source', 'key'], OBJ),
  buildOperationInfo(DslOp.EXISTS, ['source'], ['source'], BOOL),
  buildOperationInfo(DslOp.PRESENT, ['source'], ['source'], BOOL),
  buildOperationInfo(DslOp.TYPE, ['source'], ['source'], STR),
  buildOperationInfo(DslOp.IS_INTEGER, ['source'], ['source'], BOOL),
  buildOperationInfo(DslOp.IS_INTEGRAL, ['source'], ['source'], BOOL),
  buildOperationInfo(DslOp.INTEGER, ['operation', 'items'], ['operation', 'items'], ANY),
  buildOperationInfo(DslOp.EQUAL, ['items'], ['items'], BOOL),
  buildOperationInfo(DslOp.EQUAL_TEXT, ['items'], ['items'], BOOL),
  buildOperationInfo(DslOp.ALL, ['items'], ['items'], BOOL),
  buildOperationInfo(DslOp.ANY, ['items'], ['items'], BOOL),
  buildOperationInfo(DslOp.NOT, ['source'], ['source'], BOOL),
  buildOperationInfo(DslOp.PARSE_JSON, ['source'], ['source'], ANY),
  buildOperationInfo(DslOp.STRINGIFY_JSON, ['source'], ['source'], STR),
  buildOperationInfo(DslOp.SPLIT_DATA_URI, ['source'], ['source'], OBJ),
  buildOperationInfo(DslOp.STRIP_PREFIX, ['source', 'value'], ['source', 'value'], STR),
  buildOperationInfo(DslOp.TRIM_PREFIX, ['source', 'value'], ['source', 'value'], STR),
  buildOperationInfo(DslOp.LOWER, ['source'], ['source'], STR),
  buildOperationInfo(DslOp.HAS_CONTROL, ['source'], ['source'], BOOL),
  buildOperationInfo(DslOp.QUOTE_STRING, ['source'], ['source'], STR),
  buildOperationInfo(DslOp.HAS_PREFIX, ['source', 'value'], ['source', 'value'], BOOL),
  buildOperationInfo(DslOp.CONTAINS, ['source', 'value'], ['source', 'value'], BOOL),
  buildOperationInfo(DslOp.MATCHES_CHARSET, ['source', 'value'], ['source', 'value'], BOOL),
  buildOperationInfo(DslOp.REF, ['ref'], ['ref'], ANY),
]

/** Fast lookup map from operation name to its {@link DslOperationInfo}. */
export const DSL_OPERATION_MAP: ReadonlyMap<string, DslOperationInfo> = new Map(
  DSL_OPERATION_CATALOG.map((info) => [info.name, info]),
)

/** Permission bitflags controlling scope access inside DSL 3 compilation. */
export const DslPermission = {
  CAN_READ_RUNTIME: 1 << 0,
  CAN_READ_OPERATION: 1 << 1,
  CAN_READ_ENCODING_STATE: 1 << 2,
  CAN_READ_CONTINUATION: 1 << 3,
  CAN_READ_CLIENT_OUTPUT: 1 << 4,
  CAN_READ_NATIVE_FRAME: 1 << 5,
  CAN_READ_FRAME_USAGE: 1 << 6,
  CAN_READ_OUTPUT_STREAM: 1 << 7,
  CAN_SELECT_CARRIER: 1 << 8,
  CAN_READ_NATIVE: 1 << 9,
  CAN_CAPTURE_WIRE: 1 << 10,
  CAN_USE_STREAM_PRIMITIVES: 1 << 11,
  CAN_WRITE_STREAM_INDEXES: 1 << 12,
  CAN_REQUIRE_DISPOSITION: 1 << 13,
} as const

/** Allowlisted `$runtime/...` metadata path entry matching Go `expression.go`. */
export interface RuntimePathSpec {
  readonly path: string
  readonly isPrefix: boolean
  readonly result: JsonSchemaType
  readonly permission: number
  readonly shouldRequireRuntimeFallback?: boolean
}

/** Complete 15-path allowlist for `$runtime/...` reads. */
export const RUNTIME_PATH_ALLOWLIST: readonly RuntimePathSpec[] = [
  {
    path: '/encoding/hasRendered',
    isPrefix: false,
    result: BOOL,
    permission: DslPermission.CAN_READ_ENCODING_STATE,
  },
  {
    path: '/continuation/tokens',
    isPrefix: false,
    result: ARR,
    permission: DslPermission.CAN_READ_CONTINUATION,
  },
  {
    path: '/frame/usage',
    isPrefix: true,
    result: ANY,
    permission: DslPermission.CAN_READ_FRAME_USAGE,
  },
  {
    path: '/clientOutput',
    isPrefix: true,
    result: ANY,
    permission: DslPermission.CAN_READ_CLIENT_OUTPUT,
  },
  {
    path: '/nativeFrame',
    isPrefix: true,
    result: ANY,
    permission: DslPermission.CAN_READ_NATIVE_FRAME,
    shouldRequireRuntimeFallback: true,
  },
  {
    path: '/interleavedThinking',
    isPrefix: false,
    result: BOOL,
    permission: DslPermission.CAN_READ_RUNTIME,
  },
  {
    path: '/scope/model',
    isPrefix: false,
    result: STR,
    permission: DslPermission.CAN_READ_RUNTIME,
  },
  {
    path: '/operation/id',
    isPrefix: false,
    result: STR,
    permission: DslPermission.CAN_READ_OPERATION,
  },
  {
    path: '/operation/startedAt',
    isPrefix: false,
    result: INT,
    permission: DslPermission.CAN_READ_OPERATION,
  },
  {
    path: '/emission/offset',
    isPrefix: false,
    result: INT,
    permission: DslPermission.CAN_READ_OUTPUT_STREAM,
  },
  {
    path: '/delivered/maxItemIndex',
    isPrefix: false,
    result: INT,
    permission: DslPermission.CAN_READ_OUTPUT_STREAM,
  },
  {
    path: '/stream/responseId',
    isPrefix: false,
    result: STR,
    permission: DslPermission.CAN_READ_OUTPUT_STREAM,
  },
  {
    path: '/stream/sequence',
    isPrefix: false,
    result: INT,
    permission: DslPermission.CAN_READ_OUTPUT_STREAM,
  },
  {
    path: '/stream/started',
    isPrefix: false,
    result: BOOL,
    permission: DslPermission.CAN_READ_OUTPUT_STREAM,
  },
  {
    path: '/stream/terminal',
    isPrefix: false,
    result: BOOL,
    permission: DslPermission.CAN_READ_OUTPUT_STREAM,
  },
]

/** Valid numeric usage counter names accepted beneath `$runtime/frame/usage`. */
export const VALID_FRAME_USAGE_KEYS: ReadonlySet<string> = new Set([
  'input',
  'output',
  'total',
  'cacheRead',
  'cacheCreation',
  'details',
])

/** Valid scalar target types accepted by `cast`. */
export const CAST_TARGET_TYPES: ReadonlySet<JsonSchemaType> = new Set([
  'string',
  'number',
  'integer',
  'boolean',
])

/** Compact shorthand regex matching Go `compactReadPattern`. */
export const COMPACT_READ_PATTERN =
  /^\$((input|root|item|context|runtime|state)(\/([^~]|~[01])*)?|binding\/([^~/]|~[01])+(\/([^~]|~[01])*)?)$/

/** Test whether a bitmask has the given expression field set. */
export function hasExpressionField(mask: number, field: ExpressionFieldName): boolean {
  return (mask & EXPRESSION_FIELD_BITS[field]) !== 0
}
