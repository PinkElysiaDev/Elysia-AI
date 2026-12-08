import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CORE_TABLE_NAMES, createSqliteConnection } from '@elysia-ai/database'
import { ConfigErrorCode } from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { CLI_PACKAGE_NAME, CLI_VERSION, formatCliHelp, runCli } from '../src/bin.ts'
import {
  attachProcessShutdownHandlers,
  parseWorkerArgs,
  startWorkerBootstrap,
} from '../src/bootstrap.ts'
import { runConfigValidateCommand } from '../src/commands/config-validate.ts'
import {
  DEFAULT_CONFIG_FILENAME,
  DEFAULT_SECRETS_RELATIVE_PATH,
  runInitCommand,
} from '../src/commands/init.ts'
import { ExitCode, isExitCode } from '../src/exit-codes.ts'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const BOOTSTRAP_SCRIPT_PATH = path.resolve(TEST_DIR, '../src/bootstrap.ts')
const BIN_SCRIPT_PATH = path.resolve(TEST_DIR, '../src/bin.ts')

const TEMP_DIR_PREFIX = 'elysia-cli-m1-'
const EXPECTED_CORE_TABLE_COUNT = 12
const ADMIN_TOKEN_HEX_LENGTH = 64
const POSIX_PERMISSION_MASK = 0o777
const POSIX_OWNER_ONLY_MODE = 0o600
const WINDOWS_PLATFORM = 'win32'
const SUBPROCESS_TIMEOUT_MS = 15_000
const ZERO_GRACE_MS = 0
const EPHEMERAL_WEBUI_PORT = 0
const INVALID_PORT = 70_000
const INVALID_EXIT_CODE = 99
const CUSTOM_SHUTDOWN_DEADLINE_MS = 5_000
const JSON_INDENT_SPACES = 2
const ADMIN_TOKEN_SECRET_REF = `\${secret:webui.admin_token}`
const MISSING_SECRET_REF = `\${secret:missing.token}`

