/**
 * Streaming item identity alias tracker (`item:<id>`, `call:<callId>`, `index:<ordinal>`)
 * and bounded sliding-window sequence deduplicator matching Go `model.go` and
 * `protocol/stream/sequence.go`.
 */

import { createHash } from 'node:crypto'
import type { JsonValue } from '../value/index.ts'
import { createStreamError, IssueCode } from './diagnostics.ts'
import { isPresentJsonValue, tryDecodeString } from './value-codec.ts'

const ITEM_IDENTITY_KINDS = 3
const MIN_SEQUENCE_WINDOW = 1
const ITEM_PREFIX = 'item:'
const CALL_PREFIX = 'call:'
const INDEX_PREFIX = 'index:'
const ITEM_ID_PATH = '/itemId'
const PARENT_ID_PATH = '/parentId'
const SEQUENCE_PATH = '/sequence'
const SHA256_ALGORITHM = 'sha256'
const HEX_ENCODING = 'hex'

/**
 * Tracks unambiguous stream item aliases across `item:<id>`, `call:<callId>`,
 * and `index:<ordinal>`. Rejects events that link two distinct known items or
 * exceed the configured alias limit.
 */
export class ItemIdentityTracker {
  private readonly aliases = new Map<string, string>()
  private readonly limit: number

  constructor(maxItems: number) {
    this.limit = maxItems * ITEM_IDENTITY_KINDS
  }

  /**
   * Resolve an existing parent item reference without minting an alias for an orphan.
   * Returns `''` when `parentId` is absent.
   */
  resolveParent(parentId: JsonValue | undefined): string {
    if (!isPresentJsonValue(parentId)) {
      return ''
    }
    const decodedId = tryDecodeString(parentId)
    const resolved =
      decodedId !== null && decodedId !== ''
        ? this.aliases.get(`${ITEM_PREFIX}${decodedId}`)
        : undefined
    if (resolved === undefined) {
      throw createStreamError(
        IssueCode.INVALID_ASSOCIATION,
        PARENT_ID_PATH,
        'parent must reference an already started item',
      )
    }
    return resolved
  }

  /**
   * Return the canonical key for `(itemId, callId, index)` and bind any newly
   * seen aliases. Rejects conflicting aliases that point to different items.
   */
  resolve(
    itemId: JsonValue | undefined,
    callId: JsonValue | undefined,
    index: number | undefined,
  ): string {
    const identities = collectAliasTokens(itemId, callId, index)
    const [firstIdentity] = identities
    if (firstIdentity === undefined) {
      throw createStreamError(IssueCode.INVALID_ASSOCIATION, ITEM_ID_PATH, 'item has no identity')
    }
    let key = ''
    for (const token of identities) {
      const previous = this.aliases.get(token)
      if (previous !== undefined) {
        if (key !== '' && key !== previous) {
          throw createStreamError(
            IssueCode.INVALID_ASSOCIATION,
            ITEM_ID_PATH,
            'event links two distinct items',
          )
        }
        key = previous
      }
    }
    if (key === '') {
      key = firstIdentity
    }
    const additions = identities.filter((token) => !this.aliases.has(token))
    if (this.aliases.size + additions.length > this.limit) {
      throw createStreamError(IssueCode.LIMIT_EXCEEDED, ITEM_ID_PATH, 'too many item aliases')
    }
    for (const token of additions) {
      this.aliases.set(token, key)
    }
    return key
  }

  /** Number of active aliases stored in this tracker. */
  size(): number {
    return this.aliases.size
  }

  /** Drop all tracked aliases. */
  clear(): void {
    this.aliases.clear()
  }
}

function collectAliasTokens(
  itemId: JsonValue | undefined,
  callId: JsonValue | undefined,
  index: number | undefined,
): string[] {
  const tokens: string[] = []
  for (const [prefix, value] of [
    [ITEM_PREFIX, itemId],
    [CALL_PREFIX, callId],
  ] as const) {
    if (!isPresentJsonValue(value)) {
      continue
    }
    const decoded = tryDecodeString(value)
    if (decoded === null || decoded === '') {
      throw createStreamError(
        IssueCode.INVALID_ASSOCIATION,
        ITEM_ID_PATH,
        'item/call identity must be a nonempty string',
      )
    }
    tokens.push(`${prefix}${decoded}`)
  }
  if (index !== undefined) {
    tokens.push(`${INDEX_PREFIX}${index}`)
  }
  return tokens
}

interface SequenceRecord {
  sequence: bigint
  digest: string
}

/**
 * Deduplicates declared stream sequence numbers inside a bounded sliding window.
 * Identical payload repeats return `false`; reused sequences with differing
 * digests or out-of-order sequences throw `upstream_contract_violation`.
 */
export class SequenceTracker {
  private readonly records: Array<SequenceRecord | undefined> = []
  private readonly seen = new Map<bigint, string>()
  private limit: number
  private next = 0
  private count = 0
  private last = 0n

  constructor(limit: number) {
    this.limit = Math.max(MIN_SEQUENCE_WINDOW, limit)
  }

  /** Number of active sequence records retained in the sliding window. */
  size(): number {
    return this.count
  }

  /** Shrink the active window capacity, evicting the oldest entries first. */
  trim(newLimit: number): void {
    const bounded = Math.max(0, newLimit)
    if (bounded >= this.limit) {
      return
    }
    while (this.count > bounded) {
      this.dropOldest()
    }
    this.limit = bounded
  }

  /** Evict the oldest retained sequence record from the sliding window. */
  dropOldest(): void {
    if (this.count === 0) {
      return
    }
    const oldest = this.records[this.next]
    if (oldest !== undefined) {
      this.seen.delete(oldest.sequence)
    }
    this.records[this.next] = undefined
    this.next = (this.next + 1) % this.records.length
    this.count -= 1
  }

  /**
   * Accept a sequence event using the SHA-256 hex digest of `payload`.
   * Returns `false` when the sequence+payload pair was already observed.
   */
  accept(sequence: bigint, payload: string | Uint8Array): boolean {
    const digest = createHash(SHA256_ALGORITHM).update(payload).digest(HEX_ENCODING)
    return this.acceptDigest(sequence, digest)
  }

  /**
   * Accept a sequence event with a precomputed digest string.
   * Returns `false` when the exact sequence+digest pair was already observed.
   */
  acceptDigest(sequence: bigint, digest: string): boolean {
    const previous = this.seen.get(sequence)
    if (previous !== undefined) {
      if (previous === digest) {
        return false
      }
      throw createStreamError(
        IssueCode.UPSTREAM_CONTRACT_VIOLATION,
        SEQUENCE_PATH,
        'sequence number was reused with different event content',
      )
    }
    if (this.count > 0 && sequence <= this.last) {
      throw createStreamError(
        IssueCode.UPSTREAM_CONTRACT_VIOLATION,
        SEQUENCE_PATH,
        'event sequence moved backwards or exceeded the replay window',
      )
    }
    if (this.limit === 0) {
      return true
    }
    this.last = sequence
    const record: SequenceRecord = { sequence, digest }
    if (this.count === this.limit) {
      this.dropOldest()
    }
    this.seen.set(sequence, digest)
    if (this.count === this.records.length) {
      this.records.push(record)
    } else {
      const slot = (this.next + this.count) % this.records.length
      this.records[slot] = record
    }
    this.count += 1
    return true
  }

  /** Clear all retained sequence records. */
  clear(): void {
    this.records.length = 0
    this.seen.clear()
    this.next = 0
    this.count = 0
    this.last = 0n
  }
}
