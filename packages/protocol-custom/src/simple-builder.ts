/**
 * Concise custom-API -> EAPI v5 (`schemaVersion: 5` / `coreVersion: 2` /
 * `dslVersion: 3`) `ProtocolPackage` builder.
 *
 * Deterministically emits a complete `ProtocolSpec`, `ProtocolMapping`, and
 * passing offline verification `samples` / `modelSamples` so custom non-OpenAI
 * HTTP JSON, SSE, and NDJSON APIs compile and execute directly on
 * `@elysia-ai/maheshvara`'s VM with zero second interpreter.
 */

import {
  CounterOrigin,
  DEFINITION_IDENTIFIER_PATTERN,
  Direction,
  DslOp,
  EventType,
  JSON_SCHEMA_TYPES,
  NodeKind,
  PROTOCOL_CORE_VERSION,
  PROTOCOL_DSL_VERSION,
  PROTOCOL_PACKAGE_SCHEMA_VERSION,
  type ProtocolPackage,
  parseJsonPointer,
  parseProtocolPackageRaw,
  ReasoningForm,
} from '@elysia-ai/maheshvara'

const DEFAULT_VERSION = '1.0.0'
const DEFAULT_WIRE_VERSION = 'v1'
const DEFAULT_METHOD = 'POST'
const HTTP_GET_METHOD = 'GET'
const HTTP_JSON_TRANSPORT = 'http_json'
const DEFAULT_MODELS_PATH = '/models'
const DEFAULT_MESSAGE_ROLE_FIELD = 'role'
const DEFAULT_MESSAGE_CONTENT_FIELD = 'content'
const DEFAULT_STREAM_TRANSPORT = 'sse'
const DEFAULT_DONE_MARKERS: readonly string[] = Object.freeze(['[DONE]'])
const DEFAULT_FINISH_STATUS = 'stop'
const AUTH_LOCATION_NONE = 'none'
const PATH_PREFIX = '/'

const DOC_REQUEST = 'request-body'
const DOC_RESPONSE = 'response-body'
const DOC_STREAM_EVENT = 'stream-event'
const DOC_MODEL_PAGE = 'model-page'

const OP_GENERATE = 'generate'
const OP_STREAM = 'stream'
const OP_MODELS = 'models'

const TEXT_ITEM_ID = 'text_0'
const REASONING_ITEM_ID = 'reasoning_0'

const SAMPLE_MODEL = 'custom-model'
const SAMPLE_PROMPT_TEXT = 'Hello'
const SAMPLE_SYSTEM_TEXT = 'You are helpful.'
const SAMPLE_REPLY_TEXT = 'Hi there'
const SAMPLE_REASONING_TEXT = 'Thinking briefly'
const SAMPLE_FINISH_REASON = 'stop'
const SAMPLE_RESPONSE_ID = 'resp_sample_1'
const SAMPLE_MODEL_NAME = 'Custom Model'

const USAGE_POINTER_KEYS = ['input', 'output', 'cacheRead', 'cacheCreation', 'total'] as const
const SAMPLE_USAGE_COUNTS: Readonly<Record<(typeof USAGE_POINTER_KEYS)[number], number>> = {
  input: 12,
  output: 5,
  cacheRead: 4,
  cacheCreation: 2,
  total: 17,
}

const NON_ALPHANUMERIC_PATTERN = /[^a-zA-Z0-9]/g
const SYSTEM_ROLE = 'system'
const USER_ROLE = 'user'
const ASSISTANT_ROLE = 'assistant'
const SCOPE_ITEM = 'item'
const SCOPE_STATE = 'state'
const IF_THEN_KEY = 'then'

const PTR_MODEL = '/model'
const PTR_CONTENT = '/content'
const PTR_KIND = '/kind'
const PTR_ROLE = '/role'
const PTR_CHILDREN = '/children'
const PTR_PAYLOAD = '/payload'
const PTR_TEMPERATURE = '/parameters/temperature'
const PTR_MAX_OUTPUT_TOKENS = '/parameters/maxOutputTokens'
const PTR_STREAM = '/parameters/stream'

const STATE_PTR_STARTED = '/started'
const STATE_PTR_TEXT_STARTED = '/textStarted'
const STATE_PTR_REASONING_STARTED = '/reasoningStarted'
const STATE_PTR_FINISHED = '/finished'

/** Authentication strategy for a custom HTTP protocol operation. */
export interface SimpleCustomAuthSpec {
  readonly location: 'header' | 'query' | 'none'
  readonly name?: string
  readonly prefix?: string
}

/** Streaming transport framing options for a custom protocol. */
export interface SimpleCustomFramingSpec {
  readonly transport?: 'sse' | 'ndjson'
  readonly done?: readonly string[]
}

/** Mapping from canonical Core 2 request fields into a custom JSON body. */
export interface SimpleCustomRequestMap {
  readonly modelField: string
  readonly systemField?: string
  readonly messagesField: string
  readonly messageRoleField?: string
  readonly messageContentField?: string
  readonly temperatureField?: string
  readonly maxOutputTokensField?: string
  readonly streamField?: string
  readonly staticBody?: Readonly<Record<string, unknown>>
}