interface CapturedCliOutput {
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

function createOutputCapture(): CapturedCliOutput {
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

async function listSqliteUserTables(dbFilePath: string): Promise<readonly string[]> {
  const connection = createSqliteConnection({ filename: dbFilePath, isReadonly: true })
  try {
    const rows = connection.raw
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ readonly name: string }>
    return rows.map((row) => row.name)
  } finally {
    await connection.close()
  }
}

describe('CLI Exit Codes, Init Scaffold, Config Validate & Router', () => {
  it('validates deterministic ExitCode constants and CLI help/version/error routing', async () => {
    expect(isExitCode(ExitCode.OK)).toBe(true)
    expect(isExitCode(ExitCode.FATAL_STARTUP)).toBe(true)
    expect(isExitCode(ExitCode.CONTROLLED_RELOAD)).toBe(true)
    expect(isExitCode(ExitCode.FORCED_HALT)).toBe(true)
    expect(isExitCode(INVALID_EXIT_CODE)).toBe(false)

    const helpOutput = createOutputCapture()
    expect(await runCli(['--help'], helpOutput)).toBe(ExitCode.OK)
    expect(helpOutput.stdout[0]).toBe(formatCliHelp())

    const versionOutput = createOutputCapture()
    expect(await runCli(['--version'], versionOutput)).toBe(ExitCode.OK)
    expect(versionOutput.stdout[0]).toBe(`${CLI_PACKAGE_NAME} ${CLI_VERSION}`)

    const badCommandOutput = createOutputCapture()
    expect(await runCli(['nonexistent'], badCommandOutput)).toBe(ExitCode.FATAL_STARTUP)
    expect(badCommandOutput.stderr[0]).toContain('未知命令')

    const badConfigSubOutput = createOutputCapture()
    expect(await runCli(['config', 'unknown'], badConfigSubOutput)).toBe(ExitCode.FATAL_STARTUP)
    expect(badConfigSubOutput.stderr[0]).toContain('未知 config 子命令')

    expect(
      parseWorkerArgs(['--config', 'custom.json', '--safe-mode', '--strict-required']),
    ).toEqual({
      configPath: 'custom.json',
      isSafeMode: true,
      isStrictRequired: true,
      auditGraceMs: undefined,
    })
    expect(() => parseWorkerArgs(['--unknown'])).toThrow(/未知启动选项/)
    expect(() => parseWorkerArgs(['--audit-grace-ms', '10abc'])).toThrow(/无效的 --audit-grace-ms/)
    expect(() => parseWorkerArgs(['--config'])).toThrow(/缺少参数值/)
  })

  it('scaffolds commented JSONC config, skills/, .gitignore, data/secrets.json (0600) and guards overwrite', async () => {
    const tempRoot = await createTempDir()
    const targetDir = path.join(tempRoot, 'my-bot')
    const initOutput = createOutputCapture()

    const firstResult = await runInitCommand({
      targetDir,
      writeStdout: initOutput.writeStdout,
      writeStderr: initOutput.writeStderr,
    })

    expect(firstResult.exitCode).toBe(ExitCode.OK)
    expect(firstResult.createdPaths).toContain(DEFAULT_CONFIG_FILENAME)
    expect(firstResult.createdPaths).toContain(DEFAULT_SECRETS_RELATIVE_PATH)
    expect(firstResult.createdPaths).toContain('.gitignore')

    const rawConfig = await fs.readFile(firstResult.configPath, 'utf8')
    expect(rawConfig).toContain('// 1. JSON Schema 指针')
    expect(rawConfig).toContain(`"adminToken": "${ADMIN_TOKEN_SECRET_REF}"`)

    const rawSecrets = JSON.parse(await fs.readFile(firstResult.secretsPath, 'utf8')) as {
      readonly version: number
      readonly secrets: Record<string, string>
    }
    expect(rawSecrets.version).toBe(1)
    const initialToken = rawSecrets.secrets['webui.admin_token']
    expect(initialToken).toHaveLength(ADMIN_TOKEN_HEX_LENGTH)

    if (process.platform !== WINDOWS_PLATFORM) {
      const stats = await fs.stat(firstResult.secretsPath)
      expect(stats.mode & POSIX_PERMISSION_MASK).toBe(POSIX_OWNER_ONLY_MODE)
    }

    const gitignoreText = await fs.readFile(path.join(targetDir, '.gitignore'), 'utf8')
    expect(gitignoreText).toContain('data/')
    await expect(fs.access(path.join(targetDir, 'skills', 'README.md'))).resolves.toBeUndefined()

    // Scaffolded config must immediately pass offline validation with zero issues.
    const validateOutput = createOutputCapture()
    const validateExitCode = await runCli(['config', 'validate'], {
      cwd: targetDir,
      writeStdout: validateOutput.writeStdout,
      writeStderr: validateOutput.writeStderr,
    })
    expect(validateExitCode).toBe(ExitCode.OK)
    expect(validateOutput.stdout[0]).toContain('配置校验通过')

    // Re-running init without --force refuses overwrite.
    const refuseOutput = createOutputCapture()
    const refuseExitCode = await runCli(['init', targetDir], refuseOutput)
    expect(refuseExitCode).toBe(ExitCode.FATAL_STARTUP)
    expect(refuseOutput.stderr[0]).toContain('--force')

    // Re-running init --force overwrites elysia.config.json while preserving existing secrets.
    const forceOutput = createOutputCapture()
    const forceExitCode = await runCli(['init', targetDir, '--force'], forceOutput)
    expect(forceExitCode).toBe(ExitCode.OK)
    const preservedSecrets = JSON.parse(await fs.readFile(firstResult.secretsPath, 'utf8')) as {
      readonly secrets: Record<string, string>
    }
    expect(preservedSecrets.secrets['webui.admin_token']).toBe(initialToken)
  })

  it('reports exact file:line:column and JSON Pointer errors for syntax, schema, missing secret, and plaintext secret', async () => {
    const tempRoot = await createTempDir()

    const missingOutput = createOutputCapture()
    const missingResult = await runConfigValidateCommand({
      cwd: tempRoot,
      configPath: 'absent.json',
      writeStdout: missingOutput.writeStdout,
      writeStderr: missingOutput.writeStderr,
    })
    expect(missingResult.exitCode).toBe(ExitCode.FATAL_STARTUP)
    expect(missingOutput.stderr[0]).toContain('找不到配置文件')

    const syntaxPath = path.join(tempRoot, 'syntax-bad.json')
    await fs.writeFile(syntaxPath, '{\n  "schemaVersion": 1\n  "database": {}\n}\n', 'utf8')
    const syntaxOutput = createOutputCapture()
    const syntaxResult = await runConfigValidateCommand({
      configPath: syntaxPath,
      writeStdout: syntaxOutput.writeStdout,
      writeStderr: syntaxOutput.writeStderr,
    })
    expect(syntaxResult.exitCode).toBe(ExitCode.FATAL_STARTUP)
    expect(syntaxResult.issues[0]?.code).toBe(ConfigErrorCode.SYNTAX_ERROR)
    expect(syntaxOutput.stderr[0]).toContain(`${syntaxPath}:3:`)

    const schemaPath = path.join(tempRoot, 'schema-bad.json')
    await fs.writeFile(
      schemaPath,
      JSON.stringify({ schemaVersion: 1, webui: { port: INVALID_PORT } }, null, JSON_INDENT_SPACES),
      'utf8',
    )
    const schemaOutput = createOutputCapture()
    const schemaResult = await runConfigValidateCommand({
      configPath: schemaPath,
      writeStdout: schemaOutput.writeStdout,
      writeStderr: schemaOutput.writeStderr,
    })
    expect(schemaResult.exitCode).toBe(ExitCode.FATAL_STARTUP)
    expect(schemaResult.issues[0]?.jsonPointer).toBe('/webui/port')
    expect(schemaOutput.stderr[0]).toContain('(pointer: /webui/port)')

    const missingSecretPath = path.join(tempRoot, 'missing-secret.json')
    await fs.writeFile(
      missingSecretPath,
      JSON.stringify(
        { schemaVersion: 1, webui: { auth: { adminToken: MISSING_SECRET_REF } } },
        null,
        JSON_INDENT_SPACES,
      ),
      'utf8',
    )
    const missingSecretResult = await runConfigValidateCommand({
      configPath: missingSecretPath,
      writeStdout: createOutputCapture().writeStdout,
      writeStderr: createOutputCapture().writeStderr,
    })
    expect(missingSecretResult.exitCode).toBe(ExitCode.FATAL_STARTUP)
    expect(missingSecretResult.issues[0]?.code).toBe(ConfigErrorCode.SECRET_NOT_FOUND)

    const plaintextPath = path.join(tempRoot, 'plaintext-secret.json')
    await fs.writeFile(
      plaintextPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          runtime: { strictSecrets: true },
          webui: { auth: { adminToken: 'raw-plaintext-token-12345' } },
        },
        null,
        JSON_INDENT_SPACES,
      ),
      'utf8',
    )
    const plaintextResult = await runConfigValidateCommand({
      configPath: plaintextPath,
      writeStdout: createOutputCapture().writeStdout,
      writeStderr: createOutputCapture().writeStderr,
    })
    expect(plaintextResult.exitCode).toBe(ExitCode.FATAL_STARTUP)
    expect(plaintextResult.issues[0]?.code).toBe(ConfigErrorCode.SECRET_PLAINTEXT)

    const validConfigPath = path.join(tempRoot, 'with-bad-secrets.json')
    const badSecretsPath = path.join(tempRoot, 'bad-secrets.json')
    await fs.writeFile(validConfigPath, JSON.stringify({ schemaVersion: 1 }), 'utf8')
    await fs.writeFile(badSecretsPath, '{ broken json', 'utf8')
    const badSecretsOutput = createOutputCapture()
    const badSecretsResult = await runConfigValidateCommand({
      configPath: validConfigPath,
      secretsPath: badSecretsPath,
      writeStdout: badSecretsOutput.writeStdout,
      writeStderr: badSecretsOutput.writeStderr,
    })
    expect(badSecretsResult.exitCode).toBe(ExitCode.FATAL_STARTUP)
    expect(badSecretsOutput.stderr[0]).toContain('密钥库文件损坏或无法加载')
  })
})

