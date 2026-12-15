import type { SecretRedactor } from './types.ts'

/** Minimum plaintext secret length eligible for full-text registration. */
const MIN_SECRET_LENGTH = 6

/**
 * Maximum length for pure-alphanumeric secrets that require non-alphanumeric boundary
 * assertions so short numeric/alphanumeric credentials never corrupt longer IDs.
 */
const SHORT_ALPHANUMERIC_SECRET_MAX_LENGTH = 12

/** Matches strings composed strictly of ASCII letters and digits. */
const ALPHANUMERIC_ONLY_PATTERN = /^[A-Za-z0-9]+$/

/** Replacement marker used when a sensitive object field name matches. */
export const KEY_REDACTED_MARKER = '[REDACTED]'

/** Replacement marker used for plaintext secret values and inline credential tokens. */
export const VALUE_REDACTED_MARKER = '***'

/** Placeholder inserted when encountering a circular object ancestor. */
const CIRCULAR_MARKER = '[Circular]'

/** Placeholder inserted when nested structures exceed {@link MAX_REDACT_DEPTH}. */
const MAX_DEPTH_MARKER = '[MaxDepth]'

/** Maximum recursive object depth traversed during redaction. */
const MAX_REDACT_DEPTH = 16

/** Case-insensitive pattern matching sensitive property names at any nesting depth. */
const SENSITIVE_KEY_PATTERN =
  /(?:password|passwd|secret|token|api[-_]?key|authorization|cookie|private[-_]?key|credential)/i

/**
 * Plain English prose words that commonly follow `"Bearer "` in documentation or logs
 * and must not be mistaken for credential tokens.
 */
const BEARER_PROSE_WORDS: ReadonlySet<string> = new Set([
  'authentication',
  'authorization',
  'token',
  'tokens',
  'header',
  'headers',
  'scheme',
  'credentials',
  'credential',
  'prefix',
  'format',
  'value',
  'auth',
])

const MIN_ALPHA_BEARER_TOKEN_LENGTH = 8

/**
 * Matches inline `Bearer <token>` authorization values in free text using RFC 6750 ASCII `b68`
 * token characters (`[A-Za-z0-9._~+/=-]+`), stopping cleanly before CJK prose or punctuation.
 * Pure alphabetic tokens shorter than 8 chars or listed in {@link BEARER_PROSE_WORDS} are preserved.
 */
const BEARER_TOKEN_PATTERN = /\b(Bearer\s+)([A-Za-z0-9._~+/=-]+)/gi

/** Matches inline `Basic <base64>` authorization values in free text. */
const BASIC_AUTH_PATTERN = /\b(Basic\s+)[A-Za-z0-9+/=]{6,}/gi

/** Matches inline OpenAI/Anthropic-style `sk-*` API keys in free text. */
const SK_API_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{12,}(?![A-Za-z0-9_-])/g

