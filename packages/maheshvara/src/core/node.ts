/**
 * Core 2 semantic validators (`isPlainReasoningTextPart`, `canonicalizeReasoningNode`,
 * `checkToolAssociations`), deep clone helpers, and lossless Go-compatible JSON
 * codecs for `CoreNode`, `CoreRequest`, `CoreResponse`, and `CoreEvent`.
 */

import {
  ABSENT_VALUE,
  encodeGoCanonicalString,
  encodeIntegerValue,
  isObjectValue,
  isStringValue,
  type JsonValue,
  parseRawJsonValue,
  readJsonArray,
} from '../value/index.ts'
import {
  type Capability,
  createProtocolIssue,
  createStreamError,
  DEFAULT_LIMITS,
  Direction,
  EMPTY_IDENTITY,
  type Identity,
  IssueCode,
  type Limits,
  type ProtocolIssue,
  type Scope,
} from './diagnostics.ts'
import {
  type CacheIntent,
  type ClientOutput,
  type ControlState,
  type CoreEvent,
  type CoreMedia,
  type CoreNode,
  type CoreRequest,
  type CoreResource,
  type CoreResponse,
  type CoreTool,
  EventType,
  type Native,
  type NativeRequestContext,
  NodeKind,
  type Provenance,
  ReasoningForm,
  type ReasoningIntent,
  type ResponseMetadata,
  type ResponsesStorageIntent,
  type ToolInput,
  ToolInputKind,
  ToolKind,
} from './types.ts'
import { encodeCoreUsageRaw, parseCoreUsageFromValue } from './usage.ts'
import {
  assertAllowedKeys,
  encodeBooleanRaw,
  encodeRawArray,
  encodeValueOrNull,
  isNonNullJsonValue,
  isPresentJsonValue,
  joinJsonFields,
  parseOptionalMappedArray,
  pushOptionalArray,
  pushOptionalBigInt,
  pushOptionalEncoded,
  pushOptionalJsonObject,
  pushOptionalString,
  pushOptionalTrue,
  pushOptionalValue,
  type RawJsonField,
  readOptionalArrayField,
  readOptionalBooleanField,
  readOptionalJsonObjectField,
  readOptionalStringField,
  readStrictInt64,
  readStrictObject,
  requireStringField,
  tryDecodeString,
} from './value-codec.ts'

const TOOL_CHECK_STAGE = 'check'
const TOOL_CHECK_SUGGESTION =
  'Ensure tool calls and results carry unique, matching call identities.'
const CONTENT_ROOT_PATH = '/content'
const INITIAL_TRAVERSAL_DEPTH = 1

const IDENTITY_KEYS = new Set(['family', 'wireVersion', 'definitionId', 'revision'])
const SCOPE_KEYS = new Set(['provider', 'account', 'model', 'session'])
const PROVENANCE_KEYS = new Set(['protocol', 'direction', 'path', 'scope'])
const NATIVE_CONTEXT_KEYS = new Set(['scope', 'values', 'interleavedThinking'])
const NATIVE_KEYS = new Set(['source', 'value', 'requestContext'])
const TOOL_INPUT_KEYS = new Set(['kind', 'value'])
const RESOURCE_KEYS = new Set(['kind', 'id', 'scope'])
const CACHE_INTENT_KEYS = new Set(['kind', 'location', 'value', 'ttl', 'resource'])
const METADATA_KEYS = new Set([
  'meaning',
  'references',
  'name',
  'location',
  'codec',
  'sourceCodec',
  'path',
  'value',
  'update',
])
const NODE_KEYS = new Set([
  'metadata',
  'kind',
  'reasoningForm',
  'reasoningContent',
  'role',
  'id',
  'callId',
  'name',
  'status',
  'payload',
  'input',
  'children',
  'cache',
  'resources',
  'attributes',
  'source',
  'native',
])
const TOOL_KEYS = new Set([
  'kind',
  'name',
  'description',
  'inputSchema',
  'format',
  'options',
  'cache',
  'native',
])
const REASONING_INTENT_KEYS = new Set([
  'mode',
  'effort',
  'effortScope',
  'budget',
  'summary',
  'interleaved',
  'historyRetention',
])
const RESPONSES_STORAGE_KEYS = new Set([
  'sourceCodec',
  'requestedUnknown',
  'effectiveUnknown',
  'raw',
  'requested',
  'effective',
])
const CLIENT_OUTPUT_KEYS = new Set([
  'requireContinuationState',
  'collectUsage',
  'includeUsage',
  'rawStreamOptions',
  'responsesStorage',
])
const REQUEST_KEYS = new Set([
  'schemaVersion',
  'source',
  'model',
  'content',
  'tools',
  'toolChoice',
  'parameters',
  'outputLimitDefault',
  'reasoning',
  'cache',
  'resources',
  'native',
  'clientOutput',
])
const RESPONSE_KEYS = new Set([
  'metadata',
  'schemaVersion',
  'source',
  'id',
  'model',
  'status',
  'content',
  'usage',
  'error',
  'attributes',
  'native',
])
const MEDIA_KEYS = new Set(['type', 'format', 'sequence', 'timestamp', 'reference'])
const CONTROL_KEYS = new Set(['kind', 'payload', 'source', 'frameNumber'])
const EVENT_KEYS = new Set([
  'control',
  'metadata',
  'schemaVersion',
  'source',
  'type',
  'sessionId',
  'responseId',
  'itemId',
  'parentId',
  'collection',
  'callId',
  'sequence',
  'index',
  'delta',
  'item',
  'response',
  'request',
  'usage',
  'media',
  'error',
  'native',
  'unmapped',
  'unmappedPaths',
])

const VALID_DIRECTIONS = new Set<string>(Object.values(Direction))
const VALID_NODE_KINDS = new Set<string>(Object.values(NodeKind))
const VALID_TOOL_KINDS = new Set<string>(Object.values(ToolKind))
const VALID_EVENT_TYPES = new Set<string>(Object.values(EventType))

/**
 * Return `true` when `part` is a bare text node whose fields would not be lost
 * by unwrapping it from structured reasoning into plain reasoning text.
 */
export function isPlainReasoningTextPart(part: CoreNode): boolean {
  if (part.kind !== NodeKind.TEXT || !isNonNullJsonValue(part.payload)) {
    return false
  }
  return (
    isStringValue(part.payload) &&
    (part.reasoningForm === undefined || part.reasoningForm === '') &&
    part.reasoningContent === undefined &&
    !isPresentJsonValue(part.role) &&
    !isPresentJsonValue(part.id) &&
    !isPresentJsonValue(part.callId) &&
    !isPresentJsonValue(part.name) &&
    !isPresentJsonValue(part.status) &&
    part.input === undefined &&
    (part.children === undefined || part.children.length === 0) &&
    (part.cache === undefined || part.cache.length === 0) &&
    (part.resources === undefined || part.resources.length === 0) &&
    (part.attributes === undefined || Object.keys(part.attributes).length === 0) &&
    (part.metadata === undefined || part.metadata.length === 0)
  )
}

