import fs from 'node:fs/promises'
import path from 'node:path'
import { AgentService, LlmService, SandboxMode } from '@elysia-ai/agent'
import { DatabaseService } from '@elysia-ai/database'
import {
  asUserId,
  createKernel,
  LogLevel,
  RootChildGroup,
  resolveConfigSecrets,
  resolveDefaultSecretsPath,
  SecretStore,
  ShutdownReason,
  validateConfigDocument,
} from '@elysia-ai/kernel'
import {
  type IdentityService,
  IdentityServiceImpl,
  PermissionServiceImpl,
  type PersistedIdentityRebindFailure,
  type RetryPendingRebindsResult,
} from '@elysia-ai/runtime'
import {
  type CliOutputOptions,
  createCliUsageError,
  ExitCode,
  formatCliError,
  readNextFlagValue,
  resolveCliOutputWriters,
} from '../exit-codes.ts'
import { DEFAULT_CONFIG_FILENAME } from './init.ts'

/** Options accepted by {@link runIdentityRebindCommand}. */
export interface IdentityRebindCommandOptions extends CliOutputOptions {
  /** Explicit path to `elysia.config.json` (defaults to `<cwd>/elysia.config.json`). */
  readonly configPath?: string
  /** Base working directory (defaults to `process.cwd()`). */
  readonly cwd?: string
  /** Optional override path to `data/secrets.json`. */
  readonly secretsPath?: string
  /** Optional environment map overriding `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** When `true`, retry persisted pending rebind failure records. */
  readonly shouldRetry?: boolean
  /** Optional single persisted failure record ID to retry. */
  readonly failureId?: string
  /** Optional explicit source user ID for direct idempotent pair replay. */
  readonly fromUserId?: string
  /** Optional explicit target user ID for direct idempotent pair replay. */
  readonly toUserId?: string
  /** Emit machine-readable JSON to stdout. */
  readonly isJsonOutput?: boolean
}

/** Structured outcome returned by {@link runIdentityRebindCommand}. */
export interface IdentityRebindCommandResult {
  readonly exitCode: ExitCode
  readonly pendingFailures: readonly PersistedIdentityRebindFailure[]
  readonly retryResult?: RetryPendingRebindsResult
}

/**
 * Parse CLI arguments following `elysia identity rebind-failures`.
 *
 * @param argv - Raw argument tokens following `rebind-failures`.
 * @returns Parsed {@link IdentityRebindCommandOptions} subset.
 */
export function parseIdentityRebindArgs(
  argv: readonly string[],
): Omit<IdentityRebindCommandOptions, 'cwd' | 'env'> {
  let configPath: string | undefined
  let secretsPath: string | undefined
  let shouldRetry = false
  let failureId: string | undefined
  let fromUserId: string | undefined
  let toUserId: string | undefined
  let isJsonOutput = false

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === undefined) continue
    switch (token) {
      case '--config':
      case '-c':
        configPath = readNextFlagValue(argv, i, token)
        i += 1
        break
      case '--secrets':
        secretsPath = readNextFlagValue(argv, i, token)
        i += 1
        break
      case '--retry':
        shouldRetry = true
        break
      case '--id':
        failureId = readNextFlagValue(argv, i, token)
        i += 1
        break
      case '--from':
        fromUserId = readNextFlagValue(argv, i, token)
        i += 1
        break
      case '--to':
        toUserId = readNextFlagValue(argv, i, token)
        i += 1
        break
      case '--json':
        isJsonOutput = true
        break
      default:
        throw createCliUsageError(`未知 identity rebind-failures 选项："${token}"`)
    }
  }

  if ((fromUserId !== undefined) !== (toUserId !== undefined)) {
    throw createCliUsageError('--from 与 --to 必须成对提供')
  }

  return { configPath, secretsPath, shouldRetry, failureId, fromUserId, toUserId, isJsonOutput }
}

async function loadResolvedConfigForCli(
  configPath: string,
  rootDir: string,
  secretsPath: string,
  env: Readonly<Record<string, string | undefined>>,
) {
  const raw = await fs.readFile(configPath, 'utf8')
  const validated = validateConfigDocument(raw, { filePath: configPath })
  if (!validated.ok || validated.config === undefined) {
    throw new Error(`配置文件校验失败：${configPath}`)
  }
  const secretStore = new SecretStore({ filePath: secretsPath })
  await secretStore.load().catch(() => undefined)
  const resolved = resolveConfigSecrets(validated.config, {
    getSecret: (key) => secretStore.get(key),
    env,
    isStrictSecrets: false,
    filePath: configPath,
  })
  const dbSecretIssue = resolved.issues.find((issue) => issue.jsonPointer.startsWith('/database'))
  if (dbSecretIssue !== undefined) {
    throw new Error(`数据库密钥解析失败：${dbSecretIssue.message}`)
  }
  return { config: resolved.resolvedConfig, rootDir }
}

