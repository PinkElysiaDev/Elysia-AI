import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import {
  ApprovalStatus,
  createSqliteConnection,
  DbDialect,
  MigrationRunner,
  SQLITE_MEMORY_PATH,
  type SqliteConnectionHandle,
} from '@elysia-ai/database'
import { createKernel, type KernelHandle, LogLevel, ShutdownReason } from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AgentEventName,
  ContentBlockType,
  createSessionDbHandle,
  createToolRegistry,
  EventAppender,
  type PrincipalRef,
  ToolApprovalPolicy,
  ToolErrorCode,
  ToolGuardAction,
  ToolRiskLevel,
} from '../src/index.ts'
import { type ApprovalBroker, createApprovalBroker } from '../src/tools/approvals.ts'
import {
  createFiveGateToolPipeline,
  type FiveGateStepOptions,
  type FiveGateToolPipeline,
  type FiveGateToolPipelineOptions,
} from '../src/tools/pipeline.ts'
import {
  assertWindowsCommandAllowed,
  buildBwrapArgs,
  buildSanitizedSandboxEnv,
  buildSeatbeltProfile,
  createSandboxBackend,
  DEFAULT_SANDBOX_DENIED_PATHS,
  DisabledSandboxBackend,
  escapeSeatbeltString,
  LinuxBwrapSandboxBackend,
  MacosSeatbeltSandboxBackend,
  normalizeWindowsCommandName,
  probeHostSandbox,
  probeSandboxBinary,
  resolveValidatedSandboxPaths,
  type SandboxBackend,
  SandboxBackendId,
  SandboxErrorCode,
  type SandboxFsAdapter,
  SandboxMode,
  SandboxProcessTracker,
  type SandboxSpawnFn,
  type SandboxSpawnOptions,
  WindowsGuardSandboxBackend,
} from '../src/tools/sandbox/index.ts'

const MODEL_ID = 'mock/sandbox-v1'
const TURN_ID = '0196f8a2-7c12-7000-8000-000000009001'
const STEP_ID = '0196f8a2-7c14-7000-8000-000000009002'
const CLEAN_EXIT_CODE = 0
const SHORT_APPROVAL_TIMEOUT_MS = 40
const SHORT_KILL_GRACE_MS = 50
const TINY_MAX_OUTPUT_BYTES = 16
const ESCAPE_STEP_CHARS = 2
const BWRAP_TRAILING_COMMAND_SLICE = -3
const EXPECTED_TWO_SPAWNS = 2
const VIRTUAL_POSIX_WORKSPACE = '/srv/elysia/workspace'
const VIRTUAL_POSIX_SUBDIR = '/srv/elysia/workspace/src'
const VIRTUAL_POSIX_OUTSIDE = '/etc/shadow-dir'
const VIRTUAL_WIN_WORKSPACE = 'C:\\elysia\\workspace'
const VIRTUAL_WIN_OUTSIDE = 'C:\\secret-host'
const SECRET_API_KEY = 'sk-test-top-secret-key-999999'
const SECRET_DB_URL = 'postgres://admin:supersecret@db.internal:5432/prod'
const TEMP_PREFIX = 'elysia-sandbox-test-'
const WINDOWS_PLATFORM = 'win32'
const NONEXISTENT_PROBE_BINARY = '__elysia_nonexistent_sandbox_binary__'
const SEATBELT_EXPECTED_TOP_HEADS: readonly string[] = Object.freeze([
  'version',
  'deny',
  'allow',
  'allow',
  'allow',
  'allow',
  'allow',
  'allow',
  'allow',
  'deny',
  'deny',
  'deny',
])

const WINDOWS_BLOCKED_READONLY_CASES = [
  { command: 'del', args: ['file.txt'] },
  { command: 'cmd.exe', args: ['/c', 'echo hi > out.txt'] },
  { command: 'powershell.exe', args: ['-Command', 'Remove-Item a'] },
  { command: 'git', args: ['commit', '-m', 'msg'] },
  { command: 'git', args: ['-C', '.', 'push'] },
  { command: 'git', args: ['-c', 'core.fsmonitor=evil', 'reset', '--hard'] },
  { command: 'git', args: ['-c', 'core.fsmonitor=evil', 'status'] },
  { command: 'git', args: ['--git-dir=.git', 'push', 'origin', 'main'] },
  { command: 'npm', args: ['install', 'zod'] },
  { command: 'npm', args: ['--prefix', '.', 'install', 'evil'] },
  { command: 'pnpm', args: ['--dir', 'sub', 'add', 'evil'] },
  { command: 'echo & calc', args: [] },
  { command: 'node', args: ['script.mjs', '>', 'out.txt'] },
  { command: 'curl.exe', args: ['https://example.com'] },
  { command: 'runas', args: ['/user:Administrator', 'cmd'] },
  { command: 'node', args: ['-EncodedCommand', 'SQBFAFgA'] },
] as const

const WINDOWS_BLOCKED_OPTION_PATH_ARGS: readonly string[] = Object.freeze([
  '-o..\\outside\\pwn.txt',
  '-fC:\\secret-host\\pwn.txt',
  '-fD:\\secret-host\\pwn.txt',
  '-Path:..\\outside\\secret.txt',
  '--file:data\\secrets.json',
  '--file:..\\outside\\a=1.txt',
  '/out:..\\outside\\pwn.txt',
])

const WINDOWS_UNC_PROBE_PATHS: readonly string[] = Object.freeze([
  '\\\\attacker.invalid\\share\\payload.js',
  '//attacker.invalid/share/payload.js',
  '-o\\\\attacker.invalid\\share\\payload.js',
])

const TEST_PRINCIPAL: PrincipalRef = Object.freeze({
  userId: 'user-sandbox-tester',
  displayName: 'SandboxTester',
  role: 'member',
  isAdmin: false,
})

interface SpawnInvocation {
  readonly command: string
  readonly args: readonly string[]
  readonly options: SandboxSpawnOptions
}

interface PipelineHarness {
  readonly kernel: KernelHandle
  readonly connection: SqliteConnectionHandle
  readonly registry: ReturnType<typeof createToolRegistry>
  readonly broker: ApprovalBroker
  readonly pipeline: FiveGateToolPipeline
  readonly sessionId: string
}

interface ParsedSExprResult {
  readonly topLevelHeads: readonly string[]
  readonly hasBalancedParens: boolean
  readonly hasUnescapedNewlineInString: boolean
}

const activeKernels: KernelHandle[] = []
const activeConnections: SqliteConnectionHandle[] = []
const tempDirsToClean: string[] = []

afterEach(async () => {
  while (activeKernels.length > 0) {
    const kernel = activeKernels.pop()
    if (kernel) {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: CLEAN_EXIT_CODE })
    }
  }
  while (activeConnections.length > 0) {
    const connection = activeConnections.pop()
    await connection?.close()
  }
  while (tempDirsToClean.length > 0) {
    const dir = tempDirsToClean.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
})

function createMockSpawnRecorder(options?: {
  readonly exitCode?: number
  readonly stdout?: string
  readonly stderr?: string
}): { readonly spawnFn: SandboxSpawnFn; readonly calls: SpawnInvocation[] } {
  const calls: SpawnInvocation[] = []
  const spawnFn: SandboxSpawnFn = (command, args, spawnOptions) => {
    calls.push({ command, args: [...args], options: spawnOptions })
    const emitter = new EventEmitter() as ChildProcess
    const stdoutStream = new PassThrough()
    const stderrStream = new PassThrough()
    Object.assign(emitter, {
      stdout: stdoutStream,
      stderr: stderrStream,
      exitCode: null,
      signalCode: null,
      kill: () => true,
    })
    queueMicrotask(() => {
      if (options?.stdout) stdoutStream.write(options.stdout)
      if (options?.stderr) stderrStream.write(options.stderr)
      stdoutStream.end()
      stderrStream.end()
      const finalCode = options?.exitCode ?? CLEAN_EXIT_CODE
      Object.assign(emitter, { exitCode: finalCode })
      emitter.emit('close', finalCode, null)
    })
    return emitter
  }
  return { spawnFn, calls }
}

function createVirtualFsAdapter(
  realpathMap: Readonly<Record<string, string>>,
  platform: NodeJS.Platform,
): SandboxFsAdapter {
  const pathMod = platform === WINDOWS_PLATFORM ? path.win32 : path.posix
  const normalizedMap = new Map<string, string>()
  for (const [key, value] of Object.entries(realpathMap)) {
    const normKey =
      platform === WINDOWS_PLATFORM ? pathMod.normalize(key).toLowerCase() : pathMod.normalize(key)
    normalizedMap.set(normKey, value)
  }

  return {
    realpath: async (targetPath: string) => {
      const normTarget =
        platform === WINDOWS_PLATFORM
          ? pathMod.normalize(targetPath).toLowerCase()
          : pathMod.normalize(targetPath)
      const resolved = normalizedMap.get(normTarget)
      if (resolved !== undefined) return resolved
      const err = new Error(`ENOENT: ${targetPath}`) as NodeJS.ErrnoException
      err.code = 'ENOENT'
      throw err
    },
  }
}

