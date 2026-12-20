/**
 * Normalized inclusive-input 4-bucket `CoreUsage` merging, Go-compatible JSON
 * encoding/decoding, and all 9 arithmetic invariants from `Elysia-Api`.
 */

import {
  compareUtf8Bytes,
  encodeGoCanonicalString,
  escapeJsonPointerToken,
  INT64_MAX,
  isArrayValue,
  isNullValue,
  isObjectValue,
  type JsonValue,
  readJsonArray,
  readJsonObject,
  sortObjectKeysUtf8,
} from '../value/index.ts'
import { createStreamError, IssueCode } from './diagnostics.ts'
import { type CoreUsage, CounterOrigin, type UsageCounter } from './types.ts'
import {
  assertAllowedKeys,
  isJsonStringEqual,
  isNonNullJsonValue,
  isPresentJsonValue,
  joinJsonFields,
  pushOptionalEncoded,
  pushOptionalValue,
  type RawJsonField,
  readNonNegativeInt64,
  readStrictInt64,
  readStrictObject,
  tryDecodeString,
} from './value-codec.ts'

const USAGE_ATTRIBUTION_PATH = '/usage/attribution'
const CACHE_BILLING_PATH = '/usage/cacheBilling'
const EXECUTION_SPEED_PATH = '/usage/executionSpeed'
const EXECUTION_USAGE_PATH = '/usage/executions'
const CACHE_ALLOCATION_BASIS = 'cache-allocation'
const CACHE_CREATION_30M_KEY = 'cache_creation.30m_tokens'
const CACHE_CREATION_12H_KEY = 'cache_creation.12h_tokens'
const CACHE_RETENTION_BUCKET_COUNT = 2
const EXECUTION_COUNTER_FIELD_COUNT = 2
const UNCACHED_INPUT_KEY = 'uncached_input_tokens'
const REASONING_OUTPUT_KEY = 'output.reasoning_tokens'
const TOOL_USE_PROMPT_KEY = 'toolUsePromptTokenCount'
const IMAGE_USAGE_PREFIX = 'tools.image_generation.'
const MODALITY_TOKEN_SUFFIX = '_tokens'
const EXECUTION_RELATION_INCLUDED = 'included'
const ATTRIBUTION_GROUP_ITEMS = 'items'
const ATTRIBUTION_GROUP_REQUEST_FIELDS = 'requestFields'
const ATTRIBUTION_CONTENT_FIELD = 'content'
const ACCOUNTING_NEGATIVE_REASON = 'accounting value must be a nonnegative int64'

const VALID_COUNTER_ORIGINS = new Set<string>(Object.values(CounterOrigin))
const VALID_EXECUTION_SPEEDS = new Set(['standard', 'fast'])
const VALID_EXECUTION_PURPOSES = new Set([
  'sampling',
  'context-compaction',
  'advisor',
  'fallback-result',
])
const VALID_EXECUTION_RELATIONS = new Set([EXECUTION_RELATION_INCLUDED, 'excluded', 'unknown'])
const VALID_EXECUTION_RETENTIONS = new Set(['5m', '1h'])
const EXECUTION_ENTRY_FIELDS = new Set([
  'purpose',
  'model',
  'topLevelRelation',
  'input',
  'output',
  'cacheRead',
  'cacheCreation',
  'cacheCreationByRetention',
])
const EXECUTION_COUNTER_NAMES = ['input', 'output', 'cacheRead', 'cacheCreation'] as const
const EXECUTION_CACHE_NAMES = ['cacheRead', 'cacheCreation'] as const
const ATTRIBUTION_COUNTER_NAMES = new Set(['input', 'output', 'cacheRead', 'cacheCreation'])
const BILLING_INT_FIELDS = new Set(['billed', 'observed', 'policyRevision'])
const BILLING_STRING_FIELDS = new Set(['ruleId', 'basis'])
const BILLING_REQUIRED_FIELDS = ['basis', 'billed', 'observed', 'policyRevision', 'ruleId'] as const
const IMAGE_TOTAL_CHECKS = [
  ['input_tokens', 'input.image_tokens', 'input.text_tokens'],
  ['output_tokens', 'output.image_tokens', 'output.text_tokens'],
  ['total_tokens', 'input_tokens', 'output_tokens'],
] as const

