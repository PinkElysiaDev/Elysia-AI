/**
 * Core 2 (`大自在天` v2) semantic IR types, provenance/scope compatibility checks,
 * and local Agent identity constants.
 */

import type { JsonObject, JsonValue } from '../value/index.ts'
import { type CapabilitySet, Direction, type Identity, type Scope } from './diagnostics.ts'

/** Canonical identity marking locally authored Agent history independent of any provider. */
export const AGENT_IDENTITY: Readonly<Identity> = Object.freeze({
  family: 'elysia-agent',
  wireVersion: '1',
  definitionId: 'agent',
  revision: '1',
})

const NATIVE_REPLAY_TARGET_BY_SOURCE: Readonly<Partial<Record<Direction, Direction>>> = {
  [Direction.DECODE_REQUEST]: Direction.ENCODE_REQUEST,
  [Direction.DECODE_RESPONSE]: Direction.ENCODE_RESPONSE,
  [Direction.DECODE_EVENT]: Direction.ENCODE_EVENT,
  [Direction.DECODE_CLIENT_EVENT]: Direction.ENCODE_UPSTREAM_EVENT,
}

/** Explicit gateway Agent generation preferences passed to a protocol policy. */
export interface AgentPreferences {
  stream: boolean
  maxOutputTokens: number
  thinkingEnabled: boolean | null
  thinkingEffort: string
}

/** Records where a node or frame was decoded; `path` is an RFC 6901 pointer. */
export interface Provenance {
  protocol: Identity
  direction: Direction
  path: string
  scope?: Scope
}

/** Decoder inputs preserved alongside a native snapshot when absent from wire bytes. */
export interface NativeRequestContext {
  scope?: Scope
  values?: JsonObject
  interleavedThinking?: boolean
}

/** Immutable source snapshot retained for same-family native replay. */
export interface Native {
  source: Provenance
  value: JsonValue
  requestContext?: NativeRequestContext
}

/** Pinned wire and resource identity describing a conversion or validation target. */
export interface ProtocolTarget {
  protocol: Identity
  direction: Direction
  scope: Scope
  capabilities: CapabilitySet
}

/** All 12 Core 2 semantic node kinds. */
export const NodeKind = {
  MESSAGE: 'message',
  TEXT: 'text',
  IMAGE: 'image',
  AUDIO: 'audio',
  VIDEO: 'video',
  DOCUMENT: 'document',
  REASONING: 'reasoning',
  REFUSAL: 'refusal',
  TOOL_CALL: 'tool_call',
  TOOL_RESULT: 'tool_result',
  SERVER_TOOL: 'server_tool',
  OPAQUE: 'opaque',
} as const

/** Union of all valid Core 2 node kinds. */
export type NodeKind = (typeof NodeKind)[keyof typeof NodeKind]

/** Representation variants for reasoning nodes. */
export const ReasoningForm = {
  SUMMARY: 'summary',
  STRUCTURED: 'structured',
} as const

/** Union of valid reasoning forms. */
export type ReasoningForm = (typeof ReasoningForm)[keyof typeof ReasoningForm]

/** Serialization kind distinguishing structured JSON arguments from free text. */
export const ToolInputKind = {
  JSON: 'json',
  TEXT: 'text',
} as const

/** Union of valid tool input serialization kinds. */
export type ToolInputKind = (typeof ToolInputKind)[keyof typeof ToolInputKind]

/** All 4 Core 2 tool execution-responsibility kinds. */
export const ToolKind = {
  FUNCTION: 'function',
  FREE_TEXT: 'free_text',
  SERVER: 'server',
  OPAQUE: 'opaque',
} as const

/** Union of valid Core 2 tool kinds. */
export type ToolKind = (typeof ToolKind)[keyof typeof ToolKind]

/** All 7 declared cache intent kinds. */
export const CacheIntentKind = {
  BREAKPOINT: 'breakpoint',
  KEY: 'key',
  RETENTION: 'retention',
  RESOURCE: 'resource',
  MODE: 'mode',
  OPTIONS_TTL: 'options.ttl',
  PREWARM: 'prewarm',
} as const

/** Union of valid cache intent kinds. */
export type CacheIntentKind = (typeof CacheIntentKind)[keyof typeof CacheIntentKind]

