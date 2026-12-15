import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  createSqliteConnection,
  DbDialect,
  extractDatabaseUrlSecrets,
  redactDatabaseUrl,
  resolveConfiguredDialect,
  resolveSqliteFilename,
  sanitizeDatabaseErrorMessage,
} from '@elysia-ai/database'
import {
  createSecretRedactor,
  isStrictSecretModeEnabled,
  readErrnoCode,
  resolveConfigSecrets,
  resolveDefaultSecretsPath,
  type SecretRedactor,
  SecretStore,
  validateConfigDocument,
} from '@elysia-ai/kernel'
import {
  type CliOutputOptions,
  ExitCode,
  readNextFlagValue,
  resolveCliOutputWriters,
} from '../exit-codes.ts'
import { DEFAULT_CONFIG_FILENAME } from './init.ts'

/** Default cursor pagination batch size used while streaming `agent_events`. */
export const DEFAULT_EXPORT_SESSION_BATCH_SIZE = 500

const DEFAULT_SQLITE_URL = 'file:./data/elysia.db'
const EXPORT_SCHEMA_VERSION = 1 as const
const UTF8_ENCODING = 'utf8'
const NEWLINE_CHAR = '\n'
const TEMP_SUFFIX_BYTES = 6
const RENAME_MAX_ATTEMPTS = 10
const RENAME_BACKOFF_STEP_MS = 25
const RETRYABLE_RENAME_ERRNOS: ReadonlySet<string> = new Set(['EACCES', 'EBUSY', 'EPERM'])
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/

/** Authoritative line 1 metadata header emitted by `elysia export-session`. */
export interface SessionExportMetaLine {
  readonly _meta: true
  readonly schemaVersion: 1
  readonly sessionId: string
  readonly conversationKey: string
  readonly platform: string
  readonly exportedAt: number
  readonly lastSeq: number
}

/** Authoritative redacted event line emitted by `elysia export-session`. */
export interface SessionExportEventLine {
  readonly seq: number
  readonly turnId: string
  readonly stepId: string | null
  readonly type: string
  readonly surface: 'append' | 'replace' | 'ephemeral'
  readonly payload: Readonly<Record<string, unknown>>
  readonly createdAt: number
}

/** Discriminated union of lines contained in an exported `.jsonl` session archive. */
export type SessionExportLine = SessionExportMetaLine | SessionExportEventLine

/** Options accepted by {@link runExportSessionCommand}. */
export interface ExportSessionOptions extends CliOutputOptions {
  /** Target `agent_sessions.id` to export. */
  readonly sessionId: string
  /** Optional output file path (streams to stdout when omitted). */
  readonly outPath?: string
  /** Optional path to `elysia.config.json` (defaults to `<cwd>/elysia.config.json`). */
  readonly configPath?: string
  /** Optional explicit SQLite database path overriding `database.url` from config. */
  readonly dbPath?: string
  /** Optional override path to `data/secrets.json`. */
  readonly secretsPath?: string
  /** Base working directory (defaults to `process.cwd()`). */
  readonly cwd?: string
  /** Cursor pagination batch size (defaults to `500`). */
  readonly batchSize?: number
  /** Optional environment variable map overriding `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Optional additional plaintext secrets registered into the redactor before export. */
  readonly extraSecrets?: readonly string[]
  /** Optional pre-configured {@link SecretRedactor} override. */
  readonly redactor?: SecretRedactor
  /** Optional wall-clock timestamp override returning UTC milliseconds. */
  readonly now?: () => number
}

/** Structured summary returned by {@link runExportSessionCommand}. */
export interface ExportSessionResult {
  /** Deterministic CLI exit code (`0` on success, `1` on error or missing session). */
  readonly exitCode: ExitCode
  /** Exported session identifier. */
  readonly sessionId: string
  /** Written file path when `--out` was supplied, or `null` when streamed to stdout. */
  readonly outputPath: string | null
  /** Number of event lines emitted after the `_meta` header. */
  readonly eventCount: number
  /** Highest exported event sequence number (`0` when session has no events). */
  readonly lastSeq: number
  /** UTC millisecond timestamp recorded on the `_meta` header. */
  readonly exportedAt: number
}

