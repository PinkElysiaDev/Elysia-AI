/**
 * Multi-target model discovery engine matching Go `server/models.go`
 * (`resolveSourceFetchTargets`, `executeDiscoveryMatrix`,
 * `discoverProtocolModelsWithCache`, `fetchRequestFingerprint` SHA-256
 * credential-digest singleflight deduplication `3bad4537`, cursor pagination
 * up to `MAX_MODEL_DISCOVERY_PAGES = 100`, and partial-success aggregation).
 */

import type { DiscoveredModel } from '../core/index.ts'
import { type CompiledProtocol, computeSha256Hex } from '../package/index.ts'
import { type ProtocolOperationSpec, sortStrings } from '../spec/index.ts'
import { parseRawJsonValue } from '../value/index.ts'
import { isSuccessHttpStatus } from './errors.ts'
import { ProtocolTransport, type ProtocolTransportOptions } from './protocol-transport.ts'
import { resolveTargetUrl } from './url.ts'

/** Default bounded concurrency across `(keySlot × target)` discovery attempts. */
export const DEFAULT_DISCOVERY_CONCURRENCY = 8

/** Maximum number of paginated model-discovery pages allowed per target. */
export const MAX_MODEL_DISCOVERY_PAGES = 100

/** Default per-target timeout in milliseconds for model discovery requests. */
export const DEFAULT_MODEL_FETCH_TIMEOUT_MS = 30_000

const MODELS_OPERATION_KIND = 'models'
const FINGERPRINT_SEPARATOR = '\0'
const DEFAULT_SOURCE_NAME = 'source'
const AUTO_TARGET_ID_PREFIX = 'auto:'
const FALLBACK_KEY_SLOT_INDEX = -1
const ERROR_JOIN_SEPARATOR = '; '
const UNMATCHED_KEY_ERROR = 'no model fetch target matches key protocol scope'

/** Bound protocol definition participating in model discovery. */
export interface DiscoveryProtocolEntry {
  readonly platform: string
  readonly compiled: CompiledProtocol
  readonly baseUrl?: string
}

/** Optional explicit model-discovery fetch endpoint override. */
export interface DiscoveryFetchEndpoint {
  readonly id: string
  readonly platform: string
  readonly url: string
  readonly note?: string
  readonly isDisabled?: boolean
}

/** Optional API key slot participating in matrix model discovery. */
export interface DiscoveryKeyEntry {
  readonly index?: number
  readonly value: string
  readonly note?: string
  readonly protocols?: readonly string[]
  readonly isDisabled?: boolean
  readonly fetchedModels?: readonly string[]
}

/** Options controlling {@link discoverSourceModels}. */
export interface DiscoverSourceModelsOptions {
  readonly sourceName?: string
  readonly baseUrl?: string
  readonly apiKey?: string
  readonly protocols: readonly DiscoveryProtocolEntry[]
  readonly fetchEndpoints?: readonly DiscoveryFetchEndpoint[]
  readonly keys?: readonly DiscoveryKeyEntry[]
  readonly concurrency?: number
  readonly timeoutMs?: number
  readonly transport?: ProtocolTransport
  readonly transportOptions?: ProtocolTransportOptions
  readonly signal?: AbortSignal
}

/** Per-target diagnostic outcome produced by matrix model discovery. */
export interface DiscoveryTargetOutcome {
  readonly id: string
  readonly platform: string
  readonly url: string
  readonly note?: string
  readonly count: number
  readonly error?: string
}

/** Per-key diagnostic outcome produced by matrix model discovery. */
export interface DiscoveryKeyOutcome {
  readonly index: number
  readonly note?: string
  readonly protocols?: readonly string[]
  readonly count: number
  readonly error?: string
}

/** Aggregated result of multi-target model discovery. */
export interface DiscoveryResult {
  readonly models: readonly DiscoveredModel[]
  readonly keyModels: ReadonlyMap<number, readonly string[]>
  readonly targets: readonly DiscoveryTargetOutcome[]
  readonly keys: readonly DiscoveryKeyOutcome[]
  readonly warnings: readonly string[]
  readonly preservedModelIds: ReadonlySet<string>
}

