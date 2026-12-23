import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { runInitCommand } from '../src/commands/init.ts'
import { ExitCode } from '../src/exit-codes.ts'
import {
  createWorkerPongMessage,
  isSupervisorIpcMessage,
  isWorkerIpcMessage,
  SupervisorIpcMessageType,
  WorkerIpcMessageType,
} from '../src/ipc.ts'
import {
  type CircuitBreakerSnapshot,
  type HeartbeatTimeoutSnapshot,
  ProcessSupervisor,
  runSupervisor,
  type StartupTimeoutSnapshot,
  SupervisorState,
  type WorkerExitSnapshot,
} from '../src/supervisor.ts'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const BOOTSTRAP_SCRIPT_PATH = path.resolve(TEST_DIR, '../src/bootstrap.ts')

const TEMP_DIR_PREFIX = 'elysia-supervisor-test-'
const FAST_BACKOFF_BASE_MS = 20
const FAST_BACKOFF_MAX_MS = 80
const FAST_HEARTBEAT_MS = 60
const FAST_FORCE_KILL_GRACE_MS = 80
const REAL_WORKER_HEARTBEAT_MS = 5_000
const FAST_SHUTDOWN_TIMEOUT_MS = 5_000
const DEFAULT_BREAKER_LIMIT = 5
const DEFAULT_BREAKER_WINDOW_MS = 60_000
const REQUIRED_MISSED_HEARTBEATS = 3
const EXPECTED_RELOAD_SPAWN_COUNT = 3
const MAX_CONTROLLED_RELOAD_GAP_MS = 500
const RUNTIME_CRASH_EXIT_CODE = 2
const SLOW_STARTUP_HEARTBEAT_MS = 50
const SLOW_STARTUP_READY_DELAY_MS = 260
const SLOW_STARTUP_GRACE_MS = 2_000
const SHORT_STARTUP_TIMEOUT_MS = 180
const READY_HEARTBEAT_HOLD_CYCLES = 2
const EXPECTED_RECOVERY_SPAWN_COUNT = 2
const SUBPROCESS_TEST_TIMEOUT_MS = 15_000
const ZERO_GRACE_MS = 0
const EPHEMERAL_PORT = 0

const createdTempDirs: string[] = []

afterEach(async () => {
  for (const dirPath of createdTempDirs.splice(0)) {
    await fs.rm(dirPath, { recursive: true, force: true })
  }
})

