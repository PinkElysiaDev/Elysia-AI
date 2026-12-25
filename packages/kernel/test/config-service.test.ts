import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { ElysiaRootConfigSchema } from '../src/config/schema.ts'
import {
  expandEntryExtraSecretPointers,
  parseExactSecretReference,
  resolveDefaultSecretsPath,
} from '../src/config/secrets.ts'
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
  FiberStatus,
  HotReloadLevel,
  type KernelHandle,
  LoaderServiceImpl,
  maskConfigForApi,
  maskJsoncTextForApi,
  RootChildGroup,
  SecretStore,
  ShutdownReason,
  StaleWriteError,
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
const REAL_WATCHER_DEBOUNCE_MS = 20
const FAKE_WATCHER_DEBOUNCE_MS = 10
const FAKE_WATCHER_SETTLE_MS = 25
const STALE_REV_OFFSET = 99
const EXPECTED_WATCHER_ERROR_COUNT = 2
const EXPECTED_K03_REJECTION_COUNT = 3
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
    expect(logQuery.items.some((entry) => entry.level === 'warn')).toBe(true)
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
    const unwatch = config.watch('/runtime/prefixes', (nextValue) => {
      watchedPrefixes.push(nextValue)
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
    const revBeforeDbSecret = config.getSnapshot().rev
    await config.setSecret(SECRET_KEY_DB_PASS, SECRET_VALUE_DB_ROTATED)
    expect(config.getSnapshot().rev).toBe(revBeforeDbSecret + 1)
    expect(dbReloadCalls).toEqual([['/database/url']])
    const dbSecretEvent = reconciledEvents[reconciledEvents.length - 1]
    expect(dbSecretEvent?.level).toBe(HotReloadLevel.L1_SUBTREE_RELOAD)
    expect(dbSecretEvent?.changedPointers).toEqual(['/database/url'])
    expect(JSON.stringify(dbSecretEvent?.redactedPatch)).not.toContain(SECRET_VALUE_DB_ROTATED)

    // Rotating a managed secret referenced by an entry triggers targeted L1 entry reload.
    const revBeforeEntrySecret = config.getSnapshot().rev
    await config.setSecret(SECRET_KEY_BOT_TOKEN, SECRET_VALUE_BOT_ROTATED)
    expect(config.getSnapshot().rev).toBe(revBeforeEntrySecret + 1)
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

    // Unreferenced secret mutations update Vault & redactor without bumping rev or emitting events.
    const eventCountBeforeUnrefSecret = reconciledEvents.length
    const unrefSecretValue = 'temp-secret-value-12345'
    await config.setSecret('temp.extra_key', unrefSecretValue)
    expect(config.getSnapshot().rev).toBe(revBeforeCorrupt)
    expect(reconciledEvents).toHaveLength(eventCountBeforeUnrefSecret)
    expect(kernel.redactor.redactString(`token=${unrefSecretValue}`)).not.toContain(
      unrefSecretValue,
    )
    expect(await config.deleteSecret('temp.extra_key')).toBe(true)
    expect(config.getSnapshot().rev).toBe(revBeforeCorrupt)
    expect(reconciledEvents).toHaveLength(eventCountBeforeUnrefSecret)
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

describe('Plugin .meta({ secret: true }) wiring, dynamic index shift, and URL credential mask scrubbing', () => {
  it('blocks plaintext plugin secret in production, masks getMaskedSnapshot, syncs redactor, and tracks shifted entry indices', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    const secretsPath = path.join(workspaceDir, SECRETS_FILENAME)
    const plaintextPassphrase = 'ultra-custom-passphrase-884422'
    const managedPassphraseKey = 'vault.custom_passphrase'
    const managedPassphraseValue = 'vault-resolved-passphrase-773311'
    const managedAccountCodeKey = 'vault.acc_code'

    const vaultPluginSchema = z.object({
      customPassphrase: z.string().meta({ secret: true }),
      accounts: z
        .array(
          z.object({
            label: z.string(),
            passcode: z.string().meta({ secret: true }),
          }),
        )
        .optional(),
    })

    // 1. Production mode: plaintext in non-heuristic .meta({ secret: true }) field blocks plugin load,
    //    yet still masks getMaskedSnapshot() and registers the value into kernel.redactor.
    await writeFile(
      configPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          runtime: { strictSecrets: false },
          entries: [
            {
              id: 'vault-plugin',
              plugin: 'virtual:vault-plugin',
              enabled: true,
              config: { customPassphrase: plaintextPassphrase },
            },
          ],
        },
        null,
        2,
      ),
      UTF8_ENCODING,
    )

    let prodApplyCount = 0
    const prodKernel = createSilentKernel(workspaceDir)
    await Promise.resolve(
      prodKernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
        configPath,
        secretsPath,
        redactor: prodKernel.redactor,
        env: { NODE_ENV: 'production' },
      }),
    )
    await Promise.resolve(
      prodKernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, {
        rootDir: workspaceDir,
        moduleImporter: async () => ({
          default: definePlugin({
            name: 'vault-plugin',
            Config: vaultPluginSchema,
            apply() {
              prodApplyCount += 1
            },
          }),
        }),
      }),
    )

    const prodConfig = prodKernel.root.get('config', true) as ConfigService
    const prodLoader = prodKernel.root.get('loader', true) as LoaderServiceImpl
    const prodReconcile = await prodLoader.reconcile(prodConfig.getSnapshot().data.entries)

    expect(prodApplyCount).toBe(0)
    expect(prodReconcile.failed).toEqual(['vault-plugin'])
    expect(prodLoader.getEntryStatus('vault-plugin')?.status).toBe(FiberStatus.FAILED)
    expect(prodLoader.getEntryStatus('vault-plugin')?.diagnostic?.code).toBe(
      ConfigErrorCode.SECRET_PLAINTEXT,
    )

    const prodMasked = prodConfig.getMaskedSnapshot()
    const prodEntries = prodMasked.data.entries as readonly {
      readonly config: { readonly customPassphrase: unknown }
    }[]
    expect(prodEntries[0]?.config.customPassphrase).toEqual({
      masked: true,
      source: 'plaintext',
      value: '***',
    })
    expect(prodMasked.rawJsonc).not.toContain(plaintextPassphrase)
    expect(prodKernel.redactor.redactString(`leak=${plaintextPassphrase}`)).toBe('leak=***')

    // 2. Production mode with ${secret:...}: mounts cleanly, masks with ref, survives entry array index shift,
    //    rejects later plaintext patch on shifted index, and unregisters on disable/unload.
    await writeSecretsFixture(secretsPath, {
      [managedPassphraseKey]: managedPassphraseValue,
      [managedAccountCodeKey]: 'nested-account-passcode-9911',
    })
    await writeFile(
      configPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          runtime: { strictSecrets: true },
          entries: [
            {
              id: 'vault-plugin',
              plugin: 'virtual:vault-plugin',
              enabled: true,
              config: {
                customPassphrase: `\${secret:${managedPassphraseKey}}`,
                accounts: [{ label: 'primary', passcode: `\${secret:${managedAccountCodeKey}}` }],
              },
            },
          ],
        },
        null,
        2,
      ),
      UTF8_ENCODING,
    )

    const seenPassphrases: string[] = []
    const okKernel = createSilentKernel(workspaceDir)
    await Promise.resolve(
      okKernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
        configPath,
        secretsPath,
        redactor: okKernel.redactor,
        env: { NODE_ENV: 'production' },
      }),
    )
    await Promise.resolve(
      okKernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, {
        rootDir: workspaceDir,
        moduleImporter: async (specifier) => {
          if (specifier === 'virtual:front-plugin') {
            return { default: definePlugin({ name: 'front-plugin', apply() {} }) }
          }
          return {
            default: definePlugin({
              name: 'vault-plugin',
              Config: vaultPluginSchema,
              apply(_ctx, pluginConfig) {
                seenPassphrases.push(pluginConfig.customPassphrase)
              },
            }),
          }
        },
      }),
    )

    const okConfig = okKernel.root.get('config', true) as ConfigService
    const okLoader = okKernel.root.get('loader', true) as LoaderServiceImpl
    await okLoader.reconcile(okConfig.getSnapshot().data.entries)
    expect(seenPassphrases).toEqual([managedPassphraseValue])
    expect(okKernel.redactor.redactString(`val=${managedPassphraseValue}`)).toBe('val=***')

    // Insert a new entry at index 0, shifting vault-plugin from index 0 -> index 1.
    const currentEntries = okConfig.getSnapshot().data.entries
    await okConfig.patch({
      expectedRev: okConfig.getSnapshot().rev,
      actor: 'test:admin',
      summary: 'prepend front entry to shift vault-plugin to index 1',
      edits: [
        {
          path: ['entries'],
          value: [
            {
              id: 'front-plugin',
              plugin: 'virtual:front-plugin',
              enabled: true,
              config: { customPassphrase: 'public-label-not-secret' },
            },
            {
              ...currentEntries[0],
              config: {
                customPassphrase: `\${secret:${managedPassphraseKey}}`,
                accounts: [{ label: 'primary', passcode: `\${secret:${managedAccountCodeKey}}` }],
              },
            },
          ],
        },
      ],
    })

    const shiftedMasked = okConfig.getMaskedSnapshot()
    const shiftedEntries = shiftedMasked.data.entries as readonly {
      readonly config: {
        readonly customPassphrase: unknown
        readonly accounts?: readonly { readonly label: string; readonly passcode: unknown }[]
      }
    }[]
    expect(shiftedEntries[0]?.config.customPassphrase).toBe('public-label-not-secret')
    expect(shiftedEntries[1]?.config.customPassphrase).toEqual({
      masked: true,
      source: 'secret',
      ref: managedPassphraseKey,
      value: '***',
    })
    expect(shiftedEntries[1]?.config.accounts?.[0]?.passcode).toEqual({
      masked: true,
      source: 'secret',
      ref: 'vault.acc_code',
      value: '***',
    })

    // Attempting to write plaintext into the shifted index 1 secret field must be rejected.
    await expect(
      okConfig.patch({
        expectedRev: okConfig.getSnapshot().rev,
        actor: 'test:admin',
        summary: 'attempt plaintext secret write after shift',
        edits: [
          {
            path: ['entries', 1, 'config', 'customPassphrase'],
            value: 'sneaky-plaintext-after-shift',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: ConfigErrorCode.SECRET_PLAINTEXT })

    // 3. Dev mode (strictSecrets: false, NODE_ENV=development): plaintext mounts with warning,
    //    is masked in getMaskedSnapshot, enters redactor, and unregisters cleanly when disabled.
    const devPassphrase = 'dev-only-custom-passphrase-5566'
    await writeFile(
      configPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          runtime: { strictSecrets: false },
          entries: [
            {
              id: 'vault-dev',
              plugin: 'virtual:vault-dev',
              enabled: true,
              config: { customPassphrase: devPassphrase },
            },
          ],
        },
        null,
        2,
      ),
      UTF8_ENCODING,
    )

    const devKernel = createSilentKernel(workspaceDir)
    await Promise.resolve(
      devKernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
        configPath,
        secretsPath,
        redactor: devKernel.redactor,
        env: { NODE_ENV: 'development' },
      }),
    )
    await Promise.resolve(
      devKernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, {
        rootDir: workspaceDir,
        moduleImporter: async () => ({
          default: definePlugin({
            name: 'vault-dev',
            Config: vaultPluginSchema,
            apply() {},
          }),
        }),
      }),
    )

    const devConfig = devKernel.root.get('config', true) as ConfigService
    const devLoader = devKernel.root.get('loader', true) as LoaderServiceImpl
    await devLoader.reconcile(devConfig.getSnapshot().data.entries)

    expect(devLoader.getEntryStatus('vault-dev')?.status).toBe(FiberStatus.ACTIVE)
    expect(devKernel.redactor.redactString(`dbg=${devPassphrase}`)).toBe('dbg=***')
    const devMasked = devConfig.getMaskedSnapshot()
    const devEntries = devMasked.data.entries as readonly {
      readonly config: { readonly customPassphrase: unknown }
    }[]
    expect(devEntries[0]?.config.customPassphrase).toEqual({
      masked: true,
      source: 'plaintext',
      value: '***',
    })
    expect(devMasked.rawJsonc).not.toContain(devPassphrase)

    // Disabling the entry disposes its effect and unregisters the dynamic secret pointers.
    await devLoader.disableEntry('vault-dev', 'test:admin')
    expect(devLoader.getEntryStatus('vault-dev')?.status).toBe(FiberStatus.DISPOSED)
    expect(devKernel.redactor.redactString(`after=${devPassphrase}`)).toBe(`after=${devPassphrase}`)
  })

  it('scrubs embedded URL credentials and Bearer/Basic tokens in both getMaskedSnapshot().data and maskJsoncTextForApi', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    const secretsPath = path.join(workspaceDir, SECRETS_FILENAME)
    const dbPassword = 'S3cr3tPass'
    const redisPassword = 'RedisPass99!'
    const bearerJwt = 'eyJhbGciOiJIUzI1NiJ9.payload.sig'
    const basicCreds = 'YWRtaW46UzNjcjN0UGFzcw=='
    const pgUrl = `postgres://admin:${dbPassword}@db.internal:5432/elysia`
    const redisUrl = `redis://:${redisPassword}@cache.internal:6379/0`

    const rawJsonc = `{
  // Production database connection string
  "schemaVersion": 1,
  "runtime": {
    "strictSecrets": true
  },
  "database": {
    "dialect": "postgres",
    "url": "${pgUrl}"
  },
  "webui": {
    "auth": {
      "mode": "token",
      "adminToken": "\${secret:${SECRET_KEY_ADMIN_TOKEN}}"
    }
  },
  "entries": [
    {
      "id": "cache-worker",
      "plugin": "virtual:cache-worker",
      "enabled": true,
      "config": {
        "cacheEndpoint": "${redisUrl}",
        "upstreamHeader": "Bearer ${bearerJwt}",
        "proxyHeader": "Basic ${basicCreds}",
        "safeEndpoint": "https://api.internal:8443/v1"
      }
    }
  ]
}
`
    await writeFile(configPath, rawJsonc, UTF8_ENCODING)
    await writeSecretsFixture(secretsPath, { [SECRET_KEY_ADMIN_TOKEN]: SECRET_VALUE_ADMIN })

    // Standalone maskJsoncTextForApi scrubs URL passwords and Bearer/Basic while keeping comments and exact ${secret:...}.
    const maskedStandaloneJsonc = maskJsoncTextForApi(rawJsonc)
    expect(maskedStandaloneJsonc).toContain('// Production database connection string')
    expect(maskedStandaloneJsonc).toContain(`\${secret:${SECRET_KEY_ADMIN_TOKEN}}`)
    expect(maskedStandaloneJsonc).toContain('postgres://admin:***@db.internal:5432/elysia')
    expect(maskedStandaloneJsonc).toContain('redis://:***@cache.internal:6379/0')
    expect(maskedStandaloneJsonc).toContain('Bearer ***')
    expect(maskedStandaloneJsonc).toContain('Basic ***')
    expect(maskedStandaloneJsonc).toContain('https://api.internal:8443/v1')
    expect(maskedStandaloneJsonc).not.toContain(dbPassword)
    expect(maskedStandaloneJsonc).not.toContain(redisPassword)
    expect(maskedStandaloneJsonc).not.toContain(bearerJwt)
    expect(maskedStandaloneJsonc).not.toContain(basicCreds)

    // Full ConfigService.getMaskedSnapshot() scrubs both data tree and rawJsonc.
    const kernel = createSilentKernel(workspaceDir)
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
        configPath,
        secretsPath,
        redactor: kernel.redactor,
        env: { NODE_ENV: 'production' },
      }),
    )

    const config = kernel.root.get('config', true) as ConfigService
    const masked = config.getMaskedSnapshot()
    const maskedDb = masked.data.database as { readonly url: string }
    const maskedEntries = masked.data.entries as readonly {
      readonly config: Readonly<Record<string, unknown>>
    }[]

    expect(maskedDb.url).toBe('postgres://admin:***@db.internal:5432/elysia')
    expect(maskedEntries[0]?.config.cacheEndpoint).toBe('redis://:***@cache.internal:6379/0')
    expect(maskedEntries[0]?.config.upstreamHeader).toBe('Bearer ***')
    expect(maskedEntries[0]?.config.proxyHeader).toBe('Basic ***')
    expect(maskedEntries[0]?.config.safeEndpoint).toBe('https://api.internal:8443/v1')

    const serializedMasked = JSON.stringify(masked)
    expect(serializedMasked).not.toContain(dbPassword)
    expect(serializedMasked).not.toContain(redisPassword)
    expect(serializedMasked).not.toContain(bearerJwt)
    expect(serializedMasked).not.toContain(basicCreds)

    // Direct maskConfigForApi also scrubs inline placeholders followed by URL credentials.
    const directMasked = maskConfigForApi(config.getSnapshot().data)
    expect((directMasked.database as { readonly url: string }).url).toBe(
      'postgres://admin:***@db.internal:5432/elysia',
    )
  })

  it('starts and stops ConfigFileWatcher cleanly using default FS hooks', async () => {
    const configPath = path.join(await createTempWorkspaceDir(), CONFIG_FILENAME)
    await writeFile(configPath, '{"schemaVersion":1}\n', UTF8_ENCODING)
    const realWatcher = new ConfigFileWatcher({
      configPath,
      debounceMs: REAL_WATCHER_DEBOUNCE_MS,
      onExternalChange: () => {},
    })
    realWatcher.start()
    realWatcher.start()
    expect(realWatcher.isRunning).toBe(true)
    realWatcher.stop()
    expect(realWatcher.isRunning).toBe(false)
  })

  it('covers ConfigFileWatcher error forwarding, ENOENT suppression, and pending timer cancel', async () => {
    const configPath = path.join(await createTempWorkspaceDir(), CONFIG_FILENAME)
    let emitFsEvent: ((eventType: string, filename: string | Buffer | null) => void) | undefined
    const reportedErrors: unknown[] = []
    let readBehavior: 'enoent' | 'eacces' | 'ok' = 'enoent'
    const fakeWatcher = new ConfigFileWatcher({
      configPath,
      debounceMs: FAKE_WATCHER_DEBOUNCE_MS,
      watchFn: (_dir, listener): CloseableWatcher => {
        emitFsEvent = listener
        return { close(): void {} }
      },
      readFileFn: async () => {
        if (readBehavior === 'enoent') throw Object.assign(new Error('missing'), { code: 'ENOENT' })
        if (readBehavior === 'eacces') throw Object.assign(new Error('denied'), { code: 'EACCES' })
        return '{"schemaVersion":1,"rev":2}\n'
      },
      onExternalChange: () => {
        throw new Error('external change callback boom')
      },
      onError: (error) => reportedErrors.push(error),
    })

    const waitTick = (): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, FAKE_WATCHER_SETTLE_MS))
    fakeWatcher.start()
    emitFsEvent?.('change', 'unrelated.json')
    emitFsEvent?.('change', CONFIG_FILENAME)
    await waitTick()
    expect(reportedErrors).toHaveLength(0)

    readBehavior = 'eacces'
    emitFsEvent?.('change', null)
    await waitTick()
    readBehavior = 'ok'
    emitFsEvent?.('change', CONFIG_FILENAME)
    await waitTick()
    expect(reportedErrors).toHaveLength(EXPECTED_WATCHER_ERROR_COUNT)

    emitFsEvent?.('change', CONFIG_FILENAME)
    fakeWatcher.stop()
  })

  it('covers SecretStore validation, reference parsing, and wildcard/indexed entry secret pointer expansion', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    expect(resolveDefaultSecretsPath(configPath)).toBe(
      path.join(workspaceDir, 'data', 'secrets.json'),
    )
    expect(parseExactSecretReference('plain-text')).toBeUndefined()
    expect(parseExactSecretReference(`\${secret:${SECRET_KEY_ADMIN_TOKEN}}`)).toEqual({
      source: 'secret',
      key: SECRET_KEY_ADMIN_TOKEN,
    })

    const badSecretsPath = path.join(workspaceDir, SECRETS_FILENAME)
    await writeFile(badSecretsPath, JSON.stringify({ version: 2, secrets: {} }), UTF8_ENCODING)
    const store = new SecretStore({ filePath: badSecretsPath })
    expect(store.filePath).toBe(badSecretsPath)
    await expect(store.load()).rejects.toThrow(/Invalid secrets store format/)

    const expanded = new Set<string>()
    const sampleConfig = ElysiaRootConfigSchema.parse({
      entries: [
        {
          id: 'multi',
          plugin: 'virtual:multi',
          enabled: true,
          config: {
            headers: { auth: 'secret-a', extra: 'secret-b' },
            items: [{ nested: { key: 'k1' } }, { nested: { key: 'k2' } }],
          },
        },
      ],
    })
    const matchedIdx = expandEntryExtraSecretPointers(
      sampleConfig,
      'multi',
      [
        ['headers', '*'],
        ['items', '0', 'nested'],
        ['items', '99', 'nested'],
      ],
      expanded,
    )
    expect(matchedIdx).toBe(0)
    expect(expanded.has('/entries/0/config/headers/auth')).toBe(true)
    expect(expanded.has('/entries/0/config/headers/extra')).toBe(true)
    expect(expanded.has('/entries/0/config/items/0/nested')).toBe(true)
    expect(expanded.has('/entries/0/config/items/0/nested/key')).toBe(true)
  })

  it('defaults sandbox deniedPaths to all 10 sensitive paths and accepts envAllowlist & strictKernelIsolation', () => {
    const parsedDefault = ElysiaRootConfigSchema.parse({
      agent: { toolsSecurity: { sandbox: {} } },
    })
    expect(parsedDefault.agent.toolsSecurity?.sandbox?.deniedPaths).toEqual([
      '~/.ssh',
      '~/.aws',
      '~/.gnupg',
      '~/.kube',
      '~/.docker',
      '~/.npmrc',
      '~/.netrc',
      '~/.git-credentials',
      'data/secrets.json',
      'data/webui-auth.json',
    ])
    expect(parsedDefault.agent.toolsSecurity?.sandbox?.strictKernelIsolation).toBe(false)

    const parsedCustom = ElysiaRootConfigSchema.parse({
      agent: {
        toolsSecurity: {
          sandbox: {
            mode: 'workspace-write',
            envAllowlist: ['PATH', 'NODE_ENV'],
            strictKernelIsolation: true,
          },
        },
      },
    })
    expect(parsedCustom.agent.toolsSecurity?.sandbox?.envAllowlist).toEqual(['PATH', 'NODE_ENV'])
    expect(parsedCustom.agent.toolsSecurity?.sandbox?.strictKernelIsolation).toBe(true)
  })

  it('emits config/reconciled even if L1 hook throws, keeps rev stable on no-op reload, and serializes replaceRawJsonc', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    const secretsPath = path.join(workspaceDir, SECRETS_FILENAME)
    const initialJson = `${JSON.stringify(
      {
        schemaVersion: 1,
        runtime: { defaultLocale: 'zh-CN', strictSecrets: false },
        database: { dialect: 'sqlite', url: 'file:./data/a.db' },
        entries: [],
      },
      null,
      2,
    )}\n`
    await writeFile(configPath, initialJson, UTF8_ENCODING)

    let shouldFailDbReload = false
    const kernel = createSilentKernel(workspaceDir)
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
        configPath,
        secretsPath,
        redactor: kernel.redactor,
        onDatabaseReloadRequested: async () => {
          if (shouldFailDbReload) throw new Error('db reload transient error')
        },
      }),
    )
    const config = kernel.root.get('config', true) as ConfigServiceImpl
    const reconciledEvents: ConfigReconciledEvent[] = []
    kernel.root.on('config/reconciled', (event) => reconciledEvents.push(event))

    // 1. No-op reloadFromDisk must NOT increment rev.
    const revBeforeNoop = config.getSnapshot().rev
    const noopEvent = await config.reloadFromDisk('test:noop')
    expect(noopEvent.rev).toBe(revBeforeNoop)
    expect(config.getSnapshot().rev).toBe(revBeforeNoop)

    // 2. replaceRawJsonc enforces optimistic expectedRev and writes atomically under writeMutex.
    await expect(
      config.replaceRawJsonc({
        expectedRev: revBeforeNoop + STALE_REV_OFFSET,
        rawJsonc: initialJson,
        actor: 'test:raw',
        summary: 'stale replace',
      }),
    ).rejects.toBeInstanceOf(StaleWriteError)

    const updatedJson = initialJson.replace('"zh-CN"', '"en-US"')
    const rawReplaced = await config.replaceRawJsonc({
      expectedRev: revBeforeNoop,
      rawJsonc: updatedJson,
      actor: 'test:raw',
      summary: 'raw locale switch',
    })
    expect(rawReplaced.rev).toBe(revBeforeNoop + 1)
    expect(config.getSnapshot().data.runtime.defaultLocale).toBe('en-US')

    // 3. Even if an L1 hook throws after disk commit, config/reconciled still emits for audit.
    shouldFailDbReload = true
    const countBeforeL1Fail = reconciledEvents.length
    await expect(
      config.patch({
        expectedRev: config.getSnapshot().rev,
        actor: 'test:l1-fail',
        summary: 'switch sqlite db url',
        edits: [{ path: ['database', 'url'], value: 'file:./data/b.db' }],
      }),
    ).rejects.toThrow('db reload transient error')
    expect(reconciledEvents.length).toBe(countBeforeL1Fail + 1)
    expect(reconciledEvents.at(-1)?.summary).toBe('switch sqlite db url')
  })

  it('K03: validates affected enabled plugin entries on patch, dryRun, replaceRawJsonc, and reloadFromDisk while exempting disabled drafts', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    const secretsPath = path.join(workspaceDir, SECRETS_FILENAME)
    const initialJson = `{
  "schemaVersion": 1,
  "runtime": { "strictSecrets": false },
  "entries": [
    {
      "id": "entry-a",
      "plugin": "virtual:strict-a",
      "enabled": true,
      "config": { "count": 1 }
    }
  ]
}
`
    await writeFile(configPath, initialJson, UTF8_ENCODING)

    const strictPluginSchema = z.object({ count: z.number().int().min(1) })
    const kernel = createSilentKernel(workspaceDir)
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
        configPath,
        secretsPath,
        redactor: kernel.redactor,
      }),
    )
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, {
        rootDir: workspaceDir,
        moduleImporter: async (specifier) => ({
          default: definePlugin({
            name: specifier,
            Config: strictPluginSchema,
            apply() {},
          }),
        }),
      }),
    )

    const config = kernel.root.get('config', true) as ConfigServiceImpl
    const rejectedEvents: ConfigReconciledEvent[] = []
    kernel.root.on('config/reconciled', (event) => {
      if (event.status === 'rejected') rejectedEvents.push(event)
    })

    const initialRev = config.getSnapshot().rev

    // 1. patch with dryRun: true must reject invalid enabled entry config.
    await expect(
      config.patch({
        expectedRev: initialRev,
        actor: 'test:k03-dry',
        summary: 'invalid dry-run patch',
        dryRun: true,
        edits: [{ path: ['entries', 0, 'config', 'count'], value: 0 }],
      }),
    ).rejects.toThrow()
    expect(config.getSnapshot().rev).toBe(initialRev)

    // 2. replaceRawJsonc must reject invalid enabled entry config without bumping rev.
    await expect(
      config.replaceRawJsonc({
        expectedRev: initialRev,
        rawJsonc: initialJson.replace('"count": 1', '"count": -5'),
        actor: 'test:k03-raw',
        summary: 'invalid raw replace',
      }),
    ).rejects.toThrow()
    expect(config.getSnapshot().rev).toBe(initialRev)

    // 3. reloadFromDisk must reject invalid enabled entry config and preserve active snapshot.
    await writeFile(configPath, initialJson.replace('"count": 1', '"count": -9'), UTF8_ENCODING)
    const rejectedReload = await config.reloadFromDisk('test:k03-reload')
    expect(rejectedReload.status).toBe('rejected')
    expect(config.getSnapshot().rev).toBe(initialRev)
    expect(config.getSnapshot().data.entries[0]?.config.count).toBe(1)
    expect(rejectedEvents.length).toBeGreaterThanOrEqual(EXPECTED_K03_REJECTION_COUNT)

    // 4. Disabled drafts remain exempt from plugin schema validation.
    await writeFile(configPath, initialJson, UTF8_ENCODING)
    const draftPatch = await config.patch({
      expectedRev: initialRev,
      actor: 'test:k03-draft',
      summary: 'add invalid disabled draft',
      edits: [
        {
          path: ['entries', -1],
          value: {
            id: 'draft-b',
            plugin: 'virtual:strict-a',
            enabled: false,
            config: { count: -99 },
          },
        },
      ],
    })
    expect(draftPatch.rev).toBe(initialRev + 1)
  })

  it('K04: invokes loader.reconcile on L0_HOT_READ entry config changes without remounting or calling db reload', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    const secretsPath = path.join(workspaceDir, SECRETS_FILENAME)
    const initialJson = `{
  "schemaVersion": 1,
  "runtime": { "strictSecrets": false },
  "entries": [
    {
      "id": "reactive-l0",
      "plugin": "virtual:reactive-l0",
      "enabled": true,
      "config": { "greeting": "hi" }
    }
  ]
}
`
    await writeFile(configPath, initialJson, UTF8_ENCODING)

    const reactiveL0Schema = z.object({
      greeting: z.string().meta({ reloadTier: HotReloadLevel.L0_HOT_READ }),
    })
    let mountCount = 0
    let dbReloadCalls = 0
    const receivedGreetings: string[] = []
    const reactivePlugin = Object.assign(
      definePlugin({
        name: 'reactive-l0',
        Config: reactiveL0Schema,
        apply(_ctx, pluginConfig) {
          mountCount += 1
          receivedGreetings.push(`mount:${pluginConfig.greeting}`)
        },
      }),
      {
        onConfigUpdate(nextConfig: z.infer<typeof reactiveL0Schema>) {
          receivedGreetings.push(`l0:${nextConfig.greeting}`)
        },
      },
    )

    const kernel = createSilentKernel(workspaceDir)
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
        configPath,
        secretsPath,
        redactor: kernel.redactor,
        onDatabaseReloadRequested: () => {
          dbReloadCalls += 1
        },
      }),
    )
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, LoaderServiceImpl, {
        rootDir: workspaceDir,
        moduleImporter: async () => ({ default: reactivePlugin }),
      }),
    )

    const config = kernel.root.get('config', true) as ConfigServiceImpl
    const loader = kernel.root.get('loader', true) as LoaderServiceImpl
    await loader.reconcile(config.getSnapshot().data.entries)
    expect(mountCount).toBe(1)

    const patched = await config.patch({
      expectedRev: config.getSnapshot().rev,
      actor: 'test:k04',
      summary: 'update L0 greeting',
      edits: [{ path: ['entries', 0, 'config', 'greeting'], value: 'hello' }],
    })
    expect(patched.level).toBe(HotReloadLevel.L0_HOT_READ)
    expect(mountCount).toBe(1)
    expect(dbReloadCalls).toBe(0)
    expect(receivedGreetings).toEqual(['mount:hi', 'l0:hello'])
  })

  it('K06: preserves user JSONC comments across createEntry, cloneEntry, reorderEntries, and deleteEntry', async () => {
    const workspaceDir = await createTempWorkspaceDir()
    const configPath = path.join(workspaceDir, CONFIG_FILENAME)
    const secretsPath = path.join(workspaceDir, SECRETS_FILENAME)
    const initialJsonc = `{
  // top comment
  "schemaVersion": 1,
  "runtime": { "strictSecrets": false },
  "entries": [
    {
      // alpha internal comment
      "id": "alpha",
      "plugin": "virtual:alpha",
      "enabled": true,
      "config": {}
    },
    {
      // beta internal comment
      "id": "beta",
      "plugin": "virtual:beta",
      "enabled": true,
      "config": {}
    }
  ]
}
`
    await writeFile(configPath, initialJsonc, UTF8_ENCODING)

    const kernel = createSilentKernel(workspaceDir)
    await Promise.resolve(
      kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, ConfigServiceImpl, {
        configPath,
        secretsPath,
        redactor: kernel.redactor,
      }),
    )
    const config = kernel.root.get('config', true) as ConfigServiceImpl
    const assertCommentsPreserved = (diskText: string, comments: readonly string[]): void => {
      for (const comment of comments) {
        expect(diskText).toContain(comment)
      }
    }
    const entryComments = ['// alpha internal comment', '// beta internal comment']

    const created = await config.createEntry({
      expectedRev: config.getSnapshot().rev,
      actor: 'test:k06',
      entry: { id: 'gamma', plugin: 'virtual:gamma', enabled: false, config: {} },
    })
    let onDisk = await readFile(configPath, UTF8_ENCODING)
    assertCommentsPreserved(onDisk, entryComments)

    const cloned = await config.cloneEntry({
      expectedRev: created.rev,
      actor: 'test:k06',
      sourceEntryId: 'alpha',
      newEntryId: 'alpha-copy',
    })
    onDisk = await readFile(configPath, UTF8_ENCODING)
    assertCommentsPreserved(onDisk, entryComments)
    expect(config.getSnapshot().data.entries.map((entry) => entry.id)).toEqual([
      'alpha',
      'alpha-copy',
      'beta',
      'gamma',
    ])

    const reordered = await config.reorderEntries({
      expectedRev: cloned.rev,
      actor: 'test:k06',
      orderedIds: ['beta', 'alpha', 'alpha-copy', 'gamma'],
    })
    onDisk = await readFile(configPath, UTF8_ENCODING)
    assertCommentsPreserved(onDisk, entryComments)
    expect(onDisk.indexOf('// beta internal comment')).toBeLessThan(
      onDisk.indexOf('// alpha internal comment'),
    )

    await config.deleteEntry({
      expectedRev: reordered.rev,
      actor: 'test:k06',
      entryId: 'gamma',
    })
    onDisk = await readFile(configPath, UTF8_ENCODING)
    assertCommentsPreserved(onDisk, ['// top comment', ...entryComments])
    expect(config.getSnapshot().data.entries.map((entry) => entry.id)).toEqual([
      'beta',
      'alpha',
      'alpha-copy',
    ])
  })
})