interface RawSessionRow {
  readonly id: string
  readonly conversation_key: string
  readonly platform: string
  readonly last_seq: number
}

interface RawEventRow {
  readonly seq: number
  readonly turn_id: string
  readonly step_id: string | null
  readonly type: string
  readonly surface: 'append' | 'replace' | 'ephemeral'
  readonly payload_json: string
  readonly created_at: number
}

interface AtomicLineSink {
  writeLine(line: string): Promise<void>
  commit(): Promise<void>
  abort(): Promise<void>
}

async function sleepMs(durationMs: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, durationMs)
  })
}

async function renameWithWindowsRetry(tempPath: string, targetPath: string): Promise<void> {
  for (let attempt = 1; attempt <= RENAME_MAX_ATTEMPTS; attempt += 1) {
    try {
      await fs.rename(tempPath, targetPath)
      return
    } catch (error: unknown) {
      const code = readErrnoCode(error)
      const isRetryable = code !== undefined && RETRYABLE_RENAME_ERRNOS.has(code)
      if (!isRetryable || attempt === RENAME_MAX_ATTEMPTS) {
        throw error
      }
      await sleepMs(RENAME_BACKOFF_STEP_MS * attempt)
    }
  }
}

async function openAtomicFileLineSink(outputPath: string): Promise<AtomicLineSink> {
  const targetDir = path.dirname(outputPath)
  await fs.mkdir(targetDir, { recursive: true })
  const tempPath = path.join(
    targetDir,
    `.${path.basename(outputPath)}.${String(process.pid)}.${randomBytes(TEMP_SUFFIX_BYTES).toString('hex')}.tmp`,
  )
  const fileHandle = await fs.open(tempPath, 'w')
  let isClosed = false

  return {
    async writeLine(line: string): Promise<void> {
      await fileHandle.write(`${line}${NEWLINE_CHAR}`, undefined, UTF8_ENCODING)
    },
    async commit(): Promise<void> {
      await fileHandle.sync()
      await fileHandle.close()
      isClosed = true
      await renameWithWindowsRetry(tempPath, outputPath)
    },
    async abort(): Promise<void> {
      if (!isClosed) {
        await fileHandle.close().catch(() => undefined)
        isClosed = true
      }
      await fs.unlink(tempPath).catch(() => undefined)
    },
  }
}

function createStdoutLineSink(writeStdout: (line: string) => void): AtomicLineSink {
  return {
    async writeLine(line: string): Promise<void> {
      writeStdout(line)
    },
    async commit(): Promise<void> {},
    async abort(): Promise<void> {},
  }
}

interface ResolvedExportTarget {
  readonly dialect: DbDialect
  readonly dbTarget: string
  readonly urlSecrets: readonly string[]
  readonly redactor: SecretRedactor
}

async function loadConfigDatabaseTarget(
  configPath: string,
  store: SecretStore,
  env: Readonly<Record<string, string | undefined>>,
): Promise<{
  readonly dbUrl: string
  readonly configuredDialect: DbDialect | undefined
  readonly resolvedSecretValues: readonly string[]
}> {
  try {
    const rawJsonc = await fs.readFile(configPath, UTF8_ENCODING)
    const parsed = validateConfigDocument(rawJsonc, { filePath: configPath })
    if (!parsed.ok) {
      return { dbUrl: DEFAULT_SQLITE_URL, configuredDialect: undefined, resolvedSecretValues: [] }
    }
    const resolved = resolveConfigSecrets(parsed.config, {
      getSecret: (key) => store.get(key),
      env,
      isStrictSecrets: isStrictSecretModeEnabled(parsed.config.runtime.strictSecrets, env),
      filePath: configPath,
    })
    return {
      dbUrl: resolved.resolvedConfig.database.url,
      configuredDialect: parsed.config.database.dialect,
      resolvedSecretValues: resolved.resolvedSecretValues,
    }
  } catch {
    return { dbUrl: DEFAULT_SQLITE_URL, configuredDialect: undefined, resolvedSecretValues: [] }
  }
}

