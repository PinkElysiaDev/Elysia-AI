import { DatabaseService, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
import {
  type Context,
  createKernel,
  createSecretRedactor,
  ElysiaRootConfigSchema,
  LogLevel,
  RootChildGroup,
  Service,
  ShutdownReason,
  VALUE_REDACTED_MARKER,
} from '@elysia-ai/kernel'
import {
  Bot,
  type BotCapabilities,
  type ChannelTarget,
  type Element,
  ElementType,
  h,
  ProtocolService,
} from '@elysia-ai/protocol'
import { describe, expect, it } from 'vitest'
import { FilterServiceImpl } from '../src/filters/service.ts'
import { I18nServiceImpl } from '../src/i18n/service.ts'
import { IdentityServiceImpl } from '../src/identity/service.ts'
import { PermissionServiceImpl } from '../src/permissions/service.ts'
import {
  applyOutboundModeration,
  OUTBOUND_MODERATION_BLOCKED_REASON,
} from '../src/runtime/outbound-guard.ts'
import { RuntimeServiceImpl } from '../src/runtime/service.ts'

const EDIT_TARGET: ChannelTarget = Object.freeze({
  platform: 'mock',
  botId: 'bot-1',
  channelId: 'chan-1',
  isDirect: false,
})

class RecordingEditBot extends Bot {
  readonly platform = 'mock'
  readonly botId = 'bot-1'
  readonly capabilities: BotCapabilities = {
    supportedElements: new Set(Object.values(ElementType)),
    supportedFeatures: new Set(['message.update']),
    supportsMarkdown: true,
    supportsEdit: true,
    supportsQuote: true,
    supportsThread: false,
    supportsCard: true,
    supportsInteractiveButtons: true,
    maxTextLength: 4000,
    rateLimitPerSecond: 10,
  } as unknown as BotCapabilities

  readonly editedCalls: Array<{
    readonly target: ChannelTarget
    readonly messageId: string
    readonly elements: readonly Element[]
  }> = []

  createEncoder(): never {
    throw new Error('not used in editMessage test')
  }

  override async editMessage(
    target: ChannelTarget,
    messageId: string,
    content: string | Element | readonly Element[],
  ): Promise<void> {
    this.editedCalls.push({
      target,
      messageId,
      elements: h.normalize(content),
    })
  }
}

describe('Outbound moderation element coverage and RuntimeService.editMessage path (R4-N9)', () => {
  it('scrubs secrets and blocked keywords across BUTTON, AT, SHARP, VIDEO, RAW, and CARD attributes', () => {
    const redactor = createSecretRedactor()
    const elements: readonly Element[] = [
      h.button({
        id: 'btn-1',
        type: 'link',
        label: 'Visit forbidden-word sk-secret1234567890abcdef',
        text: 'Click forbidden-word',
        href: 'https://example.com?token=sk-secret1234567890abcdef',
      }),
      h.at('u1', 'Admin forbidden-word'),
      h.sharp('c1', 'room-forbidden-word'),
      h.video('https://example.com/a.mp4', {
        poster: 'https://img.example/sk-secret1234567890abcdef.jpg',
      }),
      h.raw('mock', {}, 'fallback forbidden-word'),
    ]

    const outcome = applyOutboundModeration(
      elements,
      {
        redactSecrets: true,
        moderationAction: 'redact',
        blockedKeywords: ['forbidden-word'],
        replacementText: '[MASKED]',
      },
      redactor,
    )

    expect(outcome.isBlocked).toBe(false)
    if (outcome.isBlocked) return
    expect(outcome.didModify).toBe(true)

    const [btn, at, sharp, video, raw] = outcome.elements
    expect(btn?.attrs).toMatchObject({
      label: `Visit [MASKED] ${VALUE_REDACTED_MARKER}`,
      text: 'Click [MASKED]',
      href: `https://example.com?token=${VALUE_REDACTED_MARKER}`,
    })
    expect(at?.attrs).toMatchObject({ name: 'Admin [MASKED]' })
    expect(sharp?.attrs).toMatchObject({ name: 'room-[MASKED]' })
    expect(video?.attrs).toMatchObject({
      poster: `https://img.example/${VALUE_REDACTED_MARKER}.jpg`,
    })
    expect(raw?.attrs).toMatchObject({ fallbackText: 'fallback [MASKED]' })

    const blocked = applyOutboundModeration(
      [h.button({ id: 'btn-2', type: 'action', label: 'bad forbidden-word button' })],
      {
        redactSecrets: true,
        moderationAction: 'block',
        blockedKeywords: ['forbidden-word'],
      },
      redactor,
    )
    expect(blocked).toEqual({ isBlocked: true, reason: OUTBOUND_MODERATION_BLOCKED_REASON })
  })

  it('enforces secret redaction and block policy along RuntimeService.editMessage before invoking bot.editMessage', async () => {
    let activeModerationAction: 'redact' | 'block' = 'redact'

    class OutboundTestConfigService extends Service {
      static readonly provide = 'config' as const
      constructor(ownerCtx: Context) {
        super(ownerCtx, 'config')
      }
      getSnapshot() {
        return Object.freeze({
          rev: 1,
          path: 'inline',
          data: ElysiaRootConfigSchema.parse({
            database: { dialect: 'sqlite', url: SQLITE_MEMORY_PATH },
            runtime: {
              outbound: {
                redactSecrets: true,
                moderationAction: activeModerationAction,
                blockedKeywords: ['LEAKED_PHRASE'],
                replacementText: '[FILTERED]',
              },
            },
          }),
        })
      }
    }

    const kernel = await createKernel({
      rootDir: process.cwd(),
      logLevel: LogLevel.ERROR,
      logDestination: { write() {} },
    })
    try {
      await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, OutboundTestConfigService)
      await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl)

      const bot = new RecordingEditBot(kernel.root)
      kernel.root.protocol.registerBot(bot)

      const redactOutcome = await kernel.root.runtime.editMessage(EDIT_TARGET, 'msg-edit-1', [
        h.text('Stream update sk-live1234567890abcdef and LEAKED_PHRASE'),
        h.button({ id: 'b1', type: 'action', label: 'Action LEAKED_PHRASE' }),
      ])
      expect(redactOutcome).toEqual({ edited: true, cancelled: false })
      expect(bot.editedCalls).toHaveLength(1)
      const [textEl, btnEl] = bot.editedCalls[0]?.elements ?? []
      expect(textEl?.attrs).toMatchObject({
        content: `Stream update ${VALUE_REDACTED_MARKER} and [FILTERED]`,
      })
      expect(btnEl?.attrs).toMatchObject({ label: 'Action [FILTERED]' })

      activeModerationAction = 'block'
      const blockOutcome = await kernel.root.runtime.editMessage(
        EDIT_TARGET,
        'msg-edit-2',
        'Cannot emit LEAKED_PHRASE in streaming edit',
      )
      expect(blockOutcome).toEqual({
        edited: false,
        cancelled: true,
        reason: OUTBOUND_MODERATION_BLOCKED_REASON,
      })
      expect(bot.editedCalls).toHaveLength(1)
    } finally {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL })
    }
  })
})
