/**
 * Authenticated continuation envelope codec (`elysia-continuation.v1.*`),
 * Go-struct-field-ordered node digesting, summary-projection matching, and
 * restoration helpers matching Go `protocol/continuation.go`.
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import {
  encodeGoCanonicalString,
  encodeIntegerValue,
  encodeStringValue,
  type JsonValue,
  parseRawJsonValue,
} from '../value/index.ts'
import { createStreamError, type Identity, IssueCode, type Scope } from './diagnostics.ts'
import {
  canonicalizeReasoningNode,
  cloneCoreNode,
  cloneCoreResource,
  cloneNative,
  cloneProvenance,
  encodeCoreNodeRaw,
  encodeIdentityRaw,
  encodeScopeRaw,
  isPlainReasoningTextPart,
  parseCoreNodeFromValue,
  parseIdentityFromValue,
  parseScopeFromValue,
} from './node.ts'
import { type CoreNode, type CoreResource, isScopeCompatible, NodeKind } from './types.ts'
import {
  assertAllowedKeys,
  isNonNullJsonValue,
  isPresentJsonValue,
  joinJsonFields,
  pushOptionalString,
  type RawJsonField,
  readOptionalStringField,
  readStrictInt64,
  readStrictObject,
  requireStringField,
  tryDecodeString,
} from './value-codec.ts'

/** Wire prefix and AAD used for AES-256-GCM continuation envelopes. */
export const CONTINUATION_PREFIX = 'elysia-continuation.v1.'

/** HMAC key derivation info string matching Go `NewContinuationCodec`. */
export const CONTINUATION_KEY_INFO = 'elysia/protocol-continuation/v1'

const CONTINUATION_RECORD_VERSION = 1
const AES_256_GCM_ALGORITHM = 'aes-256-gcm'
const HASH_ALGORITHM_SHA256 = 'sha256'
const HEX_ENCODING = 'hex'
const UTF8_ENCODING = 'utf8'
const BASE64URL_ENCODING = 'base64url'
const GCM_NONCE_BYTES = 12
const GCM_TAG_BYTES = 16
const TOKEN_LENGTH_MULTIPLIER = 2
const CONTINUATION_TOKEN_OVERHEAD = 256
const CONTINUATION_ID_RANDOM_BYTES = 24
const MS_PER_SECOND = 1000
const REASONING_SUMMARY_JOIN_SEPARATOR = '\n\n'
const HISTORY_ENTRY_SEPARATOR = '\n'
const HISTORY_FIELD_SEPARATOR = ':'
const RESOURCE_KIND_SIGNATURE = 'signature'
const RESOURCE_KIND_ENCRYPTED_CONTENT = 'encrypted_content'
const CONTINUATION_PATH = '/continuation'
const BASE64URL_NO_PAD_PATTERN = /^[A-Za-z0-9_-]*$/

const CONTINUATION_RECORD_KEYS = new Set([
  'version',
  'id',
  'owner',
  'session',
  'scope',
  'protocol',
  'parent',
  'ordinal',
  'digest',
  'node',
  'expiresAt',
])

const AAD_BUFFER = Buffer.from(CONTINUATION_PREFIX, UTF8_ENCODING)

/** Sealed continuation record containing only the authenticated fragment metadata and node. */
export interface ContinuationRecord {
  version: number
  id: string
  owner: string
  session?: string
  scope: Scope
  protocol: Identity
  parent: string
  ordinal: number
  digest: string
  node: CoreNode
  expiresAt: bigint
}

/** Keyed incremental history digest matching Go `ContinuationHistoryDigest`. */
export class ContinuationHistoryDigest {
  private readonly key: Uint8Array
  private readonly chunks: string[] = []

  constructor(key: Uint8Array) {
    this.key = key
  }

  /** Append one unchanged semantic node's role and digest in wire order. */
  append(role: string, nodeDigest: string): void {
    if (this.chunks.length > 0) {
      this.chunks.push(HISTORY_ENTRY_SEPARATOR)
    }
    this.chunks.push(role, HISTORY_FIELD_SEPARATOR, nodeDigest)
  }