type ModalityBucket = 'input' | 'output' | 'cache' | 'tool_input'

const MODALITY_BUCKETS: ReadonlySet<string> = new Set<ModalityBucket>([
  'input',
  'output',
  'cache',
  'tool_input',
])
const MODALITY_NAMES = new Set([
  'text_tokens',
  'image_tokens',
  'audio_tokens',
  'video_tokens',
  'document_tokens',
])

const USAGE_COUNTER_FIELDS = ['input', 'output', 'total', 'cacheRead', 'cacheCreation'] as const
const USAGE_OBJECT_KEYS = new Set([
  'executionSpeed',
  'executions',
  'attribution',
  'cacheBilling',
  ...USAGE_COUNTER_FIELDS,
  'details',
])
const COUNTER_OBJECT_KEYS = new Set(['count', 'origin'])

/** Clone a {@link CoreUsage} snapshot without aliasing any counter or detail map. */
export function cloneUsage(usage: CoreUsage | undefined): CoreUsage | undefined {
  if (usage === undefined) {
    return undefined
  }
  const cloned: CoreUsage = {}
  if (usage.executionSpeed !== undefined) cloned.executionSpeed = usage.executionSpeed
  if (usage.executions !== undefined) cloned.executions = usage.executions
  if (usage.attribution !== undefined) cloned.attribution = usage.attribution
  if (usage.cacheBilling !== undefined) cloned.cacheBilling = usage.cacheBilling
  for (const counterField of USAGE_COUNTER_FIELDS) {
    const counter = usage[counterField]
    if (counter !== undefined) {
      cloned[counterField] = { ...counter }
    }
  }
  if (usage.details !== undefined) {
    const details: Record<string, UsageCounter> = {}
    for (const key of Object.keys(usage.details)) {
      const counter = usage.details[key]
      if (counter !== undefined) {
        details[key] = { ...counter }
      }
    }
    cloned.details = details
  }
  return cloned
}

/**
 * Merge two {@link CoreUsage} snapshots without mutating either input.
 * Observed zero is never treated as absent; placeholders never overwrite real counts;
 * inferred totals never replace observed totals.
 */
export function mergeUsage(
  current: CoreUsage | undefined,
  update: CoreUsage | undefined,
): CoreUsage | undefined {
  if (current === undefined && update === undefined) {
    return undefined
  }
  const merged: CoreUsage = {}
  for (const source of [current, update]) {
    if (source === undefined) {
      continue
    }
    if (isPresentJsonValue(source.executionSpeed)) merged.executionSpeed = source.executionSpeed
    if (isPresentJsonValue(source.executions)) merged.executions = source.executions
    if (isPresentJsonValue(source.attribution)) merged.attribution = source.attribution
    if (isPresentJsonValue(source.cacheBilling)) merged.cacheBilling = source.cacheBilling
    merged.input = mergeCounter(merged.input, source.input)
    merged.output = mergeCounter(merged.output, source.output)
    merged.cacheRead = mergeCounter(merged.cacheRead, source.cacheRead)
    merged.cacheCreation = mergeCounter(merged.cacheCreation, source.cacheCreation)
    merged.total = mergeCounter(merged.total, source.total)
    mergeDetailCounters(merged, source.details)
  }
  reconcileMergedTotal(merged)
  return merged
}

function mergeCounter(
  target: UsageCounter | undefined,
  update: UsageCounter | undefined,
): UsageCounter | undefined {
  if (update === undefined) {
    return target
  }
  if (
    target !== undefined &&
    ((update.origin === CounterOrigin.PLACEHOLDER && target.origin !== CounterOrigin.PLACEHOLDER) ||
      (target.origin === CounterOrigin.OBSERVED && update.origin === CounterOrigin.INFERRED))
  ) {
    return target
  }
  return { count: update.count, origin: update.origin }
}

