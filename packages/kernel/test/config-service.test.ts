import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type CloseableWatcher,
  ConfigErrorCode,
  ConfigFileWatcher,
  type ConfigReconciledEvent,
  type ConfigService,
  ConfigServiceImpl,
  computeContentHash,
  createKernel,
  definePlugin,
  ElysiaError,
  HotReloadLevel,
  type KernelHandle,
  LoaderServiceImpl,
  RootChildGroup,
  SecretStore,
  ShutdownReason,
} from '../src/index.ts'

const TEMP_DIR_PREFIX = 'elysia-config-svc-'
const UTF8_ENCODING = 'utf8'
const CONFIG_FILENAME = 'elysia.config.json'
const SECRETS_FILENAME = 'secrets.json'
const SECRET_KEY_ADMIN_TOKEN = 'webui.admin_token'
const SECRET_KEY_BOT_TOKEN = 'telegram.bot_token'
const SECRET_KEY_DB_PASS = 'db.pass'
const SECRET_VALUE_ADMIN = 'sk-admin-secret-998877'
const SECRET_VALUE_BOT_INITIAL = 'bot-token-initial-112233'
const SECRET_VALUE_BOT_ROTATED = 'bot-token-rotated-445566'
const SECRET_VALUE_DB_INITIAL = 'db-pass-initial-9900'
const SECRET_VALUE_DB_ROTATED = 'db-pass-rotated-7788'
const ENV_OPENAI_KEY_NAME = 'TEST_OPENAI_API_KEY'
const ENV_OPENAI_KEY_VALUE = 'sk-env-openai-778899'
const PLAINTEXT_DEV_TOKEN = 'dev-plaintext-token-665544'
const UNREGISTERED_PLAINTEXT_BOT_TOKEN = 'raw-unregistered-token-999'
const SHORT_DEV_PLAINTEXT_TOKEN = 'abc1'
const UPDATED_WEBUI_PORT = 6140
const INITIAL_REV = 1
const SECOND_REV = 2
const WATCH_DEBOUNCE_TEST_MS = 250
const HTTP_BAD_REQUEST = 400
const HTTP_INTERNAL_ERROR = 500
const SILENT_LOG_SINK = { write(): void {} }

const createdTempDirs: string[] = []
const activeKernels: KernelHandle[] = []

async function createTempWorkspaceDir(): Promise<string> {
  const dirPath = await mkdtemp(path.join(os.tmpdir(), TEMP_DIR_PREFIX))
  createdTempDirs.push(dirPath)
  return dirPath
}

function createSilentKernel(rootDir: string): KernelHandle {
  const kernel = createKernel({ rootDir, logDestination: SILENT_LOG_SINK })
  activeKernels.push(kernel)
  return kernel
}

function createSecretsConfigJsonc(options?: {
  readonly strictSecrets?: boolean
  readonly adminToken?: string
  readonly databaseUrl?: string
  readonly extraEntryFields?: string
}): string {
  const isStrict = options?.strictSecrets ?? true
  const adminToken = options?.adminToken ?? `\${secret:${SECRET_KEY_ADMIN_TOKEN}}`
  const databaseUrl = options?.databaseUrl ?? 'file:./data/elysia.db'
  const extraEntryFields = options?.extraEntryFields ?? ''
  return `{
  // Keep top comment
  "schemaVersion": 1,
  "runtime": {
    "prefixes": ["/", "."],
    "strictSecrets": ${String(isStrict)},
  },
  "database": {
    "dialect": "sqlite",
    "url": "${databaseUrl}",
  },
  "webui": {
    "port": 5140,
    "auth": {
      "mode": "token",
      "adminToken": "${adminToken}",
    },
  },
  "entries": [
    {
      "id": "tg-bot",
      "plugin": "virtual:tg-bot",
      "enabled": true,
      "config": {
        "token": "\${secret:${SECRET_KEY_BOT_TOKEN}}",
        "apiKey": "\${env:${ENV_OPENAI_KEY_NAME}}",
        ${extraEntryFields}
      },
    },
  ],
}
`
}

async function writeSecretsFixture(
  secretsPath: string,
  entries: Readonly<Record<string, string>>,
): Promise<void> {
  await writeFile(secretsPath, JSON.stringify({ version: 1, secrets: entries }), UTF8_ENCODING)
}

afterEach(async () => {
  vi.useRealTimers()
  while (activeKernels.length > 0) {
    const kernel = activeKernels.pop()
    if (kernel) {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: 0 })
    }
  }
  while (createdTempDirs.length > 0) {
    const dirPath = createdTempDirs.pop()
    if (dirPath) {
      await rm(dirPath, { recursive: true, force: true })
    }
  }
})