/**
 * Canonicalize a reasoning node using exact Go `CanonicalReasoning` semantics.
 * Preserves the distinction between `reasoningContent === undefined` (absent)
 * and `reasoningContent: []` (explicit empty array).
 */
export function canonicalizeReasoningNode(node: CoreNode): CoreNode {
  if (
    node.kind !== NodeKind.REASONING ||
    node.reasoningForm !== ReasoningForm.STRUCTURED ||
    isPresentJsonValue(node.payload)
  ) {
    return node
  }
  if (node.reasoningContent === undefined) {
    return { ...node, reasoningForm: ReasoningForm.SUMMARY }
  }
  const hasChildren = node.children !== undefined && node.children.length > 0
  if (hasChildren || node.reasoningContent.length > 1) {
    return node
  }
  let payload: JsonValue | undefined = node.payload
  if (node.reasoningContent.length === 1) {
    const part = node.reasoningContent[0]
    if (part === undefined || !isPlainReasoningTextPart(part)) {
      return node
    }
    payload = part.payload
  }
  const next: CoreNode = { ...node }
  delete next.reasoningForm
  delete next.reasoningContent
  delete next.payload
  if (payload !== undefined) {
    return { ...next, payload }
  }
  return next
}

interface ToolAssociationContext {
  readonly issues: ProtocolIssue[]
  readonly calls: Set<string>
  readonly results: Set<string>
  readonly limits: Limits
  visitedNodes: number
}

/**
 * Validate tool call/result associations across a Core 2 content tree:
 * - `tool_call.callId` must be unique and nonempty.
 * - `tool_result.callId` must match a preceding `tool_call` and occur at most once.
 * - `tool_result` must carry a non-absent `payload` or nonempty `children`.
 * - `server_tool` nodes are exempt from client call/result registration, and
 *   nested `tool_call`, `tool_result`, or `server_tool` inside `server_tool.children`
 *   are rejected.
 */
export function checkToolAssociations(
  nodes: readonly CoreNode[],
  limits: Limits = DEFAULT_LIMITS,
): ProtocolIssue[] {
  const context: ToolAssociationContext = {
    issues: [],
    calls: new Set<string>(),
    results: new Set<string>(),
    limits,
    visitedNodes: 0,
  }
  visitToolAssociationNodes(context, nodes, CONTENT_ROOT_PATH, INITIAL_TRAVERSAL_DEPTH, false)
  return context.issues
}

function addToolAssociationIssue(
  context: ToolAssociationContext,
  code: IssueCode,
  path: string,
  reason: string,
  capability?: Capability,
): void {
  context.issues.push(
    createProtocolIssue(code, path, reason, {
      stage: TOOL_CHECK_STAGE,
      capability,
      suggestion: TOOL_CHECK_SUGGESTION,
    }),
  )
}

function requireToolIdentifier(
  context: ToolAssociationContext,
  value: JsonValue | undefined,
  path: string,
): string | null {
  const decoded = tryDecodeString(value)
  if (decoded === null || decoded === '') {
    addToolAssociationIssue(context, IssueCode.INVALID_INPUT, path, 'a nonempty string is required')
    return null
  }
  return decoded
}

function visitToolAssociationNodes(
  context: ToolAssociationContext,
  items: readonly CoreNode[] | undefined,
  path: string,
  depth: number,
  isServerArtifact: boolean,
): void {
  if (items === undefined || items.length === 0) {
    return
  }
  if (depth > context.limits.depth) {
    addToolAssociationIssue(context, IssueCode.LIMIT_EXCEEDED, path, 'tool history depth exceeded')
    return
  }
  for (let index = 0; index < items.length; index += 1) {
    const node = items[index]
    if (node === undefined) {
      continue
    }
    context.visitedNodes += 1
    if (context.visitedNodes > context.limits.nodes) {
      addToolAssociationIssue(
        context,
        IssueCode.LIMIT_EXCEEDED,
        path,
        'tool history node limit exceeded',
      )
      return
    }
    const nodePath = `${path}/${index}`
    if (
      isServerArtifact &&
      (node.kind === NodeKind.TOOL_CALL ||
        node.kind === NodeKind.TOOL_RESULT ||
        node.kind === NodeKind.SERVER_TOOL)
    ) {
      addToolAssociationIssue(
        context,
        IssueCode.INVALID_INPUT,
        `${nodePath}/kind`,
        'server artifacts cannot contain tool executions or client calls and results',
        'tools.server',
      )
      continue
    }
    if (node.kind === NodeKind.SERVER_TOOL) {
      visitToolAssociationNodes(context, node.children, `${nodePath}/children`, depth + 1, true)
      continue
    }
    if (node.kind === NodeKind.TOOL_CALL) {
      checkToolCallNode(context, node, nodePath)
    } else if (node.kind === NodeKind.TOOL_RESULT) {
      checkToolResultNode(context, node, nodePath)
    }
    visitToolAssociationNodes(
      context,
      node.children,
      `${nodePath}/children`,
      depth + 1,
      isServerArtifact,
    )
    visitToolAssociationNodes(
      context,
      node.reasoningContent,
      `${nodePath}/reasoningContent`,
      depth + 1,
      isServerArtifact,
    )
  }
}

function checkToolCallNode(context: ToolAssociationContext, node: CoreNode, path: string): void {
  requireToolIdentifier(context, node.name, `${path}/name`)
  const callId = requireToolIdentifier(context, node.callId, `${path}/callId`)
  if (callId !== null) {
    if (context.calls.has(callId)) {
      addToolAssociationIssue(
        context,
        IssueCode.INVALID_ASSOCIATION,
        `${path}/callId`,
        'call identity was already used',
      )
    }
    context.calls.add(callId)
  }
  if (node.input === undefined || !isPresentJsonValue(node.input.value)) {
    addToolAssociationIssue(
      context,
      IssueCode.INVALID_INPUT,
      `${path}/input`,
      'tool input is missing',
    )
    return
  }
  if (node.input.kind === ToolInputKind.TEXT) {
    if (!isStringValue(node.input.value)) {
      addToolAssociationIssue(
        context,
        IssueCode.INVALID_INPUT,
        `${path}/input/value`,
        'free text input must be a string',
      )
    }
  } else if (node.input.kind !== ToolInputKind.JSON) {
    addToolAssociationIssue(
      context,
      IssueCode.INVALID_INPUT,
      `${path}/input/kind`,
      'unknown tool input kind',
    )
  }
}

