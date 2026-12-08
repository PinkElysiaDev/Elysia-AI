import { ElysiaError, ErrorDomain } from './errors.ts'

/** HTTP status code returned when a branded identifier fails validation. */
const HTTP_STATUS_BAD_REQUEST = 400

/** Unique compile-time symbol backing nominal {@link Brand} types. */
declare const kBrand: unique symbol

/**
 * Zero-runtime-cost nominal brand type preventing accidental ID parameter swaps.
 *
 * @typeParam T - Underlying primitive or value type.
 * @typeParam Name - Distinct nominal brand tag name.
 */
export type Brand<T, Name extends string> = T & { readonly [kBrand]: Name }

/** Nominal identifier for a Cordis Fiber instance. */
export type FiberId = Brand<string, 'FiberId'>

/** Nominal identifier for a runtime or Agent session. */
export type SessionId = Brand<string, 'SessionId'>

/** Nominal identifier for an Agent turn. */
export type TurnId = Brand<string, 'TurnId'>

/** Nominal identifier for a unified cross-platform account. */
export type AccountId = Brand<string, 'AccountId'>

/** Nominal identifier for a platform channel or direct-message conversation. */
export type ChannelId = Brand<string, 'ChannelId'>

/** Nominal identifier for a platform or unified user. */
export type UserId = Brand<string, 'UserId'>

interface BrandErrorSpec {
  readonly code: string
  readonly domain: ErrorDomain
  readonly label: string
}

const BRAND_ERROR_SPECS = {
  FiberId: {
    code: 'KERNEL_INVALID_FIBER_ID',
    domain: ErrorDomain.KERNEL,
    label: 'FiberId',
  },
  SessionId: {
    code: 'RUNTIME_INVALID_SESSION_ID',
    domain: ErrorDomain.RUNTIME,
    label: 'SessionId',
  },
  TurnId: {
    code: 'AGENT_INVALID_TURN_ID',
    domain: ErrorDomain.AGENT,
    label: 'TurnId',
  },
  AccountId: {
    code: 'RUNTIME_INVALID_ACCOUNT_ID',
    domain: ErrorDomain.RUNTIME,
    label: 'AccountId',
  },
  ChannelId: {
    code: 'PROTO_INVALID_CHANNEL_ID',
    domain: ErrorDomain.PROTOCOL,
    label: 'ChannelId',
  },
  UserId: {
    code: 'RUNTIME_INVALID_USER_ID',
    domain: ErrorDomain.RUNTIME,
    label: 'UserId',
  },
} as const satisfies Record<string, BrandErrorSpec>

function brandNonEmptyId<TBrand extends Brand<string, string>>(
  rawValue: string,
  spec: BrandErrorSpec,
): TBrand {
  if (rawValue.trim().length === 0) {
    throw new ElysiaError({
      code: spec.code,
      domain: spec.domain,
      message: `${spec.label} must be a non-empty string`,
      httpStatus: HTTP_STATUS_BAD_REQUEST,
    })
  }
  return rawValue as TBrand
}

/**
 * Validate and brand a non-empty string as a {@link FiberId}.
 *
 * @param rawValue - Candidate fiber identifier string.
 * @returns Branded {@link FiberId}.
 * @throws {ElysiaError} With code `KERNEL_INVALID_FIBER_ID` when blank.
 */
export function asFiberId(rawValue: string): FiberId {
  return brandNonEmptyId<FiberId>(rawValue, BRAND_ERROR_SPECS.FiberId)
}

/**
 * Validate and brand a non-empty string as a {@link SessionId}.
 *
 * @param rawValue - Candidate session identifier string.
 * @returns Branded {@link SessionId}.
 * @throws {ElysiaError} With code `RUNTIME_INVALID_SESSION_ID` when blank.
 */
export function asSessionId(rawValue: string): SessionId {
  return brandNonEmptyId<SessionId>(rawValue, BRAND_ERROR_SPECS.SessionId)
}

/**
 * Validate and brand a non-empty string as a {@link TurnId}.
 *
 * @param rawValue - Candidate turn identifier string.
 * @returns Branded {@link TurnId}.
 * @throws {ElysiaError} With code `AGENT_INVALID_TURN_ID` when blank.
 */
export function asTurnId(rawValue: string): TurnId {
  return brandNonEmptyId<TurnId>(rawValue, BRAND_ERROR_SPECS.TurnId)
}

/**
 * Validate and brand a non-empty string as an {@link AccountId}.
 *
 * @param rawValue - Candidate account identifier string.
 * @returns Branded {@link AccountId}.
 * @throws {ElysiaError} With code `RUNTIME_INVALID_ACCOUNT_ID` when blank.
 */
export function asAccountId(rawValue: string): AccountId {
  return brandNonEmptyId<AccountId>(rawValue, BRAND_ERROR_SPECS.AccountId)
}

/**
 * Validate and brand a non-empty string as a {@link ChannelId}.
 *
 * @param rawValue - Candidate channel identifier string.
 * @returns Branded {@link ChannelId}.
 * @throws {ElysiaError} With code `PROTO_INVALID_CHANNEL_ID` when blank.
 */
export function asChannelId(rawValue: string): ChannelId {
  return brandNonEmptyId<ChannelId>(rawValue, BRAND_ERROR_SPECS.ChannelId)
}

/**
 * Validate and brand a non-empty string as a {@link UserId}.
 *
 * @param rawValue - Candidate user identifier string.
 * @returns Branded {@link UserId}.
 * @throws {ElysiaError} With code `RUNTIME_INVALID_USER_ID` when blank.
 */
export function asUserId(rawValue: string): UserId {
  return brandNonEmptyId<UserId>(rawValue, BRAND_ERROR_SPECS.UserId)
}
