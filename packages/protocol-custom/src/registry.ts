/**
 * Platform identifier normalization, offline package verification gate, and
 * instantiable `ProtocolRegistry` managing the 4 built-in EAPI v5 presets plus
 * dynamically registered `custom:<id>` protocol packages.
 */

import {
  type CompiledProtocol,
  getSharedProtocolCompiler,
  type ProtocolCompiler,
  type ProtocolIssue,
  type VerificationReport,
  verifyCompiledPackage,
} from '@elysia-ai/maheshvara'
import {
  ANTHROPIC_MESSAGES_PROTOCOL_ID,
  compileAnthropicProtocol,
} from '@elysia-ai/protocol-anthropic'
import { compileGeminiProtocol, GOOGLE_GEMINI_PROTOCOL_ID } from '@elysia-ai/protocol-gemini'
import { compileOpenAiChatProtocol, OPENAI_CHAT_PROTOCOL_ID } from '@elysia-ai/protocol-openai'
import {
  compileOpenAiResponsesProtocol,
  OPENAI_RESPONSES_PROTOCOL_ID,
} from '@elysia-ai/protocol-responses'
import {
  type SimpleCustomProtocolSpec,
  serializeSimpleCustomProtocolSpec,
} from './simple-builder.ts'

/** Prefix identifying user-authored custom protocols (preserves suffix casing). */
export const CUSTOM_PROTOCOL_PREFIX = 'custom:'

/** Canonical identifiers for all 4 built-in EAPI v5 protocol presets. */
export const BUILTIN_PROTOCOL_IDS = {
  OPENAI_CHAT: OPENAI_CHAT_PROTOCOL_ID,
  OPENAI_RESPONSES: OPENAI_RESPONSES_PROTOCOL_ID,
  ANTHROPIC_MESSAGES: ANTHROPIC_MESSAGES_PROTOCOL_ID,
  GOOGLE_GEMINI: GOOGLE_GEMINI_PROTOCOL_ID,
} as const

/** Union of canonical built-in protocol IDs. */
export type BuiltinProtocolId = (typeof BUILTIN_PROTOCOL_IDS)[keyof typeof BUILTIN_PROTOCOL_IDS]

const BUILTIN_PROTOCOL_ID_LIST: readonly BuiltinProtocolId[] = Object.freeze([
  BUILTIN_PROTOCOL_IDS.OPENAI_CHAT,
  BUILTIN_PROTOCOL_IDS.OPENAI_RESPONSES,
  BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES,
  BUILTIN_PROTOCOL_IDS.GOOGLE_GEMINI,
])

const BUILTIN_PROTOCOL_ID_SET: ReadonlySet<string> = new Set(BUILTIN_PROTOCOL_ID_LIST)

const PROTOCOL_ALIAS_MAP: ReadonlyMap<string, BuiltinProtocolId> = new Map([
  ['openai-chat', BUILTIN_PROTOCOL_IDS.OPENAI_CHAT],
  ['openai-compatible', BUILTIN_PROTOCOL_IDS.OPENAI_CHAT],
  ['chat-completions', BUILTIN_PROTOCOL_IDS.OPENAI_CHAT],
  ['openai-chat-completions', BUILTIN_PROTOCOL_IDS.OPENAI_CHAT],
  ['responses', BUILTIN_PROTOCOL_IDS.OPENAI_RESPONSES],
  ['openai-responses', BUILTIN_PROTOCOL_IDS.OPENAI_RESPONSES],
  ['anthropic', BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES],
  ['anthropic-messages', BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES],
  ['claude', BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES],
  ['gemini', BUILTIN_PROTOCOL_IDS.GOOGLE_GEMINI],
  ['google-gemini', BUILTIN_PROTOCOL_IDS.GOOGLE_GEMINI],
  ['google-generate-content', BUILTIN_PROTOCOL_IDS.GOOGLE_GEMINI],
])

const BUILTIN_COMPILERS: Readonly<
  Record<BuiltinProtocolId, (compiler: ProtocolCompiler) => CompiledProtocol>
