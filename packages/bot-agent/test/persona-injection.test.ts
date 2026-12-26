import { describe, expect, it } from 'vitest'
import {
  BotAgentFusionConfigSchema,
  parseBotAgentFusionConfig,
  resolveChannelFusionProfile,
} from '../src/index.ts'

const TEST_TARGET = Object.freeze({
  platform: 'discord',
  botId: 'bot-1',
  channelId: 'ch-1',
  guildId: 'g-1',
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
})