/** RFC 6901 JSON Pointers extracting normalized usage counters. */
export interface SimpleCustomUsagePointers {
  readonly input?: string
  readonly output?: string
  readonly cacheRead?: string
  readonly cacheCreation?: string
  readonly total?: string
}

/** Mapping from a non-streaming custom JSON response into Core 2 `CoreResponse`. */
export interface SimpleCustomResponseMap {
  readonly idPointer?: string
  readonly modelPointer?: string
  readonly textPointer: string
  readonly reasoningPointer?: string
  readonly finishReasonPointer?: string
  readonly usagePointers?: SimpleCustomUsagePointers
}

/** Mapping from a streaming SSE/NDJSON frame into Core 2 `CoreEvent` batches. */
export interface SimpleCustomStreamMap {
  readonly idPointer?: string
  readonly modelPointer?: string
  readonly textDeltaPointer: string
  readonly reasoningDeltaPointer?: string
  readonly finishReasonPointer?: string
  readonly usagePointers?: SimpleCustomUsagePointers
}

/** Mapping from a model discovery response into normalized `ModelPage`. */
export interface SimpleCustomModelsMap {
  readonly itemsPointer: string
  readonly idPointer: string
  readonly namePointer?: string
}

/** Concise declarative specification for authoring a custom EAPI v5 protocol. */
export interface SimpleCustomProtocolSpec {
  readonly id: string
  readonly name: string
  readonly version?: string
  readonly family?: string
  readonly wireVersion?: string
  readonly basePath: string
  readonly streamPath?: string
  readonly modelsPath?: string
  readonly method?: 'POST' | 'PUT' | 'PATCH'
  readonly auth: SimpleCustomAuthSpec
  readonly headers?: Readonly<Record<string, string>>
  readonly query?: Readonly<Record<string, string>>
  readonly framing?: SimpleCustomFramingSpec
  readonly requestMap: SimpleCustomRequestMap
  readonly responseMap: SimpleCustomResponseMap
  readonly streamMap?: SimpleCustomStreamMap
  readonly modelsMap?: SimpleCustomModelsMap
}

type JsonExpr = Record<string, unknown>

const OMIT_EXPR: JsonExpr = Object.freeze({ op: DslOp.OMIT })
const EMPTY_ARRAY_EXPR: JsonExpr = Object.freeze({ op: DslOp.ARRAY, items: [] })

function buildReadExpr(path: string, from?: string): JsonExpr {
  return from ? { op: DslOp.READ, from, path } : { op: DslOp.READ, path }
}

function buildLiteralExpr(value: unknown): JsonExpr {
  return { op: DslOp.LITERAL, value }
}

function buildPresentExpr(source: JsonExpr): JsonExpr {
  return { op: DslOp.PRESENT, source }
}

function buildNotExpr(source: JsonExpr): JsonExpr {
  return { op: DslOp.NOT, source }
}

function buildEqualExpr(left: JsonExpr, right: JsonExpr): JsonExpr {
  return { op: DslOp.EQUAL, items: [left, right] }
}

function buildObjectExpr(fields: Record<string, JsonExpr>): JsonExpr {
  return { op: DslOp.OBJECT, fields }
}

function buildArrayExpr(items: readonly JsonExpr[]): JsonExpr {
  return { op: DslOp.ARRAY, items }
}

function buildIfExpr(when: JsonExpr, thenBranch: JsonExpr, otherwiseBranch: JsonExpr): JsonExpr {
  const expr: JsonExpr = { op: DslOp.IF, when, otherwise: otherwiseBranch }
  expr[IF_THEN_KEY] = thenBranch
  return expr
}

function buildOptionalFieldExpr(pointer: string, from?: string): JsonExpr {
  const source = buildReadExpr(pointer, from)
  return buildIfExpr(buildPresentExpr(source), source, OMIT_EXPR)
}

function buildConditionalArrayExpr(condition: JsonExpr, item: JsonExpr): JsonExpr {
  return buildIfExpr(condition, buildArrayExpr([item]), EMPTY_ARRAY_EXPR)
}

function assertValidPointer(pointer: string, label: string): void {
  if (!pointer.startsWith(PATH_PREFIX)) {
    throw new Error(`custom protocol ${label} "${pointer}" must be an RFC 6901 pointer`)
  }
  parseJsonPointer(pointer)
}

function assertOptionalPointer(pointer: string | undefined, label: string): void {
  if (pointer) {
    assertValidPointer(pointer, label)
  }
}

function assertUsagePointers(
  usagePointers: SimpleCustomUsagePointers | undefined,
  prefix: string,
): void {
  if (!usagePointers) {
    return
  }
  for (const key of USAGE_POINTER_KEYS) {
    assertOptionalPointer(usagePointers[key], `${prefix}.${key}`)
  }
}

function assertValidPath(pathValue: string | undefined, label: string): void {
  if (pathValue !== undefined && !pathValue.startsWith(PATH_PREFIX)) {
    throw new Error(`custom protocol ${label} "${pathValue}" must start with "/"`)
  }
}

