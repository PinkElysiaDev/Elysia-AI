/**
 * EAPI v5 `ProtocolPackage` compiler and process-level cached
 * `ProtocolCompiler` matching Go `package_compile.go` and `compiler.go`.
 */

import {
  COMPILER_VERSION,
  DEFAULT_LIMITS,
  Direction,
  EMPTY_IDENTITY,
  IssueCode,
  type Limits,
  PROTOCOL_PACKAGE_SCHEMA_VERSION,
  ProtocolError,
  type ProtocolIssue,
  Severity,
} from '../core/index.ts'
import { type CompiledWireContract, sortStrings } from '../spec/index.ts'
import {
  buildConversionRulesFromDefaults,
  combinePresetPackageRaw,
  compileAgentBundle,
  compileContinuationBundle,
  compileDirectionMapping,
  compileHeaderControls,
  compileModelOperationPrograms,
  compileSpecContracts,
  compileTokenCountBundles,
  computePackageArchiveHash,
  computePresetPackageSourceHash,
  computeSha256Hex,
  createMappingDslCompiler,
  extractSpecIdentity,
  makePackageError,
  parseProtocolPackageRaw,
} from './compile-helpers.ts'
import { CompiledProtocol } from './compiled-protocol.ts'
import type { CompilationResult, NativeProtocolCodec, ProtocolPackage } from './types.ts'

const MAPPING_EXPRESSIONS_PATH = '/mapping/expressions'
const COMPILE_STAGE = 'compile'
const FALLBACK_COMPILE_PATH = '/'

/** Options for {@link compileProtocolPackage} and {@link ProtocolCompiler}. */
export interface CompilePackageOptions {
  readonly limits?: Limits
  readonly nativeCodecs?: ReadonlyMap<string, NativeProtocolCodec>
  readonly shouldEnforceMappingReachability?: boolean
  readonly overrideHash?: string
  readonly overrideSourceHash?: string
}

/**
 * Compile a parsed EAPI v5 {@link ProtocolPackage} into an immutable
 * {@link CompiledProtocol} runtime.
 */
export function compileProtocolPackage(
  protocolPackage: ProtocolPackage,
  options: CompilePackageOptions = {},
): CompiledProtocol {
  if (protocolPackage.schemaVersion !== PROTOCOL_PACKAGE_SCHEMA_VERSION) {
    throw makePackageError(
      IssueCode.INVALID_INPUT,
      '/schemaVersion',
      `expected schemaVersion ${PROTOCOL_PACKAGE_SCHEMA_VERSION}`,
    )
  }
  const limits = protocolPackage.mapping.limits ?? options.limits ?? DEFAULT_LIMITS
  const identity = extractSpecIdentity(protocolPackage.spec)
  const specContracts = compileSpecContracts(protocolPackage.spec, limits)
  const mappingCompiler = createMappingDslCompiler(protocolPackage.mapping, limits)

  const directions = new Map<Direction, ReturnType<typeof compileDirectionMapping>>()
  const wireContracts = new Map<Direction, CompiledWireContract>()
  for (const directionKey of sortStrings(Object.keys(protocolPackage.mapping.directions))) {
    const direction = directionKey as Direction
    const directionMapping = protocolPackage.mapping.directions[direction]
    if (!directionMapping) continue
    const compiledDirection = compileDirectionMapping(
      direction,
      directionMapping,
      specContracts,
      protocolPackage.mapping.capabilities,
      mappingCompiler,
      limits,
    )
    directions.set(direction, compiledDirection)
    wireContracts.set(direction, compiledDirection.contract)
  }

  const modelPrograms = compileModelOperationPrograms(
    protocolPackage.spec,
    protocolPackage.mapping,
    specContracts,
    mappingCompiler,
  )
  const tokenCounts = compileTokenCountBundles(
    protocolPackage.spec,
    protocolPackage.mapping,
    specContracts,
    protocolPackage.mapping.capabilities,
    mappingCompiler,
    limits,
  )
  const headerControls = compileHeaderControls(protocolPackage.mapping, mappingCompiler)
  const agent = compileAgentBundle(protocolPackage.mapping, mappingCompiler)
  const continuation = compileContinuationBundle(protocolPackage.mapping, mappingCompiler)

  if (options.shouldEnforceMappingReachability !== false) {
    mappingCompiler.assertAllExpressionsReachable(MAPPING_EXPRESSIONS_PATH)
  }

  const packageRaw = JSON.stringify(protocolPackage)
  const hash = options.overrideHash ?? computePackageArchiveHash(packageRaw, COMPILER_VERSION)
  const samplesHash = computeSha256Hex(
    JSON.stringify({
      coreVersion: protocolPackage.mapping.coreVersion,
      dslVersion: protocolPackage.mapping.dslVersion,
      samples: protocolPackage.mapping.samples,
      modelSamples: protocolPackage.mapping.modelSamples,
      tokenCountSamples: protocolPackage.mapping.tokenCountSamples,
      taskSamples: protocolPackage.mapping.taskSamples,
      agent: protocolPackage.mapping.agent,
      sessionSamples: protocolPackage.mapping.sessionSamples,
      verificationScopes: protocolPackage.mapping.verificationScopes,
    }),
  )
  const conversionDefaults = buildConversionRulesFromDefaults(
    protocolPackage.mapping.conversionDefaults,
    identity,
    hash,
    limits,
    protocolPackage.mapping.expressions,
    protocolPackage.mapping.modelPolicy,
  )

  const candidateCodec =
    options.nativeCodecs?.get(hash) ??
    (options.overrideSourceHash ? options.nativeCodecs?.get(options.overrideSourceHash) : undefined)
  const pinnedCodec =
    candidateCodec !== undefined &&
    (candidateCodec.packageHash === hash ||
      (options.overrideSourceHash !== undefined &&
        candidateCodec.packageHash === options.overrideSourceHash))
      ? candidateCodec
      : undefined

  return new CompiledProtocol({
    identity,
    hash,
    samplesHash,
    specName: protocolPackage.spec.name,
    limits,
    capabilities: { ...protocolPackage.mapping.capabilities },
    isNativePreserveEnabled: protocolPackage.mapping.native.preserve,
    spec: protocolPackage.spec,
    pkg: protocolPackage,
    directions,
    wireContracts,
    operations: { ...(protocolPackage.spec.operations ?? {}) },
    modelPrograms,
    tokenCounts,
    headerControls,
    agent,
    modelPolicy: protocolPackage.mapping.modelPolicy,
    continuation,
    conversionDefaults,
    nativeCodec: pinnedCodec,
  })
}