function mergeDetailCounters(
  merged: CoreUsage,
  incoming: Record<string, UsageCounter> | undefined,
): void {
  if (incoming === undefined) {
    return
  }
  const keys = Object.keys(incoming)
  if (keys.length === 0) {
    return
  }
  if (merged.details === undefined) {
    merged.details = {}
  }
  for (const key of keys) {
    const counter = incoming[key]
    if (counter === undefined) {
      continue
    }
    const previous = merged.details[key]
    if (
      previous === undefined ||
      previous.origin !== CounterOrigin.OBSERVED ||
      counter.origin === CounterOrigin.OBSERVED
    ) {
      merged.details[key] = { count: counter.count, origin: counter.origin }
    }
  }
}

function reconcileMergedTotal(merged: CoreUsage): void {
  if (
    merged.total !== undefined &&
    merged.total.origin !== CounterOrigin.INFERRED &&
    merged.total.origin !== CounterOrigin.PLACEHOLDER
  ) {
    return
  }
  merged.total = undefined
  if (
    merged.input !== undefined &&
    merged.output !== undefined &&
    merged.input.count <= INT64_MAX - merged.output.count
  ) {
    const origin =
      merged.input.origin === CounterOrigin.PLACEHOLDER ||
      merged.output.origin === CounterOrigin.PLACEHOLDER
        ? CounterOrigin.PLACEHOLDER
        : CounterOrigin.INFERRED
    merged.total = { count: merged.input.count + merged.output.count, origin }
  }
}

/**
 * Parse a `details` key into its modality bucket and uppercase modality name.
 * Returns `null` when the key is not a recognized modality detail.
 */
export function parseModalityUsageDetail(
  name: string,
): { bucket: ModalityBucket; modality: string } | null {
  const dotIndex = name.indexOf('.')
  if (dotIndex < 0) {
    return null
  }
  const bucket = name.slice(0, dotIndex)
  const suffix = name.slice(dotIndex + 1)
  if (!MODALITY_BUCKETS.has(bucket) || !MODALITY_NAMES.has(suffix)) {
    return null
  }
  return {
    bucket: bucket as ModalityBucket,
    modality: suffix.slice(0, -MODALITY_TOKEN_SUFFIX.length).toUpperCase(),
  }
}

/**
 * Validate all 9 `Elysia-Api` usage arithmetic invariants:
 * 1. `executionSpeed`
 * 2. `executions` (entries, observed counters, retention, parent bounds)
 * 3. modality `<bucket>.<modality>_tokens`
 * 4. `cache_creation.{30m,12h}_tokens` retention & inclusive input bound
 * 5. `attribution` canonical buckets & content subtotals
 * 6. `cacheBilling` canonical allocation disclosure
 * 7. `uncached_input_tokens` exact reconciliation
 * 8. `output.reasoning_tokens` <= `output`
 * 9. `tools.image_generation.*` component & total bounds
 */
export function validateUsageArithmetic(usage: CoreUsage | undefined): void {
  if (usage === undefined) {
    return
  }
  validateExecutionUsage(usage)
  validateModalityUsage(usage)
  validateCacheWriteRetention(usage)
  validateAttributionField(usage.attribution)
  validateCacheBillingField(usage.cacheBilling)
  validateUncachedInput(usage)
  validateReasoningOutput(usage)
  validateToolUsageArithmetic(usage)
}

function validateExecutionUsage(usage: CoreUsage): void {
  validateExecutionSpeed(usage.executionSpeed)
  if (!isNonNullJsonValue(usage.executions)) {
    return
  }
  if (!isArrayValue(usage.executions)) {
    throw createStreamError(
      IssueCode.INVALID_INPUT,
      EXECUTION_USAGE_PATH,
      'execution usage must be an ordered snapshot array or null',
    )
  }
  const remaining = new Map<string, bigint>()
  if (usage.input !== undefined) remaining.set('input', usage.input.count)
  if (usage.output !== undefined) remaining.set('output', usage.output.count)
  if (usage.cacheRead !== undefined) remaining.set('cacheRead', usage.cacheRead.count)
  if (usage.cacheCreation !== undefined) remaining.set('cacheCreation', usage.cacheCreation.count)

  const entries = readJsonArray(usage.executions)
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry === undefined) {
      continue
    }
    const path = `${EXECUTION_USAGE_PATH}/${index}`
    const { relation, counts } = readExecutionEntry(entry, path)
    if (relation !== EXECUTION_RELATION_INCLUDED) {
      continue
    }
    for (const name of EXECUTION_COUNTER_NAMES) {
      const count = counts[name]
      const total = remaining.get(name)
      if (total !== undefined) {
        if (count > total) {
          throw createStreamError(
            IssueCode.INVALID_INPUT,
            `${path}/${name}`,
            'included executions exceed the corresponding parent count',
          )
        }
        remaining.set(name, total - count)
      }
    }
  }
}