function assertValidSimpleSpec(spec: SimpleCustomProtocolSpec): void {
  if (!DEFINITION_IDENTIFIER_PATTERN.test(spec.id)) {
    throw new Error(`invalid custom protocol id "${spec.id}"`)
  }
  if (!spec.name.trim()) {
    throw new Error('custom protocol name must be non-empty')
  }
  assertValidPath(spec.basePath, 'basePath')
  assertValidPath(spec.streamPath, 'streamPath')
  assertValidPath(spec.modelsPath, 'modelsPath')
  if (spec.auth.location !== AUTH_LOCATION_NONE && !spec.auth.name?.trim()) {
    throw new Error(`custom protocol auth location "${spec.auth.location}" requires auth.name`)
  }
  if (!spec.requestMap.modelField.trim() || !spec.requestMap.messagesField.trim()) {
    throw new Error('custom protocol requestMap requires modelField and messagesField')
  }

  assertValidPointer(spec.responseMap.textPointer, 'responseMap.textPointer')
  assertOptionalPointer(spec.responseMap.reasoningPointer, 'responseMap.reasoningPointer')
  assertOptionalPointer(spec.responseMap.idPointer, 'responseMap.idPointer')
  assertOptionalPointer(spec.responseMap.modelPointer, 'responseMap.modelPointer')
  assertOptionalPointer(spec.responseMap.finishReasonPointer, 'responseMap.finishReasonPointer')
  assertUsagePointers(spec.responseMap.usagePointers, 'responseMap.usagePointers')

  if (spec.streamMap) {
    assertValidPointer(spec.streamMap.textDeltaPointer, 'streamMap.textDeltaPointer')
    assertOptionalPointer(spec.streamMap.reasoningDeltaPointer, 'streamMap.reasoningDeltaPointer')
    assertOptionalPointer(spec.streamMap.idPointer, 'streamMap.idPointer')
    assertOptionalPointer(spec.streamMap.modelPointer, 'streamMap.modelPointer')
    assertOptionalPointer(spec.streamMap.finishReasonPointer, 'streamMap.finishReasonPointer')
    assertUsagePointers(spec.streamMap.usagePointers, 'streamMap.usagePointers')
  }

  if (spec.modelsMap) {
    assertValidPointer(spec.modelsMap.itemsPointer, 'modelsMap.itemsPointer')
    assertValidPointer(spec.modelsMap.idPointer, 'modelsMap.idPointer')
    assertOptionalPointer(spec.modelsMap.namePointer, 'modelsMap.namePointer')
  }
}

function setPlainObjectPointer(
  target: Record<string, unknown>,
  pointer: string,
  value: unknown,
): void {
  const segments = parseJsonPointer(pointer)
  if (segments.length === 0) {
    return
  }
  let cursor: Record<string, unknown> = target
  for (const segment of segments.slice(0, -1)) {
    const existing = cursor[segment]
    if (typeof existing === 'object' && existing !== null && !Array.isArray(existing)) {
      cursor = existing as Record<string, unknown>
      continue
    }
    const child: Record<string, unknown> = {}
    cursor[segment] = child
    cursor = child
  }
  const leaf = segments.at(-1)
  if (leaf !== undefined) {
    cursor[leaf] = value
  }
}

function buildMessageTextExpr(): JsonExpr {
  const childrenRead = buildReadExpr(PTR_CHILDREN, SCOPE_ITEM)
  const textChildren = {
    op: DslOp.FILTER,
    source: childrenRead,
    when: buildEqualExpr(buildReadExpr(PTR_KIND, SCOPE_ITEM), buildLiteralExpr(NodeKind.TEXT)),
  }
  return buildIfExpr(
    buildPresentExpr(childrenRead),
    {
      op: DslOp.JOIN,
      source: {
        op: DslOp.MAP,
        source: textChildren,
        body: buildReadExpr(PTR_PAYLOAD, SCOPE_ITEM),
      },
    },
    buildLiteralExpr(''),
  )
}

function buildSystemPromptExpr(): JsonExpr {
  const systemMessages = {
    op: DslOp.FILTER,
    source: buildReadExpr(PTR_CONTENT),
    when: {
      op: DslOp.ALL,
      items: [
        buildEqualExpr(buildReadExpr(PTR_KIND, SCOPE_ITEM), buildLiteralExpr(NodeKind.MESSAGE)),
        buildEqualExpr(buildReadExpr(PTR_ROLE, SCOPE_ITEM), buildLiteralExpr(SYSTEM_ROLE)),
      ],
    },
  }
  const joinedSystem = {
    op: DslOp.JOIN,
    source: { op: DslOp.MAP, source: systemMessages, body: buildMessageTextExpr() },
  }
  return buildIfExpr(buildEqualExpr(joinedSystem, buildLiteralExpr('')), OMIT_EXPR, joinedSystem)
}

function buildMessageFilterExpr(hasSystemField: boolean): JsonExpr {
  const isMessageNode = buildEqualExpr(
    buildReadExpr(PTR_KIND, SCOPE_ITEM),
    buildLiteralExpr(NodeKind.MESSAGE),
  )
  const when = hasSystemField
    ? {
        op: DslOp.ALL,
        items: [
          isMessageNode,
          buildNotExpr(
            buildEqualExpr(buildReadExpr(PTR_ROLE, SCOPE_ITEM), buildLiteralExpr(SYSTEM_ROLE)),
          ),
        ],
      }
    : isMessageNode
  return { op: DslOp.FILTER, source: buildReadExpr(PTR_CONTENT), when }
}

