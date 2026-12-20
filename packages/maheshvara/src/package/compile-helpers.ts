/**
 * Shared compilation helpers for EAPI v5 `ProtocolPackage`: exact Go SHA-256
 * package hashing, raw-JSON package parsing preserving lossless integers,
 * direction program compilation, and conversion-default lowering.
 */

import { createHash } from 'node:crypto'
import {
  ConversionAction,
  ConversionPhase,
  type ConversionRule,
  type ProtocolModelPolicy,
} from '../conversion/index.ts'
import {
  type CapabilitySet,
  COMPILER_VERSION,
  type CoreNode,
  Direction,
  EMPTY_IDENTITY,
  type Identity,
  IssueCode,
  isEventDirection,
  type Limits,
  NodeKind,
  PROTOCOL_CORE_VERSION,
  PROTOCOL_PACKAGE_SCHEMA_VERSION,
  ProtocolError,
  Severity,
} from '../core/index.ts'
import {
  type CompiledExprNode,
  createCompilerScope,
  createDslSpecExpressionCompileHook,
  createEmptyRegionScope,
  DSL_REGION,
  DslCompiler,
  type DslExpression,
  DslPermission,
  EMPTY_REGION_ORIGIN,
  type ExpressionBindingMeta,
  lowerCompiledExprToVmProgram,
  type VmProgram,
} from '../dsl/index.ts'
import {
  type CompiledWireContract,
  compileProtocolSpecDocuments,
  type ProtocolSpec,
  sortStrings,
  type ValueSchema,
} from '../spec/index.ts'
import {
  ABSENT_VALUE,
  decodeStringValue,
  encodeStringValue,
  isArrayValue,
  isObjectValue,
  type JsonValue,
  NULL_VALUE,
  parseRawJsonValue,
  readJsonArray,
  readJsonObject,
  readJsonObjectEntriesPreservingOrder,
} from '../value/index.ts'
import type {
  AgentSample,
  ModelSample,
  ProtocolConversionDefault,
  ProtocolDirectionMapping,
  ProtocolIndexDeclaration,
  ProtocolMapping,
  ProtocolPackage,
  ProtocolSample,
  ProtocolStateSlotDeclaration,
  ProtocolTokenCountMapping,
} from './types.ts'

const SHA256_ALGORITHM = 'sha256'
const HEX_ENCODING = 'hex'
const PACKAGE_STAGE = 'package'
const DEFAULT_INDEX_KEY_MODE = 'string'
const DEFAULT_INDEX_POLICY = 'last'
const INITIAL_COMPILE_DEPTH = 1
const EMPTY_OBJECT_VALUE = parseRawJsonValue('{}')
const STREAM_ACTION_SPEC_KEYS = [
  'key',
  'parent',
  'offset',
  'ordinal',
  'payload',
  'properties',
  'childrenCount',
  'sequence',
  'responseId',
  'error',
  'identity',
  'source',
] as const
const DIRECTION_EXPRESSION_KEYS = [
  'program',
  'finalize',
  'observe',
  'failureObservation',
  'nativeWhen',
  'finalCheck',
] as const

/** Compiled state slot entry inside a direction mapping. */
export interface CompiledStateSlot {
  readonly name: string
  readonly slot: number
  readonly schema: ValueSchema
  readonly initial: JsonValue
  readonly updateProgram: VmProgram
}

/** Compiled index declaration inside a direction mapping. */
export interface CompiledIndexSpec {
  readonly name: string
  readonly slot: number
  readonly keyMode: 'string' | 'integer'
  readonly policy: 'last' | 'first' | 'reject'
  readonly schema: ValueSchema
  readonly shouldRetainSource: boolean
}

/** Compiled semantic effect attached to a direction mapping. */
export interface CompiledSemanticEffect {
  readonly id: string
  readonly kind: string
  readonly path?: string
  readonly target?: string
  readonly reason?: string
  readonly whenProgram?: VmProgram
  readonly scope?: string
  readonly defaultValue?: JsonValue
  readonly diagnosticCode?: string
  readonly diagnosticStage?: string
}

/** Compiled executable artifacts for one protocol direction. */
export interface CompiledDirection {
  readonly direction: Direction
  readonly documentName: string
  readonly finalDocumentName: string | undefined
  readonly contract: CompiledWireContract
  readonly finalContract: CompiledWireContract | undefined
  readonly capabilities: CapabilitySet
  readonly program: VmProgram
  readonly stateSlots: readonly CompiledStateSlot[]
  readonly indexes: readonly CompiledIndexSpec[]
  readonly finalizeProgram: VmProgram | undefined
  readonly observeProgram: VmProgram | undefined
  readonly failureObservationProgram: VmProgram | undefined
  readonly nativeWhenProgram: VmProgram | undefined
  readonly finalCheckProgram: VmProgram | undefined
  readonly effects: readonly CompiledSemanticEffect[]
  readonly isEventBatch: boolean
  readonly shouldDeferEvents: boolean
  readonly isFrameBatch: boolean
  readonly isNativeReplayEnabled: boolean
}

/** Compiled model discovery programs for one `models` operation. */
export interface CompiledModelPrograms {
  readonly operation: string
  readonly decodeProgram: VmProgram | undefined
  readonly encodeProgram: VmProgram | undefined
  readonly providerContract: CompiledWireContract | undefined
  readonly clientContract: CompiledWireContract | undefined
}

/** Compiled token counting operation bundle. */
export interface CompiledTokenCountBundle {
  readonly operation: string
  readonly responseContract: CompiledWireContract
  readonly requestDirections: Readonly<Partial<Record<Direction, CompiledDirection>>>
  readonly decodeProgram: VmProgram
  readonly encodeProgram: VmProgram
}

/** Compiled header control extractor. */
export interface CompiledHeaderControls {
  readonly headers: readonly string[]
  readonly program: VmProgram
}

/** Compiled Agent configuration bundle. */
export interface CompiledAgentBundle {
  readonly thinkingEfforts: readonly string[]
  readonly toolResults: 'json' | 'text'
  readonly parametersProgram: VmProgram
  readonly clientOutputPrograms: ReadonlyArray<{
    readonly field: string
    readonly program: VmProgram
  }>
  readonly samples: readonly AgentSample[]
}

/** Compiled continuation mapping bundle. */
export interface CompiledContinuationBundle {
  readonly extractProgram: VmProgram | undefined
  readonly encodeResponseProgram: VmProgram | undefined
  readonly encodeEventProgram: VmProgram | undefined
}

const TOKEN_COUNT_SCHEMA: ValueSchema = {
  type: 'object',
  required: ['inputTokens'],
  properties: {
    inputTokens: { type: 'integer' },
  },
}

const MODEL_PAGE_SCHEMA: ValueSchema = {
  type: 'object',
  required: ['models'],
  properties: {
    models: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          maxTokens: { type: 'integer' },
        },
      },
    },
    next: { type: 'string' },
    hasMore: { type: 'boolean' },
  },
}

