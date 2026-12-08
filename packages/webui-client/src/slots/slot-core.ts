import type { ComponentType } from 'react'

const DEFAULT_SLOT_PRIORITY = 0
const DEFAULT_SLOT_ORDER = 0
const SLOT_ID_SEPARATOR = ':'
const DEFAULT_KEYED_FALLBACK = 'default'

/**
 * Supported `SlotCore` rendering strategies:
 * - `single`: renders the highest-priority healthy candidate; auto-degrades on abdication.
 * - `list`: renders all registered entries sorted by `order`; failed items degrade inline.
 * - `keyed`: matches an explicit `matchKey` (falling back to `'default'`).
 * - `chain`: layered responsibility chain supporting `overlay: true` without unmounting base layers.
 */
export const SlotKind = {
  SINGLE: 'single',
  LIST: 'list',
  KEYED: 'keyed',
  CHAIN: 'chain',
} as const

/** Union of all {@link SlotKind} identifiers. */
export type SlotKind = (typeof SlotKind)[keyof typeof SlotKind]

/**
 * Bot-aware scope levels aligning `SlotCore` with Elysia-AI's scope hierarchy.
 */
export const SlotScope = {
  ROOT: 'root',
  CHANNEL: 'channel',
  SESSION: 'session',
} as const

/** Union of all {@link SlotScope} identifiers. */
export type SlotScope = (typeof SlotScope)[keyof typeof SlotScope]

/** Contextual coordinates passed when resolving or rendering a slot. */
export interface SlotContext {
  /** Active scope level of the host mount point. */
  readonly scope: SlotScope
  /** Platform identifier when operating in channel or session scope. */
  readonly platform?: string
  /** Guild identifier when operating in guild/channel scope. */
  readonly guildId?: string
  /** Channel identifier when operating in channel or session scope. */
  readonly channelId?: string
  /** Agent session identifier when operating in session scope. */
  readonly sessionId?: string
}

/** Props injected into every extension component mounted by `SlotCore`. */
export interface SlotRenderProps<TPayload = unknown> {
  /** Scope coordinates of the host slot. */
  readonly context: SlotContext
  /** Domain-specific payload passed by the host slot. */
  readonly payload: TPayload
  /** Allows the rendered component to voluntarily abdicate control to the next candidate. */
  readonly abdicate: (reason?: string) => void
}

/** Input descriptor accepted when registering a slot entry without precomputing `id`. */
export interface SlotRegistrationInput<TPayload = unknown> {
  /** Owning plugin identifier (e.g. `'plugin-approvals'`). */
  readonly pluginId: string
  /** Plugin-local stable slot identifier (e.g. `'approval-overlay'`). */
  readonly slotId: string
  /** Content hash of frontend assets; unchanged hash across L1 reloads preserves component mount. */
  readonly assetHash: string
  /** Named host mount point (e.g. `'dashboard.widgets'`, `'chat.composer'`). */
  readonly targetSlot: string
  /** Rendering strategy governing this registration. */
  readonly kind: SlotKind
  /** Bot-aware scope where this entry is eligible to render. */
  readonly scope: SlotScope
  /** Exact match key for `keyed` slots (use `'default'` for fallback renderer). */
  readonly matchKey?: string
  /** For `chain` slots: when `true`, renders above lower layers without unmounting them. */
  readonly overlay?: boolean
  /** Ascending display order for `list` slots. */
  readonly order?: number
  /** Descending precedence for `single` and `chain` slots. */
  readonly priority?: number
  /** Optional predicate restricting activation by platform/channel/session context. */
  readonly when?: (context: SlotContext) => boolean
  /** React component rendered inside an isolated `SlotErrorBoundary`. */
  readonly component: ComponentType<SlotRenderProps<TPayload>>
}

/** Registered slot entry carrying its deterministic `pluginId:slotId:assetHash` identifier. */
export interface SlotEntry<TPayload = unknown> extends SlotRegistrationInput<TPayload> {
  /** Deterministic stable key `${pluginId}:${slotId}:${assetHash}` preventing L1 remounts. */
  readonly id: string
}

/** Diagnostic record captured when a slot entry crashes or voluntarily abdicates. */
export interface SlotAbdicationRecord {
  /** Deterministic slot entry identifier that abdicated. */
  readonly entryId: string
  /** Human-readable failure or abdication reason. */
  readonly reason: string
  /** Raw error object when triggered by an ErrorBoundary. */
  readonly cause: unknown
  /** Epoch milliseconds when abdication occurred. */
  readonly abdicatedAt: number
}

/** Subscription listener notified whenever registry entries or abdications change. */
export type SlotRegistryListener = () => void