function checkToolResultNode(context: ToolAssociationContext, node: CoreNode, path: string): void {
  const callId = requireToolIdentifier(context, node.callId, `${path}/callId`)
  if (callId === null) {
    return
  }
  if (!context.calls.has(callId)) {
    addToolAssociationIssue(
      context,
      IssueCode.INVALID_ASSOCIATION,
      `${path}/callId`,
      'result has no preceding call in this history',
    )
  }
  if (context.results.has(callId)) {
    addToolAssociationIssue(
      context,
      IssueCode.INVALID_ASSOCIATION,
      `${path}/callId`,
      'call already has a result',
    )
  }
  context.results.add(callId)
  const hasPayload = isPresentJsonValue(node.payload)
  const hasChildren = node.children !== undefined && node.children.length > 0
  if (!hasPayload && !hasChildren) {
    addToolAssociationIssue(
      context,
      IssueCode.INVALID_INPUT,
      `${path}/payload`,
      'tool result payload is missing',
    )
  }
}

/** Deep-clone a {@link CoreResource} and its {@link Scope}. */
export function cloneCoreResource(resource: CoreResource): CoreResource {
  return { ...resource, scope: { ...resource.scope } }
}

/** Deep-clone a {@link CacheIntent} and any attached {@link CoreResource}. */
export function cloneCacheIntent(intent: CacheIntent): CacheIntent {
  return {
    ...intent,
    resource: intent.resource !== undefined ? cloneCoreResource(intent.resource) : undefined,
  }
}

/** Deep-clone a {@link Provenance} record. */
export function cloneProvenance(source: Provenance): Provenance {
  return {
    ...source,
    protocol: { ...source.protocol },
    scope: source.scope !== undefined ? { ...source.scope } : undefined,
  }
}

/** Deep-clone a {@link Native} snapshot and its optional request context. */
export function cloneNative(native: Native): Native {
  const cloned: Native = {
    source: cloneProvenance(native.source),
    value: native.value,
  }
  if (native.requestContext !== undefined) {
    cloned.requestContext = {
      ...native.requestContext,
      scope:
        native.requestContext.scope !== undefined ? { ...native.requestContext.scope } : undefined,
      values:
        native.requestContext.values !== undefined
          ? { ...native.requestContext.values }
          : undefined,
    }
  }
  return cloned
}

/** Deep-clone a {@link CoreNode}, preserving `undefined` vs `[]` on `reasoningContent`. */
export function cloneCoreNode(node: CoreNode): CoreNode {
  const cloned: CoreNode = { ...node }
  if (node.metadata !== undefined) {
    cloned.metadata = node.metadata.map((entry) => ({ ...entry }))
  }
  if (node.input !== undefined) {
    cloned.input = { ...node.input }
  }
  if (node.children !== undefined) {
    cloned.children = node.children.map(cloneCoreNode)
  }
  if (node.reasoningContent !== undefined) {
    cloned.reasoningContent = node.reasoningContent.map(cloneCoreNode)
  }
  if (node.cache !== undefined) {
    cloned.cache = node.cache.map(cloneCacheIntent)
  }
  if (node.resources !== undefined) {
    cloned.resources = node.resources.map(cloneCoreResource)
  }
  if (node.attributes !== undefined) {
    cloned.attributes = { ...node.attributes }
  }
  if (node.source !== undefined) {
    cloned.source = cloneProvenance(node.source)
  }
  if (node.native !== undefined) {
    cloned.native = cloneNative(node.native)
  }
  return cloned
}

/** Encode an {@link Identity} in Go struct field order. */
export function encodeIdentityRaw(identity: Identity): string {
  return joinJsonFields([
    { key: 'family', raw: encodeGoCanonicalString(identity.family) },
    { key: 'wireVersion', raw: encodeGoCanonicalString(identity.wireVersion) },
    { key: 'definitionId', raw: encodeGoCanonicalString(identity.definitionId) },
    { key: 'revision', raw: encodeGoCanonicalString(identity.revision) },
  ])
}

/** Decode an {@link Identity} strictly from a {@link JsonValue}. */
export function parseIdentityFromValue(value: JsonValue, path: string): Identity {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, IDENTITY_KEYS, path)
  return {
    family: readOptionalStringField(fields, 'family', path) ?? '',
    wireVersion: readOptionalStringField(fields, 'wireVersion', path) ?? '',
    definitionId: readOptionalStringField(fields, 'definitionId', path) ?? '',
    revision: readOptionalStringField(fields, 'revision', path) ?? '',
  }
}

/** Return `true` when all four fields of `scope` are empty or absent. */
export function isEmptyScope(scope: Scope | undefined): boolean {
  return (
    scope === undefined ||
    ((scope.provider ?? '') === '' &&
      (scope.account ?? '') === '' &&
      (scope.model ?? '') === '' &&
      (scope.session ?? '') === '')
  )
}

/** Encode a {@link Scope} in Go struct field order. */
export function encodeScopeRaw(scope: Scope): string {
  const fields: RawJsonField[] = []
  pushOptionalString(fields, 'provider', scope.provider)
  pushOptionalString(fields, 'account', scope.account)
  pushOptionalString(fields, 'model', scope.model)
  pushOptionalString(fields, 'session', scope.session)
  return joinJsonFields(fields)
}

/** Decode a {@link Scope} strictly from a {@link JsonValue}. */
export function parseScopeFromValue(value: JsonValue, path: string): Scope {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, SCOPE_KEYS, path)
  const scope: Scope = {}
  const provider = readOptionalStringField(fields, 'provider', path)
  const account = readOptionalStringField(fields, 'account', path)
  const model = readOptionalStringField(fields, 'model', path)
  const session = readOptionalStringField(fields, 'session', path)
  if (provider !== undefined && provider !== '') scope.provider = provider
  if (account !== undefined && account !== '') scope.account = account
  if (model !== undefined && model !== '') scope.model = model
  if (session !== undefined && session !== '') scope.session = session
  return scope
}

/** Encode a {@link Provenance} in Go struct field order. */
export function encodeProvenanceRaw(provenance: Provenance): string {
  const fields: RawJsonField[] = [
    { key: 'protocol', raw: encodeIdentityRaw(provenance.protocol) },
    { key: 'direction', raw: encodeGoCanonicalString(provenance.direction) },
    { key: 'path', raw: encodeGoCanonicalString(provenance.path) },
  ]
  if (provenance.scope !== undefined && !isEmptyScope(provenance.scope)) {
    fields.push({ key: 'scope', raw: encodeScopeRaw(provenance.scope) })
  }
  return joinJsonFields(fields)
}

/** Decode a {@link Provenance} strictly from a {@link JsonValue}. */
export function parseProvenanceFromValue(value: JsonValue, path: string): Provenance {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, PROVENANCE_KEYS, path)
  const protocolValue = fields.protocol
  if (!isNonNullJsonValue(protocolValue)) {
    throw createStreamError(
      IssueCode.INVALID_INPUT,
      `${path}/protocol`,
      'missing protocol identity',
    )
  }
  const direction = readOptionalStringField(fields, 'direction', path) ?? ''
  if (direction !== '' && !VALID_DIRECTIONS.has(direction)) {
    throw createStreamError(
      IssueCode.INVALID_INPUT,
      `${path}/direction`,
      `unknown direction ${direction}`,
    )
  }
  const provenance: Provenance = {
    protocol: parseIdentityFromValue(protocolValue, `${path}/protocol`),
    direction: direction as Direction,
    path: readOptionalStringField(fields, 'path', path) ?? '',
  }
  if (isNonNullJsonValue(fields.scope)) {
    provenance.scope = parseScopeFromValue(fields.scope, `${path}/scope`)
  }
  return provenance
}

