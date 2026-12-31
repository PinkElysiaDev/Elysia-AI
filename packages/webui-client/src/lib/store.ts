import type {
  ControlPlaneApprovalItem,
  ControlPlaneBotSummary,
  ControlPlaneLogEntry,
  WsBaselinePayload,
} from '@elysia-ai/webui/contracts'
import { create } from 'zustand'
import { StudioPage, type StudioWsStatus } from '../components/StudioShell.tsx'
import type { PluginsHubTab } from './plugin-categories.ts'

/** Maximum live log entries retained in the client-side ring buffer. */
const MAX_LIVE_LOG_ENTRIES = 1000

const MAX_AGENT_EVENTS_PER_SESSION = 500
const MAX_STREAMING_DRAFTS_PER_SESSION = 20
const MAX_PLUGIN_INSTALL_LOGS = 500
const THEME_STORAGE_KEY = 'elysia:ui:theme'
const SIDEBAR_STORAGE_KEY = 'elysia:ui:sidebarCollapsed'
const COMPANION_WIDTH_STORAGE_KEY = 'elysia:ui:companionWidth:v2'

/** Default width (px) of the docked Agent companion split pane. */
export const DEFAULT_AGENT_COMPANION_WIDTH_PX = 560
/** Minimum resizable width (px) of the docked Agent companion split pane. */
export const MIN_AGENT_COMPANION_WIDTH_PX = 400
/** Maximum resizable width (px) of the docked Agent companion split pane. */
export const MAX_AGENT_COMPANION_WIDTH_PX = 920

const DEFAULT_THEME: StudioTheme = 'light'
const DARK_THEME: StudioTheme = 'dark'
const DEFAULT_WS_STATUS: StudioWsStatus = 'idle'
const DEFAULT_IS_SIDEBAR_COLLAPSED = true
const DEFAULT_PLUGINS_HUB_TAB: PluginsHubTab = 'all'
const DEFAULT_UNSAVED_DRAFT_LABEL = '当前表单'
const LEGACY_DRAFT_SOURCE_ID = '__legacy__'
const STORAGE_TRUE_VALUE = 'true'
const MAX_VISIBLE_TOASTS = 4
const INITIAL_TOAST_ID = 1
const DEFAULT_TOAST_TONE: StudioToastTone = 'info'
const PENDING_APPROVAL_STATUS = 'pending'
const DEFAULT_TOOL_CALL_INDEX = 0

const ASSISTANT_MESSAGE_EVENT_TYPE = 'assistant.message'
const TERMINAL_TURN_EVENT_TYPES: ReadonlySet<string> = new Set([
  'turn.end',
  'turn.completed',
  'turn.error',
  'turn.aborted',
])

/** Supported Studio color theme identifiers. */
export type StudioTheme = 'light' | 'dark'

/** High-frequency volatile telemetry level sample (e.g. 30Hz audio RMS/Peak). */
export interface VolatileLevelSample {
  readonly topic: string
  readonly rms: number
  readonly peak: number
  readonly updatedAt: number
}

/** Single streamed Agent event buffered in Zustand for 60Hz session rendering. */
export interface LiveAgentStreamEvent {
  readonly seq: number
  readonly sessionId: string
  readonly turnId?: string
  readonly stepId?: string
  readonly type: string
  readonly text?: string
  readonly thinking?: string
  readonly toolName?: string
  readonly status?: string
  readonly timestamp: number
  readonly payload?: Readonly<Record<string, unknown>>
}

/** Optional controls governing how {@link StudioStoreState.applyWsBaseline} reconciles live state. */
export interface ApplyWsBaselineOptions {
  /** When `true`, replaces buffered logs from a prior server epoch instead of merging by `seq`. */
  readonly isEpochChanged?: boolean
}

/** Single normalized ephemeral `agent.turnDelta` chunk ready for store accumulation. */
export interface AgentTurnDeltaInput {
  readonly sessionId: string
  readonly turnId: string
  readonly stepId: string
  readonly textDelta?: string
  readonly thinkingDelta?: string
  readonly toolName?: string
  readonly toolCallIndex?: number
  readonly toolCallId?: string
  readonly toolInputDelta?: string
  readonly isToolCallComplete?: boolean
  readonly isComplete?: boolean
  readonly timestamp: number
}

/** Accumulated partial tool call payload streamed during an in-flight turn step. */
export interface StreamingToolCallDraft {
  readonly index: number
  readonly id: string
  readonly name: string
  readonly partialJson: string
  readonly isComplete: boolean
}

