import { BUILTIN_PROTOCOL_IDS } from '@elysia-ai/protocol-custom'
import { describe, expect, it } from 'vitest'
import { LlmSourceItemConfigSchema, LlmSourceProvider } from '../src/index.ts'

const TEST_PUBLIC_DNS_LOOKUP = async (): Promise<readonly string[]> => ['93.184.216.34']
const UTF8_ENCODER = new TextEncoder()
const HTTP_STATUS_OK = 200
const SSE_CONTENT_TYPE = 'text/event-stream'
const TEST_SOURCE_ID = 'rt-chat'
const TEST_BASE_URL = 'https://api.example.com'
const TEST_API_KEY = 'sk-test-rt'
const TEST_MODEL_NAME = 'gpt-4.1'
const TEST_CANONICAL_MODEL_ID = `${TEST_SOURCE_ID}/${TEST_MODEL_NAME}`
const TEST_COMPLETION_ID = 'chatcmpl_rt_1'
const SSE_DONE_SENTINEL = '[DONE]'

interface ControlledSseStream {
  readonly response: Response
  pushEvent(payload: string, eventName?: string): void
  close(): void
}

function createControlledSseStream(): ControlledSseStream {
  let streamController!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller
    },
  })
  return {
    response: new Response(body, {
      status: HTTP_STATUS_OK,
      headers: { 'content-type': SSE_CONTENT_TYPE },
    }),
    pushEvent(payload: string, eventName?: string): void {
      const eventPrefix = eventName ? `event: ${eventName}\n` : ''
      streamController.enqueue(UTF8_ENCODER.encode(`${eventPrefix}data: ${payload}\n\n`))
    },
    close(): void {
      streamController.close()
    },
  }
}

function buildChatChunkPayload(
  delta: Readonly<Record<string, unknown>>,
  finishReason: string | null,
): string {
  return JSON.stringify({
    id: TEST_COMPLETION_ID,
    object: 'chat.completion.chunk',
    created: 1,
    model: TEST_MODEL_NAME,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })
}

describe('A01 real-time incremental SSE streaming', () => {
  it('yields text_delta chunks immediately before upstream SSE reaches EOF', async () => {
    const sse = createControlledSseStream()
    const provider = new LlmSourceProvider({
      config: LlmSourceItemConfigSchema.parse({
        sourceId: TEST_SOURCE_ID,
        baseUrl: TEST_BASE_URL,
        apiKey: TEST_API_KEY,
        protocols: [{ protocolId: BUILTIN_PROTOCOL_IDS.OPENAI_CHAT, enabled: true }],
        models: [TEST_MODEL_NAME],
      }),
      lookupAddresses: TEST_PUBLIC_DNS_LOOKUP,
      fetch: async () => sse.response,
    })

    const modelId = provider.listModels()[0]?.id
    expect(modelId).toBeDefined()

    const stream = provider.stream({
      modelId: modelId ?? TEST_CANONICAL_MODEL_ID,
      system: [],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'stream now' }] }],
      signal: new AbortController().signal,
    })
    const iterator = stream[Symbol.asyncIterator]()

    // Emit two opening SSE chunks while keeping the HTTP response body open (no [DONE], no EOF).
    // OpenAI Chat applies a 1-frame opening source_prelude lookahead, releasing frames 1+2 on frame 2
    // and every subsequent frame (3..N) immediately without waiting for upstream EOF.
    sse.pushEvent(buildChatChunkPayload({ role: 'assistant', content: 'Hello' }, null))
    sse.pushEvent(buildChatChunkPayload({ content: ' real-time' }, null))

    const earlyDeltas: string[] = []
    while (earlyDeltas.join('') !== 'Hello real-time') {
      const step = await iterator.next()
      expect(step.done).toBe(false)
      if (step.value.type === 'text_delta') {
        earlyDeltas.push(step.value.text)
      }
    }
    expect(earlyDeltas).toEqual(['Hello', ' real-time'])

    // Subsequent frame streams immediately 1-for-1 while upstream SSE is still open.
    sse.pushEvent(buildChatChunkPayload({ content: ' world' }, null))
    let thirdText = ''
    while (thirdText.length === 0) {
      const step = await iterator.next()
      expect(step.done).toBe(false)
      if (step.value.type === 'text_delta') {
        thirdText = step.value.text
      }
    }
    expect(thirdText).toBe(' world')

    // Finally emit the stop chunk and [DONE] sentinel and close the upstream SSE response.
    sse.pushEvent(buildChatChunkPayload({}, 'stop'))
    sse.pushEvent(SSE_DONE_SENTINEL)
    sse.close()

    let hasReceivedMessageStop = false
    while (true) {
      const step = await iterator.next()
      if (step.done) break
      if (step.value.type === 'message_stop') {
        hasReceivedMessageStop = true
      }
    }

    expect(hasReceivedMessageStop).toBe(true)
  })
})
