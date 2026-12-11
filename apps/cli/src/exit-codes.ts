import { ElysiaError, ErrorDomain } from '@elysia-ai/kernel'

const CLI_INVALID_ARGS_CODE = 'CLI_INVALID_ARGS' as const
const HTTP_STATUS_BAD_REQUEST = 400

/**
 * Deterministic process exit codes recognized by `@elysia-ai/cli` and its supervisor.
 *
 * - `0` (`OK`): clean graceful shutdown via `shutdownKernel`.
 * - `1` (`FATAL_STARTUP`): unrecoverable startup/config error (never auto-restarted).
 * - `2` (`RUNTIME_CRASH`): unrecoverable post-ready runtime crash (restarted with crash backoff).
 * - `51` (`CONTROLLED_RELOAD`): planned L2 reload (restarted immediately with zero backoff).
 * - `52` (`FORCED_HALT`): emergency safety halt (never auto-restarted).
 */
export const ExitCode = {
  OK: 0,
  FATAL_STARTUP: 1,
  RUNTIME_CRASH: 2,
  CONTROLLED_RELOAD: 51,
  FORCED_HALT: 52,
} as const

/** Union of all authoritative Elysia-AI CLI exit codes. */
export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode]

const VALID_EXIT_CODES: ReadonlySet<number> = new Set<number>(Object.values(ExitCode))

/**
 * Resolved line writers used by CLI commands to emit stdout/stderr diagnostics.
 */
export interface CliOutputWriters {
  /** Emit a single line to standard output. */
  readonly writeStdout: (message: string) => void
  /** Emit a single line to standard error. */
  readonly writeStderr: (message: string) => void
}

/**
 * Optional CLI output writer overrides accepted by CLI command option bags.
 */
export interface CliOutputOptions {
  /** Optional stdout line writer (defaults to `process.stdout.write`). */
  readonly writeStdout?: (message: string) => void
  /** Optional stderr line writer (defaults to `process.stderr.write`). */
  readonly writeStderr?: (message: string) => void
}

/**
 * Narrow an arbitrary numeric status code to an authoritative {@link ExitCode}.
 *
 * @param code - Numeric process or shutdown exit code.
 * @returns `true` when `code` is one of `0`, `1`, `2`, `51`, or `52`.
 */
export function isExitCode(code: number): code is ExitCode {
  return VALID_EXIT_CODES.has(code)
}

/**
 * Resolve concrete CLI stdout/stderr line writers with `process.stdout`/`process.stderr` defaults.
 *
 * @param options - Optional custom writers injected by callers or tests.
 * @returns Resolved {@link CliOutputWriters}.
 */
export function resolveCliOutputWriters(options?: CliOutputOptions): CliOutputWriters {
  return {
    writeStdout: options?.writeStdout ?? ((line: string) => process.stdout.write(`${line}\n`)),
    writeStderr: options?.writeStderr ?? ((line: string) => process.stderr.write(`${line}\n`)),
  }
}

/**
 * Extract a concise human-readable error message from an unknown thrown value.
 *
 * @param error - Unknown caught error or rejection value.
 * @returns Message text suitable for CLI stderr reporting.
 */
export function formatCliError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Construct a structured {@link ElysiaError} for CLI flag/argument usage errors.
 *
 * @param message - Human-readable CLI usage error description.
 * @returns Structured {@link ElysiaError} with code `CLI_INVALID_ARGS`.
 */
export function createCliUsageError(message: string): ElysiaError {
  return new ElysiaError({
    code: CLI_INVALID_ARGS_CODE,
    domain: ErrorDomain.KERNEL,
    message,
    httpStatus: HTTP_STATUS_BAD_REQUEST,
    retryable: false,
  })
}

/**
 * Read the required argument value following a CLI option flag (such as `--config` or `--secrets`).
 *
 * @param argv - Command argument array.
 * @param flagIndex - Index of the option flag token inside `argv`.
 * @param flagName - Flag label included in the error message when missing.
 * @returns Non-flag argument value at `flagIndex + 1`.
 * @throws {ElysiaError} When the value is missing or starts with `'-'`.
 */
export function readNextFlagValue(
  argv: readonly string[],
  flagIndex: number,
  flagName: string,
): string {
  const value = argv[flagIndex + 1]
  if (value === undefined || value.startsWith('-')) {
    throw createCliUsageError(`选项 ${flagName} 缺少参数值`)
  }
  return value
}