  /** Return the current prefix digest as lowercase SHA-256 HMAC hex. */
  sum(): string {
    const mac = createHmac(HASH_ALGORITHM_SHA256, this.key)
    for (const chunk of this.chunks) {
      mac.update(chunk, UTF8_ENCODING)
    }
    return mac.digest(HEX_ENCODING)
  }
}

/** AES-256-GCM + HMAC-SHA256 codec for `elysia-continuation.v1.*` envelopes. */
export class ContinuationCodec {
  private readonly key: Buffer

  constructor(masterKey: Uint8Array) {
    if (masterKey.byteLength === 0) {
      throw new Error('continuation encryption requires the configured master key')
    }
    this.key = deriveContinuationKey(masterKey)
  }

  /** Compute a keyed HMAC-SHA256 hex digest over `text`. */
  computeKeyedDigest(text: string): string {
    return createHmac(HASH_ALGORITHM_SHA256, this.key)
      .update(text, UTF8_ENCODING)
      .digest(HEX_ENCODING)
  }

  /** Create an incremental keyed history digest accumulator. */
  createHistoryDigest(): ContinuationHistoryDigest {
    return new ContinuationHistoryDigest(this.key)
  }

  /** Compute a keyed history digest across an ordered list of `{ role, digest }` entries. */
  computeHistoryDigest(entries: readonly { role: string; digest: string }[]): string {
    const accumulator = this.createHistoryDigest()
    for (const entry of entries) {
      accumulator.append(entry.role, entry.digest)
    }
    return accumulator.sum()
  }

  /** Seal a {@link ContinuationRecord} into an authenticated `elysia-continuation.v1.*` token. */
  sealRecord(record: ContinuationRecord, byteLimit: number): string {
    const plaintext = Buffer.from(encodeContinuationRecordRaw(record), UTF8_ENCODING)
    if (plaintext.byteLength > byteLimit) {
      throw new Error('continuation record exceeds byte limit')
    }
    const nonce = randomBytes(GCM_NONCE_BYTES)
    const cipher = createCipheriv(AES_256_GCM_ALGORITHM, this.key, nonce, {
      authTagLength: GCM_TAG_BYTES,
    })
    cipher.setAAD(AAD_BUFFER)
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const authTag = cipher.getAuthTag()
    const payload = Buffer.concat([nonce, encrypted, authTag])
    return `${CONTINUATION_PREFIX}${payload.toString(BASE64URL_ENCODING)}`
  }

  /**
   * Open and verify an `elysia-continuation.v1.*` envelope.
   * Rejects malformed encodings, tampered ciphertext/AAD, oversized payloads,
   * unsupported versions, and expired records.
   */
  openToken(
    token: string,
    byteLimit: number,
    nowUnixSeconds: bigint = BigInt(Math.floor(Date.now() / MS_PER_SECOND)),
  ): ContinuationRecord {
    if (
      !token.startsWith(CONTINUATION_PREFIX) ||
      token.length > TOKEN_LENGTH_MULTIPLIER * byteLimit + CONTINUATION_TOKEN_OVERHEAD
    ) {
      throw new Error('invalid continuation envelope')
    }
    const encoded = token.slice(CONTINUATION_PREFIX.length)
    if (!BASE64URL_NO_PAD_PATTERN.test(encoded)) {
      throw new Error('invalid continuation encoding')
    }
    const raw = Buffer.from(encoded, BASE64URL_ENCODING)
    if (raw.byteLength < GCM_NONCE_BYTES + GCM_TAG_BYTES) {
      throw new Error('invalid continuation encoding')
    }
    const nonce = raw.subarray(0, GCM_NONCE_BYTES)
    const ciphertext = raw.subarray(GCM_NONCE_BYTES, raw.byteLength - GCM_TAG_BYTES)
    const authTag = raw.subarray(raw.byteLength - GCM_TAG_BYTES)

    let plaintext: Buffer
    try {
      const decipher = createDecipheriv(AES_256_GCM_ALGORITHM, this.key, nonce, {
        authTagLength: GCM_TAG_BYTES,
      })
      decipher.setAAD(AAD_BUFFER)
      decipher.setAuthTag(authTag)
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    } catch {
      throw new Error('continuation authentication failed')
    }
    if (plaintext.byteLength > byteLimit) {
      throw new Error('continuation record exceeds byte limit')
    }
    const record = parseContinuationRecordFromValue(
      parseRawJsonValue(plaintext.toString(UTF8_ENCODING)),
    )
    if (record.version !== CONTINUATION_RECORD_VERSION || record.expiresAt <= nowUnixSeconds) {
      throw new Error('continuation is expired or has an unsupported version')
    }
    return record
  }
}

