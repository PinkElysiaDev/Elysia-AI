import { createHmac, randomBytes } from 'node:crypto'
import { ErrorDomain, SessionUserError, type UserId } from '@elysia-ai/kernel'

/**
 * Unambiguous Crockford-style alphabet excluding visually confusable characters
 * (`0`, `1`, `I`, `L`, `O`, `U`) for human-entered one-time cross-platform bind codes.
 */
export const BIND_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789'

/** Number of high-entropy symbols contained in every generated bind verification code. */
export const BIND_CODE_RAW_LENGTH = 8

/** Character count per visual hyphen-separated group (`XXXX-XXXX`). */
export const BIND_CODE_GROUP_SIZE = 4

/** Default lifetime of a one-time bind verification code in milliseconds (5 minutes). */
export const DEFAULT_BIND_CODE_TTL_MS = 300_000

/** Default consecutive invalid redemption failures allowed before lockout triggers. */
export const DEFAULT_MAX_FAILED_BIND_ATTEMPTS = 5

/** Default brute-force lockout duration in milliseconds (10 minutes). */
export const DEFAULT_BIND_LOCKOUT_DURATION_MS = 600_000

const BIND_CODE_SEPARATOR = '-'
const CANONICAL_CODE_STRIP_PATTERN = /[\s-]+/g
const HMAC_ALGORITHM = 'sha256'
const HMAC_KEY_BYTES = 32
const BYTE_MODULUS = 256
const MAX_UNBIASED_BYTE =
  Math.floor(BYTE_MODULUS / BIND_CODE_ALPHABET.length) * BIND_CODE_ALPHABET.length
const RANDOM_BATCH_BYTES = 16
const MAX_PENDING_BIND_CODES = 10_000
const MAX_PENDING_BIND_CODES_PER_USER = 5
const MAX_LOCKOUT_ENTRIES = 50_000
const MS_PER_SECOND = 1_000
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_TOO_MANY_REQUESTS = 429

/** Canonical error codes emitted by {@link BindCodeStore} during code verification and rate limiting. */
export const BindCodeErrorCode = {
  INVALID: 'PERM_IDENTITY_BIND_CODE_INVALID',
  RATE_LIMITED: 'PERM_IDENTITY_BIND_RATE_LIMITED',
} as const

/** Union of canonical {@link BindCodeErrorCode} string values. */
export type BindCodeErrorCode = (typeof BindCodeErrorCode)[keyof typeof BindCodeErrorCode]

/** One-time high-entropy cross-platform bind verification ticket returned to the initiator. */
export interface BindCodeTicket {
  readonly code: string
  readonly expiresAt: number
  readonly ttlMs: number
  readonly initiatorUserId: UserId
}

/** Input payload for issuing a new one-time bind verification code via {@link BindCodeStore.issue}. */
export interface IssueBindCodeInput {
  readonly initiatorUserId: UserId
  readonly initiatorPlatform: string
  readonly ttlMs?: number
}

/** Input payload for atomically consuming a bind verification code via {@link BindCodeStore.consume}. */
export interface ConsumeBindCodeInput {
  readonly code: string
  readonly attemptKey: string
}

/** Metadata returned after a one-time bind code is atomically validated and invalidated. */
export interface ConsumedBindCode {
  readonly initiatorUserId: UserId
  readonly initiatorPlatform: string
  readonly createdAt: number
  readonly expiresAt: number
}

/** Metadata returned when a one-time bind code is reserved pending redemption commit. */
export interface AcquiredBindCode extends ConsumedBindCode {
  readonly digest: string
}

/** Audit payload emitted when an attempt subject hits the brute-force lockout threshold. */
export interface BindLockoutEvent {
  readonly attemptKey: string
  readonly failedAttempts: number
  readonly lockedUntil: number
  readonly retryAfterMs: number
}

/** Snapshot describing an attempt subject's current bind lockout state. */
export interface BindLockoutStatus {
  readonly isLocked: boolean
  readonly failedAttempts: number
  readonly lockedUntil: number | null
  readonly retryAfterMs: number
}