function buildEncodeRequestProgram(requestMap: SimpleCustomRequestMap): JsonExpr {
  const roleField = requestMap.messageRoleField ?? DEFAULT_MESSAGE_ROLE_FIELD
  const contentField = requestMap.messageContentField ?? DEFAULT_MESSAGE_CONTENT_FIELD
  const systemField =
    requestMap.systemField !== undefined && requestMap.systemField.length > 0
      ? requestMap.systemField
      : undefined

  const fields: Record<string, JsonExpr> = {}
  if (requestMap.staticBody !== undefined) {
    for (const key of Object.keys(requestMap.staticBody).sort()) {
      fields[key] = buildLiteralExpr(requestMap.staticBody[key])
    }
  }

  fields[requestMap.modelField] = buildReadExpr(PTR_MODEL)
  if (systemField !== undefined) {
    fields[systemField] = buildSystemPromptExpr()
  }

  fields[requestMap.messagesField] = {
    op: DslOp.MAP,
    source: buildMessageFilterExpr(systemField !== undefined),
    body: buildObjectExpr({
      [roleField]: buildReadExpr(PTR_ROLE, SCOPE_ITEM),
      [contentField]: buildMessageTextExpr(),
    }),
  }

  if (requestMap.temperatureField) {
    fields[requestMap.temperatureField] = buildOptionalFieldExpr(PTR_TEMPERATURE)
  }
  if (requestMap.maxOutputTokensField) {
    fields[requestMap.maxOutputTokensField] = buildOptionalFieldExpr(PTR_MAX_OUTPUT_TOKENS)
  }
  if (requestMap.streamField) {
    fields[requestMap.streamField] = buildOptionalFieldExpr(PTR_STREAM)
  }

  return buildObjectExpr(fields)
}

function buildUsageExpr(
  usagePointers: SimpleCustomUsagePointers | undefined,
): JsonExpr | undefined {
  if (!usagePointers) {
    return undefined
  }
  const usageFields: Record<string, JsonExpr> = {}
  const presenceChecks: JsonExpr[] = []
  for (const key of USAGE_POINTER_KEYS) {
    const pointer = usagePointers[key]
    if (!pointer) {
      continue
    }
    const source = buildReadExpr(pointer)
    const present = buildPresentExpr(source)
    presenceChecks.push(present)
    usageFields[key] = buildIfExpr(
      present,
      buildObjectExpr({ count: source, origin: buildLiteralExpr(CounterOrigin.OBSERVED) }),
      OMIT_EXPR,
    )
  }
  if (presenceChecks.length === 0) {
    return undefined
  }
  return buildIfExpr(
    { op: DslOp.ANY, items: presenceChecks },
    buildObjectExpr(usageFields),
    OMIT_EXPR,
  )
}

function buildDecodeResponseProgram(responseMap: SimpleCustomResponseMap): JsonExpr {
  const childArrays: JsonExpr[] = []
  if (responseMap.reasoningPointer) {
    const reasoningSource = buildReadExpr(responseMap.reasoningPointer)
    childArrays.push(
      buildConditionalArrayExpr(
        buildPresentExpr(reasoningSource),
        buildObjectExpr({
          kind: buildLiteralExpr(NodeKind.REASONING),
          reasoningForm: buildLiteralExpr(ReasoningForm.SUMMARY),
          payload: reasoningSource,
        }),
      ),
    )
  }

  const textSource = buildReadExpr(responseMap.textPointer)
  childArrays.push(
    buildConditionalArrayExpr(
      buildPresentExpr(textSource),
      buildObjectExpr({ kind: buildLiteralExpr(NodeKind.TEXT), payload: textSource }),
    ),
  )

  const messageNode = buildObjectExpr({
    kind: buildLiteralExpr(NodeKind.MESSAGE),
    role: buildLiteralExpr(ASSISTANT_ROLE),
    children: { op: DslOp.CONCAT, items: childArrays },
  })

  const fields: Record<string, JsonExpr> = {
    schemaVersion: buildLiteralExpr(PROTOCOL_CORE_VERSION),
    content: buildArrayExpr([messageNode]),
  }
  if (responseMap.idPointer) {
    fields.id = buildOptionalFieldExpr(responseMap.idPointer)
  }
  if (responseMap.modelPointer) {
    fields.model = buildOptionalFieldExpr(responseMap.modelPointer)
  }
  if (responseMap.finishReasonPointer) {
    fields.status = buildOptionalFieldExpr(responseMap.finishReasonPointer)
  }
  const usageExpr = buildUsageExpr(responseMap.usagePointers)
  if (usageExpr) {
    fields.usage = usageExpr
  }

  return buildObjectExpr(fields)
}

interface StreamItemEventsOptions {
  readonly deltaPointer: string
  readonly startedStatePointer: string
  readonly itemId: string
  readonly nodeKind: NodeKind
}

function buildBooleanStateSlot(update: JsonExpr): Record<string, unknown> {
  return {
    schema: { type: JSON_SCHEMA_TYPES.BOOLEAN },
    initial: false,
    update,
  }
}

