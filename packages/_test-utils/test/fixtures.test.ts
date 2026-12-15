import fs from 'node:fs/promises'
import os from 'node:os'
import { CORE_TABLE_NAMES } from '@elysia-ai/database'
import { FiberStatus, toFiberStatus } from '@elysia-ai/kernel'
import { describe, expect, it } from 'vitest'
import {
  createMemoryDb,
  createTempWorkspace,
  createTestKernel,
  TEST_UTILS_PACKAGE_NAME,
  waitForEvent,
} from '../src/index.ts'

const EXPECTED_CORE_TABLE_COUNT = 12
const SHORT_EVENT_TIMEOUT_MS = 30

describe('@elysia-ai/test-utils Shared Fixtures', () => {
  it('creates isolated temp workspaces with path-escape guards and AsyncDisposable cleanup', async () => {
    expect(TEST_UTILS_PACKAGE_NAME).toBe('@elysia-ai/test-utils')

    let trackedRootDir = ''
    {
      await using workspace = await createTempWorkspace({
        prefix: 'elysia-fixture-test-',
        files: { 'nested/hello.txt': 'world' },
      })
      trackedRootDir = workspace.rootDir
      expect(await workspace.readTextFile('nested/hello.txt')).toBe('world')

      await workspace.writeJsonFile('meta.json', { version: 1 })
      expect(JSON.parse(await workspace.readTextFile('meta.json'))).toEqual({ version: 1 })
      expect(() => workspace.resolvePath('..', 'outside.txt')).toThrow(RangeError)
    }

    await expect(fs.access(trackedRootDir)).rejects.toThrow()

    const failPrefix = `elysia-fixture-fail-${String(Date.now())}-`
    await expect(
      createTempWorkspace({
        prefix: failPrefix,
        files: { '../escape.txt': 'blocked' },
      }),
    ).rejects.toThrow(RangeError)
    const tmpEntries = await fs.readdir(os.tmpdir())
    expect(tmpEntries.some((entry) => entry.startsWith(failPrefix))).toBe(false)
  })

  it('creates isolated test kernels with captured logs and deterministic waitForEvent()', async () => {
    await using kernel = createTestKernel()
    kernel.root.logger('fixture-probe').info('hello-fixture')
    expect(kernel.capturedLogLines.join('')).toContain('hello-fixture')

    const statusPromise = waitForEvent(kernel.root, 'internal/status', {
      predicate: (fiber) => toFiberStatus(fiber.state) === FiberStatus.ACTIVE,
    })
    const sampleFiber = kernel.root.plugin({ name: 'event-target', apply() {} })
    const [matchedFiber] = await statusPromise
    expect(matchedFiber.name).toBe('event-target')
    await sampleFiber.dispose()

    await expect(
      waitForEvent(kernel.root, 'internal/status', { timeoutMs: SHORT_EVENT_TIMEOUT_MS }),
    ).rejects.toThrow(/Timed out/)

    const abortController = new AbortController()
    abortController.abort(new Error('manual-cancel'))
    await expect(
      waitForEvent(kernel.root, 'internal/status', { signal: abortController.signal }),
    ).rejects.toThrow('manual-cancel')
  })

  it('creates isolated in-memory SQLite databases migrated with all 12 core tables', async () => {
    await using memoryDb = await createMemoryDb()
    expect(memoryDb.migrationReports[0]?.applied).toEqual(['0001_init_core'])

    const rows = memoryDb.connection.raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ readonly name: string }>
    expect(rows).toHaveLength(EXPECTED_CORE_TABLE_COUNT)
    for (const tableName of CORE_TABLE_NAMES) {
      expect(rows.some((row) => row.name === tableName)).toBe(true)
    }

    await using unmigratedDb = await createMemoryDb({ shouldMigrate: false })
    expect(unmigratedDb.migrationReports).toEqual([])
  })
})