describe('ConfigService secret resolution, strict plaintext guard, masking, and SecretStore rollback', () => {
  it('resolves secret and env placeholders in memory, syncs redactor, and masks both data and rawJsonc', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    const secretsPath = path.join(workspaceDir, SECRETS_FILENAME)

    await writeFile(
      configPath,
      createSecretsConfigJsonc({
        extraEntryFields: `"botToken": "${UNREGISTERED_PLAINTEXT_BOT_TOKEN}", "shortSecret": "${SHORT_DEV_PLAINTEXT_TOKEN}",`,
      }),
      UTF8_ENCODING,
    )
    await writeSecretsFixture(secretsPath, {
      [SECRET_KEY_ADMIN_TOKEN]: SECRET_VALUE_ADMIN,
      [SECRET_KEY_BOT_TOKEN]: SECRET_VALUE_BOT_INITIAL,
    })

    const kernel = createSilentKernel(workspaceDir)
    const configFiber = kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
      configPath,
      secretsPath,
      redactor: kernel.redactor,
      env: { NODE_ENV: 'production', [ENV_OPENAI_KEY_NAME]: ENV_OPENAI_KEY_VALUE },
    })
    await Promise.resolve(configFiber)

    const config = kernel.root.get('config', true) as ConfigService
    const snapshot = config.getSnapshot()
    expect(snapshot.rev).toBe(INITIAL_REV)
    expect(snapshot.data.webui.auth.adminToken).toBe(SECRET_VALUE_ADMIN)
    expect(snapshot.data.entries[0]?.config.token).toBe(SECRET_VALUE_BOT_INITIAL)
    expect(snapshot.data.entries[0]?.config.apiKey).toBe(ENV_OPENAI_KEY_VALUE)
    expect(Object.isFrozen(snapshot.data)).toBe(true)

    // Raw config file on disk still stores placeholder references, never resolved values.
    const diskText = await readFile(configPath, UTF8_ENCODING)
    expect(diskText).not.toContain(SECRET_VALUE_ADMIN)
    expect(diskText).not.toContain(ENV_OPENAI_KEY_VALUE)

    // Kernel SecretRedactor scrubs all resolved secrets from arbitrary text.
    const scrubbed = kernel.redactor.redactString(
      `leak ${SECRET_VALUE_ADMIN} / ${SECRET_VALUE_BOT_INITIAL} / ${ENV_OPENAI_KEY_VALUE}`,
    )
    expect(scrubbed).not.toContain(SECRET_VALUE_ADMIN)
    expect(scrubbed).not.toContain(SECRET_VALUE_BOT_INITIAL)
    expect(scrubbed).not.toContain(ENV_OPENAI_KEY_VALUE)

    // Masked snapshot hides both schema secrets and unregistered/short sensitive keys in data AND rawJsonc.
    const masked = config.getMaskedSnapshot()
    const serializedMasked = JSON.stringify(masked)
    expect(serializedMasked).not.toContain(SECRET_VALUE_ADMIN)
    expect(serializedMasked).not.toContain(SECRET_VALUE_BOT_INITIAL)
    expect(serializedMasked).not.toContain(ENV_OPENAI_KEY_VALUE)
    expect(masked.rawJsonc).not.toContain(UNREGISTERED_PLAINTEXT_BOT_TOKEN)
    expect(masked.rawJsonc).not.toContain(SHORT_DEV_PLAINTEXT_TOKEN)
    expect(masked.rawJsonc).toContain('// Keep top comment')
    expect(masked.rawJsonc).toContain(`\${secret:${SECRET_KEY_ADMIN_TOKEN}}`)
    const webuiMasked = masked.data.webui as { readonly auth: { readonly adminToken: unknown } }
    expect(webuiMasked.auth.adminToken).toEqual({
      masked: true,
      source: 'secret',
      ref: SECRET_KEY_ADMIN_TOKEN,
      value: '***',
    })
  })

  it('rejects plaintext secrets in strict/production mode and warns while masking in dev mode', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    const secretsPath = path.join(workspaceDir, SECRETS_FILENAME)

    await writeFile(
      configPath,
      createSecretsConfigJsonc({ strictSecrets: true, adminToken: PLAINTEXT_DEV_TOKEN }),
      UTF8_ENCODING,
    )
    await writeSecretsFixture(secretsPath, { [SECRET_KEY_BOT_TOKEN]: SECRET_VALUE_BOT_INITIAL })

    const strictKernel = createSilentKernel(workspaceDir)
    const strictFiber = strictKernel.mountRootChild(
      RootChildGroup.CONTROL_PLANE,
      ConfigServiceImpl,
      {
        configPath,
        secretsPath,
        redactor: strictKernel.redactor,
        env: { NODE_ENV: 'production', [ENV_OPENAI_KEY_NAME]: ENV_OPENAI_KEY_VALUE },
      },
    )
    try {
      await Promise.resolve(strictFiber)
      expect.unreachable('Expected CONFIG_SECRET_PLAINTEXT rejection')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ElysiaError)
      const domainError = error as ElysiaError
      expect(domainError.code).toBe(ConfigErrorCode.SECRET_PLAINTEXT)
      expect(domainError.httpStatus).toBe(HTTP_BAD_REQUEST)
    }

    // Missing secret reference fails with CONFIG_SECRET_NOT_FOUND (500).
    await writeFile(configPath, createSecretsConfigJsonc({ strictSecrets: true }), UTF8_ENCODING)
    const missingKernel = createSilentKernel(workspaceDir)
    const missingFiber = missingKernel.mountRootChild(
      RootChildGroup.CONTROL_PLANE,
      ConfigServiceImpl,
      {
        configPath,
        secretsPath,
        redactor: missingKernel.redactor,
        env: { NODE_ENV: 'development', [ENV_OPENAI_KEY_NAME]: ENV_OPENAI_KEY_VALUE },
      },
    )
    try {
      await Promise.resolve(missingFiber)
      expect.unreachable('Expected CONFIG_SECRET_NOT_FOUND rejection')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ElysiaError)
      const domainError = error as ElysiaError
      expect(domainError.code).toBe(ConfigErrorCode.SECRET_NOT_FOUND)
      expect(domainError.httpStatus).toBe(HTTP_INTERNAL_ERROR)
    }

    // Dev mode with strictSecrets: false warns in ring buffer and masks short/full plaintext.
    await writeFile(
      configPath,
      createSecretsConfigJsonc({ strictSecrets: false, adminToken: SHORT_DEV_PLAINTEXT_TOKEN }),
      UTF8_ENCODING,
    )
    const devKernel = createSilentKernel(workspaceDir)
    const devFiber = devKernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
      configPath,
      secretsPath,
      redactor: devKernel.redactor,
      env: { NODE_ENV: 'development', [ENV_OPENAI_KEY_NAME]: ENV_OPENAI_KEY_VALUE },
    })
    await Promise.resolve(devFiber)

    const devConfig = devKernel.root.get('config', true) as ConfigService
    const devMasked = devConfig.getMaskedSnapshot()
    expect(devMasked.rawJsonc).not.toContain(SHORT_DEV_PLAINTEXT_TOKEN)
    expect(JSON.stringify(devMasked.data)).not.toContain(SHORT_DEV_PLAINTEXT_TOKEN)
    const logQuery = devKernel.logBuffer.queryAfter(0)
    expect(logQuery.items.some((item) => item.level === 'warn')).toBe(true)
  })

  it('keeps SecretStore memory consistent when disk write fails and wraps corrupt JSON in ElysiaError', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const secretsPath = path.join(workspaceDir, SECRETS_FILENAME)
    await writeSecretsFixture(secretsPath, { [SECRET_KEY_ADMIN_TOKEN]: SECRET_VALUE_ADMIN })

    const failingStore = new SecretStore({
      filePath: secretsPath,
      renameFn: async () => {
        throw new Error('simulated disk full on rename')
      },
    })
    await failingStore.load()

    await expect(failingStore.set(SECRET_KEY_ADMIN_TOKEN, 'dirty-new-value')).rejects.toThrow(
      'simulated disk full on rename',
    )
    expect(failingStore.get(SECRET_KEY_ADMIN_TOKEN)).toBe(SECRET_VALUE_ADMIN)

    await expect(failingStore.delete(SECRET_KEY_ADMIN_TOKEN)).rejects.toThrow(
      'simulated disk full on rename',
    )
    expect(failingStore.get(SECRET_KEY_ADMIN_TOKEN)).toBe(SECRET_VALUE_ADMIN)

    // Corrupt secrets.json wraps JSON.parse SyntaxError into structured ElysiaError.
    await writeFile(secretsPath, '{ broken-json', UTF8_ENCODING)
    try {
      await failingStore.load()
      expect.unreachable('Expected ElysiaError on malformed secrets.json')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ElysiaError)
      expect((error as ElysiaError).code).toBe(ConfigErrorCode.VALIDATION_FAILED)
    }
  })
})