/**
 * Process-level cached compiler for EAPI v5 packages supporting exact Go
 * concatenation SHA-256 preset hashing and optional hash-pinned native codecs.
 */
export class ProtocolCompiler {
  private readonly limits: Limits
  private readonly nativeCodecs: ReadonlyMap<string, NativeProtocolCodec>
  private readonly cache = new Map<string, CompiledProtocol>()

  constructor(options: CompilePackageOptions = {}) {
    this.limits = options.limits ?? DEFAULT_LIMITS
    this.nativeCodecs = options.nativeCodecs ?? new Map()
  }

  /** Compile a single raw `ProtocolPackage` JSON string with caching. */
  compilePackageRaw(raw: string): CompilationResult {
    return this.compileAndCache(computeSha256Hex(raw), () => raw)
  }

  /**
   * Compile a shipped preset from separate raw `spec.json` and `mapping.json`
   * strings, preserving exact Go byte concatenation SHA-256 hash:
   * `{"schemaVersion":5,"spec":<specRaw>,"mapping":<mappingRaw>}`.
   */
  compilePresetFromParts(specRaw: string, mappingRaw: string): CompilationResult {
    const sourceHash = computePresetPackageSourceHash(specRaw, mappingRaw)
    return this.compileAndCache(sourceHash, () => combinePresetPackageRaw(specRaw, mappingRaw))
  }

  private compileAndCache(cacheKey: string, buildRawPackage: () => string): CompilationResult {
    const cached = this.cache.get(cacheKey)
    if (cached !== undefined) {
      return { compiled: cached, issues: [] }
    }
    try {
      const rawPackage = buildRawPackage()
      const archiveHash = computePackageArchiveHash(rawPackage, COMPILER_VERSION)
      const protocolPackage = parseProtocolPackageRaw(rawPackage)
      const compiled = compileProtocolPackage(protocolPackage, {
        limits: this.limits,
        nativeCodecs: this.nativeCodecs,
        overrideHash: archiveHash,
        overrideSourceHash: cacheKey,
        shouldEnforceMappingReachability: false,
      })
      this.cache.set(cacheKey, compiled)
      return { compiled, issues: [] }
    } catch (error) {
      return { issues: extractProtocolIssues(error) }
    }
  }

  /** Clear the compiler cache. */
  clearCache(): void {
    this.cache.clear()
  }

  /** Return the number of cached compiled packages. */
  getCacheSize(): number {
    return this.cache.size
  }
}

let sharedProcessCompiler: ProtocolCompiler | undefined

/**
 * Return the process-wide shared {@link ProtocolCompiler} cache (mirroring Go
 * `processCompilations`), deduplicating immutable `CompiledProtocol` builds across
 * presets and isolated `ProtocolRegistry` instances.
 */
export function getSharedProtocolCompiler(): ProtocolCompiler {
  if (!sharedProcessCompiler) {
    sharedProcessCompiler = new ProtocolCompiler()
  }
  return sharedProcessCompiler
}

function extractProtocolIssues(error: unknown): ProtocolIssue[] {
  if (error instanceof ProtocolError) {
    return [...error.issues]
  }
  const message = error instanceof Error ? error.message : String(error)
  return [
    {
      code: IssueCode.INVALID_INPUT,
      severity: Severity.ERROR,
      protocol: EMPTY_IDENTITY,
      direction: Direction.DECODE_REQUEST,
      stage: COMPILE_STAGE,
      path: FALLBACK_COMPILE_PATH,
      reason: message,
      suggestion: '',
    },
  ]
}