function validateExecutionSpeed(speed: JsonValue | undefined): void {
  if (!isNonNullJsonValue(speed)) {
    return
  }
  const speedText = tryDecodeString(speed)
  if (speedText !== null && VALID_EXECUTION_SPEEDS.has(speedText)) {
    return
  }
  throw createStreamError(
    IssueCode.INVALID_INPUT,
    EXECUTION_SPEED_PATH,
    'execution speed must be standard, fast or null',
  )
}

function readExecutionEntry(
  value: JsonValue,
  path: string,
): { relation: string; counts: Record<(typeof EXECUTION_COUNTER_NAMES)[number], bigint> } {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, EXECUTION_ENTRY_FIELDS, path, 'unknown execution usage field')
  const purpose = tryDecodeString(fields.purpose)
  if (purpose === null || !VALID_EXECUTION_PURPOSES.has(purpose)) {
    throw createStreamError(IssueCode.INVALID_INPUT, `${path}/purpose`, 'unknown execution purpose')
  }
  const relation = tryDecodeString(fields.topLevelRelation)
  if (relation === null || !VALID_EXECUTION_RELATIONS.has(relation)) {
    throw createStreamError(
      IssueCode.INVALID_INPUT,
      `${path}/topLevelRelation`,
      'execution relationship must be included, excluded or unknown',
    )
  }
  if (isNonNullJsonValue(fields.model)) {
    const model = tryDecodeString(fields.model)
    if (model === null || model === '') {
      throw createStreamError(
        IssueCode.INVALID_INPUT,
        `${path}/model`,
        'execution model must be a reported nonempty string or null',
      )
    }
  }
  const counts: Record<(typeof EXECUTION_COUNTER_NAMES)[number], bigint> = {
    input: readObservedExecutionCounter(fields.input, `${path}/input`),
    output: readObservedExecutionCounter(fields.output, `${path}/output`),
    cacheRead: readObservedExecutionCounter(fields.cacheRead, `${path}/cacheRead`),
    cacheCreation: readObservedExecutionCounter(fields.cacheCreation, `${path}/cacheCreation`),
  }
  let remainingInput = counts.input
  for (const cacheName of EXECUTION_CACHE_NAMES) {
    if (counts[cacheName] > remainingInput) {
      throw createStreamError(
        IssueCode.INVALID_INPUT,
        `${path}/${cacheName}`,
        'execution cache counts exceed inclusive input',
      )
    }
    remainingInput -= counts[cacheName]
  }
  validateExecutionRetention(
    fields.cacheCreationByRetention,
    counts.cacheCreation,
    `${path}/cacheCreationByRetention`,
  )
  return { relation, counts }
}

function readObservedExecutionCounter(value: JsonValue | undefined, path: string): bigint {
  if (!isPresentJsonValue(value)) {
    throw createStreamError(
      IssueCode.INVALID_INPUT,
      path,
      'execution counter requires only count and observed origin',
    )
  }
  const fields = readStrictObject(value, path)
  const keys = Object.keys(fields)
  if (
    keys.length !== EXECUTION_COUNTER_FIELD_COUNT ||
    fields.count === undefined ||
    !isJsonStringEqual(fields.origin, CounterOrigin.OBSERVED)
  ) {
    throw createStreamError(
      IssueCode.INVALID_INPUT,
      path,
      'execution counter requires only count and observed origin',
    )
  }
  return readNonNegativeInt64(fields.count, `${path}/count`, ACCOUNTING_NEGATIVE_REASON)
}

