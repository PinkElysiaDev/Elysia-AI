import type { WebuiSlotRegistration } from '@elysia-ai/webui/contracts'
import { type ComponentType, createContext, createElement, type JSX, useContext } from 'react'
import {
  buildDeterministicSlotId,
  defaultSlotRegistry,
  type SlotContext,
  type SlotCoreRegistry,
  SlotKind,
  type SlotRenderProps,
  SlotScope,
} from './slot-core.ts'

/** Current stable major API version supported by the `SlotCore` third-party extension SDK. */
export const SLOT_SDK_API_VERSION = 1 as const

/** Exhaustive list of major SDK versions supported by this control plane host. */
export const SUPPORTED_SLOT_SDK_VERSIONS: readonly number[] = Object.freeze([SLOT_SDK_API_VERSION])

const VALID_EXTENSION_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/
const DEFAULT_SDK_THEME: SlotExtensionTheme = 'light'
const VALID_SLOT_KINDS: ReadonlySet<SlotKind> = new Set([
  SlotKind.SINGLE,
  SlotKind.LIST,
  SlotKind.KEYED,
  SlotKind.CHAIN,
])
const VALID_SLOT_SCOPES: ReadonlySet<SlotScope> = new Set([
  SlotScope.ROOT,
  SlotScope.CHANNEL,
  SlotScope.SESSION,
])

/** Machine-readable error codes emitted by the `SlotCore` third-party extension SDK. */
export const SlotExtensionSdkErrorCode = {
  VERSION_UNSUPPORTED: 'SLOT_SDK_VERSION_UNSUPPORTED',
  INVALID_EXTENSION: 'SLOT_SDK_INVALID_EXTENSION',
  INVALID_SLOT: 'SLOT_SDK_INVALID_SLOT',
  DUPLICATE_SLOT: 'SLOT_SDK_DUPLICATE_SLOT',
  MISSING_CONTEXT: 'SLOT_SDK_MISSING_CONTEXT',
} as const

/** Union of canonical {@link SlotExtensionSdkErrorCode} strings. */
export type SlotExtensionSdkErrorCode =
  (typeof SlotExtensionSdkErrorCode)[keyof typeof SlotExtensionSdkErrorCode]

/** Read-only Studio color theme exposed to third-party slot extensions. */
export type SlotExtensionTheme = 'light' | 'dark'

/** Structured error thrown when extension definition, version negotiation, or hook usage fails. */
export class SlotExtensionSdkError extends Error {
  readonly code: SlotExtensionSdkErrorCode
  readonly pluginId?: string

  /**
   * Construct a typed SDK validation or version negotiation error.
   *
   * @param code - Canonical {@link SlotExtensionSdkErrorCode}.
   * @param message - Actionable diagnostic description.
   * @param pluginId - Optional offending plugin identifier.
   */
  constructor(code: SlotExtensionSdkErrorCode, message: string, pluginId?: string) {
    super(message)
    this.name = 'SlotExtensionSdkError'
    this.code = code
    this.pluginId = pluginId
  }
}

/** Frozen read-only context value exposed to third-party slot components via SDK hooks. */
export interface ReadonlySlotExtensionContext {
  /** Owning plugin identifier of the mounted slot. */
  readonly pluginId: string
  /** Plugin-local slot identifier. */
  readonly slotId: string
  /** Deterministic `pluginId:slotId:assetHash` identifier. */
  readonly entryId: string
  /** Frozen Bot-Aware scope coordinates (`root`, `channel`, or `session`). */
  readonly slotContext: Readonly<SlotContext>
  /** Active read-only Studio color theme (`'light'` or `'dark'`). */
  readonly theme: SlotExtensionTheme
  /** Voluntarily abdicate control to the next fallback candidate. */
  readonly abdicate: (reason?: string) => void
}

/** Diagnostic record emitted when a third-party slot faults and automatically abdicates. */
export interface SlotExtensionFaultEvent {
  readonly pluginId: string
  readonly slotId: string
  readonly entryId: string
  readonly phase: 'predicate' | 'render'
  readonly reason: string
  readonly cause: unknown
}