/** In-flight streaming draft accumulated from volatile `agent.turnDelta` chunks. */
export interface StreamingAgentDraft {
  readonly sessionId: string
  readonly turnId: string
  readonly stepId: string
  readonly text: string
  readonly thinking: string
  readonly toolName?: string
  readonly toolCalls?: readonly StreamingToolCallDraft[]
  readonly isComplete: boolean
  readonly updatedAt: number
}

/** Selected plan artifact displayed inside the peer right-side plan detail card. */
export interface ActivePlanSelection {
  readonly sessionId: string
  readonly planId: string
}

/** Lifecycle status of a projected chat implementation plan. */
export type StudioPlanStatus = 'streaming' | 'pending' | 'executed' | 'superseded'

/** Summary of a single chat implementation plan rendered in the peer detail pane. */
export interface StudioPlanSummary {
  readonly planId: string
  readonly title: string
  readonly plan: string
  readonly status: StudioPlanStatus
}

/** Snapshot of the active `/chat` plan projection surfaced to `App.tsx` for peer card rendering. */
export interface ActiveChatPlanSnapshot {
  readonly sessionId: string
  readonly plansById: ReadonlyMap<string, StudioPlanSummary>
  readonly isReadOnly: boolean
  readonly isSubmitting: boolean
  readonly onExecutePlan: (planId: string) => void
  readonly onDismissPlan?: (planId: string) => void
}

/** Single streamed log line emitted by WS `plugin.install.log` during install/uninstall jobs. */
export interface PluginInstallLogEntry {
  readonly jobId: string
  readonly action: 'install' | 'uninstall'
  readonly packageSpec: string
  readonly stream: 'stdout' | 'stderr' | 'system'
  readonly line: string
  readonly timestamp: number
  readonly done?: boolean
  readonly ok?: boolean
}

/** Visual tone of a floating toast notification. */
export type StudioToastTone = 'info' | 'success' | 'warn' | 'error'

/** Floating, non-blocking feedback message rendered by the global toaster. */
export interface StudioToast {
  readonly id: number
  readonly tone: StudioToastTone
  readonly message: string
  readonly description?: string
}

/** Payload accepted by {@link StudioStoreState.pushToast}. */
export interface StudioToastInput {
  readonly message: string
  readonly tone?: StudioToastTone
  readonly description?: string
}

/** Single modified field or section recorded for unsaved-draft diff preview and one-click jump. */
export interface UnsavedDraftChangeItem {
  readonly id: string
  readonly label: string
  readonly sectionTitle?: string
  readonly summary?: string
  readonly onLocate?: () => void
}

/** Keyed unsaved-draft entry owned by a single editor or workbench tab. */
export interface UnsavedDraftEntry {
  readonly sourceId: string
  readonly label: string
  readonly changes: readonly UnsavedDraftChangeItem[]
}

/** Structured detail record shown inside the slide-over Inspector drawer. */
export interface StudioInspectorRecord {
  readonly title: string
  readonly subtitle?: string
  readonly fields: Readonly<Record<string, unknown>>
}

/**
 * Zustand v5 store owning strictly client UI preferences and high-frequency WS live slices.
 * Server-persisted entities (config snapshots, plugin tables, revisions, DB rows) live solely
 * in TanStack Query to prevent Dual Source of Truth drift.
 */
export interface StudioStoreState {
  // --- Connection & build version slice ---
  readonly wsStatus: StudioWsStatus
  readonly lastSeq: number | null
  readonly serverEpoch: string | null
  readonly reconnectAttempt: number
  readonly nextRetryMs: number
  readonly localBuildHash: string | null
  readonly remoteBuildHash: string | null
  readonly hasBuildUpdate: boolean
  readonly systemNotice: string | null

  // --- High-frequency WS live slices ---
  readonly liveLogs: readonly ControlPlaneLogEntry[]
  readonly pendingApprovals: readonly ControlPlaneApprovalItem[]
  readonly liveBots: Readonly<Record<string, ControlPlaneBotSummary>>
  readonly liveAgentEventsBySession: Readonly<Record<string, readonly LiveAgentStreamEvent[]>>
  readonly streamingDraftsBySession: Readonly<Record<string, readonly StreamingAgentDraft[]>>
  readonly volatileLevels: Readonly<Record<string, VolatileLevelSample>>
  readonly pluginInstallLogs: readonly PluginInstallLogEntry[]

