import { type ChildProcess, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import { UTF8_ENCODING } from '../tool-helpers.ts'

/** Lifecycle status of a managed background shell job. */
export type BackgroundJobStatus = 'running' | 'completed' | 'failed' | 'killed'

/** Public snapshot of a tracked background shell job. */
export interface BackgroundJobSnapshot {
  readonly jobId: string
  readonly pid: number | undefined
  readonly command: string
  readonly cwd: string
  readonly description?: string
  readonly status: BackgroundJobStatus
  readonly exitCode: number | null
  readonly startedAt: number
  readonly endedAt: number | null
  readonly outputLength: number
}

/** Output slice returned by {@link BackgroundJobManager.readOutput}. */
export interface BackgroundJobOutputSlice {
  readonly jobId: string
  readonly status: BackgroundJobStatus
  readonly exitCode: number | null
  readonly output: string
  readonly nextOffset: number
  readonly totalLength: number
  readonly isTruncated: boolean
}

const IS_WINDOWS = process.platform === 'win32'
const MAX_JOB_OUTPUT_CHARS = 512 * 1024
const JOB_ID_PREFIX = 'job_'
const JOB_ID_RANDOM_BYTES = 4
const MAX_RETAINED_FINISHED_JOBS = 50
const TASKKILL_BINARY = 'taskkill'
const SIGTERM_SIGNAL: NodeJS.Signals = 'SIGTERM'
const HEX_ENCODING = 'hex' as const
const ERROR_EXIT_CODE = 1

interface InternalJobRecord {
  readonly jobId: string
  readonly child: ChildProcess
  readonly command: string
  readonly cwd: string
  readonly description?: string
  readonly startedAt: number
  status: BackgroundJobStatus
  exitCode: number | null
  endedAt: number | null
  outputBuffer: string
  droppedChars: number
}

function tryKillDirect(child: ChildProcess): void {
  try {
    child.kill(SIGTERM_SIGNAL)
  } catch {
    // Process already exited.
  }
}

function getTotalOutputLength(record: InternalJobRecord): number {
  return record.droppedChars + record.outputBuffer.length
}

/**
 * Terminate a child process and its descendant tree cross-platform.
 */
export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid
  if (pid === undefined || child.killed) return

  if (IS_WINDOWS) {
    const killer = spawn(TASKKILL_BINARY, ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    killer.on('error', () => {
      tryKillDirect(child)
    })
    return
  }

  try {
    process.kill(-pid, SIGTERM_SIGNAL)
  } catch {
    tryKillDirect(child)
  }
}

/**
 * Manages background shell jobs with bounded output ring buffers, offset-based
 * incremental reading, tree termination, and deterministic unload cleanup.
 */
export class BackgroundJobManager {
  private readonly jobs = new Map<string, InternalJobRecord>()

  /**
   * Register an already-spawned child process (used both for explicit `runInBackground`
   * and foreground timeout promotion).
   */
  trackChildProcess(params: {
    readonly child: ChildProcess
    readonly command: string
    readonly cwd: string
    readonly description?: string
    readonly initialOutput?: string
  }): BackgroundJobSnapshot {
    const jobId = `${JOB_ID_PREFIX}${crypto.randomBytes(JOB_ID_RANDOM_BYTES).toString(HEX_ENCODING)}`
    const startedAt = Date.now()

    const record: InternalJobRecord = {
      jobId,
      child: params.child,
      command: params.command,
      cwd: params.cwd,
      description: params.description,
      startedAt,
      status: 'running',
      exitCode: null,
      endedAt: null,
      outputBuffer: '',
      droppedChars: 0,
    }

    if (params.initialOutput !== undefined && params.initialOutput.length > 0) {
      this.appendOutput(record, params.initialOutput)
    }

    const onData = (chunk: Buffer | string): void => {
      this.appendOutput(record, chunk.toString(UTF8_ENCODING))
    }

    params.child.stdout?.on('data', onData)
    params.child.stderr?.on('data', onData)

    const finalize = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (record.status !== 'running') return
      record.endedAt = Date.now()
      record.exitCode = code
      record.status = signal !== null ? 'killed' : code === 0 ? 'completed' : 'failed'
      this.pruneFinishedJobs()
    }

    params.child.once('close', finalize)
    params.child.once('error', (error: Error) => {
      this.appendOutput(record, `\n[Process error: ${error.message}]\n`)
      finalize(ERROR_EXIT_CODE, null)
    })

    this.jobs.set(jobId, record)
    return this.toSnapshot(record)
  }

  /** List all tracked jobs (newest first). */
  listJobs(): readonly BackgroundJobSnapshot[] {
    return [...this.jobs.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((record) => this.toSnapshot(record))
  }

  /** Return incremental output starting at `afterOffset` (character offset). */
  readOutput(jobId: string, afterOffset = 0): BackgroundJobOutputSlice | null {
    const record = this.jobs.get(jobId)
    if (record === undefined) return null

    const totalLength = getTotalOutputLength(record)
    const safeOffset = Math.max(0, afterOffset)
    const isTruncated = safeOffset < record.droppedChars
    const sliceStart = isTruncated
      ? 0
      : Math.min(safeOffset - record.droppedChars, record.outputBuffer.length)
    const output = record.outputBuffer.slice(sliceStart)

    return {
      jobId: record.jobId,
      status: record.status,
      exitCode: record.exitCode,
      output,
      nextOffset: totalLength,
      totalLength,
      isTruncated,
    }
  }

  /** Terminate a running background job by ID. Returns `true` if a running job was killed. */
  killJob(jobId: string): {
    readonly found: boolean
    readonly killed: boolean
    readonly status: BackgroundJobStatus | null
  } {
    const record = this.jobs.get(jobId)
    if (record === undefined) {
      return { found: false, killed: false, status: null }
    }
    if (record.status !== 'running') {
      return { found: true, killed: false, status: record.status }
    }
    this.terminateRunningRecord(record)
    return { found: true, killed: true, status: 'killed' }
  }

  /** Terminate all active background processes cleanly on plugin unload. */
  dispose(): void {
    for (const record of this.jobs.values()) {
      if (record.status === 'running') {
        this.terminateRunningRecord(record)
      }
    }
    this.jobs.clear()
  }

  private terminateRunningRecord(record: InternalJobRecord): void {
    record.status = 'killed'
    record.endedAt = Date.now()
    killProcessTree(record.child)
  }

  private appendOutput(record: InternalJobRecord, chunk: string): void {
    record.outputBuffer += chunk
    if (record.outputBuffer.length > MAX_JOB_OUTPUT_CHARS) {
      const overflow = record.outputBuffer.length - MAX_JOB_OUTPUT_CHARS
      record.outputBuffer = record.outputBuffer.slice(overflow)
      record.droppedChars += overflow
    }
  }

  private pruneFinishedJobs(): void {
    const finished = [...this.jobs.values()]
      .filter((record) => record.status !== 'running')
      .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))
    const excess = finished.length - MAX_RETAINED_FINISHED_JOBS
    if (excess <= 0) return
    for (let i = 0; i < excess; i += 1) {
      const candidate = finished[i]
      if (candidate !== undefined) {
        this.jobs.delete(candidate.jobId)
      }
    }
  }

  private toSnapshot(record: InternalJobRecord): BackgroundJobSnapshot {
    return {
      jobId: record.jobId,
      pid: record.child.pid,
      command: record.command,
      cwd: record.cwd,
      ...(record.description !== undefined ? { description: record.description } : {}),
      status: record.status,
      exitCode: record.exitCode,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      outputLength: getTotalOutputLength(record),
    }
  }
}
