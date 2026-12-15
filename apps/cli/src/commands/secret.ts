import fs from 'node:fs/promises'
import path from 'node:path'
import {
  ConfigErrorCode,
  type ConfigValidationIssue,
  type ElysiaRootConfig,
  formatValidationIssues,
  fromJsonPointer,
  isPlainRecord,
  isSensitiveFieldName,
  type JsoncPatchOp,
  type JsonPath,
  type JsonPathSegment,
  resolveConfigSecrets,
  resolveDefaultSecretsPath,
  SecretStore,
  toJsonPointer,
  validateConfigDocument,
  writePatchedConfigFile,
} from '@elysia-ai/kernel'
import {
  type CliOutputOptions,
  ExitCode,
  formatCliError,
  readNextFlagValue,
  resolveCliOutputWriters,
} from '../exit-codes.ts'
import { DEFAULT_CONFIG_FILENAME } from './init.ts'

/** Validation pattern enforced for managed secret key names (`elysia secret set`). */
export const SECRET_KEY_PATTERN = /^[a-zA-Z0-9._-]+$/

const UTF8_ENCODING = 'utf8'
const INITIAL_REVISION = 1
const MAX_SCAN_DEPTH = 64
const NON_NEGATIVE_INT_PATTERN = /^\d+$/
const SECRET_REF_FIELD_NAME_PATTERN = /^.+Secret(?:Key|Name|Ref)$/
const CAMEL_BOUNDARY_PATTERN = /([a-z0-9])([A-Z])/g
const INVALID_KEY_CHAR_PATTERN = /[^a-zA-Z0-9._-]+/g
const MULTI_UNDERSCORE_PATTERN = /_+/g
const EDGE_PUNCTUATION_PATTERN = /^[._-]+|[._-]+$/g
const TRAILING_NEWLINE_PATTERN = /\r?\n$/
const FIRST_COLLISION_SUFFIX = 2
const ENTRIES_SEGMENT = 'entries'
const CONFIG_SEGMENT = 'config'
const ENTRY_CONFIG_PREFIX_LEN = 3

/** Options accepted by {@link runSecretSetCommand}. */
export interface SecretSetCommandOptions extends CliOutputOptions {
  /** Managed secret key name (must match {@link SECRET_KEY_PATTERN}). */
  readonly key: string
  /** Optional plaintext secret value supplied via positional argument. */
  readonly value?: string
  /** Optional environment variable name supplying the secret value (`--from-env`). */
  readonly fromEnv?: string
  /** Force reading the secret value from standard input (`--stdin`). */
  readonly isStdin?: boolean
  /** Optional path to `elysia.config.json` used to derive default `data/secrets.json`. */
  readonly configPath?: string
  /** Explicit override path to `data/secrets.json` (`--secrets`). */
  readonly secretsPath?: string
  /** Base working directory (defaults to `process.cwd()`). */
  readonly cwd?: string
  /** Optional environment map overriding `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Optional OS platform override forwarded to {@link SecretStore}. */
  readonly platform?: NodeJS.Platform
  /** Optional injectable stdin reader returning the raw stdin payload. */
  readonly readStdin?: () => Promise<string>
}

/** Structured outcome returned by {@link runSecretSetCommand} (never carries plaintext values). */
export interface SecretSetCommandResult {
  /** Deterministic CLI exit code (`0` on success, `1` on validation or I/O failure). */
  readonly exitCode: ExitCode
  /** Managed secret key written or validated. */
  readonly key: string
  /** Absolute path to the backing `data/secrets.json` store. */
  readonly secretsPath: string
}

/** Single redacted migration entry produced by {@link runSecretMigrateCommand}. */
export interface SecretMigrationEntry {
  /** RFC 6901 JSON Pointer locating the migrated field inside `elysia.config.json`. */
  readonly jsonPointer: string
  /** Generated semantic secret key stored in `data/secrets.json`. */
  readonly secretKey: string
  /** Placeholder literal written into `elysia.config.json` (`${secret:<key>}`). */
  readonly placeholder: string
}