/** Single slot contribution declared inside a third-party extension bundle. */
export interface ElysiaSlotExtensionSlotSpec<TPayload = unknown> {
  /** Plugin-local stable slot identifier. */
  readonly slotId: string
  /** Named host mount point (e.g. `'dashboard.widgets'`, `'chat.composer'`). */
  readonly targetSlot: string
  /** Rendering strategy governing this slot (`single`, `list`, `keyed`, `chain`). */
  readonly kind: SlotKind
  /** Bot-Aware scope level (`root`, `channel`, `session`). */
  readonly scope: SlotScope
  /** Optional exact match key for `keyed` slots. */
  readonly matchKey?: string
  /** For `chain` slots: render above lower layers without unmounting base layers. */
  readonly overlay?: boolean
  /** Ascending sort order for `list` slots. */
  readonly order?: number
  /** Descending precedence for `single` and `chain` slots. */
  readonly priority?: number
  /** Optional predicate restricting activation; thrown errors trigger automatic abdication. */
  readonly when?: (context: Readonly<SlotContext>) => boolean
  /** React component rendered inside an isolated `SlotErrorBoundary`. */
  readonly component: ComponentType<SlotRenderProps<TPayload>>
  /** Optional manifest metadata hint aligning with `@elysia-ai/webui` slot registrations. */
  readonly manifestHint?: Pick<WebuiSlotRegistration, 'title' | 'kind' | 'mcpAppId'>
}

/** Raw extension bundle definition accepted by {@link defineElysiaSlotExtension}. */
export interface ElysiaSlotExtensionDefinition {
  /** Required SDK major version negotiated against {@link SLOT_SDK_API_VERSION}. */
  readonly sdkVersion: number
  /** Owning plugin identifier matching `[a-zA-Z0-9._-]{1,64}`. */
  readonly pluginId: string
  /** Deterministic asset content hash preserving mounts across L1 reloads. */
  readonly assetHash: string
  /** Optional human-readable extension display title. */
  readonly displayName?: string
  /** Non-empty list of slots contributed by this extension. */
  readonly slots: readonly ElysiaSlotExtensionSlotSpec<never>[]
}

/** Validated, frozen third-party slot extension bundle ready for registration. */
export interface ElysiaSlotExtension extends ElysiaSlotExtensionDefinition {
  /** Negotiated host SDK major version verified during definition. */
  readonly negotiatedSdkVersion: typeof SLOT_SDK_API_VERSION
}

/** Options configuring {@link registerExtensionSlots}. */
export interface RegisterExtensionSlotsOptions {
  /** Target {@link SlotCoreRegistry}; defaults to {@link defaultSlotRegistry}. */
  readonly registry?: SlotCoreRegistry
  /** Optional read-only theme resolver; defaults to reading `[data-theme]` or `'light'`. */
  readonly getTheme?: () => SlotExtensionTheme
  /** Optional callback notified whenever an extension slot faults and abdicates. */
  readonly onSlotFault?: (fault: SlotExtensionFaultEvent) => void
}

/** Cleanup handle returned by {@link registerExtensionSlots}. */
export interface RegisteredExtensionHandle {
  readonly pluginId: string
  readonly assetHash: string
  readonly sdkVersion: number
  readonly entryIds: readonly string[]
  /** Idempotently unregister every slot contributed by this extension. */
  readonly dispose: () => void
}

const SlotExtensionReactContext = createContext<ReadonlySlotExtensionContext | null>(null)

// Preserves wrapper component identity across L1 reloads with identical `pluginId:slotId:assetHash`.
const defaultWrapperCache = new WeakMap<
  ComponentType<SlotRenderProps<unknown>>,
  Map<string, ComponentType<SlotRenderProps<unknown>>>
>()

function isSafeIdentifier(value: string): boolean {
  return VALID_EXTENSION_ID_PATTERN.test(value) && value !== '.' && value !== '..'
}

function readDocumentTheme(): SlotExtensionTheme {
  if (typeof document === 'undefined') return DEFAULT_SDK_THEME
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : DEFAULT_SDK_THEME
}

/**
 * Check whether `sdkVersion` is supported by this control plane host.
 *
 * @param sdkVersion - Candidate major SDK version requested by a third-party extension.
 * @returns `true` if `sdkVersion` is in {@link SUPPORTED_SLOT_SDK_VERSIONS}.
 */
export function isSupportedSlotSdkVersion(sdkVersion: number): boolean {
  return Number.isInteger(sdkVersion) && SUPPORTED_SLOT_SDK_VERSIONS.includes(sdkVersion)
}