> = {
  [BUILTIN_PROTOCOL_IDS.OPENAI_CHAT]: compileOpenAiChatProtocol,
  [BUILTIN_PROTOCOL_IDS.OPENAI_RESPONSES]: compileOpenAiResponsesProtocol,
  [BUILTIN_PROTOCOL_IDS.ANTHROPIC_MESSAGES]: compileAnthropicProtocol,
  [BUILTIN_PROTOCOL_IDS.GOOGLE_GEMINI]: compileGeminiProtocol,
}

const REGISTRATION_ERROR_NAME = 'ProtocolRegistrationError'
const UNKNOWN_REGISTRATION_ERROR = 'unknown error'
const ROOT_ISSUE_PATH = '/'

function isBuiltinProtocolId(id: string): id is BuiltinProtocolId {
  return BUILTIN_PROTOCOL_ID_SET.has(id)
}

/**
 * Normalize a user-supplied or legacy protocol identifier to its canonical form.
 *
 * Known built-in aliases fold to their canonical IDs (`openai-chat` ->
 * `openai-chat-completions`, `claude` -> `anthropic-messages`, etc.), while
 * `custom:<id>` preserves the exact casing of `<id>` (matching Go
 * `NormalizePlatformString`).
 */
export function normalizeProtocolIdentifier(rawId: string): string {
  const trimmed = rawId.trim()
  if (trimmed === '') {
    return ''
  }
  const lower = trimmed.toLowerCase()
  if (lower.startsWith(CUSTOM_PROTOCOL_PREFIX)) {
    return `${CUSTOM_PROTOCOL_PREFIX}${trimmed.slice(CUSTOM_PROTOCOL_PREFIX.length)}`
  }
  return PROTOCOL_ALIAS_MAP.get(lower) ?? lower
}

/** Result returned by {@link validateAndVerifyCustomPackage}. */
export interface CustomPackageValidationResult {
  readonly isOk: boolean
  readonly compiled?: CompiledProtocol
  readonly verification?: VerificationReport
  readonly issues: readonly ProtocolIssue[]
}

/** Options controlling custom protocol registration in {@link ProtocolRegistry}. */
export interface RegisterCustomProtocolOptions {
  /** Require `verifyCompiledPackage` to pass before activating (default `true`). */
  readonly shouldRequireVerification?: boolean
}

/** Descriptor returned when a custom protocol is successfully registered. */
export interface RegisteredCustomProtocol {
  readonly id: string
  readonly specId: string
  readonly compiled: CompiledProtocol
  readonly verification?: VerificationReport
}

/** Summary entry returned by {@link ProtocolRegistry.listProtocols}. */
export interface ProtocolRegistryEntry {
  readonly id: string
  readonly displayName: string
  readonly family: string
  readonly wireVersion: string
  readonly revision: string
  readonly isCustom: boolean
  readonly hash: string
}

/** Configuration options for constructing a {@link ProtocolRegistry}. */
export interface ProtocolRegistryOptions {
  readonly compiler?: ProtocolCompiler
}

/** Structured error thrown when a custom protocol fails compilation or verification. */
export class ProtocolRegistrationError extends Error {
  readonly issues: readonly ProtocolIssue[]
  readonly verification?: VerificationReport

  constructor(
    message: string,
    issues: readonly ProtocolIssue[],
    verification?: VerificationReport,
  ) {
    super(message)
    this.name = REGISTRATION_ERROR_NAME
    this.issues = issues
    this.verification = verification
  }
}

/**
 * Compile and offline-verify a raw EAPI v5 `ProtocolPackage` JSON string with
 * zero network I/O, returning structured diagnostics on failure.
 */
export function validateAndVerifyCustomPackage(
  rawJson: string,
  compiler: ProtocolCompiler = getSharedProtocolCompiler(),
): CustomPackageValidationResult {
  const compilation = compiler.compilePackageRaw(rawJson)
  if (!compilation.compiled || compilation.issues.length > 0) {
    return { isOk: false, issues: compilation.issues }
  }
  const verification = verifyCompiledPackage(compilation.compiled)
  return {
    isOk: verification.passed,
    compiled: compilation.compiled,
    verification,
    issues: verification.issues,
  }
}

