import {
  ToolCategory,
  type ToolEntry,
  ToolGuardAction,
  type ToolPreExecuteDecision,
} from '@elysia-ai/agent'
import type { Context } from '@elysia-ai/kernel'
import { describe, expect, it, vi } from 'vitest'
import {
  BOT_CHANNELS_READ_CAPABILITY,
  BOT_LIST_CHANNELS_TOOL_NAME,
  BOT_MESSAGE_SEND_CAPABILITY,
  BOT_SEND_MESSAGE_TOOL_NAME,
  BotAgentFusionConfigSchema,
  createAmbientBuffer,
  createChannelRateLimiter,
  parseBotAgentFusionConfig,
  registerBotControlTools,
  resolveChannelFusionProfile,
} from '../src/index.ts'

const TEST_PLATFORM = 'discord'
const TEST_BOT_ID = 'bot-1'
const TEST_CHANNEL_ID = 'ch-1'
const OTHER_CHANNEL_ID = 'ch-other'
const TEST_GUILD_ID = 'g-1'
const TEST_TARGET = Object.freeze({
  platform: TEST_PLATFORM,
  botId: TEST_BOT_ID,
  channelId: TEST_CHANNEL_ID,
  guildId: TEST_GUILD_ID,
  isDirect: false,
})
const ELYSIA_SYSTEM_PROMPT = '你是温柔的爱莉希雅。'
const DEEPSEEK_MODEL_ID = 'deepseek/deepseek-chat'
const GLOBAL_SYSTEM_PROMPT = 'global persona'
const CHANNEL_SYSTEM_PROMPT = 'channel persona'
const GLOBAL_MODEL_ID = 'global/model'
const CHANNEL_MODEL_ID = 'channel/model'
const TOOL_BOT_REACTION = 'bot.add_reaction'
const TOOL_SKILL_READ = 'skill.read'
const TOOL_SHELL_EXEC = 'shell.exec'
const TOOL_FS_WRITE = 'fs.write'
const TOOL_GLOBAL = 'tool.global'
const TEST_RATE_LIMIT_INTERVAL_MS = 0
const TEST_RATE_LIMIT_BURST = 10
const TEST_AMBIENT_MAX_MESSAGES = 10
const TEST_AMBIENT_MAX_AGE_MS = 60_000
const TEST_AMBIENT_MAX_CHARS = 200
const TEST_AMBIENT_MAX_CHANNELS = 5
const TEST_LIST_CHANNELS_LIMIT = 10
const TEST_SESSION_ID = 'ses-1'
const TEST_TURN_ID = 'trn-1'
const TEST_STEP_ID = 'stp-1'
const TEST_TOOL_CALL_ID = 'tc-1'
const TEST_SENT_MESSAGE_ID = 'msg-1'

type PreExecuteHandler = (
  toolCtx: Record<string, unknown>,
  next: () => Promise<ToolPreExecuteDecision>,
) => Promise<ToolPreExecuteDecision>

function createMockBotControlContext() {
  const registeredTools = new Map<string, ToolEntry>()
  const registeredCapabilities: string[] = []
  const preExecuteHandlers: PreExecuteHandler[] = []
  const sendSpy = vi.fn(async () => ({ cancelled: false, messageIds: [TEST_SENT_MESSAGE_ID] }))

  const ctx = {
    permissions: {
      registerCapability: (spec: { readonly id: string }) => {
        registeredCapabilities.push(spec.id)
        return () => {}
      },
    },
    agent: {
      registerTool: (entry: ToolEntry) => {
        registeredTools.set(entry.name, entry)
        return () => registeredTools.delete(entry.name)
      },
    },
    protocol: {
      listBots: () => [
        {
          platform: TEST_PLATFORM,
          selfId: TEST_BOT_ID,
          status: 'online',
          user: { name: 'ElysiaBot' },
        },
      ],
    },
    runtime: {
      send: sendSpy,
    },
    get: (key: string) => {
      if (key !== 'db') return undefined
      return {
        kysely: {
          selectFrom: () => ({
            selectAll: () => ({
              where() {
                return this
              },
              orderBy() {
                return this
              },
              limit: () => ({
                execute: async () => [
                  {
                    platform: TEST_PLATFORM,
                    channel_id: TEST_CHANNEL_ID,
                    guild_id: TEST_GUILD_ID,
                    type: 'group',
                    name: 'general',
                    primary_bot_id: TEST_BOT_ID,
                  },
                ],
              }),
            }),
          }),
        },
      }
    },
    on: (eventName: string, handler: (...args: unknown[]) => unknown) => {
      if (eventName === 'tools/pre-execute') {
        preExecuteHandlers.push(handler as PreExecuteHandler)
      }
      return () => {}
    },
  } as unknown as Context

  return { ctx, registeredTools, registeredCapabilities, preExecuteHandlers, sendSpy }
}

function createTestToolRunContext() {
  return {
    sessionId: TEST_SESSION_ID,
    turnId: TEST_TURN_ID,
    stepId: TEST_STEP_ID,
    toolCallId: TEST_TOOL_CALL_ID,
    principal: { userId: 'u1', displayName: 'Alice', role: 'admin', isAdmin: true },
    signal: new AbortController().signal,
    sandboxMode: 'off' as const,
    escalated: false,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  }
}