/** Compute exact Go SHA-256 hex digest over concatenated `{"schemaVersion":5,"spec":<raw>,"mapping":<raw>}`. */
export function computePresetPackageSourceHash(specRaw: string, mappingRaw: string): string {
  const hash = createHash(SHA256_ALGORITHM)
  hash.update(`{"schemaVersion":${PROTOCOL_PACKAGE_SCHEMA_VERSION},"spec":`)
  hash.update(specRaw)
  hash.update(',"mapping":')
  hash.update(mappingRaw)
  hash.update('}')
  return hash.digest(HEX_ENCODING)
}

/** Compute exact Go SHA-256 archive hash over `{"compilerVersion":"...","package":<raw>}`. */
export function computePackageArchiveHash(
  packageRaw: string,
  compilerVersion = COMPILER_VERSION,
): string {
  const hash = createHash(SHA256_ALGORITHM)
  hash.update('{"compilerVersion":')
  hash.update(JSON.stringify(compilerVersion))
  hash.update(',"package":')
  hash.update(packageRaw)
  hash.update('}')
  return hash.digest(HEX_ENCODING)
}

/** Compute SHA-256 digest of a string payload. */
export function computeSha256Hex(raw: string): string {
  return createHash(SHA256_ALGORITHM).update(raw).digest(HEX_ENCODING)
}

/** Concatenate raw spec & mapping JSON without re-serializing or normalizing bytes. */
export function combinePresetPackageRaw(specRaw: string, mappingRaw: string): string {
  return `{"schemaVersion":${PROTOCOL_PACKAGE_SCHEMA_VERSION},"spec":${specRaw},"mapping":${mappingRaw}}`
}

/** Create a structured {@link ProtocolError} for package compilation or runtime failures. */
export function makePackageError(
  code: IssueCode,
  path: string,
  reason: string,
  direction: Direction = Direction.ENCODE_REQUEST,
  protocol: Identity = EMPTY_IDENTITY,
): ProtocolError {
  return new ProtocolError([
    {
      code,
      severity: Severity.ERROR,
      protocol,
      direction,
      stage: PACKAGE_STAGE,
      path,
      reason,
      suggestion: '',
    },
  ])
}

/**
 * Parse a raw `ProtocolPackage` JSON string while preserving exact raw-JSON
 * slices inside `samples`, `modelSamples`, `tokenCountSamples`, `agent.samples`,
 * and `expressions` so 64-bit integer literals stay lossless.
 */
export function parseProtocolPackageRaw(raw: string): ProtocolPackage {
  const root = parseRawJsonValue(raw)
  if (!isObjectValue(root)) {
    throw makePackageError(IssueCode.INVALID_INPUT, '/', 'expected JSON object')
  }
  const fields = readJsonObject(root)
  const schemaVersionRaw = fields.schemaVersion?.raw.trim()
  if (schemaVersionRaw !== String(PROTOCOL_PACKAGE_SCHEMA_VERSION)) {
    throw makePackageError(
      IssueCode.INVALID_INPUT,
      '/schemaVersion',
      `expected schemaVersion ${PROTOCOL_PACKAGE_SCHEMA_VERSION}`,
    )
  }
  if (!fields.spec || !isObjectValue(fields.spec)) {
    throw makePackageError(IssueCode.INVALID_INPUT, '/spec', 'missing spec object')
  }
  if (!fields.mapping || !isObjectValue(fields.mapping)) {
    throw makePackageError(IssueCode.INVALID_INPUT, '/mapping', 'missing mapping object')
  }

  const spec = parseSpecPreservingRawExpressions(fields.spec)
  const mapping = parseMappingPreservingRawValues(fields.mapping)
  return { schemaVersion: 5, spec, mapping }
}

function mapJsonObjectEntries<T>(
  value: JsonValue,
  mapper: (entryValue: JsonValue, key: string) => T,
): Record<string, T> {
  const mapped: Record<string, T> = {}
  for (const entry of readJsonObjectEntriesPreservingOrder(value)) {
    mapped[entry.key] = mapper(entry.value, entry.key)
  }
  return mapped
}

function readRawJsonObjectMap(value: JsonValue): Record<string, JsonValue> {
  return mapJsonObjectEntries(value, (entryValue) => entryValue)
}

function parseConstraintsRaw(constraintsValue: JsonValue): Record<string, unknown> {
  return mapJsonObjectEntries(constraintsValue, (entryValue) =>
    isArrayValue(entryValue)
      ? readJsonArray(entryValue).map((item) => parseAssertionRaw(item))
      : parseAssertionRaw(entryValue),
  )
}

function parseSpecPreservingRawExpressions(specValue: JsonValue): ProtocolSpec {
  const fields = readJsonObject(specValue)
  const parsed = JSON.parse(specValue.raw) as Record<string, unknown>

  if (fields.expressions && isObjectValue(fields.expressions)) {
    parsed.expressions = readRawJsonObjectMap(fields.expressions)
  }
  if (fields.constraints && isObjectValue(fields.constraints)) {
    parsed.constraints = parseConstraintsRaw(fields.constraints)
  }
  if (fields.documents && isObjectValue(fields.documents)) {
    parsed.documents = mapJsonObjectEntries(fields.documents, parseWireDocumentRaw)
  }
  if (fields.operations && isObjectValue(fields.operations)) {
    parsed.operations = mapJsonObjectEntries(fields.operations, parseOperationSpecRaw)
  }

  return parsed as unknown as ProtocolSpec
}

function parseOperationSpecRaw(operationValue: JsonValue): Record<string, unknown> {
  const parsed = JSON.parse(operationValue.raw) as Record<string, unknown>
  if (!isObjectValue(operationValue)) return parsed
  const fields = readJsonObject(operationValue)
  if (fields.input && isObjectValue(fields.input)) {
    parsed.input = parseValueSchemaRaw(fields.input)
  }
  return parsed
}

function parseWireDocumentRaw(documentValue: JsonValue): Record<string, unknown> {
  const parsed = JSON.parse(documentValue.raw) as Record<string, unknown>
  if (!isObjectValue(documentValue)) return parsed
  const fields = readJsonObject(documentValue)

  if (fields.schema && isObjectValue(fields.schema)) {
    parsed.schema = parseValueSchemaRaw(fields.schema)
  }
  if (fields.assertions && isArrayValue(fields.assertions)) {
    parsed.assertions = readJsonArray(fields.assertions).map((item) => parseAssertionRaw(item))
  }
  if (fields.stream && isObjectValue(fields.stream)) {
    parsed.stream = parseStreamSpecRaw(fields.stream)
  }
  return parsed
}

function parseValueSchemaRaw(schemaValue: JsonValue): Record<string, unknown> {
  const parsed = JSON.parse(schemaValue.raw) as Record<string, unknown>
  if (!isObjectValue(schemaValue)) return parsed
  const fields = readJsonObject(schemaValue)

  if (fields.enum && isArrayValue(fields.enum)) {
    parsed.enum = readJsonArray(fields.enum)
  }
  if (fields.properties && isObjectValue(fields.properties)) {
    parsed.properties = mapJsonObjectEntries(fields.properties, parseValueSchemaRaw)
  }
  if (fields.patternProperties && isObjectValue(fields.patternProperties)) {
    parsed.patternProperties = mapJsonObjectEntries(fields.patternProperties, parseValueSchemaRaw)
  }
  if (fields.additionalProperties && isObjectValue(fields.additionalProperties)) {
    parsed.additionalProperties = parseValueSchemaRaw(fields.additionalProperties)
  }
  if (fields.items && isObjectValue(fields.items)) {
    parsed.items = parseValueSchemaRaw(fields.items)
  }
  return parsed
}