async function resolveDatabaseAndRedactor(options: {
  readonly configPath: string
  readonly secretsPath: string
  readonly explicitDbPath?: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly extraSecrets?: readonly string[]
  readonly customRedactor?: SecretRedactor
  readonly writeStderr: (line: string) => void
}): Promise<ResolvedExportTarget> {
  const store = new SecretStore({
    filePath: options.secretsPath,
    onPermissionWarning: (message) => {
      options.writeStderr(`[security] ${message}`)
    },
  })
  await store.load().catch(() => undefined)
  const configTarget = await loadConfigDatabaseTarget(options.configPath, store, options.env)
  const rawTargetUrl = options.explicitDbPath ?? configTarget.dbUrl
  const urlSecrets = extractDatabaseUrlSecrets(rawTargetUrl)
  const secretValues = [
    ...(options.extraSecrets ?? []),
    ...store.listValues(),
    ...configTarget.resolvedSecretValues,
    ...urlSecrets,
  ]

  const redactor = options.customRedactor ?? createSecretRedactor(secretValues)
  if (options.customRedactor !== undefined) {
    for (const secret of secretValues) {
      options.customRedactor.register(secret)
    }
  }
  const dialect = resolveConfiguredDialect(
    rawTargetUrl,
    options.explicitDbPath !== undefined ? undefined : configTarget.configuredDialect,
  )
  const dbTarget =
    dialect === DbDialect.SQLITE
      ? resolveSqliteFilename(rawTargetUrl, path.dirname(options.configPath))
      : rawTargetUrl
  return { dialect, dbTarget, urlSecrets, redactor }
}

function buildRedactedEventLine(
  row: RawEventRow,
  redactor: SecretRedactor,
): SessionExportEventLine {
  const parsedPayload = JSON.parse(row.payload_json) as unknown
  const redactedPayload = redactor.redactValue(parsedPayload) as Record<string, unknown>
  return {
    seq: row.seq,
    turnId: redactor.redactString(row.turn_id),
    stepId: row.step_id !== null ? redactor.redactString(row.step_id) : null,
    type: redactor.redactString(row.type),
    surface: row.surface,
    payload: redactedPayload,
    createdAt: row.created_at,
  }
}

function parsePositiveBatchSizeFlag(rawBatch: string): number {
  if (!POSITIVE_INT_PATTERN.test(rawBatch)) {
    throw new Error(`无效的 --batch-size 参数："${rawBatch}"`)
  }
  return Number(rawBatch)
}

interface MutableExportArgsState {
  sessionId: string | undefined
  outPath: string | undefined
  configPath: string | undefined
  dbPath: string | undefined
  secretsPath: string | undefined
  batchSize: number | undefined
}

function consumeExportArgToken(
  argv: readonly string[],
  index: number,
  state: MutableExportArgsState,
): number {
  const token = argv[index]
  if (token === undefined) return 0
  switch (token) {
    case '--out':
    case '-o':
      state.outPath = readNextFlagValue(argv, index, token)
      return 1
    case '--config':
    case '-c':
      state.configPath = readNextFlagValue(argv, index, token)
      return 1
    case '--db':
      state.dbPath = readNextFlagValue(argv, index, token)
      return 1
    case '--secrets':
      state.secretsPath = readNextFlagValue(argv, index, token)
      return 1
    case '--batch-size':
      state.batchSize = parsePositiveBatchSizeFlag(readNextFlagValue(argv, index, token))
      return 1
    default:
      if (token.startsWith('-')) throw new Error(`未知 export-session 选项："${token}"`)
      if (state.sessionId !== undefined) throw new Error(`多余的位置参数："${token}"`)
      state.sessionId = token
      return 0
  }
}

/**
 * Parse CLI arguments accepted by `elysia export-session <sessionId> [--out <path>]`.
 *
 * @param argv - Raw arguments following `export-session`.
 * @returns Parsed {@link ExportSessionOptions} subset.
 */