function validateExecutionRetention(
  value: JsonValue | undefined,
  total: bigint,
  path: string,
): void {
  if (!isNonNullJsonValue(value)) {
    return
  }
  const fields = readStrictObject(value, path)
  const keys = sortObjectKeysUtf8(fields)
  let remaining = total
  for (const key of keys) {
    if (!VALID_EXECUTION_RETENTIONS.has(key)) {
      throw createStreamError(
        IssueCode.INVALID_INPUT,
        `${path}/${escapeJsonPointerToken(key)}`,
        'unknown execution cache retention',
      )
    }
    const count = readObservedExecutionCounter(fields[key], `${path}/${key}`)
    if (count > remaining) {
      throw createStreamError(
        IssueCode.INVALID_INPUT,
        `${path}/${key}`,
        'execution cache retention exceeds cache creation',
      )
    }
    remaining -= count
  }
  if (keys.length === CACHE_RETENTION_BUCKET_COUNT && remaining !== 0n) {
    throw createStreamError(
      IssueCode.INVALID_INPUT,
      path,
      'complete retention breakdown must equal cache creation',
    )
  }
}

function validateModalityUsage(usage: CoreUsage): void {
  const details = usage.details
  if (details === undefined) {
    return
  }
  const remaining: Record<ModalityBucket, bigint> = {
    input: usage.input?.count ?? INT64_MAX,
    output: usage.output?.count ?? INT64_MAX,
    cache: usage.cacheRead?.count ?? INT64_MAX,
    tool_input: details[TOOL_USE_PROMPT_KEY]?.count ?? INT64_MAX,
  }
  for (const name of Object.keys(details).sort(compareUtf8Bytes)) {
    const parsed = parseModalityUsageDetail(name)
    if (parsed === null) {
      continue
    }
    const counter = details[name]
    if (counter === undefined) {
      continue
    }
    const budget = remaining[parsed.bucket]
    if (counter.count < 0n || counter.count > budget) {
      throw createStreamError(
        IssueCode.INVALID_INPUT,
        `/usage/details/${name}`,
        'modality breakdown exceeds its total or supported integer range',
      )
    }
    remaining[parsed.bucket] = budget - counter.count
  }
}

function validateCacheWriteRetention(usage: CoreUsage): void {
  const details = usage.details
  if (details === undefined) {
    return
  }
  let remaining = usage.cacheCreation?.count ?? 0n
  let seenCount = 0
  for (const name of [CACHE_CREATION_30M_KEY, CACHE_CREATION_12H_KEY]) {
    const counter = details[name]
    if (counter === undefined) {
      continue
    }
    seenCount += 1
    if (counter.count < 0n) {
      throw createStreamError(
        IssueCode.INVALID_INPUT,
        `/usage/details/${name}`,
        'cache retention count must be nonnegative',
      )
    }
    if (usage.cacheCreation === undefined) {
      continue
    }
    if (counter.count > remaining) {
      throw createStreamError(
        IssueCode.INVALID_INPUT,
        `/usage/details/${name}`,
        'cache retention breakdown exceeds cache creation',
      )
    }
    remaining -= counter.count
  }
  if (
    usage.cacheCreation !== undefined &&
    seenCount === CACHE_RETENTION_BUCKET_COUNT &&
    remaining !== 0n
  ) {
    throw createStreamError(
      IssueCode.INVALID_INPUT,
      '/usage/cacheCreation',
      'complete cache retention breakdown disagrees with cache creation',
    )
  }
  if (seenCount !== 0 && usage.input !== undefined && usage.cacheCreation !== undefined) {
    const isOverInput =
      usage.cacheCreation.count > usage.input.count ||
      (usage.cacheRead !== undefined &&
        usage.cacheRead.count > usage.input.count - usage.cacheCreation.count)
    if (isOverInput) {
      throw createStreamError(
        IssueCode.INVALID_INPUT,
        '/usage/input',
        'cache reads and writes must remain within total input',
      )
    }
  }
}

function validateAttributionField(value: JsonValue | undefined): void {
  if (!isPresentJsonValue(value)) {
    return
  }
  const isKnown = parseUsageAttribution(value)
  if (!isKnown) {
    throw createStreamError(
      IssueCode.UNSUPPORTED_CAPABILITY,
      USAGE_ATTRIBUTION_PATH,
      'unknown attribution shape requires explicit mapping',
    )
  }
}

/**
 * Validate a canonical usage attribution object. Returns `false` for absent
 * values or unknown semantic fields that require an explicit mapping.
 */