async function createTempDir(): Promise<string> {
  const dirPath = await fs.mkdtemp(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  createdTempDirs.push(dirPath)
  return dirPath
}

async function writeFixtureWorkerScript(
  dirPath: string,
  name: string,
  source: string,
): Promise<string> {
  const filePath = path.join(dirPath, name)
  await fs.writeFile(filePath, source, 'utf8')
  return filePath
}

describe('IPC Type Guards & Pong Builder', () => {
  it('validates Supervisor/Worker IPC messages and builds pong telemetry payloads', () => {
    expect(isWorkerIpcMessage({ type: WorkerIpcMessageType.READY, pid: 1 })).toBe(true)
    expect(isWorkerIpcMessage({ type: WorkerIpcMessageType.PONG, ts: 1 })).toBe(true)
    expect(isWorkerIpcMessage({ type: 'unknown:msg' })).toBe(false)
    expect(isWorkerIpcMessage(null)).toBe(false)

    expect(isSupervisorIpcMessage({ type: SupervisorIpcMessageType.PING, ts: 1 })).toBe(true)
    expect(isSupervisorIpcMessage({ type: SupervisorIpcMessageType.SHUTDOWN })).toBe(true)
    expect(isSupervisorIpcMessage({ type: 'worker:ready' })).toBe(false)

    const pong = createWorkerPongMessage(1_000, 1_015)
    expect(pong.type).toBe(WorkerIpcMessageType.PONG)
    expect(pong.ts).toBe(1_000)
    expect(pong.eventLoopLagMs).toBe(15)
    expect(pong.rssBytes).toBeGreaterThan(0)
  })
})

describe('ProcessSupervisor Exit Codes, Heartbeat Reaping, Circuit Breaker & Signal Forwarding', () => {
  it('exits 0 without restarting when Worker terminates cleanly with exit code 0', async () => {
    const tempDir = await createTempDir()
    const workerScript = await writeFixtureWorkerScript(
      tempDir,
      'clean-exit.mjs',
      `process.send?.({ type: 'worker:ready', pid: process.pid, webuiUrl: null, bootMs: 5, degradedServices: [] })
setTimeout(() => process.exit(0), 20)
`,
    )

    let readyCount = 0
    const supervisor = new ProcessSupervisor({
      entryScript: workerScript,
      stdio: 'pipe',
      heartbeatIntervalMs: 0,
      shouldAttachProcessSignals: false,
      writeStdout: () => {},
      writeStderr: () => {},
      onWorkerReady: () => {
        readyCount += 1
      },
    })

    const exitCode = await supervisor.run()
    expect(exitCode).toBe(ExitCode.OK)
    expect(supervisor.spawnCount).toBe(1)
    expect(readyCount).toBe(1)
    expect(supervisor.state).toBe(SupervisorState.STOPPED)
  })

  it('stops immediately without restarting on exit code 52 and on fatal-summary exit code 1', async () => {
    const tempDir = await createTempDir()
    const haltScript = await writeFixtureWorkerScript(tempDir, 'halt-52.mjs', 'process.exit(52)\n')
    const stderrLines: string[] = []

    const haltSupervisor = new ProcessSupervisor({
      entryScript: haltScript,
      stdio: 'pipe',
      heartbeatIntervalMs: 0,
      shouldAttachProcessSignals: false,
      writeStdout: () => {},
      writeStderr: (line) => stderrLines.push(line),
    })

    expect(await haltSupervisor.run()).toBe(ExitCode.FORCED_HALT)
    expect(haltSupervisor.spawnCount).toBe(1)
    expect(stderrLines.join('\n')).toContain('52')

    const fatalStartupScript = await writeFixtureWorkerScript(
      tempDir,
      'fatal-startup.mjs',
      `process.send?.({ type: 'worker:fatal-summary', code: 'CONFIG_SYNTAX_ERROR', message: 'broken jsonc' })
setTimeout(() => process.exit(1), 15)
`,
    )
    const fatalStderr: string[] = []
    const fatalSupervisor = new ProcessSupervisor({
      entryScript: fatalStartupScript,
      stdio: 'pipe',
      heartbeatIntervalMs: 0,
      shouldAttachProcessSignals: false,
      writeStdout: () => {},
      writeStderr: (line) => fatalStderr.push(line),
    })

    expect(await fatalSupervisor.run()).toBe(ExitCode.FATAL_STARTUP)
    expect(fatalSupervisor.spawnCount).toBe(1)
    expect(fatalStderr.join('\n')).toContain('CONFIG_SYNTAX_ERROR')
  })

  it('stops immediately without restarting on exit code 1 even when no fatal summary IPC is sent', async () => {
    const tempDir = await createTempDir()
    const rawExitOneScript = await writeFixtureWorkerScript(
      tempDir,
      'raw-fatal-1.mjs',
      'process.exit(1)\n',
    )
    const stderrLines: string[] = []
    const breakerEvents: CircuitBreakerSnapshot[] = []

    const supervisor = new ProcessSupervisor({
      entryScript: rawExitOneScript,
      stdio: 'pipe',
      heartbeatIntervalMs: 0,
      backoffBaseMs: FAST_BACKOFF_BASE_MS,
      backoffMaxMs: FAST_BACKOFF_MAX_MS,
      crashWindowMs: DEFAULT_BREAKER_WINDOW_MS,
      maxCrashesInWindow: DEFAULT_BREAKER_LIMIT,
      shouldAttachProcessSignals: false,
      writeStdout: () => {},
      writeStderr: (line) => stderrLines.push(line),
      onCircuitBreakerOpen: (snapshot) => {
        breakerEvents.push(snapshot)
      },
    })

    expect(await supervisor.run()).toBe(ExitCode.FATAL_STARTUP)
    expect(supervisor.spawnCount).toBe(1)
    expect(breakerEvents).toHaveLength(0)
    expect(stderrLines.join('\n')).toContain(String(ExitCode.FATAL_STARTUP))
  })

  it(
    'restarts immediately with zero backoff on exit code 51 and resets crash backoff counters',
    async () => {
      const tempDir = await createTempDir()
      const counterPath = path.join(tempDir, 'runs.txt')
      const reloadScript = await writeFixtureWorkerScript(
        tempDir,
        'reload-51.mjs',
        `import fs from 'node:fs'
const counterFile = ${JSON.stringify(counterPath)}
const currentRun = (fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, 'utf8')) : 0) + 1
fs.writeFileSync(counterFile, String(currentRun))
if (currentRun === 1) {
  process.exit(${String(RUNTIME_CRASH_EXIT_CODE)})
}
process.send?.({ type: 'worker:ready', pid: process.pid, webuiUrl: null, bootMs: 1, degradedServices: [] })
if (currentRun === 2) {
  process.send?.({ type: 'worker:request-reload', reason: 'L2 port update', tier: 'L2' })
  setTimeout(() => process.exit(51), 15)
} else {
  setTimeout(() => process.exit(0), 15)
}
`,
      )

      let exit51AtMs = 0
      let spawn3AtMs = 0
      const exitCodes: Array<number | null> = []

      const supervisor = new ProcessSupervisor({
        entryScript: reloadScript,
        stdio: 'pipe',
        heartbeatIntervalMs: 0,
        backoffBaseMs: FAST_BACKOFF_BASE_MS,
        backoffMaxMs: FAST_BACKOFF_MAX_MS,
        shouldAttachProcessSignals: false,
        writeStdout: () => {},
        writeStderr: () => {},
        onWorkerExit: (snapshot) => {
          exitCodes.push(snapshot.code)
          if (snapshot.code === ExitCode.CONTROLLED_RELOAD) {
            exit51AtMs = Date.now()
          }
        },
        onWorkerSpawned: ({ spawnCount }) => {
          if (spawnCount === EXPECTED_RELOAD_SPAWN_COUNT) {
            spawn3AtMs = Date.now()
          }
        },
      })

      const finalCode = await supervisor.run()
      expect(finalCode).toBe(ExitCode.OK)
      expect(supervisor.spawnCount).toBe(EXPECTED_RELOAD_SPAWN_COUNT)
      expect(exitCodes).toEqual([RUNTIME_CRASH_EXIT_CODE, ExitCode.CONTROLLED_RELOAD, ExitCode.OK])
      expect(spawn3AtMs - exit51AtMs).toBeLessThan(MAX_CONTROLLED_RELOAD_GAP_MS)
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  )

  it(
    'opens the crash circuit breaker after 5 unexpected runtime crashes inside the rolling window and exits 1',
    async () => {
      const tempDir = await createTempDir()
      const crashingScript = await writeFixtureWorkerScript(
        tempDir,
        'crash-loop.mjs',
        `process.exit(${String(RUNTIME_CRASH_EXIT_CODE)})\n`,
      )

      const breakerEvents: CircuitBreakerSnapshot[] = []
      const exitCode = await runSupervisor({
        entryScript: crashingScript,
        stdio: 'pipe',
        heartbeatIntervalMs: 0,
        backoffBaseMs: FAST_BACKOFF_BASE_MS,
        backoffMaxMs: FAST_BACKOFF_MAX_MS,
        crashWindowMs: DEFAULT_BREAKER_WINDOW_MS,
        maxCrashesInWindow: DEFAULT_BREAKER_LIMIT,
        shouldAttachProcessSignals: false,
        writeStdout: () => {},
        writeStderr: () => {},
        onCircuitBreakerOpen: (snapshot) => {
          breakerEvents.push(snapshot)
        },
      })

      expect(exitCode).toBe(ExitCode.FATAL_STARTUP)
      expect(breakerEvents).toEqual([
        { crashesInWindow: DEFAULT_BREAKER_LIMIT, windowMs: DEFAULT_BREAKER_WINDOW_MS },
      ])
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  )

  it(
    'grants startupTimeoutMs grace before starting heartbeat checks and reaps only when startupTimeoutMs expires',
    async () => {
      const tempDir = await createTempDir()
      const pingBeforeReadyMarker = path.join(tempDir, 'ping-before-ready.txt')
      const slowStartScript = await writeFixtureWorkerScript(
        tempDir,
        'slow-start-worker.mjs',
        `import fs from 'node:fs'
let isReadySent = false
process.on('message', (msg) => {
  if (msg?.type === 'supervisor:ping') {
    if (!isReadySent) {
      fs.writeFileSync(${JSON.stringify(pingBeforeReadyMarker)}, 'unexpected-ping', 'utf8')
    }
    process.send?.({ type: 'worker:pong', ts: msg.ts, eventLoopLagMs: 1, rssBytes: process.memoryUsage().rss })
  } else if (msg?.type === 'supervisor:shutdown') {
    process.exit(0)
  }
})
setTimeout(() => {
  isReadySent = true
  process.send?.({ type: 'worker:ready', pid: process.pid, webuiUrl: null, bootMs: ${String(SLOW_STARTUP_READY_DELAY_MS)}, degradedServices: [] })
}, ${String(SLOW_STARTUP_READY_DELAY_MS)})
setInterval(() => {}, 10_000)
`,
      )

      const slowHeartbeatTimeouts: HeartbeatTimeoutSnapshot[] = []
      const slowStartupTimeouts: StartupTimeoutSnapshot[] = []
      let slowSupervisor!: ProcessSupervisor

      slowSupervisor = new ProcessSupervisor({
        entryScript: slowStartScript,
        stdio: 'pipe',
        startupTimeoutMs: SLOW_STARTUP_GRACE_MS,
        heartbeatIntervalMs: SLOW_STARTUP_HEARTBEAT_MS,
        maxMissedHeartbeats: REQUIRED_MISSED_HEARTBEATS,
        shutdownTimeoutMs: FAST_SHUTDOWN_TIMEOUT_MS,
        shouldAttachProcessSignals: false,
        writeStdout: () => {},
        writeStderr: () => {},
        onHeartbeatTimeout: (snapshot) => slowHeartbeatTimeouts.push(snapshot),
        onStartupTimeout: (snapshot) => slowStartupTimeouts.push(snapshot),
        onWorkerReady: () => {
          setTimeout(() => {
            void slowSupervisor.shutdown('SIGTERM')
          }, SLOW_STARTUP_HEARTBEAT_MS * READY_HEARTBEAT_HOLD_CYCLES)
        },
      })

      expect(await slowSupervisor.run()).toBe(ExitCode.OK)
      expect(slowSupervisor.spawnCount).toBe(1)
      expect(slowHeartbeatTimeouts).toHaveLength(0)
      expect(slowStartupTimeouts).toHaveLength(0)
      await expect(fs.access(pingBeforeReadyMarker)).rejects.toThrow()

      // Worker that never emits worker:ready is reaped once startupTimeoutMs expires and replaced.
      const stuckCounterPath = path.join(tempDir, 'stuck-runs.txt')
      const stuckStartupScript = await writeFixtureWorkerScript(
        tempDir,
        'stuck-startup-worker.mjs',
        `import fs from 'node:fs'
const counterFile = ${JSON.stringify(stuckCounterPath)}
const runNum = (fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, 'utf8')) : 0) + 1
fs.writeFileSync(counterFile, String(runNum))
if (runNum >= 2) {
  process.on('SIGTERM', () => process.exit(0))
  process.on('message', (msg) => {
    if (msg?.type === 'supervisor:shutdown') {
      process.exit(0)
    }
  })
  process.send?.({ type: 'worker:ready', pid: process.pid, webuiUrl: null, bootMs: 2, degradedServices: [] })
}
setInterval(() => {}, 10_000)
`,
      )

      const startupTimeouts: StartupTimeoutSnapshot[] = []
      const heartbeatTimeouts: HeartbeatTimeoutSnapshot[] = []
      const exitSnapshots: WorkerExitSnapshot[] = []
      let stuckSupervisor!: ProcessSupervisor

      stuckSupervisor = new ProcessSupervisor({
        entryScript: stuckStartupScript,
        stdio: 'pipe',
        startupTimeoutMs: SHORT_STARTUP_TIMEOUT_MS,
        heartbeatIntervalMs: SLOW_STARTUP_HEARTBEAT_MS,
        maxMissedHeartbeats: REQUIRED_MISSED_HEARTBEATS,
        forceKillGraceMs: FAST_FORCE_KILL_GRACE_MS,
        backoffBaseMs: FAST_BACKOFF_BASE_MS,
        shutdownTimeoutMs: FAST_SHUTDOWN_TIMEOUT_MS,
        shouldAttachProcessSignals: false,
        writeStdout: () => {},
        writeStderr: () => {},
        onStartupTimeout: (snapshot) => startupTimeouts.push(snapshot),
        onHeartbeatTimeout: (snapshot) => heartbeatTimeouts.push(snapshot),
        onWorkerExit: (snapshot) => exitSnapshots.push(snapshot),
        onWorkerReady: () => {
          void stuckSupervisor.shutdown('SIGTERM')
        },
      })

      expect(await stuckSupervisor.run()).toBe(ExitCode.OK)
      expect(stuckSupervisor.spawnCount).toBe(EXPECTED_RECOVERY_SPAWN_COUNT)
      expect(startupTimeouts).toHaveLength(1)
      expect(startupTimeouts[0]?.timeoutMs).toBe(SHORT_STARTUP_TIMEOUT_MS)
      expect(heartbeatTimeouts).toHaveLength(0)
      expect(exitSnapshots[0]?.isReapedForStartupTimeout).toBe(true)
      expect(exitSnapshots[0]?.isReapedForHeartbeatTimeout).toBe(false)
      expect(exitSnapshots[1]?.code).toBe(ExitCode.OK)
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  )

  it(
    'returns exit code 0 without restarting when Worker exits with 51 during DRAINING shutdown',
    async () => {
      const tempDir = await createTempDir()
      const drainExit51Script = await writeFixtureWorkerScript(
        tempDir,
        'drain-exit-51.mjs',
        `process.on('message', (msg) => {
  if (msg?.type === 'supervisor:shutdown') {
    process.exit(51)
  }
})
process.send?.({ type: 'worker:ready', pid: process.pid, webuiUrl: null, bootMs: 1, degradedServices: [] })
setInterval(() => {}, 10_000)
`,
      )

      let supervisor!: ProcessSupervisor
      supervisor = new ProcessSupervisor({
        entryScript: drainExit51Script,
        stdio: 'pipe',
        heartbeatIntervalMs: 0,
        shutdownTimeoutMs: FAST_SHUTDOWN_TIMEOUT_MS,
        shouldAttachProcessSignals: false,
        writeStdout: () => {},
        writeStderr: () => {},
        onWorkerReady: () => {
          void supervisor.shutdown('SIGTERM')
        },
      })

      expect(await supervisor.run()).toBe(ExitCode.OK)
      expect(supervisor.spawnCount).toBe(1)
      expect(supervisor.state).toBe(SupervisorState.STOPPED)
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  )

  it(
    'reaps an unresponsive Worker after 3 missed IPC heartbeats and restarts a healthy replacement',
    async () => {
      const tempDir = await createTempDir()
      const counterPath = path.join(tempDir, 'hb-runs.txt')
      const heartbeatScript = await writeFixtureWorkerScript(
        tempDir,
        'heartbeat-worker.mjs',
        `import fs from 'node:fs'
const counterFile = ${JSON.stringify(counterPath)}
const runNum = (fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, 'utf8')) : 0) + 1
fs.writeFileSync(counterFile, String(runNum))
let pongedOnce = false
if (runNum >= 2) {
  process.on('SIGTERM', () => process.exit(0))
}
process.on('message', (msg) => {
  if (runNum === 1) {
    if (msg?.type === 'supervisor:ping' && !pongedOnce) {
      pongedOnce = true
      process.send?.({ type: 'worker:pong', ts: msg.ts, eventLoopLagMs: 4, rssBytes: process.memoryUsage().rss })
      setTimeout(() => {
        while (true) {}
      }, 10)
    }
    return
  }
  if (msg?.type === 'supervisor:ping') {
    process.send?.({ type: 'worker:pong', ts: msg.ts, eventLoopLagMs: 1, rssBytes: process.memoryUsage().rss })
  } else if (msg?.type === 'supervisor:shutdown') {
    process.exit(0)
  }
})
process.send?.({ type: 'worker:ready', pid: process.pid, webuiUrl: null, bootMs: 2, degradedServices: [] })
setInterval(() => {}, 10_000)
`,
      )

      const timeoutSnapshots: HeartbeatTimeoutSnapshot[] = []
      const exitSnapshots: WorkerExitSnapshot[] = []
      let supervisor!: ProcessSupervisor

      supervisor = new ProcessSupervisor({
        entryScript: heartbeatScript,
        stdio: 'pipe',
        heartbeatIntervalMs: FAST_HEARTBEAT_MS,
        maxMissedHeartbeats: REQUIRED_MISSED_HEARTBEATS,
        forceKillGraceMs: FAST_FORCE_KILL_GRACE_MS,
        backoffBaseMs: FAST_BACKOFF_BASE_MS,
        shutdownTimeoutMs: FAST_SHUTDOWN_TIMEOUT_MS,
        shouldAttachProcessSignals: false,
        writeStdout: () => {},
        writeStderr: () => {},
        onHeartbeatTimeout: (snapshot) => {
          timeoutSnapshots.push(snapshot)
        },
        onWorkerExit: (snapshot) => {
          exitSnapshots.push(snapshot)
        },
        onWorkerReady: () => {
          if (supervisor.spawnCount === 2) {
            setTimeout(() => {
              void supervisor.shutdown('SIGTERM')
            }, FAST_HEARTBEAT_MS + 20)
          }
        },
      })

      const finalCode = await supervisor.run()
      expect(finalCode).toBe(ExitCode.OK)
      expect(supervisor.spawnCount).toBe(2)
      expect(timeoutSnapshots).toHaveLength(1)
      expect(timeoutSnapshots[0]?.missedCount).toBe(REQUIRED_MISSED_HEARTBEATS)
      expect(timeoutSnapshots[0]?.lastRssBytes).toBeGreaterThan(0)
      expect(exitSnapshots[0]?.isReapedForHeartbeatTimeout).toBe(true)
      expect(exitSnapshots[0]?.isReapedForStartupTimeout).toBe(false)
      expect(exitSnapshots[1]?.code).toBe(ExitCode.OK)
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  )

  it(
    'forwards graceful shutdown to a real Elysia bootstrap Worker and exits 0 cleanly',
    async () => {
      const tempDir = await createTempDir()
      const deployDir = path.join(tempDir, 'supervised-worker')
      const initResult = await runInitCommand({
        targetDir: deployDir,
        writeStdout: () => {},
        writeStderr: () => {},
      })
      expect(initResult.exitCode).toBe(ExitCode.OK)

      let readyWebuiUrl: string | null = null
      let supervisor!: ProcessSupervisor

      supervisor = new ProcessSupervisor({
        entryScript: BOOTSTRAP_SCRIPT_PATH,
        workerArgs: [
          '--config',
          initResult.configPath,
          '--port',
          String(EPHEMERAL_PORT),
          '--audit-grace-ms',
          String(ZERO_GRACE_MS),
        ],
        cwd: deployDir,
        stdio: 'pipe',
        heartbeatIntervalMs: REAL_WORKER_HEARTBEAT_MS,
        shutdownTimeoutMs: FAST_SHUTDOWN_TIMEOUT_MS,
        shouldAttachProcessSignals: false,
        writeStdout: () => {},
        writeStderr: () => {},
        onWorkerReady: (message) => {
          readyWebuiUrl = message.webuiUrl
          void supervisor.shutdown('SIGTERM')
        },
      })

      const exitCode = await supervisor.run()
      expect(exitCode).toBe(ExitCode.OK)
      expect(readyWebuiUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  )

  it(
    'restarts with crash backoff on post-ready exit code 1 without fatal summary (Windows TerminateProcess) and on RUNTIME_CRASH (2)',
    async () => {
      const tempDir = await createTempDir()
      const postReadyKillScript = await writeFixtureWorkerScript(
        tempDir,
        'post-ready-kill-1.mjs',
        `process.send?.({ type: 'worker:ready', pid: process.pid, webuiUrl: null, bootMs: 3, degradedServices: [] })
setTimeout(() => process.exit(1), 15)
`,
      )
      const breakerEvents: CircuitBreakerSnapshot[] = []
      const exitSnapshots: WorkerExitSnapshot[] = []

      const supervisor = new ProcessSupervisor({
        entryScript: postReadyKillScript,
        stdio: 'pipe',
        heartbeatIntervalMs: 0,
        backoffBaseMs: FAST_BACKOFF_BASE_MS,
        backoffMaxMs: FAST_BACKOFF_MAX_MS,
        crashWindowMs: DEFAULT_BREAKER_WINDOW_MS,
        maxCrashesInWindow: 3,
        shouldAttachProcessSignals: false,
        writeStdout: () => {},
        writeStderr: () => {},
        onWorkerExit: (snapshot) => {
          exitSnapshots.push(snapshot)
        },
        onCircuitBreakerOpen: (snapshot) => {
          breakerEvents.push(snapshot)
        },
      })

      expect(await supervisor.run()).toBe(ExitCode.FATAL_STARTUP)
      expect(supervisor.spawnCount).toBe(3)
      expect(exitSnapshots.map((item) => item.code)).toEqual([1, 1, 1])
      expect(breakerEvents).toHaveLength(1)
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  )

  it(
    'restarts a real Elysia bootstrap Worker after post-ready uncaughtException until circuit breaker trips',
    async () => {
      const tempDir = await createTempDir()
      const deployDir = path.join(tempDir, 'runtime-crash-worker')
      const initResult = await runInitCommand({
        targetDir: deployDir,
        writeStdout: () => {},
        writeStderr: () => {},
      })
      expect(initResult.exitCode).toBe(ExitCode.OK)

      const crashWrapperScript = await writeFixtureWorkerScript(
        tempDir,
        'crash-wrapper.mjs',
        `import { pathToFileURL } from 'node:url'
const mod = await import(pathToFileURL(${JSON.stringify(BOOTSTRAP_SCRIPT_PATH)}).href)
await mod.runWorkerProcess(process.argv.slice(2), {
  cwd: ${JSON.stringify(deployDir)},
  shouldExitOnFatalError: true,
  onRuntimeReady() {
    setTimeout(() => {
      throw new Error('simulated post-ready plugin timer crash')
    }, 40)
    return undefined
  },
})
`,
      )
      const exitCodes: Array<number | null> = []
      const breakerEvents: CircuitBreakerSnapshot[] = []

      const supervisor = new ProcessSupervisor({
        entryScript: crashWrapperScript,
        workerArgs: [
          '--config',
          initResult.configPath,
          '--port',
          String(EPHEMERAL_PORT),
          '--audit-grace-ms',
          String(ZERO_GRACE_MS),
        ],
        cwd: deployDir,
        stdio: 'pipe',
        heartbeatIntervalMs: 0,
        backoffBaseMs: FAST_BACKOFF_BASE_MS,
        backoffMaxMs: FAST_BACKOFF_MAX_MS,
        crashWindowMs: DEFAULT_BREAKER_WINDOW_MS,
        maxCrashesInWindow: 2,
        shouldAttachProcessSignals: false,
        writeStdout: () => {},
        writeStderr: () => {},
        onWorkerExit: (snapshot) => {
          exitCodes.push(snapshot.code)
        },
        onCircuitBreakerOpen: (snapshot) => {
          breakerEvents.push(snapshot)
        },
      })

      expect(await supervisor.run()).toBe(ExitCode.FATAL_STARTUP)
      expect(supervisor.spawnCount).toBe(2)
      expect(exitCodes).toEqual([ExitCode.RUNTIME_CRASH, ExitCode.RUNTIME_CRASH])
      expect(breakerEvents).toHaveLength(1)
    },
    SUBPROCESS_TEST_TIMEOUT_MS,
  )

  it('converges cleanly when fork emits error without PID and attaches supervisor error guards', async () => {
    const fakeChild = Object.assign(new EventEmitter(), {
      pid: undefined,
      exitCode: null,
      signalCode: null,
      connected: false,
      stdout: null,
      stderr: null,
      kill: () => true,
      send: () => false,
    })
    const stderrLines: string[] = []
    const beforeRejectionListeners = process.listenerCount('unhandledRejection')

    const supervisor = new ProcessSupervisor({
      entryScript: '/nonexistent/worker.mjs',
      stdio: 'pipe',
      heartbeatIntervalMs: 0,
      shouldAttachProcessSignals: false,
      shouldAttachProcessErrorHandlers: true,
      writeStdout: () => {},
      writeStderr: (line) => stderrLines.push(line),
      forkFn: () => {
        queueMicrotask(() => {
          fakeChild.emit('error', new Error('spawn ENOENT'))
        })
        return fakeChild as unknown as ReturnType<typeof import('node:child_process').fork>
      },
    })

    expect(await supervisor.run()).toBe(ExitCode.FATAL_STARTUP)
    expect(stderrLines.join('\n')).toContain('spawn ENOENT')
    expect(process.listenerCount('unhandledRejection')).toBe(beforeRejectionListeners)
  })

  it('halts runaway exit-51 controlled reload loops once exceeding maxReloadsInWindow', async () => {
    let spawnCount = 0
    const breakerEvents: CircuitBreakerSnapshot[] = []
    const stderrLines: string[] = []
    const supervisor = new ProcessSupervisor({
      entryScript: '/virtual/reload-loop.mjs',
      stdio: 'pipe',
      heartbeatIntervalMs: 0,
      reloadWindowMs: 60_000,
      maxReloadsInWindow: 3,
      shouldAttachProcessSignals: false,
      writeStdout: () => {},
      writeStderr: (line) => stderrLines.push(line),
      onCircuitBreakerOpen: (snapshot) => breakerEvents.push(snapshot),
      forkFn: () => {
        spawnCount += 1
        const fakeChild = Object.assign(new EventEmitter(), {
          pid: 1000 + spawnCount,
          exitCode: null as number | null,
          signalCode: null,
          connected: false,
          stdout: null,
          stderr: null,
          kill: () => true,
          send: () => false,
        })
        queueMicrotask(() => {
          fakeChild.exitCode = ExitCode.CONTROLLED_RELOAD
          fakeChild.emit('exit', ExitCode.CONTROLLED_RELOAD, null)
        })
        return fakeChild as unknown as ReturnType<typeof import('node:child_process').fork>
      },
    })

    expect(await supervisor.run()).toBe(ExitCode.FATAL_STARTUP)
    expect(spawnCount).toBe(4)
    expect(breakerEvents).toHaveLength(1)
    expect(stderrLines.join('\n')).toContain('退出码 51')
  })
})