export function parseExportSessionArgs(
  argv: readonly string[],
): Omit<ExportSessionOptions, 'cwd' | 'env'> {
  const state: MutableExportArgsState = {
    sessionId: undefined,
    outPath: undefined,
    configPath: undefined,
    dbPath: undefined,
    secretsPath: undefined,
    batchSize: undefined,
  }
  for (let index = 0; index < argv.length; index += 1) {
    index += consumeExportArgToken(argv, index, state)
  }
  if (state.sessionId === undefined) {
    throw new Error(
      '缺少必需参数 <sessionId>（用法：elysia export-session <sessionId> [--out <path>]）',
    )
  }
  return { ...state, sessionId: state.sessionId }
}

async function streamRedactedEventsToSink(params: {
  readonly connection: ReturnType<typeof createSqliteConnection>
  readonly sessionRow: RawSessionRow
  readonly snapshotMaxSeq: number
  readonly batchSize: number
  readonly exportedAt: number
  readonly redactor: SecretRedactor
  readonly sink: AtomicLineSink
}): Promise<{ readonly eventCount: number; readonly lastSeq: number }> {
  const metaLine: SessionExportMetaLine = {
    _meta: true,
    schemaVersion: EXPORT_SCHEMA_VERSION,
    sessionId: params.sessionRow.id,
    conversationKey: params.redactor.redactString(params.sessionRow.conversation_key),
    platform: params.redactor.redactString(params.sessionRow.platform),
    exportedAt: params.exportedAt,
    lastSeq: params.snapshotMaxSeq,
  }
  await params.sink.writeLine(JSON.stringify(metaLine))

  const batchStmt = params.connection.raw.prepare(
    'SELECT seq, turn_id, step_id, type, surface, payload_json, created_at ' +
      'FROM agent_events WHERE session_id = ? AND seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?',
  )
  let cursorSeq = 0
  let eventCount = 0

  while (cursorSeq < params.snapshotMaxSeq) {
    const batch = batchStmt.all(
      params.sessionRow.id,
      cursorSeq,
      params.snapshotMaxSeq,
      params.batchSize,
    ) as RawEventRow[]
    if (batch.length === 0) break
    for (const row of batch) {
      await params.sink.writeLine(JSON.stringify(buildRedactedEventLine(row, params.redactor)))
      cursorSeq = row.seq
      eventCount += 1
    }
  }

  return { eventCount, lastSeq: cursorSeq }
}

function buildExportFailureResult(
  sessionId: string,
  outputPath: string | null,
  exportedAt: number,
): ExportSessionResult {
  return Object.freeze({
    exitCode: ExitCode.FATAL_STARTUP,
    sessionId,
    outputPath,
    eventCount: 0,
    lastSeq: 0,
    exportedAt,
  })
}

function readSessionSnapshotMeta(
  connection: ReturnType<typeof createSqliteConnection>,
  sessionId: string,
): { readonly sessionRow: RawSessionRow; readonly snapshotMaxSeq: number } | null {
  const sessionRow = connection.raw
    .prepare('SELECT id, conversation_key, platform, last_seq FROM agent_sessions WHERE id = ?')
    .get(sessionId) as RawSessionRow | undefined
  if (sessionRow === undefined) return null
  const maxSeqRow = connection.raw
    .prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM agent_events WHERE session_id = ?')
    .get(sessionRow.id) as { readonly maxSeq: number }
  return { sessionRow, snapshotMaxSeq: Math.max(sessionRow.last_seq, maxSeqRow.maxSeq) }
}

interface SessionExportDbParams {
  readonly dbFilename: string
  readonly urlSecrets: readonly string[]
  readonly sessionId: string
  readonly resolvedOutPath: string | null
  readonly batchSize: number
  readonly exportedAt: number
  readonly redactor: SecretRedactor
  readonly writeStdout: (line: string) => void
  readonly writeStderr: (line: string) => void
}