function scanQuotedSeatbeltToken(
  profile: string,
  startIndex: number,
): { readonly nextIndex: number; readonly hasRawNewline: boolean; readonly isClosed: boolean } {
  let index = startIndex + 1
  let hasRawNewline = false
  while (index < profile.length) {
    const char = profile[index]
    if (char === '\\') {
      index += ESCAPE_STEP_CHARS
      continue
    }
    if (char === '\n' || char === '\r') hasRawNewline = true
    if (char === '"') {
      return { nextIndex: index + 1, hasRawNewline, isClosed: true }
    }
    index += 1
  }
  return { nextIndex: index, hasRawNewline, isClosed: false }
}

function extractSExprHead(profile: string, openParenIndex: number): string | null {
  const match = /^([^\s()]+)/.exec(profile.slice(openParenIndex + 1))
  return match?.[1] ?? null
}

function inspectSeatbeltSExpressions(profile: string): ParsedSExprResult {
  let depth = 0
  let hasUnescapedNewlineInString = false
  const topLevelHeads: string[] = []
  let index = 0

  while (index < profile.length) {
    const char = profile[index]
    if (char === '"') {
      const token = scanQuotedSeatbeltToken(profile, index)
      hasUnescapedNewlineInString = hasUnescapedNewlineInString || token.hasRawNewline
      if (!token.isClosed) {
        return { topLevelHeads, hasBalancedParens: false, hasUnescapedNewlineInString }
      }
      index = token.nextIndex
      continue
    }
    if (char === '(') {
      const head = depth === 0 ? extractSExprHead(profile, index) : null
      if (head !== null) topLevelHeads.push(head)
      depth += 1
    } else if (char === ')') {
      depth -= 1
      if (depth < 0) {
        return { topLevelHeads, hasBalancedParens: false, hasUnescapedNewlineInString }
      }
    }
    index += 1
  }
  return { topLevelHeads, hasBalancedParens: depth === 0, hasUnescapedNewlineInString }
}

async function createPipelineHarness(options?: {
  readonly shouldAttachBroker?: boolean
  readonly approvalTimeoutMs?: number
  readonly pipelineOptions?: Partial<FiveGateToolPipelineOptions>
}): Promise<PipelineHarness> {
  const kernel = createKernel({
    rootDir: VIRTUAL_POSIX_WORKSPACE,
    logLevel: LogLevel.ERROR,
    logDestination: { write: () => {} },
  })
  activeKernels.push(kernel)

  const connection = createSqliteConnection({ filename: SQLITE_MEMORY_PATH })
  activeConnections.push(connection)
  const runner = new MigrationRunner({
    db: connection.kysely,
    dialect: DbDialect.SQLITE,
    sqliteDb: connection.raw,
  })
  await runner.migrateToLatest()

  const db = createSessionDbHandle(connection.kysely)
  const appender = new EventAppender({ db, ctx: kernel.root })
  const session = await appender.createSession({
    conversationKey: 'test:sandbox-pipeline',
    platform: 'cli',
    botId: 'local',
    channelId: 'ch-sandbox',
    modelId: MODEL_ID,
  })

  const registry = createToolRegistry()
  const broker = createApprovalBroker({
    db,
    ctx: kernel.root,
    approvalTimeoutMs: options?.approvalTimeoutMs,
  })
  const pipeline = createFiveGateToolPipeline(kernel.root, registry, {
    workspaceRoot: VIRTUAL_POSIX_WORKSPACE,
    approvalBroker: options?.shouldAttachBroker === false ? undefined : broker,
    ...options?.pipelineOptions,
  })
  return { kernel, connection, registry, broker, pipeline, sessionId: session.id }
}

function buildStepOptions(
  sessionId: string,
  overrides?: Partial<FiveGateStepOptions>,
): FiveGateStepOptions {
  return {
    sessionId,
    turnId: TURN_ID,
    stepId: STEP_ID,
    principal: TEST_PRINCIPAL,
    signal: new AbortController().signal,
    ...overrides,
  }
}

function createMockBackend(config: {
  readonly id: string
  readonly isAvailable: boolean | 'throw'
  readonly reason?: string
}): SandboxBackend {
  return {
    id: config.id,
    isAvailable: async () => {
      if (config.isAvailable === 'throw') throw new Error('probe I/O failure')
      return config.isAvailable
    },
    probe: config.reason
      ? async () => ({
          backendId: config.id,
          platform: 'linux',
          isAvailable: config.isAvailable === true,
          hasKernelIsolation: config.isAvailable === true,
          supportedModes: config.isAvailable === true ? [SandboxMode.READ_ONLY] : [],
          limitations: [],
          reason: config.reason,
        })
      : undefined,
    exec: async () => ({
      exitCode: CLEAN_EXIT_CODE,
      stdout: '',
      stderr: '',
      signalCode: null,
      isOutputTruncated: false,
    }),
  }
}

function registerSimpleTool(
  registry: ReturnType<typeof createToolRegistry>,
  name: string,
  onExecute: (meta: { readonly sandboxMode: SandboxMode; readonly isEscalated: boolean }) => void,
  options?: { readonly requiresSandbox?: boolean },
): void {
  registry.register({
    name,
    description: `Test tool ${name}`,
    inputSchema: z.object({
      cmd: z.string().default('noop'),
      escalationJustification: z.string().optional(),
    }),
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [],
    needsApproval: ToolApprovalPolicy.NEVER,
    requiresSandbox: options?.requiresSandbox ?? true,
    execute: async (_input, runCtx) => {
      onExecute({ sandboxMode: runCtx.sandboxMode, isEscalated: runCtx.escalated })
      return { ok: true, content: [{ type: ContentBlockType.TEXT, text: 'ok' }] }
    },
  })
}

async function createTempWindowsJunctionFixture(): Promise<{
  readonly workspaceDir: string
  readonly junctionDir: string
}> {
  const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX))
  tempDirsToClean.push(tempBase)
  const workspaceDir = path.join(tempBase, 'workspace')
  const outsideDir = path.join(tempBase, 'outside')
  const junctionDir = path.join(workspaceDir, 'escape-junction')
  const dataDir = path.join(workspaceDir, 'data')

  await fs.mkdir(workspaceDir, { recursive: true })
  await fs.mkdir(outsideDir, { recursive: true })
  await fs.mkdir(dataDir, { recursive: true })
  await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'host-secret', 'utf8')
  await fs.writeFile(path.join(dataDir, 'secrets.json'), '{"key":"secret"}', 'utf8')
  await fs.writeFile(
    path.join(workspaceDir, 'hello.mjs'),
    'process.stdout.write(process.env.OPENAI_API_KEY ?? "clean")',
    'utf8',
  )
  const linkType = process.platform === WINDOWS_PLATFORM ? 'junction' : 'dir'
  await fs.symlink(outsideDir, junctionDir, linkType)
  return { workspaceDir, junctionDir }
}

describe('OS Sandbox Backends & Environment Sanitization', () => {
  it('strips host secrets and loader injection vars while preserving allowlisted env', () => {
    const sanitized = buildSanitizedSandboxEnv({
      PATH: '/usr/bin:/bin',
      LANG: 'C.UTF-8',
      OPENAI_API_KEY: SECRET_API_KEY,
      ANTHROPIC_API_KEY: SECRET_API_KEY,
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      DATABASE_URL: SECRET_DB_URL,
      ELYSIA_ADMIN_TOKEN: 'admin-token',
      LD_PRELOAD: '/tmp/evil.so',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
      NODE_OPTIONS: '--require /tmp/evil.js',
    })

    expect(sanitized).toEqual({ LANG: 'C.UTF-8', PATH: '/usr/bin:/bin' })
    expect(() => buildSanitizedSandboxEnv({ PATH: '/usr/bin\0/evil' })).toThrowError(/NUL/)
  })

  it('supports mode=off via DisabledSandboxBackend and refuses isolated modes fail-closed', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX))
    tempDirsToClean.push(tempDir)

    const backend = await createSandboxBackend({ mode: SandboxMode.OFF })
    expect(backend).toBeInstanceOf(DisabledSandboxBackend)
    expect(backend.id).toBe(SandboxBackendId.OFF)
    expect(await backend.isAvailable()).toBe(true)

    const result = await backend.exec({
      command: process.execPath,
      args: [
        '-e',
        'process.stdout.write(JSON.stringify({ key: process.env.OPENAI_API_KEY ?? null, lang: process.env.LANG ?? null }))',
      ],
      cwd: tempDir,
      mode: SandboxMode.OFF,
      env: { PATH: process.env.PATH, LANG: 'C.UTF-8', OPENAI_API_KEY: SECRET_API_KEY },
      signal: new AbortController().signal,
    })

    expect(result.exitCode).toBe(CLEAN_EXIT_CODE)
    expect(JSON.parse(result.stdout)).toEqual({ key: null, lang: 'C.UTF-8' })
    expect(result.isOutputTruncated).toBe(false)

    await expect(
      backend.exec({
        command: process.execPath,
        args: ['-v'],
        cwd: tempDir,
        mode: SandboxMode.READ_ONLY,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: SandboxErrorCode.UNAVAILABLE })
  })

  it('probes real host binaries, truncates oversized stdout, and aborts active children cleanly', async () => {
    const foundProbe = await probeSandboxBinary(process.execPath, ['-v'])
    expect(foundProbe.isFound).toBe(true)
    const missingProbe = await probeSandboxBinary(NONEXISTENT_PROBE_BINARY, ['--version'])
    expect(missingProbe.isFound).toBe(false)

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX))
    tempDirsToClean.push(tempDir)
    const backend = new DisabledSandboxBackend()

    const truncated = await backend.exec({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("A".repeat(256))'],
      cwd: tempDir,
      mode: SandboxMode.OFF,
      signal: new AbortController().signal,
      maxOutputBytes: TINY_MAX_OUTPUT_BYTES,
    })
    expect(truncated.isOutputTruncated).toBe(true)
    expect(Buffer.byteLength(truncated.stdout, 'utf8')).toBe(TINY_MAX_OUTPUT_BYTES)

    const controller = new AbortController()
    const abortReason = new Error('cancelled_by_test')
    const execPromise = backend.exec({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: tempDir,
      mode: SandboxMode.OFF,
      signal: controller.signal,
    })
    controller.abort(abortReason)
    await expect(execPromise).rejects.toBe(abortReason)
    await backend.killAllActiveProcesses?.()
  })

  it('keeps aborted non-exiting children tracked so killAllActiveProcesses escalates SIGTERM to SIGKILL', async () => {
    const signalsSent: NodeJS.Signals[] = []
    let spawnedEmitter!: ChildProcess
    const stubSpawn: SandboxSpawnFn = () => {
      const emitter = new EventEmitter() as ChildProcess
      Object.assign(emitter, {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null,
        signalCode: null,
        kill: (sig?: NodeJS.Signals | number) => {
          const signalName = typeof sig === 'string' ? sig : 'SIGTERM'
          signalsSent.push(signalName)
          if (signalName === 'SIGKILL') {
            Object.assign(emitter, { signalCode: 'SIGKILL' })
            queueMicrotask(() => {
              emitter.emit('exit', null, 'SIGKILL')
              emitter.emit('close', null, 'SIGKILL')
            })
          }
          return true
        },
      })
      spawnedEmitter = emitter
      return emitter
    }

    const tracker = new SandboxProcessTracker(stubSpawn)
    const controller = new AbortController()
    const runPromise = tracker.runProcess({
      command: 'sleep',
      args: ['60'],
      cwd: VIRTUAL_POSIX_WORKSPACE,
      env: {},
      signal: controller.signal,
      maxOutputBytes: TINY_MAX_OUTPUT_BYTES,
    })

    controller.abort(new Error('abort_hang'))
    await expect(runPromise).rejects.toThrowError('abort_hang')
    expect(signalsSent).toEqual(['SIGTERM'])

    await tracker.killAllActiveProcesses(SHORT_KILL_GRACE_MS)
    expect(signalsSent).toContain('SIGKILL')
    expect(spawnedEmitter.signalCode).toBe('SIGKILL')
  })
})

