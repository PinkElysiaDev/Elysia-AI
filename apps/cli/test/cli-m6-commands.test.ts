import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {
  AgentEventType,
  ContentBlockType,
  createSessionDbHandle,
  EventAppender,
  SandboxBackendId,
  SandboxMode,
} from '@elysia-ai/agent'
import {
  createSqliteConnection,
  DbDialect,
  EventSurface,
  MigrationRunner,
} from '@elysia-ai/database'
import {
  DEV_PROCESS_RESTART_EXIT_CODE,
  DevHmrAction,
  KEY_REDACTED_MARKER,
  VALUE_REDACTED_MARKER,
} from '@elysia-ai/kernel'
import { DEFAULT_WEBUI_AUTH_RELATIVE_PATH, WebuiAuthManager, WebuiRole } from '@elysia-ai/webui'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../src/bin.ts'
import { runConfigValidateCommand } from '../src/commands/config-validate.ts'
import {
  parseDevCommandArgs,
  resolveAffectedEntriesForFiles,
  startDevWorker,
} from '../src/commands/dev.ts'
import { type DoctorReport, DoctorSeverity, runDoctorCommand } from '../src/commands/doctor.ts'
import {
  runExportSessionCommand,
  type SessionExportEventLine,
  type SessionExportMetaLine,
} from '../src/commands/export-session.ts'
import { runInitCommand } from '../src/commands/init.ts'
import { startWebControlPlane } from '../src/commands/web.ts'
import { ExitCode } from '../src/exit-codes.ts'

const TEMP_DIR_PREFIX = 'elysia-cli-m6-'
const EPHEMERAL_PORT = 0
const ZERO_GRACE_MS = 0
const HTTP_STATUS_OK = 200
const EXPORT_EVENT_COUNT = 25
const SMALL_EXPORT_BATCH_SIZE = 4
const TEST_ADMIN_SECRET = 'sk-elysia-export-secret-998877'
const TEST_BEARER_SECRET = 'eyJhbGciOiJIUzI1NiJ9.sessionleak'
const TEST_DB_URL_WITH_PASS = 'postgres://bot:secretpass456@db.local/prod'
const LOW_NODE_VERSION = '22.12.0'
const CURRENT_NODE_VERSION = '24.18.0'
const JSON_INDENT_SPACES = 2
const POSIX_LOOSE_MODE = 0o644
const POSIX_OWNER_ONLY_MODE = 0o600
const POSIX_MODE_MASK = 0o777
const WINDOWS_PLATFORM = 'win32'

interface CapturedOutput {
  readonly stdout: string[]
  readonly stderr: string[]
  readonly writeStdout: (line: string) => void
  readonly writeStderr: (line: string) => void
}

const createdTempDirs: string[] = []
const activeServers: net.Server[] = []