/** Configuration options accepted by {@link BindCodeStore}. */
export interface BindCodeStoreOptions {
  /** Default bind code TTL in milliseconds (defaults to `300_000`). */
  readonly ttlMs?: number
  /** Consecutive invalid attempts before lockout triggers (defaults to `5`). */
  readonly maxFailedAttempts?: number
  /** Lockout duration in milliseconds once threshold is reached (defaults to `600_000`). */
  readonly lockoutDurationMs?: number
  /** Injectable monotonic/epoch clock returning milliseconds (defaults to `Date.now`). */
  readonly now?: () => number
  /** Security audit callback triggered on brute-force lockout (never receives plaintext codes). */
  readonly onLockout?: (event: BindLockoutEvent) => void
}

interface StoredBindCodeEntry {
  readonly initiatorUserId: UserId
  readonly initiatorPlatform: string
  readonly createdAt: number
  readonly expiresAt: number
  isInFlight: boolean
}

interface FailedBindAttemptState {
  count: number
  lockedUntil: number
}

const UNLOCKED_STATUS: BindLockoutStatus = Object.freeze({
  isLocked: false,
  failedAttempts: 0,
  lockedUntil: null,
  retryAfterMs: 0,
})

/**
 * Coerce an optional numeric setting into a positive integer (`>= 1`), returning `fallback`
 * when omitted, non-finite, or less than `1`.
 *
 * @param candidate - Optional raw numeric configuration override.
 * @param fallback - Default positive integer value.
 * @returns Sanitized positive integer.
 */
export function resolvePositiveInteger(candidate: number | undefined, fallback: number): number {
  if (candidate === undefined || !Number.isFinite(candidate)) return fallback
  const truncated = Math.trunc(candidate)
  return truncated >= 1 ? truncated : fallback
}

function createRateLimitedError(
  attemptKey: string,
  lockedUntil: number,
  now: number,
): SessionUserError {
  const retryAfterMs = Math.max(1, lockedUntil - now)
  const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / MS_PER_SECOND))
  return new SessionUserError({
    code: BindCodeErrorCode.RATE_LIMITED,
    domain: ErrorDomain.PERM,
    message: 'Too many failed bind attempts; temporarily locked',
    httpStatus: HTTP_STATUS_TOO_MANY_REQUESTS,
    userMessageKey: 'runtime.identity.bindRateLimited',
    userMessageParams: { retryAfterMs, retryAfterSeconds },
    details: { attemptKey, lockedUntil, retryAfterMs },
  })
}

function createInvalidBindCodeError(
  state: FailedBindAttemptState,
  maxFailedAttempts: number,
): SessionUserError {
  const remainingAttempts = Math.max(0, maxFailedAttempts - state.count)
  return new SessionUserError({
    code: BindCodeErrorCode.INVALID,
    domain: ErrorDomain.PERM,
    message: 'Bind verification code is invalid or expired',
    httpStatus: HTTP_STATUS_BAD_REQUEST,
    userMessageKey: 'runtime.identity.bindCodeInvalid',
    details: {
      failedAttempts: state.count,
      remainingAttempts,
      isLockedOut: state.lockedUntil > 0,
    },
  })
}

/**
 * Generate an 8-character high-entropy unambiguous bind verification code formatted as
 * `XXXX-XXXX` via `node:crypto` CSPRNG rejection sampling (zero modulo bias).
 *
 * @returns Newly generated one-time bind verification code (never logged).
 */
export function generateBindCode(): string {
  const chars: string[] = []
  while (chars.length < BIND_CODE_RAW_LENGTH) {
    const chunk = randomBytes(RANDOM_BATCH_BYTES)
    for (const byteVal of chunk) {
      if (byteVal >= MAX_UNBIASED_BYTE) continue
      chars.push(BIND_CODE_ALPHABET.charAt(byteVal % BIND_CODE_ALPHABET.length))
      if (chars.length === BIND_CODE_RAW_LENGTH) break
    }
  }
  const head = chars.slice(0, BIND_CODE_GROUP_SIZE).join('')
  const tail = chars.slice(BIND_CODE_GROUP_SIZE).join('')
  return `${head}${BIND_CODE_SEPARATOR}${tail}`
}