function encodeNativeRaw(native: Native): string {
  const fields: RawJsonField[] = [
    { key: 'source', raw: encodeProvenanceRaw(native.source) },
    { key: 'value', raw: encodeValueOrNull(native.value) },
  ]
  pushOptionalEncoded(fields, 'requestContext', native.requestContext, encodeNativeContextRaw)
  return joinJsonFields(fields)
}

function encodeNativeContextRaw(context: NativeRequestContext): string {
  const fields: RawJsonField[] = []
  if (context.scope !== undefined && !isEmptyScope(context.scope)) {
    fields.push({ key: 'scope', raw: encodeScopeRaw(context.scope) })
  }
  pushOptionalJsonObject(fields, 'values', context.values)
  pushOptionalTrue(fields, 'interleavedThinking', context.interleavedThinking)
  return joinJsonFields(fields)
}

function parseNativeFromValue(value: JsonValue, path: string): Native {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, NATIVE_KEYS, path)
  if (!isNonNullJsonValue(fields.source)) {
    throw createStreamError(
      IssueCode.INVALID_INPUT,
      `${path}/source`,
      'native snapshot requires source',
    )
  }
  const native: Native = {
    source: parseProvenanceFromValue(fields.source, `${path}/source`),
    value: fields.value ?? ABSENT_VALUE,
  }
  if (isNonNullJsonValue(fields.requestContext)) {
    const contextPath = `${path}/requestContext`
    const contextFields = readStrictObject(fields.requestContext, contextPath)
    assertAllowedKeys(contextFields, NATIVE_CONTEXT_KEYS, contextPath)
    const context: NativeRequestContext = {}
    if (isNonNullJsonValue(contextFields.scope)) {
      context.scope = parseScopeFromValue(contextFields.scope, `${contextPath}/scope`)
    }
    const values = readOptionalJsonObjectField(contextFields, 'values', contextPath)
    if (values !== undefined) context.values = values
    const isInterleavedThinking = readOptionalBooleanField(
      contextFields,
      'interleavedThinking',
      contextPath,
    )
    if (isInterleavedThinking !== undefined) context.interleavedThinking = isInterleavedThinking
    native.requestContext = context
  }
  return native
}

function encodeResourceRaw(resource: CoreResource): string {
  return joinJsonFields([
    { key: 'kind', raw: encodeGoCanonicalString(resource.kind) },
    { key: 'id', raw: encodeValueOrNull(resource.id) },
    { key: 'scope', raw: encodeScopeRaw(resource.scope) },
  ])
}

function parseResourceFromValue(value: JsonValue, path: string): CoreResource {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, RESOURCE_KEYS, path)
  const kind = readOptionalStringField(fields, 'kind', path) ?? ''
  const scope = isNonNullJsonValue(fields.scope)
    ? parseScopeFromValue(fields.scope, `${path}/scope`)
    : {}
  return {
    kind,
    id: fields.id ?? ABSENT_VALUE,
    scope,
  }
}

function encodeCacheIntentRaw(intent: CacheIntent): string {
  const fields: RawJsonField[] = [
    { key: 'kind', raw: encodeGoCanonicalString(intent.kind) },
    { key: 'location', raw: encodeGoCanonicalString(intent.location) },
  ]
  pushOptionalValue(fields, 'value', intent.value)
  pushOptionalValue(fields, 'ttl', intent.ttl)
  pushOptionalEncoded(fields, 'resource', intent.resource, encodeResourceRaw)
  return joinJsonFields(fields)
}

function parseCacheIntentFromValue(value: JsonValue, path: string): CacheIntent {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, CACHE_INTENT_KEYS, path)
  const intent: CacheIntent = {
    kind: readOptionalStringField(fields, 'kind', path) ?? '',
    location: readOptionalStringField(fields, 'location', path) ?? '',
  }
  if (isPresentJsonValue(fields.value)) intent.value = fields.value
  if (isPresentJsonValue(fields.ttl)) intent.ttl = fields.ttl
  if (isNonNullJsonValue(fields.resource)) {
    intent.resource = parseResourceFromValue(fields.resource, `${path}/resource`)
  }
  return intent
}

function encodeResponseMetadataRaw(entry: ResponseMetadata): string {
  const fields: RawJsonField[] = []
  pushOptionalString(fields, 'meaning', entry.meaning)
  pushOptionalValue(fields, 'references', entry.references)
  fields.push(
    { key: 'name', raw: encodeGoCanonicalString(entry.name) },
    { key: 'location', raw: encodeGoCanonicalString(entry.location) },
    { key: 'codec', raw: encodeGoCanonicalString(entry.codec) },
    { key: 'sourceCodec', raw: encodeGoCanonicalString(entry.sourceCodec) },
    { key: 'path', raw: encodeGoCanonicalString(entry.path) },
    { key: 'value', raw: encodeValueOrNull(entry.value) },
  )
  pushOptionalString(fields, 'update', entry.update)
  return joinJsonFields(fields)
}

function parseResponseMetadataFromValue(value: JsonValue, path: string): ResponseMetadata {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, METADATA_KEYS, path)
  const entry: ResponseMetadata = {
    name: readOptionalStringField(fields, 'name', path) ?? '',
    location: readOptionalStringField(fields, 'location', path) ?? '',
    codec: readOptionalStringField(fields, 'codec', path) ?? '',
    sourceCodec: readOptionalStringField(fields, 'sourceCodec', path) ?? '',
    path: readOptionalStringField(fields, 'path', path) ?? '',
    value: fields.value ?? ABSENT_VALUE,
  }
  const meaning = readOptionalStringField(fields, 'meaning', path)
  if (meaning !== undefined && meaning !== '') entry.meaning = meaning
  if (isPresentJsonValue(fields.references)) entry.references = fields.references
  const update = readOptionalStringField(fields, 'update', path)
  if (update !== undefined && update !== '') entry.update = update
  return entry
}

function encodeToolInputRaw(input: ToolInput): string {
  const fields: RawJsonField[] = [{ key: 'kind', raw: encodeGoCanonicalString(input.kind) }]
  pushOptionalValue(fields, 'value', input.value)
  return joinJsonFields(fields)
}

function parseToolInputFromValue(value: JsonValue, path: string): ToolInput {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, TOOL_INPUT_KEYS, path)
  const kind = requireStringField(fields, 'kind', path)
  if (kind !== ToolInputKind.JSON && kind !== ToolInputKind.TEXT) {
    throw createStreamError(
      IssueCode.INVALID_INPUT,
      `${path}/kind`,
      `unknown tool input kind ${kind}`,
    )
  }
  const input: ToolInput = { kind }
  if (isPresentJsonValue(fields.value)) {
    input.value = fields.value
  }
  return input
}

