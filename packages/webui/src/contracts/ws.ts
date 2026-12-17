/**
 * Pure browser-safe WebSocket incremental sync and volatile telemetry frame contracts
 * shared between `@elysia-ai/webui` (`/api/ws`) and `@elysia-ai/webui-client`.
 */

import type {
  ControlPlaneApprovalItem,
  ControlPlaneBotSummary,
  ControlPlaneEntryRecord,
  ControlPlaneLogEntry,
} from './types.ts'

/** Authoritative WebSocket incremental sync topics emitted by the control plane gateway. */
export const WsTopic = {
  CONFIG_PATCH: 'config.patch',
  PLUGIN_DELTA: 'plugin.delta',
  BOT_STATUS: 'bot.status',
  LOG_TAIL: 'log.tail',
  AGENT_STREAM: 'agent.stream',
  APPROVAL_UPDATE: 'approval.update',
  SYSTEM_NOTICE: 'system.notice',
  PLUGIN_INSTALL_LOG: 'plugin.install.log',
} as const

/** Union of authoritative control plane WebSocket topic names. */
export type WsTopic = (typeof WsTopic)[keyof typeof WsTopic]

/** Complete ordered list of authoritative WebSocket topics. */
export const ALL_WS_TOPICS: readonly WsTopic[] = [
  WsTopic.CONFIG_PATCH,
  WsTopic.PLUGIN_DELTA,
  WsTopic.BOT_STATUS,
  WsTopic.LOG_TAIL,
  WsTopic.AGENT_STREAM,
  WsTopic.APPROVAL_UPDATE,
  WsTopic.SYSTEM_NOTICE,
  WsTopic.PLUGIN_INSTALL_LOG,
]

/** High-frequency volatile WS topic carrying ephemeral `agent/turn-delta` chunks (zero seq). */
export const AGENT_TURN_DELTA_VOLATILE_TOPIC = 'agent.turnDelta' as const

/** Reasons why the server asks a reconnecting client to absorb a fresh baseline snapshot. */
export type WsBaselineRequiredReason = 'cursor_expired' | 'epoch_changed'

/** Initial or resynchronized baseline state delivered without forcing page reload. */
export interface WsBaselinePayload {
  readonly configRevision: number
  readonly fibers: readonly ControlPlaneEntryRecord[]
  readonly bots: readonly ControlPlaneBotSummary[]
  readonly pendingApprovals: readonly ControlPlaneApprovalItem[]
  readonly recentLogs: readonly ControlPlaneLogEntry[]
}

/** Frames sent from the browser WebSocket client to `/api/ws`. */
export type WsClientFrame =
  | {
      readonly type: 'hello'
      readonly lastSeq: number | null
      readonly serverEpoch?: string
      readonly topics: readonly WsTopic[]
      /** Optional explicit high-frequency volatile telemetry topics (never consume `seq`). */
      readonly volatileTopics?: readonly string[]
    }
  | {
      readonly type: 'subscribe'
      readonly topics: readonly WsTopic[]
      /** Optional replacement list of subscribed high-frequency volatile telemetry topics. */
      readonly volatileTopics?: readonly string[]
    }
  | {
      readonly type: 'heartbeat'
      readonly ts: number
    }
  | {
      readonly type: 'pong'
      readonly ts: number
    }

/** Frames pushed from the `/api/ws` control plane gateway to connected clients. */
export type WsServerFrame =
  | {
      readonly type: 'baseline'
      readonly serverEpoch: string
      readonly clientBuildHash: string
      readonly currentSeq: number
      readonly baseline: WsBaselinePayload
    }
  | {
      readonly type: 'baseline_required'
      readonly reason: WsBaselineRequiredReason
      readonly serverEpoch: string
      readonly clientBuildHash: string
      readonly currentSeq: number
      readonly baseline: WsBaselinePayload
    }
  | {
      readonly type: 'event'
      readonly seq: number
      readonly ts: number
      readonly topic: WsTopic
      readonly payload: unknown
    }
  | {
      readonly type: 'replay_end'
      readonly currentSeq: number
      readonly clientBuildHash: string
      readonly replayedCount: number
    }
  | {
      /** High-frequency volatile telemetry frame: zero `seq`, never enters the replay ring. */
      readonly type: 'volatile'
      readonly ts: number
      readonly topic: string
      readonly payload: unknown
    }
  | {
      /** High-priority control plane notice (e.g., L2 restart or graceful shutdown warning). */
      readonly type: 'system.notice'
      readonly seq: number
      readonly ts: number
      readonly topic: typeof WsTopic.SYSTEM_NOTICE
      readonly payload: unknown
    }
  | {
      readonly type: 'heartbeat'
      readonly ts: number
      readonly serverEpoch: string
    }
  | {
      readonly type: 'error'
      readonly code: string
      readonly message: string
    }
