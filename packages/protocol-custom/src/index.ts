/**
 * Standalone Layer-2 custom EAPI v5 protocol registry, `ConversionWire`
 * request-body/header/query override engine, concise custom-API package
 * builder, and wire request preview utilities on `@elysia-ai/maheshvara`.
 */

export {
  normalizeUserOriginBaseUrl,
  type PreviewWireRequestOptions,
  previewWireRequest,
  validateAndVerifyCustomPackage,
  type WireRequestPreview,
} from './authoring.ts'
export {
  BUILTIN_PROTOCOL_IDS,
  type BuiltinProtocolId,
  CUSTOM_PROTOCOL_PREFIX,
  type CustomPackageValidationResult,
  normalizeProtocolIdentifier,
  ProtocolRegistrationError,
  ProtocolRegistry,
  type ProtocolRegistryEntry,
  type ProtocolRegistryOptions,
  type RegisterCustomProtocolOptions,
  type RegisteredCustomProtocol,
  registerInlineCustomProtocol,
} from './registry.ts'
export {
  compileSimpleCustomProtocolSpec,
  type SimpleCustomAuthSpec,
  type SimpleCustomFramingSpec,
  type SimpleCustomModelsMap,
  type SimpleCustomProtocolSpec,
  type SimpleCustomRequestMap,
  type SimpleCustomResponseMap,
  type SimpleCustomStreamMap,
  type SimpleCustomUsagePointers,
  serializeSimpleCustomProtocolSpec,
} from './simple-builder.ts'
export {
  applyWireOverridesToJson,
  buildWireOverrideConversionPolicy,
  mergeOperationTransportOverrides,
  PROTECTED_OVERRIDE_HEADERS,
  validateOverrideHeaders,
  validateOverrideQuery,
  type WireOverrideSpec,
} from './wire-overrides.ts'