/**
 * Encode a {@link CoreNode} in exact Go `protocol.Node` struct declaration order.
 * Distinguishes `reasoningContent === undefined` (omitted) from `[]` (emitted as `[]`).
 */
export function encodeCoreNodeRaw(node: CoreNode): string {
  const fields: RawJsonField[] = []
  pushOptionalArray(fields, 'metadata', node.metadata, encodeResponseMetadataRaw)
  fields.push({ key: 'kind', raw: encodeGoCanonicalString(node.kind) })
  pushOptionalString(fields, 'reasoningForm', node.reasoningForm)
  // `omitzero` omits only undefined (Go nil); an explicit empty array MUST be emitted as `[]`.
  if (node.reasoningContent !== undefined) {
    fields.push({
      key: 'reasoningContent',
      raw: encodeRawArray(node.reasoningContent, encodeCoreNodeRaw),
    })
  }
  pushOptionalValue(fields, 'role', node.role)
  pushOptionalValue(fields, 'id', node.id)
  pushOptionalValue(fields, 'callId', node.callId)
  pushOptionalValue(fields, 'name', node.name)
  pushOptionalValue(fields, 'status', node.status)
  pushOptionalValue(fields, 'payload', node.payload)
  pushOptionalEncoded(fields, 'input', node.input, encodeToolInputRaw)
  pushOptionalArray(fields, 'children', node.children, encodeCoreNodeRaw)
  pushOptionalArray(fields, 'cache', node.cache, encodeCacheIntentRaw)
  pushOptionalArray(fields, 'resources', node.resources, encodeResourceRaw)
  pushOptionalJsonObject(fields, 'attributes', node.attributes)
  pushOptionalEncoded(fields, 'source', node.source, encodeProvenanceRaw)
  pushOptionalEncoded(fields, 'native', node.native, encodeNativeRaw)
  return joinJsonFields(fields)
}

/** Encode a {@link CoreNode} into an immutable {@link JsonValue}. */
export function encodeCoreNodeToValue(node: CoreNode): JsonValue {
  return parseRawJsonValue(encodeCoreNodeRaw(node))
}

/** Decode a {@link CoreNode} strictly from a {@link JsonValue}, preserving `undefined` vs `[]`. */
export function parseCoreNodeFromValue(value: JsonValue, path = ''): CoreNode {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, NODE_KEYS, path)
  const kind = requireStringField(fields, 'kind', path)
  if (!VALID_NODE_KINDS.has(kind)) {
    throw createStreamError(IssueCode.INVALID_INPUT, `${path}/kind`, `unknown node kind ${kind}`)
  }
  const node: CoreNode = { kind: kind as NodeKind }
  const metadata = parseOptionalMappedArray(
    fields,
    'metadata',
    path,
    parseResponseMetadataFromValue,
  )
  if (metadata !== undefined) node.metadata = metadata
  const reasoningForm = readOptionalStringField(fields, 'reasoningForm', path)
  if (reasoningForm !== undefined && reasoningForm !== '') {
    if (reasoningForm !== ReasoningForm.SUMMARY && reasoningForm !== ReasoningForm.STRUCTURED) {
      throw createStreamError(
        IssueCode.INVALID_INPUT,
        `${path}/reasoningForm`,
        `unknown reasoning form ${reasoningForm}`,
      )
    }
    node.reasoningForm = reasoningForm
  }
  // Preserve explicit empty array `[]` vs absent field for Go `omitzero` parity.
  const reasoningContent = parseOptionalMappedArray(
    fields,
    'reasoningContent',
    path,
    parseCoreNodeFromValue,
  )
  if (reasoningContent !== undefined) node.reasoningContent = reasoningContent
  if (isPresentJsonValue(fields.role)) node.role = fields.role
  if (isPresentJsonValue(fields.id)) node.id = fields.id
  if (isPresentJsonValue(fields.callId)) node.callId = fields.callId
  if (isPresentJsonValue(fields.name)) node.name = fields.name
  if (isPresentJsonValue(fields.status)) node.status = fields.status
  if (isPresentJsonValue(fields.payload)) node.payload = fields.payload
  if (isNonNullJsonValue(fields.input)) {
    node.input = parseToolInputFromValue(fields.input, `${path}/input`)
  }
  const children = parseOptionalMappedArray(fields, 'children', path, parseCoreNodeFromValue)
  if (children !== undefined) node.children = children
  const cache = parseOptionalMappedArray(fields, 'cache', path, parseCacheIntentFromValue)
  if (cache !== undefined) node.cache = cache
  const resources = parseOptionalMappedArray(fields, 'resources', path, parseResourceFromValue)
  if (resources !== undefined) node.resources = resources
  const attributes = readOptionalJsonObjectField(fields, 'attributes', path)
  if (attributes !== undefined) node.attributes = attributes
  if (isNonNullJsonValue(fields.source)) {
    node.source = parseProvenanceFromValue(fields.source, `${path}/source`)
  }
  if (isNonNullJsonValue(fields.native)) {
    node.native = parseNativeFromValue(fields.native, `${path}/native`)
  }
  return node
}

function encodeCoreToolRaw(tool: CoreTool): string {
  const fields: RawJsonField[] = [{ key: 'kind', raw: encodeGoCanonicalString(tool.kind) }]
  pushOptionalValue(fields, 'name', tool.name)
  pushOptionalValue(fields, 'description', tool.description)
  pushOptionalValue(fields, 'inputSchema', tool.inputSchema)
  pushOptionalValue(fields, 'format', tool.format)
  pushOptionalJsonObject(fields, 'options', tool.options)
  pushOptionalArray(fields, 'cache', tool.cache, encodeCacheIntentRaw)
  pushOptionalEncoded(fields, 'native', tool.native, encodeNativeRaw)
  return joinJsonFields(fields)
}

function parseCoreToolFromValue(value: JsonValue, path: string): CoreTool {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, TOOL_KEYS, path)
  const kind = requireStringField(fields, 'kind', path)
  if (!VALID_TOOL_KINDS.has(kind)) {
    throw createStreamError(IssueCode.INVALID_INPUT, `${path}/kind`, `unknown tool kind ${kind}`)
  }
  const tool: CoreTool = { kind: kind as ToolKind }
  if (isPresentJsonValue(fields.name)) tool.name = fields.name
  if (isPresentJsonValue(fields.description)) tool.description = fields.description
  if (isPresentJsonValue(fields.inputSchema)) tool.inputSchema = fields.inputSchema
  if (isPresentJsonValue(fields.format)) tool.format = fields.format
  const options = readOptionalJsonObjectField(fields, 'options', path)
  if (options !== undefined) tool.options = options
  const cache = parseOptionalMappedArray(fields, 'cache', path, parseCacheIntentFromValue)
  if (cache !== undefined) tool.cache = cache
  if (isNonNullJsonValue(fields.native)) {
    tool.native = parseNativeFromValue(fields.native, `${path}/native`)
  }
  return tool
}

