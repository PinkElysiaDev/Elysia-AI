import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createSqliteConnection, DbDialect, MigrationRunner } from '@elysia-ai/database'
import { createConfigBackup, SecretStore } from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertSafeHttpBrowserUrl,
  ConfigMigrateStatus,
  DoctorSeverity,
  ExitCode,
  formatCliHelp,
  resolveBrowserOpenCommand,
  runBackupCommand,
  runCli,
  runConfigDiffCommand,
  runConfigMigrateCommand,
  runConfigRollbackCommand,
  runConfigValidateCommand,
  runDoctorCommand,
  runSecretMigrateCommand,
  runSecretSetCommand,
  runWebOpenCommand,
} from '../src/bin.ts'
import { runInitCommand } from '../src/commands/init.ts'

const TEMP_DIR_PREFIX = 'elysia-cli-ops-'
const UTF8_ENCODING = 'utf8'
const WINDOWS_PLATFORM = 'win32'
const POSIX_OWNER_ONLY_MODE = 0o600
const POSIX_MODE_MASK = 0o777
const OLDER_MTIME_OFFSET_MS = 10_000
const FIXED_BACKUP_DATE = new Date('2026-12-09T18:30:00.123Z')

interface CapturedOutput {
  readonly stdout: string[]
  readonly stderr: string[]
  readonly writeStdout: (line: string) => void
  readonly writeStderr: (line: string) => void
}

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

function createOutputCapture(): CapturedOutput {
  const stdout: string[] = []
  const stderr: string[] = []
  return {
    stdout,
    stderr,
    writeStdout(line: string): void {
      stdout.push(line)
    },
    writeStderr(line: string): void {
      stderr.push(line)
    },
  }
}

async function initWorkspace(name: string): Promise<{
  readonly deployDir: string
  readonly configPath: string
  readonly secretsPath: string
  readonly backupDir: string
  readonly dbPath: string
}> {
  const tempRoot = await createTempDir()
  const deployDir = path.join(tempRoot, name)
  const result = await runInitCommand({
    targetDir: deployDir,
    writeStdout: () => {},
    writeStderr: () => {},
  })
  expect(result.exitCode).toBe(ExitCode.OK)
  return {
    deployDir,
    configPath: result.configPath,
    secretsPath: result.secretsPath,
    backupDir: path.join(deployDir, 'data', 'backups', 'config'),
    dbPath: path.join(deployDir, 'data', 'elysia.db'),
  }
}