/** Matches embedded credentials inside URLs (`scheme://user:pass@host` or `scheme://:pass@host`). */
const URL_CREDENTIAL_PATTERN =
  /([a-z][a-z0-9+.-]*:\/\/[^/\s:@?#'",;)}\]<>]*:)([^/\s?#'",;)}\]<>]+)(@)/gi

/** Characters escaped before compiling plaintext secrets into a single RegExp. */
const REGEX_ESCAPE_PATTERN = /[.*+?^${}()|[\]\\]/g

/** Canonical sensitive field names registered as Pino's first-line redact paths. */
const PINO_SENSITIVE_FIELD_NAMES = [
  'password',
  'passwd',
  'secret',
  'token',
  'apiKey',
  'api_key',
  'authorization',
  'Authorization',
  'cookie',
  'Cookie',
  'privateKey',
  'private_key',
  'credential',
  'credentials',
] as const

/**
 * First-line Pino `redact.paths` rules covering top-level and nested sensitive keys.
 */
export const PINO_REDACT_PATHS: readonly string[] = Object.freeze(
  PINO_SENSITIVE_FIELD_NAMES.flatMap((fieldName) => [
    fieldName,
    `*.${fieldName}`,
    `*.*.${fieldName}`,
    `headers.${fieldName}`,
    `*.headers.${fieldName}`,
  ]),
)

function escapeRegExp(literal: string): string {
  return literal.replace(REGEX_ESCAPE_PATTERN, '\\$&')
}

function toSecretPatternFragment(secret: string): string {
  const escaped = escapeRegExp(secret)
  if (
    secret.length < SHORT_ALPHANUMERIC_SECRET_MAX_LENGTH &&
    ALPHANUMERIC_ONLY_PATTERN.test(secret)
  ) {
    return `(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`
  }
  return escaped
}

function replaceInlineBearerToken(match: string, prefix: string, candidate: string): string {
  if (/^[A-Za-z]+$/.test(candidate)) {
    if (
      candidate.length < MIN_ALPHA_BEARER_TOKEN_LENGTH ||
      BEARER_PROSE_WORDS.has(candidate.toLowerCase())
    ) {
      return match
    }
  }
  return `${prefix}${VALUE_REDACTED_MARKER}`
}

/**
 * Scrub inline `Bearer`, `Basic`, `sk-*`, and embedded URL (`scheme://user:pass@host`) credentials
 * from arbitrary text without altering unrelated content.
 *
 * @param input - Raw string value, config literal, or log line.
 * @returns Sanitized text with inline credentials replaced by `***`.
 */
export function scrubInlineCredentials(input: string): string {
  if (input.length === 0) return input
  return input
    .replace(BEARER_TOKEN_PATTERN, replaceInlineBearerToken)
    .replace(BASIC_AUTH_PATTERN, `$1${VALUE_REDACTED_MARKER}`)
    .replace(URL_CREDENTIAL_PATTERN, `$1${VALUE_REDACTED_MARKER}$3`)
    .replace(SK_API_KEY_PATTERN, VALUE_REDACTED_MARKER)
}

/**
 * Determine whether an object property name denotes sensitive credential material.
 *
 * @param fieldName - Object property or map key name.
 * @returns `true` when the key matches any sensitive credential pattern.
 */
export function isSensitiveFieldName(fieldName: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(fieldName)
}

function buildSecretMatcher(secrets: ReadonlySet<string>): RegExp | null {
  if (secrets.size === 0) return null
  // Sort longest-first so overlapping secrets never leave trailing plaintext fragments.
  const sortedPatterns = [...secrets]
    .sort((left, right) => right.length - left.length)
    .map(toSecretPatternFragment)
  return new RegExp(sortedPatterns.join('|'), 'g')
}

/**
 * Default two-layer {@link SecretRedactor} implementation.
 *
 * Combines sensitive field-name erasure (`[REDACTED]`) with registered plaintext
 * secret scanning and inline `Bearer` / `Basic` / URL credential masking (`***`).
 */
export class DefaultSecretRedactor implements SecretRedactor {
  readonly #secrets = new Set<string>()
  #compiledSecretPattern: RegExp | null = null
  #isPatternDirty = false

  /**
   * Create a new {@link DefaultSecretRedactor}, optionally pre-seeded with active secrets.
   *
   * @param initialSecrets - Optional iterable of plaintext secrets to register immediately.
   */
  constructor(initialSecrets?: Iterable<string>) {
    if (initialSecrets !== undefined) {
      this.replaceAll(initialSecrets)
    }
  }

  /**
   * Register a runtime plaintext secret value (values shorter than 6 chars are ignored).
   *
   * @param secretValue - Plaintext credential to scrub from future logs.
   */
  register(secretValue: string): void {
    if (secretValue.length < MIN_SECRET_LENGTH || this.#secrets.has(secretValue)) {
      return
    }
    this.#secrets.add(secretValue)
    this.#isPatternDirty = true
  }

  /**
   * Replace the entire active secret set after configuration reloads.
   *
   * @param secretValues - Complete iterable of currently active plaintext secrets.
   */
  replaceAll(secretValues: Iterable<string>): void {
    this.#secrets.clear()
    for (const candidate of secretValues) {
      if (candidate.length >= MIN_SECRET_LENGTH) {
        this.#secrets.add(candidate)
      }
    }
    this.#isPatternDirty = true
  }

  /**
   * Scrub registered plaintext secrets and inline credential patterns from a string.
   *
   * @param input - Raw string message or stack trace.
   * @returns Sanitized text safe for external log sinks.
   */
  redactString(input: string): string {
    if (input.length === 0) return input
    let sanitized = input
    const secretPattern = this.#getSecretPattern()
    if (secretPattern !== null) {
      sanitized = sanitized.replace(secretPattern, VALUE_REDACTED_MARKER)
    }
    return scrubInlineCredentials(sanitized)
  }

  /**
   * Deep-clone and redact arbitrary structured data without mutating the caller's value.
   *
   * @param value - Arbitrary primitive, object, array, Error, Buffer, Map, or Set.
   * @returns Sanitized clone ready for JSON serialization.
   */
  redactValue(value: unknown): unknown {
    return this.#redactNode(value, 0, new WeakSet<object>())
  }

  #getSecretPattern(): RegExp | null {
    if (this.#isPatternDirty) {
      this.#compiledSecretPattern = buildSecretMatcher(this.#secrets)
      this.#isPatternDirty = false
    }
    return this.#compiledSecretPattern
  }

  #redactNode(value: unknown, depth: number, activeAncestors: WeakSet<object>): unknown {
    if (typeof value === 'string') return this.redactString(value)
    if (typeof value === 'bigint') return `${value.toString()}n`
    if (typeof value === 'symbol') return String(value)
    if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`
    if (value === null || typeof value !== 'object') return value

    if (depth >= MAX_REDACT_DEPTH) return MAX_DEPTH_MARKER
    if (activeAncestors.has(value)) return CIRCULAR_MARKER

    return this.#redactObject(value, depth, activeAncestors)
  }

  #redactObject(target: object, depth: number, activeAncestors: WeakSet<object>): unknown {
    if (ArrayBuffer.isView(target)) {
      return `[Buffer(${String(target.byteLength)} bytes)]`
    }
    if (target instanceof Date) {
      return Number.isNaN(target.getTime()) ? 'Invalid Date' : target.toISOString()
    }
    if (target instanceof RegExp) {
      return target.toString()
    }

    activeAncestors.add(target)
    try {
      if (target instanceof Error) return this.#redactError(target, depth, activeAncestors)
      if (Array.isArray(target)) return this.#redactArray(target, depth, activeAncestors)
      if (target instanceof Map) return this.#redactMap(target, depth, activeAncestors)
      if (target instanceof Set) return this.#redactSet(target, depth, activeAncestors)
      return this.#redactRecord(target, depth, activeAncestors)
    } finally {
      activeAncestors.delete(target)
    }
  }

  #redactError(
    error: Error,
    depth: number,
    activeAncestors: WeakSet<object>,
  ): Record<string, unknown> {
    const sanitizedError: Record<string, unknown> = {
      name: this.redactString(error.name),
      message: this.redactString(error.message),
    }
    if (error.stack !== undefined) {
      sanitizedError.stack = this.redactString(error.stack)
    }
    if (error.cause !== undefined) {
      sanitizedError.cause = this.#redactNode(error.cause, depth + 1, activeAncestors)
    }
    for (const [key, fieldValue] of Object.entries(error)) {
      sanitizedError[key] = this.#redactEntryValue(key, fieldValue, depth, activeAncestors)
    }
    return sanitizedError
  }

  #redactArray(
    items: readonly unknown[],
    depth: number,
    activeAncestors: WeakSet<object>,
  ): unknown[] {
    return items.map((item) => this.#redactNode(item, depth + 1, activeAncestors))
  }

  #redactMap(
    entries: ReadonlyMap<unknown, unknown>,
    depth: number,
    activeAncestors: WeakSet<object>,
  ): Record<string, unknown> {
    const output: Record<string, unknown> = {}
    for (const [rawKey, entryValue] of entries) {
      const keyName = String(rawKey)
      output[keyName] = this.#redactEntryValue(keyName, entryValue, depth, activeAncestors)
    }
    return output
  }

  #redactSet(
    values: ReadonlySet<unknown>,
    depth: number,
    activeAncestors: WeakSet<object>,
  ): unknown[] {
    const output: unknown[] = []
    for (const item of values) {
      output.push(this.#redactNode(item, depth + 1, activeAncestors))
    }
    return output
  }

  #redactRecord(
    record: object,
    depth: number,
    activeAncestors: WeakSet<object>,
  ): Record<string, unknown> {
    const output: Record<string, unknown> = {}
    for (const [key, fieldValue] of Object.entries(record)) {
      output[key] = this.#redactEntryValue(key, fieldValue, depth, activeAncestors)
    }
    return output
  }

  #redactEntryValue(
    keyName: string,
    fieldValue: unknown,
    depth: number,
    activeAncestors: WeakSet<object>,
  ): unknown {
    return isSensitiveFieldName(keyName)
      ? KEY_REDACTED_MARKER
      : this.#redactNode(fieldValue, depth + 1, activeAncestors)
  }
}

/**
 * Create a new {@link SecretRedactor} instance.
 *
 * @param initialSecrets - Optional initial plaintext secret values to scrub.
 * @returns Configured {@link SecretRedactor}.
 */
export function createSecretRedactor(initialSecrets?: Iterable<string>): SecretRedactor {
  return new DefaultSecretRedactor(initialSecrets)
}
