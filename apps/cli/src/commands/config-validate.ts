import fs from 'node:fs/promises'
import path from 'node:path'
import {
  ConfigErrorCode,
  type ConfigValidationIssue,
  formatValidationIssues,
  isStrictSecretModeEnabled,
  readErrnoCode,
  resolveConfigSecrets,
  resolveDefaultSecretsPath,
  SecretStore,
  validateConfigDocument,
} from '@elysia-ai/kernel'
import {
  type CliOutputOptions,
  ExitCode,
  formatCliError,
  resolveCliOutputWriters,
} from '../exit-codes.ts'
import { DEFAULT_CONFIG_FILENAME } from './init.ts'

const UTF8_ENCODING = 'utf8'
const ENOENT_ERRNO = 'ENOENT'
const EISDIR_ERRNO = 'EISDIR'
const FIRST_LINE_OR_COLUMN = 1
const ROOT_POINTER = ''

/**
 * Options accepted by {@link runConfigValidateCommand}.
 */
export interface ConfigValidateOptions extends CliOutputOptions {
  /** Explicit path to `elysia.config.json` (defaults to `<cwd>/elysia.config.json`). */
  readonly configPath?: string
  /** Base working directory used when resolving relative paths (defaults to `process.cwd()`). */
  readonly cwd?: string
  /** Optional override path to `data/secrets.json`. */
  readonly secretsPath?: string
  /** Optional environment map overriding `process.env` for deterministic validation tests. */
  readonly env?: Readonly<Record<string, string | undefined>>
}

/**
 * Structured outcome returned by {@link runConfigValidateCommand}.
 */
export interface ConfigValidateResult {
  /** Deterministic CLI exit code (`0` when valid, `1` on syntax/schema/secret errors). */
  readonly exitCode: ExitCode
  /** Resolved absolute path to the validated configuration file. */
  readonly configPath: string
  /** `true` when JSONC syntax, Zod v4 schema, and secret checks all pass. */
  readonly isValid: boolean
  /** Blocking syntax, schema, or secret validation issues. */
  readonly issues: readonly ConfigValidationIssue[]
  /** Non-blocking warnings (for example dev-mode plaintext secrets or loose POSIX permissions). */
  readonly warnings: readonly ConfigValidationIssue[]
}

function createReadFailureIssue(configPath: string, error: unknown): ConfigValidationIssue {
  const errnoCode = readErrnoCode(error)
  if (errnoCode === EISDIR_ERRNO) {
    return {
      code: ConfigErrorCode.SYNTAX_ERROR,
      filePath: configPath,
      line: FIRST_LINE_OR_COLUMN,
      column: FIRST_LINE_OR_COLUMN,
      jsonPointer: ROOT_POINTER,
      message: `指定路径是一个目录而非配置文件：${configPath}`,
      suggestion: `请传入具体配置文件路径（例如 ${path.join(configPath, DEFAULT_CONFIG_FILENAME)}）。`,
    }
  }
  const isMissing = errnoCode === ENOENT_ERRNO
  return {
    code: ConfigErrorCode.SYNTAX_ERROR,
    filePath: configPath,
    line: FIRST_LINE_OR_COLUMN,
    column: FIRST_LINE_OR_COLUMN,
    jsonPointer: ROOT_POINTER,
    message: isMissing
      ? `找不到配置文件：${configPath}`
      : `读取配置文件失败：${formatCliError(error)}`,
    suggestion: isMissing
      ? '请先执行 `elysia init` 生成初始配置文件，或通过参数指定正确的配置文件路径。'
      : '请检查文件读取权限与磁盘状态后重试。',
  }
}

function createSecretsStoreIssue(secretsPath: string, error: unknown): ConfigValidationIssue {
  return {
    code: ConfigErrorCode.VALIDATION_FAILED,
    filePath: secretsPath,
    line: FIRST_LINE_OR_COLUMN,
    column: FIRST_LINE_OR_COLUMN,
    jsonPointer: ROOT_POINTER,
    message: `密钥库文件损坏或无法加载：${formatCliError(error)}`,
    suggestion:
      '请检查 `data/secrets.json` 是否为合法的 `{ "version": 1, "secrets": { ... } }` JSON。',
  }
}

function buildFailureResult(
  configPath: string,
  issues: readonly ConfigValidationIssue[],
  warnings: readonly ConfigValidationIssue[],
  writeStderr: (line: string) => void,
): ConfigValidateResult {
  writeStderr(formatValidationIssues(issues))
  return Object.freeze({
    exitCode: ExitCode.FATAL_STARTUP,
    configPath,
    isValid: false,
    issues: Object.freeze([...issues]),
    warnings: Object.freeze([...warnings]),
  })
}