function parseAssertionRaw(assertionValue: JsonValue): Record<string, unknown> {
  const parsed = JSON.parse(assertionValue.raw) as Record<string, unknown>
  if (!isObjectValue(assertionValue)) return parsed
  const fields = readJsonObject(assertionValue)
  if (fields.when !== undefined) parsed.when = fields.when
  if (fields.check !== undefined) parsed.check = fields.check
  if (fields.reasonExpression !== undefined) parsed.reasonExpression = fields.reasonExpression
  if (fields.schema && isObjectValue(fields.schema)) {
    parsed.schema = parseValueSchemaRaw(fields.schema)
  }
  if (fields.each && isArrayValue(fields.each)) {
    parsed.each = readJsonArray(fields.each).map((item) => parseAssertionRaw(item))
  }
  return parsed
}

function parseStreamStateSlotRaw(slotValue: JsonValue): Record<string, unknown> {
  const slotParsed = JSON.parse(slotValue.raw) as Record<string, unknown>
  if (!isObjectValue(slotValue)) return slotParsed
  const slotFields = readJsonObject(slotValue)
  if (slotFields.schema && isObjectValue(slotFields.schema)) {
    slotParsed.schema = parseValueSchemaRaw(slotFields.schema)
  }
  if (slotFields.initial !== undefined) {
    slotParsed.initial = slotFields.initial
  }
  return slotParsed
}

function parseStreamEntityRaw(entityValue: JsonValue): Record<string, unknown> {
  const entityParsed = JSON.parse(entityValue.raw) as Record<string, unknown>
  if (!isObjectValue(entityValue)) return entityParsed
  const entityFields = readJsonObject(entityValue)
  if (entityFields.schema && isObjectValue(entityFields.schema)) {
    entityParsed.schema = parseValueSchemaRaw(entityFields.schema)
  }
  if (entityFields.key && isObjectValue(entityFields.key)) {
    entityParsed.key = parseStreamValueSpecRaw(entityFields.key)
  }
  if (entityFields.identity && isArrayValue(entityFields.identity)) {
    entityParsed.identity = readJsonArray(entityFields.identity).map(parseStreamEntityIdentityRaw)
  }
  if (entityFields.parent && isObjectValue(entityFields.parent)) {
    entityParsed.parent = parseStreamValueSpecRaw(entityFields.parent)
  }
  return entityParsed
}

function parseStreamSpecRaw(streamValue: JsonValue): Record<string, unknown> {
  const parsed = JSON.parse(streamValue.raw) as Record<string, unknown>
  if (!isObjectValue(streamValue)) return parsed
  const fields = readJsonObject(streamValue)

  if (fields.discriminator && isObjectValue(fields.discriminator)) {
    parsed.discriminator = parseStreamValueSpecRaw(fields.discriminator)
  }
  if (fields.discriminatorValue !== undefined) {
    parsed.discriminatorValue = fields.discriminatorValue
  }
  if (fields.responseId && isObjectValue(fields.responseId)) {
    parsed.responseId = parseStreamValueSpecRaw(fields.responseId)
  }
  if (fields.responseIdValue !== undefined) {
    parsed.responseIdValue = fields.responseIdValue
  }
  if (fields.sequence && isObjectValue(fields.sequence)) {
    parsed.sequence = parseStreamValueSpecRaw(fields.sequence)
  }
  if (fields.state && isObjectValue(fields.state)) {
    parsed.state = mapJsonObjectEntries(fields.state, parseStreamStateSlotRaw)
  }
  if (fields.identities && isArrayValue(fields.identities)) {
    parsed.identities = readJsonArray(fields.identities).map(parseStreamEntityIdentityRaw)
  } else if (fields.identities && isObjectValue(fields.identities)) {
    parsed.identities = mapJsonObjectEntries(fields.identities, parseStreamEntityIdentityRaw)
  }
  if (fields.entities && isObjectValue(fields.entities)) {
    parsed.entities = mapJsonObjectEntries(fields.entities, parseStreamEntityRaw)
  }
  if (fields.events && isObjectValue(fields.events)) {
    const events: Record<string, unknown> = {}
    for (const entry of readJsonObjectEntriesPreservingOrder(fields.events)) {
      if (isArrayValue(entry.value)) {
        events[entry.key] = readJsonArray(entry.value).map(parseStreamActionRaw)
      }
    }
    parsed.events = events
  }
  if (fields.assertions && isArrayValue(fields.assertions)) {
    parsed.assertions = readJsonArray(fields.assertions).map(parseAssertionRaw)
  }
  if (fields.namespaces && isObjectValue(fields.namespaces)) {
    parsed.namespaces = mapJsonObjectEntries(
      fields.namespaces,
      (entryValue) => JSON.parse(entryValue.raw) as unknown,
    )
  }
  return parsed
}

function parseStreamValueSpecRaw(rawValue: JsonValue): Record<string, unknown> {
  const parsed = JSON.parse(rawValue.raw) as Record<string, unknown>
  if (!isObjectValue(rawValue)) return parsed
  const fields = readJsonObject(rawValue)
  if (fields.value !== undefined) {
    parsed.value = fields.value
  }
  if (fields.schema && isObjectValue(fields.schema)) {
    parsed.schema = parseValueSchemaRaw(fields.schema)
  }
  if (fields.key && isObjectValue(fields.key)) {
    parsed.key = parseStreamValueSpecRaw(fields.key)
  }
  return parsed
}

function parseStreamEntityIdentityRaw(rawValue: JsonValue): Record<string, unknown> {
  const parsed = JSON.parse(rawValue.raw) as Record<string, unknown>
  if (!isObjectValue(rawValue)) return parsed
  const fields = readJsonObject(rawValue)
  if (fields.when !== undefined) parsed.when = fields.when
  if (fields.value !== undefined) parsed.value = fields.value
  if (fields.key !== undefined) parsed.key = fields.key
  return parsed
}

