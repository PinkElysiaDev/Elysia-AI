import { mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { bootstrapKernel } from '../src/bootstrap.ts'
import { collectSchemaSecretPaths, ElysiaRootConfigSchema } from '../src/config/schema.ts'
import type { KernelHandle } from '../src/cordis-facade.ts'
import { ElysiaError, KernelErrorCode } from '../src/errors.ts'
import { createPinoLogBridge } from '../src/logging/pino-exporter.ts'
import {
  createSecretRedactor,
  KEY_REDACTED_MARKER,
  VALUE_REDACTED_MARKER,
} from '../src/logging/redactor.ts'
import { createLogRingBuffer } from '../src/logging/ring-buffer.ts'
import { LogLevel } from '../src/logging/types.ts'
import { ShutdownReason } from '../src/shutdown.ts'

const TEMP_DIR_PREFIX = 'elysia-logging-file-'
const CONFIG_FILENAME = 'elysia.config.json'
const UTF8_ENCODING = 'utf8'
const DEFAULT_LOGS_REL_DIR = 'data/logs'
const CUSTOM_LOGS_REL_DIR = 'custom/logs'
const LOG_FILE_PREFIX = 'elysia-'
const LOG_FILE_EXTENSION = '.ndjson'
const ISO_DATE_LENGTH = 10
const AUDIT_GRACE_ZERO = 0
const DAY_ONE_ISO = '2026-12-09T23:59:59.000Z'
const DAY_TWO_ISO = '2026-12-10T00:00:01.000Z'
const DAY_ONE_KEY = '2026-12-09'
const DAY_TWO_KEY = '2026-12-10'
const TEST_API_SECRET = 'sk-file-sink-secret-991122'
const TEST_BEARER_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.filesinkpayload'
const TEST_DB_URL = 'postgres://admin:superSecretDbPass@db.internal:5432/elysia'
const TRAVERSAL_CANDIDATES: readonly string[] = [
  '../../outside-logs',
  '..\\..\\outside-logs',
  'data/../../outside-logs',
  '/etc/elysia-escape-logs',
  'C:\\Windows\\Temp\\elysia-escape-logs',
  'C:relative-drive-escape',
  'data/logs\0evil',
]

const createdTempDirs: string[] = []
const activeKernels: KernelHandle[] = []

async function createTempWorkspaceDir(): Promise<string> {
  const dirPath = await mkdtemp(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  createdTempDirs.push(dirPath)
  return dirPath
}

function getTodayUtcLogFilename(): string {
  const dateKey = new Date().toISOString().slice(0, ISO_DATE_LENGTH)
  return `${LOG_FILE_PREFIX}${dateKey}${LOG_FILE_EXTENSION}`
}

function createCaptureDestination(): {
  readonly chunks: string[]
  readonly stream: { write(chunk: string): void }
} {
  const chunks: string[] = []
  return {
    chunks,
    stream: {
      write(chunk: string): void {
        chunks.push(chunk)
      },
    },
  }
}

function parseNdjsonRecords(rawContent: string): readonly Record<string, unknown>[] {
  return rawContent
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

afterEach(async () => {
  while (activeKernels.length > 0) {
    const kernel = activeKernels.pop()
    if (kernel !== undefined) {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
    }
  }
  while (createdTempDirs.length > 0) {
    const dirPath = createdTempDirs.pop()
    if (dirPath !== undefined) {
      await rm(dirPath, { recursive: true, force: true })
    }
  }
})

describe('runtime.log.file daily NDJSON sink, L1 hot toggle, and prettyLogs', () => {
  it('writes redacted NDJSON to data/logs/elysia-YYYY-MM-DD.ndjson and releases handle immediately on L1 hot disable', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    await writeFile(
      configPath,
      JSON.stringify({
        schemaVersion: 1,
        runtime: {
          log: {
            level: 'info',
            file: {
              enabled: true,
            },
          },
        },
      }),
      UTF8_ENCODING,
    )

    const capture = createCaptureDestination()
    const booted = await bootstrapKernel({
      kernelOptions: {
        rootDir: workspaceDir,
        configPath,
        logDestination: capture.stream,
      },
      configOptions: { configPath },
      auditGraceMs: AUDIT_GRACE_ZERO,
    })
    activeKernels.push(booted.kernel)
    booted.kernel.redactor.register(TEST_API_SECRET)

    booted.kernel.root.logger('agent').info(
      {
        apiKey: TEST_API_SECRET,
        headers: { Authorization: `Bearer ${TEST_BEARER_TOKEN}` },
        dbUrl: TEST_DB_URL,
      },
      'persisted file log with secret %s',
      TEST_API_SECRET,
    )
    await booted.kernel.loggerBridge.flush()

    const logFilePath = path.join(workspaceDir, DEFAULT_LOGS_REL_DIR, getTodayUtcLogFilename())
    expect(booted.kernel.loggerBridge.isFileSinkEnabled()).toBe(true)
    expect(booted.kernel.loggerBridge.getActiveLogFilePath()).toBe(logFilePath)

    const initialRaw = await readFile(logFilePath, UTF8_ENCODING)
    for (const leaked of [TEST_API_SECRET, TEST_BEARER_TOKEN, 'superSecretDbPass']) {
      expect(initialRaw).not.toContain(leaked)
    }

    const records = parseNdjsonRecords(initialRaw)
    const persisted = records.find((item) => item.scope === 'agent')
    expect(persisted).toBeDefined()
    expect(persisted?.apiKey).toBe(KEY_REDACTED_MARKER)
    expect(persisted?.dbUrl).toBe(
      `postgres://admin:${VALUE_REDACTED_MARKER}@db.internal:5432/elysia`,
    )
    expect(persisted?.msg).toContain(VALUE_REDACTED_MARKER)

    // L1 hot disable stops writing immediately and releases the OS file handle (Windows unlinkable).
    await booted.config.patch({
      expectedRev: booted.config.getSnapshot().rev,
      actor: 'test:admin',
      summary: 'hot disable runtime.log.file',
      edits: [{ path: ['runtime', 'log', 'file', 'enabled'], value: false }],
    })

    expect(booted.kernel.loggerBridge.isFileSinkEnabled()).toBe(false)
    expect(booted.kernel.loggerBridge.getActiveLogFilePath()).toBeUndefined()

    booted.kernel.root.logger('agent').info('must NOT be written after file sink disabled')
    await booted.kernel.loggerBridge.flush()

    const afterDisableRaw = await readFile(logFilePath, UTF8_ENCODING)
    expect(afterDisableRaw).not.toContain('must NOT be written after file sink disabled')

    // On Windows, unlink fails with EBUSY/EPERM if the file descriptor was not closed.
    await unlink(logFilePath)
    await expect(readFile(logFilePath, UTF8_ENCODING)).rejects.toThrow()
  })

  it('supports L1 hot directory switch, releases old handle, and closes active handles on shutdown', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    await writeFile(
      configPath,
      JSON.stringify({
        schemaVersion: 1,
        runtime: {
          log: {
            level: 'info',
            file: {
              enabled: true,
              dir: DEFAULT_LOGS_REL_DIR,
            },
          },
        },
      }),
      UTF8_ENCODING,
    )

    const capture = createCaptureDestination()
    const booted = await bootstrapKernel({
      kernelOptions: {
        rootDir: workspaceDir,
        configPath,
        prettyLogs: true,
        logDestination: capture.stream,
      },
      configOptions: { configPath },
      auditGraceMs: AUDIT_GRACE_ZERO,
    })

    expect(booted.kernel.loggerBridge.isPrettyLogs()).toBe(true)
    booted.kernel.root.logger('boot').info({ step: 1 }, 'first directory entry')
    await booted.kernel.loggerBridge.flush()

    // Primary output uses lightweight human-readable formatting while disk file stays NDJSON.
    expect(capture.chunks.some((line) => line.includes('INFO [boot] first directory entry'))).toBe(
      true,
    )

    const originalFile = path.join(workspaceDir, DEFAULT_LOGS_REL_DIR, getTodayUtcLogFilename())
    const originalRecords = parseNdjsonRecords(await readFile(originalFile, UTF8_ENCODING))
    expect(originalRecords.some((item) => item.msg === 'first directory entry')).toBe(true)

    // L1 hot directory switch closes original file handle and starts writing to custom dir.
    await booted.config.patch({
      expectedRev: booted.config.getSnapshot().rev,
      actor: 'test:admin',
      summary: 'switch log file dir',
      edits: [{ path: ['runtime', 'log', 'file', 'dir'], value: CUSTOM_LOGS_REL_DIR }],
    })

    // Original file handle must already be closed and unlinkable.
    await unlink(originalFile)

    booted.kernel.root.logger('boot').info({ step: 2 }, 'second directory entry')
    await booted.kernel.loggerBridge.flush()

    const switchedFile = path.join(workspaceDir, CUSTOM_LOGS_REL_DIR, getTodayUtcLogFilename())
    const switchedRecords = parseNdjsonRecords(await readFile(switchedFile, UTF8_ENCODING))
    expect(switchedRecords.some((item) => item.msg === 'second directory entry')).toBe(true)

    // Graceful shutdown must close the active handle cleanly so the workspace can be removed on Windows.
    const report = await booted.kernel.shutdown({ reason: ShutdownReason.SIGNAL, exitCode: 0 })
    expect(report.timedOut).toBe(false)
    expect(report.errors).toEqual([])
    expect(booted.kernel.loggerBridge.getActiveLogFilePath()).toBeUndefined()

    await rm(workspaceDir, { recursive: true, force: true })
  })

  it('rotates daily NDJSON files across UTC midnight and blocks path traversal directories', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const redactor = createSecretRedactor([TEST_API_SECRET])
    const ringBuffer = createLogRingBuffer()
    const capture = createCaptureDestination()
    let currentClock = new Date(DAY_ONE_ISO)

    const bridge = createPinoLogBridge({
      level: LogLevel.INFO,
      redactor,
      ringBuffer,
      destination: capture.stream,
      prettyLogs: true,
      now: () => currentClock,
      fileSink: {
        rootDir: workspaceDir,
        enabled: true,
      },
    })

    try {
      for (const maliciousDir of TRAVERSAL_CANDIDATES) {
        try {
          bridge.configureFileSink({ rootDir: workspaceDir, enabled: true, dir: maliciousDir })
          expect.unreachable(`Expected path traversal rejection for: ${maliciousDir}`)
        } catch (error: unknown) {
          expect(error).toBeInstanceOf(ElysiaError)
          expect((error as ElysiaError).code).toBe(KernelErrorCode.RECONCILE_FAILED)
        }
      }

      // Failed traversal attempts must leave the previous valid file sink intact.
      bridge.emit({
        level: LogLevel.INFO,
        scope: 'rotator',
        args: ['day one secret %s', TEST_API_SECRET],
      })
      currentClock = new Date(DAY_TWO_ISO)
      bridge.emit({ level: LogLevel.WARN, scope: 'rotator', args: ['day two record'] })
      await bridge.flush()

      const logsDir = path.join(workspaceDir, DEFAULT_LOGS_REL_DIR)
      const files = (await readdir(logsDir)).sort()
      expect(files).toEqual([
        `${LOG_FILE_PREFIX}${DAY_ONE_KEY}${LOG_FILE_EXTENSION}`,
        `${LOG_FILE_PREFIX}${DAY_TWO_KEY}${LOG_FILE_EXTENSION}`,
      ])

      const dayOnePath = path.join(logsDir, `${LOG_FILE_PREFIX}${DAY_ONE_KEY}${LOG_FILE_EXTENSION}`)
      const dayTwoPath = path.join(logsDir, `${LOG_FILE_PREFIX}${DAY_TWO_KEY}${LOG_FILE_EXTENSION}`)
      const dayOneRaw = await readFile(dayOnePath, UTF8_ENCODING)
      const dayTwoRaw = await readFile(dayTwoPath, UTF8_ENCODING)

      expect(dayOneRaw).not.toContain(TEST_API_SECRET)
      expect(dayOneRaw).toContain(`day one secret ${VALUE_REDACTED_MARKER}`)
      expect(dayTwoRaw).toContain('day two record')

      // Day one handle was closed during midnight rotation; day two closes on dispose().
      await unlink(dayOnePath)
      await bridge.dispose()
      await unlink(dayTwoPath)
    } finally {
      await bridge.dispose()
    }
  })

  it('rotates by maxFileBytes (.seq.ndjson), prunes files older than maxDays, and validates otel/log schema secrets', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const logsDir = path.join(workspaceDir, DEFAULT_LOGS_REL_DIR)
    const capture = createCaptureDestination()
    const bridge = createPinoLogBridge({
      level: LogLevel.INFO,
      redactor: createSecretRedactor(),
      ringBuffer: createLogRingBuffer(),
      destination: capture.stream,
      now: () => new Date('2026-06-15T12:00:00.000Z'),
      fileSink: {
        rootDir: workspaceDir,
        enabled: true,
        maxFileBytes: 180,
        maxDays: 3,
      },
    })

    try {
      await writeFile(
        path.join(logsDir, 'elysia-2026-06-10.ndjson'),
        '{"old":true}\n',
        UTF8_ENCODING,
      )
      await writeFile(
        path.join(logsDir, 'elysia-2026-06-13.ndjson'),
        '{"keep":true}\n',
        UTF8_ENCODING,
      )
      await writeFile(path.join(logsDir, 'notes.txt'), 'keep me', UTF8_ENCODING)

      bridge.emit({ level: LogLevel.INFO, scope: 'rot', args: ['record-1 '.repeat(12)] })
      bridge.emit({ level: LogLevel.INFO, scope: 'rot', args: ['record-2 '.repeat(12)] })
      bridge.emit({ level: LogLevel.INFO, scope: 'rot', args: ['record-3 '.repeat(12)] })
      await bridge.flush()

      const files = (await readdir(logsDir)).sort()
      expect(files).not.toContain('elysia-2026-06-10.ndjson')
      expect(files).toContain('elysia-2026-06-13.ndjson')
      expect(files).toContain('notes.txt')
      expect(files).toContain('elysia-2026-06-15.ndjson')
      expect(files).toContain('elysia-2026-06-15.1.ndjson')
    } finally {
      await bridge.dispose()
    }

    const parsed = ElysiaRootConfigSchema.parse({
      runtime: {
        log: { file: { enabled: true, maxFileSizeMb: 25, maxDays: 7 } },
        otel: {
          enabled: true,
          serviceName: 'elysia-prod',
          otlpEndpoint: 'https://otel.example.com/v1/traces',
          headers: { Authorization: 'Bearer top-secret' },
        },
      },
    })
    expect(parsed.runtime.log.file.maxFileSizeMb).toBe(25)
    expect(parsed.runtime.log.file.maxDays).toBe(7)
    expect(parsed.runtime.otel?.serviceName).toBe('elysia-prod')

    const secretPaths = collectSchemaSecretPaths(ElysiaRootConfigSchema).map((p) => p.join('.'))
    expect(secretPaths).toContain('runtime.otel.headers.*')
  })

  it('trips file sink circuit breaker after a single write error and recovers on reconfigure', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const logsDir = path.join(workspaceDir, DEFAULT_LOGS_REL_DIR)
    const capture = createCaptureDestination()
    const exportErrors: unknown[] = []
    const bridge = createPinoLogBridge({
      level: LogLevel.INFO,
      redactor: createSecretRedactor(),
      ringBuffer: createLogRingBuffer(),
      destination: capture.stream,
      now: () => new Date('2026-06-15T12:00:00.000Z'),
      onExportError: (err) => exportErrors.push(err),
      fileSink: { rootDir: workspaceDir, enabled: true },
    })

    try {
      await mkdir(path.join(logsDir, 'elysia-2026-06-15.ndjson'), { recursive: true })

      bridge.emit({ level: LogLevel.INFO, scope: 'cb', args: ['first failure triggers breaker'] })
      bridge.emit({ level: LogLevel.INFO, scope: 'cb', args: ['second write is short-circuited'] })
      await bridge.flush()

      expect(bridge.isFileSinkCircuitTripped()).toBe(true)
      expect(exportErrors).toHaveLength(1)
      expect(capture.chunks.length).toBeGreaterThanOrEqual(2)

      bridge.configureFileSink({ rootDir: workspaceDir, enabled: true, dir: CUSTOM_LOGS_REL_DIR })
      expect(bridge.isFileSinkCircuitTripped()).toBe(false)
      bridge.emit({ level: LogLevel.INFO, scope: 'cb', args: ['recovered write'] })
      await bridge.flush()
      const recovered = await readFile(
        path.join(workspaceDir, CUSTOM_LOGS_REL_DIR, 'elysia-2026-06-15.ndjson'),
        UTF8_ENCODING,
      )
      expect(recovered).toContain('recovered write')
    } finally {
      await bridge.dispose()
    }
  })

  it('hot-resizes ringBufferSize via L0 config watch and wires runtime.otel bridge on bootstrap', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    await writeFile(
      configPath,
      JSON.stringify({
        schemaVersion: 1,
        runtime: {
          log: { level: 'info', ringBufferSize: 120, file: { enabled: false } },
          otel: {
            enabled: true,
            serviceName: 'elysia-boot-otel',
            otlpEndpoint: 'http://127.0.0.1:4318',
          },
        },
      }),
      UTF8_ENCODING,
    )

    const capture = createCaptureDestination()
    const booted = await bootstrapKernel({
      kernelOptions: {
        rootDir: workspaceDir,
        configPath,
        logDestination: capture.stream,
      },
      configOptions: { configPath },
      auditGraceMs: AUDIT_GRACE_ZERO,
    })

    try {
      expect(booted.kernel.logBuffer.capacity).toBe(120)
      expect(booted.kernel.otelBridge.isEnabled).toBe(true)

      for (let i = 1; i <= 150; i += 1) {
        booted.kernel.root.logger('ring').info(`msg-${String(i)}`)
      }
      await booted.config.patch({
        expectedRev: booted.config.getSnapshot().rev,
        actor: 'test:admin',
        summary: 'shrink ring buffer',
        edits: [{ path: ['runtime', 'log', 'ringBufferSize'], value: 100 }],
      })
      expect(booted.kernel.logBuffer.capacity).toBe(100)
      const afterShrink = booted.kernel.logBuffer.queryAfter(0)
      expect(afterShrink.items).toHaveLength(100)
      expect(afterShrink.items.filter((item) => item.scope === 'ring').at(-1)?.message).toBe(
        'msg-150',
      )

      await booted.config.patch({
        expectedRev: booted.config.getSnapshot().rev,
        actor: 'test:admin',
        summary: 'disable otel',
        edits: [{ path: ['runtime', 'otel', 'enabled'], value: false }],
      })
      expect(booted.kernel.otelBridge.isEnabled).toBe(false)
    } finally {
      await booted.kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
    }
  })

  it('tracks droppedCount when file sink circuit trips and auto-recovers via half-open probe after 60s cooldown', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const logsDir = path.join(workspaceDir, DEFAULT_LOGS_REL_DIR)
    const redactor = createSecretRedactor()
    const ringBuffer = createLogRingBuffer()
    const capture = createCaptureDestination()
    let currentTimeMs = Date.parse(DAY_ONE_ISO)

    const bridge = createPinoLogBridge({
      level: LogLevel.INFO,
      redactor,
      ringBuffer,
      destination: capture.stream,
      now: () => new Date(currentTimeMs),
      fileSink: { rootDir: workspaceDir, enabled: true },
    })

    try {
      // Remove logsDir and replace with a regular file so openSync fails and trips the circuit breaker.
      await rm(logsDir, { recursive: true, force: true })
      await writeFile(logsDir, 'blocking-file', UTF8_ENCODING)

      bridge.emit({ level: LogLevel.INFO, scope: 'breaker', args: ['fail-write-1'] })
      expect(bridge.isFileSinkCircuitTripped()).toBe(true)
      expect(bridge.getFileSinkDroppedCount()).toBe(1)

      // Within 60s cooldown, writes are counted as dropped without throwing or retrying disk I/O.
      currentTimeMs += 10_000
      bridge.emit({ level: LogLevel.INFO, scope: 'breaker', args: ['dropped-during-cooldown'] })
      expect(bridge.isFileSinkCircuitTripped()).toBe(true)
      expect(bridge.getFileSinkDroppedCount()).toBe(2)

      // Restore directory and advance past 60s cooldown -> half-open probe succeeds and clears breaker!
      await unlink(logsDir)
      await mkdir(logsDir, { recursive: true })
      currentTimeMs += 60_000
      bridge.emit({ level: LogLevel.INFO, scope: 'breaker', args: ['recovered-after-cooldown'] })
      await bridge.flush()

      expect(bridge.isFileSinkCircuitTripped()).toBe(false)
      expect(bridge.getFileSinkDroppedCount()).toBe(2)
      const recoveredPath = bridge.getActiveLogFilePath()
      expect(recoveredPath).toBeDefined()
      const records = parseNdjsonRecords(await readFile(recoveredPath as string, UTF8_ENCODING))
      expect(records.some((item) => item.msg === 'recovered-after-cooldown')).toBe(true)
    } finally {
      await bridge.dispose()
    }
  })
})