export function parseUsageAttribution(value: JsonValue): boolean {
  if (!isPresentJsonValue(value)) {
    return false
  }
  if (isNullValue(value)) {
    return true
  }
  if (!isObjectValue(value)) {
    throw createStreamError(
      IssueCode.INVALID_INPUT,
      USAGE_ATTRIBUTION_PATH,
      'attribution must be an object or null',
    )
  }
  const groups = readJsonObject(value)
  let isKnown = true
  for (const group of sortObjectKeysUtf8(groups)) {
    if (group !== ATTRIBUTION_GROUP_ITEMS && group !== ATTRIBUTION_GROUP_REQUEST_FIELDS) {
      isKnown = false
      continue
    }
    const groupValue = groups[group]
    const groupPath = `${USAGE_ATTRIBUTION_PATH}/${group}`
    if (groupValue === undefined || !isObjectValue(groupValue)) {
      throw createStreamError(
        IssueCode.INVALID_INPUT,
        groupPath,
        'attribution group must be an object',
      )
    }
    const buckets = readJsonObject(groupValue)
    for (const name of sortObjectKeysUtf8(buckets)) {
      if (name === '') {
        throw createStreamError(
          IssueCode.INVALID_INPUT,
          groupPath,
          'attribution bucket name must not be empty',
        )
      }
      const bucketValue = buckets[name]
      if (bucketValue === undefined) {
        continue
      }
      const { isKnown: isBucketKnown } = readAttributionBucket(
        bucketValue,
        `${groupPath}/${escapeJsonPointerToken(name)}`,
        group === ATTRIBUTION_GROUP_ITEMS,
      )
      isKnown = isKnown && isBucketKnown
    }
  }
  return isKnown
}

function readAttributionBucket(
  value: JsonValue,
  path: string,
  canHaveContent: boolean,
): { counts: Map<string, bigint>; isKnown: boolean } {
  const fields = readStrictObject(value, path)
  const counts = new Map<string, bigint>()
  let isKnown = true
  for (const name of sortObjectKeysUtf8(fields)) {
    if (ATTRIBUTION_COUNTER_NAMES.has(name)) {
      counts.set(
        name,
        readNonNegativeInt64(fields[name], `${path}/${name}`, ACCOUNTING_NEGATIVE_REASON),
      )
    } else if (name === ATTRIBUTION_CONTENT_FIELD) {
      isKnown = isKnown && canHaveContent
    } else {
      isKnown = false
    }
  }
  const input = counts.get('input')
  if (input !== undefined) {
    let remaining = input
    for (const name of EXECUTION_CACHE_NAMES) {
      const count = counts.get(name) ?? 0n
      if (count > remaining) {
        throw createStreamError(
          IssueCode.INVALID_INPUT,
          `${path}/${name}`,
          'attributed cache exceeds bucket input',
        )
      }
      remaining -= count
    }
  }
  const content = fields.content
  if (canHaveContent && isPresentJsonValue(content)) {
    isKnown = isKnown && validateAttributionContent(content, counts, `${path}/content`)
  }
  return { counts, isKnown }
}

function validateAttributionContent(
  value: JsonValue,
  totals: ReadonlyMap<string, bigint>,
  path: string,
): boolean {
  if (!isArrayValue(value)) {
    throw createStreamError(IssueCode.INVALID_INPUT, path, 'attribution content must be an array')
  }
  const remaining = new Map(totals)
  const parts = readJsonArray(value)
  let isKnown = true
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]
    if (part === undefined) {
      continue
    }
    const partPath = `${path}/${index}`
    const { counts, isKnown: isPartKnown } = readAttributionBucket(part, partPath, false)
    isKnown = isKnown && isPartKnown
    for (const [name, count] of counts) {
      const subtotal = remaining.get(name)
      if (subtotal !== undefined) {
        if (count > subtotal) {
          throw createStreamError(
            IssueCode.INVALID_INPUT,
            `${partPath}/${name}`,
            'attributed content exceeds bucket subtotal',
          )
        }
        remaining.set(name, subtotal - count)
      }
    }
  }
  return isKnown
}

