import { fromJsonPointer, toJsonPointer } from './parser.ts'
import { isSecretConfigPath, resolveConfigFieldMeta } from './schema.ts'
import {
  type ConfigEntry,
  type ElysiaRootConfig,
  HotReloadLevel,
  type JsonPath,
  type RedactedPatchItem,
} from './types.ts'

const REDACTED_PLACEHOLDER = '***'
const ENTRIES_ROOT_KEY = 'entries'

const RELOAD_TIER_PRIORITY: Readonly<Record<HotReloadLevel, number>> = {
  [HotReloadLevel.L0_HOT_READ]: 0,
  [HotReloadLevel.L1_SUBTREE_RELOAD]: 1,
  [HotReloadLevel.L2_PROCESS_RESTART]: 2,
}

const SENSITIVE_KEY_PATTERN =
  /(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|private[_-]?key|credential)/i

const URL_CREDENTIAL_PATTERN = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s:]+):([^/@\s]+)@/g
const URL_CREDENTIAL_REPLACEMENT = '$1***@'

const BEARER_TOKEN_PATTERN = /(\bBearer\s+)([^\s'"]+)/gi
const BEARER_TOKEN_REPLACEMENT = '$1***'

/** Optional parameters customizing diff redaction. */
export interface ConfigDiffOptions {
  /** Additional RFC 6901 JSON Pointers (e.g., plugin-declared secrets) to force-redact. */
  readonly extraSecretPointers?: ReadonlySet<string>
}

/** Result of diffing two validated {@link ElysiaRootConfig} snapshots. */
export interface ConfigDiffResult {
  readonly level: HotReloadLevel
  readonly restartRequired: boolean
  readonly changedPointers: readonly string[]
  readonly affectedEntryIds: readonly string[]
  readonly redactedPatch: readonly RedactedPatchItem[]
}

interface RawDiffEntry {
  readonly op: 'add' | 'remove' | 'replace'
  readonly segments: JsonPath
  readonly value?: unknown
}

/**
 * Type guard checking whether a value is a non-null, non-array plain object record.
 *
 * @param value - Unknown runtime value to inspect.
 * @returns `true` if `value` is a plain object record.
 */
export function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Perform deep structural equality comparison on JSON-compatible values.
 *
 * @param left - First JSON value.
 * @param right - Second JSON value.
 * @returns `true` when both values are structurally identical.
 */
export function isJsonValueEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((item, index) => isJsonValueEqual(item, right[index]))
    )
  }
  if (!isPlainRecord(left) || !isPlainRecord(right)) return false

  const leftKeys = Object.keys(left)
  if (leftKeys.length !== Object.keys(right).length) return false
  return leftKeys.every(
    (key) => Object.hasOwn(right, key) && isJsonValueEqual(left[key], right[key]),
  )
}

function isSensitiveSegmentName(segment: string | number): boolean {
  return typeof segment === 'string' && SENSITIVE_KEY_PATTERN.test(segment)
}

function scrubInlineCredentials(text: string): string {
  return text
    .replace(URL_CREDENTIAL_PATTERN, URL_CREDENTIAL_REPLACEMENT)
    .replace(BEARER_TOKEN_PATTERN, BEARER_TOKEN_REPLACEMENT)
}

function shouldRedactPath(segments: JsonPath, extraSecretPointers?: ReadonlySet<string>): boolean {
  if (isSecretConfigPath(segments) || segments.some(isSensitiveSegmentName)) {
    return true
  }
  return extraSecretPointers?.has(toJsonPointer(segments)) === true
}

/**
 * Recursively redact sensitive configuration values so neither secret fields,
 * sensitive key names, Bearer tokens, nor inline URL passwords leak into patches or logs.
 *
 * @param value - Configuration value at `segments`.
 * @param segments - JSON Path segments locating `value`.
 * @param extraSecretPointers - Optional additional RFC 6901 pointers to redact.
 * @returns Sanitized clone safe for audit storage and control-plane events.
 */