describe('M1 Worker Bootstrap, Comment-Preserving Patch Audit & Node 24 Direct Run', () => {
  it('boots P0->P4 with 12-table migration, preserves live runtime.db across L1 reload, records config_revisions, and exits 0 on SIGINT', async () => {
    const tempRoot = await createTempDir()
    const deployDir = path.join(tempRoot, 'worker-inproc')
    const initResult = await runInitCommand({
      targetDir: deployDir,
      writeStdout: () => {},
      writeStderr: () => {},
    })
    expect(initResult.exitCode).toBe(ExitCode.OK)

    const runtime = await startWorkerBootstrap({
      configPath: initResult.configPath,
      webuiPort: EPHEMERAL_WEBUI_PORT,
      auditGraceMs: ZERO_GRACE_MS,
      logDestination: { write(): void {} },
    })
    let detachHandlers: (() => void) | undefined

    try {
      expect(runtime.db).toBeDefined()
      const initialDb = runtime.db
      const health = await initialDb?.healthCheck()
      expect(health?.isHealthy).toBe(true)

      await runtime.config.patch({
        expectedRev: runtime.config.getSnapshot().rev,
        actor: 'cli:test',
        summary: 'update default prefixes',
        edits: [{ path: ['runtime', 'prefixes'], value: ['/', '!'] }],
      })
      await runtime.db?.flushAuditWrites()

      const updatedJsonc = await fs.readFile(initResult.configPath, 'utf8')
      expect(updatedJsonc).toContain('// 1. JSON Schema 指针')
      expect(updatedJsonc).toContain('"!"')

      const revisions = await runtime.db?.kysely
        .selectFrom('config_revisions')
        .selectAll()
        .execute()
      expect(revisions).toHaveLength(1)
      expect(revisions?.[0]?.actor).toBe('cli:test')

      // L1 same-dialect database.url reload must swap DatabaseService cleanly and keep runtime.db live.
      await runtime.config.patch({
        expectedRev: runtime.config.getSnapshot().rev,
        actor: 'cli:test',
        summary: 'switch sqlite file via L1',
        edits: [{ path: ['database', 'url'], value: 'file:./data/elysia-v2.db' }],
      })
      expect(runtime.db).toBeDefined()
      expect(runtime.db).not.toBe(initialDb)
      const reloadedHealth = await runtime.db?.healthCheck()
      expect(reloadedHealth?.isHealthy).toBe(true)

      const shutdownComplete = new Promise<number>((resolve) => {
        detachHandlers = attachProcessShutdownHandlers(runtime, {
          onShutdownComplete(report) {
            resolve(report.exitCode)
          },
        })
      })
      process.emit('SIGINT', 'SIGINT')
      const exitCode = await shutdownComplete
      expect(exitCode).toBe(ExitCode.OK)
      expect(runtime.kernel.isShuttingDown()).toBe(true)

      const migratedV2Tables = await listSqliteUserTables(
        path.join(deployDir, 'data', 'elysia-v2.db'),
      )
      expect(migratedV2Tables).toHaveLength(EXPECTED_CORE_TABLE_COUNT)
    } finally {
      detachHandlers?.()
      if (!runtime.kernel.isShuttingDown()) {
        await runtime.shutdown()
      }
    }
  })

  it('executes apps/cli/src/bootstrap.ts directly under Node 24 type-stripping, runs 12-table migration, and shuts down cleanly with exit code 0', async () => {
    const tempRoot = await createTempDir()
    const deployDir = path.join(tempRoot, 'worker-node24')
    const initResult = await runInitCommand({
      targetDir: deployDir,
      writeStdout: () => {},
      writeStderr: () => {},
    })
    expect(initResult.exitCode).toBe(ExitCode.OK)

    const child = spawn(
      process.execPath,
      [
        BOOTSTRAP_SCRIPT_PATH,
        '--config',
        initResult.configPath,
        '--port',
        String(EPHEMERAL_WEBUI_PORT),
        '--audit-grace-ms',
        String(ZERO_GRACE_MS),
      ],
      {
        cwd: deployDir,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      },
    )

    try {
      const stderrChunks: string[] = []
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrChunks.push(chunk.toString('utf8'))
      })

      const readyPayload = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timeoutId = setTimeout(() => {
          child.kill()
          reject(
            new Error(`Worker did not emit worker:ready within ${String(SUBPROCESS_TIMEOUT_MS)}ms`),
          )
        }, SUBPROCESS_TIMEOUT_MS)

        child.once('error', (error) => {
          clearTimeout(timeoutId)
          reject(error)
        })
        child.once('exit', (code) => {
          clearTimeout(timeoutId)
          reject(
            new Error(
              `Worker exited prematurely with code ${String(code)}: ${stderrChunks.join('')}`,
            ),
          )
        })
        child.on('message', (message: unknown) => {
          if (
            typeof message === 'object' &&
            message !== null &&
            Reflect.get(message, 'type') === 'worker:ready'
          ) {
            clearTimeout(timeoutId)
            resolve(message as Record<string, unknown>)
          }
        })
      })

      expect(readyPayload.degradedServices).toEqual([])

      const exitPromise = new Promise<number | null>((resolve, reject) => {
        const timeoutId = setTimeout(() => {
          child.kill()
          reject(new Error('Worker did not shut down cleanly in time'))
        }, SUBPROCESS_TIMEOUT_MS)
        child.once('exit', (code) => {
          clearTimeout(timeoutId)
          resolve(code)
        })
      })

      if (process.platform === WINDOWS_PLATFORM) {
        child.send({
          type: 'supervisor:shutdown',
          signal: 'SIGINT',
          deadlineMs: CUSTOM_SHUTDOWN_DEADLINE_MS,
        })
      } else {
        child.kill('SIGINT')
      }

      const exitCode = await exitPromise
      expect(exitCode).toBe(ExitCode.OK)
    } finally {
      if (child.exitCode === null) {
        child.kill()
      }
    }

    const dbFilePath = path.join(deployDir, 'data', 'elysia.db')
    const migratedTables = await listSqliteUserTables(dbFilePath)
    expect(migratedTables).toHaveLength(EXPECTED_CORE_TABLE_COUNT)
    for (const tableName of CORE_TABLE_NAMES) {
      expect(migratedTables).toContain(tableName)
    }

    const binRun = spawnSync(
      process.execPath,
      [BIN_SCRIPT_PATH, 'config', 'validate', initResult.configPath],
      { encoding: 'utf8', timeout: SUBPROCESS_TIMEOUT_MS },
    )
    expect(binRun.status).toBe(ExitCode.OK)
    expect(binRun.stdout).toContain('配置校验通过')
  })

  it('rejects database startup failure by default and degrades cleanly when --safe-mode is enabled', async () => {
    const tempRoot = await createTempDir()
    const pgConfigPath = path.join(tempRoot, 'pg-unsupported.json')
    await fs.writeFile(
      pgConfigPath,
      JSON.stringify(
        { schemaVersion: 1, database: { dialect: 'postgres', url: 'postgres://localhost/elysia' } },
        null,
        JSON_INDENT_SPACES,
      ),
      'utf8',
    )

    await expect(
      startWorkerBootstrap({
        configPath: pgConfigPath,
        webuiPort: EPHEMERAL_WEBUI_PORT,
        auditGraceMs: ZERO_GRACE_MS,
        logDestination: { write(): void {} },
      }),
    ).rejects.toThrow(/数据库初始化失败/)

    const degradedRuntime = await startWorkerBootstrap({
      configPath: pgConfigPath,
      webuiPort: EPHEMERAL_WEBUI_PORT,
      auditGraceMs: ZERO_GRACE_MS,
      isSafeMode: true,
      logDestination: { write(): void {} },
    })
    try {
      expect(degradedRuntime.db).toBeUndefined()
      expect(degradedRuntime.bootstrap.auditReport.degraded).toBe(true)
      const shutdownReport = await degradedRuntime.shutdown()
      expect(shutdownReport.exitCode).toBe(ExitCode.OK)
    } finally {
      if (!degradedRuntime.kernel.isShuttingDown()) {
        await degradedRuntime.shutdown()
      }
    }
  })
})