async function seedMigratedSqliteDb(dbPath: string, testUserName: string): Promise<void> {
  const conn = createSqliteConnection({ filename: dbPath })
  try {
    const runner = new MigrationRunner({
      db: conn.kysely,
      dialect: DbDialect.SQLITE,
      sqliteDb: conn.raw,
    })
    await runner.migrateToLatest()
    const now = Date.now()
    conn.raw
      .prepare(
        'INSERT INTO users (id, display_name, locale, flags, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('user-backup-1', testUserName, 'zh-CN', 0, now, now)
  } finally {
    await conn.close()
  }
}

describe('CLI --help & Command Registration', () => {
  it('advertises all 6 new ops command families in top-level help output', async () => {
    const helpText = formatCliHelp()
    for (const token of [
      'web [--config <path>] [--host <host>] [--port <port>]',
      'web open [--no-open] | url | auth-reset | token-create',
      'config diff',
      'config rollback',
      'config migrate',
      'secret set',
      'secret migrate',
      'backup',
    ]) {
      expect(helpText).toContain(token)
    }

    const out = createOutputCapture()
    expect(await runCli(['--help'], out)).toBe(ExitCode.OK)
    expect(out.stdout[0]).toBe(helpText)
  })
})

describe('elysia web open [--no-open]', () => {
  it('prints URL without opening on --no-open and invokes injectable cross-platform opener otherwise', async () => {
    const workspace = await initWorkspace('web-open')
    const noOpenCalls: string[] = []
    const noOpenOut = createOutputCapture()

    const noOpenExit = await runCli(
      ['web', 'open', '--no-open', '--config', workspace.configPath],
      {
        cwd: workspace.deployDir,
        openBrowser: (url) => {
          noOpenCalls.push(url)
        },
        ...noOpenOut,
      },
    )
    expect(noOpenExit).toBe(ExitCode.OK)
    expect(noOpenOut.stdout).toEqual(['http://127.0.0.1:5140'])
    expect(noOpenCalls).toEqual([])

    const openedTargets: Array<{ readonly url: string; readonly platform: NodeJS.Platform }> = []
    const openOut = createOutputCapture()
    const openResult = await runWebOpenCommand({
      configPath: workspace.configPath,
      host: '127.0.0.1',
      port: 8443,
      platform: 'darwin',
      openBrowser: (url, platform) => {
        openedTargets.push({ url, platform })
      },
      ...openOut,
    })
    expect(openResult.exitCode).toBe(ExitCode.OK)
    expect(openResult.opened).toBe(true)
    expect(openResult.url).toBe('http://127.0.0.1:8443')
    expect(openOut.stdout).toEqual(['http://127.0.0.1:8443'])
    expect(openedTargets).toEqual([{ url: 'http://127.0.0.1:8443', platform: 'darwin' }])

    expect(resolveBrowserOpenCommand('https://127.0.0.1:5140', 'win32')).toEqual({
      command: 'cmd',
      args: ['/c', 'start', '', 'https://127.0.0.1:5140'],
    })
    expect(resolveBrowserOpenCommand('http://127.0.0.1:5140', 'darwin')).toEqual({
      command: 'open',
      args: ['http://127.0.0.1:5140'],
    })
    expect(resolveBrowserOpenCommand('http://127.0.0.1:5140', 'linux')).toEqual({
      command: 'xdg-open',
      args: ['http://127.0.0.1:5140'],
    })
  })

  it('rejects non-http(s) schemes and shell injection metacharacters before opening', async () => {
    for (const unsafeUrl of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'http://127.0.0.1:5140&calc',
      'http://127.0.0.1:5140|whoami',
      'http://127.0.0.1:5140;rm',
      'http://127.0.0.1:5140$(id)',
      'http://127.0.0.1:5140%COMSPEC%',
    ]) {
      expect(() => assertSafeHttpBrowserUrl(unsafeUrl)).toThrow()
    }

    const workspace = await initWorkspace('web-open-inject')
    const opened: string[] = []
    const out = createOutputCapture()
    const exitCode = await runCli(
      ['web', 'open', '--config', workspace.configPath, '--host', '127.0.0.1&calc'],
      {
        cwd: workspace.deployDir,
        openBrowser: (url) => {
          opened.push(url)
        },
        ...out,
      },
    )
    expect(exitCode).toBe(ExitCode.FATAL_STARTUP)
    expect(opened).toEqual([])
    expect(out.stderr.join('\n')).toContain('拒绝打开不安全')
  })
})