/** Derive the 32-byte AES-256-GCM key via `HMAC-SHA256(masterKey, CONTINUATION_KEY_INFO)`. */
export function deriveContinuationKey(masterKey: Uint8Array): Buffer {
  return createHmac(HASH_ALGORITHM_SHA256, masterKey)
    .update(CONTINUATION_KEY_INFO, UTF8_ENCODING)
    .digest()
}

/** Generate a random 24-byte hex continuation record identifier. */
export function createContinuationId(): string {
  return randomBytes(CONTINUATION_ID_RANDOM_BYTES).toString(HEX_ENCODING)
}

function hasSignificantReasoningPayload(node: CoreNode): boolean {
  return isPresentJsonValue(node.payload) && tryDecodeString(node.payload) !== ''
}

/** Report whether a reasoning node carries any visible text or structured children. */
export function hasVisibleReasoningPayload(node: CoreNode): boolean {
  return (
    hasSignificantReasoningPayload(node) ||
    (node.reasoningContent !== undefined && node.reasoningContent.length > 0) ||
    (node.children !== undefined && node.children.length > 0)
  )
}

/**
 * Flatten a structured/summary reasoning node whose visible text lives solely
 * in plain-text summary children into the equivalent plain visible reasoning
 * node emitted by cross-protocol projection (joining parts with `'\n\n'`).
 */
export function projectSummaryReasoningNode(node: CoreNode): CoreNode | null {
  if (
    node.kind !== NodeKind.REASONING ||
    node.children === undefined ||
    node.children.length === 0 ||
    hasSignificantReasoningPayload(node) ||
    (node.reasoningContent !== undefined && node.reasoningContent.length > 0)
  ) {
    return null
  }
  const parts: string[] = []
  for (const child of node.children) {
    const decoded = tryDecodeString(child.payload)
    if (!isPlainReasoningTextPart(child) || decoded === null) {
      return null
    }
    parts.push(decoded)
  }
  return {
    kind: NodeKind.REASONING,
    payload: encodeStringValue(parts.join(REASONING_SUMMARY_JOIN_SEPARATOR)),
  }
}

/**
 * Compute the lowercase SHA-256 hex digest of a semantic node matching Go
 * `ContinuationNodeDigest`: canonicalizes reasoning, clears adapter and
 * presentation fields recursively, retains `metadata, kind, reasoningForm,
 * reasoningContent, callId, name, payload, input, children`, and serializes
 * in Go's exact `Node` struct field order with Go-canonical string escaping.
 */
export function computeContinuationNodeDigest(node: CoreNode): string {
  const canonical = canonicalizeReasoningNode(node)
  const sanitized = sanitizeNodeForDigest(canonical)
  const serialized = encodeCoreNodeRaw(sanitized)
  return createHash(HASH_ALGORITHM_SHA256).update(serialized, UTF8_ENCODING).digest(HEX_ENCODING)
}

function sanitizeNodeForDigest(node: CoreNode): CoreNode {
  const sanitized: CoreNode = { kind: node.kind }
  if (node.metadata !== undefined && node.metadata.length > 0) {
    sanitized.metadata = node.metadata.map((entry) => ({ ...entry }))
  }
  if (node.reasoningForm !== undefined && node.reasoningForm !== '') {
    sanitized.reasoningForm = node.reasoningForm
  }
  if (node.reasoningContent !== undefined) {
    sanitized.reasoningContent = node.reasoningContent.map(sanitizeNodeForDigest)
  }
  if (isPresentJsonValue(node.callId)) sanitized.callId = node.callId
  if (isPresentJsonValue(node.name)) sanitized.name = node.name
  if (
    isPresentJsonValue(node.payload) &&
    (node.kind !== NodeKind.REASONING || hasSignificantReasoningPayload(node))
  ) {
    sanitized.payload = node.payload
  }
  if (node.input !== undefined) {
    sanitized.input = { ...node.input }
  }
  if (node.children !== undefined && node.children.length > 0) {
    sanitized.children = node.children.map(sanitizeNodeForDigest)
  }
  return sanitized
}