interface ResolvedTarget {
  readonly id: string
  readonly platform: string
  readonly url: string
  readonly note?: string
  readonly compiled: CompiledProtocol
  readonly operationName: string
  readonly operation: ProtocolOperationSpec
}

interface ResolvedKeySlot {
  readonly index: number
  readonly value: string
  readonly note?: string
  readonly protocols: readonly string[]
  readonly fetchedModels: readonly string[]
}

interface CachedHttpPage {
  readonly status: number
  readonly rawBody: string
}

interface MatrixJobResult {
  readonly keySlotIndex: number
  readonly targetIndex: number
  readonly models: readonly DiscoveredModel[]
  readonly error?: Error
}

interface TargetTally {
  readonly seenIds: Set<string>
  succeeded: number
  failed: number
  firstError?: string
}

interface KeyTally {
  readonly seenIds: Set<string>
  readonly modelIds: string[]
  succeeded: number
  failed: number
  readonly errors: string[]
}

interface DiscoveryTally {
  readonly targetStats: readonly TargetTally[]
  readonly keyStats: readonly KeyTally[]
  readonly mergedModels: readonly DiscoveredModel[]
  readonly totalSucceeded: number
  readonly totalFailed: number
}

/**
 * Compute a SHA-256 credential-digest singleflight fingerprint so identical
 * HTTP model-discovery requests across protocols sharing a key (e.g. OpenAI
 * Chat and Responses on `GET /v1/models`) share a single upstream call.
 */
export function computeFetchRequestFingerprint(
  apiKey: string,
  targetUrl: string,
  operation: ProtocolOperationSpec,
): string {
  const resolved = resolveTargetUrl(targetUrl, operation)
  if (operation.query !== undefined) {
    for (const [key, value] of Object.entries(operation.query)) {
      resolved.searchParams.set(key, value)
    }
  }
  resolved.searchParams.sort()

  const headerPairs: string[] = []
  if (operation.headers !== undefined) {
    for (const key of sortStrings(Object.keys(operation.headers))) {
      headerPairs.push(`${key}=${operation.headers[key] ?? ''}`)
    }
  }
  const parts = [
    computeSha256Hex(apiKey),
    operation.method,
    resolved.toString(),
    operation.auth.location ?? '',
    operation.auth.name ?? '',
    operation.auth.prefix ?? '',
    ...headerPairs,
  ]
  return parts.join(FINGERPRINT_SEPARATOR)
}

class FetchResponseCache {
  private readonly entries = new Map<string, Promise<CachedHttpPage>>()

  getOrFetch(fingerprint: string, fetcher: () => Promise<CachedHttpPage>): Promise<CachedHttpPage> {
    const existing = this.entries.get(fingerprint)
    if (existing !== undefined) {
      return existing
    }
    const pending = fetcher()
    this.entries.set(fingerprint, pending)
    return pending
  }
}

function selectModelsOperation(
  compiled: CompiledProtocol,
): { readonly name: string; readonly operation: ProtocolOperationSpec } | undefined {
  for (const [name, operation] of Object.entries(compiled.getOperations())) {
    if (operation.kind === MODELS_OPERATION_KIND) {
      return { name, operation }
    }
  }
  return undefined
}

