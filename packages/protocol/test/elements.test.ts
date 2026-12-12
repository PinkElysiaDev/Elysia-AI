import { ElysiaError } from '@elysia-ai/kernel'
import { describe, expect, it } from 'vitest'
import {
  type BotCapabilities,
  ChannelTargetSchema,
  degradeElementsForCapabilities,
  detectBotFeatures,
  type Element,
  ElementType,
  h,
  isProtocolMethodName,
  type MessageAuthor,
  ProtocolErrorCode,
  ProtocolMethods,
  serializeChannelTargetKey,
  validateChannelTarget,
} from '../src/index.ts'

const PLAIN_TEXT_CAPABILITIES: BotCapabilities = {
  streamingEdit: false,
  minEditIntervalMs: null,
  nativeQuote: true,
  nativeThread: false,
  nativeButtons: false,
  nativeMarkdown: false,
  maxTextLength: 4500,
  safeChunkLength: 3800,
  recommendedRatePerSec: 3,
}

const RICH_CAPABILITIES: BotCapabilities = {
  streamingEdit: true,
  minEditIntervalMs: 300,
  nativeQuote: true,
  nativeThread: true,
  nativeButtons: true,
  nativeMarkdown: true,
  maxTextLength: 2000,
  safeChunkLength: 1800,
  recommendedRatePerSec: 5,
}

const DEEP_NESTING_LEVELS = 64
const MAX_ALLOWED_XML_DEPTH = 32
const EXCESS_XML_NODE_COUNT = 2100
const SMALL_XML_BYTE_LIMIT = 32
const TOTAL_PROTOCOL_METHODS = 32
const MAX_DEEP_PARSE_DURATION_MS = 50

class BaseDummyBot {
  createMessage(): void {}
  editMessage(): void {}
  deleteMessage(): void {}
}

class PartialDummyBot extends BaseDummyBot {
  override createMessage(): void {}
  override editMessage(): void {}
}

describe('universal entities, targets, and ProtocolMethods', () => {
  it('strictly decouples user.isBot from author.isSelf', () => {
    const otherBotAuthor: MessageAuthor = {
      user: { id: 'bot-other', name: 'TimerBot', isBot: true },
      isSelf: false,
    }
    const selfAuthor: MessageAuthor = {
      user: { id: 'bot-self', name: 'Elysia', isBot: true },
      isSelf: true,
    }
    const humanAuthor: MessageAuthor = {
      user: { id: 'user-1', name: 'Alice', isBot: false },
      isSelf: false,
    }

    expect(otherBotAuthor.user.isBot).toBe(true)
    expect(otherBotAuthor.isSelf).toBe(false)
    expect(selfAuthor.user.isBot).toBe(true)
    expect(selfAuthor.isSelf).toBe(true)
    expect(humanAuthor.user.isBot).toBe(false)
    expect(humanAuthor.isSelf).toBe(false)
  })

  it('validates ChannelTarget and prevents direct targets from carrying guildId', () => {
    const validGroup = validateChannelTarget({
      platform: 'onebot',
      botId: '10001',
      channelId: 'group:123',
      guildId: '123',
      isDirect: false,
    })
    expect(validGroup.guildId).toBe('123')

    const validDirect = ChannelTargetSchema.safeParse({
      platform: 'onebot',
      botId: '10001',
      channelId: 'user:42',
      isDirect: true,
    })
    expect(validDirect.success).toBe(true)

    expect(() =>
      validateChannelTarget({
        platform: 'onebot',
        botId: '10001',
        channelId: 'user:42',
        guildId: 'should-not-exist',
        isDirect: true,
      }),
    ).toThrowError(ElysiaError)

    try {
      validateChannelTarget({
        platform: '',
        botId: '10001',
        channelId: 'c1',
        isDirect: false,
      })
    } catch (error: unknown) {
      expect(ElysiaError.is(error)).toBe(true)
      expect((error as ElysiaError).code).toBe(ProtocolErrorCode.INVALID_TARGET)
    }
  })

  it('produces collision-free serialized keys when channelId contains colons', () => {
    const targetA = {
      platform: 'discord',
      botId: 'b1',
      guildId: 'g:1',
      channelId: 'c2',
      isDirect: false,
    }
    const targetB = {
      platform: 'discord',
      botId: 'b1',
      guildId: 'g',
      channelId: '1:c2',
      isDirect: false,
    }

    const keyA = serializeChannelTargetKey(targetA)
    const keyB = serializeChannelTargetKey(targetB)
    expect(keyA).not.toBe(keyB)
    expect(keyA).toContain('g%3A1')
    expect(keyB).toContain('1%3Ac2')
  })

  it('auto-detects overridden bot methods via ProtocolMethods metadata', () => {
    expect(Object.keys(ProtocolMethods)).toHaveLength(TOTAL_PROTOCOL_METHODS)
    expect(isProtocolMethodName('message.create')).toBe(true)
    expect(isProtocolMethodName('unknown.action')).toBe(false)

    const bot = new PartialDummyBot()
    const features = detectBotFeatures(bot, BaseDummyBot.prototype)
    expect(features).toEqual(['message.create', 'message.update'])
    expect(Object.isFrozen(features)).toBe(true)
  })
})