function parseStreamActionRaw(rawValue: JsonValue): Record<string, unknown> {
  const parsed = JSON.parse(rawValue.raw) as Record<string, unknown>
  if (!isObjectValue(rawValue)) return parsed
  const fields = readJsonObject(rawValue)
  if (fields.when !== undefined) parsed.when = fields.when
  for (const specKey of STREAM_ACTION_SPEC_KEYS) {
    const specValue = fields[specKey]
    if (specValue && isObjectValue(specValue)) {
      parsed[specKey] = parseStreamValueSpecRaw(specValue)
    }
  }
  if (fields.identities && isObjectValue(fields.identities)) {
    parsed.identities = mapJsonObjectEntries(fields.identities, parseStreamValueSpecRaw)
  }
  if (fields.assertions && isArrayValue(fields.assertions)) {
    parsed.assertions = readJsonArray(fields.assertions).map(parseAssertionRaw)
  }
  if (fields.updates && isObjectValue(fields.updates)) {
    parsed.updates = readRawJsonObjectMap(fields.updates)
  }
  if (fields.actions && isArrayValue(fields.actions)) {
    parsed.actions = readJsonArray(fields.actions).map(parseStreamActionRaw)
  }
  if (fields.schema && isObjectValue(fields.schema)) {
    parsed.schema = parseValueSchemaRaw(fields.schema)
  }
  if (fields.arrayItems && isObjectValue(fields.arrayItems)) {
    parsed.arrayItems = parseValueSchemaRaw(fields.arrayItems)
  }
  return parsed
}

function parseDirectionMappingRaw(directionValue: JsonValue): Record<string, unknown> {
  const parsed = JSON.parse(directionValue.raw) as Record<string, unknown>
  if (!isObjectValue(directionValue)) return parsed
  const fields = readJsonObject(directionValue)

  for (const exprKey of DIRECTION_EXPRESSION_KEYS) {
    if (fields[exprKey] !== undefined) {
      parsed[exprKey] = fields[exprKey]
    }
  }
  if (fields.state && isObjectValue(fields.state)) {
    parsed.state = mapJsonObjectEntries(fields.state, (slotValue) => {
      const slotParsed = JSON.parse(slotValue.raw) as Record<string, unknown>
      if (isObjectValue(slotValue)) {
        const slotFields = readJsonObject(slotValue)
        if (slotFields.schema && isObjectValue(slotFields.schema)) {
          slotParsed.schema = parseValueSchemaRaw(slotFields.schema)
        }
        if (slotFields.update !== undefined) {
          slotParsed.update = slotFields.update
        }
      }
      return slotParsed
    })
  }
  if (fields.indexes && isObjectValue(fields.indexes)) {
    parsed.indexes = mapJsonObjectEntries(fields.indexes, (indexValue) => {
      const indexParsed = JSON.parse(indexValue.raw) as Record<string, unknown>
      if (isObjectValue(indexValue)) {
        const indexFields = readJsonObject(indexValue)
        if (indexFields.schema && isObjectValue(indexFields.schema)) {
          indexParsed.schema = parseValueSchemaRaw(indexFields.schema)
        }
      }
      return indexParsed
    })
  }
  if (fields.effects && isArrayValue(fields.effects)) {
    parsed.effects = readJsonArray(fields.effects).map((effectValue) => {
      const effectParsed = JSON.parse(effectValue.raw) as Record<string, unknown>
      if (isObjectValue(effectValue)) {
        const effectFields = readJsonObject(effectValue)
        if (effectFields.when !== undefined) effectParsed.when = effectFields.when
        if (effectFields.defaultValue !== undefined) {
          effectParsed.defaultValue = effectFields.defaultValue
        }
      }
      return effectParsed
    })
  }
  return parsed
}

function parseMappingOperationRaw(operationValue: JsonValue): Record<string, unknown> {
  const operationParsed = JSON.parse(operationValue.raw) as Record<string, unknown>
  if (!isObjectValue(operationValue)) return operationParsed
  const operationFields = readJsonObject(operationValue)
  if (operationFields.decodeModels !== undefined) {
    operationParsed.decodeModels = operationFields.decodeModels
  }
  if (operationFields.encodeModels !== undefined) {
    operationParsed.encodeModels = operationFields.encodeModels
  }
  if (operationFields.countTokens && isObjectValue(operationFields.countTokens)) {
    const countTokensParsed = JSON.parse(operationFields.countTokens.raw) as Record<string, unknown>
    const countTokensFields = readJsonObject(operationFields.countTokens)
    if (countTokensFields.decodeResponse !== undefined) {
      countTokensParsed.decodeResponse = countTokensFields.decodeResponse
    }
    if (countTokensFields.encodeResponse !== undefined) {
      countTokensParsed.encodeResponse = countTokensFields.encodeResponse
    }
    if (countTokensFields.request && isObjectValue(countTokensFields.request)) {
      countTokensParsed.request = mapJsonObjectEntries(
        countTokensFields.request,
        parseDirectionMappingRaw,
      )
    }
    operationParsed.countTokens = countTokensParsed
  }
  return operationParsed
}

function parseMappingPreservingRawValues(mappingValue: JsonValue): ProtocolMapping {
  const parsed = JSON.parse(mappingValue.raw) as Record<string, unknown>
  const fields = readJsonObject(mappingValue)

  if (fields.expressions && isObjectValue(fields.expressions)) {
    parsed.expressions = readRawJsonObjectMap(fields.expressions)
  }
  if (fields.constraints && isObjectValue(fields.constraints)) {
    parsed.constraints = parseConstraintsRaw(fields.constraints)
  }
  if (fields.directions && isObjectValue(fields.directions)) {
    parsed.directions = mapJsonObjectEntries(fields.directions, parseDirectionMappingRaw)
  }
  if (fields.operations && isObjectValue(fields.operations)) {
    parsed.operations = mapJsonObjectEntries(fields.operations, parseMappingOperationRaw)
  }
  if (fields.headerControls && isObjectValue(fields.headerControls)) {
    const headerControlsParsed = JSON.parse(fields.headerControls.raw) as Record<string, unknown>
    const headerFields = readJsonObject(fields.headerControls)
    if (headerFields.program !== undefined) {
      headerControlsParsed.program = headerFields.program
    }
    parsed.headerControls = headerControlsParsed
  }
  if (fields.continuation && isObjectValue(fields.continuation)) {
    parsed.continuation = mapJsonObjectEntries(fields.continuation, (entryValue, key) => {
      if (isObjectValue(entryValue) && key !== 'extract') {
        const subFields = readJsonObject(entryValue)
        return {
          when: subFields.when,
          program: subFields.program,
          emitted: subFields.emitted,
        }
      }
      return entryValue
    })
  }
  if (fields.samples && isArrayValue(fields.samples)) {
    parsed.samples = parseProtocolSamples(fields.samples)
  }
  if (fields.tokenCountSamples && isArrayValue(fields.tokenCountSamples)) {
    parsed.tokenCountSamples = parseProtocolSamples(fields.tokenCountSamples)
  }
  if (fields.modelSamples && isArrayValue(fields.modelSamples)) {
    parsed.modelSamples = parseModelSamples(fields.modelSamples)
  }
  if (fields.agent && isObjectValue(fields.agent)) {
    const agentFields = readJsonObject(fields.agent)
    const agentParsed = (parsed.agent ?? {}) as Record<string, unknown>
    if (agentFields.parameters !== undefined) agentParsed.parameters = agentFields.parameters
    if (agentFields.clientOutput && isObjectValue(agentFields.clientOutput)) {
      agentParsed.clientOutput = readRawJsonObjectMap(agentFields.clientOutput)
    }
    if (agentFields.samples && isArrayValue(agentFields.samples)) {
      agentParsed.samples = parseAgentSamples(agentFields.samples)
    }
    parsed.agent = agentParsed
  }

  return parsed as unknown as ProtocolMapping
}