function resolveCustomEndpointTargets(
  endpoints: readonly DiscoveryFetchEndpoint[],
  protocolByPlatform: ReadonlyMap<string, DiscoveryProtocolEntry>,
): ResolvedTarget[] {
  const enabled = endpoints.filter((endpoint) => !endpoint.isDisabled)
  if (enabled.length === 0) {
    throw new Error('custom model fetch endpoints require at least one enabled URL')
  }
  const targets: ResolvedTarget[] = []
  for (const endpoint of enabled) {
    const protocolEntry = protocolByPlatform.get(endpoint.platform)
    if (protocolEntry === undefined) {
      throw new Error(
        `unknown protocol platform "${endpoint.platform}" for endpoint "${endpoint.id}"`,
      )
    }
    const selected = selectModelsOperation(protocolEntry.compiled)
    if (selected === undefined) {
      throw new Error(`protocol "${endpoint.platform}" does not declare a models operation`)
    }
    targets.push({
      id: endpoint.id,
      platform: endpoint.platform,
      url: endpoint.url,
      note: endpoint.note,
      compiled: protocolEntry.compiled,
      operationName: selected.name,
      operation: selected.operation,
    })
  }
  return targets
}

function resolveAutoProtocolTargets(options: DiscoverSourceModelsOptions): ResolvedTarget[] {
  if (options.protocols.length === 0) {
    throw new Error('model discovery requires at least one bound protocol')
  }
  const targets: ResolvedTarget[] = []
  let firstError: Error | undefined
  for (const entry of options.protocols) {
    const selected = selectModelsOperation(entry.compiled)
    if (selected === undefined) {
      firstError ??= new Error(`protocol "${entry.platform}" does not declare a models operation`)
      continue
    }
    targets.push({
      id: `${AUTO_TARGET_ID_PREFIX}${entry.compiled.getIdentity().definitionId}`,
      platform: entry.platform,
      url: entry.baseUrl ?? options.baseUrl ?? '',
      compiled: entry.compiled,
      operationName: selected.name,
      operation: selected.operation,
    })
  }
  if (targets.length === 0) {
    throw firstError ?? new Error('no enabled protocol declares a models operation')
  }
  return targets
}

function resolveTargets(options: DiscoverSourceModelsOptions): ResolvedTarget[] {
  if (options.fetchEndpoints !== undefined && options.fetchEndpoints.length > 0) {
    const protocolByPlatform = new Map<string, DiscoveryProtocolEntry>()
    for (const entry of options.protocols) {
      protocolByPlatform.set(entry.platform, entry)
    }
    return resolveCustomEndpointTargets(options.fetchEndpoints, protocolByPlatform)
  }
  return resolveAutoProtocolTargets(options)
}

function buildKeySlots(options: DiscoverSourceModelsOptions): ResolvedKeySlot[] {
  if (options.keys === undefined || options.keys.length === 0) {
    return [
      {
        index: FALLBACK_KEY_SLOT_INDEX,
        value: options.apiKey ?? '',
        protocols: [],
        fetchedModels: [],
      },
    ]
  }
  const slots: ResolvedKeySlot[] = []
  for (let index = 0; index < options.keys.length; index += 1) {
    const entry = options.keys[index]
    if (entry === undefined || entry.isDisabled || entry.value.trim() === '') continue
    slots.push({
      index: entry.index ?? index,
      value: entry.value,
      note: entry.note,
      protocols: entry.protocols ? [...entry.protocols] : [],
      fetchedModels: entry.fetchedModels ? [...entry.fetchedModels] : [],
    })
  }
  if (slots.length === 0) {
    const label = options.sourceName ?? DEFAULT_SOURCE_NAME
    throw new Error(`source "${label}" has no enabled API keys`)
  }
  return slots
}

function doesKeyAllowPlatform(slot: ResolvedKeySlot, platform: string): boolean {
  return slot.protocols.length === 0 || slot.protocols.includes(platform)
}

function mergeDiscoveredModel(
  models: DiscoveredModel[],
  byId: Map<string, number>,
  incoming: DiscoveredModel,
): void {
  const existingIndex = byId.get(incoming.id)
  if (existingIndex !== undefined) {
    const existing = models[existingIndex]
    if (
      existing !== undefined &&
      (existing.maxTokens === undefined || existing.maxTokens === 0) &&
      incoming.maxTokens !== undefined &&
      incoming.maxTokens > 0
    ) {
      models[existingIndex] = { ...existing, maxTokens: incoming.maxTokens }
    }
    return
  }
  byId.set(incoming.id, models.length)
  models.push(incoming)
}