/**
 * Assert fail-closed SDK version compatibility between a third-party extension and host.
 *
 * @param pluginId - Owning plugin identifier included in diagnostics.
 * @param sdkVersion - SDK major version requested by the extension.
 * @throws {SlotExtensionSdkError} With `SLOT_SDK_VERSION_UNSUPPORTED` when incompatible.
 */
export function assertCompatibleSlotSdkVersion(pluginId: string, sdkVersion: number): void {
  if (!isSupportedSlotSdkVersion(sdkVersion)) {
    throw new SlotExtensionSdkError(
      SlotExtensionSdkErrorCode.VERSION_UNSUPPORTED,
      `Extension "${pluginId}" requires SlotCore SDK v${String(sdkVersion)}, but host supports [${SUPPORTED_SLOT_SDK_VERSIONS.join(', ')}]`,
      pluginId,
    )
  }
}

function validateExtensionSlotSpec(
  pluginId: string,
  slot: ElysiaSlotExtensionSlotSpec<never>,
  seenSlotIds: Set<string>,
): void {
  if (!isSafeIdentifier(slot.slotId) || slot.targetSlot.trim().length === 0) {
    throw new SlotExtensionSdkError(
      SlotExtensionSdkErrorCode.INVALID_SLOT,
      `Extension "${pluginId}" contains a slot with invalid slotId or empty targetSlot`,
      pluginId,
    )
  }
  if (seenSlotIds.has(slot.slotId)) {
    throw new SlotExtensionSdkError(
      SlotExtensionSdkErrorCode.DUPLICATE_SLOT,
      `Extension "${pluginId}" declares duplicate slotId "${slot.slotId}"`,
      pluginId,
    )
  }
  seenSlotIds.add(slot.slotId)
  if (!VALID_SLOT_KINDS.has(slot.kind) || !VALID_SLOT_SCOPES.has(slot.scope)) {
    throw new SlotExtensionSdkError(
      SlotExtensionSdkErrorCode.INVALID_SLOT,
      `Extension "${pluginId}" slot "${slot.slotId}" has invalid kind or scope`,
      pluginId,
    )
  }
  if (typeof slot.component !== 'function') {
    throw new SlotExtensionSdkError(
      SlotExtensionSdkErrorCode.INVALID_SLOT,
      `Extension "${pluginId}" slot "${slot.slotId}" requires a React component function`,
      pluginId,
    )
  }
}

/**
 * Define, version-negotiate, validate, and freeze a third-party `SlotCore` extension bundle.
 *
 * @param definition - Third-party extension metadata and contributed slot specifications.
 * @returns Validated, frozen {@link ElysiaSlotExtension} ready for {@link registerExtensionSlots}.
 * @throws {SlotExtensionSdkError} On unsupported SDK version or invalid slot declarations.
 */
export function defineElysiaSlotExtension(
  definition: ElysiaSlotExtensionDefinition,
): ElysiaSlotExtension {
  if (!isSafeIdentifier(definition.pluginId) || definition.assetHash.trim().length === 0) {
    throw new SlotExtensionSdkError(
      SlotExtensionSdkErrorCode.INVALID_EXTENSION,
      'Slot extension requires a valid pluginId and non-empty assetHash',
      definition.pluginId,
    )
  }
  assertCompatibleSlotSdkVersion(definition.pluginId, definition.sdkVersion)
  if (definition.slots.length === 0) {
    throw new SlotExtensionSdkError(
      SlotExtensionSdkErrorCode.INVALID_EXTENSION,
      `Extension "${definition.pluginId}" must declare at least one slot`,
      definition.pluginId,
    )
  }

  const seenSlotIds = new Set<string>()
  const frozenSlots = definition.slots.map((slot) => {
    validateExtensionSlotSpec(definition.pluginId, slot, seenSlotIds)
    return Object.freeze({ ...slot })
  })

  return Object.freeze({
    ...definition,
    slots: Object.freeze(frozenSlots),
    negotiatedSdkVersion: SLOT_SDK_API_VERSION,
  })
}

interface SlotExtensionContextShellProps {
  readonly pluginId: string
  readonly slotId: string
  readonly entryId: string
  readonly component: ComponentType<SlotRenderProps<unknown>>
  readonly getTheme: () => SlotExtensionTheme
  readonly renderProps: SlotRenderProps<unknown>
}