function validateCacheBillingField(value: JsonValue | undefined): void {
  if (!isPresentJsonValue(value)) {
    return
  }
  if (!parseCacheBilling(value)) {
    throw createStreamError(
      IssueCode.UNSUPPORTED_CAPABILITY,
      CACHE_BILLING_PATH,
      'unknown billing disclosure requires explicit mapping',
    )
  }
}

/**
 * Validate a canonical cache billing disclosure object. Returns `false` for
 * absent values or unrecognized allocation contracts.
 */
export function parseCacheBilling(value: JsonValue): boolean {
  if (!isPresentJsonValue(value)) {
    return false
  }
  if (isNullValue(value)) {
    return true
  }
  if (!isObjectValue(value)) {
    throw createStreamError(
      IssueCode.INVALID_INPUT,
      CACHE_BILLING_PATH,
      'cache billing disclosure must be an object or null',
    )
  }
  const fields = readJsonObject(value)
  const keys = sortObjectKeysUtf8(fields)
  if (keys.length === 0) {
    return true
  }
  let isKnown = true
  for (const name of keys) {
    const path = `${CACHE_BILLING_PATH}/${name}`
    if (BILLING_INT_FIELDS.has(name)) {
      readNonNegativeInt64(fields[name], path, ACCOUNTING_NEGATIVE_REASON)
    } else if (BILLING_STRING_FIELDS.has(name)) {
      const decoded = tryDecodeString(fields[name])
      if (decoded === null || decoded === '') {
        throw createStreamError(
          IssueCode.INVALID_INPUT,
          path,
          'billing rule and basis must be nonempty strings',
        )
      }
    } else {
      isKnown = false
    }
  }
  for (const required of BILLING_REQUIRED_FIELDS) {
    isKnown = isKnown && isPresentJsonValue(fields[required])
  }
  return isKnown && isJsonStringEqual(fields.basis, CACHE_ALLOCATION_BASIS)
}

function validateUncachedInput(usage: CoreUsage): void {
  const uncached = usage.details?.[UNCACHED_INPUT_KEY]
  if (uncached === undefined) {
    return
  }
  if (usage.input === undefined) {
    throw createStreamError(
      IssueCode.INVALID_INPUT,
      `/usage/details/${UNCACHED_INPUT_KEY}`,
      'uncached subtotal requires total input',
    )
  }
  let expected = usage.input.count
  if (usage.cacheRead !== undefined) expected -= usage.cacheRead.count
  if (usage.cacheCreation !== undefined) expected -= usage.cacheCreation.count
  if (expected !== uncached.count) {
    throw createStreamError(
      IssueCode.INVALID_INPUT,
      `/usage/details/${UNCACHED_INPUT_KEY}`,
      'uncached subtotal disagrees with normalized input',
    )
  }
}

function validateReasoningOutput(usage: CoreUsage): void {
  const reasoning = usage.details?.[REASONING_OUTPUT_KEY]
  if (
    reasoning !== undefined &&
    usage.output !== undefined &&
    reasoning.count > usage.output.count
  ) {
    throw createStreamError(
      IssueCode.INVALID_INPUT,
      `/usage/details/${REASONING_OUTPUT_KEY}`,
      'reasoning output exceeds total output',
    )
  }
}

function validateToolUsageArithmetic(usage: CoreUsage): void {
  const details = usage.details
  if (details === undefined) {
    return
  }
  for (const [totalName, firstPart, secondPart] of IMAGE_TOTAL_CHECKS) {
    checkImageTotal(details, totalName, firstPart, secondPart)
  }
}

function checkImageTotal(
  details: Record<string, UsageCounter>,
  totalName: string,
  firstPart: string,
  secondPart: string,
): void {
  const total = details[`${IMAGE_USAGE_PREFIX}${totalName}`]
  if (total === undefined) {
    return
  }
  let remaining = total.count
  let isComplete = true
  for (const partName of [firstPart, secondPart]) {
    const part = details[`${IMAGE_USAGE_PREFIX}${partName}`]
    if (part === undefined) {
      isComplete = false
      continue
    }
    if (part.count < 0n || part.count > remaining) {
      throw createStreamError(
        IssueCode.INVALID_INPUT,
        `/usage/details/${IMAGE_USAGE_PREFIX}${totalName}`,
        'hosted image token components exceed subtotal',
      )
    }
    remaining -= part.count
  }
  if (isComplete && remaining !== 0n) {
    throw createStreamError(
      IssueCode.INVALID_INPUT,
      `/usage/details/${IMAGE_USAGE_PREFIX}${totalName}`,
      'hosted image token components disagree with subtotal',
    )
  }
}