  // --- Client UI preferences & transient drawers ---
  readonly activePage: StudioPage
  readonly pluginsHubTab: PluginsHubTab
  readonly selectedPluginId: string | null
  readonly activeCustomNavPageId: string | null
  readonly theme: StudioTheme
  readonly isSidebarCollapsed: boolean
  readonly isCommandPaletteOpen: boolean
  readonly isInspectorOpen: boolean
  readonly inspectorRecord: StudioInspectorRecord | null
  readonly isAgentCompanionOpen: boolean
  readonly agentCompanionWidthPx: number
  readonly agentCompanionSessionId: string | null
  readonly activePlanSelection: ActivePlanSelection | null
  readonly activeChatPlanSnapshot: ActiveChatPlanSnapshot | null
  readonly hasUnsavedDraft: boolean
  readonly unsavedDraftLabel: string | null
  readonly unsavedDrafts: Readonly<Record<string, UnsavedDraftEntry>>
  /** Monotonic counter incremented when global unsaved drafts are discarded so mounted editors reset to baseline. */
  readonly draftDiscardNonce: number
  readonly toasts: readonly StudioToast[]

  // --- Actions ---
  readonly setWsConnectionState: (patch: {
    readonly wsStatus?: StudioWsStatus
    readonly lastSeq?: number | null
    readonly serverEpoch?: string | null
    readonly reconnectAttempt?: number
    readonly nextRetryMs?: number
  }) => void
  readonly recordServerBuildHash: (serverHash: string, pinnedLocalHash?: string | null) => void
  readonly setSystemNotice: (notice: string | null) => void
  readonly applyWsBaseline: (baseline: WsBaselinePayload, options?: ApplyWsBaselineOptions) => void
  readonly appendLiveLogs: (entries: readonly ControlPlaneLogEntry[]) => void
  readonly clearLiveLogs: () => void
  readonly upsertBotStatus: (bot: ControlPlaneBotSummary) => void
  readonly upsertApprovalItem: (item: ControlPlaneApprovalItem) => void
  readonly resolveApprovalItem: (approvalId: string) => void
  readonly appendAgentStreamBatch: (events: readonly LiveAgentStreamEvent[]) => void
  readonly appendAgentTurnDeltaBatch: (deltas: readonly AgentTurnDeltaInput[]) => void
  readonly recordVolatileLevel: (topic: string, sample: VolatileLevelSample) => void
  readonly appendPluginInstallLog: (entry: PluginInstallLogEntry) => void
  readonly clearPluginInstallLogs: () => void
  readonly setActivePage: (page: StudioPage) => void
  readonly setPluginsHubTab: (tab: PluginsHubTab) => void
  readonly openPluginsHub: (tab?: PluginsHubTab) => void
  readonly openPluginDetail: (pluginOrEntryId: string) => void
  readonly closePluginDetail: () => void
  readonly openCustomNavPage: (pageId: string) => void
  readonly toggleTheme: () => void
  readonly toggleSidebar: () => void
  readonly setSidebarCollapsed: (isCollapsed: boolean, shouldPersist?: boolean) => void
  readonly setCommandPaletteOpen: (isOpen: boolean) => void
  readonly openInspector: (record: StudioInspectorRecord) => void
  readonly closeInspector: () => void
  readonly toggleInspector: () => void
  readonly toggleAgentCompanion: () => void
  readonly setAgentCompanionOpen: (isOpen: boolean) => void
  readonly setAgentCompanionWidthPx: (widthPx: number) => void
  readonly setAgentCompanionSessionId: (sessionId: string | null) => void
  readonly openPlanSelection: (sessionId: string, planId: string) => void
  readonly closePlanSelection: () => void
  readonly setActiveChatPlanSnapshot: (snapshot: ActiveChatPlanSnapshot | null) => void
  readonly upsertUnsavedDraft: (entry: UnsavedDraftEntry) => void
  readonly removeUnsavedDraft: (sourceId: string) => void
  readonly clearAllUnsavedDrafts: () => void
  readonly setUnsavedDraft: (isDirty: boolean, label?: string | null) => void
  /** Show a floating toast and return its id (oldest toasts drop beyond the visible cap). */
  readonly pushToast: (toast: StudioToastInput) => number
  readonly dismissToast: (toastId: number) => void
}

function readStorageItem(key: string): string | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function readStoredTheme(): StudioTheme {
  return readStorageItem(THEME_STORAGE_KEY) === DARK_THEME ? DARK_THEME : DEFAULT_THEME
}