/** All 22 Core 2 streaming/session event types. */
export const EventType = {
  SESSION_STARTED: 'session.started',
  SESSION_CONFIGURED: 'session.configured',
  RESPONSE_STARTED: 'response.started',
  ITEM_STARTED: 'item.started',
  ITEM_DELTA: 'item.delta',
  ITEM_SNAPSHOT: 'item.snapshot',
  ITEM_FINISHED: 'item.finished',
  USAGE_UPDATED: 'usage.updated',
  METADATA_UPDATED: 'metadata.updated',
  CONTROL_UPDATED: 'control.updated',
  RESPONSE_FINISHED: 'response.finished',
  OPERATION_FAILED: 'operation.failed',
  OPERATION_CANCELLED: 'operation.cancelled',
  MEDIA_RECEIVED: 'media.received',
  NATIVE: 'native',
  SESSION_CONFIGURE: 'session.configure',
  INPUT_APPEND: 'input.append',
  INPUT_COMMIT: 'input.commit',
  RESPONSE_CREATE: 'response.create',
  RESPONSE_CANCEL: 'response.cancel',
  TOOL_RESULT_SUBMITTED: 'tool.result',
  SESSION_CLOSE: 'session.close',
} as const

/** Union of all valid Core 2 event types. */
export type EventType = (typeof EventType)[keyof typeof EventType]

/** Async task lifecycle statuses matching Go `protocol.TaskStatus`. */
export const TaskStatus = {
  SUBMITTING: 'submitting',
  UNCERTAIN: 'uncertain',
  QUEUED: 'queued',
  RUNNING: 'running',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
} as const

/** Union of valid async task statuses. */
export type TaskStatus = (typeof TaskStatus)[keyof typeof TaskStatus]

/** Provenance origins distinguishing observed counts from estimates. */
export const CounterOrigin = {
  OBSERVED: 'observed',
  INFERRED: 'inferred',
  PLACEHOLDER: 'placeholder',
} as const

/** Union of valid usage counter origins. */
export type CounterOrigin = (typeof CounterOrigin)[keyof typeof CounterOrigin]

/** Present usage token count (including explicit zero). */
export interface UsageCounter {
  count: bigint
  origin: CounterOrigin
}

/** Normalized inclusive-input 4-bucket usage structure matching Go `protocol.Usage`. */
export interface CoreUsage {
  executionSpeed?: JsonValue
  executions?: JsonValue
  attribution?: JsonValue
  cacheBilling?: JsonValue
  input?: UsageCounter
  output?: UsageCounter
  total?: UsageCounter
  cacheRead?: UsageCounter
  cacheCreation?: UsageCounter
  details?: Record<string, UsageCounter>
}

/** Structured tool call input retaining raw JSON lexeme fidelity. */
export interface ToolInput {
  kind: ToolInputKind
  value?: JsonValue
}

/** Provider-scoped handle for files, audio, containers, caches, sessions, or signatures. */
export interface CoreResource {
  kind: string
  id: JsonValue
  scope: Scope
}

/** Declared cache policy attached to a request, tool, or content node. */
export interface CacheIntent {
  kind: string
  location: string
  value?: JsonValue
  ttl?: JsonValue
  resource?: CoreResource
}

/** Canonical response or node metadata entry preserving wire provenance. */
export interface ResponseMetadata {
  meaning?: string
  references?: JsonValue
  name: string
  location: string
  codec: string
  sourceCodec: string
  path: string
  value: JsonValue
  update?: string
}

/** One ordered Core 2 semantic content item. */
export interface CoreNode {
  metadata?: ResponseMetadata[]
  kind: NodeKind
  reasoningForm?: ReasoningForm | ''
  /** `undefined` = absent; `[]` = explicit empty `reasoningContent: []`. */
  reasoningContent?: CoreNode[]
  role?: JsonValue
  id?: JsonValue
  callId?: JsonValue
  name?: JsonValue
  status?: JsonValue
  payload?: JsonValue
  input?: ToolInput
  children?: CoreNode[]
  cache?: CacheIntent[]
  resources?: CoreResource[]
  attributes?: JsonObject
  source?: Provenance
  native?: Native
}

/** Available tool declaration passed in a {@link CoreRequest}. */
export interface CoreTool {
  kind: ToolKind
  name?: JsonValue
  description?: JsonValue
  inputSchema?: JsonValue
  format?: JsonValue
  options?: JsonObject
  cache?: CacheIntent[]
  native?: Native
}

/** Independent reasoning generation controls matching Go `ReasoningIntent`. */
export interface ReasoningIntent {
  mode?: string
  effort?: JsonValue
  effortScope?: string
  budget?: JsonValue
  summary?: JsonValue
  interleaved?: boolean
  historyRetention?: JsonValue
}