/** Options accepted by {@link runSecretMigrateCommand}. */
export interface SecretMigrateCommandOptions extends CliOutputOptions {
  /** Path to `elysia.config.json` (defaults to `<cwd>/elysia.config.json`). */
  readonly configPath?: string
  /** Explicit override path to `data/secrets.json` (`--secrets`). */
  readonly secretsPath?: string
  /** Base working directory (defaults to `process.cwd()`). */
  readonly cwd?: string
  /** Preview discovered plaintext secrets without modifying disk (`--dry-run`, default). */
  readonly isDryRun?: boolean
  /** Persist migrated secrets and atomically patch `elysia.config.json` (`--apply`). */
  readonly isApply?: boolean
  /** Optional override backup directory used when `--apply` snapshots the old config. */
  readonly backupDir?: string
  /** Optional environment map forwarded to secret scanning. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Optional OS platform override forwarded to {@link SecretStore}. */
  readonly platform?: NodeJS.Platform
  /** Optional extra RFC 6901 JSON Pointers treated as secret fields during migration. */
  readonly extraSecretPointers?: ReadonlySet<string>
}

/** Structured outcome returned by {@link runSecretMigrateCommand} (zero plaintext values). */
export interface SecretMigrateCommandResult {
  /** Deterministic CLI exit code (`0` on success/preview, `1` on syntax/schema/I/O error). */
  readonly exitCode: ExitCode
  /** Absolute path to the scanned configuration file. */
  readonly configPath: string
  /** Absolute path to the managed `data/secrets.json` store. */
  readonly secretsPath: string
  /** Discovered or migrated secret items (pointers and keys only, never values). */
  readonly items: readonly SecretMigrationEntry[]
  /** `true` when `--apply` wrote secrets and patched `elysia.config.json`. */
  readonly applied: boolean
  /** Rolling backup path created before patching `elysia.config.json`, if any. */
  readonly backupPath: string | null
}

interface PlannedSecretMigration {
  readonly entry: SecretMigrationEntry
  readonly typedPath: JsonPath
  readonly plaintextValue: string
}

interface MutableSecretSetArgs {
  key: string | undefined
  value: string | undefined
  fromEnv: string | undefined
  isStdin: boolean
  configPath: string | undefined
  secretsPath: string | undefined
}

/**
 * Validate whether a managed secret key name conforms to `/^[a-zA-Z0-9._-]+$/`.
 *
 * @param key - Candidate secret key name.
 * @returns `true` when `key` is safe for `${secret:<key>}` references.
 */
export function isValidSecretKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key)
}

function consumeSecretSetToken(
  argv: readonly string[],
  index: number,
  state: MutableSecretSetArgs,
): number {
  const token = argv[index]
  if (token === undefined) return 0
  switch (token) {
    case '--config':
    case '-c':
      state.configPath = readNextFlagValue(argv, index, token)
      return 1
    case '--secrets':
      state.secretsPath = readNextFlagValue(argv, index, token)
      return 1
    case '--from-env':
      state.fromEnv = readNextFlagValue(argv, index, token)
      return 1
    case '--stdin':
      state.isStdin = true
      return 0
    default:
      if (token.startsWith('-')) throw new Error(`未知 secret set 选项："${token}"`)
      if (state.key === undefined) {
        state.key = token
        return 0
      }
      if (state.value === undefined) {
        state.value = token
        return 0
      }
      throw new Error(`多余的位置参数："${token}"`)
  }
}

/**
 * Parse CLI arguments accepted by `elysia secret set <key> [value] [--from-env <VAR> | --stdin]`.
 *
 * @param argv - Raw arguments following `secret set`.
 * @returns Parsed options subset for {@link runSecretSetCommand}.
 */
export function parseSecretSetArgs(
  argv: readonly string[],
): Omit<
  SecretSetCommandOptions,
  'cwd' | 'env' | 'platform' | 'readStdin' | 'writeStdout' | 'writeStderr'
> {
  const state: MutableSecretSetArgs = {
    key: undefined,
    value: undefined,
    fromEnv: undefined,
    isStdin: false,
    configPath: undefined,
    secretsPath: undefined,
  }
  for (let index = 0; index < argv.length; index += 1) {
    index += consumeSecretSetToken(argv, index, state)
  }
  if (state.key === undefined) {
    throw new Error('缺少必需参数 <key>（用法：elysia secret set <key> [value]）')
  }
  const sourceCount =
    Number(state.value !== undefined) + Number(state.fromEnv !== undefined) + Number(state.isStdin)
  if (sourceCount > 1) {
    throw new Error('位置参数 [value]、--from-env 与 --stdin 互斥，请仅指定一种密钥输入来源')
  }
  return { ...state, key: state.key }
}