/**
 * Check whether the operator has explicitly persisted a sidebar collapse/expand preference.
 *
 * @returns `true` when a stored preference exists in `localStorage`.
 */
export function hasStoredSidebarPreference(): boolean {
  return readStorageItem(SIDEBAR_STORAGE_KEY) !== null
}

function isStoredSidebarCollapsed(): boolean {
  const stored = readStorageItem(SIDEBAR_STORAGE_KEY)
  return stored === null ? DEFAULT_IS_SIDEBAR_COLLAPSED : stored === STORAGE_TRUE_VALUE
}

/**
 * Clamp a requested Agent companion split-pane width into the supported pixel bounds.
 *
 * @param widthPx - Raw width candidate in CSS pixels.
 * @returns Rounded pixel width clamped to `[MIN_AGENT_COMPANION_WIDTH_PX, MAX_AGENT_COMPANION_WIDTH_PX]`.
 */
export function clampAgentCompanionWidthPx(widthPx: number): number {
  if (!Number.isFinite(widthPx)) return DEFAULT_AGENT_COMPANION_WIDTH_PX
  return Math.min(
    MAX_AGENT_COMPANION_WIDTH_PX,
    Math.max(MIN_AGENT_COMPANION_WIDTH_PX, Math.round(widthPx)),
  )
}

function readStoredCompanionWidthPx(): number {
  const stored = readStorageItem(COMPANION_WIDTH_STORAGE_KEY)
  if (stored === null) return DEFAULT_AGENT_COMPANION_WIDTH_PX
  return clampAgentCompanionWidthPx(Number.parseFloat(stored))
}

function persistNonSensitivePreference(key: string, value: string): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // Ignore storage quota or private-mode write restrictions for non-essential UI prefs.
  }
}

function clampTail<T>(items: readonly T[], maxLength: number): readonly T[] {
  return items.length > maxLength ? items.slice(items.length - maxLength) : items
}

function buildBotKey(bot: ControlPlaneBotSummary): string {
  return `${bot.platform}:${bot.botId}`
}

function mergeLogRingBuffer(
  existing: readonly ControlPlaneLogEntry[],
  incoming: readonly ControlPlaneLogEntry[],
): readonly ControlPlaneLogEntry[] {
  if (incoming.length === 0) return existing
  const bySeq = new Map<number, ControlPlaneLogEntry>()
  for (const entry of existing) bySeq.set(entry.seq, entry)
  for (const entry of incoming) bySeq.set(entry.seq, entry)
  const sorted = Array.from(bySeq.values()).sort((left, right) => left.seq - right.seq)
  return clampTail(sorted, MAX_LIVE_LOG_ENTRIES)
}

function indexBotsByKey(
  bots: readonly ControlPlaneBotSummary[],
): Readonly<Record<string, ControlPlaneBotSummary>> {
  const indexed: Record<string, ControlPlaneBotSummary> = {}
  for (const bot of bots) {
    indexed[buildBotKey(bot)] = bot
  }
  return indexed
}

function mergeAgentEventBatch(
  existing: Readonly<Record<string, readonly LiveAgentStreamEvent[]>>,
  incoming: readonly LiveAgentStreamEvent[],
): Readonly<Record<string, readonly LiveAgentStreamEvent[]>> {
  if (incoming.length === 0) return existing
  const nextMap: Record<string, readonly LiveAgentStreamEvent[]> = { ...existing }
  for (const event of incoming) {
    const currentList = nextMap[event.sessionId] ?? []
    const existingIndex =
      event.seq > 0 ? currentList.findIndex((existingEvent) => existingEvent.seq === event.seq) : -1
    const combined =
      existingIndex >= 0
        ? currentList.map((existingEvent, index) =>
            index === existingIndex ? event : existingEvent,
          )
        : [...currentList, event]
    nextMap[event.sessionId] = clampTail(combined, MAX_AGENT_EVENTS_PER_SESSION)
  }
  return nextMap
}

function isMatchingDraftStep(draftStepId: string, eventStepId: string | undefined): boolean {
  if (eventStepId === undefined || eventStepId.length === 0 || draftStepId.length === 0) {
    return true
  }
  return draftStepId === eventStepId
}

function isDraftClearingEvent(event: LiveAgentStreamEvent): boolean {
  return (
    Boolean(event.turnId) &&
    (TERMINAL_TURN_EVENT_TYPES.has(event.type) || event.type === ASSISTANT_MESSAGE_EVENT_TYPE)
  )
}