async function loadSecretsForValidation(
  secretsPath: string,
  warnings: ConfigValidationIssue[],
): Promise<
  | { readonly ok: true; readonly store: SecretStore }
  | { readonly ok: false; readonly issue: ConfigValidationIssue }
> {
  const store = new SecretStore({
    filePath: secretsPath,
    onPermissionWarning(warningMessage) {
      warnings.push({
        code: ConfigErrorCode.VALIDATION_FAILED,
        filePath: secretsPath,
        line: FIRST_LINE_OR_COLUMN,
        column: FIRST_LINE_OR_COLUMN,
        jsonPointer: ROOT_POINTER,
        message: warningMessage,
      })
    },
  })
  try {
    await store.load()
    return { ok: true, store }
  } catch (error: unknown) {
    return { ok: false, issue: createSecretsStoreIssue(secretsPath, error) }
  }
}

async function validateParsedConfigAndSecrets(
  rawText: string,
  configPath: string,
  secretsPath: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<
  | {
      readonly ok: true
      readonly entryCount: number
      readonly warnings: readonly ConfigValidationIssue[]
    }
  | {
      readonly ok: false
      readonly issues: readonly ConfigValidationIssue[]
      readonly warnings: readonly ConfigValidationIssue[]
    }
> {
  const parsedOutcome = validateConfigDocument(rawText, { filePath: configPath })
  if (!parsedOutcome.ok) {
    return { ok: false, issues: parsedOutcome.issues, warnings: [] }
  }

  const warnings: ConfigValidationIssue[] = []
  const loadedSecrets = await loadSecretsForValidation(secretsPath, warnings)
  if (!loadedSecrets.ok) {
    return { ok: false, issues: [loadedSecrets.issue], warnings }
  }

  const secretOutcome = resolveConfigSecrets(parsedOutcome.config, {
    getSecret: (key) => loadedSecrets.store.get(key),
    env,
    isStrictSecrets: isStrictSecretModeEnabled(parsedOutcome.config.runtime.strictSecrets, env),
    filePath: configPath,
    rootNode: parsedOutcome.rootNode,
    lineStartOffsets: parsedOutcome.lineStartOffsets,
  })
  warnings.push(...secretOutcome.warnings)

  if (secretOutcome.issues.length > 0) {
    return { ok: false, issues: secretOutcome.issues, warnings }
  }
  return { ok: true, entryCount: parsedOutcome.config.entries.length, warnings }
}

/**
 * Perform offline validation of `elysia.config.json`:
 * 1. JSONC syntax parsing and CST offset indexing;
 * 2. Synchronous Zod v4 `.strict()` schema and `when` expression validation;
 * 3. `${secret:*}` / `${env:*}` resolution and strict plaintext secret enforcement.
 *
 * Prints `file:line:column` + RFC 6901 JSON Pointer + actionable suggestions on error.
 *
 * @param options - Configuration path, secrets store override, env map, and output sinks.
 * @returns Frozen {@link ConfigValidateResult} with exit code `0` or `1`.
 */
export async function runConfigValidateCommand(
  options?: ConfigValidateOptions,
): Promise<ConfigValidateResult> {
  const baseDir = options?.cwd ?? process.cwd()
  const configPath = path.resolve(baseDir, options?.configPath ?? DEFAULT_CONFIG_FILENAME)
  const secretsPath =
    options?.secretsPath !== undefined
      ? path.resolve(baseDir, options.secretsPath)
      : resolveDefaultSecretsPath(configPath)
  const env = options?.env ?? process.env
  const { writeStdout, writeStderr } = resolveCliOutputWriters(options)

  let rawText: string
  try {
    rawText = await fs.readFile(configPath, UTF8_ENCODING)
  } catch (error: unknown) {
    return buildFailureResult(
      configPath,
      [createReadFailureIssue(configPath, error)],
      [],
      writeStderr,
    )
  }

  const evaluation = await validateParsedConfigAndSecrets(rawText, configPath, secretsPath, env)
  if (!evaluation.ok) {
    return buildFailureResult(configPath, evaluation.issues, evaluation.warnings, writeStderr)
  }

  for (const warning of evaluation.warnings) {
    writeStderr(
      `[WARN] ${warning.filePath}:${String(warning.line)}:${String(warning.column)} ${warning.message}`,
    )
  }
  writeStdout(`配置校验通过：${configPath}（条目数：${String(evaluation.entryCount)}）`)

  return Object.freeze({
    exitCode: ExitCode.OK,
    configPath,
    isValid: true,
    issues: Object.freeze([]),
    warnings: Object.freeze(evaluation.warnings),
  })
}
