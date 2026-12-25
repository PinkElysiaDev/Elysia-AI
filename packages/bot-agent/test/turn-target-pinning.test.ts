import { type AgentEventRecord, AgentEventType, ContentBlockType } from '@elysia-ai/agent'
import type { BotCapabilities, ChannelTarget, Fragment } from '@elysia-ai/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createChannelRateLimiter,
  createChannelStreamProjector,
  createStreamHub,
} from '../src/index.ts'

const BASE_TIME_MS = 1_700_000_000_000
const SESSION_ID = 'sess-topic-pin'
const TURN_TOPIC_A = 'turn-topic-a'
const TURN_TOPIC_B = 'turn-topic-b'
const TEST_PLATFORM = 'telegram'
const TEST_BOT_ID = 'bot-1'
const TEST_CHANNEL_ID = 'group-100'
const TEST_GUILD_ID = 'guild-1'
const TOPIC_A_THREAD_ID = 'topic-a'
const TOPIC_B_THREAD_ID = 'topic-b'
const TEST_RATE_LIMIT_INTERVAL_MS = 1
const TEST_RATE_LIMIT_BURST = 20
const TEST_EDIT_THROTTLE_MS = 0
const FINISH_REASON_STOP = 'stop'

const STREAMING_CAPABILITIES: BotCapabilities = Object.freeze({
  streamingEdit: true,
  minEditIntervalMs: 100,
  nativeQuote: true,
  nativeThread: true,
  nativeButtons: false,
  nativeMarkdown: true,
  maxTextLength: 4_096,
  safeChunkLength: 3_500,
  recommendedRatePerSec: 10,
})

function createTopicTarget(threadId: string): ChannelTarget {
  return Object.freeze({
    platform: TEST_PLATFORM,
    botId: TEST_BOT_ID,
    channelId: TEST_CHANNEL_ID,
    guildId: TEST_GUILD_ID,
    threadId,
    isDirect: false,
  })
}

function createEventRecord(
  turnId: string,
  seq: number,
  type: AgentEventType,
  payload: Readonly<Record<string, unknown>> = {},
): AgentEventRecord {
  return Object.freeze({
    sessionId: SESSION_ID,
    seq,
    turnId,
    stepId: null,
    type,
    surface: type === AgentEventType.TURN_STARTED ? ('ephemeral' as const) : ('append' as const),
    payload,
    createdAt: BASE_TIME_MS + seq,
  })
}

function renderFragmentText(content: Fragment): string {
  return typeof content === 'string' ? content : String(content)
}

const activeLimiters: ReturnType<typeof createChannelRateLimiter>[] = []

afterEach(() => {
  while (activeLimiters.length > 0) {
    activeLimiters.pop()?.clear()
  }
})

describe('A07 per-turn ChannelTarget pinning in ChannelStreamProjector', () => {
  it('routes Topic A completion to Topic A even after updateRoute switches to Topic B', async () => {
    const targetA = createTopicTarget(TOPIC_A_THREAD_ID)
    const targetB = createTopicTarget(TOPIC_B_THREAD_ID)
    const delivered: Array<{ readonly threadId: string | undefined; readonly content: string }> = []
    const streamHub = createStreamHub()
    const rateLimiter = createChannelRateLimiter({
      minIntervalMsPerChannel: TEST_RATE_LIMIT_INTERVAL_MS,
      burstSize: TEST_RATE_LIMIT_BURST,
    })
    activeLimiters.push(rateLimiter)

    const projector = createChannelStreamProjector({
      sessionId: SESSION_ID,
      target: targetA,
      capabilities: STREAMING_CAPABILITIES,
      streamHub,
      rateLimiter,
      sendOutbound: async (dest, content) => {
        delivered.push({ threadId: dest.threadId, content: renderFragmentText(content) })
        return { messageIds: [`msg-${String(delivered.length)}`], cancelled: false }
      },
      editOutbound: async (dest, _messageId, content) => {
        delivered.push({ threadId: dest.threadId, content: renderFragmentText(content) })
      },
      editThrottleMs: TEST_EDIT_THROTTLE_MS,
      now: () => BASE_TIME_MS,
    })

    await projector.onEvent(
      createEventRecord(TURN_TOPIC_A, 1, AgentEventType.TURN_STARTED, {
        metadata: { fusionTarget: targetA },
      }),
    )

    // Topic B arrives on the same logical session and mutates the projector's active route.
    projector.updateRoute(targetB, STREAMING_CAPABILITIES)
    await projector.onEvent(
      createEventRecord(TURN_TOPIC_B, 2, AgentEventType.TURN_STARTED, {
        metadata: { fusionTarget: targetB },
      }),
    )

    await projector.onEvent(
      createEventRecord(TURN_TOPIC_A, 3, AgentEventType.ASSISTANT_MESSAGE, {
        content: [{ type: ContentBlockType.TEXT, text: 'Reply for Topic A' }],
        finishReason: FINISH_REASON_STOP,
      }),
    )
    await projector.onEvent(createEventRecord(TURN_TOPIC_A, 4, AgentEventType.TURN_COMPLETED))

    await projector.onEvent(
      createEventRecord(TURN_TOPIC_B, 5, AgentEventType.ASSISTANT_MESSAGE, {
        content: [{ type: ContentBlockType.TEXT, text: 'Reply for Topic B' }],
        finishReason: FINISH_REASON_STOP,
      }),
    )
    await projector.onEvent(createEventRecord(TURN_TOPIC_B, 6, AgentEventType.TURN_COMPLETED))

    expect(delivered).toEqual([
      { threadId: TOPIC_A_THREAD_ID, content: 'Reply for Topic A' },
      { threadId: TOPIC_B_THREAD_ID, content: 'Reply for Topic B' },
    ])
  })
})