async function executeSessionExportFromDb(
  params: SessionExportDbParams,
): Promise<ExportSessionResult> {
  let connection: ReturnType<typeof createSqliteConnection> | undefined
  let sink: AtomicLineSink | undefined
  try {
    connection = createSqliteConnection({ filename: params.dbFilename, isReadonly: true })
    const snapshot = readSessionSnapshotMeta(connection, params.sessionId)
    if (snapshot === null) {
      params.writeStderr(`找不到会话："${params.sessionId}"`)
      return buildExportFailureResult(params.sessionId, params.resolvedOutPath, params.exportedAt)
    }

    sink =
      params.resolvedOutPath !== null
        ? await openAtomicFileLineSink(params.resolvedOutPath)
        : createStdoutLineSink(params.writeStdout)
    const stats = await streamRedactedEventsToSink({
      connection,
      sessionRow: snapshot.sessionRow,
      snapshotMaxSeq: snapshot.snapshotMaxSeq,
      batchSize: params.batchSize,
      exportedAt: params.exportedAt,
      redactor: params.redactor,
      sink,
    })
    await sink.commit()

    return Object.freeze({
      exitCode: ExitCode.OK,
      sessionId: snapshot.sessionRow.id,
      outputPath: params.resolvedOutPath,
      eventCount: stats.eventCount,
      lastSeq: stats.lastSeq,
      exportedAt: params.exportedAt,
    })
  } catch (error: unknown) {
    await sink?.abort()
    const safeError = params.redactor.redactString(
      sanitizeDatabaseErrorMessage(error, params.urlSecrets),
    )
    params.writeStderr(`导出会话失败：${safeError}`)
    return buildExportFailureResult(params.sessionId, params.resolvedOutPath, params.exportedAt)
  } finally {
    await connection?.close()
  }
}

/**
 * Stream a single `agent_sessions` event history in ascending `seq` cursor batches as
 * secret-redacted `.jsonl` (header line + N event lines) to stdout or an atomically written file.
 *
 * @param options - Session ID, optional `--out` path, config/DB overrides, and redactor.
 * @returns Frozen {@link ExportSessionResult}.
 */
export async function runExportSessionCommand(
  options: ExportSessionOptions,
): Promise<ExportSessionResult> {
  const cwd = options.cwd ?? process.cwd()
  const configPath = path.resolve(cwd, options.configPath ?? DEFAULT_CONFIG_FILENAME)
  const secretsPath =
    options.secretsPath !== undefined
      ? path.resolve(cwd, options.secretsPath)
      : resolveDefaultSecretsPath(configPath)
  const resolvedOutPath = options.outPath !== undefined ? path.resolve(cwd, options.outPath) : null
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_EXPORT_SESSION_BATCH_SIZE)
  const exportedAt = (options.now ?? Date.now)()
  const { writeStdout, writeStderr } = resolveCliOutputWriters(options)

  let resolved: ResolvedExportTarget
  try {
    resolved = await resolveDatabaseAndRedactor({
      configPath,
      secretsPath,
      explicitDbPath: options.dbPath,
      env: options.env ?? process.env,
      extraSecrets: options.extraSecrets,
      customRedactor: options.redactor,
      writeStderr,
    })
  } catch (error: unknown) {
    writeStderr(`导出会话失败：${sanitizeDatabaseErrorMessage(error)}`)
    return buildExportFailureResult(options.sessionId, resolvedOutPath, exportedAt)
  }

  if (resolved.dialect !== DbDialect.SQLITE) {
    writeStderr(
      `离线 export-session 仅支持 SQLite 文件直读，检测到 PostgreSQL 目标：${redactDatabaseUrl(resolved.dbTarget)}`,
    )
    return buildExportFailureResult(options.sessionId, resolvedOutPath, exportedAt)
  }

  return executeSessionExportFromDb({
    dbFilename: resolved.dbTarget,
    urlSecrets: resolved.urlSecrets,
    sessionId: options.sessionId,
    resolvedOutPath,
    batchSize,
    exportedAt,
    redactor: resolved.redactor,
    writeStdout,
    writeStderr,
  })
}
