import { chmod, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  applyEdits,
  type Edit,
  findNodeAtLocation,
  type Node as JsoncNode,
  type ParseError,
  parseTree,
} from 'jsonc-parser'
import { z } from 'zod'
import { ElysiaError, ErrorDomain } from '../errors.ts'
import { isSensitiveFieldName } from '../logging/redactor.ts'
import type { SecretRedactor } from '../logging/types.ts'
import { isPlainRecord } from './diff-tier.ts'
import {
  DEFAULT_CONFIG_FILE_PATH,
  findJsoncNestingOverflow,
  locateOffset,
  MAX_CONFIG_NESTING_DEPTH,
  type TextPosition,
  toJsonPointer,
} from './parser.ts'
import { isSecretConfigPath } from './schema.ts'
import {
  ConfigErrorCode,
  type ConfigValidationIssue,
  type ElysiaRootConfig,
  type JsonPath,
  type MaskedSecretDescriptor,
} from './types.ts'
import { type AtomicWriteOptions, atomicWriteFile, readErrnoCode } from './writer.ts'

/** Default relative path segments locating the managed secret store file. */
export const DEFAULT_SECRETS_RELATIVE_PATH: readonly string[] = ['data', 'secrets.json']

const SECRETS_STORE_VERSION = 1
const SECRETS_FILE_MODE_OWNER_ONLY = 0o600
const POSIX_GROUP_OTHER_MASK = 0o077
const WIN32_PLATFORM = 'win32'
const PRODUCTION_NODE_ENV = 'production'
const FILE_ENCODING = 'utf8'
const ENOENT_ERRNO = 'ENOENT'
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_INTERNAL_ERROR = 500
const MASKED_VALUE = '***' as const
const MASKED_JSON_STRING_LITERAL = '"***"'
const JSON_INDENT_SPACES = 2

const EXACT_PLACEHOLDER_PATTERN = /^\$\{(secret|env):([A-Za-z0-9._-]+)\}$/
const INLINE_PLACEHOLDER_PATTERN = /\$\{(secret|env):([A-Za-z0-9._-]+)\}/g
const SECRET_REF_SOURCE = 'secret' as const
const ENV_REF_SOURCE = 'env' as const
const PLAINTEXT_SOURCE = 'plaintext' as const
const PLACEHOLDER_KIND_GROUP = 1
const PLACEHOLDER_KEY_GROUP = 2
const FIRST_LINE_COLUMN = 1
const JSONC_MASK_PARSE_OPTIONS = {
  allowTrailingComma: true,
  disallowComments: false,
  allowEmptyContent: true,
} as const

const SecretsFileSchema = z
  .object({
    version: z.literal(SECRETS_STORE_VERSION),
    secrets: z.record(z.string(), z.string()),
  })
  .strict()

/** Options configuring {@link SecretStore} disk I/O and permission enforcement. */
export interface SecretStoreOptions extends AtomicWriteOptions {
  /** Absolute or relative path to `data/secrets.json`. */
  readonly filePath: string
  /** Optional platform override used for deterministic POSIX permission tests. */
  readonly platform?: NodeJS.Platform
  /** Optional callback invoked when overly permissive POSIX permissions are observed. */
  readonly onPermissionWarning?: (message: string) => void
}

/** Options accepted by {@link resolveConfigSecrets}. */
export interface SecretResolutionOptions {
  /** Lookup callback for `${secret:<key>}` references. */
  readonly getSecret: (key: string) => string | undefined
  /** Environment map used for `${env:<VAR>}` references (defaults to `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Whether plaintext values in `.meta({ secret: true })` fields must be rejected. */
  readonly isStrictSecrets: boolean
  /** Logical file path reported in validation issues. */
  readonly filePath?: string
  /** Optional parsed JSONC CST root for exact 1-based line:column diagnostics. */
  readonly rootNode?: JsoncNode
  /** Optional line offset table matching `rootNode`. */
  readonly lineStartOffsets?: readonly number[]
  /** Optional additional RFC 6901 JSON Pointers treated as secret fields. */
  readonly extraSecretPointers?: ReadonlySet<string>
  /** Optional warning sink called when dev mode permits plaintext secrets. */
  readonly onPlaintextWarning?: (issue: ConfigValidationIssue) => void
}