describe('elysia config diff [--against <file> | --latest-backup]', () => {
  it('outputs redacted RFC 6902 diff against latest backup (.bak & .json) with zero plaintext secret leakage', async () => {
    const workspace = await initWorkspace('config-diff')
    const adminSecret = 'sk-admin-plain-secret-9988'
    const botSecret = 'tg-bot-plain-secret-7766'
    const storedSecret = 'stored-custom-secret-5544'
    const dbPassword = 'DiffPgSecretPassword2026'

    const store = new SecretStore({ filePath: workspace.secretsPath })
    await store.load()
    await store.set('custom.key', storedSecret)

    const baselinePath = path.join(workspace.backupDir, 'elysia.config.20260101.bak')
    await fs.writeFile(
      baselinePath,
      JSON.stringify(
        {
          schemaVersion: 1,
          runtime: { strictSecrets: false, prefixes: ['/'] },
          database: { dialect: 'sqlite', url: 'file:./data/elysia.db' },
          webui: { port: 5140, auth: { adminToken: 'old-admin-token-0000' } },
          entries: [
            {
              id: 'tg-main',
              plugin: '@elysia-ai/adapter-telegram',
              enabled: true,
              config: { botToken: 'old-bot-token-0000', note: 'before' },
            },
          ],
        },
        null,
        2,
      ),
      UTF8_ENCODING,
    )

    await fs.writeFile(
      workspace.configPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          runtime: { strictSecrets: false, prefixes: ['/', '!'] },
          database: {
            dialect: 'postgres',
            url: `postgres://admin:${dbPassword}@db.internal:5432/elysia`,
          },
          webui: { port: 6140, auth: { adminToken: adminSecret } },
          entries: [
            {
              id: 'tg-main',
              plugin: '@elysia-ai/adapter-telegram',
              enabled: true,
              config: { botToken: botSecret, note: `contains ${storedSecret}` },
            },
          ],
        },
        null,
        2,
      ),
      UTF8_ENCODING,
    )

    const out = createOutputCapture()
    const result = await runConfigDiffCommand({
      configPath: workspace.configPath,
      isLatestBackup: true,
      isJsonOutput: true,
      ...out,
    })

    expect(result.exitCode).toBe(ExitCode.OK)
    expect(result.againstPath).toBe(baselinePath)
    expect(result.hasChanges).toBe(true)
    expect(result.diff?.restartRequired).toBe(true)

    const combinedOutput = [...out.stdout, ...out.stderr].join('\n')
    for (const secretLiteral of [adminSecret, botSecret, storedSecret, dbPassword]) {
      expect(combinedOutput).not.toContain(secretLiteral)
    }

    const parsedJson = JSON.parse(out.stdout[0] ?? '{}') as {
      readonly patch: readonly {
        readonly op: string
        readonly path: string
        readonly value?: unknown
      }[]
    }
    const adminOp = parsedJson.patch.find((item) => item.path === '/webui/auth/adminToken')
    const botOp = parsedJson.patch.find((item) => item.path === '/entries/0/config/botToken')
    const portOp = parsedJson.patch.find((item) => item.path === '/webui/port')
    expect(adminOp?.value).toBe('***')
    expect(botOp?.value).toBe('***')
    expect(portOp?.value).toBe(6140)
  })

  it('supports --against <file> via runCli and rejects mutually exclusive flags', async () => {
    const workspace = await initWorkspace('config-diff-against')
    const copyPath = path.join(workspace.deployDir, 'baseline.json')
    await fs.copyFile(workspace.configPath, copyPath)

    const out = createOutputCapture()
    expect(
      await runCli(['config', 'diff', '--config', workspace.configPath, '--against', copyPath], {
        cwd: workspace.deployDir,
        ...out,
      }),
    ).toBe(ExitCode.OK)
    expect(out.stdout.join('\n')).toContain('无配置差异')

    const conflictOut = createOutputCapture()
    expect(
      await runCli(['config', 'diff', '--against', copyPath, '--latest-backup'], {
        cwd: workspace.deployDir,
        ...conflictOut,
      }),
    ).toBe(ExitCode.FATAL_STARTUP)
    expect(conflictOut.stderr.join('\n')).toContain('互斥')
  })
})

