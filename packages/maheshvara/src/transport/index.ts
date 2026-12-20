/**
 * Public exports for upstream transport, URL/HTTP builders, SSRF IP matching,
 * two-phase stream idle timing, EOF-guarded SSE/NDJSON framing, 8-class error
 * decoding, and multi-target deduped model discovery.
 */

export {
  computeFetchRequestFingerprint,
  DEFAULT_DISCOVERY_CONCURRENCY,
  DEFAULT_MODEL_FETCH_TIMEOUT_MS,
  type DiscoverSourceModelsOptions,
  type DiscoveryFetchEndpoint,
  type DiscoveryKeyEntry,
  type DiscoveryKeyOutcome,
  type DiscoveryProtocolEntry,
  type DiscoveryResult,
  type DiscoveryTargetOutcome,
  discoverSourceModels,
  MAX_MODEL_DISCOVERY_PAGES,
} from './discovery.ts'
export {
  classifyHttpStatus,
  decodeUpstreamHttpFailure,
  ErrorClass,
  GatewayError,
  type GatewayErrorInit,
  getErrorClassHttpStatus,
  isRetryableErrorClass,
  parseRetryAfterHeaderMs,
  sanitizeTransportError,
} from './errors.ts'
export {
  CompleteSseGuard,
  extractFramingDoneMarkers,
  extractFramingIdleMs,
  IncompleteSseError,
  type ProtocolFrameCallback,
  type ProtocolFrameContext,
  readProtocolFrames,
} from './framing.ts'
export {
  type BuildProtocolHttpRequestOptions,
  buildProtocolHttpRequest,
  getTransportContentType,
  type ProtocolHttpRequest,
} from './http-request.ts'
export {
  DEFAULT_STREAM_IDLE_MS,
  MAX_STREAM_IDLE_MS,
  resolveStreamIdleMs,
  StreamIdleError,
  StreamIdlePhase,
  TwoPhaseStreamIdleController,
} from './idle-timer.ts'
export {
  type ExecuteStreamGenerationOptions,
  type FetchLike,
  type ProtocolJsonResponse,
  type ProtocolRequestOptions,
  type ProtocolStreamResponse,
  ProtocolTransport,
  type ProtocolTransportOptions,
  readBoundedBody,
} from './protocol-transport.ts'
export {
  DEFAULT_DENIED_IP_RANGES,
  type DeniedIpOptions,
  isDeniedIpAddress,
  type ValidateOutboundBaseUrlOptions,
  validateOutboundBaseUrl,
} from './ssrf-ip.ts'
export { expandOperationPath, resolveTargetUrl } from './url.ts'
