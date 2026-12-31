import fs from 'node:fs/promises'
import path from 'node:path'
import { atomicWriteFile, generateUuidV7 } from '@elysia-ai/kernel'

/** Relative path under `<rootDir>` storing persisted Super Agent state. */
export const SUPER_AGENT_STATE_REL_PATH = 'data/super-agent-state.json'

/** Maximum number of latest autonomous report entries retained in state storage. */
export const MAX_AUTONOMOUS_REPORTS = 100

const STATE_SCHEMA_VERSION = 1
const UTF8_ENCODING = 'utf8' as const
const ERRNO_FILE_NOT_FOUND = 'ENOENT' as const
const GOAL_STATUS_ACTIVE = 'active' as const
const JSON_INDENT_SPACES = 2
const NOT_FOUND_INDEX = -1

/** Supported cadence kinds for autonomous schedules. */
export type AutomationScheduleKind = 'interval' | 'once' | 'cron'

/** Supported session execution modes for autonomous schedules. */
export type AutomationSessionMode = 'dedicated' | 'fresh'

/** Terminal status recorded after an autonomous run or diagnostic report. */
export type AutonomousRunStatus = 'ok' | 'error'

/** Lifecycle states of a long-horizon autonomous goal. */
export type AutonomousGoalStatus = 'active' | 'paused' | 'completed' | 'cancelled'

/** Origin category for an {@link AutonomousReportItem}. */
export type AutonomousReportSourceKind = 'automation' | 'goal' | 'diagnostic'

/** Optional outbound notification channel target attached to an automation. */
export interface NotifyTarget {
  readonly platform: string
  readonly botId: string
  readonly channelId: string
  readonly isDirect: boolean
}

/** Persisted autonomous schedule definition and runtime tracking metadata. */
export interface AutomationRecord {
  readonly id: string
  readonly name: string
  readonly prompt: string
  readonly scheduleKind: AutomationScheduleKind
  readonly intervalMs?: number
  readonly runAtMs?: number
  readonly cronExpr?: string
  readonly enabled: boolean
  readonly sessionMode: AutomationSessionMode
  readonly dedicatedSessionId?: string
  readonly modelId?: string
  readonly maxSteps: number
  readonly maxRuns?: number
  readonly runCount: number
  readonly nextRunAtMs?: number
  readonly lastRunAtMs?: number
  readonly lastSessionId?: string
  readonly lastStatus?: AutonomousRunStatus
  readonly lastSummary?: string
  readonly notifyTarget?: NotifyTarget
  readonly createdAt: number
  readonly updatedAt: number
}

/** Persisted multi-round autonomous goal tracked per Agent session. */
export interface AutonomousGoalRecord {
  readonly id: string
  readonly title: string
  readonly objective: string
  readonly sessionId: string
  readonly status: AutonomousGoalStatus
  readonly currentRound: number
  readonly maxRounds: number
  readonly progressNotes: readonly string[]
  readonly createdAt: number
  readonly updatedAt: number
}

/** Persisted autonomous execution or diagnostic report surfaced in the Control Tower. */
export interface AutonomousReportItem {
  readonly id: string
  readonly sourceKind: AutonomousReportSourceKind
  readonly sourceId: string
  readonly title: string
  readonly sessionId: string
  readonly turnId: string
  readonly summary: string
  readonly status: AutonomousRunStatus
  readonly isRead: boolean
  readonly createdAt: number
}

/** Immutable snapshot of all persisted Super Agent runtime state. */
export interface SuperAgentStateSnapshot {
  readonly automations: readonly AutomationRecord[]
  readonly goals: readonly AutonomousGoalRecord[]
  readonly reports: readonly AutonomousReportItem[]
}

interface PersistedStateFile {
  readonly version: number
  readonly automations: AutomationRecord[]
  readonly goals: AutonomousGoalRecord[]
  readonly reports: AutonomousReportItem[]
}

function createEmptyState(): PersistedStateFile {
  return {
    version: STATE_SCHEMA_VERSION,
    automations: [],
    goals: [],
    reports: [],
  }
}