/**
 * Parse CLI arguments accepted by `elysia secret migrate [--dry-run | --apply]`.
 *
 * @param argv - Raw arguments following `secret migrate`.
 * @returns Parsed options subset for {@link runSecretMigrateCommand}.
 */
export function parseSecretMigrateArgs(
  argv: readonly string[],
): Omit<
  SecretMigrateCommandOptions,
  'cwd' | 'env' | 'platform' | 'extraSecretPointers' | 'writeStdout' | 'writeStderr'
> {
  let configPath: string | undefined
  let secretsPath: string | undefined
  let isDryRun = false
  let isApply = false
  let backupDir: string | undefined

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === undefined) continue
    switch (token) {
      case '--config':
      case '-c':
        configPath = readNextFlagValue(argv, index, token)
        index += 1
        break
      case '--secrets':
        secretsPath = readNextFlagValue(argv, index, token)
        index += 1
        break
      case '--backup-dir':
        backupDir = readNextFlagValue(argv, index, token)
        index += 1
        break
      case '--dry-run':
        isDryRun = true
        break
      case '--apply':
        isApply = true
        break
      default:
        throw new Error(`未知 secret migrate 选项："${token}"`)
    }
  }

  if (isDryRun && isApply) {
    throw new Error('--dry-run 与 --apply 互斥，请仅指定其中一项')
  }
  return { configPath, secretsPath, isDryRun, isApply, backupDir }
}

async function readDefaultStdinText(): Promise<string> {
  if (process.stdin.isTTY) {
    return ''
  }
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), UTF8_ENCODING))
  }
  return Buffer.concat(chunks).toString(UTF8_ENCODING)
}

async function resolveSecretInputValue(
  options: SecretSetCommandOptions,
  env: Readonly<Record<string, string | undefined>>,
): Promise<
  { readonly ok: true; readonly value: string } | { readonly ok: false; readonly message: string }
> {
  if (options.value !== undefined) {
    return options.value.length > 0
      ? { ok: true, value: options.value }
      : { ok: false, message: '密钥值不能为空字符串' }
  }
  if (options.fromEnv !== undefined) {
    const envValue = env[options.fromEnv]
    if (envValue === undefined || envValue.length === 0) {
      return { ok: false, message: `环境变量 "${options.fromEnv}" 未设置或为空` }
    }
    return { ok: true, value: envValue }
  }
  const reader = options.readStdin ?? readDefaultStdinText
  const rawStdin = await reader()
  const cleaned = rawStdin.replace(TRAILING_NEWLINE_PATTERN, '')
  if (cleaned.length === 0) {
    return {
      ok: false,
      message: '未提供密钥值：请传入 [value] 参数、使用 --from-env <VAR> 或通过标准输入提供',
    }
  }
  return { ok: true, value: cleaned }
}

/**
 * Validate a secret key name (`/^[a-zA-Z0-9._-]+$/`) and persist its value atomically into
 * `data/secrets.json` via {@link SecretStore} (`0600` permissions) without echoing plaintext.
 *
 * @param options - Secret key, value source (argument / `--from-env` / stdin), and store paths.
 * @returns Frozen {@link SecretSetCommandResult} containing zero plaintext material.
 */
export async function runSecretSetCommand(
  options: SecretSetCommandOptions,
): Promise<SecretSetCommandResult> {
  const cwd = options.cwd ?? process.cwd()
  const configPath = path.resolve(cwd, options.configPath ?? DEFAULT_CONFIG_FILENAME)
  const secretsPath =
    options.secretsPath !== undefined
      ? path.resolve(cwd, options.secretsPath)
      : resolveDefaultSecretsPath(configPath)
  const env = options.env ?? process.env
  const { writeStdout, writeStderr } = resolveCliOutputWriters(options)

  if (!isValidSecretKey(options.key)) {
    writeStderr(
      `密钥名 "${options.key}" 不合法：仅允许字母、数字、点(.)、下划线(_)与连字符(-)（匹配 /^[a-zA-Z0-9._-]+$/）`,
    )
    return Object.freeze({ exitCode: ExitCode.FATAL_STARTUP, key: options.key, secretsPath })
  }

  const valueOutcome = await resolveSecretInputValue(options, env)
  if (!valueOutcome.ok) {
    writeStderr(valueOutcome.message)
    return Object.freeze({ exitCode: ExitCode.FATAL_STARTUP, key: options.key, secretsPath })
  }

  try {
    const store = new SecretStore({
      filePath: secretsPath,
      platform: options.platform,
      onPermissionWarning: (message) => {
        writeStderr(`[security] ${message}`)
      },
    })
    await store.load()
    await store.set(options.key, valueOutcome.value)
  } catch (error: unknown) {
    writeStderr(`写入密钥失败（${secretsPath}）：${formatCliError(error)}`)
    return Object.freeze({ exitCode: ExitCode.FATAL_STARTUP, key: options.key, secretsPath })
  }

  writeStdout(
    `已写入密钥 "${options.key}"（存储：${secretsPath}，引用：\${secret:${options.key}}）`,
  )
  return Object.freeze({ exitCode: ExitCode.OK, key: options.key, secretsPath })
}

