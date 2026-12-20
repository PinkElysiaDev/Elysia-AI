/**
 * Stream-phase conversion helpers:
 * - `source_prelude` (1-frame opening lookahead rewrite before lifecycle validation)
 * - `event_prelude` (generate target opening header event once when omitted)
 * - `stream_disposition` (authorize explicit target event loss)
 * - `control_event` & `auxiliary_event` dispositions
 * - `buffer_node` stateful node buffering
 */

import {
  type CoreEvent,
  type DiagnosticSink,
  Direction,
  EventType,
  IssueCode,
  Severity,
} from '../core/index.ts'
import type { JsonValue } from '../value/index.ts'
import {
  CONVERSION_STAGE_DEFAULT,
  type ConversionContext,
  type ConversionDispositionOptions,
  ConversionFidelity,
  ConversionMode,
  ConversionPhase,
  createConversionError,
  type ProtocolAuxiliaryDisposition,
  type ProtocolControlDisposition,
  type ProtocolEventPrelude,
  type ProtocolSourcePrelude,
  type ProtocolStreamDisposition,
  ROOT_JSON_POINTER,
  reportConversionDisposition,
} from './types.ts'

const SOURCE_EVENT_STAGE = `${CONVERSION_STAGE_DEFAULT}.${ConversionPhase.SOURCE_EVENT}`
const DEFAULT_SOURCE_PRELUDE_REJECT_REASON = 'source_prelude rewrite rejected in strict mode'
const DISPOSITION_REJECT = 'reject'

/** Stateful 1-frame opening lookahead buffer implementing `source_prelude`. */
export class SourcePreludeState {
  private pendingFrame: JsonValue | undefined
  private isSettled = false
  private readonly mode: ConversionMode
  private readonly rules: ReadonlyArray<{
    readonly id: string
    readonly spec: ProtocolSourcePrelude
  }>
  private readonly policyHash: string

  constructor(
    mode: ConversionMode,
    rules: ReadonlyArray<{ readonly id: string; readonly spec: ProtocolSourcePrelude }>,
    policyHash: string,
  ) {
    this.mode = mode
    this.rules = rules
    this.policyHash = policyHash
  }

  /** Push one raw source frame; returns 0, 1, or 2 ordered frames to validate/decode. */
  push(frame: JsonValue, route: ConversionContext, sink?: DiagnosticSink): JsonValue[] {
    const [firstRule] = this.rules
    if (this.isSettled || firstRule === undefined) {
      return [frame]
    }
    if (this.pendingFrame === undefined) {
      this.pendingFrame = frame
      return []
    }
    const first = this.pendingFrame
    this.pendingFrame = undefined
    this.isSettled = true
    if (this.mode === ConversionMode.STRICT && firstRule.spec.rewrite !== undefined) {
      throw createConversionError(
        IssueCode.CONVERSION_REJECTED,
        firstRule.spec.path ?? ROOT_JSON_POINTER,
        firstRule.spec.reason ?? DEFAULT_SOURCE_PRELUDE_REJECT_REASON,
        {
          direction: Direction.DECODE_EVENT,
          stage: SOURCE_EVENT_STAGE,
          ruleId: firstRule.id,
          policyHash: this.policyHash,
          fidelity: ConversionFidelity.REJECTED,
        },
      )
    }
    if (firstRule.spec.reason) {
      sink?.add({
        code: IssueCode.CONVERSION_NORMALIZED,
        severity: Severity.INFO,
        fidelity: ConversionFidelity.PRESERVED,
        protocol: route.source,
        direction: Direction.DECODE_EVENT,
        stage: SOURCE_EVENT_STAGE,
        path: firstRule.spec.path ?? ROOT_JSON_POINTER,
        reason: firstRule.spec.reason,
        suggestion: '',
        ruleId: firstRule.id,
        policyHash: this.policyHash,
      })
    }
    return [first, frame]
  }

  /** Flush any buffered opening frame on EOF. */
  flush(): JsonValue[] {
    if (this.pendingFrame === undefined) {
      this.isSettled = true
      return []
    }
    const frame = this.pendingFrame
    this.pendingFrame = undefined
    this.isSettled = true
    return [frame]
  }
}

/** Check whether an `event_prelude` should inject a response_started header event. */
export function shouldEmitEventPrelude(
  prelude: ProtocolEventPrelude,
  event: CoreEvent,
  hasSeenStart: boolean,
): boolean {
  if (hasSeenStart || event.type === EventType.RESPONSE_STARTED) {
    return false
  }
  if (prelude.triggerTypes && prelude.triggerTypes.length > 0) {
    return prelude.triggerTypes.includes(event.type)
  }
  return true
}

/** Apply `control_event` disposition matching explicitly named control kinds. */
export function applyControlEventDisposition(
  disposition: ProtocolControlDisposition,
  event: CoreEvent,
  options: ConversionDispositionOptions,
): boolean {
  if (!event.control || !disposition.kinds.includes(event.control.kind)) {
    return false
  }
  reportConversionDisposition({
    isRejected:
      disposition.disposition === DISPOSITION_REJECT || options.mode === ConversionMode.STRICT,
    path: disposition.path,
    reason: disposition.reason,
    direction: Direction.ENCODE_EVENT,
    phase: ConversionPhase.EVENT,
    options,
  })
  return true
}

/** Apply `auxiliary_event` disposition to a privately validated auxiliary frame. */
export function applyAuxiliaryEventDisposition(
  disposition: ProtocolAuxiliaryDisposition,
  event: CoreEvent,
  options: ConversionDispositionOptions,
): boolean {
  if (!event.metadata || event.metadata.length === 0) {
    return false
  }
  reportConversionDisposition({
    isRejected:
      disposition.disposition === DISPOSITION_REJECT || options.mode === ConversionMode.STRICT,
    path: disposition.path,
    reason: disposition.reason,
    direction: Direction.ENCODE_EVENT,
    phase: ConversionPhase.EVENT,
    options,
  })
  return true
}

/** Authorize or reject an explicit `stream_disposition` event loss. */
export function applyStreamDisposition(
  disposition: ProtocolStreamDisposition,
  options: ConversionDispositionOptions,
): void {
  reportConversionDisposition({
    isRejected: options.mode === ConversionMode.STRICT,
    path: disposition.path ?? ROOT_JSON_POINTER,
    reason: disposition.reason,
    direction: Direction.ENCODE_EVENT,
    phase: ConversionPhase.EVENT,
    options,
  })
}
