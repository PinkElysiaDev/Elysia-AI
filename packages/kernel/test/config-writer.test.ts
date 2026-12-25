import { mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseConfigOrThrow } from '../src/config/parser.ts'
import {
  CONFIG_ERROR_DOMAIN,
  ConfigErrorCode,
  ConfigParseError,
  ConfigWriteLockedError,
  StaleWriteError,
} from '../src/config/types.ts'
import {
  applyJsoncEdits,
  atomicWriteFile,
  createConfigBackup,
  DEFAULT_RENAME_BACKOFF_STEP_MS,
  DEFAULT_RENAME_MAX_ATTEMPTS,
  hasJsonPathConflict,
  mergeAndApplyJsoncEdits,
  reorderJsoncArrayElements,
  writePatchedConfigFile,
} from '../src/config/writer.ts'

const HTTP_CONFLICT = 409
const HTTP_SERVICE_UNAVAILABLE = 503
const UPDATED_COOLDOWN_MS = 9000
const UPDATED_TEMPERATURE = 0.2
const UPDATED_MEMBER_RANK = 25
const PERMISSION_LEVEL_INSERTED_RANK = 5
const PERMISSION_LEVEL_BLOCKED_RANK = 0
const PERMISSION_LEVEL_MEMBER_RANK = 10
const PERMISSION_LEVEL_ADMIN_RANK = 100
const BACKUP_LIMIT_SMALL = 3
const BACKUP_WRITE_COUNT = 5
const EXPECTED_PATCHED_ENTRY_COUNT = 2
const LOCK_FAILURES_BEFORE_SUCCESS = 9
const LOCK_CODE_CYCLE_SIZE = 3
const EXPECTED_BACKOFF_DELAYS: readonly number[] = Array.from(
  { length: DEFAULT_RENAME_MAX_ATTEMPTS - 1 },
  (_, index) => DEFAULT_RENAME_BACKOFF_STEP_MS * (index + 1),
)
const INITIAL_REV = 1
const NEXT_REV = 2
const STALE_CURRENT_REV = 5
const JSONC_ARRAY_APPEND_INDEX = -1
const BASE_TIMESTAMP_MS = 1_700_000_000_000
const TEMP_DIR_PREFIX = 'elysia-config-writer-'
const UTF8_ENCODING = 'utf8'
const TEMP_FILE_SUFFIX = '.tmp'

const COMMENTED_BASE_JSONC = `{
  // 主配置顶部注释：必须完整保留
  "schemaVersion": 1,
  "runtime": {
    /* 前缀与昵称块注释 */
    "prefixes": ["/", "."],
    "nicknames": ["爱莉", "Elysia"],
  },
  "agent": {
    "defaultTemperature": 0.7,
  },
  "entries": [
    {
      // 欢迎插件注释
      "id": "plugin-welcome",
      "plugin": "@elysia-ai/plugin-welcome",
      "enabled": true,
      "group": "community",
      "config": {
        "cooldownMs": 3000,
      },
    },
  ],
}
`

const createdTempDirs: string[] = []