describe('elysia config rollback [--to <file>] [--list] [--yes]', () => {
  it('lists backups newest-first, rejects corrupt backups on precheck, and atomically restores valid backups', async () => {
    const workspace = await initWorkspace('config-rollback')
    const originalRaw = await fs.readFile(workspace.configPath, UTF8_ENCODING)
    const olderBackupPath = path.join(workspace.backupDir, 'elysia.config.old.bak')
    const validBackupContent = `{\n  // Restored backup comment preserved\n  "schemaVersion": 1,\n  "webui": { "port": 5252 }\n}\n`
    await fs.writeFile(olderBackupPath, validBackupContent, UTF8_ENCODING)
    const olderTime = new Date(Date.now() - OLDER_MTIME_OFFSET_MS)
    await fs.utimes(olderBackupPath, olderTime, olderTime)

    const brokenBackupPath = path.join(
      workspace.backupDir,
      'elysia.config.999999999999999-0001.json',
    )
    await fs.writeFile(
      brokenBackupPath,
      '{ "schemaVersion": 1, "unknownIllegalKey": true }\n',
      UTF8_ENCODING,
    )

    const listOut = createOutputCapture()
    const listResult = await runConfigRollbackCommand({
      configPath: workspace.configPath,
      isList: true,
      ...listOut,
    })
    expect(listResult.exitCode).toBe(ExitCode.OK)
    expect(listResult.backups.map((b) => b.filename)).toEqual([
      'elysia.config.999999999999999-0001.json',
      'elysia.config.old.bak',
    ])

    // Latest backup is broken -> pre-check must reject and leave current config untouched.
    const badOut = createOutputCapture()
    const badExit = await runCli(
      ['config', 'rollback', '--config', workspace.configPath, '--yes'],
      { cwd: workspace.deployDir, ...badOut },
    )
    expect(badExit).toBe(ExitCode.FATAL_STARTUP)
    expect(badOut.stderr.join('\n')).toContain('离线预检未通过')
    expect(await fs.readFile(workspace.configPath, UTF8_ENCODING)).toBe(originalRaw)

    // Without --yes -> refuses destructive overwrite while keeping current config intact.
    const unconfirmedOut = createOutputCapture()
    const unconfirmedExit = await runCli(
      ['config', 'rollback', '--config', workspace.configPath, '--to', 'elysia.config.old.bak'],
      { cwd: workspace.deployDir, ...unconfirmedOut },
    )
    expect(unconfirmedExit).toBe(ExitCode.FATAL_STARTUP)
    expect(unconfirmedOut.stderr.join('\n')).toContain('--yes')
    expect(await fs.readFile(workspace.configPath, UTF8_ENCODING)).toBe(originalRaw)

    // Explicit --to valid backup with --yes -> backs up current config first, then atomically restores.
    const okOut = createOutputCapture()
    const okResult = await runConfigRollbackCommand({
      configPath: workspace.configPath,
      toFile: 'elysia.config.old.bak',
      isYes: true,
      ...okOut,
    })
    expect(okResult.exitCode).toBe(ExitCode.OK)
    expect(okResult.rolledBack).toBe(true)
    expect(okResult.preRollbackBackupPath).not.toBeNull()
    expect(await fs.readFile(workspace.configPath, UTF8_ENCODING)).toBe(validBackupContent)
    expect(await fs.readFile(okResult.preRollbackBackupPath ?? '', UTF8_ENCODING)).toBe(originalRaw)
  })
})