function isSummaryProjectionMatch(record: ContinuationRecord, digest: string): boolean {
  const projected = projectSummaryReasoningNode(record.node)
  return (
    projected !== null &&
    computeContinuationNodeDigest(record.node) === record.digest &&
    computeContinuationNodeDigest(projected) === digest
  )
}

/**
 * Report whether `record` matches `digest` directly or via its deterministic
 * `projectSummaryReasoningNode` visible-text projection.
 */
export function doesContinuationRecordMatchDigest(
  record: ContinuationRecord,
  digest: string,
): boolean {
  return record.digest === digest || isSummaryProjectionMatch(record, digest)
}

/** Return `true` for opaque provider continuation resources (`signature` or `encrypted_content`). */
export function isContinuationResource(resource: CoreResource): boolean {
  return (
    resource.kind === RESOURCE_KIND_SIGNATURE || resource.kind === RESOURCE_KIND_ENCRYPTED_CONTENT
  )
}

/** Report whether a node carries any continuation resource (`signature` or `encrypted_content`). */
export function hasContinuationState(node: CoreNode): boolean {
  return node.resources?.some(isContinuationResource) ?? false
}

/** Report whether a node carries a `signature` resource. */
export function hasSignature(node: CoreNode): boolean {
  return node.resources?.some((resource) => resource.kind === RESOURCE_KIND_SIGNATURE) ?? false
}

function extractContinuationResources(node: CoreNode): CoreResource[] {
  return (node.resources ?? []).filter(isContinuationResource).map(cloneCoreResource)
}

/** Validate that `record` matches the expected owner, scope, and wire family/version. */
export function validateContinuationTarget(
  record: ContinuationRecord,
  owner: string,
  scope: Scope,
  targetIdentity: Identity,
): void {
  if (
    record.owner !== owner ||
    !isScopeCompatible(record.scope, scope) ||
    record.protocol.family !== targetIdentity.family ||
    record.protocol.wireVersion !== targetIdentity.wireVersion
  ) {
    throw createStreamError(
      IssueCode.RESOURCE_SCOPE_MISMATCH,
      CONTINUATION_PATH,
      'continuation owner, account, model or protocol differs',
    )
  }
}

/**
 * Restore authenticated continuation state onto an unchanged visible history node.
 * Returns a mutated/updated copy without replacing modified client content.
 */
export function restoreContinuation(
  node: CoreNode,
  record: ContinuationRecord,
  owner: string,
  scope: Scope,
  targetIdentity: Identity,
): CoreNode {
  validateContinuationTarget(record, owner, scope, targetIdentity)
  const digest = computeContinuationNodeDigest(node)
  const isSummaryProjection = digest !== record.digest
  if (isSummaryProjection && !isSummaryProjectionMatch(record, digest)) {
    throw createStreamError(
      IssueCode.CONTINUATION_UNAVAILABLE,
      CONTINUATION_PATH,
      'continuation content changed',
    )
  }
  const restored = cloneCoreNode(node)
  if (isSummaryProjection) {
    restored.reasoningForm = record.node.reasoningForm
    restored.children = record.node.children?.map(cloneCoreNode)
    restored.reasoningContent = record.node.reasoningContent?.map(cloneCoreNode)
    delete restored.payload
  }
  if (hasContinuationState(restored)) {
    return restored
  }
  const continuationResources = extractContinuationResources(record.node)
  restored.resources = [...(restored.resources ?? []), ...continuationResources]
  if (record.node.source !== undefined) {
    restored.source = cloneProvenance(record.node.source)
  }
  if (record.node.native !== undefined) {
    restored.native = cloneNative(record.node.native)
  }
  return restored
}

/**
 * Reconstruct an authenticated opaque reasoning node (carrying no visible text
 * or children) when the client wire protocol cannot represent an empty block.
 */