describe('Bot-Agent persona config and channel profile overrides', () => {
  it('defaults persona fields cleanly via Zod v4 .prefault({})', () => {
    const parsed = BotAgentFusionConfigSchema.parse({})
    expect(parsed.persona).toEqual({
      systemPrompt: '',
      allowedTools: [],
      disabledTools: [],
    })
  })

  it('merges global fusion.persona into resolved ChannelFusionProfile when no channel override is set', () => {
    const config = parseBotAgentFusionConfig({
      persona: {
        systemPrompt: ELYSIA_SYSTEM_PROMPT,
        modelId: DEEPSEEK_MODEL_ID,
        allowedTools: [TOOL_BOT_REACTION, TOOL_SKILL_READ],
        disabledTools: [TOOL_SHELL_EXEC],
      },
    })

    const profile = resolveChannelFusionProfile(TEST_TARGET, config)
    expect(profile.systemPrompt).toBe(ELYSIA_SYSTEM_PROMPT)
    expect(profile.modelId).toBe(DEEPSEEK_MODEL_ID)
    expect(profile.allowedTools).toEqual([TOOL_BOT_REACTION, TOOL_SKILL_READ])
    expect(profile.disabledTools).toEqual([TOOL_SHELL_EXEC])
  })

  it('allows attachChannel profile overrides to replace systemPrompt/modelId, preserve explicit empty allowedTools: [], and merge disabledTools', () => {
    const config = parseBotAgentFusionConfig({
      persona: {
        systemPrompt: GLOBAL_SYSTEM_PROMPT,
        modelId: GLOBAL_MODEL_ID,
        allowedTools: [TOOL_GLOBAL],
        disabledTools: [TOOL_SHELL_EXEC],
      },
    })

    const profile = resolveChannelFusionProfile(TEST_TARGET, config, {
      target: TEST_TARGET,
      systemPrompt: CHANNEL_SYSTEM_PROMPT,
      modelId: CHANNEL_MODEL_ID,
      allowedTools: [],
      disabledTools: [TOOL_FS_WRITE, TOOL_SHELL_EXEC],
    })

    expect(profile.systemPrompt).toBe(CHANNEL_SYSTEM_PROMPT)
    expect(profile.modelId).toBe(CHANNEL_MODEL_ID)
    expect(profile.allowedTools).toEqual([])
    expect(profile.disabledTools).toEqual([TOOL_SHELL_EXEC, TOOL_FS_WRITE])
  })

  it('registers bot.send_message and bot.list_channels with ToolCategory.IM, capabilities, cross-channel escalation, and read-only discovery', async () => {
    const { ctx, registeredTools, registeredCapabilities, preExecuteHandlers, sendSpy } =
      createMockBotControlContext()

    const dispose = registerBotControlTools({
      ctx,
      rateLimiter: createChannelRateLimiter({
        minIntervalMsPerChannel: TEST_RATE_LIMIT_INTERVAL_MS,
        burstSize: TEST_RATE_LIMIT_BURST,
      }),
      ambientBuffer: createAmbientBuffer({
        maxMessagesPerChannel: TEST_AMBIENT_MAX_MESSAGES,
        maxAgeMs: TEST_AMBIENT_MAX_AGE_MS,
        maxCharsPerMessage: TEST_AMBIENT_MAX_CHARS,
        maxTrackedChannels: TEST_AMBIENT_MAX_CHANNELS,
      }),
    })

    expect(registeredCapabilities).toContain(BOT_MESSAGE_SEND_CAPABILITY)
    expect(registeredCapabilities).toContain(BOT_CHANNELS_READ_CAPABILITY)

    const sendMessageTool = registeredTools.get(BOT_SEND_MESSAGE_TOOL_NAME)
    const listChannelsTool = registeredTools.get(BOT_LIST_CHANNELS_TOOL_NAME)
    expect(sendMessageTool?.category).toBe(ToolCategory.IM)
    expect(listChannelsTool?.category).toBe(ToolCategory.IM)
    expect(listChannelsTool?.readOnly).toBe(true)

    const runCtx = createTestToolRunContext()
    const listResult = await listChannelsTool?.execute({ limit: TEST_LIST_CHANNELS_LIMIT }, runCtx)
    expect(listResult?.ok).toBe(true)
    const listPayload = JSON.parse(
      listResult?.content[0]?.type === 'text' ? listResult.content[0].text : '{}',
    ) as {
      readonly bots: readonly { readonly platform: string; readonly botId: string }[]
      readonly channels: readonly { readonly channelId: string }[]
    }
    expect(listPayload.bots).toHaveLength(1)
    expect(listPayload.bots[0]?.botId).toBe(TEST_BOT_ID)
    expect(listPayload.channels[0]?.channelId).toBe(TEST_CHANNEL_ID)

    const sendResult = await sendMessageTool?.execute(
      { text: 'hello channel', target: TEST_TARGET },
      runCtx,
    )
    expect(sendResult?.ok).toBe(true)
    expect(sendSpy).toHaveBeenCalledTimes(1)

    // Cross-channel send escalates to REQUIRE_APPROVAL in G2.
    const guardHandler = preExecuteHandlers[0]
    expect(guardHandler).toBeDefined()
    const escalated = await guardHandler?.(
      {
        sessionId: TEST_SESSION_ID,
        toolName: BOT_SEND_MESSAGE_TOOL_NAME,
        resolvedInput: {
          text: 'broadcast',
          target: {
            platform: TEST_PLATFORM,
            botId: TEST_BOT_ID,
            channelId: OTHER_CHANNEL_ID,
            isDirect: false,
          },
        },
        metadata: { fusionTarget: TEST_TARGET },
      },
      async () => ({ action: ToolGuardAction.ALLOW }),
    )
    expect(escalated?.action).toBe(ToolGuardAction.REQUIRE_APPROVAL)

    dispose()
  })
})