describe('elysia config migrate [--dry-run | --apply]', () => {
  it('reports up-to-date for v2, previews and applies v1->v2 migration preserving comments, and rejects future versions', async () => {
    const workspace = await initWorkspace('config-migrate')

    // v2 config (from elysia init) -> up-to-date
    const v2Out = createOutputCapture()
    const v2Result = await runConfigMigrateCommand({
      configPath: workspace.configPath,
      ...v2Out,
    })
    expect(v2Result.exitCode).toBe(ExitCode.OK)
    expect(v2Result.status).toBe(ConfigMigrateStatus.UP_TO_DATE)
    expect(v2Result.applied).toBe(false)

    // Missing schemaVersion / legacy v1 with JSONC comments -> --dry-run leaves disk untouched, --apply migrates to v2 preserving comments.
    const legacyCommented = `{\n  // Keep my custom deployment comment!\n  "runtime": { "strictSecrets": true },\n  "webui": { "port": 5140 }\n}\n`
    await fs.writeFile(workspace.configPath, legacyCommented, UTF8_ENCODING)

    const dryOut = createOutputCapture()
    const dryResult = await runConfigMigrateCommand({
      configPath: workspace.configPath,
      isDryRun: true,
      ...dryOut,
    })
    expect(dryResult.exitCode).toBe(ExitCode.OK)
    expect(dryResult.status).toBe(ConfigMigrateStatus.NEEDS_MIGRATION)
    expect(dryResult.applied).toBe(false)
    expect(await fs.readFile(workspace.configPath, UTF8_ENCODING)).toBe(legacyCommented)

    const applyOut = createOutputCapture()
    expect(
      await runCli(['config', 'migrate', '--config', workspace.configPath, '--apply'], {
        cwd: workspace.deployDir,
        ...applyOut,
      }),
    ).toBe(ExitCode.OK)
    const migratedText = await fs.readFile(workspace.configPath, UTF8_ENCODING)
    expect(migratedText).toContain('// Keep my custom deployment comment!')
    expect(migratedText).toContain('"schemaVersion": 2')
    expect(migratedText).toContain('"@elysia-ai/plugin-webui"')
    expect(migratedText).toContain('"@elysia-ai/plugin-database"')

    // Future schemaVersion: 3 -> rejected cleanly with upgrade hint.
    await fs.writeFile(workspace.configPath, '{ "schemaVersion": 3 }\n', UTF8_ENCODING)
    const futureOut = createOutputCapture()
    const futureResult = await runConfigMigrateCommand({
      configPath: workspace.configPath,
      ...futureOut,
    })
    expect(futureResult.exitCode).toBe(ExitCode.FATAL_STARTUP)
    expect(futureResult.status).toBe(ConfigMigrateStatus.UNSUPPORTED_FUTURE_VERSION)
    expect(futureOut.stderr.join('\n')).toContain('schemaVersion=3')
  })
})