function buildStreamItemEvents(options: StreamItemEventsOptions): {
  readonly stateSlot: Record<string, unknown>
  readonly events: readonly JsonExpr[]
} {
  const startedState = buildReadExpr(options.startedStatePointer, SCOPE_STATE)
  const deltaSource = buildReadExpr(options.deltaPointer)
  const deltaPresent = buildPresentExpr(deltaSource)
  return {
    stateSlot: buildBooleanStateSlot(
      buildIfExpr(deltaPresent, buildLiteralExpr(true), startedState),
    ),
    events: [
      buildConditionalArrayExpr(
        { op: DslOp.ALL, items: [deltaPresent, buildNotExpr(startedState)] },
        buildObjectExpr({
          schemaVersion: buildLiteralExpr(PROTOCOL_CORE_VERSION),
          type: buildLiteralExpr(EventType.ITEM_STARTED),
          itemId: buildLiteralExpr(options.itemId),
          item: buildObjectExpr({
            kind: buildLiteralExpr(options.nodeKind),
            payload: buildLiteralExpr(''),
          }),
        }),
      ),
      buildConditionalArrayExpr(
        deltaPresent,
        buildObjectExpr({
          schemaVersion: buildLiteralExpr(PROTOCOL_CORE_VERSION),
          type: buildLiteralExpr(EventType.ITEM_DELTA),
          itemId: buildLiteralExpr(options.itemId),
          delta: deltaSource,
        }),
      ),
    ],
  }
}

function buildStreamFinishEventExpr(
  streamMap: SimpleCustomStreamMap,
  finishReasonPointer: string,
): JsonExpr {
  const finishResponseFields: Record<string, JsonExpr> = {
    schemaVersion: buildLiteralExpr(PROTOCOL_CORE_VERSION),
    content: EMPTY_ARRAY_EXPR,
    status: buildReadExpr(finishReasonPointer),
  }
  if (streamMap.modelPointer) {
    finishResponseFields.model = buildOptionalFieldExpr(streamMap.modelPointer)
  }
  const usageExpr = buildUsageExpr(streamMap.usagePointers)
  if (usageExpr) {
    finishResponseFields.usage = usageExpr
  }
  return buildConditionalArrayExpr(
    buildPresentExpr(buildReadExpr(finishReasonPointer)),
    buildObjectExpr({
      schemaVersion: buildLiteralExpr(PROTOCOL_CORE_VERSION),
      type: buildLiteralExpr(EventType.RESPONSE_FINISHED),
      response: buildObjectExpr(finishResponseFields),
    }),
  )
}

function buildStreamFinalizeExpr(finishedState: JsonExpr): JsonExpr {
  return buildConditionalArrayExpr(
    buildNotExpr(finishedState),
    buildObjectExpr({
      schemaVersion: buildLiteralExpr(PROTOCOL_CORE_VERSION),
      type: buildLiteralExpr(EventType.RESPONSE_FINISHED),
      response: buildObjectExpr({
        schemaVersion: buildLiteralExpr(PROTOCOL_CORE_VERSION),
        content: EMPTY_ARRAY_EXPR,
        status: buildLiteralExpr(DEFAULT_FINISH_STATUS),
      }),
    }),
  )
}

function buildDecodeEventDirection(streamMap: SimpleCustomStreamMap): Record<string, unknown> {
  const startedState = buildReadExpr(STATE_PTR_STARTED, SCOPE_STATE)
  const finishedState = buildReadExpr(STATE_PTR_FINISHED, SCOPE_STATE)
  const textEvents = buildStreamItemEvents({
    deltaPointer: streamMap.textDeltaPointer,
    startedStatePointer: STATE_PTR_TEXT_STARTED,
    itemId: TEXT_ITEM_ID,
    nodeKind: NodeKind.TEXT,
  })

  const state: Record<string, unknown> = {
    started: buildBooleanStateSlot(buildLiteralExpr(true)),
    textStarted: textEvents.stateSlot,
    finished: buildBooleanStateSlot(
      streamMap.finishReasonPointer
        ? buildIfExpr(
            buildPresentExpr(buildReadExpr(streamMap.finishReasonPointer)),
            buildLiteralExpr(true),
            finishedState,
          )
        : finishedState,
    ),
  }

  const startedEventFields: Record<string, JsonExpr> = {
    schemaVersion: buildLiteralExpr(PROTOCOL_CORE_VERSION),
    type: buildLiteralExpr(EventType.RESPONSE_STARTED),
  }
  if (streamMap.idPointer) {
    startedEventFields.responseId = buildOptionalFieldExpr(streamMap.idPointer)
  }

  const eventArrays: JsonExpr[] = [
    buildConditionalArrayExpr(buildNotExpr(startedState), buildObjectExpr(startedEventFields)),
  ]

  if (streamMap.reasoningDeltaPointer) {
    const reasoningEvents = buildStreamItemEvents({
      deltaPointer: streamMap.reasoningDeltaPointer,
      startedStatePointer: STATE_PTR_REASONING_STARTED,
      itemId: REASONING_ITEM_ID,
      nodeKind: NodeKind.REASONING,
    })
    state.reasoningStarted = reasoningEvents.stateSlot
    eventArrays.push(...reasoningEvents.events)
  }

  eventArrays.push(...textEvents.events)
  if (streamMap.finishReasonPointer) {
    eventArrays.push(buildStreamFinishEventExpr(streamMap, streamMap.finishReasonPointer))
  }

  return {
    document: DOC_STREAM_EVENT,
    eventBatch: true,
    state,
    program: { op: DslOp.CONCAT, items: eventArrays },
    finalize: buildStreamFinalizeExpr(finishedState),
  }
}