export function redactConfigValue(
  value: unknown,
  segments: JsonPath,
  extraSecretPointers?: ReadonlySet<string>,
): unknown {
  if (shouldRedactPath(segments, extraSecretPointers)) {
    return REDACTED_PLACEHOLDER
  }
  if (typeof value === 'string') {
    return scrubInlineCredentials(value)
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      redactConfigValue(item, [...segments, index], extraSecretPointers),
    )
  }
  if (!isPlainRecord(value)) {
    return value
  }

  const sanitized: Record<string, unknown> = {}
  for (const [key, nestedValue] of Object.entries(value)) {
    sanitized[key] = redactConfigValue(nestedValue, [...segments, key], extraSecretPointers)
  }
  return sanitized
}

function isObjectArray(items: readonly unknown[]): boolean {
  return items.length > 0 && items.every(isPlainRecord)
}

function readRecordId(value: unknown): string | undefined {
  if (!isPlainRecord(value)) return undefined
  const idValue = value.id
  return typeof idValue === 'string' && idValue.length > 0 ? idValue : undefined
}

function hasUniqueStringIds(items: readonly unknown[]): boolean {
  const seenIds = new Set<string>()
  for (const item of items) {
    const itemId = readRecordId(item)
    if (itemId === undefined || seenIds.has(itemId)) return false
    seenIds.add(itemId)
  }
  return true
}

function isIdKeyedObjectArrayPair(
  previousArray: readonly unknown[],
  nextArray: readonly unknown[],
): boolean {
  if (previousArray.length === 0 && nextArray.length === 0) return false
  const areAllIdRecords =
    previousArray.every((item) => readRecordId(item) !== undefined) &&
    nextArray.every((item) => readRecordId(item) !== undefined)
  if (!areAllIdRecords) return false
  return hasUniqueStringIds(previousArray) || hasUniqueStringIds(nextArray)
}

function hasKeyedArrayStructuralChange(
  previousArray: readonly unknown[],
  nextArray: readonly unknown[],
): boolean {
  if (!isIdKeyedObjectArrayPair(previousArray, nextArray)) return false
  if (previousArray.length !== nextArray.length) return true
  return previousArray.some(
    (previousItem, index) => readRecordId(previousItem) !== readRecordId(nextArray[index]),
  )
}

function collectKeyedArrayStructuralPathsRecursive(
  previousValue: unknown,
  nextValue: unknown,
  prefix: JsonPath,
  results: JsonPath[],
): void {
  if (Object.is(previousValue, nextValue)) return

  if (Array.isArray(previousValue) && Array.isArray(nextValue)) {
    if (hasKeyedArrayStructuralChange(previousValue, nextValue)) {
      results.push(prefix)
      return
    }
    const sharedLength = Math.min(previousValue.length, nextValue.length)
    for (let index = 0; index < sharedLength; index += 1) {
      collectKeyedArrayStructuralPathsRecursive(
        previousValue[index],
        nextValue[index],
        [...prefix, index],
        results,
      )
    }
    return
  }

  if (!isPlainRecord(previousValue) || !isPlainRecord(nextValue)) return
  for (const key of Object.keys(previousValue)) {
    if (!Object.hasOwn(nextValue, key)) continue
    collectKeyedArrayStructuralPathsRecursive(
      previousValue[key],
      nextValue[key],
      [...prefix, key],
      results,
    )
  }
}

/**
 * Identify all JSON Paths pointing to `id`-keyed object arrays (such as `/entries` or
 * `/runtime/permissionLevels`) whose length or index-to-`id` alignment changed externally.
 *
 * Used by three-way merge conflict detection to fail closed with `409 StaleWriteError`
 * rather than replaying stale positional index patches onto shifted elements.
 *
 * @param previousValue - Baseline parsed JSON value.
 * @param nextValue - Updated on-disk parsed JSON value.
 * @returns Array paths that experienced structural insertions, deletions, or reordering.
 */
export function collectKeyedArrayStructuralPaths(
  previousValue: unknown,
  nextValue: unknown,
): readonly JsonPath[] {
  const results: JsonPath[] = []
  collectKeyedArrayStructuralPathsRecursive(previousValue, nextValue, [], results)
  return results
}