function shouldPruneDraftForEvent(
  draft: StreamingAgentDraft,
  event: LiveAgentStreamEvent,
): boolean {
  if (draft.turnId !== event.turnId) return false
  if (TERMINAL_TURN_EVENT_TYPES.has(event.type)) return true
  return (
    event.type === ASSISTANT_MESSAGE_EVENT_TYPE && isMatchingDraftStep(draft.stepId, event.stepId)
  )
}

function pruneSettledStreamingDrafts(
  existing: Readonly<Record<string, readonly StreamingAgentDraft[]>>,
  incoming: readonly LiveAgentStreamEvent[],
): Readonly<Record<string, readonly StreamingAgentDraft[]>> {
  let nextMap: Record<string, readonly StreamingAgentDraft[]> | null = null
  for (const event of incoming) {
    if (!isDraftClearingEvent(event)) continue
    const source = nextMap ?? existing
    const drafts = source[event.sessionId]
    if (!drafts || drafts.length === 0) continue
    const remaining = drafts.filter((draft) => !shouldPruneDraftForEvent(draft, event))
    if (remaining.length === drafts.length) continue
    if (nextMap === null) nextMap = { ...existing }
    nextMap[event.sessionId] = remaining
  }
  return nextMap ?? existing
}

function mergeStreamingToolCallDraft(
  existingCalls: readonly StreamingToolCallDraft[] | undefined,
  delta: AgentTurnDeltaInput,
): readonly StreamingToolCallDraft[] | undefined {
  const hasToolChunk =
    delta.toolCallIndex !== undefined ||
    delta.toolCallId !== undefined ||
    delta.toolInputDelta !== undefined ||
    delta.isToolCallComplete === true
  if (!hasToolChunk && !delta.toolName) return existingCalls

  const index = delta.toolCallIndex ?? DEFAULT_TOOL_CALL_INDEX
  const currentList = [...(existingCalls ?? [])]
  const existingIndex = currentList.findIndex((item) => item.index === index)
  const previous = existingIndex >= 0 ? currentList[existingIndex] : undefined
  const updated: StreamingToolCallDraft = {
    index,
    id: delta.toolCallId ?? previous?.id ?? '',
    name: delta.toolName ?? previous?.name ?? '',
    partialJson: `${previous?.partialJson ?? ''}${delta.toolInputDelta ?? ''}`,
    isComplete: Boolean(delta.isToolCallComplete || previous?.isComplete),
  }
  if (existingIndex >= 0) {
    currentList[existingIndex] = updated
  } else {
    currentList.push(updated)
  }
  return currentList
}

function mergeStreamingTurnDeltaBatch(
  existing: Readonly<Record<string, readonly StreamingAgentDraft[]>>,
  incoming: readonly AgentTurnDeltaInput[],
): Readonly<Record<string, readonly StreamingAgentDraft[]>> {
  if (incoming.length === 0) return existing
  const nextMap: Record<string, readonly StreamingAgentDraft[]> = { ...existing }
  for (const delta of incoming) {
    const currentDrafts = [...(nextMap[delta.sessionId] ?? [])]
    const existingIndex = currentDrafts.findIndex(
      (draft) => draft.turnId === delta.turnId && draft.stepId === delta.stepId,
    )
    const previous = existingIndex >= 0 ? currentDrafts[existingIndex] : undefined
    const nextToolCalls = mergeStreamingToolCallDraft(previous?.toolCalls, delta)
    const updated: StreamingAgentDraft = {
      sessionId: delta.sessionId,
      turnId: delta.turnId,
      stepId: delta.stepId,
      text: `${previous?.text ?? ''}${delta.textDelta ?? ''}`,
      thinking: `${previous?.thinking ?? ''}${delta.thinkingDelta ?? ''}`,
      toolName: delta.toolName ?? previous?.toolName,
      ...(nextToolCalls !== undefined ? { toolCalls: nextToolCalls } : {}),
      isComplete: Boolean(delta.isComplete || previous?.isComplete),
      updatedAt: delta.timestamp,
    }
    if (existingIndex >= 0) {
      currentDrafts[existingIndex] = updated
    } else {
      currentDrafts.push(updated)
    }
    nextMap[delta.sessionId] = clampTail(currentDrafts, MAX_STREAMING_DRAFTS_PER_SESSION)
  }
  return nextMap
}

type StoreSetter = (
  partial: Partial<StudioStoreState> | ((state: StudioStoreState) => Partial<StudioStoreState>),
) => void