function buildDecodeModelsProgram(modelsMap: SimpleCustomModelsMap): JsonExpr {
  const itemFields: Record<string, JsonExpr> = {
    id: buildReadExpr(modelsMap.idPointer, SCOPE_ITEM),
  }
  if (modelsMap.namePointer) {
    itemFields.name = buildOptionalFieldExpr(modelsMap.namePointer, SCOPE_ITEM)
  }
  return buildObjectExpr({
    models: {
      op: DslOp.MAP,
      source: buildReadExpr(modelsMap.itemsPointer),
      body: buildObjectExpr(itemFields),
    },
  })
}

function buildSampleUsage(
  usagePointers: SimpleCustomUsagePointers | undefined,
  wireTarget: Record<string, unknown>,
): Record<string, { count: number; origin: string }> | undefined {
  if (!usagePointers) {
    return undefined
  }
  const expected: Record<string, { count: number; origin: string }> = {}
  let hasAnyUsage = false
  for (const key of USAGE_POINTER_KEYS) {
    const pointer = usagePointers[key]
    if (!pointer) {
      continue
    }
    hasAnyUsage = true
    setPlainObjectPointer(wireTarget, pointer, SAMPLE_USAGE_COUNTS[key])
    expected[key] = { count: SAMPLE_USAGE_COUNTS[key], origin: CounterOrigin.OBSERVED }
  }
  return hasAnyUsage ? expected : undefined
}

function buildRequestVerificationSample(spec: SimpleCustomProtocolSpec): Record<string, unknown> {
  const { requestMap } = spec
  const roleField = requestMap.messageRoleField ?? DEFAULT_MESSAGE_ROLE_FIELD
  const contentField = requestMap.messageContentField ?? DEFAULT_MESSAGE_CONTENT_FIELD

  const sampleContent: Record<string, unknown>[] = []
  if (requestMap.systemField) {
    sampleContent.push({
      kind: NodeKind.MESSAGE,
      role: SYSTEM_ROLE,
      children: [{ kind: NodeKind.TEXT, payload: SAMPLE_SYSTEM_TEXT }],
    })
  }
  sampleContent.push({
    kind: NodeKind.MESSAGE,
    role: USER_ROLE,
    children: [{ kind: NodeKind.TEXT, payload: SAMPLE_PROMPT_TEXT }],
  })

  const expectedRequestWire: Record<string, unknown> = {
    ...requestMap.staticBody,
    [requestMap.modelField]: SAMPLE_MODEL,
    [requestMap.messagesField]: [{ [roleField]: USER_ROLE, [contentField]: SAMPLE_PROMPT_TEXT }],
  }
  if (requestMap.systemField) {
    expectedRequestWire[requestMap.systemField] = SAMPLE_SYSTEM_TEXT
  }

  return {
    id: `${spec.id}-encode-request`,
    direction: Direction.ENCODE_REQUEST,
    input: {
      schemaVersion: PROTOCOL_CORE_VERSION,
      model: SAMPLE_MODEL,
      content: sampleContent,
    },
    expected: expectedRequestWire,
  }
}

function buildResponseVerificationSample(spec: SimpleCustomProtocolSpec): Record<string, unknown> {
  const { responseMap } = spec
  const sampleResponseWire: Record<string, unknown> = {}
  const sampleMessageChildren: Record<string, unknown>[] = []
  if (responseMap.reasoningPointer) {
    setPlainObjectPointer(sampleResponseWire, responseMap.reasoningPointer, SAMPLE_REASONING_TEXT)
    sampleMessageChildren.push({
      kind: NodeKind.REASONING,
      reasoningForm: ReasoningForm.SUMMARY,
      payload: SAMPLE_REASONING_TEXT,
    })
  }
  setPlainObjectPointer(sampleResponseWire, responseMap.textPointer, SAMPLE_REPLY_TEXT)
  sampleMessageChildren.push({ kind: NodeKind.TEXT, payload: SAMPLE_REPLY_TEXT })

  const expectedResponse: Record<string, unknown> = {
    content: [
      {
        kind: NodeKind.MESSAGE,
        role: ASSISTANT_ROLE,
        children: sampleMessageChildren,
      },
    ],
  }
  if (responseMap.idPointer) {
    setPlainObjectPointer(sampleResponseWire, responseMap.idPointer, SAMPLE_RESPONSE_ID)
    expectedResponse.id = SAMPLE_RESPONSE_ID
  }
  if (responseMap.modelPointer) {
    setPlainObjectPointer(sampleResponseWire, responseMap.modelPointer, SAMPLE_MODEL)
    expectedResponse.model = SAMPLE_MODEL
  }
  if (responseMap.finishReasonPointer) {
    setPlainObjectPointer(sampleResponseWire, responseMap.finishReasonPointer, SAMPLE_FINISH_REASON)
    expectedResponse.status = SAMPLE_FINISH_REASON
  }
  const expectedUsage = buildSampleUsage(responseMap.usagePointers, sampleResponseWire)
  if (expectedUsage) {
    expectedResponse.usage = expectedUsage
  }

  return {
    id: `${spec.id}-decode-response`,
    direction: Direction.DECODE_RESPONSE,
    input: sampleResponseWire,
    expected: expectedResponse,
  }
}