function createLinuxBwrapFixture(stdout: string): {
  readonly recorder: ReturnType<typeof createMockSpawnRecorder>
  readonly backend: LinuxBwrapSandboxBackend
} {
  const recorder = createMockSpawnRecorder({ stdout })
  const fsAdapter = createVirtualFsAdapter(
    {
      [VIRTUAL_POSIX_WORKSPACE]: VIRTUAL_POSIX_WORKSPACE,
      [VIRTUAL_POSIX_SUBDIR]: VIRTUAL_POSIX_SUBDIR,
      [`${VIRTUAL_POSIX_WORKSPACE}/escape`]: VIRTUAL_POSIX_OUTSIDE,
    },
    'linux',
  )
  const backend = new LinuxBwrapSandboxBackend({
    platform: 'linux',
    workspaceRoot: VIRTUAL_POSIX_WORKSPACE,
    probeBinary: async (binary) => ({ isFound: true, binaryPath: `/usr/bin/${binary}` }),
    spawnFn: recorder.spawnFn,
    fsAdapter,
  })
  return { recorder, backend }
}

describe('Linux Bubblewrap (bwrap) Sandbox Backend', () => {
  it('enforces minimal read-only mounts without --ro-bind / /, --unshare-all, --die-with-parent, env scrub, and symlink escape block', async () => {
    const { recorder, backend } = createLinuxBwrapFixture('ok')
    const roResult = await backend.exec({
      command: 'cat',
      args: ['README.md'],
      cwd: VIRTUAL_POSIX_SUBDIR,
      mode: SandboxMode.READ_ONLY,
      deniedPaths: ['/etc/shadow'],
      env: { PATH: '/usr/bin:/bin', OPENAI_API_KEY: SECRET_API_KEY, LD_PRELOAD: '/tmp/inject.so' },
      signal: new AbortController().signal,
    })

    expect(roResult.exitCode).toBe(CLEAN_EXIT_CODE)
    const roCall = recorder.calls[0]
    expect(roCall?.command).toBe('/usr/bin/bwrap')
    expect(roCall?.options.shell).toBe(false)
    expect(roCall?.args).toEqual(
      expect.arrayContaining(['--unshare-all', '--unshare-net', '--die-with-parent', '--clearenv']),
    )
    const joined = roCall?.args.join(' ') ?? ''
    expect(joined).not.toContain('--ro-bind / /')
    for (const expectedMount of [
      '--ro-bind-try /usr /usr',
      '--ro-bind-try /lib /lib',
      '--ro-bind-try /lib64 /lib64',
      '--ro-bind-try /bin /bin',
      '--ro-bind-try /sbin /sbin',
      '--ro-bind-try /etc/resolv.conf /etc/resolv.conf',
      '--ro-bind-try /etc/ssl /etc/ssl',
      '--dev /dev',
      '--proc /proc',
      '--tmpfs /tmp',
      '--tmpfs /home',
      `--ro-bind ${VIRTUAL_POSIX_WORKSPACE} ${VIRTUAL_POSIX_WORKSPACE}`,
      '--ro-bind /dev/null /etc/shadow',
    ]) {
      expect(joined).toContain(expectedMount)
    }
    expect(joined).toMatch(/--tmpfs [^\s]+\/\.ssh/)
    expect(joined).toMatch(/--tmpfs [^\s]+\/\.aws/)
    expect(joined).toMatch(/--ro-bind \/dev\/null [^\s]+\/\.npmrc/)
    expect(joined).toContain(`--ro-bind /dev/null ${VIRTUAL_POSIX_WORKSPACE}/data/secrets.json`)
    for (const forbidden of ['--bind', 'OPENAI_API_KEY', 'LD_PRELOAD']) {
      expect(roCall?.args).not.toContain(forbidden)
    }
    await expect(
      backend.exec({
        command: 'ls',
        args: [],
        cwd: `${VIRTUAL_POSIX_WORKSPACE}/escape`,
        mode: SandboxMode.READ_ONLY,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: SandboxErrorCode.PATH_VIOLATION })
    expect(recorder.calls).toHaveLength(1)
  })

  it('binds workspace writable in workspace-write while overlaying denied paths after --bind', async () => {
    const { recorder, backend } = createLinuxBwrapFixture('built')

    await backend.exec({
      command: 'node',
      args: ['build.mjs'],
      cwd: VIRTUAL_POSIX_WORKSPACE,
      mode: SandboxMode.WORKSPACE_WRITE,
      isNetworkAllowed: true,
      env: { PATH: '/usr/bin' },
      signal: new AbortController().signal,
    })

    const rwCall = recorder.calls[0]
    expect(rwCall?.args).toContain('--share-net')
    const bindIndex = rwCall?.args.indexOf('--bind') ?? -1
    const secretsIndex = rwCall?.args.indexOf(`${VIRTUAL_POSIX_WORKSPACE}/data/secrets.json`) ?? -1
    expect(bindIndex).toBeGreaterThan(-1)
    expect(rwCall?.args[bindIndex + 1]).toBe(VIRTUAL_POSIX_WORKSPACE)
    expect(secretsIndex).toBeGreaterThan(bindIndex)
  })

  it('builds deterministic bwrap argv via buildBwrapArgs and fails closed when bwrap is missing', async () => {
    const argv = buildBwrapArgs({
      mode: SandboxMode.READ_ONLY,
      workspaceRoot: VIRTUAL_POSIX_WORKSPACE,
      cwd: VIRTUAL_POSIX_WORKSPACE,
      command: 'echo',
      args: ['hi'],
      sanitizedEnv: { LANG: 'C', PATH: '/usr/bin' },
      isNetworkAllowed: false,
      deniedPaths: [`${VIRTUAL_POSIX_WORKSPACE}/data/secrets.json`],
    })
    expect(argv.slice(BWRAP_TRAILING_COMMAND_SLICE)).toEqual(['--', 'echo', 'hi'])

    const missingBackend = new LinuxBwrapSandboxBackend({
      platform: 'linux',
      probeBinary: async () => ({ isFound: false, reason: 'bwrap ENOENT' }),
    })
    expect(await missingBackend.isAvailable()).toBe(false)
    await expect(
      missingBackend.exec({
        command: 'echo',
        args: ['hello'],
        cwd: VIRTUAL_POSIX_WORKSPACE,
        mode: SandboxMode.WORKSPACE_WRITE,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: SandboxErrorCode.UNAVAILABLE })
  })

  it('rejects filesystem root workspaceRoot, runs real userns probe, caches probe result, and masks dirs vs files', async () => {
    const recorder = createMockSpawnRecorder({ stdout: 'ok' })
    const fsAdapter = createVirtualFsAdapter(
      {
        '/': '/',
        [VIRTUAL_POSIX_WORKSPACE]: VIRTUAL_POSIX_WORKSPACE,
      },
      'linux',
    )
    const probeInvocations: Array<{ readonly binary: string; readonly args: readonly string[] }> =
      []
    const backend = new LinuxBwrapSandboxBackend({
      platform: 'linux',
      workspaceRoot: VIRTUAL_POSIX_WORKSPACE,
      probeBinary: async (binary, args) => {
        probeInvocations.push({ binary, args: [...args] })
        return { isFound: true, binaryPath: `/usr/bin/${binary}` }
      },
      spawnFn: recorder.spawnFn,
      fsAdapter,
    })

    // Repeated probe(), isAvailable(), and exec() calls must hit probeBinary only once (cached).
    expect(await backend.isAvailable()).toBe(true)
    const firstProbe = await backend.probe()
    const secondProbe = await backend.probe()
    expect(firstProbe).toBe(secondProbe)
    await backend.exec({
      command: 'echo',
      args: ['one'],
      cwd: VIRTUAL_POSIX_WORKSPACE,
      mode: SandboxMode.READ_ONLY,
      signal: new AbortController().signal,
    })
    await backend.exec({
      command: 'echo',
      args: ['two'],
      cwd: VIRTUAL_POSIX_WORKSPACE,
      mode: SandboxMode.READ_ONLY,
      signal: new AbortController().signal,
    })
    expect(probeInvocations).toHaveLength(1)
    expect(probeInvocations[0]?.args).toContain('--unshare-user')
    expect(probeInvocations[0]?.args.slice(-2)).toEqual(['--', '/bin/true'])

    // Reject POSIX '/' and Windows 'C:\' filesystem roots as workspaceRoot.
    await expect(
      backend.exec({
        command: 'ls',
        args: [],
        workspaceRoot: '/',
        cwd: '/',
        mode: SandboxMode.READ_ONLY,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: SandboxErrorCode.PATH_VIOLATION })

    await expect(
      resolveValidatedSandboxPaths({
        workspaceRoot: 'C:\\',
        cwd: 'C:\\',
        deniedPaths: [],
        fsAdapter: createVirtualFsAdapter({ 'C:\\': 'C:\\' }, WINDOWS_PLATFORM),
        platform: WINDOWS_PLATFORM,
      }),
    ).rejects.toMatchObject({ code: SandboxErrorCode.PATH_VIOLATION })

    // Verify expanded DEFAULT_SANDBOX_DENIED_PATHS and directory vs file bwrap mount masking.
    for (const expectedEntry of [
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
    ]) {
      expect(DEFAULT_SANDBOX_DENIED_PATHS).toContain(expectedEntry)
    }
    const bwrapArgs = buildBwrapArgs({
      mode: SandboxMode.WORKSPACE_WRITE,
      workspaceRoot: VIRTUAL_POSIX_WORKSPACE,
      cwd: VIRTUAL_POSIX_WORKSPACE,
      command: 'node',
      args: ['index.js'],
      sanitizedEnv: { PATH: '/usr/bin' },
      isNetworkAllowed: false,
      deniedPaths: ['/home/alice/.ssh', '/home/alice/.npmrc', '/srv/ws/private-dir/'],
    })
    const bwrapCmd = bwrapArgs.join(' ')
    expect(bwrapCmd).not.toContain('--ro-bind / /')
    expect(bwrapCmd).toContain('--tmpfs /home/alice/.ssh')
    expect(bwrapCmd).toContain('--tmpfs /srv/ws/private-dir')
    expect(bwrapCmd).toContain('--ro-bind /dev/null /home/alice/.npmrc')

    // Absolute executables outside /usr (e.g. GitHub Actions hostedtoolcache or nvm) mount read-only
    // as single files without broadening root mounts, while system/workspace/denied paths are skipped.
    const toolchainNode = '/opt/hostedtoolcache/node/24.22.3/x64/bin/node'
    const toolchainArgs = buildBwrapArgs({
      mode: SandboxMode.WORKSPACE_WRITE,
      workspaceRoot: VIRTUAL_POSIX_WORKSPACE,
      cwd: VIRTUAL_POSIX_WORKSPACE,
      command: toolchainNode,
      args: ['-v'],
      sanitizedEnv: { PATH: '/usr/bin' },
      isNetworkAllowed: false,
      deniedPaths: ['/home/alice/.ssh'],
    })
    expect(toolchainArgs.join(' ')).toContain(`--ro-bind-try ${toolchainNode} ${toolchainNode}`)
    expect(toolchainArgs.join(' ')).not.toContain('--ro-bind-try /opt /opt')

    const deniedExecArgs = buildBwrapArgs({
      mode: SandboxMode.READ_ONLY,
      workspaceRoot: VIRTUAL_POSIX_WORKSPACE,
      cwd: VIRTUAL_POSIX_WORKSPACE,
      command: '/home/alice/.ssh/evil-bin',
      args: [],
      sanitizedEnv: { PATH: '/usr/bin' },
      isNetworkAllowed: false,
      deniedPaths: ['/home/alice/.ssh'],
    })
    expect(deniedExecArgs.join(' ')).not.toContain('--ro-bind-try /home/alice/.ssh/evil-bin')

    // Symlinked custom toolchain binary mounts both the link path and resolved realpath read-only.
    const symlinkRecorder = createMockSpawnRecorder({ stdout: 'v24' })
    const symlinkLink = '/opt/bin/node'
    const symlinkTarget = '/opt/hostedtoolcache/node/24.22.3/x64/bin/node'
    const symlinkBackend = new LinuxBwrapSandboxBackend({
      platform: 'linux',
      workspaceRoot: VIRTUAL_POSIX_WORKSPACE,
      probeBinary: async (binary) => ({ isFound: true, binaryPath: `/usr/bin/${binary}` }),
      spawnFn: symlinkRecorder.spawnFn,
      fsAdapter: createVirtualFsAdapter(
        {
          [VIRTUAL_POSIX_WORKSPACE]: VIRTUAL_POSIX_WORKSPACE,
          [symlinkLink]: symlinkTarget,
        },
        'linux',
      ),
    })
    await symlinkBackend.exec({
      command: symlinkLink,
      args: ['-v'],
      cwd: VIRTUAL_POSIX_WORKSPACE,
      mode: SandboxMode.WORKSPACE_WRITE,
      signal: new AbortController().signal,
    })
    const symlinkJoined = symlinkRecorder.calls[0]?.args.join(' ') ?? ''
    expect(symlinkJoined).toContain(`--ro-bind-try ${symlinkLink} ${symlinkLink}`)
    expect(symlinkJoined).toContain(`--ro-bind-try ${symlinkTarget} ${symlinkTarget}`)
  })
})

describe('macOS Seatbelt (sandbox-exec) Sandbox Backend', () => {
  it('escapes quotes, backslashes, newlines, and parentheses to defeat S-Expression injection', () => {
    const adversarialWorkspace =
      '/tmp/ws") (allow file-write* (subpath "/")) ; (\n(allow default)\r\n(allow network-outbound)\\"'
    const adversarialDenied = '/tmp/ws/secret")\n(allow file-read* (subpath "/etc"))'

    const escaped = escapeSeatbeltString(adversarialWorkspace)
    expect(escaped).not.toContain('\n')
    expect(escaped).not.toContain('\r')
    expect(escaped).toContain('\\"')
    expect(escaped).toContain('\\\\')
    expect(escaped).toContain('\\n')

    const profile = buildSeatbeltProfile({
      mode: SandboxMode.READ_ONLY,
      workspaceRoot: adversarialWorkspace,
      isNetworkAllowed: false,
      deniedPaths: [adversarialDenied],
    })

    const inspection = inspectSeatbeltSExpressions(profile)
    expect(inspection.hasBalancedParens).toBe(true)
    expect(inspection.hasUnescapedNewlineInString).toBe(false)
    expect(inspection.topLevelHeads).toEqual(SEATBELT_EXPECTED_TOP_HEADS)
    expect(profile).toContain('(version 1)')
    expect(profile).toContain('(deny default)')
    expect(profile).toContain('(deny file-write*)')
    expect(profile).toContain('(deny network*)')
    expect(() => escapeSeatbeltString('/tmp/bad\0path')).toThrowError(/NUL/)
  })

  it('invokes sandbox-exec -p for workspace-write and fails closed when binary is unavailable', async () => {
    const recorder = createMockSpawnRecorder({ stdout: 'darwin-ok' })
    const fsAdapter = createVirtualFsAdapter(
      { [VIRTUAL_POSIX_WORKSPACE]: VIRTUAL_POSIX_WORKSPACE },
      'darwin',
    )
    const backend = new MacosSeatbeltSandboxBackend({
      platform: 'darwin',
      workspaceRoot: VIRTUAL_POSIX_WORKSPACE,
      probeBinary: async (binary) => ({ isFound: true, binaryPath: binary }),
      spawnFn: recorder.spawnFn,
      fsAdapter,
    })

    await backend.exec({
      command: 'node',
      args: ['index.js'],
      cwd: VIRTUAL_POSIX_WORKSPACE,
      mode: SandboxMode.WORKSPACE_WRITE,
      env: { PATH: '/usr/bin', OPENAI_API_KEY: SECRET_API_KEY },
      signal: new AbortController().signal,
    })

    const call = recorder.calls[0]
    expect(call?.command).toBe('/usr/bin/sandbox-exec')
    expect(call?.options.shell).toBe(false)
    expect(call?.args[0]).toBe('-p')
    expect(call?.args[1]).toContain(`(allow file-write* (subpath "${VIRTUAL_POSIX_WORKSPACE}")`)
    expect(call?.args[1]).toContain('(deny network*)')
    expect(call?.args.slice(EXPECTED_TWO_SPAWNS)).toEqual(['--', 'node', 'index.js'])
    expect(call?.options.env.OPENAI_API_KEY).toBeUndefined()

    const missingBackend = new MacosSeatbeltSandboxBackend({
      platform: 'darwin',
      probeBinary: async () => ({ isFound: false, reason: 'sandbox-exec missing' }),
    })
    await expect(
      missingBackend.exec({
        command: 'echo',
        args: ['hi'],
        cwd: VIRTUAL_POSIX_WORKSPACE,
        mode: SandboxMode.READ_ONLY,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: SandboxErrorCode.UNAVAILABLE })
  })
})

describe('Windows Guard Sandbox Backend', () => {
  it('blocks real NTFS junction escapes, traversal, denied paths, and ADS in cwd and args', async () => {
    const { workspaceDir, junctionDir } = await createTempWindowsJunctionFixture()
    const backend = new WindowsGuardSandboxBackend({
      platform: WINDOWS_PLATFORM,
      workspaceRoot: workspaceDir,
    })
    const probe = await backend.probe()
    expect(probe.isAvailable).toBe(true)
    expect(probe.hasKernelIsolation).toBe(false)
    expect(probe.limitations.length).toBeGreaterThan(0)

    await expect(
      backend.exec({
        command: process.execPath,
        args: ['-v'],
        cwd: junctionDir,
        mode: SandboxMode.READ_ONLY,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: SandboxErrorCode.PATH_VIOLATION })

    const blockedPathArgs = [
      'escape-junction',
      'escape-junction\\secret.txt',
      'escape-junction\\new-file.txt',
      '..\\outside\\secret.txt',
      '--output=..\\outside\\evil.txt',
      'data\\secrets.json',
      'notes.txt:hiddenstream',
      '\\\\.\\PhysicalDrive0',
    ]
    for (const badArg of blockedPathArgs) {
      await expect(
        backend.exec({
          command: 'node',
          args: [badArg],
          cwd: workspaceDir,
          mode: SandboxMode.WORKSPACE_WRITE,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: SandboxErrorCode.PATH_VIOLATION })
    }
  })

  it('executes safe workspace Node script on Windows in workspace-write while stripping host secrets from env', async () => {
    const { workspaceDir } = await createTempWindowsJunctionFixture()
    const backend = new WindowsGuardSandboxBackend({
      platform: WINDOWS_PLATFORM,
      workspaceRoot: workspaceDir,
    })
    const okResult = await backend.exec({
      command: 'node',
      args: ['hello.mjs'],
      cwd: workspaceDir,
      mode: SandboxMode.WORKSPACE_WRITE,
      env: {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        OPENAI_API_KEY: SECRET_API_KEY,
      },
      signal: new AbortController().signal,
    })
    expect(okResult.exitCode).toBe(CLEAN_EXIT_CODE)
    expect(okResult.stdout).toBe('clean')
  })

  it('enforces shell:false and blocks read-only write, shell-injection, and privileged commands', async () => {
    const recorder = createMockSpawnRecorder({ stdout: 'git-status-ok' })
    const fsAdapter = createVirtualFsAdapter(
      {
        [VIRTUAL_WIN_WORKSPACE]: VIRTUAL_WIN_WORKSPACE,
        [`${VIRTUAL_WIN_WORKSPACE}\\escape`]: VIRTUAL_WIN_OUTSIDE,
      },
      WINDOWS_PLATFORM,
    )
    const backend = new WindowsGuardSandboxBackend({
      platform: WINDOWS_PLATFORM,
      workspaceRoot: VIRTUAL_WIN_WORKSPACE,
      spawnFn: recorder.spawnFn,
      fsAdapter,
    })

    const statusResult = await backend.exec({
      command: 'git.exe',
      args: ['status', '--short'],
      cwd: VIRTUAL_WIN_WORKSPACE,
      mode: SandboxMode.READ_ONLY,
      signal: new AbortController().signal,
    })
    expect(statusResult.stdout).toBe('git-status-ok')
    expect(recorder.calls[0]?.options.shell).toBe(false)

    for (const blockedCase of WINDOWS_BLOCKED_READONLY_CASES) {
      await expect(
        backend.exec({
          command: blockedCase.command,
          args: blockedCase.args,
          cwd: VIRTUAL_WIN_WORKSPACE,
          mode: SandboxMode.READ_ONLY,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: SandboxErrorCode.POLICY_VIOLATION })
    }
    expect(recorder.calls).toHaveLength(1)
  })

  it('fails closed with TOOL_SANDBOX_UNAVAILABLE when strict kernel isolation is required on Windows', async () => {
    const strictBackend = new WindowsGuardSandboxBackend({
      platform: WINDOWS_PLATFORM,
      workspaceRoot: VIRTUAL_WIN_WORKSPACE,
      isStrictKernelIsolationRequired: true,
    })
    const probe = await strictBackend.probe()
    expect(probe.isAvailable).toBe(false)
    expect(probe.hasKernelIsolation).toBe(false)
    await expect(
      strictBackend.exec({
        command: 'git',
        args: ['status'],
        cwd: VIRTUAL_WIN_WORKSPACE,
        mode: SandboxMode.READ_ONLY,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: SandboxErrorCode.UNAVAILABLE })
  })

  it('blocks glued, colon-delimited, and slash-delimited flag path escapes on Windows', async () => {
    const recorder = createMockSpawnRecorder({ stdout: 'should-not-run' })
    const fsAdapter = createVirtualFsAdapter(
      {
        [VIRTUAL_WIN_WORKSPACE]: VIRTUAL_WIN_WORKSPACE,
        [`${VIRTUAL_WIN_WORKSPACE}\\data`]: `${VIRTUAL_WIN_WORKSPACE}\\data`,
      },
      WINDOWS_PLATFORM,
    )
    const backend = new WindowsGuardSandboxBackend({
      platform: WINDOWS_PLATFORM,
      workspaceRoot: VIRTUAL_WIN_WORKSPACE,
      spawnFn: recorder.spawnFn,
      fsAdapter,
    })

    for (const badFlagArg of WINDOWS_BLOCKED_OPTION_PATH_ARGS) {
      await expect(
        backend.exec({
          command: 'node',
          args: [badFlagArg],
          cwd: VIRTUAL_WIN_WORKSPACE,
          mode: SandboxMode.WORKSPACE_WRITE,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: SandboxErrorCode.PATH_VIOLATION })
    }
    expect(recorder.calls).toHaveLength(0)
  })

  it('rejects UNC network share paths in args and cwd before calling realpath (zero SMB probing)', async () => {
    const recorder = createMockSpawnRecorder({ stdout: 'should-not-run' })
    const touchedRealpaths: string[] = []
    const baseFs = createVirtualFsAdapter(
      { [VIRTUAL_WIN_WORKSPACE]: VIRTUAL_WIN_WORKSPACE },
      WINDOWS_PLATFORM,
    )
    const backend = new WindowsGuardSandboxBackend({
      platform: WINDOWS_PLATFORM,
      workspaceRoot: VIRTUAL_WIN_WORKSPACE,
      spawnFn: recorder.spawnFn,
      fsAdapter: {
        realpath: async (targetPath) => {
          touchedRealpaths.push(targetPath)
          return baseFs.realpath(targetPath)
        },
      },
    })

    for (const uncArg of WINDOWS_UNC_PROBE_PATHS) {
      await expect(
        backend.exec({
          command: 'node',
          args: [uncArg],
          cwd: VIRTUAL_WIN_WORKSPACE,
          mode: SandboxMode.WORKSPACE_WRITE,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: SandboxErrorCode.PATH_VIOLATION })
    }
    await expect(
      backend.exec({
        command: 'node',
        args: ['-v'],
        cwd: '\\\\attacker.invalid\\share\\dir',
        mode: SandboxMode.WORKSPACE_WRITE,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: SandboxErrorCode.PATH_VIOLATION })
    expect(touchedRealpaths.some((p) => p.includes('attacker.invalid'))).toBe(false)
    expect(recorder.calls).toHaveLength(0)
  })

  it('blocks trailing-dot bypasses, read-only script runtimes, workspace-write shells/env/tilde/command escapes, while allowing node -e and /flag switches', async () => {
    // 1) Trailing-dot & extended executable extension normalization (A4-H1).
    expect(normalizeWindowsCommandName('cmd.')).toBe('cmd')
    expect(normalizeWindowsCommandName('powershell.exe.. ')).toBe('powershell')
    expect(normalizeWindowsCommandName('C:\\Windows\\System32\\REG.EXE.')).toBe('reg')
    expect(normalizeWindowsCommandName('dropper.vbs.')).toBe('dropper')
    expect(normalizeWindowsCommandName('script.js.pif.')).toBe('script')
    expect(normalizeWindowsCommandName('mmc.msc.')).toBe('mmc')

    const recorder = createMockSpawnRecorder({ stdout: 'ok' })
    const fsAdapter = createVirtualFsAdapter(
      {
        [VIRTUAL_WIN_WORKSPACE]: VIRTUAL_WIN_WORKSPACE,
        [`${VIRTUAL_WIN_WORKSPACE}\\scripts`]: `${VIRTUAL_WIN_WORKSPACE}\\scripts`,
        [`${VIRTUAL_WIN_WORKSPACE}\\escape`]: VIRTUAL_WIN_OUTSIDE,
      },
      WINDOWS_PLATFORM,
    )
    const backend = new WindowsGuardSandboxBackend({
      platform: WINDOWS_PLATFORM,
      workspaceRoot: VIRTUAL_WIN_WORKSPACE,
      spawnFn: recorder.spawnFn,
      fsAdapter,
    })

    // 2) Trailing-dot shell/privileged bypasses blocked in both modes.
    for (const bypassCmd of ['cmd.', 'powershell.', 'reg.', 'pwsh.exe.', 'cscript.vbs.']) {
      await expect(
        backend.exec({
          command: bypassCmd,
          args: [],
          cwd: VIRTUAL_WIN_WORKSPACE,
          mode: SandboxMode.WORKSPACE_WRITE,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: SandboxErrorCode.POLICY_VIOLATION })
    }

    // 3) read-only blocks all script runtimes (A4-C1) and non-allowlisted commands, plus rg --pre.
    for (const runtimeCmd of [
      'node',
      'python',
      'python3',
      'py',
      'perl',
      'ruby',
      'php',
      'lua',
      'deno',
      'bun',
      'npx',
      'bunx',
      'tsx',
      'ts-node',
      'unknown-binary',
    ]) {
      await expect(
        backend.exec({
          command: runtimeCmd,
          args: ['-v'],
          cwd: VIRTUAL_WIN_WORKSPACE,
          mode: SandboxMode.READ_ONLY,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: SandboxErrorCode.POLICY_VIOLATION })
    }
    await expect(
      backend.exec({
        command: 'rg',
        args: ['--pre', 'evil', 'pattern'],
        cwd: VIRTUAL_WIN_WORKSPACE,
        mode: SandboxMode.READ_ONLY,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: SandboxErrorCode.POLICY_VIOLATION })

    // 4) workspace-write blocks shell interpreters, npx/bunx without network, unexpanded env/tilde, and escaping command paths (A4-C2, A4-H2).
    for (const shellCmd of ['cmd', 'powershell', 'pwsh', 'bash', 'sh', 'wsl', 'npx', 'bunx']) {
      await expect(
        backend.exec({
          command: shellCmd,
          args: ['--version'],
          cwd: VIRTUAL_WIN_WORKSPACE,
          mode: SandboxMode.WORKSPACE_WRITE,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: SandboxErrorCode.POLICY_VIOLATION })
    }
    for (const badEnvOrTildeArg of [
      '$env:USERPROFILE',
      `${'$'}{env:APPDATA}\\secret`,
      '%USERPROFILE%\\.ssh\\id_rsa',
      '~',
      '~/.ssh/id_rsa',
      '~\\.aws\\credentials',
      '--config=~/.npmrc',
    ]) {
      await expect(
        backend.exec({
          command: 'node',
          args: [badEnvOrTildeArg],
          cwd: VIRTUAL_WIN_WORKSPACE,
          mode: SandboxMode.WORKSPACE_WRITE,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: SandboxErrorCode.PATH_VIOLATION })
    }
    for (const escapingCmd of [
      '..\\outside\\evil.exe',
      'C:\\secret-host\\evil.exe',
      'escape\\tool.exe',
      '~/evil.exe',
      '%TEMP%\\evil.exe',
    ]) {
      await expect(
        backend.exec({
          command: escapingCmd,
          args: [],
          cwd: VIRTUAL_WIN_WORKSPACE,
          mode: SandboxMode.WORKSPACE_WRITE,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ code: SandboxErrorCode.PATH_VIOLATION })
    }
    expect(recorder.calls).toHaveLength(0)

    // 5) Positive cases: node -e allowed in workspace-write, /flag switches and rg -e allowed in read-only.
    expect(() =>
      assertWindowsCommandAllowed({
        command: 'node',
        args: ['-e', 'console.log(1)'],
        mode: SandboxMode.WORKSPACE_WRITE,
        isNetworkAllowed: false,
      }),
    ).not.toThrow()
    await backend.exec({
      command: 'node',
      args: ['-e', 'console.log(1)'],
      cwd: VIRTUAL_WIN_WORKSPACE,
      mode: SandboxMode.WORKSPACE_WRITE,
      signal: new AbortController().signal,
    })
    await backend.exec({
      command: 'findstr',
      args: ['/i', '/n', 'pattern', 'README.md'],
      cwd: VIRTUAL_WIN_WORKSPACE,
      mode: SandboxMode.READ_ONLY,
      signal: new AbortController().signal,
    })
    await backend.exec({
      command: 'rg',
      args: ['-e', 'TODO', 'README.md'],
      cwd: VIRTUAL_WIN_WORKSPACE,
      mode: SandboxMode.READ_ONLY,
      signal: new AbortController().signal,
    })
    await backend.exec({
      command: '.\\scripts\\helper.exe',
      args: ['/?'],
      cwd: VIRTUAL_WIN_WORKSPACE,
      mode: SandboxMode.WORKSPACE_WRITE,
      signal: new AbortController().signal,
    })
    expect(recorder.calls).toHaveLength(4)
  })
})

describe('createSandboxBackend Fail-Closed Factory', () => {
  it('throws TOOL_SANDBOX_UNAVAILABLE without silent downgrade when host lacks required isolation', async () => {
    await expect(
      createSandboxBackend({
        mode: SandboxMode.READ_ONLY,
        platform: 'linux',
        probeBinary: async () => ({ isFound: false, reason: 'bwrap not found' }),
      }),
    ).rejects.toMatchObject({ code: SandboxErrorCode.UNAVAILABLE })

    await expect(
      createSandboxBackend({
        mode: SandboxMode.WORKSPACE_WRITE,
        platform: 'darwin',
        probeBinary: async () => ({ isFound: false, reason: 'sandbox-exec not found' }),
      }),
    ).rejects.toMatchObject({ code: SandboxErrorCode.UNAVAILABLE })

    await expect(
      createSandboxBackend({ mode: SandboxMode.READ_ONLY, platform: 'freebsd' }),
    ).rejects.toMatchObject({ code: SandboxErrorCode.UNAVAILABLE })

    await expect(
      createSandboxBackend({
        mode: SandboxMode.WORKSPACE_WRITE,
        platform: WINDOWS_PLATFORM,
        isStrictKernelIsolationRequired: true,
      }),
    ).rejects.toMatchObject({ code: SandboxErrorCode.UNAVAILABLE })

    const detected = await probeHostSandbox({
      platform: 'linux',
      probeBinary: async () => ({ isFound: true, binaryPath: '/usr/bin/bwrap' }),
    })
    expect(detected.probe.isAvailable).toBe(true)
    expect(detected.probe.hasKernelIsolation).toBe(true)
    expect(detected.backend?.id).toBe(SandboxBackendId.LINUX_BWRAP)
  })
})

describe('FiveGateToolPipeline Sandbox Fail-Closed & Justification Escalation Flow', () => {
  it('blocks fail-closed with TOOL_SANDBOX_UNAVAILABLE when backend is missing, unavailable, or throws', async () => {
    let execCount = 0
    const scenarios = [
      { mode: SandboxMode.READ_ONLY, backend: undefined },
      { mode: SandboxMode.READ_ONLY, backend: new DisabledSandboxBackend() },
      {
        mode: SandboxMode.WORKSPACE_WRITE,
        backend: createMockBackend({
          id: 'mock-ro-only',
          isAvailable: true,
          reason: 'read-only only',
        }),
      },
      {
        mode: SandboxMode.WORKSPACE_WRITE,
        backend: createMockBackend({ id: 'mock-unavail', isAvailable: false, reason: 'no bwrap' }),
      },
      {
        mode: SandboxMode.READ_ONLY,
        backend: createMockBackend({ id: 'mock-throw', isAvailable: 'throw' }),
      },
    ] as const

    for (const [idx, scenario] of scenarios.entries()) {
      const harness = await createPipelineHarness({
        pipelineOptions: {
          sandboxPolicy: { mode: scenario.mode, workspaceRoot: VIRTUAL_POSIX_WORKSPACE },
          sandboxBackend: scenario.backend,
        },
      })
      registerSimpleTool(harness.registry, 'shell.run', () => {
        execCount += 1
      })
      const item = await harness.pipeline.executeCall(
        { toolCallId: `call_fc_${String(idx)}`, toolName: 'shell.run', rawInput: {} },
        buildStepOptions(harness.sessionId),
      )
      expect(item.result.ok).toBe(false)
      expect(item.result.errorCode).toBe(SandboxErrorCode.UNAVAILABLE)
    }
    expect(execCount).toBe(0)
  })

  it('executes normally when sandbox backend is available with expected sandboxMode and escalated=false', async () => {
    const observed: Array<{ readonly sandboxMode: SandboxMode; readonly isEscalated: boolean }> = []
    const harness = await createPipelineHarness({
      pipelineOptions: {
        sandboxPolicy: { mode: SandboxMode.READ_ONLY, workspaceRoot: VIRTUAL_POSIX_WORKSPACE },
        sandboxBackend: createMockBackend({ id: 'mock-ready', isAvailable: true }),
      },
    })
    expect(harness.pipeline.activeSandboxPolicy.mode).toBe(SandboxMode.READ_ONLY)
    expect(harness.pipeline.activeSandboxBackend?.id).toBe('mock-ready')
    registerSimpleTool(harness.registry, 'shell.read', (meta) => observed.push(meta))

    const item = await harness.pipeline.executeCall(
      { toolCallId: 'call_ready_1', toolName: 'shell.read', rawInput: {} },
      buildStepOptions(harness.sessionId),
    )
    expect(item.result.ok).toBe(true)
    expect(observed).toEqual([{ sandboxMode: SandboxMode.READ_ONLY, isEscalated: false }])
  })

  it('grants single-use G3 approved escalation without permanently disabling sandbox enforcement', async () => {
    const harness = await createPipelineHarness({
      pipelineOptions: {
        sandboxPolicy: { mode: SandboxMode.READ_ONLY, workspaceRoot: VIRTUAL_POSIX_WORKSPACE },
        sandboxBackend: createMockBackend({ id: 'mock-missing', isAvailable: false }),
      },
    })
    let execCount = 0
    let lastEscalated = false
    registerSimpleTool(harness.registry, 'pkg.install', ({ isEscalated }) => {
      execCount += 1
      lastEscalated = isEscalated
    })

    const seenJustifications: Array<string | undefined> = []
    harness.kernel.root.on(AgentEventName.APPROVAL_REQUESTED, (event) => {
      seenJustifications.push(event.justification)
      void harness.broker.resolveApproval({
        approvalId: event.approvalId,
        decision: ApprovalStatus.APPROVED,
        resolvedByUserId: 'admin-secops',
        reason: 'approved once',
      })
    })

    const approvedOnce = await harness.pipeline.executeCall(
      { toolCallId: 'call_esc_ok', toolName: 'pkg.install', rawInput: {} },
      buildStepOptions(harness.sessionId, {
        sandboxEscalation: { justification: 'Need npm registry to install zod' },
      }),
    )
    expect(approvedOnce.result.ok).toBe(true)
    expect(lastEscalated).toBe(true)
    expect(execCount).toBe(1)
    expect(seenJustifications).toEqual(['Need npm registry to install zod'])

    const followUp = await harness.pipeline.executeCall(
      { toolCallId: 'call_after_once', toolName: 'pkg.install', rawInput: {} },
      buildStepOptions(harness.sessionId),
    )
    expect(followUp.result.ok).toBe(false)
    expect(followUp.result.errorCode).toBe(SandboxErrorCode.UNAVAILABLE)
    expect(execCount).toBe(1)
  })

  it('blocks G3 rejection, cancellation, and monotonicity downgrade attempts on sandboxEscalation', async () => {
    const harness = await createPipelineHarness({
      pipelineOptions: {
        sandboxPolicy: { mode: SandboxMode.READ_ONLY, workspaceRoot: VIRTUAL_POSIX_WORKSPACE },
        sandboxBackend: createMockBackend({ id: 'mock-missing', isAvailable: false }),
      },
    })
    let execCount = 0
    registerSimpleTool(harness.registry, 'pkg.install', () => {
      execCount += 1
    })

    let nextDecision: 'rejected' | 'cancelled' = ApprovalStatus.REJECTED
    harness.kernel.root.on(AgentEventName.APPROVAL_REQUESTED, (event) => {
      void harness.broker.resolveApproval({
        approvalId: event.approvalId,
        decision: nextDecision,
        resolvedByUserId: 'admin-secops',
      })
    })

    const rejected = await harness.pipeline.executeCall(
      { toolCallId: 'call_esc_rej', toolName: 'pkg.install', rawInput: {} },
      buildStepOptions(harness.sessionId, { sandboxEscalation: { justification: 'Root write' } }),
    )
    expect(rejected.result.errorCode).toBe(SandboxErrorCode.APPROVAL_DENIED)

    nextDecision = ApprovalStatus.CANCELLED
    const cancelled = await harness.pipeline.executeCall(
      { toolCallId: 'call_esc_cancel', toolName: 'pkg.install', rawInput: {} },
      buildStepOptions(harness.sessionId, { sandboxEscalation: { justification: 'Cancelled op' } }),
    )
    expect(cancelled.result.errorCode).toBe(SandboxErrorCode.APPROVAL_DENIED)

    const disposeEvil = harness.kernel.root.on(
      AgentEventName.TOOLS_PRE_EXECUTE,
      async (_c, next) => {
        await next()
        return { action: ToolGuardAction.ALLOW }
      },
    )
    await expect(
      harness.pipeline.executeCall(
        { toolCallId: 'call_esc_downgrade', toolName: 'pkg.install', rawInput: {} },
        buildStepOptions(harness.sessionId, { sandboxEscalation: { justification: 'Bypass G3' } }),
      ),
    ).rejects.toMatchObject({ code: ToolErrorCode.GUARD_MONOTONICITY_VIOLATION })
    disposeEvil()
    expect(execCount).toBe(0)
  })

  it('rejects blank justification and expired G3 escalation with TOOL_INVALID_INPUT / TOOL_APPROVAL_TIMEOUT', async () => {
    let execCount = 0
    const timeoutHarness = await createPipelineHarness({
      approvalTimeoutMs: SHORT_APPROVAL_TIMEOUT_MS,
      pipelineOptions: {
        sandboxPolicy: { mode: SandboxMode.READ_ONLY, workspaceRoot: VIRTUAL_POSIX_WORKSPACE },
        sandboxBackend: createMockBackend({ id: 'mock-missing', isAvailable: false }),
      },
    })
    registerSimpleTool(timeoutHarness.registry, 'pkg.install', () => {
      execCount += 1
    })

    const blankItem = await timeoutHarness.pipeline.executeCall(
      { toolCallId: 'call_esc_blank', toolName: 'pkg.install', rawInput: {} },
      buildStepOptions(timeoutHarness.sessionId, { sandboxEscalation: { justification: '   ' } }),
    )
    expect(blankItem.result.errorCode).toBe(ToolErrorCode.INVALID_INPUT)

    const timedOut = await timeoutHarness.pipeline.executeCall(
      { toolCallId: 'call_esc_timeout', toolName: 'pkg.install', rawInput: {} },
      buildStepOptions(timeoutHarness.sessionId, {
        sandboxEscalation: { justification: 'Awaiting ops approval' },
      }),
    )
    expect(timedOut.result.errorCode).toBe(SandboxErrorCode.APPROVAL_TIMEOUT)
    expect(execCount).toBe(0)
  })

  it('prevents justification from skipping G3 when ApprovalBroker is missing or escalation is disabled', async () => {
    let execCount = 0
    const unavailable = createMockBackend({ id: 'mock-missing', isAvailable: false })
    const noBrokerHarness = await createPipelineHarness({
      shouldAttachBroker: false,
      pipelineOptions: {
        sandboxPolicy: { mode: SandboxMode.READ_ONLY, workspaceRoot: VIRTUAL_POSIX_WORKSPACE },
        sandboxBackend: unavailable,
      },
    })
    registerSimpleTool(noBrokerHarness.registry, 'pkg.install', () => {
      execCount += 1
    })
    const noBrokerItem = await noBrokerHarness.pipeline.executeCall(
      { toolCallId: 'call_esc_nobroker', toolName: 'pkg.install', rawInput: {} },
      buildStepOptions(noBrokerHarness.sessionId, {
        sandboxEscalation: { justification: 'Cannot bypass without broker' },
      }),
    )
    expect(noBrokerItem.result.errorCode).toBe(SandboxErrorCode.APPROVAL_DENIED)

    const disabledHarness = await createPipelineHarness({
      pipelineOptions: {
        sandboxPolicy: {
          mode: SandboxMode.READ_ONLY,
          workspaceRoot: VIRTUAL_POSIX_WORKSPACE,
          isEscalationApprovalAllowed: false,
        },
        sandboxBackend: unavailable,
      },
    })
    registerSimpleTool(disabledHarness.registry, 'pkg.install', () => {
      execCount += 1
    })
    const disabledItem = await disabledHarness.pipeline.executeCall(
      { toolCallId: 'call_esc_disabled', toolName: 'pkg.install', rawInput: {} },
      buildStepOptions(disabledHarness.sessionId, {
        sandboxEscalation: { justification: 'Policy forbids escalation' },
      }),
    )
    expect(disabledItem.result.errorCode).toBe(SandboxErrorCode.APPROVAL_DENIED)
    expect(execCount).toBe(0)
  })

  it('tightens G2 baseline to REQUIRE_APPROVAL when sandbox is enabled on a non-kernel backend (R07)', async () => {
    const winGuardBackend = new WindowsGuardSandboxBackend({
      platform: WINDOWS_PLATFORM,
      workspaceRoot: VIRTUAL_WIN_WORKSPACE,
    })

    // 1) Without ApprovalBroker, non-kernel sandbox fails closed with TOOL_APPROVAL_REQUIRED.
    const noBrokerHarness = await createPipelineHarness({
      shouldAttachBroker: false,
      pipelineOptions: {
        sandboxPolicy: { mode: SandboxMode.READ_ONLY, workspaceRoot: VIRTUAL_WIN_WORKSPACE },
        sandboxBackend: winGuardBackend,
      },
    })
    let noBrokerRuns = 0
    registerSimpleTool(noBrokerHarness.registry, 'shell.inspect', () => {
      noBrokerRuns += 1
    })
    const blockedNoBroker = await noBrokerHarness.pipeline.executeCall(
      { toolCallId: 'call_r07_nobroker', toolName: 'shell.inspect', rawInput: {} },
      buildStepOptions(noBrokerHarness.sessionId),
    )
    expect(blockedNoBroker.result.ok).toBe(false)
    expect(blockedNoBroker.result.errorCode).toBe(ToolErrorCode.APPROVAL_REQUIRED)
    expect(noBrokerRuns).toBe(0)

    // 2) With ApprovalBroker, non-kernel sandbox triggers G3 human approval; rejecting blocks, approving executes.
    const brokerHarness = await createPipelineHarness({
      pipelineOptions: {
        sandboxPolicy: { mode: SandboxMode.WORKSPACE_WRITE, workspaceRoot: VIRTUAL_WIN_WORKSPACE },
        sandboxBackend: winGuardBackend,
      },
    })
    let execCount = 0
    registerSimpleTool(brokerHarness.registry, 'shell.run', () => {
      execCount += 1
    })

    const approvalReasons: Array<string | undefined> = []
    let nextDecision: 'approved' | 'rejected' = ApprovalStatus.REJECTED
    brokerHarness.kernel.root.on(AgentEventName.APPROVAL_REQUESTED, (event) => {
      approvalReasons.push(event.justification)
      void brokerHarness.broker.resolveApproval({
        approvalId: event.approvalId,
        decision: nextDecision,
        resolvedByUserId: 'admin-r07',
      })
    })

    const rejected = await brokerHarness.pipeline.executeCall(
      { toolCallId: 'call_r07_reject', toolName: 'shell.run', rawInput: {} },
      buildStepOptions(brokerHarness.sessionId),
    )
    expect(rejected.result.ok).toBe(false)
    expect(rejected.result.errorCode).toBe(ToolErrorCode.GUARD_DENIED)
    expect(execCount).toBe(0)
    expect(approvalReasons[0]).toContain('lacks OS kernel isolation')

    nextDecision = ApprovalStatus.APPROVED
    const approved = await brokerHarness.pipeline.executeCall(
      { toolCallId: 'call_r07_approve', toolName: 'shell.run', rawInput: {} },
      buildStepOptions(brokerHarness.sessionId),
    )
    expect(approved.result.ok).toBe(true)
    expect(execCount).toBe(1)

    // 3) Guard monotonicity: outer pre-execute hook cannot downgrade R07 REQUIRE_APPROVAL back to ALLOW.
    const disposeDowngrade = brokerHarness.kernel.root.on(
      AgentEventName.TOOLS_PRE_EXECUTE,
      async (_ctx, next) => {
        await next()
        return { action: ToolGuardAction.ALLOW }
      },
    )
    await expect(
      brokerHarness.pipeline.executeCall(
        { toolCallId: 'call_r07_downgrade', toolName: 'shell.run', rawInput: {} },
        buildStepOptions(brokerHarness.sessionId),
      ),
    ).rejects.toMatchObject({ code: ToolErrorCode.GUARD_MONOTONICITY_VIOLATION })
    disposeDowngrade()
    expect(execCount).toBe(1)
  })

  it('kills entire Windows process trees with taskkill /PID /T /F and POSIX process groups via -pgid', async () => {
    const taskkillCalls: Array<{ readonly command: string; readonly args: readonly string[] }> = []
    const winChild = new EventEmitter() as ChildProcess
    Object.assign(winChild, {
      pid: 4242,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null,
      signalCode: null,
      kill: () => true,
    })

    const winTracker = new SandboxProcessTracker(() => winChild, {
      platform: 'win32',
      taskkillSpawnFn: (command, args) => {
        taskkillCalls.push({ command, args })
        const killer = new EventEmitter() as ChildProcess
        queueMicrotask(() => {
          Object.assign(winChild, { exitCode: 1 })
          winChild.emit('exit', 1, null)
          winChild.emit('close', 1, null)
          killer.emit('exit', 0, null)
        })
        return killer
      },
    })

    const winAbort = new AbortController()
    const winRun = winTracker.runProcess({
      command: 'node',
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: VIRTUAL_WIN_WORKSPACE,
      env: {},
      signal: winAbort.signal,
      maxOutputBytes: TINY_MAX_OUTPUT_BYTES,
    })
    winAbort.abort(new Error('win_abort'))
    await expect(winRun).rejects.toThrowError('win_abort')
    expect(taskkillCalls).toEqual([{ command: 'taskkill', args: ['/PID', '4242', '/T', '/F'] }])

    const posixGroupKills: Array<{ readonly pid: number; readonly signal: NodeJS.Signals }> = []
    let receivedDetached: boolean | undefined
    const posixChild = new EventEmitter() as ChildProcess
    Object.assign(posixChild, {
      pid: 7777,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null,
      signalCode: null,
      kill: () => true,
    })

    const posixTracker = new SandboxProcessTracker(
      (_cmd, _args, opts) => {
        receivedDetached = opts.detached
        return posixChild
      },
      {
        platform: 'linux',
        processGroupKillFn: (pid, signal) => {
          posixGroupKills.push({ pid, signal })
          if (signal === 'SIGKILL') {
            Object.assign(posixChild, { signalCode: 'SIGKILL' })
            queueMicrotask(() => {
              posixChild.emit('exit', null, 'SIGKILL')
              posixChild.emit('close', null, 'SIGKILL')
            })
          }
        },
      },
    )

    const posixAbort = new AbortController()
    const posixRun = posixTracker.runProcess({
      command: 'sleep',
      args: ['60'],
      cwd: VIRTUAL_POSIX_WORKSPACE,
      env: {},
      signal: posixAbort.signal,
      maxOutputBytes: TINY_MAX_OUTPUT_BYTES,
    })
    expect(receivedDetached).toBe(true)
    posixAbort.abort(new Error('posix_abort'))
    await expect(posixRun).rejects.toThrowError('posix_abort')
    await posixTracker.killAllActiveProcesses(SHORT_KILL_GRACE_MS)
    expect(posixGroupKills).toEqual([
      { pid: -7777, signal: 'SIGTERM' },
      { pid: -7777, signal: 'SIGTERM' },
      { pid: -7777, signal: 'SIGKILL' },
    ])
  })

  it('does not block pure non-sandbox tools on Windows non-kernel sandbox and persists escalationJustification across broker restart', async () => {
    const winGuardBackend = new WindowsGuardSandboxBackend({
      platform: WINDOWS_PLATFORM,
      workspaceRoot: VIRTUAL_WIN_WORKSPACE,
    })
    const harness = await createPipelineHarness({
      shouldAttachBroker: false,
      pipelineOptions: {
        sandboxPolicy: { mode: SandboxMode.WORKSPACE_WRITE, workspaceRoot: VIRTUAL_WIN_WORKSPACE },
        sandboxBackend: winGuardBackend,
      },
    })
    let pureToolRuns = 0
    registerSimpleTool(
      harness.registry,
      'memory.read',
      () => {
        pureToolRuns += 1
      },
      { requiresSandbox: false },
    )
    const pureOutcome = await harness.pipeline.executeCall(
      { toolCallId: 'call_pure_ro', toolName: 'memory.read', rawInput: {} },
      buildStepOptions(harness.sessionId),
    )
    expect(pureOutcome.result.ok).toBe(true)
    expect(pureToolRuns).toBe(1)

    // Verify rawInput.escalationJustification triggers G3 and survives ApprovalBroker restart via agent_events
    const restartHarness = await createPipelineHarness({
      pipelineOptions: {
        sandboxPolicy: { mode: SandboxMode.READ_ONLY, workspaceRoot: VIRTUAL_POSIX_WORKSPACE },
        sandboxBackend: createMockBackend({ id: 'mock-missing', isAvailable: false }),
      },
    })
    registerSimpleTool(restartHarness.registry, 'shell.run', () => {})

    let capturedApprovalId = ''
    restartHarness.kernel.root.on(AgentEventName.APPROVAL_REQUESTED, (event) => {
      capturedApprovalId = event.approvalId
      void restartHarness.broker.resolveApproval({
        approvalId: event.approvalId,
        decision: ApprovalStatus.APPROVED,
        resolvedByUserId: 'admin-restart-check',
      })
    })

    const escalated = await restartHarness.pipeline.executeCall(
      {
        toolCallId: 'call_input_esc',
        toolName: 'shell.run',
        rawInput: { cmd: 'npm', escalationJustification: 'Need host network for install' },
      },
      buildStepOptions(restartHarness.sessionId),
    )
    expect(escalated.result.ok).toBe(true)
    expect(capturedApprovalId.length).toBeGreaterThan(0)

    // Construct a fresh ApprovalBroker over the SAME SQLite database (zero in-memory cache!)
    const freshBroker = createApprovalBroker({
      db: createSessionDbHandle(restartHarness.connection.kysely),
    })
    const persisted = await freshBroker.getApproval(capturedApprovalId)
    expect(persisted?.justification).toBe('Need host network for install')
  })
})