function buildConnectionSlice(set: StoreSetter) {
  return {
    wsStatus: DEFAULT_WS_STATUS,
    lastSeq: null as number | null,
    serverEpoch: null as string | null,
    reconnectAttempt: 0,
    nextRetryMs: 0,
    localBuildHash: null as string | null,
    remoteBuildHash: null as string | null,
    hasBuildUpdate: false,
    systemNotice: null as string | null,
    setWsConnectionState: (patch: {
      readonly wsStatus?: StudioWsStatus
      readonly lastSeq?: number | null
      readonly serverEpoch?: string | null
      readonly reconnectAttempt?: number
      readonly nextRetryMs?: number
    }) =>
      set((state) => ({
        wsStatus: patch.wsStatus ?? state.wsStatus,
        lastSeq: patch.lastSeq !== undefined ? patch.lastSeq : state.lastSeq,
        serverEpoch: patch.serverEpoch !== undefined ? patch.serverEpoch : state.serverEpoch,
        reconnectAttempt: patch.reconnectAttempt ?? state.reconnectAttempt,
        nextRetryMs: patch.nextRetryMs ?? state.nextRetryMs,
      })),
    recordServerBuildHash: (serverHash: string, pinnedLocalHash?: string | null) =>
      set((state) => {
        const effectiveLocal = pinnedLocalHash ?? state.localBuildHash ?? serverHash
        return {
          localBuildHash: effectiveLocal,
          remoteBuildHash: serverHash,
          hasBuildUpdate: effectiveLocal !== serverHash,
        }
      }),
    setSystemNotice: (notice: string | null) => set({ systemNotice: notice }),
  }
}

function buildLiveStreamSlice(set: StoreSetter) {
  return {
    liveLogs: [] as readonly ControlPlaneLogEntry[],
    pendingApprovals: [] as readonly ControlPlaneApprovalItem[],
    liveBots: {} as Readonly<Record<string, ControlPlaneBotSummary>>,
    liveAgentEventsBySession: {} as Readonly<Record<string, readonly LiveAgentStreamEvent[]>>,
    streamingDraftsBySession: {} as Readonly<Record<string, readonly StreamingAgentDraft[]>>,
    volatileLevels: {} as Readonly<Record<string, VolatileLevelSample>>,
    pluginInstallLogs: [] as readonly PluginInstallLogEntry[],
    applyWsBaseline: (baseline: WsBaselinePayload, options?: ApplyWsBaselineOptions) =>
      set((state) => ({
        liveLogs: mergeLogRingBuffer(
          options?.isEpochChanged ? [] : state.liveLogs,
          baseline.recentLogs,
        ),
        pendingApprovals: baseline.pendingApprovals.filter(
          (approval) => approval.status === PENDING_APPROVAL_STATUS,
        ),
        liveBots: indexBotsByKey(baseline.bots),
        liveAgentEventsBySession: {},
        streamingDraftsBySession: {},
      })),
    appendLiveLogs: (entries: readonly ControlPlaneLogEntry[]) =>
      set((state) => ({ liveLogs: mergeLogRingBuffer(state.liveLogs, entries) })),
    clearLiveLogs: () => set({ liveLogs: [] }),
    upsertBotStatus: (bot: ControlPlaneBotSummary) =>
      set((state) => ({ liveBots: { ...state.liveBots, [buildBotKey(bot)]: bot } })),
    upsertApprovalItem: (approval: ControlPlaneApprovalItem) =>
      set((state) => {
        const filtered = state.pendingApprovals.filter((existing) => existing.id !== approval.id)
        return {
          pendingApprovals:
            approval.status === PENDING_APPROVAL_STATUS ? [approval, ...filtered] : filtered,
        }
      }),
    resolveApprovalItem: (approvalId: string) =>
      set((state) => ({
        pendingApprovals: state.pendingApprovals.filter((approval) => approval.id !== approvalId),
      })),
    appendAgentStreamBatch: (events: readonly LiveAgentStreamEvent[]) =>
      set((state) => ({
        liveAgentEventsBySession: mergeAgentEventBatch(state.liveAgentEventsBySession, events),
        streamingDraftsBySession: pruneSettledStreamingDrafts(
          state.streamingDraftsBySession,
          events,
        ),
      })),
    appendAgentTurnDeltaBatch: (deltas: readonly AgentTurnDeltaInput[]) =>
      set((state) => ({
        streamingDraftsBySession: mergeStreamingTurnDeltaBatch(
          state.streamingDraftsBySession,
          deltas,
        ),
      })),
    recordVolatileLevel: (topic: string, sample: VolatileLevelSample) =>
      set((state) => ({ volatileLevels: { ...state.volatileLevels, [topic]: sample } })),
    appendPluginInstallLog: (entry: PluginInstallLogEntry) =>
      set((state) => ({
        pluginInstallLogs: clampTail([...state.pluginInstallLogs, entry], MAX_PLUGIN_INSTALL_LOGS),
      })),
    clearPluginInstallLogs: () => set({ pluginInstallLogs: [] }),
  }
}