function buildStreamVerificationSample(
  specId: string,
  streamMap: SimpleCustomStreamMap,
): Record<string, unknown> {
  const firstFrame: Record<string, unknown> = {}
  if (streamMap.idPointer) {
    setPlainObjectPointer(firstFrame, streamMap.idPointer, SAMPLE_RESPONSE_ID)
  }
  setPlainObjectPointer(firstFrame, streamMap.textDeltaPointer, SAMPLE_REPLY_TEXT)

  return {
    id: `${specId}-decode-event`,
    direction: Direction.DECODE_EVENT,
    sequence: true,
    input: [firstFrame],
    expected: [
      {
        type: EventType.RESPONSE_STARTED,
        ...(streamMap.idPointer ? { responseId: SAMPLE_RESPONSE_ID } : {}),
      },
      {
        type: EventType.ITEM_STARTED,
        itemId: TEXT_ITEM_ID,
        item: { kind: NodeKind.TEXT, payload: '' },
      },
      {
        type: EventType.ITEM_DELTA,
        itemId: TEXT_ITEM_ID,
        delta: SAMPLE_REPLY_TEXT,
      },
      {
        type: EventType.RESPONSE_FINISHED,
        response: {
          schemaVersion: PROTOCOL_CORE_VERSION,
          content: [],
          status: DEFAULT_FINISH_STATUS,
        },
      },
    ],
  }
}

function buildModelVerificationSamples(
  specId: string,
  modelsMap: SimpleCustomModelsMap,
): Record<string, unknown>[] {
  const sampleModelItem: Record<string, unknown> = {}
  setPlainObjectPointer(sampleModelItem, modelsMap.idPointer, SAMPLE_MODEL)
  const expectedModelItem: Record<string, unknown> = { id: SAMPLE_MODEL }
  if (modelsMap.namePointer) {
    setPlainObjectPointer(sampleModelItem, modelsMap.namePointer, SAMPLE_MODEL_NAME)
    expectedModelItem.name = SAMPLE_MODEL_NAME
  }
  const sampleModelPageWire: Record<string, unknown> = {}
  setPlainObjectPointer(sampleModelPageWire, modelsMap.itemsPointer, [sampleModelItem])

  return [
    {
      id: `${specId}-decode-models`,
      operation: OP_MODELS,
      input: sampleModelPageWire,
      expected: { models: [expectedModelItem] },
    },
  ]
}

function buildVerificationSamples(spec: SimpleCustomProtocolSpec): {
  samples: Record<string, unknown>[]
  modelSamples?: Record<string, unknown>[]
} {
  const samples: Record<string, unknown>[] = [
    buildRequestVerificationSample(spec),
    buildResponseVerificationSample(spec),
  ]
  if (spec.streamMap) {
    samples.push(buildStreamVerificationSample(spec.id, spec.streamMap))
  }
  if (!spec.modelsMap) {
    return { samples }
  }
  return {
    samples,
    modelSamples: buildModelVerificationSamples(spec.id, spec.modelsMap),
  }
}

function buildAuthSpec(auth: SimpleCustomAuthSpec): Record<string, unknown> {
  if (auth.location === AUTH_LOCATION_NONE) {
    return { location: AUTH_LOCATION_NONE }
  }
  return {
    location: auth.location,
    name: auth.name,
    ...(auth.prefix !== undefined ? { prefix: auth.prefix } : {}),
  }
}

function buildOpenObjectDocument(): Record<string, unknown> {
  return {
    schema: {
      type: JSON_SCHEMA_TYPES.OBJECT,
      allowUnknown: true,
    },
  }
}