async function discoverSingleTarget(
  transport: ProtocolTransport,
  cache: FetchResponseCache,
  target: ResolvedTarget,
  apiKey: string,
  signal?: AbortSignal,
): Promise<DiscoveredModel[]> {
  const models: DiscoveredModel[] = []
  const seenIds = new Set<string>()
  const seenCursors = new Set<string>()
  const limits = target.compiled.getLimits()
  let currentOperation: ProtocolOperationSpec = target.operation

  for (let pageIndex = 0; pageIndex < MAX_MODEL_DISCOVERY_PAGES; pageIndex += 1) {
    const fingerprint = computeFetchRequestFingerprint(apiKey, target.url, currentOperation)
    const operationSnapshot = currentOperation
    const cached = await cache.getOrFetch(fingerprint, async () => {
      const response = await transport.sendJsonRequest({
        baseUrl: target.url,
        credential: apiKey,
        operation: operationSnapshot,
        maxBodyBytes: limits.bufferBytes,
        signal,
      })
      return { status: response.status, rawBody: response.rawBody }
    })
    if (!isSuccessHttpStatus(cached.status)) {
      // Provider bodies may echo credentials; keep them out of discovery errors.
      throw new Error(`model discovery failed: HTTP ${cached.status}`)
    }
    const parsed = parseRawJsonValue(cached.rawBody)
    const page = target.compiled.decodeModelPage(target.operationName, parsed)
    if (models.length + page.models.length > limits.stateItems) {
      throw new Error('model discovery exceeded catalog item limit')
    }
    for (const entry of page.models) {
      if (seenIds.has(entry.id)) {
        throw new Error('model discovery returned a duplicate identity across pages')
      }
      seenIds.add(entry.id)
      models.push(entry)
    }
    if (!page.next) {
      return models
    }
    if (seenCursors.has(page.next)) {
      throw new Error('model discovery repeated a pagination cursor')
    }
    const cursorParameter = currentOperation.models?.cursorParameter
    if (!cursorParameter) {
      throw new Error('model discovery returned a cursor but operation declares no cursorParameter')
    }
    seenCursors.add(page.next)
    currentOperation = {
      ...currentOperation,
      query: { ...currentOperation.query, [cursorParameter]: page.next },
    }
  }
  throw new Error('model discovery exceeded pagination limit')
}

async function runWithConcurrency<T>(
  tasks: ReadonlyArray<() => Promise<T>>,
  concurrency: number,
): Promise<T[]> {
  const results = new Array<T>(tasks.length)
  let nextIndex = 0
  const workerCount = Math.max(1, Math.min(concurrency, tasks.length))

  const runWorker = async (): Promise<void> => {
    while (nextIndex < tasks.length) {
      const current = nextIndex
      nextIndex += 1
      const task = tasks[current]
      if (task !== undefined) {
        results[current] = await task()
      }
    }
  }

  const workers: Promise<void>[] = []
  for (let index = 0; index < workerCount; index += 1) {
    workers.push(runWorker())
  }
  await Promise.all(workers)
  return results
}

function formatKeyWarning(slot: ResolvedKeySlot, message: string): string {
  const label = slot.note ? `Key #${slot.index + 1} (${slot.note})` : `Key #${slot.index + 1}`
  return `${label}: ${message}`
}

