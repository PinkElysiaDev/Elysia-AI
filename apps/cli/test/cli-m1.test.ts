import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AgentEventName,
  AgentService,
  ContentBlockType,
  type LlmProvider,
  LlmService,
  type LlmStreamChunk,
  type LlmStreamRequest,
  SandboxMode,
  ToolRiskLevel,
  TurnPhase,
} from '@elysia-ai/agent'
import { BotAgentFusionService } from '@elysia-ai/bot-agent'
import { CORE_TABLE_NAMES, createSqliteConnection } from '@elysia-ai/database'
import {
  ConfigErrorCode,
  type Context,
  createKernel,
  definePlugin,
  ElysiaRootConfigSchema,
  type KernelHandle,
  LogLevel,
  RootChildGroup,
  ShutdownReason,
} from '@elysia-ai/kernel'
import {
  Adapter,
  Bot,
  type BotCapabilities,
  type ChannelTarget,
  ChannelType,
  type Element,
  ElementType,
  type Fragment,
  type InboundMessageEvent,
  LoginStatus,
  type MessageEncoder,
  type SendOptions,
  type SendResult,
} from '@elysia-ai/protocol'
import { WsTopic } from '@elysia-ai/webui'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLI_PACKAGE_NAME, CLI_VERSION, formatCliHelp, runCli } from '../src/bin.ts'
import {
  attachProcessErrorHandlers,
  attachProcessShutdownHandlers,
  buildCoreBusinessMountPlan,
  parseWorkerArgs,
  runWorkerProcess,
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
const CUSTOM_PROD_SECRET = 'custom-prod-secret-9999'
const CUSTOM_AGENT_MODEL = 'openai/gpt-5-mini'
const CUSTOM_MAX_STEPS = 12
const CUSTOM_MAX_CONCURRENT = 3
const CUSTOM_APPROVAL_TIMEOUT_MS = 45_000
const TEST_BOT_CAPABILITIES: BotCapabilities = Object.freeze({
  streamingEdit: false,
  minEditIntervalMs: null,
  nativeQuote: true,
  nativeThread: false,
  nativeButtons: true,
  nativeMarkdown: false,
  maxTextLength: 4_000,
  safeChunkLength: 1_500,
  recommendedRatePerSec: 10,
})

class DrainTrackAdapter extends Adapter {
  readonly platform = 'drain-test'
  readonly onStop: () => void

  constructor(ctx: Context, onStop: () => void) {
    super(ctx)
    this.onStop = onStop
  }

  override async start(_signal: AbortSignal): Promise<void> {}

  override async stop(): Promise<void> {
    this.onStop()
  }
}

function createAbortWaitingLlmProvider(
  onStreamEntered: () => void,
  onStreamAborted: () => void,
): LlmProvider {
  return {
    id: 'drain-mock',
    displayName: 'Drain Mock LLM',
    listModels: () => [
      {
        id: 'drain-mock/slow',
        providerId: 'drain-mock',
        displayName: 'Slow Drain Model',
        capabilities: {
          contextWindow: 128_000,
          maxOutputTokens: 4_096,
          supportsVision: false,
          supportsTools: true,
          supportsThinking: false,
          supportsPromptCache: false,
        },
      },
    ],
    stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> {
      return {
        async *[Symbol.asyncIterator](): AsyncIterator<LlmStreamChunk> {
          onStreamEntered()
          await new Promise<void>((_resolve, reject) => {
            const abortError = new Error('stream aborted by shutdown drain')
            if (req.signal?.aborted) {
              onStreamAborted()
              reject(abortError)
              return
            }
            req.signal?.addEventListener(
              'abort',
              () => {
                onStreamAborted()
                reject(abortError)
              },
              { once: true },
            )
          })
        },
      }
    },
  }
}

function createDrainTestInboundEvent(): InboundMessageEvent {
  const target: ChannelTarget = {
    platform: 'onebot',
    botId: 'bot-drain',
    channelId: 'group-drain',
    isDirect: false,
  }
  const author = {
    user: { id: 'user-drain-1', name: 'Drain Tester', isBot: false },
    isSelf: false,
  }
  return {
    type: 'message',
    eventId: 'evt-drain-1',
    platform: 'onebot',
    botId: 'bot-drain',
    timestamp: Date.now(),
    target,
    author,
    message: {
      id: 'msg-drain-1',
      elements: [
        { type: ElementType.TEXT, attrs: { content: 'late inbound message' }, children: [] },
      ],
      text: 'late inbound message',
      channel: { id: 'group-drain', type: ChannelType.TEXT },
      author,
      createdAt: Date.now(),
    },
  }
}

class CaptureApprovalBot extends Bot {
  readonly platform = 'onebot'
  readonly botId = 'bot-prod'
  readonly capabilities = TEST_BOT_CAPABILITIES
  readonly sentPayloads: Array<{ readonly target: ChannelTarget; readonly content: Fragment }> = []

  constructor(ctx: Context) {
    super(ctx)
  }

  override createEncoder(): MessageEncoder {
    throw new Error('createEncoder is not used when sendMessage is overridden')
  }

  override async sendMessage(
    target: ChannelTarget,
    content: Fragment,
    _options?: SendOptions,
  ): Promise<SendResult> {
    this.sentPayloads.push({ target, content })
    return {
      cancelled: false,
      messageIds: [`prod-card-${String(this.sentPayloads.length)}`],
      chunksSent: 1,
    }
  }
}

function renderFragmentText(content: Fragment): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return JSON.stringify(content)
  return content
    .map((item) => {
      const element = item as Element
      if (element.type === ElementType.TEXT) {
        return String((element.attrs as { readonly content?: string }).content ?? '')
      }
      return JSON.stringify(element)
    })
    .join('\n')
}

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
    expect(isExitCode(ExitCode.RUNTIME_CRASH)).toBe(true)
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

      const runtimeIndex = runtime.config
        .getSnapshot()
        .data.entries.findIndex((entry) => entry.id === 'runtime')
      const databaseIndex = runtime.config
        .getSnapshot()
        .data.entries.findIndex((entry) => entry.id === 'database')

      await runtime.config.patch({
        expectedRev: runtime.config.getSnapshot().rev,
        actor: 'cli:test',
        summary: 'update default prefixes',
        edits: [{ path: ['entries', runtimeIndex, 'config', 'prefixes'], value: ['/', '!'] }],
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
        edits: [
          {
            path: ['entries', databaseIndex, 'config', 'url'],
            value: 'file:./data/elysia-v2.db',
          },
        ],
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

  it('wires kernel.redactor and snapshot.agent config into production AgentService and BotAgentFusionService', async () => {
    const tempRoot = await createTempDir()
    const deployDir = path.join(tempRoot, 'worker-redactor-wiring')
    const initResult = await runInitCommand({
      targetDir: deployDir,
      writeStdout: () => {},
      writeStderr: () => {},
    })
    expect(initResult.exitCode).toBe(ExitCode.OK)

    const rawConfig = await fs.readFile(initResult.configPath, 'utf8')
    const patchedConfig = rawConfig
      .replace('"anthropic/claude-sonnet-4-5"', `"${CUSTOM_AGENT_MODEL}"`)
      .replace('"maxStepsPerTurn": 24', `"maxStepsPerTurn": ${String(CUSTOM_MAX_STEPS)}`)
      .replace('"maxConcurrentTurns": 8', `"maxConcurrentTurns": ${String(CUSTOM_MAX_CONCURRENT)}`)
      .replace(
        '"approvalTimeoutMs": 300000',
        `"approvalTimeoutMs": ${String(CUSTOM_APPROVAL_TIMEOUT_MS)}`,
      )
    await fs.writeFile(initResult.configPath, patchedConfig, 'utf8')

    const logChunks: string[] = []
    const runtime = await startWorkerBootstrap({
      configPath: initResult.configPath,
      webuiPort: EPHEMERAL_WEBUI_PORT,
      auditGraceMs: ZERO_GRACE_MS,
      logDestination: {
        write(chunk: string): void {
          logChunks.push(chunk)
        },
      },
    })

    try {
      expect(runtime.agent).toBeDefined()
      expect(runtime.fusion).toBeDefined()
      expect(runtime.protocol).toBeDefined()

      const rawSecretsFile = JSON.parse(await fs.readFile(initResult.secretsPath, 'utf8')) as {
        readonly secrets: Record<string, string>
      }
      const configAdminSecret = rawSecretsFile.secrets['webui.admin_token'] as string
      expect(configAdminSecret.length).toBeGreaterThan(0)

      const captureBot = new CaptureApprovalBot(runtime.kernel.root)
      captureBot.setStatus(LoginStatus.ONLINE)
      const disposeBot = runtime.protocol?.registerBot(captureBot)

      const session = await runtime.agent?.createSession({
        conversationKey: 'ch:onebot:bot-prod:group-prod',
        platform: 'onebot',
        botId: 'bot-prod',
        channelId: 'group-prod',
      })
      expect(session?.modelId).toBe(CUSTOM_AGENT_MODEL)

      // L0 hot-read patch of agent.defaultModel must still take effect live on AgentService.
      const agentIndex = runtime.config
        .getSnapshot()
        .data.entries.findIndex((entry) => entry.id === 'agent')
      await runtime.config.patch({
        expectedRev: runtime.config.getSnapshot().rev,
        actor: 'cli:test',
        summary: 'hot-update defaultModel',
        edits: [
          {
            path: ['entries', agentIndex, 'config', 'defaultModel'],
            value: 'anthropic/claude-haiku-4-5',
          },
        ],
      })
      const hotReloadedSession = await runtime.agent?.createSession({
        conversationKey: 'ch:onebot:bot-prod:group-hot',
        platform: 'onebot',
        botId: 'bot-prod',
        channelId: 'group-hot',
      })
      expect(hotReloadedSession?.modelId).toBe('anthropic/claude-haiku-4-5')

      // Register a runtime custom secret directly on kernel.redactor (after L0 config.patch replaceAll).
      runtime.kernel.redactor.register(CUSTOM_PROD_SECRET)

      // 1) Real ApprovalBroker flow proves AgentService -> ApprovalBroker holds kernel.redactor
      //    (scrubbing both secrets.json values and dynamically registered runtime secrets).
      const ticket = await runtime.agent?.approvals.createApproval({
        sessionId: session?.id as string,
        turnId: '0196f8a2-7c12-7000-8000-000000009001',
        toolCallId: 'call-prod-redact-1',
        toolName: 'shell.exec',
        normalizedArgs: {
          command: `deploy --secret ${CUSTOM_PROD_SECRET} --admin ${configAdminSecret} --auth "Bearer prod-bearer-9999"`,
          dsn: 'postgres://u:p@db.prod.local:5432/elysia',
        },
        riskLevel: ToolRiskLevel.HIGH,
        requestedByUserId: null,
        justification: `Deploying with ${CUSTOM_PROD_SECRET} and ${configAdminSecret}`,
      })
      await runtime.fusion?.getApprovalRouter()?.flushPendingTasks()

      expect(ticket?.normalizedArgsJson).not.toContain(CUSTOM_PROD_SECRET)
      expect(ticket?.normalizedArgsJson).not.toContain(configAdminSecret)
      expect(ticket?.normalizedArgsJson).not.toContain('prod-bearer-9999')
      expect(ticket?.normalizedArgsJson).not.toContain('postgres://u:p@')
      expect(ticket?.expiresAt).toBe((ticket?.createdAt ?? 0) + CUSTOM_APPROVAL_TIMEOUT_MS)

      const rawApprovalRow = await runtime.db?.kysely
        .selectFrom('agent_approvals')
        .select(['normalized_args_json'])
        .where('id', '=', ticket?.id as string)
        .executeTakeFirst()
      expect(rawApprovalRow?.normalized_args_json).not.toContain(CUSTOM_PROD_SECRET)
      expect(rawApprovalRow?.normalized_args_json).not.toContain(configAdminSecret)

      // 2) Direct approval-requested event proves BotAgentFusionService/ApprovalRouter itself holds kernel.redactor.
      runtime.kernel.root.events.emit(AgentEventName.APPROVAL_REQUESTED, {
        approvalId: 'direct-fusion-card-1',
        sessionId: session?.id as string,
        turnId: '0196f8a2-7c12-7000-8000-000000009002',
        toolCallId: 'call-prod-redact-2',
        toolName: 'http.post',
        normalizedArgs: {
          rawPayload: `unredacted-upstream-${CUSTOM_PROD_SECRET}-${configAdminSecret}`,
        },
        riskLevel: ToolRiskLevel.HIGH,
        requestedByUserId: null,
        justification: `Direct event containing ${CUSTOM_PROD_SECRET}`,
        expiresAt: Date.now() + CUSTOM_APPROVAL_TIMEOUT_MS,
        createdAt: Date.now(),
      })
      await runtime.fusion?.getApprovalRouter()?.flushPendingTasks()

      expect(captureBot.sentPayloads).toHaveLength(2)
      for (const sent of captureBot.sentPayloads) {
        const rendered = renderFragmentText(sent.content)
        expect(rendered).not.toContain(CUSTOM_PROD_SECRET)
        expect(rendered).not.toContain(configAdminSecret)
        expect(rendered).toContain('***')
      }

      // 3) Kernel logs and ring buffer scrub the registered secret.
      runtime.kernel.root
        .logger('cli:test')
        .error({ leaked: CUSTOM_PROD_SECRET }, `failed with ${CUSTOM_PROD_SECRET}`)
      const joinedLogs = logChunks.join('\n')
      expect(joinedLogs).not.toContain(CUSTOM_PROD_SECRET)
      const bufferedEntries = runtime.kernel.logBuffer.queryAfter(0).items
      const errorEntry = bufferedEntries.find((entry) => entry.scope === 'cli:test')
      expect(errorEntry?.message).not.toContain(CUSTOM_PROD_SECRET)
      expect(errorEntry?.message).toContain('***')

      disposeBot?.()
    } finally {
      if (!runtime.kernel.isShuttingDown()) {
        await runtime.shutdown()
      }
    }
  })

  it('builds forward-compatible LlmService, sandboxed AgentService, and BotAgentFusionService mount specs', async () => {
    const tempRoot = await createTempDir()
    const kernel = createKernel({
      rootDir: tempRoot,
      logLevel: LogLevel.ERROR,
      logDestination: { write: () => {} },
    })

    try {
      const fakeSnapshot = {
        schemaVersion: 1 as const,
        runtime: {},
        database: {},
        webui: {},
        agent: {
          defaultModel: CUSTOM_AGENT_MODEL,
          maxStepsPerTurn: CUSTOM_MAX_STEPS,
          maxConcurrentTurns: CUSTOM_MAX_CONCURRENT,
          defaultTemperature: 0.5,
          llmTransientMaxRetries: 4,
          compaction: {
            autoCompactRatio: 0.8,
            keepTailTurns: 6,
            maxReactiveCompactsPerTurn: 3,
            reactiveCompactMinReclaimRatio: 0.25,
          },
          toolsSecurity: {
            approvalTimeoutMs: CUSTOM_APPROVAL_TIMEOUT_MS,
            approvalSweepIntervalMs: 2_500,
            autoApproveLowRiskReadOnly: false,
            sandbox: {
              mode: SandboxMode.WORKSPACE_WRITE as SandboxMode,
              allowNetwork: false,
              deniedPaths: ['data/secrets.json'],
            },
          },
        },
        fusion: {
          coalesce: { enabled: false },
        },
        entries: [],
      }

      Object.defineProperty(kernel.root, 'config', {
        value: {
          getSnapshot: () => ({ data: fakeSnapshot }),
        },
        configurable: true,
      })

      const plan = await buildCoreBusinessMountPlan(kernel as KernelHandle, tempRoot)
      const llmSpec = plan.find((spec) => spec.plugin === (LlmService as unknown))
      const agentSpec = plan.find((spec) => spec.plugin === (AgentService as unknown))
      const fusionSpec = plan.find((spec) => spec.plugin === (BotAgentFusionService as unknown))

      expect(llmSpec?.config).toMatchObject({
        defaultMaxRetries: 4,
      })
      expect(agentSpec?.config).toMatchObject({
        workspaceRoot: tempRoot,
        redactor: kernel.redactor,
        approvalTimeoutMs: CUSTOM_APPROVAL_TIMEOUT_MS,
        approvalSweepIntervalMs: 2_500,
        isAutoApproveLowRiskReadOnly: false,
        sandboxMode: SandboxMode.WORKSPACE_WRITE,
        compactionConfig: {
          autoCompact: { autoCompactRatio: 0.8, keepTailTurns: 6 },
          reactiveCompact: { maxAttemptsPerTurn: 3, minReclaimRatio: 0.25 },
        },
      })
      expect(agentSpec?.config?.sandboxBackend).toBeDefined()
      expect(agentSpec?.config?.loopConfig).toMatchObject({
        defaultModel: CUSTOM_AGENT_MODEL,
        maxStepsPerTurn: CUSTOM_MAX_STEPS,
        maxConcurrentTurns: CUSTOM_MAX_CONCURRENT,
      })
      expect(fusionSpec?.config).toMatchObject({
        redactor: kernel.redactor,
      })
      expect(fusionSpec?.config?.config).toBeUndefined()

      // When sandbox mode is explicitly 'off', the controlled non-kernel host-direct backend ('off') is attached.
      fakeSnapshot.agent.toolsSecurity.sandbox.mode = SandboxMode.OFF
      const offPlan = await buildCoreBusinessMountPlan(kernel as KernelHandle, tempRoot)
      const offAgentSpec = offPlan.find((spec) => spec.plugin === (AgentService as unknown))
      expect(offAgentSpec?.config?.sandboxMode).toBe(SandboxMode.OFF)
      expect(offAgentSpec?.config?.sandboxBackend).toMatchObject({ id: SandboxMode.OFF })

      // Canonical ElysiaRootConfigSchema.parse() snapshot must map flat kernel keys to strict Agent subconfigs.
      const canonicalSnapshot = ElysiaRootConfigSchema.parse({
        agent: {
          spillThresholdBytes: 32_768,
          spillPreviewChars: 1_000,
          microcompact: { enabled: false, keepRecentToolResults: 4, inlineCharLimit: 2_000 },
          compaction: {
            autoCompactRatio: 0.7,
            keepTailTurns: 3,
            summaryModelId: 'openai/gpt-5-nano',
            maxReactiveCompactsPerTurn: 4,
            reactiveCompactMinReclaimRatio: 0.2,
          },
          subagents: {
            enabled: false,
            profileRoots: ['./agents'],
            maxConcurrent: 2,
            maxDepth: 1,
            defaultMaxSteps: 8,
          },
        },
      })
      Object.defineProperty(kernel.root, 'config', {
        value: {
          getSnapshot: () => ({ data: canonicalSnapshot }),
        },
        configurable: true,
      })
      const canonicalPlan = await buildCoreBusinessMountPlan(kernel as KernelHandle, tempRoot)
      const canonicalAgentSpec = canonicalPlan.find(
        (spec) => spec.plugin === (AgentService as unknown),
      )
      expect(canonicalAgentSpec?.config).toMatchObject({
        spillConfig: { spillThresholdBytes: 32_768, spillPreviewChars: 1_000 },
        compactionConfig: {
          microcompact: { enabled: false, keepRecentToolResults: 4, inlineCharLimit: 2_000 },
          autoCompact: {
            autoCompactRatio: 0.7,
            keepTailTurns: 3,
            summaryModelId: 'openai/gpt-5-nano',
          },
        },
        subagentsConfig: {
          isEnabled: false,
          profileRoots: ['./agents'],
          maxConcurrentSubagents: 2,
          maxSubagentDepth: 1,
          defaultMaxSteps: 8,
        },
      })
      expect(
        (canonicalAgentSpec?.config as Readonly<Record<string, unknown>> | undefined)?.memoryConfig,
      ).toBeUndefined()
    } finally {
      await kernel.shutdown()
    }
  })

  it('registers redacted process error guards and disposes all listeners cleanly without leaks', async () => {
    const initialUncaughtCount = process.listenerCount('uncaughtException')
    const initialRejectionCount = process.listenerCount('unhandledRejection')

    const tempRoot = await createTempDir()
    const logChunks: string[] = []
    const kernel = createKernel({
      rootDir: tempRoot,
      logLevel: LogLevel.INFO,
      logDestination: {
        write(chunk: string): void {
          logChunks.push(chunk)
        },
      },
    })
    kernel.redactor.register(CUSTOM_PROD_SECRET)

    const fatalEvents: Array<{ readonly source: string; readonly redactedMessage: string }> = []
    const disposeGuards = attachProcessErrorHandlers({
      getKernel: () => kernel,
      onFatalError(event) {
        fatalEvents.push({ source: event.source, redactedMessage: event.redactedMessage })
      },
    })

    try {
      expect(process.listenerCount('uncaughtException')).toBe(initialUncaughtCount + 1)
      expect(process.listenerCount('unhandledRejection')).toBe(initialRejectionCount + 1)

      const listeners = process.listeners('unhandledRejection')
      const registeredRejectionHandler = listeners[listeners.length - 1] as
        | ((reason: unknown, promise: Promise<unknown>) => void)
        | undefined
      expect(registeredRejectionHandler).toBeDefined()

      registeredRejectionHandler?.(
        new Error(
          `Crash leaking ${CUSTOM_PROD_SECRET} sk-ant-api03-crash-999999 Bearer crash-bearer-888`,
        ),
        Promise.resolve(),
      )

      expect(fatalEvents).toHaveLength(1)
      expect(fatalEvents[0]?.source).toBe('unhandledRejection')
      expect(fatalEvents[0]?.redactedMessage).not.toContain(CUSTOM_PROD_SECRET)
      expect(fatalEvents[0]?.redactedMessage).not.toContain('sk-ant-api03-crash-999999')
      expect(fatalEvents[0]?.redactedMessage).not.toContain('crash-bearer-888')

      const fatalLogOutput = logChunks.join('\n')
      expect(fatalLogOutput).not.toContain(CUSTOM_PROD_SECRET)
      expect(fatalLogOutput).not.toContain('sk-ant-api03-crash-999999')
      expect(fatalLogOutput).not.toContain('crash-bearer-888')
      expect(fatalLogOutput).toContain('***')
    } finally {
      disposeGuards()
      disposeGuards()
      await kernel.shutdown()
    }

    expect(process.listenerCount('uncaughtException')).toBe(initialUncaughtCount)
    expect(process.listenerCount('unhandledRejection')).toBe(initialRejectionCount)

    // Verify runWorkerProcess cleans up all process error/signal listeners on exit.
    const deployDir = path.join(tempRoot, 'worker-run-cleanup')
    const initResult = await runInitCommand({
      targetDir: deployDir,
      writeStdout: () => {},
      writeStderr: () => {},
    })
    expect(initResult.exitCode).toBe(ExitCode.OK)

    const beforeSigint = process.listenerCount('SIGINT')
    const workerExitCode = await runWorkerProcess(
      [
        '--config',
        initResult.configPath,
        '--port',
        String(EPHEMERAL_WEBUI_PORT),
        '--audit-grace-ms',
        String(ZERO_GRACE_MS),
      ],
      {
        cwd: deployDir,
        logDestination: { write(): void {} },
        writeStdout: () => {},
        writeStderr: () => {},
        onRuntimeReady() {
          queueMicrotask(() => {
            process.emit('SIGINT', 'SIGINT')
          })
          return undefined
        },
      },
    )
    expect(workerExitCode).toBe(ExitCode.OK)
    expect(process.listenerCount('SIGINT')).toBe(beforeSigint)
    expect(process.listenerCount('uncaughtException')).toBe(initialUncaughtCount)
    expect(process.listenerCount('unhandledRejection')).toBe(initialRejectionCount)

    // Verify fatal unhandledRejection after ready redacts logs, shuts down, returns RUNTIME_CRASH (2), and cleans up.
    const fatalLogChunks: string[] = []
    const fatalExitCode = await runWorkerProcess(
      [
        '--config',
        initResult.configPath,
        '--port',
        String(EPHEMERAL_WEBUI_PORT),
        '--audit-grace-ms',
        String(ZERO_GRACE_MS),
      ],
      {
        cwd: deployDir,
        logDestination: {
          write(chunk: string): void {
            fatalLogChunks.push(chunk)
          },
        },
        writeStdout: () => {},
        writeStderr: () => {},
        onRuntimeReady(liveRuntime) {
          liveRuntime.kernel.redactor.register(CUSTOM_PROD_SECRET)
          setTimeout(() => {
            const currentListeners = process.listeners('unhandledRejection')
            const guard = currentListeners[currentListeners.length - 1] as
              | ((reason: unknown, promise: Promise<unknown>) => void)
              | undefined
            guard?.(new Error(`Fatal worker boom ${CUSTOM_PROD_SECRET}`), Promise.resolve())
          }, 0)
          return undefined
        },
      },
    )
    expect(fatalExitCode).toBe(ExitCode.RUNTIME_CRASH)
    const workerFatalLogs = fatalLogChunks.join('\n')
    expect(workerFatalLogs).not.toContain(CUSTOM_PROD_SECRET)
    expect(workerFatalLogs).toContain('***')
    expect(process.listenerCount('SIGINT')).toBe(beforeSigint)
    expect(process.listenerCount('uncaughtException')).toBe(initialUncaughtCount)
    expect(process.listenerCount('unhandledRejection')).toBe(initialRejectionCount)
  })

  it('executes structured 6-step onDrain (system.notice, inbound pause, active turn abort) strictly BEFORE BUSINESS disposal on graceful shutdown and L2 reload', async () => {
    const tempRoot = await createTempDir()
    const deployDir = path.join(tempRoot, 'worker-drain-order')
    const initResult = await runInitCommand({
      targetDir: deployDir,
      writeStdout: () => {},
      writeStderr: () => {},
    })
    expect(initResult.exitCode).toBe(ExitCode.OK)

    const timeline: string[] = []
    const capturedNotices: Array<{ readonly topic: WsTopic; readonly payload: unknown }> = []
    let inboundReachedCount = 0

    const runtime = await startWorkerBootstrap({
      configPath: initResult.configPath,
      webuiPort: EPHEMERAL_WEBUI_PORT,
      auditGraceMs: ZERO_GRACE_MS,
      logDestination: { write(): void {} },
      async mountBusinessCore(kernel) {
        const sentinel = definePlugin({
          name: 'cli-drain-business-sentinel',
          apply(ctx) {
            ctx.effect(() => () => {
              timeline.push('business:dispose')
            })
          },
        })
        await Promise.resolve(kernel.mountRootChild(RootChildGroup.BUSINESS, sentinel))
      },
    })

    try {
      expect(runtime.webui).toBeDefined()
      expect(runtime.protocol).toBeDefined()
      expect(runtime.runtime).toBeDefined()
      expect(runtime.llm).toBeDefined()
      expect(runtime.agent).toBeDefined()

      const adapter = new DrainTrackAdapter(runtime.kernel.root, () => {
        timeline.push('adapter:stop')
      })
      runtime.protocol?.registerAdapter(adapter)

      runtime.runtime?.middleware(
        async (_session, next) => {
          inboundReachedCount += 1
          return next()
        },
        { order: 0, name: 'drain-test-downstream-probe' },
      )

      let resolveStreamEntered!: () => void
      const streamEntered = new Promise<void>((resolve) => {
        resolveStreamEntered = resolve
      })
      runtime.llm?.registerProvider(
        createAbortWaitingLlmProvider(
          () => resolveStreamEntered(),
          () => {
            timeline.push('agent:turn-aborted-signal')
          },
        ),
      )

      const session = await runtime.agent?.createSession({
        conversationKey: 'ch:onebot:bot-drain:group-drain',
        platform: 'onebot',
        botId: 'bot-drain',
        channelId: 'group-drain',
        modelId: 'drain-mock/slow',
      })
      const turnHandle = await runtime.agent?.submitTurn({
        sessionId: session?.id as string,
        modelId: 'drain-mock/slow',
        content: [{ type: ContentBlockType.TEXT, text: 'start long running turn' }],
        principal: {
          userId: 'user-drain-1',
          displayName: 'Drain Tester',
          role: 'member',
          isAdmin: false,
        },
      })
      await streamEntered

      const webui = runtime.webui
      expect(webui).toBeDefined()
      const seqBeforeNotice = webui?.wsGateway.getStats().currentSeq ?? 0
      const originalBroadcast = webui?.broadcast.bind(webui)
      vi.spyOn(webui as NonNullable<typeof webui>, 'broadcast').mockImplementation(
        (topic, payload) => {
          if (topic === WsTopic.SYSTEM_NOTICE) {
            timeline.push('webui:system.notice')
            capturedNotices.push({ topic, payload })
          }
          return originalBroadcast?.(topic, payload) ?? 0
        },
      )

      let isTurnSettledBeforeCustomDrain = false
      void turnHandle?.done.then(() => {
        isTurnSettledBeforeCustomDrain = true
      })

      const shutdownReport = await runtime.shutdown({
        reason: ShutdownReason.SIGNAL,
        exitCode: ExitCode.OK,
        async onDrain() {
          timeline.push('custom:onDrain')
          await runtime.runtime?.dispatchInbound(createDrainTestInboundEvent())
        },
      })

      expect(shutdownReport.exitCode).toBe(ExitCode.OK)
      expect(shutdownReport.errors).toEqual([])
      expect(capturedNotices).toHaveLength(1)
      expect(capturedNotices[0]?.topic).toBe(WsTopic.SYSTEM_NOTICE)
      expect(capturedNotices[0]?.payload).toMatchObject({
        kind: 'shutting_down',
        reason: ShutdownReason.SIGNAL,
        exitCode: ExitCode.OK,
      })
      expect(webui?.wsGateway.getStats().currentSeq ?? 0).toBeGreaterThan(seqBeforeNotice)

      const turnOutcome = await turnHandle?.done
      expect(turnOutcome?.finalPhase).toBe(TurnPhase.ABORTED)
      expect(isTurnSettledBeforeCustomDrain).toBe(true)
      expect(inboundReachedCount).toBe(0)

      const noticeIdx = timeline.indexOf('webui:system.notice')
      const adapterStopIdx = timeline.indexOf('adapter:stop')
      const turnAbortIdx = timeline.indexOf('agent:turn-aborted-signal')
      const customDrainIdx = timeline.indexOf('custom:onDrain')
      const businessDisposeIdx = timeline.indexOf('business:dispose')

      expect(noticeIdx).toBeGreaterThanOrEqual(0)
      expect(noticeIdx).toBeLessThan(adapterStopIdx)
      expect(adapterStopIdx).toBeLessThan(turnAbortIdx)
      expect(turnAbortIdx).toBeLessThan(customDrainIdx)
      expect(customDrainIdx).toBeLessThan(businessDisposeIdx)
    } finally {
      if (!runtime.kernel.isShuttingDown()) {
        await runtime.shutdown()
      }
    }

    // Verify L2 controlled reload broadcasts system.notice with kind='restarting' before BUSINESS teardown.
    const reloadTimeline: string[] = []
    const reloadNotices: unknown[] = []
    const reloadExitCode = await runWorkerProcess(
      [
        '--config',
        initResult.configPath,
        '--port',
        String(EPHEMERAL_WEBUI_PORT),
        '--audit-grace-ms',
        String(ZERO_GRACE_MS),
      ],
      {
        cwd: deployDir,
        logDestination: { write(): void {} },
        writeStdout: () => {},
        writeStderr: () => {},
        onRuntimeReady(liveRuntime, triggerControlledReload) {
          const webui = liveRuntime.webui
          if (webui !== undefined) {
            const orig = webui.broadcast.bind(webui)
            vi.spyOn(webui, 'broadcast').mockImplementation((topic, payload) => {
              if (topic === WsTopic.SYSTEM_NOTICE) {
                reloadTimeline.push('webui:system.notice')
                reloadNotices.push(payload)
              }
              return orig(topic, payload)
            })
          }
          const bizSentinel = definePlugin({
            name: 'cli-l2-reload-business-sentinel',
            apply(ctx) {
              ctx.effect(() => () => {
                reloadTimeline.push('business:dispose')
              })
            },
          })
          liveRuntime.kernel.mountRootChild(RootChildGroup.BUSINESS, bizSentinel)
          queueMicrotask(() => {
            void triggerControlledReload('L2 config reload test')
          })
          return undefined
        },
      },
    )

    expect(reloadExitCode).toBe(ExitCode.CONTROLLED_RELOAD)
    expect(reloadNotices).toHaveLength(1)
    expect(reloadNotices[0]).toMatchObject({
      kind: 'restarting',
      reason: ShutdownReason.L2_RESTART,
      exitCode: ExitCode.CONTROLLED_RELOAD,
    })
    expect(reloadTimeline.indexOf('webui:system.notice')).toBeLessThan(
      reloadTimeline.indexOf('business:dispose'),
    )

    // Verify WebuiService.requestL2Restart hook wired by CLI bootstrap triggers controlled reload (exit 51).
    const rpcRestartNotices: unknown[] = []
    let rpcRestartAccepted = false
    const rpcReloadExitCode = await runWorkerProcess(
      [
        '--config',
        initResult.configPath,
        '--port',
        String(EPHEMERAL_WEBUI_PORT),
        '--audit-grace-ms',
        String(ZERO_GRACE_MS),
      ],
      {
        cwd: deployDir,
        logDestination: { write(): void {} },
        writeStdout: () => {},
        writeStderr: () => {},
        onRuntimeReady(liveRuntime) {
          const webui = liveRuntime.webui
          if (webui !== undefined) {
            const orig = webui.broadcast.bind(webui)
            vi.spyOn(webui, 'broadcast').mockImplementation((topic, payload) => {
              if (topic === WsTopic.SYSTEM_NOTICE) {
                rpcRestartNotices.push(payload)
              }
              return orig(topic, payload)
            })
            queueMicrotask(() => {
              void webui.requestL2Restart('webui owner requested L2 restart').then((accepted) => {
                rpcRestartAccepted = accepted
              })
            })
          }
          return undefined
        },
      },
    )

    expect(rpcRestartAccepted).toBe(true)
    expect(rpcReloadExitCode).toBe(ExitCode.CONTROLLED_RELOAD)
    expect(rpcRestartNotices).toHaveLength(1)
    expect(rpcRestartNotices[0]).toMatchObject({
      kind: 'restarting',
      reason: ShutdownReason.L2_RESTART,
      exitCode: ExitCode.CONTROLLED_RELOAD,
    })
  })
})