function buildSpecDocumentsAndOperations(simpleSpec: SimpleCustomProtocolSpec): {
  readonly documents: Record<string, unknown>
  readonly operations: Record<string, unknown>
} {
  const method = simpleSpec.method ?? DEFAULT_METHOD
  const auth = buildAuthSpec(simpleSpec.auth)
  const sharedTransportExtras: Record<string, unknown> = {
    ...(simpleSpec.headers !== undefined ? { headers: simpleSpec.headers } : {}),
    ...(simpleSpec.query !== undefined ? { query: simpleSpec.query } : {}),
  }

  const documents: Record<string, unknown> = {
    [DOC_REQUEST]: {
      schema: {
        type: JSON_SCHEMA_TYPES.OBJECT,
        required: [simpleSpec.requestMap.modelField, simpleSpec.requestMap.messagesField],
        properties: {
          [simpleSpec.requestMap.modelField]: { type: JSON_SCHEMA_TYPES.STRING },
          [simpleSpec.requestMap.messagesField]: { type: JSON_SCHEMA_TYPES.ARRAY },
        },
        allowUnknown: true,
      },
    },
    [DOC_RESPONSE]: buildOpenObjectDocument(),
  }

  const operations: Record<string, unknown> = {
    [OP_GENERATE]: {
      kind: OP_GENERATE,
      method,
      path: simpleSpec.basePath,
      transport: HTTP_JSON_TRANSPORT,
      request: DOC_REQUEST,
      response: DOC_RESPONSE,
      auth,
      ...sharedTransportExtras,
    },
  }

  if (simpleSpec.streamMap) {
    documents[DOC_STREAM_EVENT] = buildOpenObjectDocument()
    operations[OP_STREAM] = {
      kind: OP_GENERATE,
      method,
      path: simpleSpec.streamPath ?? simpleSpec.basePath,
      transport: simpleSpec.framing?.transport ?? DEFAULT_STREAM_TRANSPORT,
      request: DOC_REQUEST,
      response: DOC_STREAM_EVENT,
      auth,
      framing: { done: [...(simpleSpec.framing?.done ?? DEFAULT_DONE_MARKERS)] },
      ...sharedTransportExtras,
    }
  }

  if (simpleSpec.modelsMap) {
    documents[DOC_MODEL_PAGE] = buildOpenObjectDocument()
    operations[OP_MODELS] = {
      kind: OP_MODELS,
      method: HTTP_GET_METHOD,
      path: simpleSpec.modelsPath ?? DEFAULT_MODELS_PATH,
      transport: HTTP_JSON_TRANSPORT,
      response: DOC_MODEL_PAGE,
      auth,
      ...sharedTransportExtras,
    }
  }

  return { documents, operations }
}

function buildMappingDirectionsAndOperations(simpleSpec: SimpleCustomProtocolSpec): {
  readonly directions: Record<string, unknown>
  readonly operations: Record<string, unknown>
} {
  const directions: Record<string, unknown> = {
    [Direction.ENCODE_REQUEST]: {
      document: DOC_REQUEST,
      program: buildEncodeRequestProgram(simpleSpec.requestMap),
    },
    [Direction.DECODE_RESPONSE]: {
      document: DOC_RESPONSE,
      program: buildDecodeResponseProgram(simpleSpec.responseMap),
    },
  }

  const operations: Record<string, unknown> = {
    [OP_GENERATE]: {
      request: Direction.ENCODE_REQUEST,
      response: Direction.DECODE_RESPONSE,
    },
  }

  if (simpleSpec.streamMap) {
    directions[Direction.DECODE_EVENT] = buildDecodeEventDirection(simpleSpec.streamMap)
    operations[OP_STREAM] = {
      request: Direction.ENCODE_REQUEST,
      response: Direction.DECODE_EVENT,
    }
  }

  if (simpleSpec.modelsMap) {
    operations[OP_MODELS] = {
      decodeModels: buildDecodeModelsProgram(simpleSpec.modelsMap),
    }
  }

  return { directions, operations }
}

/**
 * Deterministically serialize a concise {@link SimpleCustomProtocolSpec} into a
 * raw UTF-8 EAPI v5 `ProtocolPackage` JSON string ready for
 * `ProtocolCompiler.compilePackageRaw` or `ProtocolRegistry.registerCustomPackageRaw`.
 */
export function serializeSimpleCustomProtocolSpec(simpleSpec: SimpleCustomProtocolSpec): string {
  assertValidSimpleSpec(simpleSpec)

  const { documents, operations } = buildSpecDocumentsAndOperations(simpleSpec)
  const { directions, operations: mappingOperations } =
    buildMappingDirectionsAndOperations(simpleSpec)
  const { samples, modelSamples } = buildVerificationSamples(simpleSpec)

  const rawPackage = {
    schemaVersion: PROTOCOL_PACKAGE_SCHEMA_VERSION,
    spec: {
      id: simpleSpec.id,
      name: simpleSpec.name,
      version: simpleSpec.version ?? DEFAULT_VERSION,
      family:
        simpleSpec.family ?? `custom_${simpleSpec.id.replaceAll(NON_ALPHANUMERIC_PATTERN, '_')}`,
      wireVersion: simpleSpec.wireVersion ?? DEFAULT_WIRE_VERSION,
      documents,
      operations,
    },
    mapping: {
      coreVersion: PROTOCOL_CORE_VERSION,
      dslVersion: PROTOCOL_DSL_VERSION,
      native: { preserve: false },
      capabilities: {},
      directions,
      operations: mappingOperations,
      samples,
      ...(modelSamples ? { modelSamples } : {}),
    },
  }

  return JSON.stringify(rawPackage)
}

/**
 * Compile a concise {@link SimpleCustomProtocolSpec} into a parsed EAPI v5
 * {@link ProtocolPackage} with lossless `JsonValue` samples ready for
 * `compileProtocolPackage` and `verifyCompiledPackage`.
 */
export function compileSimpleCustomProtocolSpec(
  simpleSpec: SimpleCustomProtocolSpec,
): ProtocolPackage {
  return parseProtocolPackageRaw(serializeSimpleCustomProtocolSpec(simpleSpec))
}