function diffObjectRecords(
  previousRecord: Readonly<Record<string, unknown>>,
  nextRecord: Readonly<Record<string, unknown>>,
  prefix: JsonPath,
  entries: RawDiffEntry[],
): void {
  const orderedKeys = new Set([...Object.keys(previousRecord), ...Object.keys(nextRecord)])

  for (const key of orderedKeys) {
    const childPath: JsonPath = [...prefix, key]
    const hasPrevious = Object.hasOwn(previousRecord, key)
    const hasNext = Object.hasOwn(nextRecord, key)

    if (hasPrevious && !hasNext) {
      entries.push({ op: 'remove', segments: childPath })
      continue
    }
    if (!hasPrevious && hasNext) {
      entries.push({ op: 'add', segments: childPath, value: nextRecord[key] })
      continue
    }
    collectRawDiff(previousRecord[key], nextRecord[key], childPath, entries)
  }
}

function shouldRecurseArrayElement(
  isKeyedArray: boolean,
  previousItem: unknown,
  nextItem: unknown,
): boolean {
  if (!isPlainRecord(previousItem) || !isPlainRecord(nextItem)) return false
  if (!isKeyedArray) return true
  const previousId = readRecordId(previousItem)
  return previousId !== undefined && previousId === readRecordId(nextItem)
}

function diffArrays(
  previousArray: readonly unknown[],
  nextArray: readonly unknown[],
  prefix: JsonPath,
  entries: RawDiffEntry[],
): void {
  if (isJsonValueEqual(previousArray, nextArray)) return

  const isEntriesArray = prefix.length === 1 && prefix[0] === ENTRIES_ROOT_KEY
  const isKeyedArray = isEntriesArray || isIdKeyedObjectArrayPair(previousArray, nextArray)
  if (!isKeyedArray && !isObjectArray(previousArray) && !isObjectArray(nextArray)) {
    entries.push({ op: 'replace', segments: prefix, value: nextArray })
    return
  }

  const maxLength = Math.max(previousArray.length, nextArray.length)
  for (let index = 0; index < maxLength; index += 1) {
    const elementPath: JsonPath = [...prefix, index]
    if (index >= previousArray.length) {
      entries.push({ op: 'add', segments: elementPath, value: nextArray[index] })
      continue
    }
    if (index >= nextArray.length) {
      entries.push({ op: 'remove', segments: elementPath })
      continue
    }
    const previousItem = previousArray[index]
    const nextItem = nextArray[index]
    if (shouldRecurseArrayElement(isKeyedArray, previousItem, nextItem)) {
      collectRawDiff(previousItem, nextItem, elementPath, entries)
      continue
    }
    entries.push({ op: 'replace', segments: elementPath, value: nextItem })
  }
}

function collectRawDiff(
  previousValue: unknown,
  nextValue: unknown,
  prefix: JsonPath,
  entries: RawDiffEntry[],
): void {
  if (Object.is(previousValue, nextValue)) return

  if (Array.isArray(previousValue) && Array.isArray(nextValue)) {
    diffArrays(previousValue, nextValue, prefix, entries)
    return
  }
  if (isPlainRecord(previousValue) && isPlainRecord(nextValue)) {
    diffObjectRecords(previousValue, nextValue, prefix, entries)
    return
  }

  entries.push({ op: 'replace', segments: prefix, value: nextValue })
}

/**
 * Compute all leaf/element JSON Paths that differ between two JSON-compatible values.
 *
 * Shared by both configuration tier diffing and three-way merge conflict detection.
 *
 * @param previousValue - Baseline parsed JSON value.
 * @param nextValue - Updated parsed JSON value.
 * @returns Ordered list of changed JSON Path segment arrays.
 */
export function collectChangedJsonPaths(
  previousValue: unknown,
  nextValue: unknown,
): readonly JsonPath[] {
  const entries: RawDiffEntry[] = []
  collectRawDiff(previousValue, nextValue, [], entries)
  return entries.map((entry) => entry.segments)
}