/** Encode a {@link UsageCounter} in Go struct field order (`count`, `origin`). */
export function encodeUsageCounterRaw(counter: UsageCounter): string {
  return joinJsonFields([
    { key: 'count', raw: counter.count.toString() },
    { key: 'origin', raw: encodeGoCanonicalString(counter.origin) },
  ])
}

/** Decode a {@link UsageCounter} strictly from a {@link JsonValue}. */
export function parseUsageCounterFromValue(value: JsonValue, path: string): UsageCounter {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, COUNTER_OBJECT_KEYS, path)
  const count = readStrictInt64(fields.count, `${path}/count`)
  const originText = tryDecodeString(fields.origin)
  if (originText === null) {
    throw createStreamError(IssueCode.INVALID_INPUT, `${path}/origin`, 'expected counter origin')
  }
  if (!VALID_COUNTER_ORIGINS.has(originText)) {
    throw createStreamError(
      IssueCode.INVALID_INPUT,
      `${path}/origin`,
      `unknown counter origin ${originText}`,
    )
  }
  return { count, origin: originText as CounterOrigin }
}

/** Encode a {@link CoreUsage} in Go struct declaration order. */
export function encodeCoreUsageRaw(usage: CoreUsage): string {
  const fields: RawJsonField[] = []
  pushOptionalValue(fields, 'executionSpeed', usage.executionSpeed)
  pushOptionalValue(fields, 'executions', usage.executions)
  pushOptionalValue(fields, 'attribution', usage.attribution)
  pushOptionalValue(fields, 'cacheBilling', usage.cacheBilling)
  for (const counterField of USAGE_COUNTER_FIELDS) {
    pushOptionalEncoded(fields, counterField, usage[counterField], encodeUsageCounterRaw)
  }
  if (usage.details !== undefined) {
    const keys = Object.keys(usage.details).sort(compareUtf8Bytes)
    if (keys.length > 0) {
      const detailFields: RawJsonField[] = []
      for (const key of keys) {
        const counter = usage.details[key]
        if (counter !== undefined) {
          detailFields.push({ key, raw: encodeUsageCounterRaw(counter) })
        }
      }
      fields.push({ key: 'details', raw: joinJsonFields(detailFields) })
    }
  }
  return joinJsonFields(fields)
}

/** Decode a {@link CoreUsage} strictly from a {@link JsonValue}. */
export function parseCoreUsageFromValue(value: JsonValue, path: string): CoreUsage {
  const fields = readStrictObject(value, path)
  assertAllowedKeys(fields, USAGE_OBJECT_KEYS, path)
  const usage: CoreUsage = {}
  if (isPresentJsonValue(fields.executionSpeed)) usage.executionSpeed = fields.executionSpeed
  if (isPresentJsonValue(fields.executions)) usage.executions = fields.executions
  if (isPresentJsonValue(fields.attribution)) usage.attribution = fields.attribution
  if (isPresentJsonValue(fields.cacheBilling)) usage.cacheBilling = fields.cacheBilling
  for (const counterField of USAGE_COUNTER_FIELDS) {
    const rawCounter = fields[counterField]
    if (isNonNullJsonValue(rawCounter)) {
      usage[counterField] = parseUsageCounterFromValue(rawCounter, `${path}/${counterField}`)
    }
  }
  if (isNonNullJsonValue(fields.details)) {
    const rawDetails = readStrictObject(fields.details, `${path}/details`)
    const details: Record<string, UsageCounter> = {}
    for (const key of Object.keys(rawDetails)) {
      const entry = rawDetails[key]
      if (entry !== undefined) {
        details[key] = parseUsageCounterFromValue(
          entry,
          `${path}/details/${escapeJsonPointerToken(key)}`,
        )
      }
    }
    usage.details = details
  }
  return usage
}