function encodeReasoningIntentRaw(intent: ReasoningIntent): string {
  const fields: RawJsonField[] = []
  pushOptionalString(fields, 'mode', intent.mode)
  pushOptionalValue(fields, 'effort', intent.effort)
  pushOptionalString(fields, 'effortScope', intent.effortScope)
  pushOptionalValue(fields, 'budget', intent.budget)
  pushOptionalValue(fields, 'summary', intent.summary)
  pushOptionalTrue(fields, 'interleaved', intent.interleaved)
  pushOptionalValue(fields, 'historyRetention', intent.historyRetention)
  return joinJsonFields(fields)
}

function parseReasoningIntentFromValue(value: JsonValue, path: string): ReasoningIntent {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, REASONING_INTENT_KEYS, path)
  const intent: ReasoningIntent = {}
  const mode = readOptionalStringField(fields, 'mode', path)
  if (mode !== undefined && mode !== '') intent.mode = mode
  if (isPresentJsonValue(fields.effort)) intent.effort = fields.effort
  const effortScope = readOptionalStringField(fields, 'effortScope', path)
  if (effortScope !== undefined && effortScope !== '') intent.effortScope = effortScope
  if (isPresentJsonValue(fields.budget)) intent.budget = fields.budget
  if (isPresentJsonValue(fields.summary)) intent.summary = fields.summary
  const isInterleaved = readOptionalBooleanField(fields, 'interleaved', path)
  if (isInterleaved !== undefined) intent.interleaved = isInterleaved
  if (isPresentJsonValue(fields.historyRetention)) intent.historyRetention = fields.historyRetention
  return intent
}

function encodeResponsesStorageRaw(storage: ResponsesStorageIntent): string {
  const fields: RawJsonField[] = []
  pushOptionalString(fields, 'sourceCodec', storage.sourceCodec)
  pushOptionalTrue(fields, 'requestedUnknown', storage.requestedUnknown)
  pushOptionalTrue(fields, 'effectiveUnknown', storage.effectiveUnknown)
  pushOptionalValue(fields, 'raw', storage.raw)
  fields.push(
    { key: 'requested', raw: encodeBooleanRaw(storage.requested) },
    { key: 'effective', raw: encodeBooleanRaw(storage.effective) },
  )
  return joinJsonFields(fields)
}

function parseResponsesStorageFromValue(value: JsonValue, path: string): ResponsesStorageIntent {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, RESPONSES_STORAGE_KEYS, path)
  const storage: ResponsesStorageIntent = {
    requested: readOptionalBooleanField(fields, 'requested', path) ?? false,
    effective: readOptionalBooleanField(fields, 'effective', path) ?? false,
  }
  const sourceCodec = readOptionalStringField(fields, 'sourceCodec', path)
  if (sourceCodec !== undefined && sourceCodec !== '') storage.sourceCodec = sourceCodec
  const isRequestedUnknown = readOptionalBooleanField(fields, 'requestedUnknown', path)
  if (isRequestedUnknown !== undefined) storage.requestedUnknown = isRequestedUnknown
  const isEffectiveUnknown = readOptionalBooleanField(fields, 'effectiveUnknown', path)
  if (isEffectiveUnknown !== undefined) storage.effectiveUnknown = isEffectiveUnknown
  if (isPresentJsonValue(fields.raw)) storage.raw = fields.raw
  return storage
}

function encodeClientOutputRaw(output: ClientOutput): string {
  const fields: RawJsonField[] = []
  pushOptionalTrue(fields, 'requireContinuationState', output.requireContinuationState)
  pushOptionalTrue(fields, 'collectUsage', output.collectUsage)
  if (output.includeUsage !== undefined) {
    fields.push({ key: 'includeUsage', raw: encodeBooleanRaw(output.includeUsage) })
  }
  pushOptionalValue(fields, 'rawStreamOptions', output.rawStreamOptions)
  pushOptionalEncoded(
    fields,
    'responsesStorage',
    output.responsesStorage,
    encodeResponsesStorageRaw,
  )
  return joinJsonFields(fields)
}

function parseClientOutputFromValue(value: JsonValue, path: string): ClientOutput {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, CLIENT_OUTPUT_KEYS, path)
  const output: ClientOutput = {}
  const shouldRequireContinuationState = readOptionalBooleanField(
    fields,
    'requireContinuationState',
    path,
  )
  if (shouldRequireContinuationState !== undefined) {
    output.requireContinuationState = shouldRequireContinuationState
  }
  const shouldCollectUsage = readOptionalBooleanField(fields, 'collectUsage', path)
  if (shouldCollectUsage !== undefined) output.collectUsage = shouldCollectUsage
  const shouldIncludeUsage = readOptionalBooleanField(fields, 'includeUsage', path)
  if (shouldIncludeUsage !== undefined) output.includeUsage = shouldIncludeUsage
  if (isPresentJsonValue(fields.rawStreamOptions)) {
    output.rawStreamOptions = fields.rawStreamOptions
  }
  if (isNonNullJsonValue(fields.responsesStorage)) {
    output.responsesStorage = parseResponsesStorageFromValue(
      fields.responsesStorage,
      `${path}/responsesStorage`,
    )
  }
  return output
}

function parseOptionalSourceIdentity(fields: Record<string, JsonValue>, path: string): Identity {
  return isNonNullJsonValue(fields.source)
    ? parseIdentityFromValue(fields.source, `${path}/source`)
    : { ...EMPTY_IDENTITY }
}

/** Encode a {@link CoreRequest} into raw compact JSON matching Go `protocol.Request`. */
export function encodeCoreRequestRaw(request: CoreRequest): string {
  const fields: RawJsonField[] = [
    { key: 'schemaVersion', raw: encodeIntegerValue(request.schemaVersion).raw },
    { key: 'source', raw: encodeIdentityRaw(request.source) },
  ]
  pushOptionalValue(fields, 'model', request.model)
  fields.push({ key: 'content', raw: encodeRawArray(request.content, encodeCoreNodeRaw) })
  pushOptionalArray(fields, 'tools', request.tools, encodeCoreToolRaw)
  pushOptionalValue(fields, 'toolChoice', request.toolChoice)
  pushOptionalJsonObject(fields, 'parameters', request.parameters)
  pushOptionalTrue(fields, 'outputLimitDefault', request.outputLimitDefault)
  pushOptionalEncoded(fields, 'reasoning', request.reasoning, encodeReasoningIntentRaw)
  pushOptionalArray(fields, 'cache', request.cache, encodeCacheIntentRaw)
  pushOptionalArray(fields, 'resources', request.resources, encodeResourceRaw)
  pushOptionalEncoded(fields, 'native', request.native, encodeNativeRaw)
  pushOptionalEncoded(fields, 'clientOutput', request.clientOutput, encodeClientOutputRaw)
  return joinJsonFields(fields)
}