const EMPTY_UNSAVED_DRAFTS_STATE = {
  unsavedDrafts: {} as Readonly<Record<string, UnsavedDraftEntry>>,
  hasUnsavedDraft: false,
  unsavedDraftLabel: null as string | null,
} as const

function deriveDraftFlags(drafts: Readonly<Record<string, UnsavedDraftEntry>>): {
  readonly hasUnsavedDraft: boolean
  readonly unsavedDraftLabel: string | null
} {
  const entries = Object.values(drafts)
  if (entries.length === 0) {
    return { hasUnsavedDraft: false, unsavedDraftLabel: null }
  }
  const latest = entries[entries.length - 1]
  return {
    hasUnsavedDraft: true,
    unsavedDraftLabel: latest?.label ?? DEFAULT_UNSAVED_DRAFT_LABEL,
  }
}

function buildUiSlice(set: StoreSetter) {
  return {
    activePage: StudioPage.CHAT as StudioPage,
    pluginsHubTab: DEFAULT_PLUGINS_HUB_TAB,
    selectedPluginId: null as string | null,
    activeCustomNavPageId: null as string | null,
    theme: readStoredTheme(),
    isSidebarCollapsed: isStoredSidebarCollapsed(),
    isCommandPaletteOpen: false,
    isInspectorOpen: false,
    inspectorRecord: null as StudioInspectorRecord | null,
    isAgentCompanionOpen: false,
    agentCompanionWidthPx: readStoredCompanionWidthPx(),
    agentCompanionSessionId: null as string | null,
    activePlanSelection: null as ActivePlanSelection | null,
    activeChatPlanSnapshot: null as ActiveChatPlanSnapshot | null,
    ...EMPTY_UNSAVED_DRAFTS_STATE,
    draftDiscardNonce: 0,
    setActivePage: (activePage: StudioPage) =>
      set({
        activePage,
        ...(activePage !== StudioPage.CUSTOM_NAV ? { activeCustomNavPageId: null } : {}),
        ...(activePage !== StudioPage.PLUGINS ? { selectedPluginId: null } : {}),
      }),
    setPluginsHubTab: (pluginsHubTab: PluginsHubTab) =>
      set({ pluginsHubTab, selectedPluginId: null }),
    openPluginsHub: (tab?: PluginsHubTab) =>
      set((state) => ({
        activePage: StudioPage.PLUGINS,
        pluginsHubTab: tab ?? state.pluginsHubTab,
        selectedPluginId: null,
        activeCustomNavPageId: null,
      })),
    openPluginDetail: (pluginOrEntryId: string) =>
      set({
        activePage: StudioPage.PLUGINS,
        selectedPluginId: pluginOrEntryId,
        activeCustomNavPageId: null,
      }),
    closePluginDetail: () => set({ selectedPluginId: null }),
    openCustomNavPage: (pageId: string) =>
      set({
        activePage: StudioPage.CUSTOM_NAV,
        activeCustomNavPageId: pageId,
        selectedPluginId: null,
      }),
    toggleTheme: () =>
      set((state) => {
        const nextTheme: StudioTheme = state.theme === DARK_THEME ? DEFAULT_THEME : DARK_THEME
        persistNonSensitivePreference(THEME_STORAGE_KEY, nextTheme)
        return { theme: nextTheme }
      }),
    toggleSidebar: () =>
      set((state) => {
        const isNextCollapsed = !state.isSidebarCollapsed
        persistNonSensitivePreference(SIDEBAR_STORAGE_KEY, String(isNextCollapsed))
        return { isSidebarCollapsed: isNextCollapsed }
      }),
    setSidebarCollapsed: (isCollapsed: boolean, shouldPersist = false) =>
      set(() => {
        if (shouldPersist) {
          persistNonSensitivePreference(SIDEBAR_STORAGE_KEY, String(isCollapsed))
        }
        return { isSidebarCollapsed: isCollapsed }
      }),
    setCommandPaletteOpen: (isCommandPaletteOpen: boolean) => set({ isCommandPaletteOpen }),
    openInspector: (inspectorRecord: StudioInspectorRecord) =>
      set({ isInspectorOpen: true, inspectorRecord }),
    closeInspector: () => set({ isInspectorOpen: false, inspectorRecord: null }),
    toggleInspector: () => set((state) => ({ isInspectorOpen: !state.isInspectorOpen })),
    toggleAgentCompanion: () =>
      set((state) => ({ isAgentCompanionOpen: !state.isAgentCompanionOpen })),
    setAgentCompanionOpen: (isAgentCompanionOpen: boolean) => set({ isAgentCompanionOpen }),
    setAgentCompanionWidthPx: (widthPx: number) =>
      set(() => {
        const clamped = clampAgentCompanionWidthPx(widthPx)
        persistNonSensitivePreference(COMPANION_WIDTH_STORAGE_KEY, String(clamped))
        return { agentCompanionWidthPx: clamped }
      }),
    setAgentCompanionSessionId: (agentCompanionSessionId: string | null) =>
      set({ agentCompanionSessionId }),
    openPlanSelection: (sessionId: string, planId: string) =>
      set({ activePlanSelection: { sessionId, planId } }),
    closePlanSelection: () => set({ activePlanSelection: null }),
    setActiveChatPlanSnapshot: (activeChatPlanSnapshot: ActiveChatPlanSnapshot | null) =>
      set({ activeChatPlanSnapshot }),
    upsertUnsavedDraft: (entry: UnsavedDraftEntry) =>
      set((state) => {
        const unsavedDrafts = { ...state.unsavedDrafts, [entry.sourceId]: entry }
        return { unsavedDrafts, ...deriveDraftFlags(unsavedDrafts) }
      }),
    removeUnsavedDraft: (sourceId: string) =>
      set((state) => {
        if (!(sourceId in state.unsavedDrafts)) return {}
        const nextDrafts: Record<string, UnsavedDraftEntry> = { ...state.unsavedDrafts }
        delete nextDrafts[sourceId]
        return { unsavedDrafts: nextDrafts, ...deriveDraftFlags(nextDrafts) }
      }),
    clearAllUnsavedDrafts: () =>
      set((state) => ({
        ...EMPTY_UNSAVED_DRAFTS_STATE,
        draftDiscardNonce: state.draftDiscardNonce + 1,
      })),
    setUnsavedDraft: (hasUnsavedDraft: boolean, label?: string | null) =>
      set((state) => {
        if (!hasUnsavedDraft) return EMPTY_UNSAVED_DRAFTS_STATE
        const unsavedDrafts: Record<string, UnsavedDraftEntry> = {
          ...state.unsavedDrafts,
          [LEGACY_DRAFT_SOURCE_ID]: {
            sourceId: LEGACY_DRAFT_SOURCE_ID,
            label: label ?? DEFAULT_UNSAVED_DRAFT_LABEL,
            changes: [],
          },
        }
        return { unsavedDrafts, ...deriveDraftFlags(unsavedDrafts) }
      }),
  }
}

function buildToastSlice(set: StoreSetter) {
  let nextToastId = INITIAL_TOAST_ID
  return {
    toasts: [] as readonly StudioToast[],
    pushToast: (toast: StudioToastInput): number => {
      const toastId = nextToastId
      nextToastId += 1
      const created: StudioToast = {
        id: toastId,
        tone: toast.tone ?? DEFAULT_TOAST_TONE,
        message: toast.message,
        ...(toast.description !== undefined ? { description: toast.description } : {}),
      }
      set((state) => ({ toasts: clampTail([...state.toasts, created], MAX_VISIBLE_TOASTS) }))
      return toastId
    },
    dismissToast: (toastId: number) =>
      set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== toastId) })),
  }
}

/**
 * Create an isolated Zustand v5 store instance (used directly by the app and by unit tests).
 *
 * @returns Zustand store hook bound to client UI state and live WS slices.
 */
export function createStudioStore() {
  return create<StudioStoreState>((set) => ({
    ...buildConnectionSlice(set),
    ...buildLiveStreamSlice(set),
    ...buildUiSlice(set),
    ...buildToastSlice(set),
  }))
}

/** Default singleton Zustand v5 store hook consumed across the Studio workbench. */
export const useStudioStore = createStudioStore()