/**
 * List or idempotently retry persisted identity merge rebind failures (`R4-N12`).
 *
 * @param options - CLI options controlling config location, retry mode, and output format.
 * @returns Exit code and structured pending/retry report.
 */
export async function runIdentityRebindCommand(
  options: IdentityRebindCommandOptions = {},
): Promise<IdentityRebindCommandResult> {
  const cwd = options.cwd ?? process.cwd()
  const env = options.env ?? process.env
  const configPath = path.resolve(cwd, options.configPath ?? DEFAULT_CONFIG_FILENAME)
  const rootDir = path.dirname(configPath)
  const secretsPath = options.secretsPath
    ? path.resolve(cwd, options.secretsPath)
    : resolveDefaultSecretsPath(rootDir)
  const { writeStdout, writeStderr } = resolveCliOutputWriters(options)

  const kernel = createKernel({
    rootDir,
    logLevel: LogLevel.ERROR,
    logDestination: { write(): void {} },
  })

  try {
    const { config } = await loadResolvedConfigForCli(configPath, rootDir, secretsPath, env)
    kernel.root.provide('config', {
      getSnapshot: () => Object.freeze({ revision: 1, data: config, hash: 'cli-identity-rebind' }),
    } as never)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService, { baseDir: rootDir })
    await kernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
      workspaceRoot: rootDir,
      sandboxMode: SandboxMode.OFF,
    })

    const identity = kernel.root.get('identity', true) as IdentityService
    if (options.fromUserId !== undefined && options.toUserId !== undefined) {
      const outcome = await identity.rebindMergedUsers({
        mergedPairs: [
          {
            fromUserId: asUserId(options.fromUserId),
            toUserId: asUserId(options.toUserId),
            platformUid: '',
          },
        ],
      })
      const pendingAfter = await identity.listPendingRebindFailures()
      const exitCode = outcome.rebindFailures.length === 0 ? ExitCode.OK : ExitCode.FATAL_STARTUP
      if (options.isJsonOutput) {
        writeStdout(
          JSON.stringify({ directReplay: outcome, pendingFailures: pendingAfter }, null, 2),
        )
      } else {
        writeStdout(
          outcome.rebindFailures.length === 0
            ? `已成功幂等重绑 ${options.fromUserId} -> ${options.toUserId}`
            : `重绑 ${options.fromUserId} -> ${options.toUserId} 仍有 ${String(outcome.rebindFailures.length)} 处监听失败`,
        )
      }
      return { exitCode, pendingFailures: pendingAfter }
    }

    if (options.shouldRetry) {
      const retryResult = await identity.retryPendingRebinds(
        options.failureId !== undefined ? { failureId: options.failureId } : undefined,
      )
      const pendingAfter = await identity.listPendingRebindFailures()
      const exitCode =
        retryResult.remainingFailures.length === 0 ? ExitCode.OK : ExitCode.FATAL_STARTUP
      if (options.isJsonOutput) {
        writeStdout(JSON.stringify({ retryResult, pendingFailures: pendingAfter }, null, 2))
      } else {
        writeStdout(
          `身份合并重绑重试完成：尝试 ${String(retryResult.attemptedCount)} 条，成功收敛 ${String(retryResult.resolvedIds.length)} 条，仍失败 ${String(retryResult.remainingFailures.length)} 条`,
        )
      }
      return { exitCode, pendingFailures: pendingAfter, retryResult }
    }

    const pendingFailures = await identity.listPendingRebindFailures()
    if (options.isJsonOutput) {
      writeStdout(JSON.stringify({ pendingFailures }, null, 2))
    } else if (pendingFailures.length === 0) {
      writeStdout('当前没有未收敛的身份合并重绑失败记录。')
    } else {
      const lines = [
        `发现 ${String(pendingFailures.length)} 条未收敛的身份合并重绑失败记录：`,
        ...pendingFailures.map(
          (item) =>
            `- ${item.id} [${item.listenerName}] pairs=${String(item.mergedPairs.length)} retries=${String(item.retryCount)} err=${item.errorMessage}`,
        ),
        '可执行 `elysia identity rebind-failures --retry` 触发幂等重放修复。',
      ]
      writeStdout(lines.join('\n'))
    }
    return { exitCode: ExitCode.OK, pendingFailures }
  } catch (error: unknown) {
    writeStderr(`identity rebind-failures 执行失败：${formatCliError(error)}`)
    return { exitCode: ExitCode.FATAL_STARTUP, pendingFailures: Object.freeze([]) }
  } finally {
    await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: ExitCode.OK })
  }
}
