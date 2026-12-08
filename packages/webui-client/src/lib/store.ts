import type {
  ControlPlaneApprovalItem,
  ControlPlaneBotSummary,
  ControlPlaneLogEntry,
  WsBaselinePayload,
} from '@elysia-ai/webui/contracts'
import { create } from 'zustand'
import { StudioPage, type StudioWsStatus } from '../components/StudioShell.tsx'

/** Maximum live log entries retained in the client-side ring buffer. */
export const MAX_LIVE_LOG_ENTRIES = 1000

const MAX_AGENT_EVENTS_PER_SESSION = 500
const THEME_STORAGE_KEY = 'elysia:ui:theme'
const SIDEBAR_STORAGE_KEY = 'elysia:ui:sidebarCollapsed'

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
  readonly type: string
  readonly text?: string
  readonly thinking?: string
  readonly toolName?: string
  readonly status?: string
  readonly timestamp: number
  readonly payload?: Readonly<Record<string, unknown>>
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
  readonly volatileLevels: Readonly<Record<string, VolatileLevelSample>>

  // --- Client UI preferences & transient drawers ---
  readonly activePage: StudioPage
  readonly theme: StudioTheme
  readonly isSidebarCollapsed: boolean
  readonly isCommandPaletteOpen: boolean
  readonly isInspectorOpen: boolean
  readonly inspectorRecord: StudioInspectorRecord | null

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
  readonly recordVolatileLevel: (topic: string, sample: VolatileLevelSample) => void
  readonly setActivePage: (page: StudioPage) => void
  readonly toggleTheme: () => void
  readonly toggleSidebar: () => void
  readonly setCommandPaletteOpen: (isOpen: boolean) => void
  readonly openInspector: (record: StudioInspectorRecord) => void
  readonly toggleInspector: () => void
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
    const combined = [...currentList, event]
    nextMap[event.sessionId] =
      combined.length > MAX_AGENT_EVENTS_PER_SESSION
        ? combined.slice(combined.length - MAX_AGENT_EVENTS_PER_SESSION)
        : combined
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
    volatileLevels: {} as Readonly<Record<string, VolatileLevelSample>>,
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
      })),
    recordVolatileLevel: (topic: string, sample: VolatileLevelSample) =>
      set((state) => ({ volatileLevels: { ...state.volatileLevels, [topic]: sample } })),
  }
}

function buildUiSlice(set: StoreSetter) {
  return {
    activePage: StudioPage.DASHBOARD as StudioPage,
    theme: readStoredTheme(),
    isSidebarCollapsed: isStoredSidebarCollapsed(),
    isCommandPaletteOpen: false,
    isInspectorOpen: false,
    inspectorRecord: null as StudioInspectorRecord | null,
    setActivePage: (activePage: StudioPage) => set({ activePage }),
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