describe('Element AST normalization, freezing, and querying', () => {
  it('flattens fragments, drops empty/null/boolean, keeps 0, and merges adjacent text', () => {
    const normalized = h.normalize([
      'a',
      ['b', null, undefined, false, true, '', 0],
      h.text('!'),
      h.at('u1', 'Alice'),
      h.text(''),
      ' end',
    ])

    expect(normalized).toHaveLength(3)
    expect(normalized[0]).toEqual({
      type: ElementType.TEXT,
      attrs: { content: 'ab0!' },
      children: [],
    })
    expect(normalized[1]).toEqual({
      type: ElementType.AT,
      attrs: { id: 'u1', name: 'Alice', type: 'user' },
      children: [],
    })
    expect(normalized[2]).toEqual({
      type: ElementType.TEXT,
      attrs: { content: ' end' },
      children: [],
    })

    expect(Object.isFrozen(normalized)).toBe(true)
    expect(Object.isFrozen(normalized[0])).toBe(true)
    expect(Object.isFrozen(normalized[0]?.attrs)).toBe(true)
    expect(Object.isFrozen(normalized[0]?.children)).toBe(true)
  })

  it('rejects malformed element nodes with null attrs or non-string text content', () => {
    expect(() => h.normalize({ type: 'text', attrs: null, children: [] } as never)).toThrowError(
      ElysiaError,
    )
    expect(() => h.normalize({ type: 'text', attrs: {}, children: [] } as never)).toThrowError(
      ElysiaError,
    )

    try {
      h.normalize({ type: 'text', attrs: null, children: [] } as never)
    } catch (error: unknown) {
      expect(ElysiaError.is(error)).toBe(true)
      expect((error as ElysiaError).code).toBe(ProtocolErrorCode.INVALID_ELEMENT)
    }
  })

  it('rejects excessively nested fragment arrays with PROTO_INVALID_ELEMENT', () => {
    let nested: unknown = 'leaf'
    for (let depth = 0; depth < DEEP_NESTING_LEVELS; depth += 1) {
      nested = [nested]
    }
    expect(() => h.normalize(nested as never)).toThrowError(ElysiaError)
  })

  it('supports all 12 standard element constructors and recursive h.select', () => {
    const tree = h.normalize([
      h.quote('m1', { authorId: 'u0' }),
      h.atAll(),
      h.sharp('ch-1', 'general'),
      h.image('https://example.com/a.png', { alt: 'diagram', width: 640 }),
      h.audio('https://example.com/a.mp3', { durationMs: 3200, title: 'voice' }),
      h.video('https://example.com/a.mp4', { durationMs: 9000 }),
      h.file('https://example.com/spec.pdf', 'spec.pdf', { size: 1024 }),
      h.markdown('**hello**', 'gfm'),
      h.card(
        { title: 'Approval', footer: 'v1' },
        h.text('Proceed?'),
        h.button({ id: 'approve', type: 'action', label: 'Approve' }),
        h.button({ id: 'docs', type: 'link', label: 'Docs', href: 'https://example.com/docs' }),
      ),
      h.raw('onebot', { type: 'poke' }, '[戳一戳]'),
    ])

    const buttons = h.select(tree, ElementType.BUTTON)
    expect(buttons).toHaveLength(2)

    const actionButtons = h.select(
      tree,
      ElementType.BUTTON,
      (button) => button.attrs.type === 'action',
    )
    expect(actionButtons).toHaveLength(1)
    expect(actionButtons[0]?.attrs.id).toBe('approve')
  })
})

