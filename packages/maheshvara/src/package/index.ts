/**
 * Public exports for the EAPI v5 `ProtocolPackage` compiler, `CompiledProtocol`
 * runtime, process-level cached `ProtocolCompiler`, and offline verification
 * engine.
 */

export {
  type BundledPresetConfig,
  type BundledPresetParts,
  type BundledPresetRuntime,
  createBundledPresetRuntime,
} from './bundled-preset.ts'
export {
  buildConversionRulesFromDefaults,
  type CompiledAgentBundle,
  type CompiledContinuationBundle,
  type CompiledDirection,
  type CompiledHeaderControls,
  type CompiledIndexSpec,
  type CompiledModelPrograms,
  type CompiledSemanticEffect,
  type CompiledStateSlot,
  type CompiledTokenCountBundle,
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
  isDecodeDirection,
  parseProtocolPackageRaw,
  prepareAgentToolResults,
} from './compile-helpers.ts'
export {
  type CompilePackageOptions,
  compileProtocolPackage,
  getSharedProtocolCompiler,
  ProtocolCompiler,
} from './compile-package.ts'
export { CompiledProtocol, type CompiledProtocolInit } from './compiled-protocol.ts'
export type {
  AgentPreparation,
  AgentSample,
  CompilationResult,
  CompiledStreamSession,
  DecodedModelPage,
  DecodedTokenCount,
  EvaluationOptions,
  ModelSample,
  NativeProtocolCodec,
  ProtocolAgentMapping,
  ProtocolContinuationMapping,
  ProtocolConversionDefault,
  ProtocolDeliveryRangeDeclaration,
  ProtocolDirectionMapping,
  ProtocolFieldObservation,
  ProtocolHeaderControls,
  ProtocolIndexDeclaration,
  ProtocolMapping,
  ProtocolNativePolicy,
  ProtocolOperationMapping,
  ProtocolPackage,
  ProtocolSample,
  ProtocolSemanticEffect,
  ProtocolStateSlotDeclaration,
  ProtocolTokenCountMapping,
  ProtocolVerificationScope,
  RequestHeaderControls,
  SessionSample,
  TaskSample,
  VerificationCheck,
  VerificationReport,
} from './types.ts'
export { verifyCompiledPackage } from './verify.ts'