function buildRegistryEntry(
  id: string,
  compiled: CompiledProtocol,
  isCustom: boolean,
): ProtocolRegistryEntry {
  const identity = compiled.getIdentity()
  return {
    id,
    displayName: compiled.getSpecName(),
    family: identity.family,
    wireVersion: identity.wireVersion,
    revision: identity.revision,
    isCustom,
    hash: compiled.getHash(),
  }
}

function formatRegistrationIssues(issues: readonly ProtocolIssue[]): string {
  if (issues.length === 0) {
    return UNKNOWN_REGISTRATION_ERROR
  }
  return issues.map((issue) => `${issue.path || ROOT_ISSUE_PATH}: ${issue.reason}`).join('; ')
}

function isRawProtocolPackageObject(entry: Readonly<Record<string, unknown>>): boolean {
  return (
    typeof entry.spec === 'object' &&
    entry.spec !== null &&
    typeof entry.mapping === 'object' &&
    entry.mapping !== null
  )
}

/**
 * Register an inline custom protocol object—either a raw EAPI v5 `ProtocolPackage`
 * (`{ spec, mapping }`) or a concise {@link SimpleCustomProtocolSpec}—onto `registry`.
 *
 * When a `SimpleCustomProtocolSpec` omits `id`, `fallbackId` is applied.
 */
export function registerInlineCustomProtocol(
  registry: ProtocolRegistry,
  rawEntry: Readonly<Record<string, unknown>>,
  fallbackId: string,
  options?: RegisterCustomProtocolOptions,
): RegisteredCustomProtocol {
  if (isRawProtocolPackageObject(rawEntry)) {
    return registry.registerCustomPackageRaw(JSON.stringify(rawEntry), options)
  }
  const explicitId =
    typeof rawEntry.id === 'string' && rawEntry.id.trim().length > 0
      ? rawEntry.id.trim()
      : fallbackId
  const candidateSpec: SimpleCustomProtocolSpec = {
    ...(rawEntry as unknown as SimpleCustomProtocolSpec),
    id: explicitId,
  }
  return registry.registerSimpleCustomSpec(candidateSpec, options)
}

/**
 * Instantiable registry managing the 4 built-in EAPI v5 protocol presets
 * (compiled lazily on demand) and dynamically registered `custom:<id>` packages.
 */
export class ProtocolRegistry {
  private readonly compiler: ProtocolCompiler
  private readonly builtinCache = new Map<BuiltinProtocolId, CompiledProtocol>()
  private readonly customProtocols = new Map<string, CompiledProtocol>()
  private readonly customBareAliases = new Map<string, string>()

  constructor(options: ProtocolRegistryOptions = {}) {
    this.compiler = options.compiler ?? getSharedProtocolCompiler()
  }

  /** Return the shared {@link ProtocolCompiler} backing this registry. */
  getCompiler(): ProtocolCompiler {
    return this.compiler
  }

  /**
   * Compile, optionally verify, and register a raw EAPI v5 `ProtocolPackage`
   * JSON document under `custom:<spec.id>` (and `<spec.id>` if non-colliding
   * with built-in IDs or aliases).
   */
  registerCustomPackageRaw(
    rawJson: string,
    options: RegisterCustomProtocolOptions = {},
  ): RegisteredCustomProtocol {
    const shouldRequireVerification = options.shouldRequireVerification !== false
    const { compiled, verification } = this.compileCustomPackage(rawJson, shouldRequireVerification)

    const specId = compiled.getSpec().id
    const canonicalId = `${CUSTOM_PROTOCOL_PREFIX}${specId}`
    this.customProtocols.set(canonicalId, compiled)

    const lowerSpecId = specId.toLowerCase()
    if (!isBuiltinProtocolId(lowerSpecId) && !PROTOCOL_ALIAS_MAP.has(lowerSpecId)) {
      this.customBareAliases.set(lowerSpecId, canonicalId)
    }

    return { id: canonicalId, specId, compiled, verification }
  }

  /**
   * Lower a concise {@link SimpleCustomProtocolSpec} into EAPI v5 JSON,
   * compile, verify, and register it under `custom:<simpleSpec.id>`.
   */
  registerSimpleCustomSpec(
    simpleSpec: SimpleCustomProtocolSpec,
    options: RegisterCustomProtocolOptions = {},
  ): RegisteredCustomProtocol {
    return this.registerCustomPackageRaw(serializeSimpleCustomProtocolSpec(simpleSpec), options)
  }