describe('ConfigService patch(), watch(), setSecret(), L0/L1/L2 reconciliation, and watcher', () => {
  it('coordinates L0 watch, dryRun, L1 database & loader reconcile, L2 restart, and DB secret rotation', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    const secretsPath = path.join(workspaceDir, SECRETS_FILENAME)
    await writeFile(
      configPath,
      createSecretsConfigJsonc({
        databaseUrl: `postgres://elysia:\${secret:${SECRET_KEY_DB_PASS}}@localhost:5432/elysia`,
      }),
      UTF8_ENCODING,
    )
    await writeSecretsFixture(secretsPath, {
      [SECRET_KEY_ADMIN_TOKEN]: SECRET_VALUE_ADMIN,
      [SECRET_KEY_BOT_TOKEN]: SECRET_VALUE_BOT_INITIAL,
      [SECRET_KEY_DB_PASS]: SECRET_VALUE_DB_INITIAL,
    })

    const receivedTokens: string[] = []
    const dbReloadCalls: (readonly string[])[] = []
    const l2Events: ConfigReconciledEvent[] = []
    const reconciledEvents: ConfigReconciledEvent[] = []

    const kernel = createSilentKernel(workspaceDir)
    kernel.root.on('config/reconciled', (event) => {
      reconciledEvents.push(event)
    })

    const configFiber = kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
      configPath,
      secretsPath,
      redactor: kernel.redactor,
      env: { NODE_ENV: 'development', [ENV_OPENAI_KEY_NAME]: ENV_OPENAI_KEY_VALUE },
      onDatabaseReloadRequested: (pointers) => {
        dbReloadCalls.push(pointers)
      },
      onL2RestartRequested: (event) => {
        l2Events.push(event)
      },
    })
    await Promise.resolve(configFiber)

    const loaderFiber = kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, {
      rootDir: workspaceDir,
      moduleImporter: async () => ({
        default: definePlugin<{ readonly token: string }>({
          name: 'virtual-tg-bot',
          apply(_ctx, pluginConfig) {
            receivedTokens.push(pluginConfig.token)
          },
        }),
      }),
    })
    await Promise.resolve(loaderFiber)

    const config = kernel.root.get('config', true) as ConfigService
    const loader = kernel.root.get('loader', true)
    expect(loader).toBeDefined()
    if (!loader) return
    await loader.reconcile(config.getSnapshot().data.entries)
    expect(receivedTokens).toEqual([SECRET_VALUE_BOT_INITIAL])

    // Wildcard watch pointer must be rejected.
    expect(() => config.watch('/runtime/*', () => {})).toThrow(ElysiaError)

    const watchedPrefixes: unknown[] = []
    const unwatch = config.watch('/runtime/prefixes', (nextVal) => {
      watchedPrefixes.push(nextVal)
    })

    // dryRun predicts L0 patch without mutating rev or emitting events.
    const dryResult = await config.patch({
      expectedRev: INITIAL_REV,
      actor: 'webui:admin',
      summary: 'dry-run prefix update',
      edits: [{ path: ['runtime', 'prefixes'], value: ['/', '!'] }],
      dryRun: true,
    })
    expect(dryResult.level).toBe(HotReloadLevel.L0_HOT_READ)
    expect(config.getSnapshot().rev).toBe(INITIAL_REV)
    expect(reconciledEvents).toHaveLength(0)

    // Real L0 patch updates snapshot, notifies watch, and emits config/reconciled.
    const l0Result = await config.patch({
      expectedRev: INITIAL_REV,
      actor: 'webui:admin',
      summary: 'update prefixes',
      edits: [{ path: ['runtime', 'prefixes'], value: ['/', '!'] }],
    })
    expect(l0Result.rev).toBe(SECOND_REV)
    expect(l0Result.level).toBe(HotReloadLevel.L0_HOT_READ)
    expect(watchedPrefixes).toEqual([['/', '!']])
    unwatch()

    // Rotating a secret referenced in database.url triggers real L1 DB reload & redacted patch.
    await config.setSecret(SECRET_KEY_DB_PASS, SECRET_VALUE_DB_ROTATED)
    expect(dbReloadCalls).toEqual([['/database/url']])
    const dbSecretEvent = reconciledEvents[reconciledEvents.length - 1]
    expect(dbSecretEvent?.level).toBe(HotReloadLevel.L1_SUBTREE_RELOAD)
    expect(dbSecretEvent?.changedPointers).toEqual(['/database/url'])
    expect(JSON.stringify(dbSecretEvent?.redactedPatch)).not.toContain(SECRET_VALUE_DB_ROTATED)

    // Rotating a managed secret referenced by an entry triggers targeted L1 entry reload.
    await config.setSecret(SECRET_KEY_BOT_TOKEN, SECRET_VALUE_BOT_ROTATED)
    expect(config.getSecret(SECRET_KEY_BOT_TOKEN)).toBe(SECRET_VALUE_BOT_ROTATED)
    expect(config.listSecretKeys()).toEqual([
      SECRET_KEY_DB_PASS,
      SECRET_KEY_BOT_TOKEN,
      SECRET_KEY_ADMIN_TOKEN,
    ])
    expect(receivedTokens).toEqual([SECRET_VALUE_BOT_INITIAL, SECRET_VALUE_BOT_ROTATED])

    // L2 webui.port change emits restartRequired: true and notifies L2 hook.
    const l2Result = await config.patch({
      expectedRev: config.getSnapshot().rev,
      actor: 'webui:admin',
      summary: 'change webui port',
      edits: [{ path: ['webui', 'port'], value: UPDATED_WEBUI_PORT }],
    })
    expect(l2Result.level).toBe(HotReloadLevel.L2_PROCESS_RESTART)
    expect(l2Result.restartRequired).toBe(true)
    expect(l2Events).toHaveLength(1)

    // Invalid reloadFromDisk fails safely, retaining previous valid snapshot.
    const revBeforeCorrupt = config.getSnapshot().rev
    await writeFile(configPath, '{ broken jsonc', UTF8_ENCODING)
    const rejectedEvent = await config.reloadFromDisk('disk:manual')
    expect(rejectedEvent.status).toBe('rejected')
    expect(rejectedEvent.issues?.length).toBeGreaterThan(0)
    expect(config.getSnapshot().rev).toBe(revBeforeCorrupt)
    expect(config.getSnapshot().data.webui.port).toBe(UPDATED_WEBUI_PORT)
    expect(config.validate('{ broken').ok).toBe(false)
    await config.setSecret('temp.extra_key', 'temp-secret-value-12345')
    expect(await config.deleteSecret('temp.extra_key')).toBe(true)
    expect(await config.deleteSecret('nonexistent.key')).toBe(false)
  })

  it('debounces disk notifications and suppresses self-write hash echoes using deterministic fake timers', async () => {
    vi.useFakeTimers()
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    let activeDiskContent = '{"schemaVersion": 1}\n'
    let capturedListener:
      | ((eventType: string, filename: string | Buffer | null) => void)
      | undefined
    let isClosed = false
    const observedHashes: string[] = []

    const watcher = new ConfigFileWatcher({
      configPath,
      debounceMs: WATCH_DEBOUNCE_TEST_MS,
      watchFn: (_dirPath, listener): CloseableWatcher => {
        capturedListener = listener
        return {
          close(): void {
            isClosed = true
          },
        }
      },
      readFileFn: async () => activeDiskContent,
      onExternalChange: (diskHash) => {
        observedHashes.push(diskHash)
      },
    })

    watcher.start()
    expect(watcher.isRunning).toBe(true)

    // Unrelated file change in same directory is ignored.
    capturedListener?.('change', 'other-file.json')
    await vi.advanceTimersByTimeAsync(WATCH_DEBOUNCE_TEST_MS)
    expect(observedHashes).toEqual([])

    // Self-write hash echo is silently suppressed.
    const selfContent = '{"schemaVersion": 1, "runtime": { "prefixes": ["/"] }}\n'
    activeDiskContent = selfContent
    watcher.recordSelfWriteHash(computeContentHash(selfContent))
    capturedListener?.('rename', CONFIG_FILENAME)
    await vi.advanceTimersByTimeAsync(WATCH_DEBOUNCE_TEST_MS)
    expect(observedHashes).toEqual([])

    // Rapid external save burst coalesces into one callback invocation.
    activeDiskContent = '{"schemaVersion": 1, "runtime": { "prefixes": ["!"] }}\n'
    capturedListener?.('change', CONFIG_FILENAME)
    capturedListener?.('rename', CONFIG_FILENAME)
    await vi.advanceTimersByTimeAsync(WATCH_DEBOUNCE_TEST_MS)
    expect(observedHashes).toEqual([computeContentHash(activeDiskContent)])

    watcher.stop()
    expect(isClosed).toBe(true)
    expect(watcher.isRunning).toBe(false)
  })
})
