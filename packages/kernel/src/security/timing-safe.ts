/**
 * Constant-time string comparison primitive preventing length and byte-timing
 * side channels when verifying tokens, webhook signatures, or bearer secrets.
 */

import { createHash, timingSafeEqual } from 'node:crypto'

const TIMING_SAFE_HASH_ALGORITHM = 'sha256'
const UTF8_ENCODING = 'utf8'

/**
 * Compare two strings in constant time by hashing both inputs with SHA-256
 * before calling `node:crypto.timingSafeEqual`.
 *
 * Hashing maps arbitrary-length strings to fixed 32-byte digests so length
 * mismatches neither leak timing differences nor trigger `timingSafeEqual` errors.
 *
 * @param left - First string to compare (for example an untrusted client token).
 * @param right - Second string to compare (for example an expected secret).
 * @returns `true` if and only if both strings encode identical UTF-8 byte sequences.
 */
export function isTimingSafeStringEqual(left: string, right: string): boolean {
  const leftDigest = createHash(TIMING_SAFE_HASH_ALGORITHM).update(left, UTF8_ENCODING).digest()
  const rightDigest = createHash(TIMING_SAFE_HASH_ALGORITHM).update(right, UTF8_ENCODING).digest()
  return timingSafeEqual(leftDigest, rightDigest)
}