export function restoreEmptyReasoningContinuation(
  record: ContinuationRecord,
  owner: string,
  scope: Scope,
  targetIdentity: Identity,
): CoreNode {
  validateContinuationTarget(record, owner, scope, targetIdentity)
  if (record.node.kind !== NodeKind.REASONING || hasVisibleReasoningPayload(record.node)) {
    throw createStreamError(
      IssueCode.CONTINUATION_UNAVAILABLE,
      CONTINUATION_PATH,
      'continuation requires an unchanged visible history node',
    )
  }
  if (computeContinuationNodeDigest(record.node) !== record.digest) {
    throw createStreamError(
      IssueCode.CONTINUATION_UNAVAILABLE,
      CONTINUATION_PATH,
      'continuation content changed',
    )
  }
  const resources = extractContinuationResources(record.node)
  if (resources.length === 0) {
    throw createStreamError(
      IssueCode.CONTINUATION_UNAVAILABLE,
      CONTINUATION_PATH,
      'continuation carries no protected state',
    )
  }
  const node: CoreNode = {
    kind: NodeKind.REASONING,
    resources,
  }
  if (record.node.reasoningForm !== undefined && record.node.reasoningForm !== '') {
    node.reasoningForm = record.node.reasoningForm
  }
  if (record.node.source !== undefined) {
    node.source = cloneProvenance(record.node.source)
  }
  if (record.node.native !== undefined) {
    node.native = cloneNative(record.node.native)
  }
  return node
}

function encodeContinuationRecordRaw(record: ContinuationRecord): string {
  const fields: RawJsonField[] = [
    { key: 'version', raw: encodeIntegerValue(record.version).raw },
    { key: 'id', raw: encodeGoCanonicalString(record.id) },
    { key: 'owner', raw: encodeGoCanonicalString(record.owner) },
  ]
  pushOptionalString(fields, 'session', record.session)
  fields.push(
    { key: 'scope', raw: encodeScopeRaw(record.scope) },
    { key: 'protocol', raw: encodeIdentityRaw(record.protocol) },
    { key: 'parent', raw: encodeGoCanonicalString(record.parent) },
    { key: 'ordinal', raw: encodeIntegerValue(record.ordinal).raw },
    { key: 'digest', raw: encodeGoCanonicalString(record.digest) },
    { key: 'node', raw: encodeCoreNodeRaw(record.node) },
    { key: 'expiresAt', raw: record.expiresAt.toString() },
  )
  return joinJsonFields(fields)
}

function parseContinuationRecordFromValue(value: JsonValue): ContinuationRecord {
  const fields = readStrictObject(value, '')
  assertAllowedKeys(fields, CONTINUATION_RECORD_KEYS, '')
  const version = Number(readStrictInt64(fields.version, '/version'))
  const id = requireStringField(fields, 'id', '')
  const owner = requireStringField(fields, 'owner', '')
  const session = readOptionalStringField(fields, 'session', '')
  const scope = isNonNullJsonValue(fields.scope) ? parseScopeFromValue(fields.scope, '/scope') : {}
  if (!isNonNullJsonValue(fields.protocol)) {
    throw createStreamError(IssueCode.INVALID_INPUT, '/protocol', 'missing protocol identity')
  }
  const protocol = parseIdentityFromValue(fields.protocol, '/protocol')
  const parent = requireStringField(fields, 'parent', '')
  const ordinal = Number(readStrictInt64(fields.ordinal, '/ordinal'))
  const digest = requireStringField(fields, 'digest', '')
  if (!isNonNullJsonValue(fields.node)) {
    throw createStreamError(IssueCode.INVALID_INPUT, '/node', 'missing continuation node')
  }
  const node = parseCoreNodeFromValue(fields.node, '/node')
  const expiresAt = readStrictInt64(fields.expiresAt, '/expiresAt')
  const record: ContinuationRecord = {
    version,
    id,
    owner,
    scope,
    protocol,
    parent,
    ordinal,
    digest,
    node,
    expiresAt,
  }
  if (session !== undefined && session !== '') {
    record.session = session
  }
  return record
}
