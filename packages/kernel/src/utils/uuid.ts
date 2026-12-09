/**
 * RFC 9562 monotonic UUIDv7 generator using a 48-bit Unix millisecond timestamp,
 * a 12-bit monotonic sub-millisecond counter (`rand_a`, Method 1), and 62 bits of
 * cryptographic randomness (`rand_b`).
 */

import { randomBytes } from 'node:crypto'

const UUID_BYTE_LENGTH = 16
const UUID_TIMESTAMP_BYTES = 6
const MAX_UUID_V7_TIMESTAMP_MS = 0xffff_ffff_ffff
const BYTE_MASK = 0xff
const BYTE_MODULUS = 256
const BITS_PER_BYTE = 8
const UUID_V7_VERSION_PREFIX = 0x70
const UUID_V7_VERSION_LOW_NIBBLE_MASK = 0x0f
const UUID_VARIANT_PREFIX = 0x80
const UUID_VARIANT_LOW_BITS_MASK = 0x3f
const UUID_COUNTER_MAX = 0x0fff
const UUID_COUNTER_SEED_HIGH_MASK = 0x07
const VERSION_BYTE_INDEX = 6
const COUNTER_LOW_BYTE_INDEX = 7
const VARIANT_BYTE_INDEX = 8
const HEX_ENCODING = 'hex' as const
const HEX_SLICE_TIME_LOW = 8
const HEX_SLICE_TIME_MID = 12
const HEX_SLICE_TIME_HIGH = 16
const HEX_SLICE_CLOCK_SEQ = 20

interface MonotonicCounterState {
  lastRequestedMs: number
  lastTimestampMs: number
  lastSequence: number
}

interface TimestampSequencePair {
  readonly timestampMs: number
  readonly sequence: number
}

const wallClockState: MonotonicCounterState = {
  lastRequestedMs: -1,
  lastTimestampMs: -1,
  lastSequence: 0,
}

const explicitClockState: MonotonicCounterState = {
  lastRequestedMs: -1,
  lastTimestampMs: -1,
  lastSequence: 0,
}

function seedSubMillisecondCounter(entropy: Uint8Array): number {
  const highBits = (entropy[VERSION_BYTE_INDEX] ?? 0) & UUID_COUNTER_SEED_HIGH_MASK
  const lowBits = entropy[COUNTER_LOW_BYTE_INDEX] ?? 0
  return (highBits << BITS_PER_BYTE) | lowBits
}

function incrementMonotonicCounter(
  state: MonotonicCounterState,
  entropy: Uint8Array,
): TimestampSequencePair {
  state.lastSequence += 1
  if (state.lastSequence > UUID_COUNTER_MAX) {
    state.lastTimestampMs = Math.min(MAX_UUID_V7_TIMESTAMP_MS, state.lastTimestampMs + 1)
    state.lastSequence = seedSubMillisecondCounter(entropy)
  }
  return { timestampMs: state.lastTimestampMs, sequence: state.lastSequence }
}

function resetMonotonicCounter(
  state: MonotonicCounterState,
  requestedMs: number,
  entropy: Uint8Array,
): TimestampSequencePair {
  state.lastRequestedMs = requestedMs
  state.lastTimestampMs = requestedMs
  state.lastSequence = seedSubMillisecondCounter(entropy)
  return { timestampMs: requestedMs, sequence: state.lastSequence }
}

function advanceWallClockState(rawNowMs: number, entropy: Uint8Array): TimestampSequencePair {
  const clampedMs = Math.min(MAX_UUID_V7_TIMESTAMP_MS, Math.max(0, Math.trunc(rawNowMs)))
  if (clampedMs > wallClockState.lastTimestampMs) {
    return resetMonotonicCounter(wallClockState, clampedMs, entropy)
  }
  return incrementMonotonicCounter(wallClockState, entropy)
}

function advanceExplicitClockState(rawNowMs: number, entropy: Uint8Array): TimestampSequencePair {
  if (!Number.isFinite(rawNowMs)) {
    throw new RangeError(`UUIDv7 timestamp must be a finite number, received ${String(rawNowMs)}`)
  }
  const clampedMs = Math.min(MAX_UUID_V7_TIMESTAMP_MS, Math.max(0, Math.trunc(rawNowMs)))
  if (clampedMs === explicitClockState.lastRequestedMs) {
    return incrementMonotonicCounter(explicitClockState, entropy)
  }
  return resetMonotonicCounter(explicitClockState, clampedMs, entropy)
}

function encodeTimestampAndCounter(bytes: Uint8Array, timestampMs: number, sequence: number): void {
  let remainingMs = timestampMs
  for (let index = UUID_TIMESTAMP_BYTES - 1; index >= 0; index -= 1) {
    bytes[index] = remainingMs & BYTE_MASK
    remainingMs = Math.floor(remainingMs / BYTE_MODULUS)
  }
  bytes[VERSION_BYTE_INDEX] =
    UUID_V7_VERSION_PREFIX | ((sequence >>> BITS_PER_BYTE) & UUID_V7_VERSION_LOW_NIBBLE_MASK)
  bytes[COUNTER_LOW_BYTE_INDEX] = sequence & BYTE_MASK
  bytes[VARIANT_BYTE_INDEX] =
    ((bytes[VARIANT_BYTE_INDEX] ?? 0) & UUID_VARIANT_LOW_BITS_MASK) | UUID_VARIANT_PREFIX
}

function formatUuidBytes(bytes: Buffer): string {
  const hex = bytes.toString(HEX_ENCODING)
  return [
    hex.slice(0, HEX_SLICE_TIME_LOW),
    hex.slice(HEX_SLICE_TIME_LOW, HEX_SLICE_TIME_MID),
    hex.slice(HEX_SLICE_TIME_MID, HEX_SLICE_TIME_HIGH),
    hex.slice(HEX_SLICE_TIME_HIGH, HEX_SLICE_CLOCK_SEQ),
    hex.slice(HEX_SLICE_CLOCK_SEQ),
  ].join('-')
}

/**
 * Generate a strictly monotonic RFC 9562 UUIDv7 identifier.
 *
 * Uses a 48-bit Unix epoch millisecond timestamp, a 12-bit monotonic counter in `rand_a`
 * (seeded with MSB `0` on each fresh millisecond to provide >= 2,048 ordered IDs/ms before
 * advancing the timestamp by 1ms), and 62 bits of cryptographic randomness in `rand_b`.
 *
 * Explicit historical `nowMs` calls maintain an independent monotonic cursor so invoking
 * `generateUuidV7(pastTimestampMs)` preserves the requested timestamp without colliding with
 * wall-clock `generateUuidV7()` calls, while still guaranteeing strict monotonicity across
 * repeated calls with the same explicit timestamp (including > 4,096 calls/ms overflow).
 *
 * @param nowMs - Optional UTC epoch timestamp in milliseconds (defaults to `Date.now()`).
 * @returns Lowercase 36-character RFC 9562 UUIDv7 string (`xxxxxxxx-xxxx-7xxx-[89ab]xxx-xxxxxxxxxxxx`).
 * @throws {RangeError} When an explicit `nowMs` is `NaN` or non-finite.
 */
export function generateUuidV7(nowMs?: number): string {
  const bytes = randomBytes(UUID_BYTE_LENGTH)
  const { timestampMs, sequence } =
    nowMs === undefined
      ? advanceWallClockState(Date.now(), bytes)
      : advanceExplicitClockState(nowMs, bytes)
  encodeTimestampAndCounter(bytes, timestampMs, sequence)
  return formatUuidBytes(bytes)
}