  /** Resolve a built-in preset, alias, or registered custom protocol by ID. */
  resolveProtocol(idOrAlias: string): CompiledProtocol {
    const resolved = this.tryResolveProtocol(idOrAlias)
    if (resolved !== undefined) {
      return resolved
    }
    throw new Error(`unknown protocol "${idOrAlias}"`)
  }

  /** Return `true` if `idOrAlias` resolves to a built-in or registered custom protocol. */
  hasProtocol(idOrAlias: string): boolean {
    return this.tryResolveProtocol(idOrAlias) !== undefined
  }

  /** List all 4 built-in presets followed by all registered custom protocols. */
  listProtocols(): ProtocolRegistryEntry[] {
    const entries: ProtocolRegistryEntry[] = []
    for (const builtinId of BUILTIN_PROTOCOL_ID_LIST) {
      const compiled = this.resolveBuiltin(builtinId)
      entries.push(buildRegistryEntry(builtinId, compiled, false))
    }
    for (const [id, compiled] of this.customProtocols.entries()) {
      entries.push(buildRegistryEntry(id, compiled, true))
    }
    return entries
  }

  /**
   * Remove a registered custom protocol (accepting either `custom:<id>` or bare `<id>`).
   * Built-in protocols cannot be unregistered and always return `false`.
   */
  unregisterCustomProtocol(id: string): boolean {
    const normalized = normalizeProtocolIdentifier(id)
    if (normalized === '' || isBuiltinProtocolId(normalized)) {
      return false
    }
    const canonicalKey = normalized.startsWith(CUSTOM_PROTOCOL_PREFIX)
      ? normalized
      : this.customBareAliases.get(normalized)
    const existing = canonicalKey !== undefined ? this.customProtocols.get(canonicalKey) : undefined
    if (canonicalKey === undefined || existing === undefined) {
      return false
    }
    this.customProtocols.delete(canonicalKey)
    const lowerSpecId = existing.getSpec().id.toLowerCase()
    if (this.customBareAliases.get(lowerSpecId) === canonicalKey) {
      this.customBareAliases.delete(lowerSpecId)
    }
    return true
  }

  private compileCustomPackage(
    rawJson: string,
    shouldRequireVerification: boolean,
  ): { compiled: CompiledProtocol; verification?: VerificationReport } {
    if (shouldRequireVerification) {
      const validation = validateAndVerifyCustomPackage(rawJson, this.compiler)
      if (!validation.isOk || !validation.compiled) {
        throw new ProtocolRegistrationError(
          `custom protocol validation failed: ${formatRegistrationIssues(validation.issues)}`,
          validation.issues,
          validation.verification,
        )
      }
      return { compiled: validation.compiled, verification: validation.verification }
    }
    const compilation = this.compiler.compilePackageRaw(rawJson)
    if (!compilation.compiled || compilation.issues.length > 0) {
      throw new ProtocolRegistrationError(
        `custom protocol compilation failed: ${formatRegistrationIssues(compilation.issues)}`,
        compilation.issues,
      )
    }
    return { compiled: compilation.compiled }
  }

  private tryResolveProtocol(idOrAlias: string): CompiledProtocol | undefined {
    const normalized = normalizeProtocolIdentifier(idOrAlias)
    if (normalized === '') {
      return undefined
    }
    if (isBuiltinProtocolId(normalized)) {
      return this.resolveBuiltin(normalized)
    }
    const directCustom = this.customProtocols.get(normalized)
    if (directCustom !== undefined) {
      return directCustom
    }
    const aliasTarget = this.customBareAliases.get(normalized)
    return aliasTarget !== undefined ? this.customProtocols.get(aliasTarget) : undefined
  }

  private resolveBuiltin(id: BuiltinProtocolId): CompiledProtocol {
    const cached = this.builtinCache.get(id)
    if (cached !== undefined) {
      return cached
    }
    const compiled = BUILTIN_COMPILERS[id](this.compiler)
    this.builtinCache.set(id, compiled)
    return compiled
  }
}