function tallyDiscoveryJobs(
  keySlotCount: number,
  targetCount: number,
  jobs: readonly MatrixJobResult[],
): DiscoveryTally {
  const targetStats: TargetTally[] = Array.from({ length: targetCount }, () => ({
    seenIds: new Set<string>(),
    succeeded: 0,
    failed: 0,
  }))
  const keyStats: KeyTally[] = Array.from({ length: keySlotCount }, () => ({
    seenIds: new Set<string>(),
    modelIds: [],
    succeeded: 0,
    failed: 0,
    errors: [],
  }))
  const mergedModels: DiscoveredModel[] = []
  const byModelId = new Map<string, number>()
  let totalSucceeded = 0
  let totalFailed = 0

  for (const job of jobs) {
    const keyStat = keyStats[job.keySlotIndex]
    const targetStat = targetStats[job.targetIndex]
    if (!keyStat || !targetStat) continue
    if (job.error !== undefined) {
      totalFailed += 1
      keyStat.failed += 1
      targetStat.failed += 1
      const errorMessage = job.error.message
      targetStat.firstError ??= errorMessage
      if (!keyStat.errors.includes(errorMessage)) {
        keyStat.errors.push(errorMessage)
      }
      continue
    }
    totalSucceeded += 1
    keyStat.succeeded += 1
    targetStat.succeeded += 1
    for (const model of job.models) {
      mergeDiscoveredModel(mergedModels, byModelId, model)
      targetStat.seenIds.add(model.id)
      if (!keyStat.seenIds.has(model.id)) {
        keyStat.seenIds.add(model.id)
        keyStat.modelIds.push(model.id)
      }
    }
  }

  return { targetStats, keyStats, mergedModels, totalSucceeded, totalFailed }
}

function buildTargetOutcomes(
  targets: readonly ResolvedTarget[],
  targetStats: readonly TargetTally[],
  totalSucceeded: number,
  warnings: string[],
): DiscoveryTargetOutcome[] {
  const outcomes: DiscoveryTargetOutcome[] = []
  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index]
    const targetStat = targetStats[index]
    if (!target || !targetStat) continue
    if (targetStat.failed > 0 && totalSucceeded > 0) {
      const label = target.note ? `${target.note} (${target.url})` : target.url
      warnings.push(
        `Fetch target ${label} partially or completely failed: ${targetStat.firstError ?? ''}`,
      )
    }
    outcomes.push({
      id: target.id,
      platform: target.platform,
      url: target.url,
      note: target.note,
      count: targetStat.seenIds.size,
      error: targetStat.firstError,
    })
  }
  return outcomes
}

function collectPreservedModelIds(targetSet: Set<string>, ids: readonly string[]): void {
  for (const id of ids) {
    if (id.trim() !== '') {
      targetSet.add(id)
    }
  }
}

function buildKeyOutcomes(
  keySlots: readonly ResolvedKeySlot[],
  keyStats: readonly KeyTally[],
  unmatchedKeys: ReadonlySet<number>,
  totalSucceeded: number,
  warnings: string[],
): {
  readonly keyOutcomes: DiscoveryKeyOutcome[]
  readonly keyModels: Map<number, readonly string[]>
  readonly preservedModelIds: Set<string>
} {
  const keyOutcomes: DiscoveryKeyOutcome[] = []
  const keyModels = new Map<number, readonly string[]>()
  const preservedModelIds = new Set<string>()

  for (let slotIndex = 0; slotIndex < keySlots.length; slotIndex += 1) {
    const slot = keySlots[slotIndex]
    const keyStat = keyStats[slotIndex]
    if (!slot || !keyStat || slot.index < 0) continue
    if (unmatchedKeys.has(slotIndex)) {
      warnings.push(formatKeyWarning(slot, UNMATCHED_KEY_ERROR))
      collectPreservedModelIds(preservedModelIds, slot.fetchedModels)
      keyOutcomes.push({
        index: slot.index,
        note: slot.note,
        protocols: slot.protocols,
        count: 0,
        error: UNMATCHED_KEY_ERROR,
      })
      continue
    }
    if (keyStat.succeeded === 0 && keyStat.failed > 0) {
      const joinedErrors = keyStat.errors.join(ERROR_JOIN_SEPARATOR)
      if (totalSucceeded > 0) {
        warnings.push(formatKeyWarning(slot, `${joinedErrors} (preserved prior models)`))
        collectPreservedModelIds(preservedModelIds, slot.fetchedModels)
      }
      keyOutcomes.push({
        index: slot.index,
        note: slot.note,
        protocols: slot.protocols,
        count: 0,
        error: joinedErrors,
      })
      continue
    }
    keyModels.set(slot.index, keyStat.modelIds)
    keyOutcomes.push({
      index: slot.index,
      note: slot.note,
      protocols: slot.protocols,
      count: keyStat.modelIds.length,
      error: keyStat.failed > 0 ? keyStat.errors.join(ERROR_JOIN_SEPARATOR) : undefined,
    })
  }
  return { keyOutcomes, keyModels, preservedModelIds }
}

