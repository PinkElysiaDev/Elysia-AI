/**
 * Shared loader and compiler helper for standalone bundled EAPI v5 preset packages.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { CoreRequest, CoreResponse, Direction, ModelPage } from '../core/index.ts'
import type { JsonValue } from '../value/index.ts'
import { ProtocolCompiler } from './compile-package.ts'
import type { CompiledProtocol } from './compiled-protocol.ts'
import type { CompiledStreamSession, EvaluationOptions } from './types.ts'

const DEFAULT_SPEC_RELATIVE_PATH = '../schemas/spec.json'
const DEFAULT_MAPPING_RELATIVE_PATH = '../schemas/mapping.json'
const DEFAULT_MODELS_OPERATION = 'models'
const ASSET_ENCODING = 'utf8'

/** Verbatim UTF-8 JSON parts for a bundled EAPI v5 preset package. */
export interface BundledPresetParts {
  readonly specRaw: string
  readonly mappingRaw: string
}

/** Configuration describing a standalone bundled EAPI v5 preset package. */
export interface BundledPresetConfig {
  readonly protocolId: string
  readonly expectedHash: string
  readonly moduleUrl: string
  readonly specRelativePath?: string
  readonly mappingRelativePath?: string
  readonly defaultModelsOperation?: string
}

/** Reusable runtime handle for a standalone bundled EAPI v5 preset package. */
export interface BundledPresetRuntime {
  readPackageParts(): BundledPresetParts
  compileProtocol(compiler?: ProtocolCompiler): CompiledProtocol
  encodeRequest(
    request: CoreRequest,
    options?: EvaluationOptions,
    compiler?: ProtocolCompiler,
  ): JsonValue
  decodeResponse(
    wire: JsonValue,
    options?: EvaluationOptions,
    compiler?: ProtocolCompiler,
  ): CoreResponse
  createStreamSession(
    direction: Direction,
    options?: EvaluationOptions,
    compiler?: ProtocolCompiler,
  ): CompiledStreamSession
  decodeModelPage(wire: JsonValue, operation?: string, compiler?: ProtocolCompiler): ModelPage
}

/**
 * Create a lazy, hash-verified runtime handle for a standalone bundled EAPI v5
 * preset package whose verbatim `spec.json` and `mapping.json` assets live
 * relative to `config.moduleUrl`.
 */
export function createBundledPresetRuntime(config: BundledPresetConfig): BundledPresetRuntime {
  const specAssetPath = fileURLToPath(
    new URL(config.specRelativePath ?? DEFAULT_SPEC_RELATIVE_PATH, config.moduleUrl),
  )
  const mappingAssetPath = fileURLToPath(
    new URL(config.mappingRelativePath ?? DEFAULT_MAPPING_RELATIVE_PATH, config.moduleUrl),
  )
  const defaultModelsOperation = config.defaultModelsOperation ?? DEFAULT_MODELS_OPERATION

  let cachedParts: BundledPresetParts | undefined
  let defaultCompiler: ProtocolCompiler | undefined

  function getDefaultCompiler(): ProtocolCompiler {
    if (!defaultCompiler) {
      defaultCompiler = new ProtocolCompiler()
    }
    return defaultCompiler
  }

  function readPackageParts(): BundledPresetParts {
    if (!cachedParts) {
      cachedParts = {
        specRaw: readFileSync(specAssetPath, ASSET_ENCODING),
        mappingRaw: readFileSync(mappingAssetPath, ASSET_ENCODING),
      }
    }
    return cachedParts
  }

  function compileProtocol(compiler?: ProtocolCompiler): CompiledProtocol {
    const { specRaw, mappingRaw } = readPackageParts()
    const activeCompiler = compiler ?? getDefaultCompiler()
    const result = activeCompiler.compilePresetFromParts(specRaw, mappingRaw)
    if (result.issues.length > 0 || !result.compiled) {
      const summary = result.issues.map((issue) => `${issue.code}: ${issue.reason}`).join('; ')
      throw new Error(`Failed to compile ${config.protocolId}: ${summary}`)
    }
    const actualHash = result.compiled.getHash()
    if (actualHash !== config.expectedHash) {
      throw new Error(
        `Preset hash mismatch for ${config.protocolId}: expected ${config.expectedHash}, got ${actualHash}`,
      )
    }
    return result.compiled
  }

  return {
    readPackageParts,
    compileProtocol,
    encodeRequest(
      request: CoreRequest,
      options?: EvaluationOptions,
      compiler?: ProtocolCompiler,
    ): JsonValue {
      return compileProtocol(compiler).encodeRequest(request, options)
    },
    decodeResponse(
      wire: JsonValue,
      options?: EvaluationOptions,
      compiler?: ProtocolCompiler,
    ): CoreResponse {
      return compileProtocol(compiler).decodeResponse(wire, options)
    },
    createStreamSession(
      direction: Direction,
      options?: EvaluationOptions,
      compiler?: ProtocolCompiler,
    ): CompiledStreamSession {
      return compileProtocol(compiler).createStreamSession(direction, options)
    },
    decodeModelPage(
      wire: JsonValue,
      operation = defaultModelsOperation,
      compiler?: ProtocolCompiler,
    ): ModelPage {
      return compileProtocol(compiler).decodeModelPage(operation, wire)
    },
  }
}