function collectEntrySensitiveLeafPointers(
  value: unknown,
  segments: JsonPath,
  collected: Set<string>,
  depth: number,
): void {
  if (depth >= MAX_SCAN_DEPTH) return
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      collectEntrySensitiveLeafPointers(item, [...segments, index], collected, depth + 1)
    }
    return
  }
  if (!isPlainRecord(value)) return

  for (const [key, nested] of Object.entries(value)) {
    const childPath: JsonPath = [...segments, key]
    if (
      typeof nested === 'string' &&
      nested.length > 0 &&
      isSensitiveFieldName(key) &&
      !SECRET_REF_FIELD_NAME_PATTERN.test(key)
    ) {
      collected.add(toJsonPointer(childPath))
      continue
    }
    collectEntrySensitiveLeafPointers(nested, childPath, collected, depth + 1)
  }
}

function buildExtraSecretPointers(
  config: ElysiaRootConfig,
  callerExtra?: ReadonlySet<string>,
): ReadonlySet<string> {
  const pointers = new Set<string>(callerExtra ?? [])
  for (const [index, entry] of config.entries.entries()) {
    collectEntrySensitiveLeafPointers(
      entry.config,
      [ENTRIES_SEGMENT, index, CONFIG_SEGMENT],
      pointers,
      0,
    )
  }
  return pointers
}

function resolveTypedPathAndStringValue(
  rootConfig: ElysiaRootConfig,
  jsonPointer: string,
): { readonly typedPath: JsonPath; readonly value: string } | null {
  const rawSegments = fromJsonPointer(jsonPointer)
  const typedSegments: JsonPathSegment[] = []
  let current: unknown = rootConfig

  for (const rawSegment of rawSegments) {
    if (Array.isArray(current) && NON_NEGATIVE_INT_PATTERN.test(rawSegment)) {
      const numericIndex = Number(rawSegment)
      typedSegments.push(numericIndex)
      current = current[numericIndex]
      continue
    }
    if (isPlainRecord(current)) {
      typedSegments.push(rawSegment)
      current = current[rawSegment]
      continue
    }
    return null
  }

  return typeof current === 'string' ? { typedPath: typedSegments, value: current } : null
}

function sanitizeKeySegment(rawSegment: string): string {
  const snakeCased = rawSegment.replace(CAMEL_BOUNDARY_PATTERN, '$1_$2').toLowerCase()
  const cleaned = snakeCased
    .replace(INVALID_KEY_CHAR_PATTERN, '_')
    .replace(MULTI_UNDERSCORE_PATTERN, '_')
    .replace(EDGE_PUNCTUATION_PATTERN, '')
  return cleaned.length > 0 ? cleaned : 'secret'
}

function buildSemanticBaseKey(typedPath: JsonPath, config: ElysiaRootConfig): string {
  if (
    typedPath[0] === ENTRIES_SEGMENT &&
    typeof typedPath[1] === 'number' &&
    typedPath[2] === CONFIG_SEGMENT
  ) {
    const entry = config.entries[typedPath[1]]
    const prefix =
      entry !== undefined ? sanitizeKeySegment(entry.id) : `entry_${String(typedPath[1])}`
    const rest = typedPath
      .slice(ENTRY_CONFIG_PREFIX_LEN)
      .map((seg) => sanitizeKeySegment(String(seg)))
    return [prefix, ...rest].join('.')
  }
  return typedPath.map((seg) => sanitizeKeySegment(String(seg))).join('.')
}