/** Result returned by {@link resolveConfigSecrets}. */
export interface SecretResolutionResult {
  /** Deep-cloned configuration with `${secret:*}` and `${env:*}` resolved in memory. */
  readonly resolvedConfig: ElysiaRootConfig
  /** All resolved non-empty secret values to register into {@link SecretRedactor}. */
  readonly resolvedSecretValues: readonly string[]
  /** Blocking secret resolution or strict plaintext errors. */
  readonly issues: readonly ConfigValidationIssue[]
  /** Non-blocking dev-mode plaintext secret warnings. */
  readonly warnings: readonly ConfigValidationIssue[]
}

/** Parsed secret placeholder descriptor. */
export interface SecretReferenceMatch {
  readonly source: 'secret' | 'env'
  readonly key: string
}

function locatePathPosition(
  segments: JsonPath,
  rootNode: JsoncNode | undefined,
  lineStartOffsets: readonly number[] | undefined,
): TextPosition {
  if (!rootNode || !lineStartOffsets) {
    return { line: FIRST_LINE_COLUMN, column: FIRST_LINE_COLUMN }
  }
  const node = segments.length > 0 ? findNodeAtLocation(rootNode, [...segments]) : rootNode
  return locateOffset(lineStartOffsets, node ? node.offset : rootNode.offset)
}

function isSecretTargetPath(
  segments: JsonPath,
  extraSecretPointers?: ReadonlySet<string>,
): boolean {
  return isSecretConfigPath(segments) || extraSecretPointers?.has(toJsonPointer(segments)) === true
}

function isSensitiveOrSecretPath(
  segments: JsonPath,
  extraSecretPointers?: ReadonlySet<string>,
): boolean {
  if (isSecretTargetPath(segments, extraSecretPointers)) return true
  const lastSegment = segments[segments.length - 1]
  return typeof lastSegment === 'string' && isSensitiveFieldName(lastSegment)
}

/**
 * Determine whether strict plaintext-secret rejection is active for the given config and env.
 *
 * @param configStrictSecrets - Value of `runtime.strictSecrets`.
 * @param env - Environment variable map (defaults to `process.env`).
 * @returns `true` in production or whenever `runtime.strictSecrets` is enabled.
 */
export function isStrictSecretModeEnabled(
  configStrictSecrets: boolean,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return configStrictSecrets || env.NODE_ENV === PRODUCTION_NODE_ENV
}

/**
 * Parse a string matching exact `${secret:<key>}` or `${env:<VAR>}` syntax.
 *
 * @param rawValue - Candidate string value from `elysia.config.json`.
 * @returns Parsed reference descriptor, or `undefined` if not an exact placeholder.
 */
export function parseExactSecretReference(rawValue: string): SecretReferenceMatch | undefined {
  const match = EXACT_PLACEHOLDER_PATTERN.exec(rawValue)
  const source = match?.[PLACEHOLDER_KIND_GROUP]
  const key = match?.[PLACEHOLDER_KEY_GROUP]
  if ((source !== SECRET_REF_SOURCE && source !== ENV_REF_SOURCE) || key === undefined) {
    return undefined
  }
  return { source, key }
}

/**
 * Resolve the default `data/secrets.json` path adjacent to a configuration file.
 *
 * @param configPath - Path to `elysia.config.json`.
 * @returns Resolved path to `data/secrets.json`.
 */
export function resolveDefaultSecretsPath(configPath: string): string {
  return path.join(path.dirname(configPath), ...DEFAULT_SECRETS_RELATIVE_PATH)
}

/**
 * File-backed store for `data/secrets.json` enforcing POSIX `0600` permissions
 * and atomic write-back via {@link atomicWriteFile}.
 */