afterEach(async () => {
  for (const server of activeServers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  for (const dirPath of createdTempDirs.splice(0)) {
    await fs.rm(dirPath, { recursive: true, force: true })
  }
})

async function createTempDir(prefix: string = TEMP_DIR_PREFIX): Promise<string> {
  const dirPath = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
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

async function occupyEphemeralLoopbackPort(): Promise<number> {
  const server = net.createServer()
  activeServers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(EPHEMERAL_PORT, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to obtain ephemeral TCP port')
  }
  return address.port
}

async function initMigratedWorkspace(dirName: string): Promise<{
  readonly deployDir: string
  readonly configPath: string
  readonly secretsPath: string
  readonly dbPath: string
}> {
  const tempRoot = await createTempDir()
  const deployDir = path.join(tempRoot, dirName)
  const initResult = await runInitCommand({
    targetDir: deployDir,
    writeStdout: () => {},
    writeStderr: () => {},
  })
  expect(initResult.exitCode).toBe(ExitCode.OK)

  const dbPath = path.join(deployDir, 'data', 'elysia.db')
  const conn = createSqliteConnection({ filename: dbPath })
  try {
    const runner = new MigrationRunner({
      db: conn.kysely,
      dialect: DbDialect.SQLITE,
      sqliteDb: conn.raw,
    })
    await runner.migrateToLatest()
  } finally {
    await conn.close()
  }

  return {
    deployDir,
    configPath: initResult.configPath,
    secretsPath: initResult.secretsPath,
    dbPath,
  }
}

describe('elysia dev & DevWatcher Command Integration', () => {
  it('parses dev flags, maps changed plugin files to entries, and escalates core changes to exit 51', async () => {
    const parsed = parseDevCommandArgs([
      '--config',
      'custom.json',
      '--watch',
      'plugins',
      '--port',
      String(EPHEMERAL_PORT),
      '--no-supervisor',
    ])
    expect(parsed.watchDirs).toEqual(['plugins'])
    expect(parsed.isSupervisorDisabled).toBe(true)
    expect(parsed.workerArgs).toContain('--config')

    const matchedIds = resolveAffectedEntriesForFiles(
      [
        {
          id: 'tools-core',
          plugin: '@elysia-ai/tools-core',
          enabled: true,
          required: false,
          config: {},
        },
      ],
      ['plugins/tools-core/src/time.ts', 'docs/readme.md'],
    )
    expect(matchedIds).toEqual(['tools-core'])

    const workspace = await initMigratedWorkspace('dev-worker')
    const restartDecisions: number[] = []
    const devHandle = await startDevWorker({
      configPath: workspace.configPath,
      webuiPort: EPHEMERAL_PORT,
      auditGraceMs: ZERO_GRACE_MS,
      logDestination: { write(): void {} },
      devWatcherOptions: {
        nodeEnv: 'development',
        watchRoots: [],
        onRestartRequested: (decision) => {
          if (decision.exitCode !== undefined) {
            restartDecisions.push(decision.exitCode)
          }
        },
      },
    })

    try {
      const decision = await devHandle.devWatcher.watcher.handleChangedFiles([
        'packages/kernel/src/index.ts',
      ])
      expect(decision.action).toBe(DevHmrAction.PROCESS_RESTART)
      expect(decision.exitCode).toBe(DEV_PROCESS_RESTART_EXIT_CODE)
      expect(restartDecisions).toEqual([DEV_PROCESS_RESTART_EXIT_CODE])
    } finally {
      await devHandle.shutdown()
    }
  })
})

describe('elysia web Subcommands & Ephemeral Port Control Plane', () => {
  it('starts WebUI control plane on --port 0 and handles url, auth-reset, and token-create', async () => {
    const workspace = await initMigratedWorkspace('web-ops')

    const handle = await startWebControlPlane({
      configPath: workspace.configPath,
      port: EPHEMERAL_PORT,
      auditGraceMs: ZERO_GRACE_MS,
      logDestination: { write(): void {} },
    })
    try {
      expect(handle.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      const healthResp = await fetch(`${handle.url}/healthz`)
      expect(healthResp.status).toBe(HTTP_STATUS_OK)
    } finally {
      await handle.shutdown()
    }

    const urlOutput = createOutputCapture()
    expect(
      await runCli(['web', 'url', '--config', workspace.configPath], {
        cwd: workspace.deployDir,
        ...urlOutput,
      }),
    ).toBe(ExitCode.OK)
    expect(urlOutput.stdout[0]).toBe('http://127.0.0.1:5140')

    const resetOutput = createOutputCapture()
    expect(
      await runCli(
        [
          'web',
          'auth-reset',
          '--config',
          workspace.configPath,
          '--username',
          'root',
          '--password',
          'StrongPass!2026',
        ],
        { cwd: workspace.deployDir, ...resetOutput },
      ),
    ).toBe(ExitCode.OK)
    expect(resetOutput.stdout[0]).toContain('root')

    const tokenOutput = createOutputCapture()
    expect(
      await runCli(
        [
          'web',
          'token-create',
          '--config',
          workspace.configPath,
          '--name',
          'ci-probe',
          '--role',
          'observer',
        ],
        { cwd: workspace.deployDir, ...tokenOutput },
      ),
    ).toBe(ExitCode.OK)
    const tokenMatch = /ely_[A-Za-z0-9_-]+/.exec(tokenOutput.stdout.join('\n'))
    expect(tokenMatch?.[0]).toBeDefined()

    const authManager = new WebuiAuthManager({
      authFilePath: path.join(workspace.deployDir, DEFAULT_WEBUI_AUTH_RELATIVE_PATH),
    })
    await authManager.loadOrInitialize()
    const principal = await authManager.authenticateRequest({
      authorization: `Bearer ${tokenMatch?.[0] ?? ''}`,
    })
    expect(principal?.role).toBe(WebuiRole.OBSERVER)

    const invalidRoleOutput = createOutputCapture()
    expect(
      await runCli(
        ['web', 'token-create', '--config', workspace.configPath, '--role', 'superadmin'],
        { cwd: workspace.deployDir, ...invalidRoleOutput },
      ),
    ).toBe(ExitCode.FATAL_STARTUP)
    expect(invalidRoleOutput.stderr[0]).toContain('无效的 --role')
  })
})

describe('elysia doctor Offline & Online Diagnostics', () => {
  it('passes with exit code 0 on a healthy migrated deployment and outputs machine-readable JSON', async () => {
    const workspace = await initMigratedWorkspace('doctor-healthy')
    const freePort = await occupyEphemeralLoopbackPort()
    // Release the port immediately so doctor sees an available port.
    const occupiedServer = activeServers.pop()
    await new Promise<void>((resolve) => occupiedServer?.close(() => resolve()))

    const rawConfig = await fs.readFile(workspace.configPath, 'utf8')
    await fs.writeFile(
      workspace.configPath,
      rawConfig.replace('"port": 5140', `"port": ${String(freePort)}`),
      'utf8',
    )

    const output = createOutputCapture()
    const result = await runDoctorCommand({
      configPath: workspace.configPath,
      isJsonOutput: true,
      nodeVersion: CURRENT_NODE_VERSION,
      ...output,
    })

    expect(result.exitCode).toBe(ExitCode.OK)
    expect(result.report.ok).toBe(true)
    const parsedJson = JSON.parse(output.stdout[0] ?? '{}') as DoctorReport
    expect(parsedJson.ok).toBe(true)
    const sandboxItem = parsedJson.items.find((item) => item.id === 'host-sandbox')
    expect(sandboxItem).toBeDefined()
    expect(sandboxItem?.detail).toContain('backend=')
    expect([DoctorSeverity.PASS, DoctorSeverity.WARN]).toContain(sandboxItem?.severity)
    const capabilityItem = parsedJson.items.find((item) => item.id === 'capability-consistency')
    expect(capabilityItem).toBeDefined()
    expect(capabilityItem?.severity).toBe(DoctorSeverity.PASS)
    expect(
      parsedJson.items
        .filter((item) => item.id !== 'host-sandbox')
        .every((item) => item.severity === DoctorSeverity.PASS),
    ).toBe(true)

    // Verify bare CLI dispatch `runCli(['doctor', ...])` wires capability-consistency by default.
    const cliOut = createOutputCapture()
    const cliCode = await runCli(['doctor', '--config', workspace.configPath, '--json'], {
      cwd: workspace.deployDir,
      ...cliOut,
    })
    expect(cliCode).toBe(ExitCode.OK)
    const cliReport = JSON.parse(cliOut.stdout[0] ?? '{}') as DoctorReport
    expect(cliReport.items.find((item) => item.id === 'capability-consistency')?.severity).toBe(
      DoctorSeverity.PASS,
    )
  })

  it('reports host sandbox availability and kernel isolation level in doctor output', async () => {
    const workspace = await initMigratedWorkspace('doctor-sandbox-probe')
    const rawConfig = await fs.readFile(workspace.configPath, 'utf8')
    await fs.writeFile(
      workspace.configPath,
      rawConfig.replace(
        '"id": "webui",\n      "plugin": "@elysia-ai/plugin-webui",\n      "enabled": true',
        '"id": "webui",\n      "plugin": "@elysia-ai/plugin-webui",\n      "enabled": false',
      ),
      'utf8',
    )

    // 1) Kernel-isolated backend (e.g. linux-bwrap) -> PASS.
    const kernelResult = await runDoctorCommand({
      configPath: workspace.configPath,
      isJsonOutput: true,
      nodeVersion: CURRENT_NODE_VERSION,
      probeSandbox: async () => ({
        backend: null,
        probe: {
          backendId: SandboxBackendId.LINUX_BWRAP,
          platform: 'linux',
          isAvailable: true,
          hasKernelIsolation: true,
          supportedModes: [SandboxMode.OFF, SandboxMode.READ_ONLY, SandboxMode.WORKSPACE_WRITE],
          limitations: [],
        },
      }),
      writeStdout: () => {},
    })
    const kernelItem = kernelResult.report.items.find((item) => item.id === 'host-sandbox')
    expect(kernelItem?.severity).toBe(DoctorSeverity.PASS)
    expect(kernelItem?.detail).toContain('linux-bwrap')
    expect(kernelItem?.detail).toContain('内核级隔离')

    // 2) Non-kernel guard backend (e.g. windows-guard) -> WARN with non-kernel explanation.
    const winResult = await runDoctorCommand({
      configPath: workspace.configPath,
      isJsonOutput: true,
      nodeVersion: CURRENT_NODE_VERSION,
      platform: WINDOWS_PLATFORM,
      writeStdout: () => {},
    })
    const winItem = winResult.report.items.find((item) => item.id === 'host-sandbox')
    expect(winResult.exitCode).toBe(ExitCode.OK)
    expect(winItem?.severity).toBe(DoctorSeverity.WARN)
    expect(winItem?.detail).toContain('windows-guard')
    expect(winItem?.detail).toContain('无内核隔离')
    expect(winItem?.suggestion).toContain('人工审批')

    // 3) Unavailable sandbox when sandbox mode is active -> FAIL (exit 1); when off -> WARN (exit 0).
    const unavailableProbe = async () => ({
      backend: null,
      probe: {
        backendId: SandboxBackendId.LINUX_BWRAP,
        platform: 'linux' as const,
        isAvailable: false,
        hasKernelIsolation: false,
        supportedModes: [],
        limitations: [],
        reason: 'unprivileged userns disabled',
      },
    })
    const unavailOff = await runDoctorCommand({
      configPath: workspace.configPath,
      isJsonOutput: true,
      nodeVersion: CURRENT_NODE_VERSION,
      probeSandbox: unavailableProbe,
      writeStdout: () => {},
    })
    expect(unavailOff.exitCode).toBe(ExitCode.OK)
    const unavailOffItem = unavailOff.report.items.find((item) => item.id === 'host-sandbox')
    expect(unavailOffItem?.severity).toBe(DoctorSeverity.WARN)
    expect(unavailOffItem?.detail).toContain('unprivileged userns disabled')

    const activeSandboxConfigPath = path.join(workspace.deployDir, 'elysia-sandbox.config.json')
    await fs.writeFile(
      activeSandboxConfigPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          database: { dialect: 'sqlite', url: 'file:./data/elysia.db' },
          webui: { enabled: false },
          agent: { toolsSecurity: { sandbox: { mode: 'read-only' } } },
        },
        null,
        JSON_INDENT_SPACES,
      ),
      'utf8',
    )
    const unavailRequired = await runDoctorCommand({
      configPath: activeSandboxConfigPath,
      isJsonOutput: true,
      nodeVersion: CURRENT_NODE_VERSION,
      probeSandbox: unavailableProbe,
      writeStdout: () => {},
    })
    expect(unavailRequired.exitCode).toBe(ExitCode.FATAL_STARTUP)
    const unavailRequiredItem = unavailRequired.report.items.find(
      (item) => item.id === 'host-sandbox',
    )
    expect(unavailRequiredItem?.severity).toBe(DoctorSeverity.FAIL)
  })

  it('reports fail items and exits 1 on low Node version, plaintext secrets, port conflict, and corrupt SQLite', async () => {
    const tempRoot = await createTempDir()
    const deployDir = path.join(tempRoot, 'doctor-broken')
    await fs.mkdir(path.join(deployDir, 'data'), { recursive: true })

    const busyPort = await occupyEphemeralLoopbackPort()
    const configPath = path.join(deployDir, 'elysia.config.json')
    const corruptDbPath = path.join(deployDir, 'data', 'elysia.db')
    await fs.writeFile(corruptDbPath, 'NOT A VALID SQLITE FILE', 'utf8')
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          runtime: { strictSecrets: true },
          database: { dialect: 'sqlite', url: 'file:./data/elysia.db' },
          webui: {
            enabled: true,
            host: '127.0.0.1',
            port: busyPort,
            auth: { adminToken: 'raw-plaintext-secret-999' },
          },
        },
        null,
        JSON_INDENT_SPACES,
      ),
      'utf8',
    )

    const output = createOutputCapture()
    const result = await runDoctorCommand({
      configPath,
      isJsonOutput: true,
      nodeVersion: LOW_NODE_VERSION,
      ...output,
    })

    expect(result.exitCode).toBe(ExitCode.FATAL_STARTUP)
    expect(result.report.ok).toBe(false)
    const itemById = new Map(result.report.items.map((item) => [item.id, item]))
    expect(itemById.get('node-runtime')?.severity).toBe(DoctorSeverity.FAIL)
    expect(itemById.get('config-validation')?.severity).toBe(DoctorSeverity.FAIL)
    expect(itemById.get('webui-port')?.severity).toBe(DoctorSeverity.FAIL)
    expect(itemById.get('database-health')?.severity).toBe(DoctorSeverity.FAIL)

    if (process.platform !== WINDOWS_PLATFORM) {
      const secretsPath = path.join(deployDir, 'data', 'secrets.json')
      await fs.writeFile(secretsPath, '{"version":1,"secrets":{}}\n', 'utf8')
      await fs.chmod(secretsPath, POSIX_LOOSE_MODE)
      const permWarnResult = await runDoctorCommand({
        configPath,
        secretsPath,
        nodeVersion: CURRENT_NODE_VERSION,
        writeStdout: () => {},
      })
      expect(
        permWarnResult.report.items.find((item) => item.id === 'secret-permissions')?.severity,
      ).toBe(DoctorSeverity.WARN)

      await runDoctorCommand({
        configPath,
        secretsPath,
        shouldFixPerms: true,
        nodeVersion: CURRENT_NODE_VERSION,
        writeStdout: () => {},
      })
      const fixedStats = await fs.stat(secretsPath)
      expect(fixedStats.mode & POSIX_MODE_MASK).toBe(POSIX_OWNER_ONLY_MODE)
    }

    const cliOutput = createOutputCapture()
    expect(await runCli(['doctor', '--config', configPath], { ...cliOutput })).toBe(
      ExitCode.FATAL_STARTUP,
    )
    expect(cliOutput.stdout[0]).toContain('Elysia-AI Doctor')
  })

  it('auto-detects postgres:// URLs even with default dialect and never leaks database passwords in doctor or export-session output', async () => {
    const tempRoot = await createTempDir()
    const deployDir = path.join(tempRoot, 'pg-redact-check')
    await fs.mkdir(path.join(deployDir, 'data'), { recursive: true })

    const pgPassword = 'DoctorPgSecretPass2026!'
    const atPassword = 'p@ssDoctorSecret99'
    const mysqlPassword = 'MysqlSecret99'
    const configPath = path.join(deployDir, 'elysia.config.json')

    // Case 1: Valid postgres:// URL with default dialect omitted (defaults to 'sqlite').
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          database: { url: `postgres://admin:${pgPassword}@db.internal:5432/elysia` },
          webui: { enabled: false },
        },
        null,
        JSON_INDENT_SPACES,
      ),
      'utf8',
    )

    const doctorOutput = createOutputCapture()
    const doctorResult = await runDoctorCommand({
      configPath,
      isJsonOutput: true,
      nodeVersion: CURRENT_NODE_VERSION,
      ...doctorOutput,
    })
    expect(doctorResult.exitCode).toBe(ExitCode.OK)
    const dbCheck = doctorResult.report.items.find((item) => item.id === 'database-health')
    expect(dbCheck?.severity).toBe(DoctorSeverity.PASS)
    expect(dbCheck?.detail).toContain('PostgreSQL')
    expect(doctorOutput.stdout.join('\n')).not.toContain(pgPassword)
    expect(doctorOutput.stderr.join('\n')).not.toContain(pgPassword)

    // Case 2: export-session against postgres:// (with default dialect) fails cleanly without leaking password.
    const exportPgOutput = createOutputCapture()
    const exportPgResult = await runExportSessionCommand({
      sessionId: 'sess-pg-1',
      configPath,
      ...exportPgOutput,
    })
    expect(exportPgResult.exitCode).toBe(ExitCode.FATAL_STARTUP)
    expect(exportPgOutput.stderr.join('\n')).toContain('PostgreSQL')
    expect(exportPgOutput.stdout.join('\n')).not.toContain(pgPassword)
    expect(exportPgOutput.stderr.join('\n')).not.toContain(pgPassword)

    // Case 3: Malformed postgres:// URL containing '@' inside password never leaks password.
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          database: { url: `postgres://admin:${atPassword}@bad host/elysia` },
          webui: { enabled: false },
        },
        null,
        JSON_INDENT_SPACES,
      ),
      'utf8',
    )
    const malformedOutput = createOutputCapture()
    const malformedResult = await runDoctorCommand({
      configPath,
      isJsonOutput: true,
      nodeVersion: CURRENT_NODE_VERSION,
      ...malformedOutput,
    })
    expect(malformedResult.exitCode).toBe(ExitCode.FATAL_STARTUP)
    expect(malformedOutput.stdout.join('\n')).not.toContain(atPassword)
    expect(malformedOutput.stdout.join('\n')).not.toContain('ssDoctorSecret99')

    // Case 4: Unsupported protocol URL (mysql://) fails cleanly without leaking password.
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          database: { url: `mysql://root:${mysqlPassword}@db.internal:3306/elysia` },
          webui: { enabled: false },
        },
        null,
        JSON_INDENT_SPACES,
      ),
      'utf8',
    )
    const unknownProtoOutput = createOutputCapture()
    const unknownProtoResult = await runDoctorCommand({
      configPath,
      isJsonOutput: true,
      nodeVersion: CURRENT_NODE_VERSION,
      ...unknownProtoOutput,
    })
    expect(unknownProtoResult.exitCode).toBe(ExitCode.FATAL_STARTUP)
    expect(unknownProtoOutput.stdout.join('\n')).not.toContain(mysqlPassword)
  })
})