describe('XML serialization, single-pass unescaping, and injection safety', () => {
  it('prevents double-decoding injection across stringify -> parse round-trip', () => {
    const maliciousLiteral = '&amp;lt;image src="https://evil.example/x.png"/&gt;'
    const serialized = h.stringify(h.text(maliciousLiteral))
    const reparsed = h.parse(serialized)

    expect(reparsed).toHaveLength(1)
    expect(reparsed[0]?.type).toBe(ElementType.TEXT)
    expect((reparsed[0] as Element<'text'>).attrs.content).toBe(maliciousLiteral)

    const parsedRawEscaped = h.parse('&amp;lt;image src="x"/&amp;gt;')
    expect(parsedRawEscaped).toHaveLength(1)
    expect(parsedRawEscaped[0]?.type).toBe(ElementType.TEXT)
    expect((parsedRawEscaped[0] as Element<'text'>).attrs.content).toBe('&lt;image src="x"/&gt;')
  })

  it('round-trips structured elements and typed attributes through stringify and parse', () => {
    const original = h.normalize([
      h.quote('m-101'),
      h.at('10086', 'Elysia'),
      ' hello ',
      h.image('https://example.com/pic.png', { width: 320, cache: true }),
      h.card(
        { title: 'Notice', collapsible: false },
        h.button({ id: 'ok', type: 'action', label: 'OK', disabled: false }),
      ),
      h.raw('onebot', { id: 7 }, '[face]'),
    ])

    const xml = h.stringify(original)
    const parsed = h.parse(xml)
    expect(parsed).toEqual(original)
  })

  it('keeps unknown tags as literal text and blocks DTD / XXE directives', () => {
    const untrustedXml = 'hi <script>alert("xss")</script> <img onerror="bad()"/>'
    const parsed = h.parse(untrustedXml)
    expect(parsed).toHaveLength(1)
    expect(parsed[0]?.type).toBe(ElementType.TEXT)
    expect((parsed[0] as Element<'text'>).attrs.content).toBe(untrustedXml)

    expect(() => h.parse('<!DOCTYPE foo [<!ENTITY xxe "boom">]><card/>')).toThrowError(ElysiaError)
  })

  it('rejects deeply nested, oversized, or excess-node XML with PROTO_INVALID_ELEMENT', () => {
    const deepXml = `${'<card>'.repeat(DEEP_NESTING_LEVELS)}x${'</card>'.repeat(DEEP_NESTING_LEVELS)}`
    const startedAt = performance.now()
    let caughtCode: string | undefined
    try {
      h.parse(deepXml)
    } catch (error: unknown) {
      caughtCode = ElysiaError.is(error) ? error.code : undefined
    }
    expect(caughtCode).toBe(ProtocolErrorCode.INVALID_ELEMENT)
    expect(performance.now() - startedAt).toBeLessThan(MAX_DEEP_PARSE_DURATION_MS)

    const manyNodesXml = '<at id="1"/>'.repeat(EXCESS_XML_NODE_COUNT)
    expect(() => h.parse(manyNodesXml)).toThrowError(ElysiaError)

    expect(() =>
      h.parse('a'.repeat(SMALL_XML_BYTE_LIMIT + 1), { maxBytes: SMALL_XML_BYTE_LIMIT }),
    ).toThrowError(ElysiaError)
  })

  it('enforces exact XML maxDepth boundary without off-by-one root array overhead', () => {
    expect(h.parse('<card/>', { maxDepth: 1 })).toEqual([h.card({})])
    expect(() => h.parse('<card><card/></card>', { maxDepth: 1 })).toThrowError(ElysiaError)

    const exactLimitXml = `${'<card>'.repeat(MAX_ALLOWED_XML_DEPTH)}ok${'</card>'.repeat(MAX_ALLOWED_XML_DEPTH)}`
    expect(h.parse(exactLimitXml)).toHaveLength(1)

    const oneOverLimitXml = `${'<card>'.repeat(MAX_ALLOWED_XML_DEPTH + 1)}ok${'</card>'.repeat(MAX_ALLOWED_XML_DEPTH + 1)}`
    expect(() => h.parse(oneOverLimitXml)).toThrowError(ElysiaError)
  })

  it('rejects blank numeric attributes and preserves raw string payloads across round-trip', () => {
    expect(() => h.parse('<image src="https://x/a.png" width=""/>')).toThrowError(ElysiaError)
    expect(() => h.parse('<image src="https://x/a.png" width="   "/>')).toThrowError(ElysiaError)

    const rawStringElement = h.raw('onebot', '123')
    const roundTripped = h.parse(h.stringify(rawStringElement))
    expect(roundTripped).toEqual([rawStringElement])
    expect(typeof (roundTripped[0] as Element<'raw'>).attrs.payload).toBe('string')

    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(() => h.stringify(h.raw('onebot', circular))).toThrowError(ElysiaError)
    expect(() => h.stringify(h.raw('onebot', 1n))).toThrowError(ElysiaError)
    expect(() => h.stringify(h.raw('onebot', () => undefined))).toThrowError(ElysiaError)
  })

  it('P1-M3: enforces XML attribute whitelist, rejects bare non-boolean attributes, and validates enums', () => {
    // Unknown attributes rejected with PROTO_INVALID_ELEMENT
    for (const invalidXml of [
      '<image src="https://x/a.png" onerror="alert(1)"/>',
      '<card mode="modal"/>',
      '<button id="b1" type="action" onclick="evil()"/>',
      // Bare non-boolean attributes rejected
      '<button id="b1" type/>',
      '<image src/>',
      // Invalid enum values rejected
      '<button id="b1" type="submit"/>',
      '<button id="b1" type="action" style="neon"/>',
      '<at id="u1" type="channel"/>',
      '<markdown content="hi" flavor="asciidoc"/>',
      // Disallowed button href schemes rejected (javascript:, data:, file:, relative)
      '<button id="b1" type="link" href="javascript:alert(1)"/>',
      '<button id="b1" type="link" href="data:text/html,hi"/>',
      '<button id="b1" type="link" href="file:///etc/passwd"/>',
    ]) {
      expect(() => h.parse(invalidXml), `expected rejection: ${invalidXml}`).toThrowError(
        expect.objectContaining({ code: ProtocolErrorCode.INVALID_ELEMENT }),
      )
    }

    // Programmatic h.button also enforces http(s) href protocol whitelist
    expect(() => h.button({ id: 'b-xss', type: 'link', href: 'javascript:alert(1)' })).toThrowError(
      expect.objectContaining({ code: ProtocolErrorCode.INVALID_ELEMENT }),
    )
    expect(() => h.button({ id: 'b-data', type: 'link', href: 'data:text/html,1' })).toThrowError(
      expect.objectContaining({ code: ProtocolErrorCode.INVALID_ELEMENT }),
    )
    const safeLinkBtn = h.button({ id: 'b-ok', type: 'link', href: 'https://example.com/docs' })
    expect(safeLinkBtn.attrs.href).toBe('https://example.com/docs')

    // Valid bare boolean attributes and valid enum values remain accepted
    const parsed = h.parse(
      '<card collapsible><button id="b1" type="action" style="danger" disabled/><markdown content="hi" flavor="gfm"/><at type="all"/></card>',
    )
    expect(parsed).toHaveLength(1)
    expect((parsed[0] as Element<'card'>).attrs.collapsible).toBe(true)
    const button = (parsed[0] as Element<'card'>).children[0] as Element<'button'>
    expect(button.attrs).toMatchObject({
      id: 'b1',
      type: 'action',
      style: 'danger',
      disabled: true,
    })
  })
})