async function createIsolatedTempDir(): Promise<string> {
  const dirPath = await mkdtemp(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  createdTempDirs.push(dirPath)
  return dirPath
}

function createErrnoError(code: string, message: string): NodeJS.ErrnoException {
  const errnoError = new Error(message) as NodeJS.ErrnoException
  errnoError.code = code
  return errnoError
}

function selectSimulatedLockCode(attemptNumber: number): 'EBUSY' | 'EACCES' | 'EPERM' {
  const slot = (attemptNumber - 1) % LOCK_CODE_CYCLE_SIZE
  if (slot === 0) return 'EBUSY'
  return slot === 1 ? 'EACCES' : 'EPERM'
}

async function expectNoLeftoverTempFiles(dirPath: string): Promise<void> {
  const leftoverTempFiles = (await readdir(dirPath)).filter((name) =>
    name.endsWith(TEMP_FILE_SUFFIX),
  )
  expect(leftoverTempFiles).toEqual([])
}

afterEach(async () => {
  while (createdTempDirs.length > 0) {
    const dirPath = createdTempDirs.pop()
    if (dirPath) {
      await rm(dirPath, { recursive: true, force: true })
    }
  }
})

describe('comment-preserving JSONC edits and three-way merge', () => {
  it('preserves line comments, block comments, trailing commas, and CRLF during localized edits', () => {
    const crlfInput = COMMENTED_BASE_JSONC.replaceAll('\n', '\r\n')
    const patched = applyJsoncEdits(crlfInput, [
      { path: ['entries', 0, 'config', 'cooldownMs'], value: UPDATED_COOLDOWN_MS },
      { path: ['entries', 0, 'group'], value: undefined },
      {
        path: ['entries', 1],
        value: {
          id: 'plugin-echo',
          plugin: '@elysia-ai/plugin-echo',
          enabled: true,
          config: {},
        },
      },
    ])

    expect(patched).toContain('// 主配置顶部注释：必须完整保留')
    expect(patched).toContain('/* 前缀与昵称块注释 */')
    expect(patched).toContain('// 欢迎插件注释')
    expect(patched).toContain('\r\n')

    const parsed = parseConfigOrThrow(patched)
    expect(parsed.entries).toHaveLength(EXPECTED_PATCHED_ENTRY_COUNT)
    expect(parsed.entries[0]?.config.cooldownMs).toBe(UPDATED_COOLDOWN_MS)
    expect(parsed.entries[0]?.group).toBeUndefined()
    expect(parsed.entries[1]?.id).toBe('plugin-echo')
  })

  it('merges disjoint external disk edits with caller edits while preserving all comments', () => {
    const externallyEditedDiskText = applyJsoncEdits(COMMENTED_BASE_JSONC, [
      { path: ['runtime', 'nicknames'], value: ['爱莉', 'Elysia', '小爱'] },
    ])

    const merged = mergeAndApplyJsoncEdits({
      baseText: COMMENTED_BASE_JSONC,
      diskText: externallyEditedDiskText,
      expectedRev: INITIAL_REV,
      currentRev: INITIAL_REV,
      edits: [{ path: ['agent', 'defaultTemperature'], value: UPDATED_TEMPERATURE }],
    })

    expect(merged.isThreeWayMerged).toBe(true)
    expect(merged.externalChangedPointers).toEqual(['/runtime/nicknames'])
    expect(merged.nextText).toContain('// 主配置顶部注释：必须完整保留')
    expect(merged.nextText).toContain('/* 前缀与昵称块注释 */')

    const parsed = parseConfigOrThrow(merged.nextText)
    expect(parsed.runtime.nicknames).toEqual(['爱莉', 'Elysia', '小爱'])
    expect(parsed.agent.defaultTemperature).toBe(UPDATED_TEMPERATURE)
  })

  it('throws StaleWriteError (409) on same-path or ancestor-path conflicts and revision mismatch', () => {
    expect(hasJsonPathConflict(['runtime'], ['runtime', 'prefixes'])).toBe(true)
    expect(hasJsonPathConflict(['runtime', 'nicknames'], ['agent', 'defaultTemperature'])).toBe(
      false,
    )

    const conflictingDiskText = applyJsoncEdits(COMMENTED_BASE_JSONC, [
      { path: ['runtime', 'prefixes'], value: ['!', '/'] },
    ])

    try {
      mergeAndApplyJsoncEdits({
        baseText: COMMENTED_BASE_JSONC,
        diskText: conflictingDiskText,
        expectedRev: INITIAL_REV,
        currentRev: INITIAL_REV,
        edits: [{ path: ['runtime', 'prefixes'], value: ['?', '/'] }],
      })
      expect.unreachable('Expected StaleWriteError on conflicting path')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(StaleWriteError)
      const staleError = error as StaleWriteError
      expect(staleError.code).toBe(ConfigErrorCode.CONFLICT)
      expect(staleError.domain).toBe(CONFIG_ERROR_DOMAIN)
      expect(staleError.httpStatus).toBe(HTTP_CONFLICT)
      expect(staleError.retryable).toBe(true)
      expect(staleError.conflictPointers).toEqual(['/runtime/prefixes'])
    }

    // Disjoint edit rejected when three-way merge is explicitly disabled.
    expect(() =>
      mergeAndApplyJsoncEdits({
        baseText: COMMENTED_BASE_JSONC,
        diskText: conflictingDiskText,
        expectedRev: INITIAL_REV,
        currentRev: INITIAL_REV,
        edits: [{ path: ['agent', 'defaultTemperature'], value: UPDATED_TEMPERATURE }],
        shouldAllowThreeWayMerge: false,
      }),
    ).toThrow(StaleWriteError)

    // Revision mismatch without external disk diff throws StaleWriteError.
    expect(() =>
      mergeAndApplyJsoncEdits({
        baseText: COMMENTED_BASE_JSONC,
        diskText: COMMENTED_BASE_JSONC,
        expectedRev: INITIAL_REV,
        currentRev: NEXT_REV,
        edits: [{ path: ['agent', 'defaultTemperature'], value: UPDATED_TEMPERATURE }],
      }),
    ).toThrow(StaleWriteError)

    // Stale expectedRev must still fail even when disk also carries an unrelated comment edit.
    const commentedDiskText = `// external comment added later\n${COMMENTED_BASE_JSONC}`
    expect(() =>
      mergeAndApplyJsoncEdits({
        baseText: COMMENTED_BASE_JSONC,
        diskText: commentedDiskText,
        expectedRev: INITIAL_REV,
        currentRev: STALE_CURRENT_REV,
        edits: [{ path: ['agent', 'defaultTemperature'], value: UPDATED_TEMPERATURE }],
      }),
    ).toThrow(StaleWriteError)
  })

  it('deletes elements from single-line JSONC arrays with trailing comma and inline comment without corrupting syntax', async () => {
    const inlineArrayJsonc = [
      '{',
      '  "schemaVersion": 1,',
      '  "runtime": {',
      '    "prefixes": ["/", "."], // inline prefix comment',
      '    "nicknames": ["爱莉", "Elysia",], // inline trailing-comma array comment',
      '  },',
      '}',
      '',
    ].join('\n')

    const patchedLastDeleted = applyJsoncEdits(inlineArrayJsonc, [
      { path: ['runtime', 'prefixes', 1], value: undefined },
      { path: ['runtime', 'nicknames', 1], value: undefined },
    ])

    expect(patchedLastDeleted).toContain('// inline prefix comment')
    expect(patchedLastDeleted).toContain('// inline trailing-comma array comment')
    expect(patchedLastDeleted).not.toContain('""]')

    const parsedLastDeleted = parseConfigOrThrow(patchedLastDeleted)
    expect(parsedLastDeleted.runtime.prefixes).toEqual(['/'])
    expect(parsedLastDeleted.runtime.nicknames).toEqual(['爱莉'])

    // Deleting index 0 and emptying a single-item inline array also keep valid JSONC & comments.
    const singleItemJsonc = [
      '{',
      '  "schemaVersion": 1,',
      '  "runtime": {',
      '    "prefixes": ["/", "."], // keep comment on CRLF',
      '  },',
      '}',
      '',
    ].join('\r\n')
    const patchedFirstDeleted = applyJsoncEdits(singleItemJsonc, [
      { path: ['runtime', 'prefixes', 0], value: undefined },
    ])
    expect(patchedFirstDeleted).toContain('// keep comment on CRLF')
    expect(patchedFirstDeleted).toContain('\r\n')
    expect(parseConfigOrThrow(patchedFirstDeleted).runtime.prefixes).toEqual(['.'])

    const emptiedInlineArray = applyJsoncEdits(
      '{\n  "schemaVersion": 1,\n  "runtime": {\n    "prefixes": ["/"], // empty me\n  },\n}\n',
      [{ path: ['runtime', 'prefixes', 0], value: undefined }],
    )
    expect(emptiedInlineArray).toContain('// empty me')
    expect(parseConfigOrThrow(emptiedInlineArray).runtime.prefixes).toEqual([])

    // End-to-end writePatchedConfigFile pre-validation gate succeeds on inline array deletion.
    const tempDir = await createIsolatedTempDir()
    const configPath = path.join(tempDir, 'elysia.config.json')
    const backupDir = path.join(tempDir, 'data', 'backups', 'config')
    await writeFile(configPath, inlineArrayJsonc, UTF8_ENCODING)

    const result = await writePatchedConfigFile({
      configPath,
      backupDir,
      baseText: inlineArrayJsonc,
      expectedRev: INITIAL_REV,
      currentRev: INITIAL_REV,
      edits: [{ path: ['runtime', 'prefixes', 1], value: undefined }],
    })
    expect(result.nextConfig.runtime.prefixes).toEqual(['/'])
    expect(result.nextText).toContain('// inline prefix comment')
  })

  it('rejects stale index patches with 409 StaleWriteError when external edits shift runtime.permissionLevels or entries by id', () => {
    const keyedBaseJsonc = JSON.stringify(
      {
        schemaVersion: 1,
        runtime: {
          permissionLevels: [
            { id: 'blocked', label: '已封禁', rank: PERMISSION_LEVEL_BLOCKED_RANK },
            { id: 'member', label: '普通成员', rank: PERMISSION_LEVEL_MEMBER_RANK },
            { id: 'admin', label: '管理员', rank: PERMISSION_LEVEL_ADMIN_RANK, tierAlias: 'admin' },
          ],
        },
        agent: {
          defaultTemperature: 0.7,
        },
        entries: [
          { id: 'plugin-welcome', plugin: '@elysia-ai/plugin-welcome', enabled: true, config: {} },
          { id: 'plugin-echo', plugin: '@elysia-ai/plugin-echo', enabled: true, config: {} },
        ],
      },
      null,
      2,
    )

    // External human prepends "guest" at index 0, shifting "blocked" -> 1 and "member" -> 2.
    const diskWithPrependedLevel = applyJsoncEdits(keyedBaseJsonc, [
      {
        path: ['runtime', 'permissionLevels'],
        value: [
          { id: 'guest', label: '访客', rank: PERMISSION_LEVEL_INSERTED_RANK },
          { id: 'blocked', label: '已封禁', rank: PERMISSION_LEVEL_BLOCKED_RANK },
          { id: 'member', label: '普通成员', rank: PERMISSION_LEVEL_MEMBER_RANK },
          { id: 'admin', label: '管理员', rank: PERMISSION_LEVEL_ADMIN_RANK, tierAlias: 'admin' },
        ],
      },
    ])

    // Stale caller attempts to add tierAlias or edit rank on old index 1 ("member", now "blocked").
    try {
      mergeAndApplyJsoncEdits({
        baseText: keyedBaseJsonc,
        diskText: diskWithPrependedLevel,
        expectedRev: INITIAL_REV,
        currentRev: INITIAL_REV,
        edits: [
          { path: ['runtime', 'permissionLevels', 1, 'tierAlias'], value: 'moderator' },
          { path: ['runtime', 'permissionLevels', 1, 'rank'], value: UPDATED_MEMBER_RANK },
        ],
      })
      expect.unreachable('Expected 409 StaleWriteError when permissionLevels shifted by id')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(StaleWriteError)
      const staleError = error as StaleWriteError
      expect(staleError.httpStatus).toBe(HTTP_CONFLICT)
      expect(staleError.conflictPointers).toEqual([
        '/runtime/permissionLevels/1/tierAlias',
        '/runtime/permissionLevels/1/rank',
      ])
    }

    // Disjoint caller edit outside permissionLevels still merges cleanly.
    const mergedDisjoint = mergeAndApplyJsoncEdits({
      baseText: keyedBaseJsonc,
      diskText: diskWithPrependedLevel,
      expectedRev: INITIAL_REV,
      currentRev: INITIAL_REV,
      edits: [{ path: ['agent', 'defaultTemperature'], value: UPDATED_TEMPERATURE }],
    })
    expect(mergedDisjoint.isThreeWayMerged).toBe(true)
    const parsedDisjoint = parseConfigOrThrow(mergedDisjoint.nextText)
    expect(parsedDisjoint.runtime.permissionLevels[0]?.id).toBe('guest')
    expect(parsedDisjoint.runtime.permissionLevels[1]?.id).toBe('blocked')
    expect(parsedDisjoint.runtime.permissionLevels[1]?.tierAlias).toBeUndefined()
    expect(parsedDisjoint.agent.defaultTemperature).toBe(UPDATED_TEMPERATURE)

    // External reorder of entries also blocks stale positional patch on index 0.
    const diskWithReorderedEntries = applyJsoncEdits(keyedBaseJsonc, [
      {
        path: ['entries'],
        value: [
          { id: 'plugin-echo', plugin: '@elysia-ai/plugin-echo', enabled: true, config: {} },
          { id: 'plugin-welcome', plugin: '@elysia-ai/plugin-welcome', enabled: true, config: {} },
        ],
      },
    ])
    expect(() =>
      mergeAndApplyJsoncEdits({
        baseText: keyedBaseJsonc,
        diskText: diskWithReorderedEntries,
        expectedRev: INITIAL_REV,
        currentRev: INITIAL_REV,
        edits: [{ path: ['entries', 0, 'enabled'], value: false }],
      }),
    ).toThrow(StaleWriteError)

    // In-place field update on permissionLevels[0] (same id, same length) allows disjoint index 2 edit.
    const diskWithInPlaceLabelEdit = applyJsoncEdits(keyedBaseJsonc, [
      { path: ['runtime', 'permissionLevels', 0, 'label'], value: '已拉黑' },
    ])
    const mergedInPlace = mergeAndApplyJsoncEdits({
      baseText: keyedBaseJsonc,
      diskText: diskWithInPlaceLabelEdit,
      expectedRev: INITIAL_REV,
      currentRev: INITIAL_REV,
      edits: [{ path: ['runtime', 'permissionLevels', 2, 'label'], value: '超级管理员' }],
    })
    const parsedInPlace = parseConfigOrThrow(mergedInPlace.nextText)
    expect(parsedInPlace.runtime.permissionLevels[0]?.label).toBe('已拉黑')
    expect(parsedInPlace.runtime.permissionLevels[2]?.label).toBe('超级管理员')
  })
})

describe('rolling backups and Windows lock-retry atomic file replacement', () => {
  it('rotates rolling backups up to maxBackups and returns undefined when target does not exist', async () => {
    const tempDir = await createIsolatedTempDir()
    const configPath = path.join(tempDir, 'elysia.config.json')
    const backupDir = path.join(tempDir, 'data', 'backups', 'config')

    expect(await createConfigBackup(configPath, { backupDir })).toBeUndefined()

    await writeFile(configPath, COMMENTED_BASE_JSONC, UTF8_ENCODING)
    const createdBackups: string[] = []
    for (let index = 0; index < BACKUP_WRITE_COUNT; index += 1) {
      const backupPath = await createConfigBackup(configPath, {
        backupDir,
        maxBackups: BACKUP_LIMIT_SMALL,
        nowMs: BASE_TIMESTAMP_MS + index,
      })
      expect(backupPath).toBeDefined()
      if (backupPath) createdBackups.push(path.basename(backupPath))
    }

    const remainingFiles = (await readdir(backupDir)).sort()
    expect(remainingFiles).toHaveLength(BACKUP_LIMIT_SMALL)
    expect(remainingFiles).toEqual(createdBackups.slice(-BACKUP_LIMIT_SMALL))
  })

  it('retries EBUSY/EACCES/EPERM with 25ms * attempt linear backoff and succeeds on attempt 10', async () => {
    const tempDir = await createIsolatedTempDir()
    const targetPath = path.join(tempDir, 'elysia.config.json')
    await writeFile(targetPath, '{"schemaVersion": 1}', UTF8_ENCODING)

    const recordedDelays: number[] = []
    let renameCallCount = 0

    const report = await atomicWriteFile(targetPath, COMMENTED_BASE_JSONC, {
      renameFn: async (sourcePath, destPath) => {
        renameCallCount += 1
        if (renameCallCount <= LOCK_FAILURES_BEFORE_SUCCESS) {
          const code = selectSimulatedLockCode(renameCallCount)
          throw createErrnoError(code, `Simulated Windows ${code} lock`)
        }
        await rename(sourcePath, destPath)
      },
      delayFn: async (delayMs) => {
        recordedDelays.push(delayMs)
      },
    })

    expect(report.attempts).toBe(DEFAULT_RENAME_MAX_ATTEMPTS)
    expect(recordedDelays).toEqual(EXPECTED_BACKOFF_DELAYS)
    expect(await readFile(targetPath, UTF8_ENCODING)).toBe(COMMENTED_BASE_JSONC)
    await expectNoLeftoverTempFiles(tempDir)
  })

  it('throws CONFIG_WRITE_LOCKED (503), cleans temp file, and preserves original file after 10 lock failures', async () => {
    const tempDir = await createIsolatedTempDir()
    const targetPath = path.join(tempDir, 'elysia.config.json')
    const originalContent = '{"schemaVersion": 1}\n'
    await writeFile(targetPath, originalContent, UTF8_ENCODING)

    const recordedDelays: number[] = []

    try {
      await atomicWriteFile(targetPath, COMMENTED_BASE_JSONC, {
        renameFn: async () => {
          throw createErrnoError('EBUSY', 'Persistent antivirus file lock')
        },
        delayFn: async (delayMs) => {
          recordedDelays.push(delayMs)
        },
      })
      expect.unreachable('Expected ConfigWriteLockedError after 10 failures')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ConfigWriteLockedError)
      const lockError = error as ConfigWriteLockedError
      expect(lockError.code).toBe(ConfigErrorCode.WRITE_LOCKED)
      expect(lockError.domain).toBe(CONFIG_ERROR_DOMAIN)
      expect(lockError.httpStatus).toBe(HTTP_SERVICE_UNAVAILABLE)
      expect(lockError.retryable).toBe(true)
      expect(lockError.attempts).toBe(DEFAULT_RENAME_MAX_ATTEMPTS)
      expect(lockError.errnoCode).toBe('EBUSY')
    }

    expect(recordedDelays).toEqual(EXPECTED_BACKOFF_DELAYS)
    expect(await readFile(targetPath, UTF8_ENCODING)).toBe(originalContent)
    await expectNoLeftoverTempFiles(tempDir)
  })

  it('aborts immediately without retrying on non-lock rename errors and cleans up temp file', async () => {
    const tempDir = await createIsolatedTempDir()
    const targetPath = path.join(tempDir, 'elysia.config.json')
    await writeFile(targetPath, '{"schemaVersion": 1}', UTF8_ENCODING)

    const recordedDelays: number[] = []
    await expect(
      atomicWriteFile(targetPath, COMMENTED_BASE_JSONC, {
        renameFn: async () => {
          throw createErrnoError('ENOSPC', 'No space left on device')
        },
        delayFn: async (delayMs) => {
          recordedDelays.push(delayMs)
        },
      }),
    ).rejects.toThrow('No space left on device')

    expect(recordedDelays).toEqual([])
    await expectNoLeftoverTempFiles(tempDir)
  })

  it('validates before touching disk or backups and persists valid patches end-to-end', async () => {
    const tempDir = await createIsolatedTempDir()
    const configPath = path.join(tempDir, 'elysia.config.json')
    const backupDir = path.join(tempDir, 'data', 'backups', 'config')
    await writeFile(configPath, COMMENTED_BASE_JSONC, UTF8_ENCODING)

    // Invalid patch must fail pre-validation without modifying file or creating backups.
    await expect(
      writePatchedConfigFile({
        configPath,
        backupDir,
        baseText: COMMENTED_BASE_JSONC,
        expectedRev: INITIAL_REV,
        currentRev: INITIAL_REV,
        edits: [{ path: ['webui', 'port'], value: 'not-a-number' }],
      }),
    ).rejects.toThrow(ConfigParseError)

    expect(await readFile(configPath, UTF8_ENCODING)).toBe(COMMENTED_BASE_JSONC)
    await expect(readdir(backupDir)).rejects.toThrow()

    // Valid patch writes backup, replaces file atomically, and retains all comments.
    const writeResult = await writePatchedConfigFile({
      configPath,
      backupDir,
      baseText: COMMENTED_BASE_JSONC,
      expectedRev: INITIAL_REV,
      currentRev: INITIAL_REV,
      edits: [{ path: ['entries', 0, 'config', 'cooldownMs'], value: UPDATED_COOLDOWN_MS }],
    })

    expect(writeResult.attempts).toBe(1)
    expect(writeResult.backupPath).toBeDefined()
    expect(writeResult.nextConfig.entries[0]?.config.cooldownMs).toBe(UPDATED_COOLDOWN_MS)
    const persisted = await readFile(configPath, UTF8_ENCODING)
    expect(persisted).toContain('// 主配置顶部注释：必须完整保留')
    expect(persisted).toContain('// 欢迎插件注释')
    expect((await readdir(backupDir)).length).toBe(1)
  })

  it('K06: inserts array entries via isArrayInsertion and reorders AST slices while preserving internal comments', () => {
    const inserted = applyJsoncEdits(COMMENTED_BASE_JSONC, [
      {
        path: ['entries', 0],
        isArrayInsertion: true,
        value: {
          id: 'plugin-inserted',
          plugin: '@elysia-ai/plugin-inserted',
          enabled: false,
          config: {},
        },
      },
      {
        path: ['entries', JSONC_ARRAY_APPEND_INDEX],
        value: {
          id: 'plugin-appended',
          plugin: '@elysia-ai/plugin-appended',
          enabled: false,
          config: {},
        },
      },
    ])
    expect(inserted).toContain('// 欢迎插件注释')
    const parsedInserted = parseConfigOrThrow(inserted)
    expect(parsedInserted.entries.map((entry) => entry.id)).toEqual([
      'plugin-inserted',
      'plugin-welcome',
      'plugin-appended',
    ])

    const twoEntriesJsonc = `{
  "schemaVersion": 1,
  "entries": [
    {
      // first comment
      "id": "first",
      "plugin": "virtual:first",
      "enabled": true,
      "config": {}
    },
    {
      // second comment
      "id": "second",
      "plugin": "virtual:second",
      "enabled": true,
      "config": {}
    }
  ]
}
`
    const reordered = reorderJsoncArrayElements(twoEntriesJsonc, ['entries'], [1, 0], [])
    expect(reordered).toContain('// first comment')
    expect(reordered).toContain('// second comment')
    expect(reordered.indexOf('// second comment')).toBeLessThan(
      reordered.indexOf('// first comment'),
    )
    expect(parseConfigOrThrow(reordered).entries.map((entry) => entry.id)).toEqual([
      'second',
      'first',
    ])
  })
})