function readNodeErrnoCode(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function normalizeLoadedState(parsed: unknown): PersistedStateFile {
  if (parsed === null || typeof parsed !== 'object') {
    return createEmptyState()
  }
  const candidate = parsed as Partial<PersistedStateFile>
  return {
    version: STATE_SCHEMA_VERSION,
    automations: Array.isArray(candidate.automations) ? [...candidate.automations] : [],
    goals: Array.isArray(candidate.goals) ? [...candidate.goals] : [],
    reports: Array.isArray(candidate.reports)
      ? candidate.reports.slice(0, MAX_AUTONOMOUS_REPORTS)
      : [],
  }
}

function freezeAutomationRecord(record: AutomationRecord): AutomationRecord {
  return Object.freeze({ ...record })
}

function freezeGoalRecord(record: AutonomousGoalRecord): AutonomousGoalRecord {
  return Object.freeze({ ...record, progressNotes: Object.freeze([...record.progressNotes]) })
}

function freezeReportItem(item: AutonomousReportItem): AutonomousReportItem {
  return Object.freeze({ ...item })
}

function cloneAutomations(items: readonly AutomationRecord[]): readonly AutomationRecord[] {
  return Object.freeze(items.map(freezeAutomationRecord))
}

function cloneGoals(items: readonly AutonomousGoalRecord[]): readonly AutonomousGoalRecord[] {
  return Object.freeze(items.map(freezeGoalRecord))
}

function cloneReports(items: readonly AutonomousReportItem[]): readonly AutonomousReportItem[] {
  return Object.freeze(items.map(freezeReportItem))
}

function cloneSnapshot(state: PersistedStateFile): SuperAgentStateSnapshot {
  return Object.freeze({
    automations: cloneAutomations(state.automations),
    goals: cloneGoals(state.goals),
    reports: cloneReports(state.reports),
  })
}

function upsertRecordById<TRecord extends { readonly id: string }>(
  records: TRecord[],
  record: TRecord,
): void {
  const index = records.findIndex((item) => item.id === record.id)
  if (index === NOT_FOUND_INDEX) {
    records.push(record)
    return
  }
  records[index] = record
}

/**
 * Atomic JSON state store persisting automations, goals, and autonomous reports
 * under `<rootDir>/data/super-agent-state.json` via `atomicWriteFile`.
 */
export class SuperAgentStateStore {
  readonly filePath: string
  private state: PersistedStateFile = createEmptyState()
  private isLoaded = false
  private writeChain: Promise<void> = Promise.resolve()

  constructor(rootDir: string) {
    this.filePath = path.join(rootDir, SUPER_AGENT_STATE_REL_PATH)
  }

  /**
   * Load state from disk if present, otherwise initialize an empty state file on first write.
   * Safe to invoke multiple times.
   */
  async load(): Promise<SuperAgentStateSnapshot> {
    if (this.isLoaded) return cloneSnapshot(this.state)
    try {
      const raw = await fs.readFile(this.filePath, UTF8_ENCODING)
      this.state = normalizeLoadedState(JSON.parse(raw))
    } catch (error: unknown) {
      if (readNodeErrnoCode(error) !== ERRNO_FILE_NOT_FOUND) {
        throw error
      }
      this.state = createEmptyState()
    }
    this.isLoaded = true
    return cloneSnapshot(this.state)
  }

  /** Return an immutable snapshot of the current in-memory state. */
  getSnapshot(): SuperAgentStateSnapshot {
    return cloneSnapshot(this.state)
  }

  /** Wait for all queued state writes to settle on disk. */
  async flush(): Promise<void> {
    await this.writeChain
  }

  /** List all persisted automation records. */
  listAutomations(): readonly AutomationRecord[] {
    return cloneAutomations(this.state.automations)
  }

  /** Find an automation record by exact `id`. */
  getAutomation(id: string): AutomationRecord | undefined {
    const found = this.state.automations.find((item) => item.id === id)
    return found === undefined ? undefined : freezeAutomationRecord(found)
  }

  /** Insert or update an automation record and persist atomically. */
  async upsertAutomation(record: AutomationRecord): Promise<AutomationRecord> {
    await this.mutate((draft) => {
      upsertRecordById(draft.automations, record)
    })
    return freezeAutomationRecord(record)
  }

  /** Delete an automation record by exact `id`. */
  async deleteAutomation(id: string): Promise<boolean> {
    let isDeleted = false
    await this.mutate((draft) => {
      const index = draft.automations.findIndex((item) => item.id === id)
      if (index === NOT_FOUND_INDEX) return
      draft.automations.splice(index, 1)
      isDeleted = true
    })
    return isDeleted
  }

  /** List all persisted goals, optionally filtered by `sessionId`. */
  listGoals(sessionId?: string): readonly AutonomousGoalRecord[] {
    const goals = cloneGoals(this.state.goals)
    if (sessionId === undefined) return goals
    return Object.freeze(goals.filter((goal) => goal.sessionId === sessionId))
  }

  /** Find a goal record by exact `id`. */
  getGoal(id: string): AutonomousGoalRecord | undefined {
    const found = this.state.goals.find((item) => item.id === id)
    return found === undefined ? undefined : freezeGoalRecord(found)
  }

  /** Find the latest active goal bound to `sessionId`, if any. */
  findActiveGoalForSession(sessionId: string): AutonomousGoalRecord | undefined {
    for (let idx = this.state.goals.length - 1; idx >= 0; idx -= 1) {
      const goal = this.state.goals[idx]
      if (goal === undefined) continue
      if (goal.sessionId === sessionId && goal.status === GOAL_STATUS_ACTIVE) {
        return freezeGoalRecord(goal)
      }
    }
    return undefined
  }

  /** Insert or update a goal record and persist atomically. */
  async upsertGoal(record: AutonomousGoalRecord): Promise<AutonomousGoalRecord> {
    await this.mutate((draft) => {
      upsertRecordById(draft.goals, { ...record, progressNotes: [...record.progressNotes] })
    })
    return freezeGoalRecord(record)
  }

  /** List retained autonomous reports ordered newest-first. */
  listReports(): readonly AutonomousReportItem[] {
    return cloneReports(this.state.reports)
  }

  /** Append a new autonomous report (newest-first), capped at {@link MAX_AUTONOMOUS_REPORTS}. */
  async appendReport(
    input: Omit<AutonomousReportItem, 'id' | 'isRead' | 'createdAt'> & {
      readonly createdAt?: number
    },
  ): Promise<AutonomousReportItem> {
    const item: AutonomousReportItem = {
      id: generateUuidV7(),
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      title: input.title,
      sessionId: input.sessionId,
      turnId: input.turnId,
      summary: input.summary,
      status: input.status,
      isRead: false,
      createdAt: input.createdAt ?? Date.now(),
    }
    await this.mutate((draft) => {
      draft.reports.unshift(item)
      if (draft.reports.length > MAX_AUTONOMOUS_REPORTS) {
        draft.reports.length = MAX_AUTONOMOUS_REPORTS
      }
    })
    return freezeReportItem(item)
  }

  /** Mark either a single report or all reports as read. */
  async markReportRead(options: {
    readonly id?: string
    readonly markAll?: boolean
  }): Promise<number> {
    let updatedCount = 0
    await this.mutate((draft) => {
      for (let idx = 0; idx < draft.reports.length; idx += 1) {
        const current = draft.reports[idx]
        if (current === undefined || current.isRead) continue
        const shouldMark =
          options.markAll === true || (options.id !== undefined && current.id === options.id)
        if (!shouldMark) continue
        draft.reports[idx] = { ...current, isRead: true }
        updatedCount += 1
      }
    })
    return updatedCount
  }

  private async mutate(updater: (draft: PersistedStateFile) => void): Promise<void> {
    const operation = this.writeChain.then(async () => {
      if (!this.isLoaded) {
        await this.load()
      }
      const next: PersistedStateFile = {
        version: STATE_SCHEMA_VERSION,
        automations: [...this.state.automations],
        goals: [...this.state.goals],
        reports: [...this.state.reports],
      }
      updater(next)
      await fs.mkdir(path.dirname(this.filePath), { recursive: true })
      await atomicWriteFile(this.filePath, `${JSON.stringify(next, null, JSON_INDENT_SPACES)}\n`)
      this.state = next
    })
    this.writeChain = operation.catch(() => undefined)
    await operation
  }
}