export class SecretStore {
  readonly #filePath: string
  readonly #platform: NodeJS.Platform
  readonly #atomicOptions: AtomicWriteOptions
  readonly #onPermissionWarning: ((message: string) => void) | undefined
  readonly #entries = new Map<string, string>()

  /**
   * Create a new {@link SecretStore} bound to `options.filePath`.
   *
   * @param options - File location, platform override, and atomic write hooks.
   */
  constructor(options: SecretStoreOptions) {
    this.#filePath = options.filePath
    this.#platform = options.platform ?? process.platform
    this.#onPermissionWarning = options.onPermissionWarning
    this.#atomicOptions = {
      renameFn: options.renameFn,
      delayFn: options.delayFn,
      maxAttempts: options.maxAttempts,
      backoffStepMs: options.backoffStepMs,
      fileMode: SECRETS_FILE_MODE_OWNER_ONLY,
    }
  }

  /** Absolute or relative path of the backing secrets file. */
  get filePath(): string {
    return this.#filePath
  }

  /**
   * Load secrets from disk into memory and tighten loose POSIX file permissions to `0600`.
   *
   * Missing `data/secrets.json` initializes an empty store without failing.
   */
  async load(): Promise<void> {
    let rawContent: string
    try {
      rawContent = await readFile(this.#filePath, FILE_ENCODING)
    } catch (error: unknown) {
      if (readErrnoCode(error) === ENOENT_ERRNO) {
        this.#entries.clear()
        return
      }
      throw error
    }

    await this.#enforcePosixPermissions()
    const parsedJson = this.#parseJsonPayload(rawContent)
    const validated = SecretsFileSchema.safeParse(parsedJson)
    if (!validated.success) {
      throw new ElysiaError({
        code: ConfigErrorCode.VALIDATION_FAILED,
        domain: ErrorDomain.CONFIG,
        message: `Invalid secrets store format at "${this.#filePath}": ${validated.error.message}`,
        httpStatus: HTTP_STATUS_INTERNAL_ERROR,
      })
    }

    this.#entries.clear()
    for (const [key, value] of Object.entries(validated.data.secrets)) {
      this.#entries.set(key, value)
    }
  }

  /**
   * Look up a single secret value by key.
   *
   * @param key - Managed secret key name.
   * @returns Plaintext secret value, or `undefined` if not stored.
   */
  get(key: string): string | undefined {
    return this.#entries.get(key)
  }

  /**
   * List all managed secret keys in deterministic sorted order.
   *
   * @returns Sorted array of secret key names.
   */
  listKeys(): readonly string[] {
    return [...this.#entries.keys()].sort()
  }

  /**
   * Return all stored plaintext secret values for syncing into {@link SecretRedactor}.
   *
   * @returns Array of all stored secret values.
   */
  listValues(): readonly string[] {
    return [...this.#entries.values()]
  }

  /**
   * Atomically persist a secret key/value pair to `data/secrets.json` with mode `0600`.
   *
   * In-memory state is updated only after disk persistence succeeds so failed writes
   * never leave memory and disk diverged.
   *
   * @param key - Non-empty secret key name.
   * @param value - Plaintext secret value.
   */
  async set(key: string, value: string): Promise<void> {
    if (key.trim().length === 0) {
      throw new ElysiaError({
        code: ConfigErrorCode.VALIDATION_FAILED,
        domain: ErrorDomain.CONFIG,
        message: 'Secret key must be a non-empty string',
        httpStatus: HTTP_STATUS_BAD_REQUEST,
      })
    }
    const nextEntries = new Map(this.#entries)
    nextEntries.set(key, value)
    await this.#persistEntries(nextEntries)
    this.#entries.set(key, value)
  }

  /**
   * Delete a secret key from `data/secrets.json` if present without mutating memory
   * unless disk persistence succeeds.
   *
   * @param key - Managed secret key to remove.
   * @returns `true` if the key existed and was removed, `false` otherwise.
   */
  async delete(key: string): Promise<boolean> {
    if (!this.#entries.has(key)) return false
    const nextEntries = new Map(this.#entries)
    nextEntries.delete(key)
    await this.#persistEntries(nextEntries)
    this.#entries.delete(key)
    return true
  }

  #parseJsonPayload(rawContent: string): unknown {
    if (findJsoncNestingOverflow(rawContent, MAX_CONFIG_NESTING_DEPTH) !== undefined) {
      throw new ElysiaError({
        code: ConfigErrorCode.VALIDATION_FAILED,
        domain: ErrorDomain.CONFIG,
        message: `Secrets store JSON at "${this.#filePath}" exceeds max nesting depth (${String(MAX_CONFIG_NESTING_DEPTH)})`,
        httpStatus: HTTP_STATUS_INTERNAL_ERROR,
      })
    }
    try {
      return JSON.parse(rawContent) as unknown
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new ElysiaError({
        code: ConfigErrorCode.VALIDATION_FAILED,
        domain: ErrorDomain.CONFIG,
        message: `Failed to parse secrets store JSON at "${this.#filePath}": ${detail}`,
        httpStatus: HTTP_STATUS_INTERNAL_ERROR,
        cause: error,
      })
    }
  }

  async #persistEntries(entries: ReadonlyMap<string, string>): Promise<void> {
    const serialized = `${JSON.stringify(
      {
        version: SECRETS_STORE_VERSION,
        secrets: Object.fromEntries(entries),
      },
      null,
      JSON_INDENT_SPACES,
    )}\n`
    await atomicWriteFile(this.#filePath, serialized, this.#atomicOptions)
    if (this.#platform !== WIN32_PLATFORM) {
      await chmod(this.#filePath, SECRETS_FILE_MODE_OWNER_ONLY)
    }
  }

  async #enforcePosixPermissions(): Promise<void> {
    if (this.#platform === WIN32_PLATFORM) return
    const fileStats = await stat(this.#filePath)
    if ((fileStats.mode & POSIX_GROUP_OTHER_MASK) === 0) return

    this.#onPermissionWarning?.(
      `Secrets file "${this.#filePath}" has overly broad permissions; tightening to 0600`,
    )
    await chmod(this.#filePath, SECRETS_FILE_MODE_OWNER_ONLY)
  }
}

interface SecretWalkState {
  readonly options: SecretResolutionOptions
  readonly env: Readonly<Record<string, string | undefined>>
  readonly filePath: string
  readonly resolvedSecrets: Set<string>
  readonly issues: ConfigValidationIssue[]
  readonly warnings: ConfigValidationIssue[]
}

function resolveSinglePlaceholder(
  source: 'secret' | 'env',
  key: string,
  segments: JsonPath,
  state: SecretWalkState,
): string | undefined {
  const resolvedValue = source === SECRET_REF_SOURCE ? state.options.getSecret(key) : state.env[key]
  if (resolvedValue !== undefined) {
    if (resolvedValue.length > 0) state.resolvedSecrets.add(resolvedValue)
    return resolvedValue
  }

  const position = locatePathPosition(
    segments,
    state.options.rootNode,
    state.options.lineStartOffsets,
  )
  const missingLabel = source === SECRET_REF_SOURCE ? `密钥 "${key}"` : `环境变量 "${key}"`
  const fixCommand =
    source === SECRET_REF_SOURCE
      ? `请执行 "elysia secret set ${key}" 写入密钥库。`
      : `请在运行环境中设置环境变量 ${key}。`

  state.issues.push({
    code: ConfigErrorCode.SECRET_NOT_FOUND,
    filePath: state.filePath,
    line: position.line,
    column: position.column,
    jsonPointer: toJsonPointer(segments),
    message: `引用的${missingLabel}不存在`,
    suggestion: fixCommand,
  })
  return undefined
}

function recordPlaintextSecretViolation(
  rawValue: string,
  segments: JsonPath,
  state: SecretWalkState,
): void {
  const position = locatePathPosition(
    segments,
    state.options.rootNode,
    state.options.lineStartOffsets,
  )
  const fieldName = String(segments[segments.length - 1] ?? 'secret')
  const suggestedKey = segments.join('.').toLowerCase()
  const issue: ConfigValidationIssue = {
    code: ConfigErrorCode.SECRET_PLAINTEXT,
    filePath: state.filePath,
    line: position.line,
    column: position.column,
    jsonPointer: toJsonPointer(segments),
    message: `敏感字段 "${fieldName}" 不允许直接填写明文`,
    suggestion: `请改为 "\${secret:${suggestedKey}}" 或 "\${env:VAR_NAME}"，或执行 "elysia secret set ${suggestedKey}"。`,
  }

  if (rawValue.length > 0) state.resolvedSecrets.add(rawValue)
  if (state.options.isStrictSecrets) {
    state.issues.push(issue)
    return
  }
  state.warnings.push(issue)
  state.options.onPlaintextWarning?.(issue)
}

function resolveStringNode(rawValue: string, segments: JsonPath, state: SecretWalkState): string {
  const isSecretField = isSecretTargetPath(segments, state.options.extraSecretPointers)
  let hasPlaceholder = false

  const replaced = rawValue.replace(
    INLINE_PLACEHOLDER_PATTERN,
    (fullMatch, rawSource: string, rawKey: string) => {
      hasPlaceholder = true
      const source = rawSource === SECRET_REF_SOURCE ? SECRET_REF_SOURCE : ENV_REF_SOURCE
      const resolved = resolveSinglePlaceholder(source, rawKey, segments, state)
      return resolved ?? fullMatch
    },
  )

  if (isSecretField && !hasPlaceholder && rawValue.length > 0) {
    recordPlaintextSecretViolation(rawValue, segments, state)
  }
  return replaced
}

function recordNestingDepthViolation(segments: JsonPath, state: SecretWalkState): void {
  const position = locatePathPosition(
    segments,
    state.options.rootNode,
    state.options.lineStartOffsets,
  )
  state.issues.push({
    code: ConfigErrorCode.VALIDATION_FAILED,
    filePath: state.filePath,
    line: position.line,
    column: position.column,
    jsonPointer: toJsonPointer(segments),
    message: `配置嵌套深度超过最大限制 (${String(MAX_CONFIG_NESTING_DEPTH)})`,
    suggestion: `请简化配置层级结构，确保对象与数组嵌套深度不超过 ${String(MAX_CONFIG_NESTING_DEPTH)} 层。`,
  })
}

function walkAndResolveNode(
  value: unknown,
  segments: JsonPath,
  state: SecretWalkState,
  depth: number,
): unknown {
  if (typeof value === 'string') {
    return resolveStringNode(value, segments, state)
  }
  if (!Array.isArray(value) && !isPlainRecord(value)) return value

  const nextDepth = depth + 1
  if (nextDepth > MAX_CONFIG_NESTING_DEPTH) {
    recordNestingDepthViolation(segments, state)
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      walkAndResolveNode(item, [...segments, index], state, nextDepth),
    )
  }

  const resolvedRecord: Record<string, unknown> = {}
  for (const [key, nestedValue] of Object.entries(value)) {
    resolvedRecord[key] = walkAndResolveNode(nestedValue, [...segments, key], state, nextDepth)
  }
  return resolvedRecord
}

/**
 * Resolve `${secret:*}` and `${env:*}` placeholders in memory without mutating
 * the raw configuration, enforce strict plaintext secret checks, and collect all
 * resolved secret values for {@link SecretRedactor} registration.
 *
 * @param rawConfig - Schema-validated configuration containing placeholder strings.
 * @param options - Secret lookup, environment map, strict mode flag, and CST location info.
 * @returns In-memory resolved config, resolved secret values, blocking issues, and dev warnings.
 */
export function resolveConfigSecrets(
  rawConfig: ElysiaRootConfig,
  options: SecretResolutionOptions,
): SecretResolutionResult {
  const state: SecretWalkState = {
    options,
    env: options.env ?? process.env,
    filePath: options.filePath ?? DEFAULT_CONFIG_FILE_PATH,
    resolvedSecrets: new Set<string>(),
    issues: [],
    warnings: [],
  }

  const resolvedConfig = walkAndResolveNode(rawConfig, [], state, 0) as ElysiaRootConfig
  return {
    resolvedConfig,
    resolvedSecretValues: [...state.resolvedSecrets],
    issues: state.issues,
    warnings: state.warnings,
  }
}

function buildMaskedSecretDescriptor(rawValue: string): MaskedSecretDescriptor {
  const exactRef = parseExactSecretReference(rawValue)
  if (exactRef) {
    return {
      masked: true,
      source: exactRef.source,
      ref: exactRef.key,
      value: MASKED_VALUE,
    }
  }
  return {
    masked: true,
    source: PLAINTEXT_SOURCE,
    value: MASKED_VALUE,
  }
}

function maskConfigNode(
  value: unknown,
  segments: JsonPath,
  extraSecretPointers: ReadonlySet<string> | undefined,
  depth: number,
): unknown {
  if (typeof value === 'string') {
    if (
      isSensitiveOrSecretPath(segments, extraSecretPointers) ||
      parseExactSecretReference(value) !== undefined
    ) {
      return buildMaskedSecretDescriptor(value)
    }
    return value.replace(INLINE_PLACEHOLDER_PATTERN, MASKED_VALUE)
  }
  if (!Array.isArray(value) && !isPlainRecord(value)) return value

  const nextDepth = depth + 1
  if (nextDepth > MAX_CONFIG_NESTING_DEPTH) {
    return MASKED_VALUE
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      maskConfigNode(item, [...segments, index], extraSecretPointers, nextDepth),
    )
  }

  const maskedRecord: Record<string, unknown> = {}
  for (const [key, nestedValue] of Object.entries(value)) {
    maskedRecord[key] = maskConfigNode(
      nestedValue,
      [...segments, key],
      extraSecretPointers,
      nextDepth,
    )
  }
  return maskedRecord
}

/**
 * Produce a deep masked configuration tree replacing every secret field, sensitive
 * key name, and secret placeholder with a {@link MaskedSecretDescriptor} (`value: '***'`).
 *
 * @param rawConfig - Raw validated configuration (prior to placeholder resolution).
 * @param extraSecretPointers - Optional plugin-declared secret JSON Pointers.
 * @returns Masked object tree guaranteed to contain zero plaintext credentials.
 */
export function maskConfigForApi(
  rawConfig: ElysiaRootConfig,
  extraSecretPointers?: ReadonlySet<string>,
): Readonly<Record<string, unknown>> {
  return maskConfigNode(rawConfig, [], extraSecretPointers, 0) as Readonly<Record<string, unknown>>
}

function maybeMaskJsoncStringNode(
  node: JsoncNode,
  segments: JsonPath,
  edits: Edit[],
  extraSecretPointers: ReadonlySet<string> | undefined,
): void {
  const rawValue = typeof node.value === 'string' ? node.value : ''
  if (
    !isSensitiveOrSecretPath(segments, extraSecretPointers) ||
    parseExactSecretReference(rawValue) !== undefined
  ) {
    return
  }
  edits.push({
    offset: node.offset,
    length: node.length,
    content: MASKED_JSON_STRING_LITERAL,
  })
}

function collectJsoncSecretMaskEdits(
  node: JsoncNode,
  segments: JsonPath,
  edits: Edit[],
  extraSecretPointers: ReadonlySet<string> | undefined,
  depth: number,
): void {
  if (node.type === 'string') {
    maybeMaskJsoncStringNode(node, segments, edits, extraSecretPointers)
    return
  }

  const nextDepth = depth + 1
  if (nextDepth > MAX_CONFIG_NESTING_DEPTH || !node.children) return

  if (node.type === 'object') {
    for (const propertyNode of node.children) {
      const keyNode = propertyNode.children?.[0]
      const valueNode = propertyNode.children?.[1]
      if (!keyNode || !valueNode || typeof keyNode.value !== 'string') continue
      collectJsoncSecretMaskEdits(
        valueNode,
        [...segments, keyNode.value],
        edits,
        extraSecretPointers,
        nextDepth,
      )
    }
    return
  }

  if (node.type === 'array') {
    for (const [index, elementNode] of node.children.entries()) {
      collectJsoncSecretMaskEdits(
        elementNode,
        [...segments, index],
        edits,
        extraSecretPointers,
        nextDepth,
      )
    }
  }
}

/**
 * Mask plaintext secret literals inside raw JSONC text while preserving all comments,
 * indentation, and safe `${secret:*}` / `${env:*}` placeholder references.
 *
 * Prevents unregistered sensitive fields (for example `entries[0].config.botToken`) and
 * short (<6 char) dev plaintext credentials from leaking through `getMaskedSnapshot().rawJsonc`.
 *
 * @param rawJsonc - Original raw JSONC document text.
 * @param extraSecretPointers - Optional additional RFC 6901 secret pointers.
 * @returns Comment-preserving JSONC text with plaintext sensitive string values replaced by `"***"`.
 */
export function maskJsoncTextForApi(
  rawJsonc: string,
  extraSecretPointers?: ReadonlySet<string>,
): string {
  if (findJsoncNestingOverflow(rawJsonc, MAX_CONFIG_NESTING_DEPTH) !== undefined) {
    return MASKED_JSON_STRING_LITERAL
  }
  const parseErrors: ParseError[] = []
  const rootNode = parseTree(rawJsonc, parseErrors, JSONC_MASK_PARSE_OPTIONS)
  if (!rootNode) return rawJsonc

  const edits: Edit[] = []
  collectJsoncSecretMaskEdits(rootNode, [], edits, extraSecretPointers, 0)
  return edits.length > 0 ? applyEdits(rawJsonc, edits) : rawJsonc
}

function hasSecretReferenceInNode(value: unknown, targetKey: string, depth: number): boolean {
  if (typeof value === 'string') {
    for (const match of value.matchAll(INLINE_PLACEHOLDER_PATTERN)) {
      if (
        match[PLACEHOLDER_KIND_GROUP] === SECRET_REF_SOURCE &&
        match[PLACEHOLDER_KEY_GROUP] === targetKey
      ) {
        return true
      }
    }
    return false
  }
  if (!Array.isArray(value) && !isPlainRecord(value)) return false

  const nextDepth = depth + 1
  if (nextDepth > MAX_CONFIG_NESTING_DEPTH) return false
  if (Array.isArray(value)) {
    return value.some((item) => hasSecretReferenceInNode(item, targetKey, nextDepth))
  }
  return Object.values(value).some((nested) =>
    hasSecretReferenceInNode(nested, targetKey, nextDepth),
  )
}

/**
 * Find the IDs of all `entries` whose raw configuration references `${secret:<secretKey>}`.
 *
 * Used by `ctx.config.setSecret()` to trigger targeted L1 reloads only for affected plugins.
 *
 * @param rawConfig - Raw configuration containing unexpanded `${secret:*}` placeholders.
 * @param secretKey - Updated managed secret key name.
 * @returns List of entry IDs referencing `secretKey`.
 */
export function findEntryIdsReferencingSecret(
  rawConfig: ElysiaRootConfig,
  secretKey: string,
): readonly string[] {
  return rawConfig.entries
    .filter((entry) => hasSecretReferenceInNode(entry.config, secretKey, 0))
    .map((entry) => entry.id)
}

/**
 * Synchronize all active plaintext secrets from the store and resolved configuration
 * into the kernel's {@link SecretRedactor}.
 *
 * @param redactor - Active kernel secret redactor.
 * @param storeValues - All values currently persisted in {@link SecretStore}.
 * @param resolvedValues - All secret values resolved from config/env during load.
 */
export function syncSecretsToRedactor(
  redactor: SecretRedactor,
  storeValues: readonly string[],
  resolvedValues: readonly string[],
): void {
  redactor.replaceAll([...storeValues, ...resolvedValues])
}