function SlotExtensionContextShell(props: SlotExtensionContextShellProps): JSX.Element {
  const frozenSlotContext = Object.freeze({ ...props.renderProps.context })
  const readonlyContext: ReadonlySlotExtensionContext = Object.freeze({
    pluginId: props.pluginId,
    slotId: props.slotId,
    entryId: props.entryId,
    slotContext: frozenSlotContext,
    theme: props.getTheme(),
    abdicate: props.renderProps.abdicate,
  })
  return createElement(
    SlotExtensionReactContext.Provider,
    { value: readonlyContext },
    createElement(props.component, {
      context: frozenSlotContext,
      payload: props.renderProps.payload,
      abdicate: props.renderProps.abdicate,
    }),
  )
}

function createContextualSlotWrapper(
  pluginId: string,
  slotId: string,
  entryId: string,
  component: ComponentType<SlotRenderProps<unknown>>,
  getTheme: () => SlotExtensionTheme,
): ComponentType<SlotRenderProps<unknown>> {
  const wrapped: ComponentType<SlotRenderProps<unknown>> = (renderProps) =>
    createElement(SlotExtensionContextShell, {
      pluginId,
      slotId,
      entryId,
      component,
      getTheme,
      renderProps,
    })
  wrapped.displayName = `ElysiaSlotExtension(${pluginId}:${slotId})`
  return wrapped
}

function resolveSlotWrapper(
  pluginId: string,
  slotId: string,
  entryId: string,
  component: ComponentType<SlotRenderProps<unknown>>,
  customGetTheme: (() => SlotExtensionTheme) | undefined,
): ComponentType<SlotRenderProps<unknown>> {
  if (customGetTheme !== undefined) {
    return createContextualSlotWrapper(pluginId, slotId, entryId, component, customGetTheme)
  }
  let byEntryId = defaultWrapperCache.get(component)
  if (byEntryId === undefined) {
    byEntryId = new Map()
    defaultWrapperCache.set(component, byEntryId)
  }
  const cached = byEntryId.get(entryId)
  if (cached !== undefined) return cached
  const created = createContextualSlotWrapper(
    pluginId,
    slotId,
    entryId,
    component,
    readDocumentTheme,
  )
  byEntryId.set(entryId, created)
  return created
}

function wrapFaultIsolatedPredicate(
  entryId: string,
  predicate: ((context: Readonly<SlotContext>) => boolean) | undefined,
  registry: SlotCoreRegistry,
  predicateFaultEntryIds: Set<string>,
): ((context: SlotContext) => boolean) | undefined {
  if (predicate === undefined) return undefined
  return (context: SlotContext): boolean => {
    if (registry.isAbdicated(entryId)) return false
    try {
      return predicate(Object.freeze({ ...context }))
    } catch (error: unknown) {
      predicateFaultEntryIds.add(entryId)
      registry.abdicate(entryId, error)
      return false
    }
  }
}

function subscribeAbdicationFaults(
  registry: SlotCoreRegistry,
  pluginId: string,
  slotIdByEntryId: ReadonlyMap<string, string>,
  predicateFaultEntryIds: Set<string>,
  onSlotFault: ((fault: SlotExtensionFaultEvent) => void) | undefined,
): () => void {
  if (onSlotFault === undefined) return () => undefined
  const reportedAbdicatedAt = new Map<string, number>()

  return registry.subscribe(() => {
    for (const [entryId, slotId] of slotIdByEntryId.entries()) {
      const record = registry.getAbdication(entryId)
      if (record === undefined) {
        reportedAbdicatedAt.delete(entryId)
        continue
      }
      if (reportedAbdicatedAt.get(entryId) === record.abdicatedAt) continue
      reportedAbdicatedAt.set(entryId, record.abdicatedAt)
      const phase = predicateFaultEntryIds.delete(entryId) ? 'predicate' : 'render'
      onSlotFault({
        pluginId,
        slotId,
        entryId,
        phase,
        reason: record.reason,
        cause: record.cause,
      })
    }
  })
}