function allocateUniqueSecretKey(
  baseKey: string,
  plaintextValue: string,
  store: SecretStore,
  allocatedValues: Map<string, string>,
): string {
  let candidate = baseKey
  let suffix = FIRST_COLLISION_SUFFIX

  while (true) {
    const plannedValue = allocatedValues.get(candidate)
    const storedValue = store.get(candidate)
    const existingValue = plannedValue ?? storedValue
    if (existingValue === undefined || existingValue === plaintextValue) {
      allocatedValues.set(candidate, plaintextValue)
      return candidate
    }
    candidate = `${baseKey}-${String(suffix)}`
    suffix += 1
  }
}

function planPlaintextSecretMigrations(
  config: ElysiaRootConfig,
  issues: readonly ConfigValidationIssue[],
  store: SecretStore,
): readonly PlannedSecretMigration[] {
  const allocatedValues = new Map<string, string>()
  const seenPointers = new Set<string>()
  const plans: PlannedSecretMigration[] = []

  for (const issue of issues) {
    if (issue.code !== ConfigErrorCode.SECRET_PLAINTEXT || seenPointers.has(issue.jsonPointer)) {
      continue
    }
    seenPointers.add(issue.jsonPointer)
    const resolved = resolveTypedPathAndStringValue(config, issue.jsonPointer)
    if (resolved === null) continue
    const baseKey = buildSemanticBaseKey(resolved.typedPath, config)
    const secretKey = allocateUniqueSecretKey(baseKey, resolved.value, store, allocatedValues)
    plans.push({
      entry: Object.freeze({
        jsonPointer: issue.jsonPointer,
        secretKey,
        placeholder: `\${secret:${secretKey}}`,
      }),
      typedPath: resolved.typedPath,
      plaintextValue: resolved.value,
    })
  }

  return Object.freeze(plans)
}

function buildMigrateFailureResult(
  configPath: string,
  secretsPath: string,
): SecretMigrateCommandResult {
  return Object.freeze({
    exitCode: ExitCode.FATAL_STARTUP,
    configPath,
    secretsPath,
    items: Object.freeze([]),
    applied: false,
    backupPath: null,
  })
}

async function applySecretMigrations(params: {
  readonly configPath: string
  readonly rawText: string
  readonly secretsPath: string
  readonly backupDir?: string
  readonly store: SecretStore
  readonly plans: readonly PlannedSecretMigration[]
  readonly writeStdout: (line: string) => void
}): Promise<SecretMigrateCommandResult> {
  const edits: JsoncPatchOp[] = []
  for (const plan of params.plans) {
    if (params.store.get(plan.entry.secretKey) !== plan.plaintextValue) {
      await params.store.set(plan.entry.secretKey, plan.plaintextValue)
    }
    edits.push({ path: plan.typedPath, value: plan.entry.placeholder })
  }

  const writeResult = await writePatchedConfigFile({
    configPath: params.configPath,
    baseText: params.rawText,
    expectedRev: INITIAL_REVISION,
    currentRev: INITIAL_REVISION,
    edits,
    backupDir: params.backupDir,
  })

  params.writeStdout(
    `已迁移 ${String(params.plans.length)} 项明文密钥至 ${params.secretsPath}，并保注释更新 ${params.configPath}：`,
  )
  for (const plan of params.plans) {
    params.writeStdout(`  - ${plan.entry.jsonPointer} -> ${plan.entry.placeholder}`)
  }
  if (writeResult.backupPath !== undefined) {
    params.writeStdout(`修改前已备份原配置至：${writeResult.backupPath}`)
  }

  return Object.freeze({
    exitCode: ExitCode.OK,
    configPath: params.configPath,
    secretsPath: params.secretsPath,
    items: Object.freeze(params.plans.map((plan) => plan.entry)),
    applied: true,
    backupPath: writeResult.backupPath ?? null,
  })
}