/** Encode a {@link CoreRequest} into an immutable {@link JsonValue}. */
export function encodeCoreRequestToValue(request: CoreRequest): JsonValue {
  return parseRawJsonValue(encodeCoreRequestRaw(request))
}

/** Decode a {@link CoreRequest} strictly from a {@link JsonValue}. */
export function parseCoreRequestFromValue(value: JsonValue, path = ''): CoreRequest {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, REQUEST_KEYS, path)
  const request: CoreRequest = {
    schemaVersion: Number(readStrictInt64(fields.schemaVersion, `${path}/schemaVersion`)),
    source: parseOptionalSourceIdentity(fields, path),
    content: parseOptionalMappedArray(fields, 'content', path, parseCoreNodeFromValue) ?? [],
  }
  if (isPresentJsonValue(fields.model)) request.model = fields.model
  const tools = parseOptionalMappedArray(fields, 'tools', path, parseCoreToolFromValue)
  if (tools !== undefined) request.tools = tools
  if (isPresentJsonValue(fields.toolChoice)) request.toolChoice = fields.toolChoice
  const parameters = readOptionalJsonObjectField(fields, 'parameters', path)
  if (parameters !== undefined) request.parameters = parameters
  const isOutputLimitDefault = readOptionalBooleanField(fields, 'outputLimitDefault', path)
  if (isOutputLimitDefault !== undefined) request.outputLimitDefault = isOutputLimitDefault
  if (isNonNullJsonValue(fields.reasoning)) {
    request.reasoning = parseReasoningIntentFromValue(fields.reasoning, `${path}/reasoning`)
  }
  const cache = parseOptionalMappedArray(fields, 'cache', path, parseCacheIntentFromValue)
  if (cache !== undefined) request.cache = cache
  const resources = parseOptionalMappedArray(fields, 'resources', path, parseResourceFromValue)
  if (resources !== undefined) request.resources = resources
  if (isNonNullJsonValue(fields.native)) {
    request.native = parseNativeFromValue(fields.native, `${path}/native`)
  }
  if (isNonNullJsonValue(fields.clientOutput)) {
    request.clientOutput = parseClientOutputFromValue(fields.clientOutput, `${path}/clientOutput`)
  }
  return request
}

/** Encode a {@link CoreResponse} into raw compact JSON matching Go `protocol.Response`. */
export function encodeCoreResponseRaw(response: CoreResponse): string {
  const fields: RawJsonField[] = []
  pushOptionalArray(fields, 'metadata', response.metadata, encodeResponseMetadataRaw)
  fields.push(
    { key: 'schemaVersion', raw: encodeIntegerValue(response.schemaVersion).raw },
    { key: 'source', raw: encodeIdentityRaw(response.source) },
  )
  pushOptionalValue(fields, 'id', response.id)
  pushOptionalValue(fields, 'model', response.model)
  pushOptionalValue(fields, 'status', response.status)
  fields.push({ key: 'content', raw: encodeRawArray(response.content, encodeCoreNodeRaw) })
  pushOptionalEncoded(fields, 'usage', response.usage, encodeCoreUsageRaw)
  pushOptionalValue(fields, 'error', response.error)
  pushOptionalJsonObject(fields, 'attributes', response.attributes)
  pushOptionalEncoded(fields, 'native', response.native, encodeNativeRaw)
  return joinJsonFields(fields)
}

/** Encode a {@link CoreResponse} into an immutable {@link JsonValue}. */
export function encodeCoreResponseToValue(response: CoreResponse): JsonValue {
  return parseRawJsonValue(encodeCoreResponseRaw(response))
}

/** Decode a {@link CoreResponse} strictly from a {@link JsonValue}. */
export function parseCoreResponseFromValue(value: JsonValue, path = ''): CoreResponse {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, RESPONSE_KEYS, path)
  const response: CoreResponse = {
    schemaVersion: Number(readStrictInt64(fields.schemaVersion, `${path}/schemaVersion`)),
    source: parseOptionalSourceIdentity(fields, path),
    content: parseOptionalMappedArray(fields, 'content', path, parseCoreNodeFromValue) ?? [],
  }
  const metadata = parseOptionalMappedArray(
    fields,
    'metadata',
    path,
    parseResponseMetadataFromValue,
  )
  if (metadata !== undefined) response.metadata = metadata
  if (isPresentJsonValue(fields.id)) response.id = fields.id
  if (isPresentJsonValue(fields.model)) response.model = fields.model
  if (isPresentJsonValue(fields.status)) response.status = fields.status
  if (isNonNullJsonValue(fields.usage)) {
    response.usage = parseCoreUsageFromValue(fields.usage, `${path}/usage`)
  }
  if (isPresentJsonValue(fields.error)) response.error = fields.error
  const attributes = readOptionalJsonObjectField(fields, 'attributes', path)
  if (attributes !== undefined) response.attributes = attributes
  if (isNonNullJsonValue(fields.native)) {
    response.native = parseNativeFromValue(fields.native, `${path}/native`)
  }
  return response
}

function encodeCoreMediaRaw(media: CoreMedia): string {
  const fields: RawJsonField[] = [
    { key: 'type', raw: encodeGoCanonicalString(media.type) },
    { key: 'format', raw: encodeGoCanonicalString(media.format) },
  ]
  pushOptionalValue(fields, 'sequence', media.sequence)
  pushOptionalValue(fields, 'timestamp', media.timestamp)
  fields.push({ key: 'reference', raw: encodeResourceRaw(media.reference) })
  return joinJsonFields(fields)
}

function parseCoreMediaFromValue(value: JsonValue, path: string): CoreMedia {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, MEDIA_KEYS, path)
  if (!isNonNullJsonValue(fields.reference)) {
    throw createStreamError(IssueCode.INVALID_INPUT, `${path}/reference`, 'missing media reference')
  }
  const media: CoreMedia = {
    type: readOptionalStringField(fields, 'type', path) ?? '',
    format: readOptionalStringField(fields, 'format', path) ?? '',
    reference: parseResourceFromValue(fields.reference, `${path}/reference`),
  }
  if (isPresentJsonValue(fields.sequence)) media.sequence = fields.sequence
  if (isPresentJsonValue(fields.timestamp)) media.timestamp = fields.timestamp
  return media
}

function encodeControlStateRaw(control: ControlState): string {
  const fields: RawJsonField[] = [
    { key: 'kind', raw: encodeGoCanonicalString(control.kind) },
    { key: 'payload', raw: encodeValueOrNull(control.payload) },
    { key: 'source', raw: encodeProvenanceRaw(control.source) },
  ]
  pushOptionalBigInt(fields, 'frameNumber', control.frameNumber)
  return joinJsonFields(fields)
}