function parseProtocolSamples(arrayValue: JsonValue): ProtocolSample[] {
  return readJsonArray(arrayValue).map((item) => {
    const fields = readJsonObject(item)
    return {
      id: fields.id ? decodeStringValue(fields.id) : '',
      direction: (fields.direction ? decodeStringValue(fields.direction) : '') as Direction,
      operation: fields.operation ? decodeStringValue(fields.operation) : undefined,
      capabilities:
        fields.capabilities && isArrayValue(fields.capabilities)
          ? readJsonArray(fields.capabilities).map(decodeStringValue)
          : undefined,
      input: fields.input ?? NULL_VALUE,
      expected: fields.expected,
      expectedIssue: fields.expectedIssue ? decodeStringValue(fields.expectedIssue) : undefined,
      context:
        fields.context && isObjectValue(fields.context)
          ? readJsonObject(fields.context)
          : undefined,
      scope:
        fields.scope && isObjectValue(fields.scope)
          ? (JSON.parse(fields.scope.raw) as ProtocolSample['scope'])
          : undefined,
      sequence: fields.sequence ? fields.sequence.raw.trim() === 'true' : undefined,
    }
  })
}

function parseModelSamples(arrayValue: JsonValue): ModelSample[] {
  return readJsonArray(arrayValue).map((item) => {
    const fields = readJsonObject(item)
    return {
      id: fields.id ? decodeStringValue(fields.id) : '',
      operation: fields.operation ? decodeStringValue(fields.operation) : '',
      direction: fields.direction ? (decodeStringValue(fields.direction) as Direction) : undefined,
      input: fields.input ?? NULL_VALUE,
      expected: fields.expected ?? NULL_VALUE,
      expectedIssue: fields.expectedIssue ? decodeStringValue(fields.expectedIssue) : undefined,
    }
  })
}

function parseAgentSamples(arrayValue: JsonValue): AgentSample[] {
  return readJsonArray(arrayValue).map((item) => {
    const fields = readJsonObject(item)
    return {
      id: fields.id ? decodeStringValue(fields.id) : '',
      model: fields.model ? decodeStringValue(fields.model) : undefined,
      preferences: fields.preferences
        ? (JSON.parse(fields.preferences.raw) as AgentSample['preferences'])
        : {
            stream: false,
            maxOutputTokens: 1,
            thinkingEnabled: null,
            thinkingEffort: '',
          },
      expected: fields.expected ?? EMPTY_OBJECT_VALUE,
      expectedClientOutput: fields.expectedClientOutput,
    }
  })
}

/** Extract protocol {@link Identity} from a {@link ProtocolSpec}. */
export function extractSpecIdentity(spec: ProtocolSpec): Identity {
  return {
    family: spec.family,
    wireVersion: spec.wireVersion,
    definitionId: spec.id,
    revision: spec.version,
  }
}

/** Compile all wire documents declared in `spec.documents` and enforce spec expression reachability. */
export function compileSpecContracts(
  spec: ProtocolSpec,
  limits: Limits,
): Readonly<Record<string, CompiledWireContract>> {
  const bridge = createDslSpecExpressionCompileHook({
    spec,
    limits,
    references: spec.expressions as Readonly<Record<string, JsonValue>> | undefined,
    isPackageRegions: true,
  })
  const contracts = compileProtocolSpecDocuments(spec, {
    limits,
    compileExpr: bridge.compileExpr,
    shouldEnforceAllConstraintsUsed: true,
  })
  return contracts
}

/** Build a mapping {@link DslCompiler} preloaded with `mapping.expressions`. */
export function createMappingDslCompiler(mapping: ProtocolMapping, limits: Limits): DslCompiler {
  const streamDispositions = new Set<string>()
  for (const defaultRule of mapping.conversionDefaults ?? []) {
    if (defaultRule.streamDisposition !== undefined) {
      streamDispositions.add(defaultRule.id)
    }
  }
  return new DslCompiler({
    limits,
    references: mapping.expressions,
    isPackageRegions: true,
    streamDispositions,
  })
}

/** Check whether a direction is a decode direction. */
export function isDecodeDirection(direction: Direction): boolean {
  return (
    direction === Direction.DECODE_REQUEST ||
    direction === Direction.DECODE_RESPONSE ||
    direction === Direction.DECODE_EVENT ||
    direction === Direction.DECODE_CLIENT_EVENT
  )
}

function getDirectionPermissions(direction: Direction): number {
  let permissions = DslPermission.CAN_READ_RUNTIME | DslPermission.CAN_READ_OPERATION
  if (isEventDirection(direction)) {
    permissions |=
      DslPermission.CAN_READ_ENCODING_STATE |
      DslPermission.CAN_READ_FRAME_USAGE |
      DslPermission.CAN_READ_OUTPUT_STREAM |
      DslPermission.CAN_USE_STREAM_PRIMITIVES |
      DslPermission.CAN_WRITE_STREAM_INDEXES |
      DslPermission.CAN_REQUIRE_DISPOSITION
  }
  if (!isDecodeDirection(direction)) {
    permissions |=
      DslPermission.CAN_READ_NATIVE |
      DslPermission.CAN_READ_CLIENT_OUTPUT |
      DslPermission.CAN_READ_CONTINUATION |
      DslPermission.CAN_SELECT_CARRIER
  } else {
    permissions |=
      DslPermission.CAN_CAPTURE_WIRE |
      DslPermission.CAN_READ_NATIVE |
      (direction === Direction.DECODE_REQUEST ? DslPermission.CAN_SELECT_CARRIER : 0)
  }
  return permissions
}

function getDirectionCoreTypes(direction: Direction): {
  readonly input?: string
  readonly output?: string
} {
  switch (direction) {
    case Direction.DECODE_REQUEST:
      return { output: 'Request' }
    case Direction.ENCODE_REQUEST:
      return { input: 'Request' }
    case Direction.DECODE_RESPONSE:
      return { output: 'Response' }
    case Direction.ENCODE_RESPONSE:
      return { input: 'Response' }
    case Direction.DECODE_EVENT:
    case Direction.DECODE_CLIENT_EVENT:
      return { output: 'Event' }
    case Direction.ENCODE_EVENT:
    case Direction.ENCODE_UPSTREAM_EVENT:
      return { input: 'Event' }
    default:
      return {}
  }
}

function makeStateSlotMetaMap(
  stateDecls: Readonly<Record<string, ProtocolStateSlotDeclaration>> | undefined,
): Map<string, ExpressionBindingMeta> {
  const map = new Map<string, ExpressionBindingMeta>()
  if (!stateDecls) {
    return map
  }
  sortStrings(Object.keys(stateDecls)).forEach((name, slot) => {
    const decl = stateDecls[name]
    map.set(name, {
      slot,
      result:
        decl?.schema.type === 'boolean' ||
        decl?.schema.type === 'integer' ||
        decl?.schema.type === 'string' ||
        decl?.schema.type === 'object' ||
        decl?.schema.type === 'array'
          ? decl.schema.type
          : 'any',
      schema: decl?.schema,
      coreType: undefined,
      origin: EMPTY_REGION_ORIGIN,
      reads: { walk: 0, isWhole: false },
    })
  })
  return map
}