/** Responses API storage retrieval intent separate from usage logs and continuation tokens. */
export interface ResponsesStorageIntent {
  sourceCodec?: string
  requestedUnknown?: boolean
  effectiveUnknown?: boolean
  raw?: JsonValue
  requested: boolean
  effective: boolean
}

/** Caller delivery options independent of upstream generation parameters. */
export interface ClientOutput {
  requireContinuationState?: boolean
  collectUsage?: boolean
  includeUsage?: boolean
  rawStreamOptions?: JsonValue
  responsesStorage?: ResponsesStorageIntent
}

/** Core 2 normalized generation request. */
export interface CoreRequest {
  schemaVersion: number
  source: Identity
  model?: JsonValue
  content: CoreNode[]
  tools?: CoreTool[]
  toolChoice?: JsonValue
  parameters?: JsonObject
  outputLimitDefault?: boolean
  reasoning?: ReasoningIntent
  cache?: CacheIntent[]
  resources?: CoreResource[]
  native?: Native
  clientOutput?: ClientOutput
}

/** Core 2 normalized generation response. */
export interface CoreResponse {
  metadata?: ResponseMetadata[]
  schemaVersion: number
  source: Identity
  id?: JsonValue
  model?: JsonValue
  status?: JsonValue
  content: CoreNode[]
  usage?: CoreUsage
  error?: JsonValue
  attributes?: JsonObject
  native?: Native
}

/** Media reference carried by a realtime media event. */
export interface CoreMedia {
  type: string
  format: string
  sequence?: JsonValue
  timestamp?: JsonValue
  reference: CoreResource
}

/** Opaque source-bound session or continuation control payload. */
export interface ControlState {
  kind: string
  payload: JsonValue
  source: Provenance
  frameNumber?: bigint
}

/** Core 2 streaming or session lifecycle event. */
export interface CoreEvent {
  control?: ControlState
  metadata?: ResponseMetadata[]
  schemaVersion: number
  source: Identity
  type: EventType
  sessionId?: JsonValue
  responseId?: JsonValue
  itemId?: JsonValue
  parentId?: JsonValue
  collection?: string
  callId?: JsonValue
  sequence?: JsonValue
  index?: number
  delta?: JsonValue
  item?: CoreNode
  response?: CoreResponse
  request?: CoreRequest
  usage?: CoreUsage
  media?: CoreMedia
  error?: JsonValue
  native?: Native
  unmapped?: Native
  unmappedPaths?: string[]
}

/** Catalog entry returned by model discovery mappings. */
export interface DiscoveredModel {
  id: string
  name?: string
  maxTokens?: number
}

/** Paginated result from a model discovery mapping. */
export interface ModelPage {
  models: DiscoveredModel[]
  next?: string
  hasMore?: boolean
}

/** Token counting result matching Go `protocol.TokenCount`. */
export interface TokenCount {
  inputTokens: bigint
}

/** Async task record binding upstream identity and settlement state. */
export interface AsyncTask {
  id: string
  protocol: Identity
  upstreamId?: JsonValue
  modelSourceId: string
  settlementId: string
  status: TaskStatus
  canCancel: boolean
  result?: CoreResponse
}

/** Return the local {@link AGENT_IDENTITY} as an independent copy. */
export function getAgentIdentity(): Identity {
  return { ...AGENT_IDENTITY }
}

/** Report whether two {@link Identity} objects match across all four fields. */
export function areIdentitiesEqual(left: Identity, right: Identity): boolean {
  return (
    left.family === right.family &&
    left.wireVersion === right.wireVersion &&
    left.definitionId === right.definitionId &&
    left.revision === right.revision
  )
}

/**
 * Require every restriction declared in `source` to match `target`.
 * Empty/absent source fields impose no restriction.
 */
export function isScopeCompatible(source: Scope, target: Scope): boolean {
  return (
    (!source.provider || source.provider === target.provider) &&
    (!source.account || source.account === target.account) &&
    (!source.model || source.model === target.model) &&
    (!source.session || source.session === target.session)
  )
}

/**
 * Report whether native replay is authorized for `source` toward `target`.
 * Requires explicit family and wireVersion equality and paired directions.
 */
export function canPreserveNative(source: Provenance, target: ProtocolTarget): boolean {
  if (
    !source.protocol.family ||
    !source.protocol.wireVersion ||
    source.protocol.family !== target.protocol.family ||
    source.protocol.wireVersion !== target.protocol.wireVersion
  ) {
    return false
  }
  return NATIVE_REPLAY_TARGET_BY_SOURCE[source.direction] === target.direction
}