/**
 * Lightweight in-memory registry powering Elysia-AI's 4-kind x 3-scope `SlotCore`.
 */
export interface SlotCoreRegistry {
  /** Register (or idempotently refresh) an extension slot entry; returns its disposer. */
  register<TPayload = unknown>(entry: SlotRegistrationInput<TPayload>): () => void
  /** Mark a deterministic entry ID as abdicated so host slots degrade safely. */
  abdicate(entryId: string, error: unknown): void
  /** Clear abdication state for a deterministic entry ID (used by inline Retry action). */
  resetAbdication(entryId: string): void
  /** Check whether a deterministic entry ID is currently abdicated. */
  isAbdicated(entryId: string): boolean
  /** Read the abdication diagnostic record for an entry ID, if abdicated. */
  getAbdication(entryId: string): SlotAbdicationRecord | undefined
  /** Resolve active healthy candidates for a given mount point, kind, scope, and optional key. */
  resolve(
    targetSlot: string,
    kind: SlotKind,
    context: SlotContext,
    matchKey?: string,
  ): readonly SlotEntry[]
  /** List all matching candidates including abdicated ones (for inline retry UI in list/keyed). */
  listMatchingEntries(
    targetSlot: string,
    kind: SlotKind,
    context: SlotContext,
    matchKey?: string,
  ): readonly SlotEntry[]
  /** Subscribe to registry mutations (compatible with React 19 `useSyncExternalStore`). */
  subscribe(listener: SlotRegistryListener): () => void
  /** Return monotonic revision counter for `useSyncExternalStore` snapshot stability. */
  getRevision(): number
}

/**
 * Construct the deterministic stable slot entry ID `pluginId:slotId:assetHash`.
 *
 * @param pluginId - Owning plugin identifier.
 * @param slotId - Plugin-local slot name.
 * @param assetHash - Content hash of the plugin's frontend asset bundle.
 * @returns Deterministic colon-delimited entry identifier.
 */
export function buildDeterministicSlotId(
  pluginId: string,
  slotId: string,
  assetHash: string,
): string {
  return `${pluginId}${SLOT_ID_SEPARATOR}${slotId}${SLOT_ID_SEPARATOR}${assetHash}`
}

function formatAbdicationReason(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string' && error.trim().length > 0) return error
  return 'Slot component abdicated unexpectedly'
}

function compareByPriorityDesc(left: SlotEntry, right: SlotEntry): number {
  const priorityDiff =
    (right.priority ?? DEFAULT_SLOT_PRIORITY) - (left.priority ?? DEFAULT_SLOT_PRIORITY)
  if (priorityDiff !== 0) return priorityDiff
  const orderDiff = (left.order ?? DEFAULT_SLOT_ORDER) - (right.order ?? DEFAULT_SLOT_ORDER)
  return orderDiff !== 0 ? orderDiff : left.id.localeCompare(right.id)
}

function compareByOrderAsc(left: SlotEntry, right: SlotEntry): number {
  const orderDiff = (left.order ?? DEFAULT_SLOT_ORDER) - (right.order ?? DEFAULT_SLOT_ORDER)
  if (orderDiff !== 0) return orderDiff
  const priorityDiff =
    (right.priority ?? DEFAULT_SLOT_PRIORITY) - (left.priority ?? DEFAULT_SLOT_PRIORITY)
  return priorityDiff !== 0 ? priorityDiff : left.id.localeCompare(right.id)
}

function isSameEntrySignature(existing: SlotEntry, incoming: SlotEntry): boolean {
  return (
    existing.id === incoming.id &&
    existing.targetSlot === incoming.targetSlot &&
    existing.kind === incoming.kind &&
    existing.scope === incoming.scope &&
    existing.matchKey === incoming.matchKey &&
    existing.overlay === incoming.overlay &&
    existing.order === incoming.order &&
    existing.priority === incoming.priority &&
    existing.component === incoming.component &&
    existing.when === incoming.when
  )
}

function isEntryMatchingContext(
  entry: SlotEntry,
  targetSlot: string,
  kind: SlotKind,
  context: SlotContext,
): boolean {
  if (entry.targetSlot !== targetSlot || entry.kind !== kind || entry.scope !== context.scope) {
    return false
  }
  return entry.when ? entry.when(context) : true
}

function selectKeyedEntries(
  candidates: readonly SlotEntry[],
  matchKey: string | undefined,
): readonly SlotEntry[] {
  const exactMatches =
    matchKey !== undefined ? candidates.filter((entry) => entry.matchKey === matchKey) : []
  if (exactMatches.length > 0) return exactMatches.slice(0, 1)
  return candidates.filter((entry) => entry.matchKey === DEFAULT_KEYED_FALLBACK).slice(0, 1)
}