function makeIndexMetaMap(
  indexDecls: Readonly<Record<string, ProtocolIndexDeclaration>> | undefined,
): Map<string, number> {
  const map = new Map<string, number>()
  if (!indexDecls) {
    return map
  }
  sortStrings(Object.keys(indexDecls)).forEach((name, slot) => {
    map.set(name, slot)
  })
  return map
}

/** Safely compile a direction expression to a {@link VmProgram}, honoring full DSL 3 permissions. */
export function compileMappingExpressionToVm(
  compiler: DslCompiler,
  expr: DslExpression | JsonValue,
  path: string,
  scopeOverrides: Parameters<typeof createCompilerScope>[0] = {},
): VmProgram {
  const compiled = compileMappingExpressionNode(compiler, expr, path, scopeOverrides)
  return lowerCompiledExprToVmProgram(compiled)
}

function compileMappingExpressionNode(
  compiler: DslCompiler,
  expr: DslExpression | JsonValue,
  path: string,
  scopeOverrides: Parameters<typeof createCompilerScope>[0] = {},
): CompiledExprNode {
  const scope = createCompilerScope({
    hasInputScope: true,
    ...scopeOverrides,
  })
  return compiler.compile(expr, path, scope, INITIAL_COMPILE_DEPTH)
}

function compileDirectionStateSlots(
  stateDecls: Readonly<Record<string, ProtocolStateSlotDeclaration>> | undefined,
  compiler: DslCompiler,
  basePath: string,
  baseScopeOverrides: Parameters<typeof createCompilerScope>[0],
): CompiledStateSlot[] {
  if (!stateDecls) return []
  const stateSlots: CompiledStateSlot[] = []
  sortStrings(Object.keys(stateDecls)).forEach((name, slot) => {
    const slotDecl = stateDecls[name]
    if (!slotDecl) return
    const initial =
      slotDecl.initial === undefined
        ? ABSENT_VALUE
        : parseRawJsonValue(JSON.stringify(slotDecl.initial))
    const updateProgram = compileMappingExpressionToVm(
      compiler,
      slotDecl.update,
      `${basePath}/state/${name}/update`,
      baseScopeOverrides,
    )
    stateSlots.push({ name, slot, schema: slotDecl.schema, initial, updateProgram })
  })
  return stateSlots
}

function compileDirectionIndexes(
  indexDecls: Readonly<Record<string, ProtocolIndexDeclaration>> | undefined,
): CompiledIndexSpec[] {
  if (!indexDecls) return []
  const indexes: CompiledIndexSpec[] = []
  sortStrings(Object.keys(indexDecls)).forEach((name, slot) => {
    const indexDecl = indexDecls[name]
    if (!indexDecl) return
    indexes.push({
      name,
      slot,
      keyMode: indexDecl.keyMode ?? DEFAULT_INDEX_KEY_MODE,
      policy: indexDecl.policy ?? DEFAULT_INDEX_POLICY,
      schema: indexDecl.schema,
      shouldRetainSource: indexDecl.retainSource ?? false,
    })
  })
  return indexes
}

function compileDirectionEffects(
  effects: ProtocolDirectionMapping['effects'],
  compiler: DslCompiler,
  basePath: string,
  baseScopeOverrides: Parameters<typeof createCompilerScope>[0],
): CompiledSemanticEffect[] {
  return (effects ?? []).map((effect, effectIndex) => ({
    id: effect.id,
    kind: effect.kind,
    path: effect.path,
    target: effect.target,
    reason: typeof effect.reason === 'string' ? effect.reason : undefined,
    whenProgram: effect.when
      ? compileMappingExpressionToVm(
          compiler,
          effect.when,
          `${basePath}/effects/${effectIndex}/when`,
          baseScopeOverrides,
        )
      : undefined,
    scope: effect.scope,
    defaultValue: effect.defaultValue,
    diagnosticCode: effect.diagnostic?.code,
    diagnosticStage: effect.diagnostic?.stage,
  }))
}

/** Compile a single {@link ProtocolDirectionMapping} into an executable {@link CompiledDirection}. */
export function compileDirectionMapping(
  direction: Direction,
  decl: ProtocolDirectionMapping,
  contracts: Readonly<Record<string, CompiledWireContract>>,
  packageCapabilities: CapabilitySet,
  compiler: DslCompiler,
  _limits: Limits,
  basePath = `/mapping/directions/${direction}`,
): CompiledDirection {
  const contract = contracts[decl.document]
  if (contract === undefined) {
    throw makePackageError(
      IssueCode.INVALID_INPUT,
      `${basePath}/document`,
      `missing document "${decl.document}"`,
      direction,
    )
  }
  const finalContract = decl.finalDocument ? contracts[decl.finalDocument] : undefined
  if (decl.finalDocument && finalContract === undefined) {
    throw makePackageError(
      IssueCode.INVALID_INPUT,
      `${basePath}/finalDocument`,
      `missing document "${decl.finalDocument}"`,
      direction,
    )
  }

  const coreTypes = getDirectionCoreTypes(direction)
  const wireSchema = contract.document.schema
  const inputSchema = isDecodeDirection(direction) ? wireSchema : undefined
  const permissions = getDirectionPermissions(direction)
  const rootRegionOrigin = {
    kind: isDecodeDirection(direction) ? DSL_REGION.WIRE : DSL_REGION.CORE,
    walk: 0,
    path: '',
    isWhole: true,
    isEntry: false,
  }
  const regions = createEmptyRegionScope()
  regions.input = rootRegionOrigin
  regions.root = rootRegionOrigin

  const baseScopeOverrides: Parameters<typeof createCompilerScope>[0] = {
    regions,
    permissions,
    input: inputSchema,
    root: inputSchema,
    coreInput: coreTypes.input,
    coreRoot: coreTypes.input,
    stateSlots: makeStateSlotMetaMap(decl.state),
    streamIndexes: makeIndexMetaMap(decl.indexes),
    outputNamespaces:
      finalContract?.stream?.namespaceSlots ??
      contract.stream?.namespaceSlots ??
      new Map<string, number>(),
  }
  const nativeFrameScopeOverrides: Parameters<typeof createCompilerScope>[0] = {
    ...baseScopeOverrides,
    permissions: permissions | DslPermission.CAN_READ_NATIVE_FRAME,
  }

  const compileOptional = (
    expr: DslExpression | undefined,
    suffix: string,
    scopeOverrides = baseScopeOverrides,
  ): VmProgram | undefined =>
    expr
      ? compileMappingExpressionToVm(compiler, expr, `${basePath}/${suffix}`, scopeOverrides)
      : undefined

  return {
    direction,
    documentName: decl.document,
    finalDocumentName: decl.finalDocument,
    contract,
    finalContract,
    capabilities: decl.capabilities ? { ...decl.capabilities } : { ...packageCapabilities },
    program: compileMappingExpressionToVm(
      compiler,
      decl.program,
      `${basePath}/program`,
      baseScopeOverrides,
    ),
    stateSlots: compileDirectionStateSlots(decl.state, compiler, basePath, baseScopeOverrides),
    indexes: compileDirectionIndexes(decl.indexes),
    finalizeProgram: compileOptional(decl.finalize, 'finalize'),
    observeProgram: compileOptional(decl.observe, 'observe', nativeFrameScopeOverrides),
    failureObservationProgram: compileOptional(
      decl.failureObservation,
      'failureObservation',
      nativeFrameScopeOverrides,
    ),
    nativeWhenProgram: compileOptional(decl.nativeWhen, 'nativeWhen', nativeFrameScopeOverrides),
    finalCheckProgram: compileOptional(decl.finalCheck, 'finalCheck'),
    effects: compileDirectionEffects(decl.effects, compiler, basePath, baseScopeOverrides),
    isEventBatch: decl.eventBatch ?? false,
    shouldDeferEvents: decl.deferEvents ?? false,
    isFrameBatch: decl.frameBatch ?? false,
    isNativeReplayEnabled: decl.nativeReplay ?? false,
  }
}