async function loadConfigAndStoreForMigration(
  configPath: string,
  secretsPath: string,
  platform: NodeJS.Platform | undefined,
  writeStderr: (line: string) => void,
): Promise<{
  readonly rawText: string
  readonly parsed: Extract<ReturnType<typeof validateConfigDocument>, { readonly ok: true }>
  readonly store: SecretStore
} | null> {
  let rawText: string
  try {
    rawText = await fs.readFile(configPath, UTF8_ENCODING)
  } catch (error: unknown) {
    writeStderr(`读取配置文件失败（${configPath}）：${formatCliError(error)}`)
    return null
  }
  const parsed = validateConfigDocument(rawText, { filePath: configPath })
  if (!parsed.ok) {
    writeStderr(formatValidationIssues(parsed.issues))
    return null
  }
  const store = new SecretStore({
    filePath: secretsPath,
    platform,
    onPermissionWarning: (message) => {
      writeStderr(`[security] ${message}`)
    },
  })
  try {
    await store.load()
  } catch (error: unknown) {
    writeStderr(`加载密钥库失败（${secretsPath}）：${formatCliError(error)}`)
    return null
  }
  return { rawText, parsed, store }
}

function emitSecretMigrationPreview(
  configPath: string,
  secretsPath: string,
  plans: readonly PlannedSecretMigration[],
  writeStdout: (line: string) => void,
): SecretMigrateCommandResult {
  if (plans.length === 0) {
    writeStdout(`未在 ${configPath} 中检测到明文密钥，无需迁移。`)
  } else {
    writeStdout(`密钥迁移预览（--dry-run，共发现 ${String(plans.length)} 处明文密钥）：`)
    for (const plan of plans) {
      writeStdout(`  - ${plan.entry.jsonPointer} -> ${plan.entry.placeholder}`)
    }
    writeStdout('未修改文件；如需执行原子迁移，请附加 --apply 参数。')
  }
  return Object.freeze({
    exitCode: ExitCode.OK,
    configPath,
    secretsPath,
    items: Object.freeze(plans.map((plan) => plan.entry)),
    applied: false,
    backupPath: null,
  })
}

function scanPlaintextMigrationPlans(
  configPath: string,
  parsed: Extract<ReturnType<typeof validateConfigDocument>, { readonly ok: true }>,
  store: SecretStore,
  options: SecretMigrateCommandOptions | undefined,
): readonly PlannedSecretMigration[] {
  const extraSecretPointers = buildExtraSecretPointers(parsed.config, options?.extraSecretPointers)
  const scanOutcome = resolveConfigSecrets(parsed.config, {
    getSecret: (key) => store.get(key),
    env: options?.env ?? process.env,
    isStrictSecrets: true,
    filePath: configPath,
    rootNode: parsed.rootNode,
    lineStartOffsets: parsed.lineStartOffsets,
    extraSecretPointers,
  })
  return planPlaintextSecretMigrations(parsed.config, scanOutcome.issues, store)
}

/**
 * Scan `elysia.config.json` with `resolveConfigSecrets(..., { isStrictSecrets: true })` to
 * locate all plaintext secret fields, generate semantic secret keys in {@link SecretStore},
 * and atomically rewrite the config preserving comments via {@link writePatchedConfigFile}.
 *
 * Defaults to preview (`--dry-run`); pass `isApply: true` (`--apply`) to persist changes.
 *
 * @param options - Config/secrets paths, `--dry-run` / `--apply` flags, and output hooks.
 * @returns Frozen {@link SecretMigrateCommandResult} with zero plaintext values.
 */
export async function runSecretMigrateCommand(
  options?: SecretMigrateCommandOptions,
): Promise<SecretMigrateCommandResult> {
  const cwd = options?.cwd ?? process.cwd()
  const configPath = path.resolve(cwd, options?.configPath ?? DEFAULT_CONFIG_FILENAME)
  const secretsPath =
    options?.secretsPath !== undefined
      ? path.resolve(cwd, options.secretsPath)
      : resolveDefaultSecretsPath(configPath)
  const { writeStdout, writeStderr } = resolveCliOutputWriters(options)

  const loaded = await loadConfigAndStoreForMigration(
    configPath,
    secretsPath,
    options?.platform,
    writeStderr,
  )
  if (loaded === null) return buildMigrateFailureResult(configPath, secretsPath)

  const plans = scanPlaintextMigrationPlans(configPath, loaded.parsed, loaded.store, options)
  if (plans.length === 0 || options?.isApply !== true) {
    return emitSecretMigrationPreview(configPath, secretsPath, plans, writeStdout)
  }

  return applySecretMigrations({
    configPath,
    rawText: loaded.rawText,
    secretsPath,
    backupDir: options.backupDir !== undefined ? path.resolve(cwd, options.backupDir) : undefined,
    store: loaded.store,
    plans,
    writeStdout,
  })
}
