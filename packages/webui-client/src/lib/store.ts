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

const DRAFT_CLEARING_EVENT_TYPES: ReadonlySet<string> = new Set([
  'assistant.message',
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
  readonly type: string
  readonly text?: string
  readonly thinking?: string
  readonly toolName?: string
  readonly status?: string
  readonly timestamp: number
  readonly payload?: Readonly<Record<string, unknown>>
}

/** Single normalized ephemeral `agent.turnDelta` chunk ready for store accumulation. */
export interface AgentTurnDeltaInput {
  readonly sessionId: string
  readonly turnId: string
  readonly stepId: string
  readonly textDelta?: string
  readonly thinkingDelta?: string
  readonly toolName?: string
  readonly isComplete?: boolean
  readonly timestamp: number
}

/** In-flight streaming draft accumulated from volatile `agent.turnDelta` chunks. */
export interface StreamingAgentDraft {
  readonly sessionId: string
  readonly turnId: string
  readonly stepId: string
  readonly text: string
  readonly thinking: string
  readonly toolName?: string
  readonly isComplete: boolean
  readonly updatedAt: number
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
  readonly hasUnsavedDraft: boolean
  readonly unsavedDraftLabel: string | null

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
  readonly applyWsBaseline: (baseline: WsBaselinePayload) => void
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
  readonly setCommandPaletteOpen: (isOpen: boolean) => void
  readonly openInspector: (record: StudioInspectorRecord) => void
  readonly toggleInspector: () => void
  readonly setUnsavedDraft: (isDirty: boolean, label?: string | null) => void
}

function readStoredTheme(): StudioTheme {
  if (typeof window === 'undefined') return 'light'
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY)
    return stored === 'dark' ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

function isStoredSidebarCollapsed(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === 'true'
  } catch {
    return false
  }
}

function persistNonSensitivePreference(key: string, value: string): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // Ignore storage quota or private-mode write restrictions for non-essential UI prefs.
  }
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
  return sorted.length > MAX_LIVE_LOG_ENTRIES
    ? sorted.slice(sorted.length - MAX_LIVE_LOG_ENTRIES)
    : sorted
}

function indexBotsByKey(
  bots: readonly ControlPlaneBotSummary[],
): Readonly<Record<string, ControlPlaneBotSummary>> {
  const indexed: Record<string, ControlPlaneBotSummary> = {}
  for (const bot of bots) {
    indexed[`${bot.platform}:${bot.botId}`] = bot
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
      event.seq > 0 ? currentList.findIndex((item) => item.seq === event.seq) : -1
    const combined =
      existingIndex >= 0
        ? currentList.map((item, idx) => (idx === existingIndex ? event : item))
        : [...currentList, event]
    nextMap[event.sessionId] =
      combined.length > MAX_AGENT_EVENTS_PER_SESSION
        ? combined.slice(combined.length - MAX_AGENT_EVENTS_PER_SESSION)
        : combined
  }
  return nextMap
}

function pruneSettledStreamingDrafts(
  existing: Readonly<Record<string, readonly StreamingAgentDraft[]>>,
  incoming: readonly LiveAgentStreamEvent[],
): Readonly<Record<string, readonly StreamingAgentDraft[]>> {
  let nextMap: Record<string, readonly StreamingAgentDraft[]> | null = null
  for (const event of incoming) {
    if (!event.turnId || !DRAFT_CLEARING_EVENT_TYPES.has(event.type)) continue
    const source = nextMap ?? existing
    const drafts = source[event.sessionId]
    if (!drafts || drafts.length === 0) continue
    const remaining = drafts.filter((draft) => draft.turnId !== event.turnId)
    if (remaining.length === drafts.length) continue
    if (nextMap === null) nextMap = { ...existing }
    nextMap[event.sessionId] = remaining
  }
  return nextMap ?? existing
}