describe('elysia secret set & secret migrate', () => {
  it('validates keys, writes secrets from arg/env/stdin without echoing plaintext, and enforces 0600 on POSIX', async () => {
    const workspace = await initWorkspace('secret-set')
    const argSecret = 'sk-arg-secret-111111'
    const envSecret = 'sk-env-secret-222222'
    const stdinSecret = 'sk-stdin-secret-333333'

    const badKeyOut = createOutputCapture()
    expect(
      await runCli(['secret', 'set', 'bad key/name!', 'val', '--config', workspace.configPath], {
        cwd: workspace.deployDir,
        ...badKeyOut,
      }),
    ).toBe(ExitCode.FATAL_STARTUP)
    expect(badKeyOut.stderr.join('\n')).toContain('不合法')

    const argOut = createOutputCapture()
    expect(
      await runCli(
        ['secret', 'set', 'openai.api_key', argSecret, '--config', workspace.configPath],
        { cwd: workspace.deployDir, ...argOut },
      ),
    ).toBe(ExitCode.OK)
    expect([...argOut.stdout, ...argOut.stderr].join('\n')).not.toContain(argSecret)

    const envOut = createOutputCapture()
    const envResult = await runSecretSetCommand({
      key: 'anthropic.api_key',
      fromEnv: 'TEST_ANTHROPIC_KEY',
      configPath: workspace.configPath,
      env: { TEST_ANTHROPIC_KEY: envSecret },
      ...envOut,
    })
    expect(envResult.exitCode).toBe(ExitCode.OK)
    expect([...envOut.stdout, ...envOut.stderr].join('\n')).not.toContain(envSecret)

    const stdinOut = createOutputCapture()
    expect(
      await runCli(
        ['secret', 'set', 'discord.bot-token', '--stdin', '--config', workspace.configPath],
        {
          cwd: workspace.deployDir,
          readStdin: async () => `${stdinSecret}\r\n`,
          ...stdinOut,
        },
      ),
    ).toBe(ExitCode.OK)
    expect([...stdinOut.stdout, ...stdinOut.stderr].join('\n')).not.toContain(stdinSecret)

    const store = new SecretStore({ filePath: workspace.secretsPath })
    await store.load()
    expect(store.get('openai.api_key')).toBe(argSecret)
    expect(store.get('anthropic.api_key')).toBe(envSecret)
    expect(store.get('discord.bot-token')).toBe(stdinSecret)

    if (process.platform !== WINDOWS_PLATFORM) {
      const stats = await fs.stat(workspace.secretsPath)
      expect(stats.mode & POSIX_MODE_MASK).toBe(POSIX_OWNER_ONLY_MODE)
    }
  })

  it('migrates plaintext secrets into SecretStore and rewrites JSONC preserving comments', async () => {
    const workspace = await initWorkspace('secret-migrate')
    const rawAdminToken = 'plain-admin-token-424242'
    const rawTgToken = '123456:plain-telegram-token-8888'
    const rawWebhookSecret = 'plain-webhook-secret-9999'

    const commentedPlaintextConfig = `{
  // Header comment must survive secret migrate
  "schemaVersion": 1,
  "runtime": {
    "strictSecrets": true
  },
  "webui": {
    "auth": {
      // Admin token comment
      "adminToken": "${rawAdminToken}"
    }
  },
  "entries": [
    {
      "id": "adapter-tg-main",
      "plugin": "@elysia-ai/adapter-telegram",
      "enabled": true,
      "config": {
        // Telegram bot token comment
        "botToken": "${rawTgToken}",
        "botTokenSecretKey": "should.stay.as.key.ref",
        "webhook": {
          "secretToken": "${rawWebhookSecret}"
        }
      }
    }
  ]
}
`
    await fs.writeFile(workspace.configPath, commentedPlaintextConfig, UTF8_ENCODING)

    // --dry-run previews without modifying files or leaking secret values.
    const dryOut = createOutputCapture()
    const dryResult = await runSecretMigrateCommand({
      configPath: workspace.configPath,
      isDryRun: true,
      ...dryOut,
    })
    expect(dryResult.exitCode).toBe(ExitCode.OK)
    expect(dryResult.applied).toBe(false)
    expect(dryResult.items).toHaveLength(3)
    expect(dryResult.items.map((item) => item.jsonPointer)).toEqual([
      '/webui/auth/adminToken',
      '/entries/0/config/botToken',
      '/entries/0/config/webhook/secretToken',
    ])
    const dryCombined = [...dryOut.stdout, ...dryOut.stderr].join('\n')
    for (const secret of [rawAdminToken, rawTgToken, rawWebhookSecret]) {
      expect(dryCombined).not.toContain(secret)
    }
    expect(await fs.readFile(workspace.configPath, UTF8_ENCODING)).toBe(commentedPlaintextConfig)

    // --apply writes SecretStore + patches config preserving comments + passes strict validate.
    const applyOut = createOutputCapture()
    expect(
      await runCli(['secret', 'migrate', '--config', workspace.configPath, '--apply'], {
        cwd: workspace.deployDir,
        ...applyOut,
      }),
    ).toBe(ExitCode.OK)
    const applyCombined = [...applyOut.stdout, ...applyOut.stderr].join('\n')
    for (const secret of [rawAdminToken, rawTgToken, rawWebhookSecret]) {
      expect(applyCombined).not.toContain(secret)
    }

    const updatedConfigText = await fs.readFile(workspace.configPath, UTF8_ENCODING)
    expect(updatedConfigText).toContain('// Header comment must survive secret migrate')
    expect(updatedConfigText).toContain('// Admin token comment')
    expect(updatedConfigText).toContain('// Telegram bot token comment')
    expect(updatedConfigText).toContain('"botTokenSecretKey": "should.stay.as.key.ref"')
    expect(updatedConfigText).toContain(`"\${secret:webui.auth.admin_token}"`)
    expect(updatedConfigText).toContain(`"\${secret:adapter-tg-main.bot_token}"`)
    expect(updatedConfigText).toContain(`"\${secret:adapter-tg-main.webhook.secret_token}"`)
    for (const secret of [rawAdminToken, rawTgToken, rawWebhookSecret]) {
      expect(updatedConfigText).not.toContain(secret)
    }

    const store = new SecretStore({ filePath: workspace.secretsPath })
    await store.load()
    expect(store.get('webui.auth.admin_token')).toBe(rawAdminToken)
    expect(store.get('adapter-tg-main.bot_token')).toBe(rawTgToken)
    expect(store.get('adapter-tg-main.webhook.secret_token')).toBe(rawWebhookSecret)

    const validateOut = createOutputCapture()
    const validateResult = await runConfigValidateCommand({
      configPath: workspace.configPath,
      ...validateOut,
    })
    expect(validateResult.exitCode).toBe(ExitCode.OK)
    expect(validateResult.isValid).toBe(true)

    // Verify rolling backup was created and second migrate is a no-op.
    const secondOut = createOutputCapture()
    const secondResult = await runSecretMigrateCommand({
      configPath: workspace.configPath,
      isApply: true,
      ...secondOut,
    })
    expect(secondResult.exitCode).toBe(ExitCode.OK)
    expect(secondResult.items).toHaveLength(0)
    expect(secondResult.applied).toBe(false)
  })
})