function registerSingleExtensionSlot(
  extension: ElysiaSlotExtension,
  slot: ElysiaSlotExtensionSlotSpec<never>,
  registry: SlotCoreRegistry,
  predicateFaultEntryIds: Set<string>,
  getTheme: (() => SlotExtensionTheme) | undefined,
): { readonly entryId: string; readonly dispose: () => void } {
  const entryId = buildDeterministicSlotId(extension.pluginId, slot.slotId, extension.assetHash)
  const wrappedComponent = resolveSlotWrapper(
    extension.pluginId,
    slot.slotId,
    entryId,
    slot.component as ComponentType<SlotRenderProps<unknown>>,
    getTheme,
  )
  const guardedWhen = wrapFaultIsolatedPredicate(
    entryId,
    slot.when,
    registry,
    predicateFaultEntryIds,
  )
  const dispose = registry.register({
    pluginId: extension.pluginId,
    slotId: slot.slotId,
    assetHash: extension.assetHash,
    targetSlot: slot.targetSlot,
    kind: slot.kind,
    scope: slot.scope,
    matchKey: slot.matchKey,
    overlay: slot.overlay,
    order: slot.order,
    priority: slot.priority,
    when: guardedWhen,
    component: wrappedComponent,
  })
  return { entryId, dispose }
}

/**
 * Register all slots declared by a validated {@link ElysiaSlotExtension} into `SlotCore`,
 * injecting read-only context hooks, L1 zero-unmount wrapper stability, and automatic
 * fault `abdicate` isolation for both predicate and render exceptions.
 *
 * @param extension - Validated extension bundle created by {@link defineElysiaSlotExtension}.
 * @param options - Optional target registry, read-only theme resolver, and fault callback.
 * @returns {@link RegisteredExtensionHandle} exposing deterministic entry IDs and `dispose()`.
 */
export function registerExtensionSlots(
  extension: ElysiaSlotExtension,
  options?: RegisterExtensionSlotsOptions,
): RegisteredExtensionHandle {
  assertCompatibleSlotSdkVersion(extension.pluginId, extension.sdkVersion)
  const registry = options?.registry ?? defaultSlotRegistry
  const predicateFaultEntryIds = new Set<string>()
  const disposers: Array<() => void> = []
  const entryIds: string[] = []
  const slotIdByEntryId = new Map<string, string>()

  for (const slot of extension.slots) {
    const registered = registerSingleExtensionSlot(
      extension,
      slot,
      registry,
      predicateFaultEntryIds,
      options?.getTheme,
    )
    entryIds.push(registered.entryId)
    slotIdByEntryId.set(registered.entryId, slot.slotId)
    disposers.push(registered.dispose)
  }

  const unsubscribeFaults = subscribeAbdicationFaults(
    registry,
    extension.pluginId,
    slotIdByEntryId,
    predicateFaultEntryIds,
    options?.onSlotFault,
  )

  let isDisposed = false
  return Object.freeze({
    pluginId: extension.pluginId,
    assetHash: extension.assetHash,
    sdkVersion: extension.sdkVersion,
    entryIds: Object.freeze(entryIds),
    dispose: () => {
      if (isDisposed) return
      isDisposed = true
      unsubscribeFaults()
      for (const disposeEntry of disposers) disposeEntry()
    },
  })
}

/**
 * Read the full frozen {@link ReadonlySlotExtensionContext} inside a third-party slot component.
 *
 * @returns Frozen read-only extension context (scope coordinates, theme, and `abdicate`).
 * @throws {SlotExtensionSdkError} With `SLOT_SDK_MISSING_CONTEXT` if called outside a slot.
 */
export function useSlotExtensionContext(): ReadonlySlotExtensionContext {
  const context = useContext(SlotExtensionReactContext)
  if (context === null) {
    throw new SlotExtensionSdkError(
      SlotExtensionSdkErrorCode.MISSING_CONTEXT,
      'useSlotExtensionContext() must be called inside a SlotCore extension component',
    )
  }
  return context
}

/**
 * Read the frozen Bot-Aware {@link SlotContext} coordinates (`scope`, `platform`, `guildId`,
 * `channelId`, `sessionId`) inside a third-party slot component.
 *
 * @returns Frozen read-only {@link SlotContext}.
 */
export function useReadonlySlotContext(): Readonly<SlotContext> {
  return useSlotExtensionContext().slotContext
}

/**
 * Read the active read-only Studio color theme (`'light'` or `'dark'`) inside a slot component.
 *
 * @returns Active {@link SlotExtensionTheme}.
 */
export function useSlotTheme(): SlotExtensionTheme {
  return useSlotExtensionContext().theme
}

/**
 * Retrieve the voluntary `abdicate` callback for the currently rendered extension slot.
 *
 * @returns Callback yielding control to the next fallback candidate.
 */
export function useSlotAbdicate(): (reason?: string) => void {
  return useSlotExtensionContext().abdicate
}