/** Compile model discovery programs for all `models` operations. */
export function compileModelOperationPrograms(
  spec: ProtocolSpec,
  mapping: ProtocolMapping,
  contracts: Readonly<Record<string, CompiledWireContract>>,
  compiler: DslCompiler,
): Record<string, CompiledModelPrograms> {
  const result: Record<string, CompiledModelPrograms> = {}
  for (const name of sortStrings(Object.keys(spec.operations ?? {}))) {
    const op = spec.operations?.[name]
    if (op?.kind !== 'models') continue
    const opMapping = mapping.operations?.[name]
    const providerContract = op.response ? contracts[op.response] : undefined
    const clientContract = op.models?.clientDocument
      ? contracts[op.models.clientDocument]
      : providerContract
    const decodeProgram = opMapping?.decodeModels
      ? compileMappingExpressionToVm(
          compiler,
          opMapping.decodeModels,
          `/mapping/operations/${name}/decodeModels`,
          { input: providerContract?.document.schema, root: providerContract?.document.schema },
        )
      : undefined
    const encodeProgram = opMapping?.encodeModels
      ? compileMappingExpressionToVm(
          compiler,
          opMapping.encodeModels,
          `/mapping/operations/${name}/encodeModels`,
          { input: MODEL_PAGE_SCHEMA, root: MODEL_PAGE_SCHEMA },
        )
      : undefined
    result[name] = {
      operation: name,
      decodeProgram,
      encodeProgram,
      providerContract,
      clientContract,
    }
  }
  return result
}

/** Compile token counting bundles for all `count_tokens` operations. */
export function compileTokenCountBundles(
  spec: ProtocolSpec,
  mapping: ProtocolMapping,
  contracts: Readonly<Record<string, CompiledWireContract>>,
  packageCapabilities: CapabilitySet,
  compiler: DslCompiler,
  limits: Limits,
): Record<string, CompiledTokenCountBundle> {
  const result: Record<string, CompiledTokenCountBundle> = {}
  for (const name of sortStrings(Object.keys(spec.operations ?? {}))) {
    const op = spec.operations?.[name]
    if (op?.kind !== 'count_tokens') continue
    const countMapping: ProtocolTokenCountMapping | undefined =
      mapping.operations?.[name]?.countTokens
    if (!countMapping) continue
    const responseContract = op.response ? contracts[op.response] : undefined
    if (!responseContract) continue
    const requestDirections: Partial<Record<Direction, CompiledDirection>> = {}
    for (const direction of [Direction.DECODE_REQUEST, Direction.ENCODE_REQUEST]) {
      const directionDecl = countMapping.request[direction]
      if (directionDecl) {
        requestDirections[direction] = compileDirectionMapping(
          direction,
          directionDecl,
          contracts,
          packageCapabilities,
          compiler,
          limits,
          `/mapping/operations/${name}/countTokens/request/${direction}`,
        )
      }
    }
    const decodeProgram = compileMappingExpressionToVm(
      compiler,
      countMapping.decodeResponse,
      `/mapping/operations/${name}/countTokens/decodeResponse`,
      { input: responseContract.document.schema, root: responseContract.document.schema },
    )
    const encodeProgram = compileMappingExpressionToVm(
      compiler,
      countMapping.encodeResponse,
      `/mapping/operations/${name}/countTokens/encodeResponse`,
      { input: TOKEN_COUNT_SCHEMA, root: TOKEN_COUNT_SCHEMA },
    )
    result[name] = {
      operation: name,
      responseContract,
      requestDirections,
      decodeProgram,
      encodeProgram,
    }
  }
  return result
}

/** Compile `mapping.headerControls`. */
export function compileHeaderControls(
  mapping: ProtocolMapping,
  compiler: DslCompiler,
): CompiledHeaderControls | undefined {
  const decl = mapping.headerControls
  if (!decl) return undefined
  const properties: Record<string, ValueSchema> = {}
  for (const header of decl.headers) {
    properties[header] = { type: 'array', items: { type: 'string' } }
  }
  const inputSchema: ValueSchema = { type: 'object', properties }
  const program = compileMappingExpressionToVm(
    compiler,
    decl.program,
    '/mapping/headerControls/program',
    { input: inputSchema, root: inputSchema },
  )
  return { headers: [...decl.headers], program }
}

/** Compile `mapping.agent`. */
export function compileAgentBundle(
  mapping: ProtocolMapping,
  compiler: DslCompiler,
): CompiledAgentBundle | undefined {
  const agent = mapping.agent
  if (!agent) return undefined
  const parametersProgram = compileMappingExpressionToVm(
    compiler,
    agent.parameters,
    '/mapping/agent/parameters',
  )
  const clientOutputPrograms: Array<{ field: string; program: VmProgram }> = []
  if (agent.clientOutput) {
    for (const field of sortStrings(Object.keys(agent.clientOutput))) {
      const expr = agent.clientOutput[field]
      if (expr !== undefined) {
        clientOutputPrograms.push({
          field,
          program: compileMappingExpressionToVm(
            compiler,
            expr,
            `/mapping/agent/clientOutput/${field}`,
          ),
        })
      }
    }
  }
  return {
    thinkingEfforts: [...agent.thinkingEfforts],
    toolResults: agent.toolResults,
    parametersProgram,
    clientOutputPrograms,
    samples: agent.samples,
  }
}

function unwrapContinuationProgram(entry: unknown): DslExpression | JsonValue | undefined {
  if (!entry) return undefined
  if (typeof entry === 'object' && 'program' in entry && entry.program) {
    return entry.program as DslExpression | JsonValue
  }
  return entry as DslExpression | JsonValue
}