function parseControlStateFromValue(value: JsonValue, path: string): ControlState {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, CONTROL_KEYS, path)
  if (!isNonNullJsonValue(fields.source)) {
    throw createStreamError(IssueCode.INVALID_INPUT, `${path}/source`, 'missing control source')
  }
  const control: ControlState = {
    kind: readOptionalStringField(fields, 'kind', path) ?? '',
    payload: fields.payload ?? ABSENT_VALUE,
    source: parseProvenanceFromValue(fields.source, `${path}/source`),
  }
  if (isNonNullJsonValue(fields.frameNumber)) {
    control.frameNumber = readStrictInt64(fields.frameNumber, `${path}/frameNumber`)
  }
  return control
}

/** Encode a {@link CoreEvent} into raw compact JSON matching Go `protocol.Event`. */
export function encodeCoreEventRaw(event: CoreEvent): string {
  const fields: RawJsonField[] = []
  pushOptionalEncoded(fields, 'control', event.control, encodeControlStateRaw)
  pushOptionalArray(fields, 'metadata', event.metadata, encodeResponseMetadataRaw)
  fields.push(
    { key: 'schemaVersion', raw: encodeIntegerValue(event.schemaVersion).raw },
    { key: 'source', raw: encodeIdentityRaw(event.source) },
    { key: 'type', raw: encodeGoCanonicalString(event.type) },
  )
  pushOptionalValue(fields, 'sessionId', event.sessionId)
  pushOptionalValue(fields, 'responseId', event.responseId)
  pushOptionalValue(fields, 'itemId', event.itemId)
  pushOptionalValue(fields, 'parentId', event.parentId)
  pushOptionalString(fields, 'collection', event.collection)
  pushOptionalValue(fields, 'callId', event.callId)
  pushOptionalValue(fields, 'sequence', event.sequence)
  if (event.index !== undefined) {
    fields.push({ key: 'index', raw: encodeIntegerValue(event.index).raw })
  }
  pushOptionalValue(fields, 'delta', event.delta)
  pushOptionalEncoded(fields, 'item', event.item, encodeCoreNodeRaw)
  pushOptionalEncoded(fields, 'response', event.response, encodeCoreResponseRaw)
  pushOptionalEncoded(fields, 'request', event.request, encodeCoreRequestRaw)
  pushOptionalEncoded(fields, 'usage', event.usage, encodeCoreUsageRaw)
  pushOptionalEncoded(fields, 'media', event.media, encodeCoreMediaRaw)
  pushOptionalValue(fields, 'error', event.error)
  pushOptionalEncoded(fields, 'native', event.native, encodeNativeRaw)
  pushOptionalEncoded(fields, 'unmapped', event.unmapped, encodeNativeRaw)
  pushOptionalArray(fields, 'unmappedPaths', event.unmappedPaths, encodeGoCanonicalString)
  return joinJsonFields(fields)
}

/** Encode a {@link CoreEvent} into an immutable {@link JsonValue}. */
export function encodeCoreEventToValue(event: CoreEvent): JsonValue {
  return parseRawJsonValue(encodeCoreEventRaw(event))
}

/** Decode a {@link CoreEvent} strictly from a {@link JsonValue}. */
export function parseCoreEventFromValue(value: JsonValue, path = ''): CoreEvent {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, EVENT_KEYS, path)
  const type = requireStringField(fields, 'type', path)
  if (!VALID_EVENT_TYPES.has(type)) {
    throw createStreamError(IssueCode.INVALID_INPUT, `${path}/type`, `unknown event type ${type}`)
  }
  const event: CoreEvent = {
    schemaVersion: Number(readStrictInt64(fields.schemaVersion, `${path}/schemaVersion`)),
    source: parseOptionalSourceIdentity(fields, path),
    type: type as EventType,
  }
  if (isNonNullJsonValue(fields.control)) {
    event.control = parseControlStateFromValue(fields.control, `${path}/control`)
  }
  const metadata = parseOptionalMappedArray(
    fields,
    'metadata',
    path,
    parseResponseMetadataFromValue,
  )
  if (metadata !== undefined) event.metadata = metadata
  if (isPresentJsonValue(fields.sessionId)) event.sessionId = fields.sessionId
  if (isPresentJsonValue(fields.responseId)) event.responseId = fields.responseId
  if (isPresentJsonValue(fields.itemId)) event.itemId = fields.itemId
  if (isPresentJsonValue(fields.parentId)) event.parentId = fields.parentId
  const collection = readOptionalStringField(fields, 'collection', path)
  if (collection !== undefined && collection !== '') event.collection = collection
  if (isPresentJsonValue(fields.callId)) event.callId = fields.callId
  if (isPresentJsonValue(fields.sequence)) event.sequence = fields.sequence
  if (isNonNullJsonValue(fields.index)) {
    event.index = Number(readStrictInt64(fields.index, `${path}/index`))
  }
  if (isPresentJsonValue(fields.delta)) event.delta = fields.delta
  if (isNonNullJsonValue(fields.item)) {
    event.item = parseCoreNodeFromValue(fields.item, `${path}/item`)
  }
  if (isNonNullJsonValue(fields.response)) {
    event.response = parseCoreResponseFromValue(fields.response, `${path}/response`)
  }
  if (isNonNullJsonValue(fields.request)) {
    event.request = parseCoreRequestFromValue(fields.request, `${path}/request`)
  }
  if (isNonNullJsonValue(fields.usage)) {
    event.usage = parseCoreUsageFromValue(fields.usage, `${path}/usage`)
  }
  if (isNonNullJsonValue(fields.media)) {
    event.media = parseCoreMediaFromValue(fields.media, `${path}/media`)
  }
  if (isPresentJsonValue(fields.error)) event.error = fields.error
  if (isNonNullJsonValue(fields.native)) {
    event.native = parseNativeFromValue(fields.native, `${path}/native`)
  }
  if (isNonNullJsonValue(fields.unmapped)) {
    event.unmapped = parseNativeFromValue(fields.unmapped, `${path}/unmapped`)
  }
  const unmappedPaths = readOptionalArrayField(fields, 'unmappedPaths', path)
  if (unmappedPaths !== undefined) {
    event.unmappedPaths = unmappedPaths.map((entry, index) => {
      const decoded = tryDecodeString(entry)
      if (decoded === null) {
        throw createStreamError(
          IssueCode.INVALID_INPUT,
          `${path}/unmappedPaths/${index}`,
          'expected a string JSON pointer',
        )
      }
      return decoded
    })
  }
  return event
}

/** Return `true` when `value` is a raw JSON object value containing no absent value. */
export function isValidCoreContainer(value: JsonValue | undefined): value is JsonValue {
  return isPresentJsonValue(value) && isObjectValue(value)
}

/** Decode an array of {@link CoreNode}s from a {@link JsonValue} array. */
export function parseCoreNodeArrayFromValue(value: JsonValue, path: string): CoreNode[] {
  return readJsonArray(value).map((item, index) => parseCoreNodeFromValue(item, `${path}/${index}`))
}