describe('elysia export-session Cursor Streaming & Full Secret Redaction', () => {
  it('streams paginated redacted JSONL to an atomic output file and stdout with zero plaintext secret leakage', async () => {
    const workspace = await initMigratedWorkspace('export-session')
    const secretsFile = JSON.parse(await fs.readFile(workspace.secretsPath, 'utf8')) as {
      readonly version: number
      readonly secrets: Record<string, string>
    }
    secretsFile.secrets['llm.provider_key'] = TEST_ADMIN_SECRET
    await fs.writeFile(
      workspace.secretsPath,
      `${JSON.stringify(secretsFile, null, JSON_INDENT_SPACES)}\n`,
      'utf8',
    )

    const conn = createSqliteConnection({ filename: workspace.dbPath })
    let sessionId = ''
    try {
      const appender = new EventAppender({ db: createSessionDbHandle(conn.kysely) })
      const session = await appender.createSession({
        conversationKey: 'onebot:bot1:group:123456',
        platform: 'onebot',
        botId: 'bot1',
        channelId: 'group:123456',
        modelId: 'mock/model-1',
      })
      sessionId = session.id

      for (let index = 1; index <= EXPORT_EVENT_COUNT; index += 1) {
        const isSecretRow = index === 7
        await appender.append({
          sessionId,
          turnId: `turn-${String(index)}`,
          type: isSecretRow ? AgentEventType.TOOL_RESULT : AgentEventType.USER_MESSAGE,
          surface: EventSurface.APPEND,
          payload: isSecretRow
            ? {
                apiKey: 'unregistered-inline-api-key',
                headers: { authorization: `Bearer ${TEST_BEARER_SECRET}` },
                content: [
                  {
                    type: ContentBlockType.TEXT,
                    text: `leaked ${TEST_ADMIN_SECRET} and ${TEST_DB_URL_WITH_PASS}`,
                  },
                ],
              }
            : { text: `message #${String(index)}` },
        })
      }
      await appender.flushAndClose()
    } finally {
      await conn.close()
    }

    const outFilePath = path.join(workspace.deployDir, 'exports', 'session.jsonl')
    const fileOutput = createOutputCapture()
    const cliCode = await runCli(
      [
        'export-session',
        sessionId,
        '--config',
        workspace.configPath,
        '--out',
        outFilePath,
        '--batch-size',
        String(SMALL_EXPORT_BATCH_SIZE),
      ],
      { cwd: workspace.deployDir, ...fileOutput },
    )
    expect(cliCode).toBe(ExitCode.OK)

    const rawFile = await fs.readFile(outFilePath, 'utf8')
    const lines = rawFile.trim().split('\n')
    expect(lines).toHaveLength(EXPORT_EVENT_COUNT + 1)

    for (const secretLiteral of [
      TEST_ADMIN_SECRET,
      TEST_BEARER_SECRET,
      'unregistered-inline-api-key',
      'secretpass456',
    ]) {
      expect(rawFile).not.toContain(secretLiteral)
    }

    const metaHeader = JSON.parse(lines[0] ?? '{}') as SessionExportMetaLine
    expect(metaHeader._meta).toBe(true)
    expect(metaHeader.schemaVersion).toBe(1)
    expect(metaHeader.sessionId).toBe(sessionId)
    expect(metaHeader.lastSeq).toBe(EXPORT_EVENT_COUNT)

    const exportedEvents = lines.slice(1).map((line) => JSON.parse(line) as SessionExportEventLine)
    expect(exportedEvents.map((event) => event.seq)).toEqual(
      Array.from({ length: EXPORT_EVENT_COUNT }, (_, idx) => idx + 1),
    )

    const redactedSecretEvent = exportedEvents[6]
    expect(redactedSecretEvent?.payload.apiKey).toBe(KEY_REDACTED_MARKER)
    expect(JSON.stringify(redactedSecretEvent?.payload)).toContain(VALUE_REDACTED_MARKER)

    // No stray .tmp files left in export directory after atomic rename.
    const exportDirFiles = await fs.readdir(path.dirname(outFilePath))
    expect(exportDirFiles).toEqual(['session.jsonl'])

    // Stdout mode emits pure redacted JSONL directly.
    const stdoutCapture = createOutputCapture()
    const stdoutResult = await runExportSessionCommand({
      sessionId,
      configPath: workspace.configPath,
      batchSize: SMALL_EXPORT_BATCH_SIZE,
      ...stdoutCapture,
    })
    expect(stdoutResult.exitCode).toBe(ExitCode.OK)
    expect(stdoutResult.outputPath).toBeNull()
    expect(stdoutResult.eventCount).toBe(EXPORT_EVENT_COUNT)
    expect(stdoutCapture.stdout).toHaveLength(EXPORT_EVENT_COUNT + 1)
    expect(stdoutCapture.stdout.join('\n')).not.toContain(TEST_ADMIN_SECRET)

    // Missing session ID fails deterministically with exit code 1.
    const missingOutput = createOutputCapture()
    const missingResult = await runExportSessionCommand({
      sessionId: 'nonexistent-session-id',
      configPath: workspace.configPath,
      ...missingOutput,
    })
    expect(missingResult.exitCode).toBe(ExitCode.FATAL_STARTUP)
    expect(missingOutput.stderr[0]).toContain('找不到会话')
  })

  it('keeps doctor side-effect-free on missing data/, reports disk-and-spills & EISDIR hints, and bundles standalone init schema', async () => {
    const emptyDir = await createTempDir('doctor-readonly-probe-')
    const missingDataPath = path.join(emptyDir, 'data')

    // 1. Running doctor against a directory without data/ must NOT create data/ and must include disk-and-spills
    const readOnlyDoctor = await runDoctorCommand({
      configPath: path.join(emptyDir, 'elysia.config.json'),
      isJsonOutput: true,
      nodeVersion: CURRENT_NODE_VERSION,
      ...createOutputCapture(),
    })
    await expect(fs.access(missingDataPath)).rejects.toThrow()
    expect(readOnlyDoctor.report.items.find((i) => i.id === 'data-dir-access')?.severity).toBe(
      DoctorSeverity.PASS,
    )
    expect(readOnlyDoctor.report.items.find((i) => i.id === 'disk-and-spills')?.severity).toBe(
      DoctorSeverity.PASS,
    )

    // 2. Passing a directory path to doctor & config validate produces explicit EISDIR hint
    const dirDoctor = await runDoctorCommand({
      configPath: emptyDir,
      isJsonOutput: true,
      nodeVersion: CURRENT_NODE_VERSION,
      ...createOutputCapture(),
    })
    expect(dirDoctor.report.items.find((i) => i.id === 'config-validation')?.detail).toContain(
      '目录而非配置文件',
    )
    const dirValidate = await runConfigValidateCommand({
      configPath: emptyDir,
      ...createOutputCapture(),
    })
    expect(dirValidate.exitCode).toBe(ExitCode.FATAL_STARTUP)
    expect(dirValidate.issues[0]?.message).toContain('目录而非配置文件')

    // 3. Standalone elysia init copies bundled JSON Schema to .elysia/elysia.config.schema.json
    const standaloneDir = await createTempDir('init-standalone-schema-')
    const initRes = await runInitCommand({ targetDir: standaloneDir, ...createOutputCapture() })
    expect(initRes.exitCode).toBe(ExitCode.OK)
    expect(initRes.createdPaths).toContain('.elysia/elysia.config.schema.json')
    const copiedSchema = await fs.readFile(
      path.join(standaloneDir, '.elysia', 'elysia.config.schema.json'),
      'utf8',
    )
    expect(copiedSchema).toContain('"schemaVersion"')
    const generatedConfig = await fs.readFile(initRes.configPath, 'utf8')
    expect(generatedConfig).toContain('"$schema": "./.elysia/elysia.config.schema.json"')
  })

  it('lists and retries persisted identity merge rebind failures via elysia identity rebind-failures (R4-N12)', async () => {
    const workspace = await initMigratedWorkspace('identity-rebind-cli')

    const listCapture = createOutputCapture()
    const listExit = await runCli(
      ['identity', 'rebind-failures', '--config', workspace.configPath, '--json'],
      { cwd: workspace.deployDir, ...listCapture },
    )
    expect(listCapture.stderr).toEqual([])
    expect(listExit).toBe(ExitCode.OK)
    const parsedList = JSON.parse(listCapture.stdout.join('\n')) as {
      readonly pendingFailures: readonly unknown[]
    }
    expect(parsedList.pendingFailures).toEqual([])

    const replayCapture = createOutputCapture()
    const replayExit = await runCli(
      [
        'identity',
        'rebind-failures',
        '--config',
        workspace.configPath,
        '--from',
        'usr_old_cli',
        '--to',
        'usr_new_cli',
        '--json',
      ],
      { cwd: workspace.deployDir, ...replayCapture },
    )
    expect(replayExit).toBe(ExitCode.OK)
    const parsedReplay = JSON.parse(replayCapture.stdout.join('\n')) as {
      readonly directReplay: { readonly rebindFailures: readonly unknown[] }
    }
    expect(parsedReplay.directReplay.rebindFailures).toEqual([])

    // R6-N5: Enforce strict mutual exclusion on CLI flags.
    const conflictCapture = createOutputCapture()
    const conflictExit = await runCli(
      [
        'identity',
        'rebind-failures',
        '--config',
        workspace.configPath,
        '--retry',
        '--from',
        'usr_a',
        '--to',
        'usr_b',
      ],
      { cwd: workspace.deployDir, ...conflictCapture },
    )
    expect(conflictExit).toBe(ExitCode.FATAL_STARTUP)
    expect(conflictCapture.stderr.join('\n')).toContain('互斥')

    const orphanIdCapture = createOutputCapture()
    const orphanIdExit = await runCli(
      ['identity', 'rebind-failures', '--config', workspace.configPath, '--id', 'rebind:abc'],
      { cwd: workspace.deployDir, ...orphanIdCapture },
    )
    expect(orphanIdExit).toBe(ExitCode.FATAL_STARTUP)
    expect(orphanIdCapture.stderr.join('\n')).toContain('--retry')

    // Seed an unresolved external-plugin rebind failure in identity_rebind_failures with an inline Bearer leak.
    const conn = createSqliteConnection({ filename: workspace.dbPath })
    try {
      await conn.kysely
        .insertInto('identity_rebind_failures')
        .values({
          id: 'rebind:plugin-mem-1',
          listener_name: 'plugin-memory',
          from_platform: 'bililive',
          to_platform: 'bililive-open',
          merged_pairs_json: JSON.stringify([
            { fromUserId: 'usr_legacy_1', toUserId: 'usr_target_1', platformUid: 'open_1' },
          ]),
          pairs_fingerprint: 'fp-cli-test-1',
          status: 'pending',
          retry_count: 0,
          last_error: 'transient failure with Bearer secretCliToken999888777',
          created_at: 1_765_000_000_000,
          updated_at: 1_765_000_000_000,
          resolved_at: null,
        })
        .execute()
    } finally {
      await conn.close()
    }

    // Read-only list mode reads identity_rebind_failures directly and scrubs credentials.
    const readonlyListCapture = createOutputCapture()
    const readonlyListExit = await runCli(
      ['identity', 'rebind-failures', '--config', workspace.configPath, '--json'],
      { cwd: workspace.deployDir, ...readonlyListCapture },
    )
    expect(readonlyListExit).toBe(ExitCode.OK)
    const listedAfterSeed = JSON.parse(readonlyListCapture.stdout.join('\n')) as {
      readonly pendingFailures: readonly {
        readonly id: string
        readonly listenerName: string
        readonly errorMessage: string
      }[]
    }
    expect(listedAfterSeed.pendingFailures).toHaveLength(1)
    expect(listedAfterSeed.pendingFailures[0]?.id).toBe('rebind:plugin-mem-1')
    expect(listedAfterSeed.pendingFailures[0]?.errorMessage).not.toContain(
      'secretCliToken999888777',
    )
    expect(listedAfterSeed.pendingFailures[0]?.errorMessage).toContain('Bearer ***')

    // Offline CLI --retry fails closed when plugin-memory is not loaded (does NOT mark resolved!).
    const retryMissingCapture = createOutputCapture()
    const retryMissingExit = await runCli(
      ['identity', 'rebind-failures', '--config', workspace.configPath, '--retry', '--json'],
      { cwd: workspace.deployDir, ...retryMissingCapture },
    )
    expect(retryMissingExit).toBe(ExitCode.FATAL_STARTUP)
    const parsedRetryMissing = JSON.parse(retryMissingCapture.stdout.join('\n')) as {
      readonly retryResult: {
        readonly resolvedIds: readonly string[]
        readonly skippedMissingListenerIds: readonly string[]
      }
      readonly pendingFailures: readonly unknown[]
    }
    expect(parsedRetryMissing.retryResult.resolvedIds).toEqual([])
    expect(parsedRetryMissing.retryResult.skippedMissingListenerIds).toEqual([
      'rebind:plugin-mem-1',
    ])
    expect(parsedRetryMissing.pendingFailures).toHaveLength(1)

    // R6-N6: doctor reads identity_rebind_failures and clarifies core-only tool capability check.
    const doctorResult = await runDoctorCommand({
      configPath: workspace.configPath,
      isJsonOutput: true,
      nodeVersion: CURRENT_NODE_VERSION,
      ...createOutputCapture(),
    })
    const rebindCheck = doctorResult.report.items.find((i) => i.id === 'identity-rebind-failures')
    expect(rebindCheck?.severity).toBe(DoctorSeverity.WARN)
    expect(rebindCheck?.suggestion).toContain('identity/retryRebindFailures')
    const capCheck = doctorResult.report.items.find((i) => i.id === 'capability-consistency')
    expect(capCheck?.detail).toContain('核心内置工具')
  })
})