function aggregateDiscoveryResults(
  sourceName: string,
  keySlots: readonly ResolvedKeySlot[],
  targets: readonly ResolvedTarget[],
  jobs: readonly MatrixJobResult[],
  unmatchedKeys: ReadonlySet<number>,
): DiscoveryResult {
  const tally = tallyDiscoveryJobs(keySlots.length, targets.length, jobs)
  const warnings: string[] = []
  const targetOutcomes = buildTargetOutcomes(
    targets,
    tally.targetStats,
    tally.totalSucceeded,
    warnings,
  )
  const { keyOutcomes, keyModels, preservedModelIds } = buildKeyOutcomes(
    keySlots,
    tally.keyStats,
    unmatchedKeys,
    tally.totalSucceeded,
    warnings,
  )

  if (tally.totalSucceeded === 0) {
    if (jobs.length === 0) {
      throw new Error(`source "${sourceName}" has no key matching any model fetch endpoint`)
    }
    throw new Error(
      `${tally.totalFailed}/${jobs.length} model discovery attempts failed; kept existing data`,
    )
  }

  return {
    models: tally.mergedModels,
    keyModels,
    targets: targetOutcomes,
    keys: keyOutcomes,
    warnings,
    preservedModelIds,
  }
}

/**
 * Execute multi-target, multi-key model discovery with bounded concurrency,
 * SHA-256 singleflight HTTP deduplication, cursor pagination, and
 * partial-success model preservation.
 */
export async function discoverSourceModels(
  options: DiscoverSourceModelsOptions,
): Promise<DiscoveryResult> {
  const targets = resolveTargets(options)
  const keySlots = buildKeySlots(options)
  const transport =
    options.transport ??
    new ProtocolTransport({
      timeoutMs: options.timeoutMs ?? DEFAULT_MODEL_FETCH_TIMEOUT_MS,
      ...options.transportOptions,
    })
  const cache = new FetchResponseCache()
  const unmatchedKeys = new Set<number>()
  const tasks: Array<() => Promise<MatrixJobResult>> = []

  for (let slotIndex = 0; slotIndex < keySlots.length; slotIndex += 1) {
    const slot = keySlots[slotIndex]
    if (!slot) continue
    let matchedCount = 0
    for (let targetIndex = 0; targetIndex < targets.length; targetIndex += 1) {
      const target = targets[targetIndex]
      if (!target || !doesKeyAllowPlatform(slot, target.platform)) continue
      matchedCount += 1
      tasks.push(async (): Promise<MatrixJobResult> => {
        try {
          const models = await discoverSingleTarget(
            transport,
            cache,
            target,
            slot.value,
            options.signal,
          )
          return { keySlotIndex: slotIndex, targetIndex, models }
        } catch (error) {
          return {
            keySlotIndex: slotIndex,
            targetIndex,
            models: [],
            error: error instanceof Error ? error : new Error(String(error)),
          }
        }
      })
    }
    if (matchedCount === 0) {
      unmatchedKeys.add(slotIndex)
    }
  }

  const jobs = await runWithConcurrency(tasks, options.concurrency ?? DEFAULT_DISCOVERY_CONCURRENCY)
  return aggregateDiscoveryResults(
    options.sourceName ?? DEFAULT_SOURCE_NAME,
    keySlots,
    targets,
    jobs,
    unmatchedKeys,
  )
}