describe('toPlainText and deterministic capability degradation', () => {
  it('projects composite trees consistently with configurable plain-text options', () => {
    const composite = [
      h.quote('m-1'),
      h.at('u1', 'Alice'),
      ' ',
      h.image('https://example.com/a.png', { alt: 'chart' }),
      ' ',
      h.file('https://example.com/report.csv', 'report.csv'),
      ' ',
      h.button({ id: 'b1', type: 'action', label: 'Confirm' }),
    ]

    expect(h.toPlainText(composite)).toBe('@Alice [图片: chart] [文件: report.csv] Confirm')
    expect(
      h
        .toPlainText(composite, { includeAt: false, mediaStyle: 'omit', includeButtons: false })
        .trim(),
    ).toBe('')
  })

  it('degrades GFM markdown (tables, code blocks, links, emphasis) into clean plain text', () => {
    const markdown = [
      '# Deploy Report',
      '',
      'Status: **ready** with ~~old~~ [Details](https://example.com/deploy)',
      '',
      '| Service | State |',
      '| --- | --- |',
      '| api | **ok** |',
      '| worker | idle |',
      '',
      '```ts',
      'const value = 2 ** 3',
      '```',
    ].join('\n')

    const plain = h.degradeMarkdownToPlainText(markdown)
    expect(plain).not.toContain('**ready**')
    expect(plain).toContain('Status: ready with old Details (https://example.com/deploy)')
    expect(plain).toContain('Service: api | State: ok')
    expect(plain).toContain('Service: worker | State: idle')
    expect(plain).toContain('--- ts ---')
    expect(plain).toContain('  const value = 2 ** 3')
  })

  it('degrades interactive buttons into numbered text hints and links', () => {
    const buttons = [
      h.button({ id: 'view', type: 'link', label: '查看详情', href: 'https://example.com/pr/1' }),
      h.button({ id: 'yes', type: 'action', label: '批准执行' }),
      h.button({ id: 'no', type: 'action', label: '拒绝' }),
    ]

    const degraded = h.degradeButtonsToFallback(buttons)
    expect(degraded).toHaveLength(1)
    const content = (degraded[0] as Element<'text'>).attrs.content
    expect(content).toContain('• 查看详情: https://example.com/pr/1')
    expect(content).toContain('[1] 批准执行（回复 /act 1）')
    expect(content).toContain('[2] 拒绝（回复 /act 2）')
  })

  it('degrades buttons, markdown, nested cards, and foreign raw nodes based on BotCapabilities', () => {
    const elements = h.normalize([
      h.markdown('**Alert**'),
      h.button({ id: 'ok', type: 'action', label: 'Approve' }),
      h.raw('onebot', { type: 'poke' }, '[不支持的内容]'),
      h.raw('telegram', { sticker: 'abc' }, '[贴纸]'),
      h.card({ title: 'Panel' }, h.markdown('__Inside__')),
    ])

    const forPlainTelegram = degradeElementsForCapabilities(elements, PLAIN_TEXT_CAPABILITIES, {
      platform: 'telegram',
    })
    expect(forPlainTelegram[0]).toEqual(h.text('Alert'))
    expect(forPlainTelegram[1]?.type).toBe(ElementType.TEXT)
    expect((forPlainTelegram[1] as Element<'text'>).attrs.content).toContain('[1] Approve')
    expect(forPlainTelegram[2]).toEqual(h.text('[不支持的内容]'))
    expect(forPlainTelegram[3]?.type).toBe(ElementType.RAW)
    expect((forPlainTelegram[4] as Element<'card'>).children[0]).toEqual(h.text('Inside'))

    const forRichTelegram = degradeElementsForCapabilities(elements, RICH_CAPABILITIES, {
      platform: 'telegram',
    })
    expect(forRichTelegram[0]?.type).toBe(ElementType.MARKDOWN)
    expect(forRichTelegram[1]?.type).toBe(ElementType.BUTTON)
  })
})