describe('elysia backup [--output <dir>] [--include-secrets]', () => {
  it('creates timestamped SQLite VACUUM INTO backup excluding secrets by default and copying with 0600 on --include-secrets', async () => {
    const workspace = await initWorkspace('backup-sqlite')
    await seedMigratedSqliteDb(workspace.dbPath, 'Elysia Backup Probe')
    const customOutputDir = path.join(workspace.deployDir, 'custom-backups')

    // Default backup: copies config + VACUUM INTO snapshot, excludes secrets.json.
    const defaultOut = createOutputCapture()
    const defaultResult = await runBackupCommand({
      configPath: workspace.configPath,
      outputDir: customOutputDir,
      now: () => FIXED_BACKUP_DATE,
      ...defaultOut,
    })
    expect(defaultResult.exitCode).toBe(ExitCode.OK)
    expect(defaultResult.dialect).toBe(DbDialect.SQLITE)
    expect(defaultResult.secretsIncluded).toBe(false)
    expect(defaultResult.secretsBackupPath).toBeNull()
    expect(defaultResult.backupDir).not.toBeNull()
    expect(path.basename(defaultResult.backupDir ?? '')).toMatch(/^backup-20261209T183000123Z-/)
    expect(defaultResult.databaseBackupPath).not.toBeNull()

    await expect(
      fs.access(path.join(defaultResult.backupDir ?? '', 'secrets.json')),
    ).rejects.toThrow()
    expect(await fs.readFile(defaultResult.configBackupPath ?? '', UTF8_ENCODING)).toBe(
      await fs.readFile(workspace.configPath, UTF8_ENCODING),
    )

    // Verify SQLite VACUUM INTO snapshot is a consistent standalone DB containing our seeded row.
    const snapConn = createSqliteConnection({
      filename: defaultResult.databaseBackupPath ?? '',
      isReadonly: true,
    })
    try {
      const integrity = snapConn.raw.prepare('PRAGMA integrity_check').get() as {
        readonly integrity_check?: string
      }
      expect(integrity.integrity_check).toBe('ok')
      const userRow = snapConn.raw
        .prepare('SELECT display_name FROM users WHERE id = ?')
        .get('user-backup-1') as { readonly display_name?: string } | undefined
      expect(userRow?.display_name).toBe('Elysia Backup Probe')
    } finally {
      await snapConn.close()
    }

    // With --include-secrets: copies secrets.json with 0600 mode and emits security warning.
    const withSecretsOut = createOutputCapture()
    const withSecretsResult = await runBackupCommand({
      configPath: workspace.configPath,
      outputDir: customOutputDir,
      isIncludeSecrets: true,
      ...withSecretsOut,
    })
    expect(withSecretsResult.exitCode).toBe(ExitCode.OK)
    expect(withSecretsResult.secretsIncluded).toBe(true)
    expect(withSecretsResult.secretsBackupPath).not.toBeNull()
    expect(withSecretsOut.stderr.join('\n')).toContain('[WARN]')
    expect(await fs.readFile(withSecretsResult.secretsBackupPath ?? '', UTF8_ENCODING)).toBe(
      await fs.readFile(workspace.secretsPath, UTF8_ENCODING),
    )
    if (process.platform !== WINDOWS_PLATFORM) {
      const secretStats = await fs.stat(withSecretsResult.secretsBackupPath ?? '')
      expect(secretStats.mode & POSIX_MODE_MASK).toBe(POSIX_OWNER_ONLY_MODE)
    }
  })

  it('prints redacted pg_dump hint without crashing on PostgreSQL configs and works via runCli', async () => {
    const workspace = await initWorkspace('backup-pg')
    const pgSecret = 'PgBackupPass2026!'
    await fs.writeFile(
      workspace.configPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          database: {
            dialect: 'postgres',
            url: `postgres://elysia:${pgSecret}@pg.internal:5432/prod`,
          },
          webui: { enabled: false },
        },
        null,
        2,
      ),
      UTF8_ENCODING,
    )

    // Ensure rolling config backup helper coexists cleanly with elysia backup.
    await createConfigBackup(workspace.configPath)

    const outDir = path.join(workspace.deployDir, 'pg-out')
    const out = createOutputCapture()
    const exitCode = await runCli(
      ['backup', '--config', workspace.configPath, '--output', outDir],
      { cwd: workspace.deployDir, ...out },
    )
    expect(exitCode).toBe(ExitCode.OK)
    const stdoutText = out.stdout.join('\n')
    expect(stdoutText).toContain('pg_dump')
    expect(stdoutText).not.toContain(pgSecret)
    expect(out.stderr.join('\n')).not.toContain(pgSecret)

    const dirs = await fs.readdir(outDir)
    expect(dirs).toHaveLength(1)
    const manifestText = await fs.readFile(
      path.join(outDir, dirs[0] ?? '', 'backup-manifest.json'),
      UTF8_ENCODING,
    )
    expect(manifestText).not.toContain(pgSecret)
    expect(manifestText).toContain('pg_dump')
  })

  it('warns in elysia doctor when SQLite contains legacy unqualified scope_id rows (R3-N11)', async () => {
    const workspace = await initWorkspace('doctor-legacy-scope')
    await seedMigratedSqliteDb(workspace.dbPath, 'Legacy Scope User')

    const conn = createSqliteConnection({ filename: workspace.dbPath })
    try {
      const now = Date.now()
      conn.raw
        .prepare(
          'INSERT INTO channel_rules (id, scope_type, scope_id, plugin_id, enabled, filter_json, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          'rule-legacy',
          'guild',
          '10086',
          'demo.plugin',
          1,
          '{"op":"and","children":[]}',
          'legacy',
          now,
        )
      conn.raw
        .prepare(
          'INSERT INTO permission_policies (id, subject_type, subject_id, scope_type, scope_id, capability, effect, priority, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          'policy-legacy',
          'user',
          'user-backup-1',
          'channel',
          'room-99',
          'cmd:demo',
          'allow',
          100,
          'legacy',
          now,
        )
    } finally {
      await conn.close()
    }

    const out = createOutputCapture()
    const doctorResult = await runDoctorCommand({
      cwd: workspace.deployDir,
      configPath: workspace.configPath,
      ...out,
    })
    const dbCheck = doctorResult.report.items.find((item) => item.id === 'database-health')
    expect(dbCheck?.severity).toBe(DoctorSeverity.WARN)
    expect(dbCheck?.detail).toContain('channel_rules: 1 条')
    expect(dbCheck?.detail).toContain('permission_policies: 1 条')
  })
})
