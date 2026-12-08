/** HTTP status used when {@link ElysiaError} callers omit an explicit status. */
const DEFAULT_ERROR_HTTP_STATUS = 500

/** HTTP status used when {@link SessionUserError} callers omit an explicit status. */
const DEFAULT_USER_ERROR_HTTP_STATUS = 400

/** Error class name assigned to {@link ElysiaError} instances. */
const ELYSIA_ERROR_NAME = 'ElysiaError'

/** Error class name assigned to {@link SessionUserError} instances. */
const SESSION_USER_ERROR_NAME = 'SessionUserError'

/**
 * Authoritative 9 error domains across Elysia-AI layers.
 *
 * Every structured framework or plugin error belongs to one of these domains
 * so logs, HTTP responses, and diagnostics can classify failures uniformly.
 */
export const ErrorDomain = {
  KERNEL: 'kernel',
  CONFIG: 'config',
  PROTOCOL: 'protocol',
  RUNTIME: 'runtime',
  PERM: 'perm',
  FILTER: 'filter',
  AGENT: 'agent',
  TOOL: 'tool',
  WEBUI: 'webui',
} as const

/** Union of all valid {@link ErrorDomain} string values. */
export type ErrorDomain = (typeof ErrorDomain)[keyof typeof ErrorDomain]

/**
 * Authoritative error codes owned by `@elysia-ai/kernel`.
 */
export const KernelErrorCode = {
  INACTIVE_EFFECT: 'KERNEL_INACTIVE_EFFECT',
  SERVICE_UNAVAILABLE: 'KERNEL_SERVICE_UNAVAILABLE',
  DEPENDENCY_CYCLE: 'KERNEL_DEPENDENCY_CYCLE',
  RECONCILE_FAILED: 'KERNEL_RECONCILE_FAILED',
  INVALID_SCOPE_PATH: 'KERNEL_INVALID_SCOPE_PATH',
  SCOPE_WIDENING_VIOLATION: 'KERNEL_SCOPE_WIDENING_VIOLATION',
} as const

/** Union of all valid {@link KernelErrorCode} values. */
export type KernelErrorCode = (typeof KernelErrorCode)[keyof typeof KernelErrorCode]

/**
 * Construction options for {@link ElysiaError}.
 */
export interface ElysiaErrorOptions {
  /** Stable machine-readable code formatted as `<DOMAIN>_<CATEGORY>_<DETAIL>`. */
  readonly code: string
  /** Architectural domain that owns this error. */
  readonly domain: ErrorDomain
  /** Developer-facing diagnostic message. */
  readonly message: string
  /** Mapped HTTP status code (defaults to `500`). */
  readonly httpStatus?: number
  /** Whether automated callers may safely retry the failed operation (defaults to `false`). */
  readonly retryable?: boolean
  /** Optional i18n message key for user-facing localization. */
  readonly userMessageKey?: string
  /** Optional interpolation parameters paired with `userMessageKey`. */
  readonly userMessageParams?: Readonly<Record<string, unknown>>
  /** Optional structured diagnostic context attached to logs and error payloads. */
  readonly details?: Readonly<Record<string, unknown>>
  /** Optional underlying cause preserved on `Error.cause`. */
  readonly cause?: unknown
}

/**
 * Unified root error class for all Elysia-AI framework and plugin failures.
 *
 * Carries a stable error code, domain classification, HTTP status mapping,
 * retryability hint, and optional structured details.
 */
export class ElysiaError extends Error {
  /** Stable machine-readable error code. */
  readonly code: string
  /** Architectural domain that owns this error. */
  readonly domain: ErrorDomain
  /** Mapped HTTP status code for API and control-plane responses. */
  readonly httpStatus: number
  /** Whether automated retry is safe for this failure. */
  readonly retryable: boolean
  /** Optional i18n key used when rendering a localized user message. */
  readonly userMessageKey: string | undefined
  /** Optional i18n interpolation parameters paired with `userMessageKey`. */
  readonly userMessageParams: Readonly<Record<string, unknown>> | undefined
  /** Optional structured diagnostic details. */
  readonly details: Readonly<Record<string, unknown>> | undefined
  /** Indicates whether this error is an expected user-facing error rather than a system fault. */
  readonly isUserFacing: boolean = false

  /**
   * Create a structured {@link ElysiaError}.
   *
   * @param options - Structured metadata and diagnostic message for the error.
   */
  constructor(options: ElysiaErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = ELYSIA_ERROR_NAME
    this.code = options.code
    this.domain = options.domain
    this.httpStatus = options.httpStatus ?? DEFAULT_ERROR_HTTP_STATUS
    this.retryable = options.retryable ?? false
    this.userMessageKey = options.userMessageKey
    this.userMessageParams = options.userMessageParams
    this.details = options.details
  }

  /**
   * Narrow an unknown thrown value to {@link ElysiaError}.
   *
   * @param value - Candidate value caught from a `try`/`catch` or rejection handler.
   * @returns `true` when `value` is an instance of {@link ElysiaError}.
   */
  static is(value: unknown): value is ElysiaError {
    return value instanceof ElysiaError
  }
}

/**
 * Construction options for {@link SessionUserError}.
 *
 * Requires an i18n `userMessageKey` so runtime pipelines can reply politely
 * without emitting noisy `ERROR`-level stack traces.
 */
export interface SessionUserErrorOptions
  extends Omit<ElysiaErrorOptions, 'httpStatus' | 'retryable'> {
  /** Required i18n key rendered to the chat user. */
  readonly userMessageKey: string
  /** Mapped HTTP status code (defaults to `400`). */
  readonly httpStatus?: number
}

/**
 * Expected user-facing error thrown during chat command or permission handling.
 *
 * Runtime pipelines catch `SessionUserError`, log only at `debug` level, and
 * render `userMessageKey` via `ctx.i18n` back to the session.
 */
export class SessionUserError extends ElysiaError {
  /** Always `true` to distinguish expected user errors from system faults. */
  override readonly isUserFacing = true

  /**
   * Create a user-facing {@link SessionUserError}.
   *
   * @param options - Structured error metadata with a required `userMessageKey`.
   */
  constructor(options: SessionUserErrorOptions) {
    super({
      ...options,
      httpStatus: options.httpStatus ?? DEFAULT_USER_ERROR_HTTP_STATUS,
      retryable: false,
    })
    this.name = SESSION_USER_ERROR_NAME
  }

  /**
   * Narrow an unknown thrown value to {@link SessionUserError}.
   *
   * @param value - Candidate value caught from a handler.
   * @returns `true` when `value` is an instance of {@link SessionUserError}.
   */
  static override is(value: unknown): value is SessionUserError {
    return value instanceof SessionUserError
  }
}