/** Compile `mapping.continuation`. */
export function compileContinuationBundle(
  mapping: ProtocolMapping,
  compiler: DslCompiler,
): CompiledContinuationBundle | undefined {
  const continuation = mapping.continuation
  if (!continuation) return undefined
  const extractRegions = createEmptyRegionScope()
  extractRegions.input = { kind: DSL_REGION.WIRE, walk: 0, path: '', isWhole: true, isEntry: false }
  extractRegions.root = extractRegions.input
  const encodeRegions = createEmptyRegionScope()
  encodeRegions.input = { kind: DSL_REGION.CORE, walk: 0, path: '', isWhole: true, isEntry: false }
  encodeRegions.root = encodeRegions.input
  const encodeResponseExpr = unwrapContinuationProgram(continuation.encode_response)
  const encodeEventExpr = unwrapContinuationProgram(continuation.encode_event)
  return {
    extractProgram: continuation.extract
      ? compileMappingExpressionToVm(
          compiler,
          continuation.extract,
          '/mapping/continuation/extract',
          {
            regions: extractRegions,
            permissions:
              DslPermission.CAN_CAPTURE_WIRE |
              DslPermission.CAN_READ_NATIVE |
              DslPermission.CAN_READ_RUNTIME,
          },
        )
      : undefined,
    encodeResponseProgram: encodeResponseExpr
      ? compileMappingExpressionToVm(
          compiler,
          encodeResponseExpr,
          '/mapping/continuation/encode_response',
          {
            regions: encodeRegions,
            permissions:
              DslPermission.CAN_READ_CONTINUATION |
              DslPermission.CAN_READ_NATIVE |
              DslPermission.CAN_READ_RUNTIME,
          },
        )
      : undefined,
    encodeEventProgram: encodeEventExpr
      ? compileMappingExpressionToVm(
          compiler,
          encodeEventExpr,
          '/mapping/continuation/encode_event',
          {
            regions: encodeRegions,
            permissions:
              DslPermission.CAN_READ_CONTINUATION |
              DslPermission.CAN_READ_NATIVE |
              DslPermission.CAN_READ_RUNTIME |
              DslPermission.CAN_READ_ENCODING_STATE,
          },
        )
      : undefined,
  }
}

function createConversionRuleFromDefault(
  defaultRule: ProtocolConversionDefault,
  action: ConversionAction,
  payload: unknown,
  phase: ConversionPhase = defaultRule.phase,
): ConversionRule {
  return {
    id: defaultRule.id,
    order: defaultRule.order,
    enabled: defaultRule.enabled,
    phase,
    match: defaultRule.match ?? {},
    action,
    value: parseRawJsonValue(JSON.stringify(payload)),
  }
}

function unwrapRawExpressionMap(
  expressions: Readonly<Record<string, JsonValue | DslExpression>>,
): Record<string, unknown> {
  const unwrapped: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(expressions)) {
    unwrapped[key] =
      value !== undefined && 'raw' in value && typeof value.raw === 'string'
        ? (JSON.parse(value.raw) as unknown)
        : value
  }
  return unwrapped
}

/** Convert `mapping.conversionDefaults` into executable {@link ConversionRule} objects. */
export function buildConversionRulesFromDefaults(
  defaults: readonly ProtocolConversionDefault[] | undefined,
  targetIdentity: Identity,
  mappingHash: string,
  limits: Limits,
  expressions: Readonly<Record<string, JsonValue | DslExpression>> | undefined,
  modelPolicy: ProtocolModelPolicy | undefined,
): ConversionRule[] {
  if (!defaults || defaults.length === 0) {
    return []
  }
  const rules: ConversionRule[] = []
  for (const defaultRule of defaults) {
    if (defaultRule.sourcePrelude) {
      rules.push(
        createConversionRuleFromDefault(
          defaultRule,
          ConversionAction.SOURCE_PRELUDE,
          defaultRule.sourcePrelude,
        ),
      )
    } else if (defaultRule.prelude) {
      rules.push(
        createConversionRuleFromDefault(
          defaultRule,
          ConversionAction.EVENT_PRELUDE,
          defaultRule.prelude,
        ),
      )
    } else if (defaultRule.streamDisposition) {
      rules.push(
        createConversionRuleFromDefault(
          defaultRule,
          ConversionAction.STREAM_DISPOSITION,
          defaultRule.streamDisposition,
        ),
      )
    } else if (defaultRule.recovery) {
      rules.push(
        createConversionRuleFromDefault(
          defaultRule,
          ConversionAction.CONTINUATION_RECOVERY,
          defaultRule.recovery,
        ),
      )
    } else if (defaultRule.control) {
      rules.push(
        createConversionRuleFromDefault(
          defaultRule,
          ConversionAction.CONTROL_EVENT,
          defaultRule.control,
        ),
      )
    } else if (defaultRule.auxiliary) {
      rules.push(
        createConversionRuleFromDefault(
          defaultRule,
          ConversionAction.AUXILIARY_EVENT,
          defaultRule.auxiliary,
        ),
      )
    } else if (defaultRule.use === 'model_policy' && modelPolicy) {
      rules.push(
        createConversionRuleFromDefault(
          defaultRule,
          ConversionAction.MODEL_CONTROLS,
          { coreVersion: PROTOCOL_CORE_VERSION, target: targetIdentity, policy: modelPolicy },
          ConversionPhase.REQUEST,
        ),
      )
    } else if (defaultRule.use === 'request_projection') {
      rules.push(
        createConversionRuleFromDefault(
          defaultRule,
          ConversionAction.REQUEST_PROJECTION,
          { core: {} },
          ConversionPhase.REQUEST,
        ),
      )
    } else if (defaultRule.steps && defaultRule.steps.length > 0) {
      rules.push(
        createConversionRuleFromDefault(defaultRule, ConversionAction.CORE_CONTROLS, {
          coreVersion: PROTOCOL_CORE_VERSION,
          target: targetIdentity,
          mappingHash,
          limits,
          phase: defaultRule.phase,
          steps: defaultRule.steps,
          expressions: expressions ? unwrapRawExpressionMap(expressions) : undefined,
          collection: defaultRule.collection,
          frameUsage: defaultRule.frameUsage,
        }),
      )
    }
  }
  return rules
}

/** Prepare locally authored Agent tool result nodes recursively. */
export function prepareAgentToolResults(
  nodes: readonly CoreNode[],
  agentSource: Identity,
  toolResultsKind: 'json' | 'text',
): CoreNode[] {
  return nodes.map((node) => {
    let nextNode: CoreNode = { ...node }
    if (
      node.kind === NodeKind.TOOL_RESULT &&
      node.source !== undefined &&
      node.source.protocol.definitionId === agentSource.definitionId &&
      node.source.protocol.family === agentSource.family
    ) {
      if (!node.payload || !isObjectValue(node.payload) || node.native !== undefined) {
        throw makePackageError(
          IssueCode.INVALID_INPUT,
          '/agent/toolResults',
          'locally authored Agent results require a JSON object and no native snapshot',
        )
      }
      if (toolResultsKind === 'text') {
        nextNode = { ...nextNode, payload: encodeStringValue(node.payload.raw) }
      }
    }
    if (node.children && node.children.length > 0) {
      nextNode = {
        ...nextNode,
        children: prepareAgentToolResults(node.children, agentSource, toolResultsKind),
      }
    }
    return nextNode
  })
}