function selectChainLayers(healthyEntries: readonly SlotEntry[]): readonly SlotEntry[] {
  const topEntry = healthyEntries[0]
  if (!topEntry) return []
  if (!topEntry.overlay) return [topEntry]

  const activeLayers: SlotEntry[] = []
  for (const entry of healthyEntries) {
    activeLayers.push(entry)
    if (!entry.overlay) break
  }
  return activeLayers
}

class SlotCoreRegistryImpl implements SlotCoreRegistry {
  readonly #entries = new Map<string, SlotEntry>()
  readonly #refCounts = new Map<string, number>()
  readonly #abdications = new Map<string, SlotAbdicationRecord>()
  readonly #listeners = new Set<SlotRegistryListener>()
  #revision = 0

  #notifyListeners(): void {
    this.#revision += 1
    for (const listener of this.#listeners) {
      listener()
    }
  }

  #releaseEntryRef(id: string): void {
    const remaining = (this.#refCounts.get(id) ?? 1) - 1
    if (remaining > 0) {
      this.#refCounts.set(id, remaining)
      return
    }
    this.#refCounts.delete(id)
    if (this.#entries.delete(id)) {
      this.#notifyListeners()
    }
  }

  register<TPayload = unknown>(input: SlotRegistrationInput<TPayload>): () => void {
    const id = buildDeterministicSlotId(input.pluginId, input.slotId, input.assetHash)
    const entry: SlotEntry = { ...input, id } as SlotEntry
    const existing = this.#entries.get(id)
    this.#refCounts.set(id, (this.#refCounts.get(id) ?? 0) + 1)

    // Unchanged deterministic ID + identical signature during L1 reload causes zero churn.
    if (!existing || !isSameEntrySignature(existing, entry)) {
      this.#entries.set(id, entry)
      this.#notifyListeners()
    }

    let isDisposed = false
    return () => {
      if (isDisposed) return
      isDisposed = true
      this.#releaseEntryRef(id)
    }
  }

  abdicate(entryId: string, error: unknown): void {
    this.#abdications.set(entryId, {
      entryId,
      reason: formatAbdicationReason(error),
      cause: error,
      abdicatedAt: Date.now(),
    })
    this.#notifyListeners()
  }

  resetAbdication(entryId: string): void {
    if (this.#abdications.delete(entryId)) {
      this.#notifyListeners()
    }
  }

  isAbdicated(entryId: string): boolean {
    return this.#abdications.has(entryId)
  }

  getAbdication(entryId: string): SlotAbdicationRecord | undefined {
    return this.#abdications.get(entryId)
  }

  listMatchingEntries(
    targetSlot: string,
    kind: SlotKind,
    context: SlotContext,
    matchKey?: string,
  ): readonly SlotEntry[] {
    const matched: SlotEntry[] = []
    for (const entry of this.#entries.values()) {
      if (isEntryMatchingContext(entry, targetSlot, kind, context)) {
        matched.push(entry)
      }
    }
    const sorted =
      kind === SlotKind.LIST ? matched.sort(compareByOrderAsc) : matched.sort(compareByPriorityDesc)
    return kind === SlotKind.KEYED ? selectKeyedEntries(sorted, matchKey) : sorted
  }

  resolve(
    targetSlot: string,
    kind: SlotKind,
    context: SlotContext,
    matchKey?: string,
  ): readonly SlotEntry[] {
    const allMatched = this.listMatchingEntries(targetSlot, kind, context, matchKey)
    const healthy = allMatched.filter((entry) => !this.#abdications.has(entry.id))

    if (kind === SlotKind.SINGLE) return healthy.slice(0, 1)
    if (kind === SlotKind.CHAIN) return selectChainLayers(healthy)
    if (kind === SlotKind.KEYED && healthy.length === 0 && matchKey !== DEFAULT_KEYED_FALLBACK) {
      return this.listMatchingEntries(targetSlot, kind, context, DEFAULT_KEYED_FALLBACK).filter(
        (entry) => !this.#abdications.has(entry.id),
      )
    }
    return healthy
  }

  subscribe = (listener: SlotRegistryListener): (() => void) => {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  getRevision = (): number => this.#revision
}

/**
 * Create an isolated {@link SlotCoreRegistry} instance for hosting extensible UI slots.
 *
 * @returns New registry implementing `single`, `list`, `keyed`, and `chain` resolution.
 */
export function createSlotRegistry(): SlotCoreRegistry {
  return new SlotCoreRegistryImpl()
}

/** Shared singleton `SlotCoreRegistry` used across the built-in Studio workbench. */
export const defaultSlotRegistry: SlotCoreRegistry = createSlotRegistry()