function collectAffectedEntryIds(
  previousEntries: readonly ConfigEntry[],
  nextEntries: readonly ConfigEntry[],
): readonly string[] {
  const previousById = new Map(previousEntries.map((entry) => [entry.id, entry]))
  const nextById = new Map(nextEntries.map((entry) => [entry.id, entry]))
  const affectedIds: string[] = []

  for (const previousEntry of previousEntries) {
    const nextEntry = nextById.get(previousEntry.id)
    if (!nextEntry || !isJsonValueEqual(previousEntry, nextEntry)) {
      affectedIds.push(previousEntry.id)
    }
  }
  for (const nextEntry of nextEntries) {
    if (!previousById.has(nextEntry.id)) {
      affectedIds.push(nextEntry.id)
    }
  }

  return affectedIds
}

/**
 * Resolve the {@link HotReloadLevel} associated with a single RFC 6901 JSON Pointer
 * by reading field metadata from {@link ElysiaRootConfigSchema}.
 *
 * @param pointer - RFC 6901 JSON Pointer such as `"/database/url"` or `"/webui/port"`.
 * @returns Hot-reload tier for the pointer (root replacement defaults to `L2`).
 */
export function resolvePointerReloadTier(pointer: string): HotReloadLevel {
  const segments = fromJsonPointer(pointer)
  const fieldMeta = resolveConfigFieldMeta(segments)
  return fieldMeta.reloadTier ?? HotReloadLevel.L2_PROCESS_RESTART
}

/**
 * Determine the highest-impact {@link HotReloadLevel} (`L2 > L1 > L0`) across a set
 * of changed RFC 6901 JSON Pointers.
 *
 * @param changedPointers - Changed pointers produced by a config diff.
 * @returns Highest required reload tier (`L0` when no pointers changed).
 */
export function decideHotReloadLevel(changedPointers: readonly string[]): HotReloadLevel {
  let highestLevel: HotReloadLevel = HotReloadLevel.L0_HOT_READ

  for (const pointer of changedPointers) {
    const pointerTier = resolvePointerReloadTier(pointer)
    if (RELOAD_TIER_PRIORITY[pointerTier] > RELOAD_TIER_PRIORITY[highestLevel]) {
      highestLevel = pointerTier
    }
    if (highestLevel === HotReloadLevel.L2_PROCESS_RESTART) {
      return highestLevel
    }
  }

  return highestLevel
}

/**
 * Diff two validated {@link ElysiaRootConfig} snapshots to compute:
 * - redacted RFC 6902 patch operations (zero plaintext secrets),
 * - changed RFC 6901 JSON Pointers,
 * - affected plugin `entry.id` values, and
 * - the highest hot-reload tier (`L2 > L1 > L0`) plus `restartRequired`.
 *
 * @param previousConfig - Active baseline configuration.
 * @param nextConfig - Newly validated target configuration.
 * @param options - Optional extra secret pointers for plugin-level redaction.
 * @returns Structured diff summary and hot-reload decision.
 */
export function computeConfigDiff(
  previousConfig: ElysiaRootConfig,
  nextConfig: ElysiaRootConfig,
  options?: ConfigDiffOptions,
): ConfigDiffResult {
  const rawEntries: RawDiffEntry[] = []
  collectRawDiff(previousConfig, nextConfig, [], rawEntries)

  const changedPointers: string[] = []
  const redactedPatch: RedactedPatchItem[] = []

  for (const entry of rawEntries) {
    const pointer = toJsonPointer(entry.segments)
    changedPointers.push(pointer)
    if (entry.op === 'remove') {
      redactedPatch.push({ op: 'remove', path: pointer })
      continue
    }
    redactedPatch.push({
      op: entry.op,
      path: pointer,
      value: redactConfigValue(entry.value, entry.segments, options?.extraSecretPointers),
    })
  }

  const level = decideHotReloadLevel(changedPointers)
  return {
    level,
    restartRequired: level === HotReloadLevel.L2_PROCESS_RESTART,
    changedPointers,
    affectedEntryIds: collectAffectedEntryIds(previousConfig.entries, nextConfig.entries),
    redactedPatch,
  }
}
