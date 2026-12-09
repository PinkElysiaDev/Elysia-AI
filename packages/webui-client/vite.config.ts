import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

/** Relative filename emitted into `dist/` and read by `@elysia-ai/webui` on startup. */
export const CLIENT_MANIFEST_FILENAME = 'client-manifest.json'

/** Fixed-length 32-character build-time sentinel replaced in `generateBundle` with the final hash. */
export const CLIENT_BUILD_HASH_PLACEHOLDER = '__ELYSIA_CLIENT_BUILD_HASH_32X__'

const DEV_CLIENT_BUILD_HASH = 'dev-local'
const JSON_INDENT_SPACES = 2
const HEX_RADIX = 16
const HEX_64_WIDTH = 16
const STREAM_B_BYTE_SALT = 0x5a
const FNV64_MASK = 0xffff_ffff_ffff_ffffn
const FNV64_OFFSET_A = 0xcbf2_9ce4_8422_2325n
const FNV64_OFFSET_B = 0xaf63_dc4c_8601_ec8cn
const FNV64_PRIME = 0x0000_0100_0000_01b3n
const FMIX64_SHIFT = 33n
const FMIX64_MUL_1 = 0xff51_afd7_ed55_8ccdn
const FMIX64_MUL_2 = 0xc4ce_b9fe_1a85_ec53n

/** Structural Rollup output bundle entry inspected to compute a deterministic SPA build hash. */
export type BundleEntryLike =
  | { readonly type: 'chunk'; readonly fileName?: string; code: string }
  | { readonly type: 'asset'; readonly fileName?: string; readonly source: string | Uint8Array }

function updateFnv1a64(hash: bigint, bytes: Uint8Array, salt: number): bigint {
  let state = hash
  for (const byte of bytes) {
    state ^= BigInt((byte ^ salt) & 0xff)
    state = (state * FNV64_PRIME) & FNV64_MASK
  }
  return state
}

function finalizeMix64(hash: bigint): bigint {
  let state = hash & FNV64_MASK
  state ^= state >> FMIX64_SHIFT
  state = (state * FMIX64_MUL_1) & FNV64_MASK
  state ^= state >> FMIX64_SHIFT
  state = (state * FMIX64_MUL_2) & FNV64_MASK
  state ^= state >> FMIX64_SHIFT
  return state
}

function formatHex64(value: bigint): string {
  return value.toString(HEX_RADIX).padStart(HEX_64_WIDTH, '0')
}

/**
 * Compute a deterministic 32-character hexadecimal build fingerprint across all sorted output
 * bundle chunks and assets with zero external dependencies and zero Node built-in imports.
 *
 * @param bundle - Rollup/Vite `generateBundle` output map keyed by emitted file name.
 * @returns Deterministic 128-bit lowercase hexadecimal build hash.
 */
export function computeDeterministicBuildHash(
  bundle: Readonly<Record<string, BundleEntryLike>>,
): string {
  const encoder = new TextEncoder()
  const sortedFileNames = Object.keys(bundle).sort()
  let hashA = FNV64_OFFSET_A
  let hashB = FNV64_OFFSET_B

  for (const fileName of sortedFileNames) {
    const entry = bundle[fileName]
    if (!entry) continue
    const headerBytes = encoder.encode(`${fileName}:${entry.type}\0`)
    const bodyBytes =
      entry.type === 'chunk'
        ? encoder.encode(entry.code)
        : typeof entry.source === 'string'
          ? encoder.encode(entry.source)
          : entry.source

    hashA = updateFnv1a64(hashA, headerBytes, 0)
    hashA = updateFnv1a64(hashA, bodyBytes, 0)
    hashB = updateFnv1a64(hashB, headerBytes, STREAM_B_BYTE_SALT)
    hashB = updateFnv1a64(hashB, bodyBytes, STREAM_B_BYTE_SALT)
  }

  return `${formatHex64(finalizeMix64(hashA))}${formatHex64(finalizeMix64(hashB))}`
}

/**
 * Zero-dependency Vite plugin that injects `__ELYSIA_CLIENT_BUILD_HASH__` into the browser
 * bundle via `define` and emits `dist/client-manifest.json` (`{ "clientBuildHash": "<hash>" }`)
 * during `generateBundle` so `@elysia-ai/webui` and the SPA share one deterministic build hash.
 *
 * @returns Configured Vite 7 plugin instance.
 */
export function createClientBuildHashPlugin(): Plugin {
  let isBuildMode = false

  return {
    name: 'elysia-client-build-hash',
    config(_userConfig, env) {
      isBuildMode = env.command === 'build'
      const buildHash = isBuildMode ? CLIENT_BUILD_HASH_PLACEHOLDER : DEV_CLIENT_BUILD_HASH
      return {
        define: {
          __ELYSIA_CLIENT_BUILD_HASH__: JSON.stringify(buildHash),
        },
      }
    },
    generateBundle(_options, bundle) {
      if (!isBuildMode) return
      const clientBuildHash = computeDeterministicBuildHash(
        bundle as Readonly<Record<string, BundleEntryLike>>,
      )
      for (const outputItem of Object.values(bundle)) {
        if (
          outputItem.type === 'chunk' &&
          outputItem.code.includes(CLIENT_BUILD_HASH_PLACEHOLDER)
        ) {
          outputItem.code = outputItem.code.replaceAll(
            CLIENT_BUILD_HASH_PLACEHOLDER,
            clientBuildHash,
          )
        }
      }
      this.emitFile({
        type: 'asset',
        fileName: CLIENT_MANIFEST_FILENAME,
        source: `${JSON.stringify({ clientBuildHash }, null, JSON_INDENT_SPACES)}\n`,
      })
    },
  }
}

/**
 * Vite 7 build configuration for the `@elysia-ai/webui-client` browser SPA.
 */
export default defineConfig({
  plugins: [react(), tailwindcss(), createClientBuildHashPlugin()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
})