function mergeStreamingTurnDeltaBatch(
  existing: Readonly<Record<string, readonly StreamingAgentDraft[]>>,
  incoming: readonly AgentTurnDeltaInput[],
): Readonly<Record<string, readonly StreamingAgentDraft[]>> {
  if (incoming.length === 0) return existing
  const nextMap: Record<string, readonly StreamingAgentDraft[]> = { ...existing }
  for (const delta of incoming) {
    const currentDrafts = [...(nextMap[delta.sessionId] ?? [])]
    const existingIdx = currentDrafts.findIndex((item) => item.turnId === delta.turnId)
    const previous = existingIdx >= 0 ? currentDrafts[existingIdx] : undefined
    const updated: StreamingAgentDraft = {
      sessionId: delta.sessionId,
      turnId: delta.turnId,
      stepId: delta.stepId || previous?.stepId || '',
      text: `${previous?.text ?? ''}${delta.textDelta ?? ''}`,
      thinking: `${previous?.thinking ?? ''}${delta.thinkingDelta ?? ''}`,
      toolName: delta.toolName ?? previous?.toolName,
      isComplete: delta.isComplete === true ? true : (previous?.isComplete ?? false),
      updatedAt: delta.timestamp,
    }
    if (existingIdx >= 0) {
      currentDrafts[existingIdx] = updated
    } else {
      currentDrafts.push(updated)
    }
    nextMap[delta.sessionId] =
      currentDrafts.length > MAX_STREAMING_DRAFTS_PER_SESSION
        ? currentDrafts.slice(currentDrafts.length - MAX_STREAMING_DRAFTS_PER_SESSION)
        : currentDrafts
  }
  return nextMap
}

type StoreSetter = (
  partial: Partial<StudioStoreState> | ((state: StudioStoreState) => Partial<StudioStoreState>),
) => void

function buildConnectionSlice(set: StoreSetter) {
  return {
    wsStatus: 'idle' as StudioWsStatus,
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
    applyWsBaseline: (baseline: WsBaselinePayload) =>
      set((state) => ({
        liveLogs: mergeLogRingBuffer(state.liveLogs, baseline.recentLogs),
        pendingApprovals: baseline.pendingApprovals.filter((item) => item.status === 'pending'),
        liveBots: indexBotsByKey(baseline.bots),
      })),
    appendLiveLogs: (entries: readonly ControlPlaneLogEntry[]) =>
      set((state) => ({ liveLogs: mergeLogRingBuffer(state.liveLogs, entries) })),
    clearLiveLogs: () => set({ liveLogs: [] }),
    upsertBotStatus: (bot: ControlPlaneBotSummary) =>
      set((state) => ({ liveBots: { ...state.liveBots, [`${bot.platform}:${bot.botId}`]: bot } })),
    upsertApprovalItem: (item: ControlPlaneApprovalItem) =>
      set((state) => {
        const filtered = state.pendingApprovals.filter((existing) => existing.id !== item.id)
        return { pendingApprovals: item.status === 'pending' ? [item, ...filtered] : filtered }
      }),
    resolveApprovalItem: (approvalId: string) =>
      set((state) => ({
        pendingApprovals: state.pendingApprovals.filter((item) => item.id !== approvalId),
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
      set((state) => {
        const next = [...state.pluginInstallLogs, entry]
        return {
          pluginInstallLogs:
            next.length > MAX_PLUGIN_INSTALL_LOGS
              ? next.slice(next.length - MAX_PLUGIN_INSTALL_LOGS)
              : next,
        }
      }),
    clearPluginInstallLogs: () => set({ pluginInstallLogs: [] }),
  }
}

function buildUiSlice(set: StoreSetter) {
  return {
    activePage: StudioPage.DASHBOARD as StudioPage,
    pluginsHubTab: 'all' as PluginsHubTab,
    selectedPluginId: null as string | null,
    activeCustomNavPageId: null as string | null,
    theme: readStoredTheme(),
    isSidebarCollapsed: isStoredSidebarCollapsed(),
    isCommandPaletteOpen: false,
    isInspectorOpen: false,
    inspectorRecord: null as StudioInspectorRecord | null,
    hasUnsavedDraft: false,
    unsavedDraftLabel: null as string | null,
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
        const nextTheme: StudioTheme = state.theme === 'dark' ? 'light' : 'dark'
        persistNonSensitivePreference(THEME_STORAGE_KEY, nextTheme)
        return { theme: nextTheme }
      }),
    toggleSidebar: () =>
      set((state) => {
        const nextCollapsed = !state.isSidebarCollapsed
        persistNonSensitivePreference(SIDEBAR_STORAGE_KEY, String(nextCollapsed))
        return { isSidebarCollapsed: nextCollapsed }
      }),
    setCommandPaletteOpen: (isCommandPaletteOpen: boolean) => set({ isCommandPaletteOpen }),
    openInspector: (inspectorRecord: StudioInspectorRecord) =>
      set({ isInspectorOpen: true, inspectorRecord }),
    toggleInspector: () => set((state) => ({ isInspectorOpen: !state.isInspectorOpen })),
    setUnsavedDraft: (hasUnsavedDraft: boolean, label?: string | null) =>
      set({
        hasUnsavedDraft,
        unsavedDraftLabel: hasUnsavedDraft ? (label ?? '当前表单') : null,
      }),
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
  }))
}

/** Default singleton Zustand v5 store hook consumed across the Studio workbench. */
export const useStudioStore = createStudioStore()