/**
 * Normalize a user-supplied bind code by trimming whitespace, stripping hyphens/spaces,
 * and uppercasing into canonical 8-character form for HMAC digest lookup.
 *
 * @param rawCode - Raw bind code input supplied by a user.
 * @returns Canonical uppercase bind code string without separators.
 */
export function normalizeBindCode(rawCode: string): string {
  return rawCode.trim().toUpperCase().replace(CANONICAL_CODE_STRIP_PATTERN, '')
}

/**
 * In-memory, HMAC-hashed store for single-use cross-platform bind verification codes
 * with synchronous atomic consumption and per-subject brute-force lockout protection.
 *
 * Plaintext codes are returned once on {@link issue} and never retained in memory or logs.
 */
export class BindCodeStore {
  readonly #hmacKey: Buffer
  readonly #defaultTtlMs: number
  readonly #maxFailedAttempts: number
  readonly #lockoutDurationMs: number
  readonly #now: () => number
  readonly #onLockout: ((event: BindLockoutEvent) => void) | undefined
  readonly #pendingByDigest = new Map<string, StoredBindCodeEntry>()
  readonly #failedAttempts = new Map<string, FailedBindAttemptState>()

  /**
   * Construct a {@link BindCodeStore} with optional TTL, lockout, clock, and audit overrides.
   *
   * @param options - Store configuration and injectable test clock.
   */
  constructor(options: BindCodeStoreOptions = {}) {
    this.#hmacKey = randomBytes(HMAC_KEY_BYTES)
    this.#defaultTtlMs = resolvePositiveInteger(options.ttlMs, DEFAULT_BIND_CODE_TTL_MS)
    this.#maxFailedAttempts = resolvePositiveInteger(
      options.maxFailedAttempts,
      DEFAULT_MAX_FAILED_BIND_ATTEMPTS,
    )
    this.#lockoutDurationMs = resolvePositiveInteger(
      options.lockoutDurationMs,
      DEFAULT_BIND_LOCKOUT_DURATION_MS,
    )
    this.#now = options.now ?? Date.now
    this.#onLockout = options.onLockout
  }

  /** Number of currently tracked pending bind code digests (excluding plaintext codes). */
  get pendingCount(): number {
    return this.#pendingByDigest.size
  }

  /**
   * Issue a new single-use high-entropy bind verification code and retain only its
   * keyed HMAC-SHA256 digest in memory.
   *
   * @param input - Initiator identity metadata and optional TTL override.
   * @returns Frozen {@link BindCodeTicket} containing the one-time plaintext code.
   */
  issue(input: IssueBindCodeInput): BindCodeTicket {
    const now = this.#now()
    this.sweepExpired(now)
    this.#evictExcessPendingForUser(input.initiatorUserId)
    this.#evictOldestPendingIfFull()

    const ttlMs = resolvePositiveInteger(input.ttlMs, this.#defaultTtlMs)
    const { code, digest } = this.#allocateUniqueCode()
    const expiresAt = now + ttlMs
    this.#pendingByDigest.set(digest, {
      initiatorUserId: input.initiatorUserId,
      initiatorPlatform: input.initiatorPlatform,
      createdAt: now,
      expiresAt,
      isInFlight: false,
    })

    return Object.freeze({
      code,
      expiresAt,
      ttlMs,
      initiatorUserId: input.initiatorUserId,
    })
  }

  /**
   * Synchronously validate and reserve a one-time bind verification code as in-flight.
   *
   * Because lookup and reservation execute synchronously without yielding, concurrent
   * redemption attempts for the same code are rejected immediately to prevent double-spend.
   * Call {@link commitPending} once the redemption transaction commits, or
   * {@link releasePending} if business policy rejects the redemption.
   *
   * @param input - Candidate bind code and rate-limit attempt subject key.
   * @returns Frozen {@link AcquiredBindCode} metadata including the keyed HMAC digest.
   * @throws {SessionUserError} With `PERM_IDENTITY_BIND_RATE_LIMITED` when locked out,
   *   or `PERM_IDENTITY_BIND_CODE_INVALID` when unknown, expired, or already in-flight.
   */
  acquirePending(input: ConsumeBindCodeInput): AcquiredBindCode {
    const now = this.#now()
    this.#assertNotLocked(input.attemptKey, now)

    const digest = this.#hashCode(normalizeBindCode(input.code))
    const entry = this.#pendingByDigest.get(digest)
    if (entry === undefined || entry.isInFlight || entry.expiresAt <= now) {
      if (entry !== undefined && !entry.isInFlight) {
        this.#pendingByDigest.delete(digest)
      }
      const state = this.#recordFailedAttempt(input.attemptKey, now)
      throw createInvalidBindCodeError(state, this.#maxFailedAttempts)
    }

    // Reserve synchronously before returning so concurrent callers cannot double-spend.
    entry.isInFlight = true
    this.#failedAttempts.delete(input.attemptKey)
    return Object.freeze({
      digest,
      initiatorUserId: entry.initiatorUserId,
      initiatorPlatform: entry.initiatorPlatform,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
    })
  }

  /**
   * Permanently delete a reserved bind verification code after its redemption commits.
   *
   * @param digest - Keyed HMAC digest returned by {@link acquirePending}.
   * @returns `true` if the digest was present and deleted, `false` otherwise.
   */
  commitPending(digest: string): boolean {
    return this.#pendingByDigest.delete(digest)
  }

  /**
   * Release an in-flight bind code reservation after a rejected redemption attempt,
   * restoring the code only when it has not expired or been revoked.
   *
   * @param digest - Keyed HMAC digest returned by {@link acquirePending}.
   * @returns `true` if the code was restored for retry, `false` if expired, revoked, or idle.
   */
  releasePending(digest: string): boolean {
    const entry = this.#pendingByDigest.get(digest)
    if (entry === undefined || !entry.isInFlight) return false
    if (entry.expiresAt <= this.#now()) {
      this.#pendingByDigest.delete(digest)
      return false
    }
    entry.isInFlight = false
    return true
  }

  /**
   * Synchronously validate and atomically consume a one-time bind verification code.
   *
   * Because lookup and deletion execute synchronously without yielding, concurrent
   * redemption attempts for the same code are guaranteed to succeed at most once.
   *
   * @param input - Candidate bind code and rate-limit attempt subject key.
   * @returns Frozen {@link ConsumedBindCode} metadata for the verified ticket.
   * @throws {SessionUserError} With `PERM_IDENTITY_BIND_RATE_LIMITED` when locked out,
   *   or `PERM_IDENTITY_BIND_CODE_INVALID` when unknown, expired, or already consumed.
   */
  consume(input: ConsumeBindCodeInput): ConsumedBindCode {
    const acquired = this.acquirePending(input)
    this.commitPending(acquired.digest)
    return Object.freeze({
      initiatorUserId: acquired.initiatorUserId,
      initiatorPlatform: acquired.initiatorPlatform,
      createdAt: acquired.createdAt,
      expiresAt: acquired.expiresAt,
    })
  }

  /**
   * Inspect the current lockout status for an attempt subject without mutating active codes.
   *
   * @param attemptKey - Normalized rate-limit subject key.
   * @returns Frozen {@link BindLockoutStatus} snapshot.
   */
  getLockoutStatus(attemptKey: string): BindLockoutStatus {
    const now = this.#now()
    const state = this.#failedAttempts.get(attemptKey)
    if (state !== undefined && state.lockedUntil > now) {
      return Object.freeze({
        isLocked: true,
        failedAttempts: state.count,
        lockedUntil: state.lockedUntil,
        retryAfterMs: state.lockedUntil - now,
      })
    }
    if (state !== undefined && state.lockedUntil > 0) {
      this.#failedAttempts.delete(attemptKey)
      return UNLOCKED_STATUS
    }
    return state === undefined
      ? UNLOCKED_STATUS
      : Object.freeze({
          isLocked: false,
          failedAttempts: state.count,
          lockedUntil: null,
          retryAfterMs: 0,
        })
  }

  /**
   * Revoke all pending bind verification codes issued by a user (e.g. on deletion or merge).
   *
   * @param userId - Unified user identifier whose pending tickets should be invalidated.
   * @returns Count of revoked pending tickets.
   */
  revokeForUser(userId: UserId): number {
    let removed = 0
    for (const [digest, entry] of this.#pendingByDigest) {
      if (entry.initiatorUserId === userId) {
        this.#pendingByDigest.delete(digest)
        removed += 1
      }
    }
    return removed
  }

  /**
   * Purge expired bind verification digests and expired lockout records.
   *
   * @param referenceNow - Optional reference timestamp in milliseconds (defaults to clock `now()`).
   */
  sweepExpired(referenceNow?: number): void {
    const now = referenceNow ?? this.#now()
    for (const [digest, entry] of this.#pendingByDigest) {
      if (!entry.isInFlight && entry.expiresAt <= now) this.#pendingByDigest.delete(digest)
    }
    for (const [attemptKey, state] of this.#failedAttempts) {
      if (state.lockedUntil > 0 && state.lockedUntil <= now) {
        this.#failedAttempts.delete(attemptKey)
      }
    }
  }

  /** Clear all pending bind code digests and lockout records on service teardown. */
  clear(): void {
    this.#pendingByDigest.clear()
    this.#failedAttempts.clear()
  }

  #hashCode(canonicalCode: string): string {
    return createHmac(HMAC_ALGORITHM, this.#hmacKey).update(canonicalCode).digest('hex')
  }

  #allocateUniqueCode(): { readonly code: string; readonly digest: string } {
    let code = generateBindCode()
    let digest = this.#hashCode(normalizeBindCode(code))
    while (this.#pendingByDigest.has(digest)) {
      code = generateBindCode()
      digest = this.#hashCode(normalizeBindCode(code))
    }
    return { code, digest }
  }

  #evictExcessPendingForUser(userId: UserId): void {
    const idleDigests: string[] = []
    let totalForUser = 0
    for (const [digest, entry] of this.#pendingByDigest) {
      if (entry.initiatorUserId !== userId) continue
      totalForUser += 1
      if (!entry.isInFlight) idleDigests.push(digest)
    }
    const overflowCount = totalForUser - (MAX_PENDING_BIND_CODES_PER_USER - 1)
    if (overflowCount <= 0) return
    for (const oldestDigest of idleDigests.slice(0, overflowCount)) {
      this.#pendingByDigest.delete(oldestDigest)
    }
  }

  #evictOldestPendingIfFull(): void {
    if (this.#pendingByDigest.size < MAX_PENDING_BIND_CODES) return
    for (const [digest, entry] of this.#pendingByDigest) {
      if (!entry.isInFlight) {
        this.#pendingByDigest.delete(digest)
        return
      }
    }
  }

  #assertNotLocked(attemptKey: string, now: number): void {
    const state = this.#failedAttempts.get(attemptKey)
    if (state === undefined) return
    if (state.lockedUntil > now) {
      throw createRateLimitedError(attemptKey, state.lockedUntil, now)
    }
    if (state.lockedUntil > 0) {
      this.#failedAttempts.delete(attemptKey)
    }
  }

  #recordFailedAttempt(attemptKey: string, now: number): FailedBindAttemptState {
    if (this.#failedAttempts.size >= MAX_LOCKOUT_ENTRIES && !this.#failedAttempts.has(attemptKey)) {
      this.sweepExpired(now)
      const oldestKey = this.#failedAttempts.keys().next().value
      if (this.#failedAttempts.size >= MAX_LOCKOUT_ENTRIES && oldestKey !== undefined) {
        this.#failedAttempts.delete(oldestKey)
      }
    }

    const state = this.#failedAttempts.get(attemptKey) ?? { count: 0, lockedUntil: 0 }
    state.count += 1
    if (state.count >= this.#maxFailedAttempts) {
      state.lockedUntil = now + this.#lockoutDurationMs
      this.#onLockout?.({
        attemptKey,
        failedAttempts: state.count,
        lockedUntil: state.lockedUntil,
        retryAfterMs: this.#lockoutDurationMs,
      })
    }

    this.#failedAttempts.delete(attemptKey)
    this.#failedAttempts.set(attemptKey, state)
    return state
  }
}
