import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  applyJsoncEdits,
  buildV1ToV2MigrationActions,
  CONFIG_SCHEMA_VERSION_CURRENT,
  ConfigParseError,
  ConfigServiceImpl,
  createKernel,
  findSystemEntryInList,
  findSystemPluginBridgeSpec,
  type KernelHandle,
  LoaderServiceImpl,
  LogLevel,
  SystemPluginPackage,
  shutdownKernel,
} from '../src/index.ts'

const SILENT_LOG = { write(): void {} }

const createdDirs: string[] = []
const createdKernels: KernelHandle[] = []

afterEach(async () => {
  while (createdKernels.length > 0) {
    const kernel = createdKernels.pop()
    if (kernel && !kernel.isShuttingDown()) {
      await shutdownKernel(kernel)
    }
  }
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function createConfigTestHarness(
  initialConfig: Readonly<Record<string, unknown>>,
  onDatabaseReloadRequested?: (changedPointers: readonly string[]) => Promise<void> | void,
  logLevel: LogLevel = LogLevel.ERROR,
) {
  const dir = await mkdtemp(path.join(tmpdir(), 'elysia-cfg-v2-'))
  createdDirs.push(dir)
  const configPath = path.join(dir, 'elysia.config.json')
  await writeFile(configPath, `${JSON.stringify(initialConfig, null, 2)}\n`, 'utf8')

  const kernel = createKernel({
    rootDir: dir,
    configPath,
    logLevel,
    logDestination: SILENT_LOG,
  })
  createdKernels.push(kernel)
  await Promise.resolve(
    kernel.root.plugin(ConfigServiceImpl, {
      configPath,
      shouldWatchDisk: false,
      onDatabaseReloadRequested,
    }),
  )
  return { dir, configPath, kernel, config: kernel.root.config as ConfigServiceImpl }
}

describe('v2-bridge migration and system plugin helpers', () => {
  it('resolves bridge specs by canonical package name and shorthand and locates system entries', () => {
    expect(findSystemPluginBridgeSpec(SystemPluginPackage.WEBUI)?.defaultEntryId).toBe('webui')
    expect(findSystemPluginBridgeSpec('bot-agent')?.legacyRootKey).toBe('fusion')
    expect(findSystemPluginBridgeSpec('unknown-plugin')).toBeUndefined()

    const entries = [
      { id: 'w', plugin: '@elysia-ai/plugin-webui', enabled: true, required: true, config: {} },
      { id: 'd', plugin: 'database', enabled: true, required: true, config: {} },
    ]
    expect(findSystemEntryInList(entries, SystemPluginPackage.WEBUI)?.id).toBe('w')
    expect(findSystemEntryInList(entries, SystemPluginPackage.DATABASE)?.id).toBe('d')
    expect(findSystemEntryInList(entries, SystemPluginPackage.AGENT)).toBeUndefined()
  })

  it('builds comment-preserving v1 -> v2 migration actions hoisting L0 kernel fields and converting legacy blocks', () => {
    const rawV1 = {
      schemaVersion: 1,
      runtime: {
        prefixes: ['/'],
        nicknames: ['Elysia'],
        strictSecrets: false,
        log: { level: 'debug' },
      },
      database: { dialect: 'sqlite', url: 'file:./data/app.db' },
      webui: { enabled: false, port: 5140 },
      agent: { defaultModel: 'openai/gpt-4.1' },
      fusion: {},
      entries: [
        // Existing system entry should not be duplicated
        { id: 'bot-agent', plugin: '@elysia-ai/plugin-bot-agent', enabled: true, config: {} },
        { id: 'custom-a', plugin: 'elysia-ai-plugin-demo', enabled: true, config: { x: 1 } },
      ],
    }

    const actions = buildV1ToV2MigrationActions(rawV1)
    expect(actions.length).toBeGreaterThan(5)

    const rawText = `// Keep user header comment\n${JSON.stringify(rawV1, null, 2)}\n`
    const migratedText = applyJsoncEdits(
      rawText,
      actions.map((action) => action.edit),
    )
    expect(migratedText).toContain('// Keep user header comment')

    const parsed = JSON.parse(migratedText.replace('// Keep user header comment\n', '')) as Record<
      string,
      unknown
    >
    expect(parsed.schemaVersion).toBe(CONFIG_SCHEMA_VERSION_CURRENT)
    expect(parsed.strictSecrets).toBe(false)
    expect(parsed.log).toEqual({ level: 'debug' })
    expect(parsed.runtime).toBeUndefined()
    expect(parsed.database).toBeUndefined()
    expect(parsed.webui).toBeUndefined()
    expect(parsed.agent).toBeUndefined()
    expect(parsed.fusion).toBeUndefined()

    const migratedEntries = parsed.entries as readonly Record<string, unknown>[]
    // 4 newly migrated system entries + 2 existing entries (bot-agent wasn't duplicated)
    expect(migratedEntries).toHaveLength(6)
    const webuiEntry = migratedEntries.find((e) => e.id === 'webui')
    expect(webuiEntry?.enabled).toBe(false)
    expect(webuiEntry?.plugin).toBe(SystemPluginPackage.WEBUI)
  })
})

describe('ConfigService entry CRUD, protected guards, and v2 database L1 trigger', () => {
  it('supports createEntry, updateEntry (all fields + no-op + dryRun), cloneEntry, reorderEntries, and deleteEntry', async () => {
    const dbReloadSpy = vi.fn()
    const { config } = await createConfigTestHarness(
      {
        schemaVersion: 2,
        entries: [
          {
            id: 'webui',
            plugin: '@elysia-ai/plugin-webui',
            enabled: true,
            required: true,
            config: { enabled: true, host: '127.0.0.1', port: 5140 },
          },
          {
            id: 'database',
            plugin: '@elysia-ai/plugin-database',
            enabled: true,
            required: true,
            config: { dialect: 'sqlite', url: 'file:./data/v2.db' },
          },
        ],
      },
      dbReloadSpy,
    )

    // 1. createEntry (dryRun + real + duplicate rejection)
    const dryRes = await config.createEntry({
      expectedRev: config.getSnapshot().rev,
      actor: 'test',
      dryRun: true,
      entry: { id: 'demo-1', plugin: 'elysia-ai-plugin-demo', enabled: true, config: { a: 1 } },
    })
    expect(dryRes.rev).toBe(2)
    expect(config.getSnapshot().rev).toBe(1)

    const createRes = await config.createEntry({
      expectedRev: 1,
      actor: 'test',
      entry: {
        id: 'demo-1',
        plugin: 'elysia-ai-plugin-demo',
        enabled: true,
        group: 'tools',
        config: { a: 1 },
      },
    })
    expect(createRes.rev).toBe(2)

    await expect(
      config.createEntry({
        expectedRev: createRes.rev,
        actor: 'test',
        entry: { id: 'demo-1', plugin: 'elysia-ai-plugin-demo', enabled: true, config: {} },
      }),
    ).rejects.toThrow(/already exists/)

    // 2. updateEntry (all optional fields, null clears, no-op, missing entry, protected guard)
    const noopRes = await config.updateEntry({
      expectedRev: createRes.rev,
      actor: 'test',
      entryId: 'demo-1',
      patch: {},
    })
    expect(noopRes.changedPointers).toEqual([])

    const updRes = await config.updateEntry({
      expectedRev: createRes.rev,
      actor: 'test',
      entryId: 'demo-1',
      patch: {
        enabled: false,
        required: true,
        group: null,
        when: 'platform == "onebot"',
        filter: { op: 'eq', field: 'platform', value: 'onebot' },
        config: { a: 2 },
      },
    })
    expect(updRes.rev).toBe(3)

    const clearRes = await config.updateEntry({
      expectedRev: updRes.rev,
      actor: 'test',
      entryId: 'demo-1',
      patch: { when: null, filter: null, enabled: true, required: false },
    })
    expect(clearRes.rev).toBe(4)

    await expect(
      config.updateEntry({
        expectedRev: clearRes.rev,
        actor: 'test',
        entryId: 'nonexistent',
        patch: { enabled: false },
      }),
    ).rejects.toThrow(/not found/)

    await expect(
      config.updateEntry({
        expectedRev: clearRes.rev,
        actor: 'test',
        entryId: 'webui',
        patch: { enabled: false },
      }),
    ).rejects.toThrow(/cannot be disabled/)

    // Updating v2 @elysia-ai/plugin-database entry triggers onDatabaseReloadRequested
    const dbUpd = await config.updateEntry({
      expectedRev: clearRes.rev,
      actor: 'test',
      entryId: 'database',
      patch: { config: { dialect: 'sqlite', url: 'file:./data/v2-next.db' } },
    })
    expect(dbReloadSpy).toHaveBeenCalledTimes(1)

    // 3. cloneEntry (success + missing source + duplicate id)
    const cloneRes = await config.cloneEntry({
      expectedRev: dbUpd.rev,
      actor: 'test',
      sourceEntryId: 'demo-1',
      newEntryId: 'demo-2',
      enabled: true,
    })
    expect(config.getSnapshot().data.entries.map((e) => e.id)).toContain('demo-2')

    await expect(
      config.cloneEntry({
        expectedRev: cloneRes.rev,
        actor: 'test',
        sourceEntryId: 'missing-src',
        newEntryId: 'demo-3',
      }),
    ).rejects.toThrow(/not found/)

    await expect(
      config.cloneEntry({
        expectedRev: cloneRes.rev,
        actor: 'test',
        sourceEntryId: 'demo-1',
        newEntryId: 'demo-2',
      }),
    ).rejects.toThrow(/already exists/)

    // 4. reorderEntries (partial list appends remaining entries + rejects invalid/duplicate ID)
    const reorderRes = await config.reorderEntries({
      expectedRev: cloneRes.rev,
      actor: 'test',
      orderedIds: ['demo-2', 'demo-1'],
    })
    expect(config.getSnapshot().data.entries.map((e) => e.id)).toEqual([
      'demo-2',
      'demo-1',
      'webui',
      'database',
    ])

    await expect(
      config.reorderEntries({
        expectedRev: reorderRes.rev,
        actor: 'test',
        orderedIds: ['demo-1', 'unknown-id'],
      }),
    ).rejects.toThrow(/Invalid entry id/)

    // 5. deleteEntry (success + protected block + not found)
    await expect(
      config.deleteEntry({
        expectedRev: reorderRes.rev,
        actor: 'test',
        entryId: 'webui',
      }),
    ).rejects.toThrow(/cannot be deleted/)

    await expect(
      config.deleteEntry({
        expectedRev: reorderRes.rev,
        actor: 'test',
        entryId: 'no-such-entry',
      }),
    ).rejects.toThrow(/not found/)

    const delRes = await config.deleteEntry({
      expectedRev: reorderRes.rev,
      actor: 'test',
      entryId: 'demo-2',
    })
    expect(delRes.rev).toBe(reorderRes.rev + 1)
    expect(config.getSnapshot().data.entries.map((e) => e.id)).not.toContain('demo-2')
  })

  it('allows creating and updating disabled draft entries without required fields, then validates on enable via updateEntry or loader.enableEntry', async () => {
    const { dir, kernel, config } = await createConfigTestHarness(
      { schemaVersion: 2, entries: [] },
      undefined,
      LogLevel.INFO,
    )
    const strictPlugin = {
      name: 'strict-adapter',
      Config: z.object({ token: z.string().min(1, { message: 'token 不能为空' }) }),
      apply() {},
    }
    await Promise.resolve(
      kernel.root.plugin(LoaderServiceImpl, {
        rootDir: dir,
        moduleImporter: async () => ({ default: strictPlugin }),
      }),
    )

    const loader = kernel.root.loader as LoaderServiceImpl

    // Creating an enabled entry without required token fails validation.
    await expect(
      config.createEntry({
        expectedRev: config.getSnapshot().rev,
        actor: 'test',
        entry: { id: 'strict-1', plugin: 'strict-adapter', enabled: true, config: {} },
      }),
    ).rejects.toBeInstanceOf(ConfigParseError)

    // Creating a disabled draft entry with empty config succeeds and logs info.
    const createDraftRes = await config.createEntry({
      expectedRev: config.getSnapshot().rev,
      actor: 'test',
      entry: { id: 'strict-draft', plugin: 'strict-adapter', enabled: false, config: {} },
    })
    expect(createDraftRes.rev).toBe(2)

    // Updating partial config while still disabled succeeds.
    const draftUpdateRes = await config.updateEntry({
      expectedRev: createDraftRes.rev,
      actor: 'test',
      entryId: 'strict-draft',
      patch: { config: { token: '' } },
    })
    expect(draftUpdateRes.rev).toBe(3)

    // Enabling via updateEntry validates effective config and rejects with ConfigParseError.
    await expect(
      config.updateEntry({
        expectedRev: draftUpdateRes.rev,
        actor: 'test',
        entryId: 'strict-draft',
        patch: { enabled: true },
      }),
    ).rejects.toBeInstanceOf(ConfigParseError)

    // Enabling via loader.enableEntry validates entry.config and emits warning log.
    await expect(loader.enableEntry('strict-draft', 'test')).rejects.toBeInstanceOf(
      ConfigParseError,
    )

    const logs = kernel.logBuffer.queryAfter(0).items
    expect(logs.some((entry) => entry.scope === 'config' && entry.message.includes('草稿'))).toBe(
      true,
    )
    expect(
      logs.some(
        (entry) =>
          entry.scope === 'config' &&
          entry.level === LogLevel.WARN &&
          entry.message.includes('strict-draft'),
      ),
    ).toBe(true)

    // Filling the required field and enabling succeeds.
    const filledRes = await config.updateEntry({
      expectedRev: draftUpdateRes.rev,
      actor: 'test',
      entryId: 'strict-draft',
      patch: { config: { token: 'ok-token' }, enabled: true },
    })
    expect(filledRes.rev).toBe(4)
  })
})
