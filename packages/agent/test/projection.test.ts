import { EventSurface, MemoryNamespaceType } from '@elysia-ai/database'
import { describe, expect, it } from 'vitest'
import { ContentBlockType, LlmMessageRole } from '../src/llm/types.ts'
import { composeSystemPrompt, PromptComposer, PromptSectionSlot } from '../src/prompt/composer.ts'
import {
  deriveMessages,
  formatSpillLocatorSummary,
  MAX_SPILL_PREVIEW_CHARS,
} from '../src/session/projection.ts'
import { type AgentEventRecord, AgentEventType, type SpillLocator } from '../src/session/types.ts'

const SESSION_ID = '0196f8a2-7c10-7000-8000-000000000001'
const TURN_ID_1 = '0196f8a2-7c12-7000-8000-000000000001'
const TURN_ID_2 = '0196f8a2-7c12-7000-8000-000000000002'
const STEP_ID_1 = '0196f8a2-7c14-7000-8000-000000000001'
const BASE_TIMESTAMP_MS = 1_765_173_500_000
const SPILL_BYTE_SIZE = 482_910
const SPILL_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const OVERSIZED_PREVIEW_EXTRA_CHARS = 300
const LARGE_TOOL_OUTPUT_CHARS = 600
const MICROCOMPACT_INLINE_LIMIT = 120
const MICROCOMPACT_KEEP_RECENT = 1
const PROMPT_BUDGET_CHARS = 90
const LOW_PRIORITY_VALUE = 10
const HIGH_PRIORITY_VALUE = 50

function createEvent(
  seq: number,
  overrides: Partial<AgentEventRecord> & Pick<AgentEventRecord, 'type' | 'payload'>,
): AgentEventRecord {
  return Object.freeze({
    sessionId: SESSION_ID,
    seq,
    turnId: overrides.turnId ?? TURN_ID_1,
    stepId: overrides.stepId ?? null,
    type: overrides.type,
    surface: overrides.surface ?? EventSurface.APPEND,
    ignorable: overrides.ignorable ?? 0,
    payload: overrides.payload,
    createdAt: overrides.createdAt ?? BASE_TIMESTAMP_MS + seq,
  })
}

describe('deriveMessages pure projection (Model-visible means logged)', () => {
  it('deterministically projects multi-turn dialogue and merges same-step tool blocks', () => {
    const events: readonly AgentEventRecord[] = [
      createEvent(1, {
        type: AgentEventType.USER_MESSAGE,
        payload: {
          content: [{ type: ContentBlockType.TEXT, text: 'Check system status and time' }],
        },
      }),
      createEvent(2, {
        type: AgentEventType.ASSISTANT_MESSAGE,
        stepId: STEP_ID_1,
        payload: {
          content: [
            { type: ContentBlockType.THINKING, thinking: 'Need two read-only calls' },
            { type: ContentBlockType.TEXT, text: 'Let me check both.' },
          ],
        },
      }),
      createEvent(3, {
        type: AgentEventType.TOOL_CALL,
        stepId: STEP_ID_1,
        payload: { toolCallId: 'call_1', toolName: 'core.get_time', input: { tz: 'UTC' } },
      }),
      createEvent(4, {
        type: AgentEventType.TOOL_CALL,
        stepId: STEP_ID_1,
        payload: { toolCallId: 'call_2', toolName: 'core.runtime_status', input: {} },
      }),
      createEvent(5, {
        type: AgentEventType.TOOL_RESULT,
        stepId: STEP_ID_1,
        payload: {
          toolCallId: 'call_1',
          toolName: 'core.get_time',
          isError: false,
          content: [{ type: ContentBlockType.TEXT, text: '2026-12-09T00:00:00Z' }],
        },
      }),
      createEvent(6, {
        type: AgentEventType.TOOL_RESULT,
        stepId: STEP_ID_1,
        payload: {
          toolCallId: 'call_2',
          toolName: 'core.runtime_status',
          isError: false,
          content: [{ type: ContentBlockType.TEXT, text: 'healthy' }],
        },
      }),
      createEvent(7, {
        type: AgentEventType.ASSISTANT_MESSAGE,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'All systems healthy.' }] },
      }),
    ]

    // Out-of-order copy must yield byte-identical output without mutating inputs.
    const shuffled = [...events].reverse()
    const firstProjection = deriveMessages(events)
    const secondProjection = deriveMessages(shuffled)

    expect(firstProjection).toEqual(secondProjection)
    expect(firstProjection).toHaveLength(4)
    expect(firstProjection[0]).toEqual({
      role: LlmMessageRole.USER,
      content: [{ type: ContentBlockType.TEXT, text: 'Check system status and time' }],
    })
    expect(firstProjection[1]?.role).toBe(LlmMessageRole.ASSISTANT)
    expect(firstProjection[1]?.content).toHaveLength(4)
    expect(firstProjection[1]?.content[2]).toEqual({
      type: ContentBlockType.TOOL_USE,
      id: 'call_1',
      name: 'core.get_time',
      input: { tz: 'UTC' },
    })
    expect(firstProjection[1]?.content[3]).toEqual({
      type: ContentBlockType.TOOL_USE,
      id: 'call_2',
      name: 'core.runtime_status',
      input: {},
    })
    expect(firstProjection[2]?.role).toBe(LlmMessageRole.USER)
    expect(firstProjection[2]?.content).toHaveLength(2)
    expect(firstProjection[3]).toEqual({
      role: LlmMessageRole.ASSISTANT,
      content: [{ type: ContentBlockType.TEXT, text: 'All systems healthy.' }],
    })
  })

  it('strictly skips ignorable=1 and surface=ephemeral events including assistant.attempt', () => {
    const events: readonly AgentEventRecord[] = [
      createEvent(1, {
        type: AgentEventType.INBOX_ENQUEUED,
        surface: EventSurface.EPHEMERAL,
        ignorable: 1,
        payload: { inboxId: 'inb_1', mode: 'followup' },
      }),
      createEvent(2, {
        type: AgentEventType.TURN_STARTED,
        surface: EventSurface.EPHEMERAL,
        ignorable: 1,
        payload: { modelId: 'anthropic/claude-sonnet-4-5' },
      }),
      createEvent(3, {
        type: AgentEventType.USER_MESSAGE,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'Hello' }] },
      }),
      createEvent(4, {
        type: AgentEventType.ASSISTANT_ATTEMPT,
        surface: EventSurface.EPHEMERAL,
        ignorable: 1,
        payload: { partialText: 'broken stream fragment', error: 'ECONNRESET' },
      }),
      createEvent(5, {
        type: 'future.audit_metric',
        surface: EventSurface.APPEND,
        ignorable: 1,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'must never appear' }] },
      }),
      createEvent(6, {
        type: AgentEventType.USER_MESSAGE,
        surface: EventSurface.EPHEMERAL,
        ignorable: 0,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'ephemeral UI toast' }] },
      }),
      createEvent(7, {
        type: AgentEventType.ASSISTANT_MESSAGE,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'Clean reply' }] },
      }),
      createEvent(8, {
        type: AgentEventType.TURN_COMPLETED,
        surface: EventSurface.EPHEMERAL,
        ignorable: 1,
        payload: { stepCount: 1 },
      }),
    ]

    const projected = deriveMessages(events)
    expect(projected).toEqual([
      {
        role: LlmMessageRole.USER,
        content: [{ type: ContentBlockType.TEXT, text: 'Hello' }],
      },
      {
        role: LlmMessageRole.ASSISTANT,
        content: [{ type: ContentBlockType.TEXT, text: 'Clean reply' }],
      },
    ])
  })

  it('slices from the latest visible surface=replace compaction anchor and ignores replaced history', () => {
    const events: readonly AgentEventRecord[] = [
      createEvent(1, {
        type: AgentEventType.USER_MESSAGE,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'Ancient prompt 1' }] },
      }),
      createEvent(2, {
        type: AgentEventType.ASSISTANT_MESSAGE,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'Ancient reply 1' }] },
      }),
      createEvent(3, {
        type: AgentEventType.COMPACTION_APPLIED,
        surface: EventSurface.REPLACE,
        ignorable: 0,
        payload: {
          kind: 'auto',
          replacesThroughSeq: 2,
          summary: 'First compaction summary',
          reclaimedEstimatedTokens: 400,
          compactedEventCount: 2,
        },
      }),
      createEvent(4, {
        type: AgentEventType.USER_MESSAGE,
        turnId: TURN_ID_2,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'Middle prompt' }] },
      }),
      createEvent(5, {
        type: AgentEventType.COMPACTION_APPLIED,
        surface: EventSurface.REPLACE,
        ignorable: 0,
        turnId: TURN_ID_2,
        payload: {
          kind: 'reactive',
          replacesThroughSeq: 4,
          summary: 'Latest authoritative summary',
          reclaimedEstimatedTokens: 900,
          compactedEventCount: 4,
        },
      }),
      // Ignorable replace event must NOT override the active model-visible anchor.
      createEvent(6, {
        type: AgentEventType.COMPACTION_APPLIED,
        surface: EventSurface.REPLACE,
        ignorable: 1,
        turnId: TURN_ID_2,
        payload: {
          kind: 'manual',
          replacesThroughSeq: 5,
          summary: 'Ignorable draft summary',
          reclaimedEstimatedTokens: 100,
          compactedEventCount: 1,
        },
      }),
      createEvent(7, {
        type: AgentEventType.USER_MESSAGE,
        turnId: TURN_ID_2,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'Current question' }] },
      }),
    ]

    const projected = deriveMessages(events)
    expect(projected).toHaveLength(2)
    expect(projected[0]).toEqual({
      role: LlmMessageRole.SYSTEM,
      content: [
        {
          type: ContentBlockType.TEXT,
          text: '[Conversation Summary (compacted through seq 4)]\nLatest authoritative summary',
        },
      ],
    })
    expect(projected[1]).toEqual({
      role: LlmMessageRole.USER,
      content: [{ type: ContentBlockType.TEXT, text: 'Current question' }],
    })
  })

  it('renders spill locators as compact preview + handle without hydrating raw disk files', () => {
    const spill: SpillLocator = {
      id: '0196f8b1-3a00-7000-8000-000000000042',
      relPath: '2026-12/0196f8b1-3a00-7000-8000-000000000042.txt',
      byteSize: SPILL_BYTE_SIZE,
      sha256: SPILL_SHA256,
    }
    const oversizedPreview = 'A'.repeat(MAX_SPILL_PREVIEW_CHARS + OVERSIZED_PREVIEW_EXTRA_CHARS)

    const events: readonly AgentEventRecord[] = [
      createEvent(1, {
        type: AgentEventType.TOOL_CALL,
        payload: {
          toolCallId: 'call_spill',
          toolName: 'core.web_fetch',
          input: { url: 'https://example.test' },
        },
      }),
      createEvent(2, {
        type: AgentEventType.TOOL_RESULT,
        payload: {
          toolCallId: 'call_spill',
          toolName: 'core.web_fetch',
          ok: true,
          preview: oversizedPreview,
          spill,
        },
      }),
    ]

    const projected = deriveMessages(events)
    expect(projected).toHaveLength(2)
    const toolResultBlock = projected[1]?.content[0]
    expect(toolResultBlock?.type).toBe(ContentBlockType.TOOL_RESULT)
    if (toolResultBlock?.type !== ContentBlockType.TOOL_RESULT) return
    expect(toolResultBlock.isError).toBe(false)
    expect(toolResultBlock.content).toHaveLength(1)
    const renderedText =
      toolResultBlock.content[0]?.type === ContentBlockType.TEXT
        ? toolResultBlock.content[0].text
        : ''

    expect(renderedText).toContain('...[preview truncated]')
    expect(renderedText).toContain(`id=${spill.id}`)
    expect(renderedText).toContain(`relPath=${spill.relPath}`)
    expect(renderedText).toContain(`byteSize=${spill.byteSize}`)
    expect(renderedText).toContain(`sha256=${spill.sha256}`)
    expect(renderedText.length).toBeLessThan(oversizedPreview.length)

    const noPreviewSummary = formatSpillLocatorSummary('core.web_fetch', spill)
    expect(noPreviewSummary).toBe(
      `[Spilled Tool Output: tool=core.web_fetch, id=${spill.id}, relPath=${spill.relPath}, byteSize=${spill.byteSize}, sha256=${spill.sha256}]`,
    )
  })

  it('applies optional in-memory microcompact only to older oversized tool results', () => {
    const bigText = 'X'.repeat(LARGE_TOOL_OUTPUT_CHARS)
    const events: readonly AgentEventRecord[] = [
      createEvent(1, {
        type: AgentEventType.TOOL_RESULT,
        payload: {
          toolCallId: 'call_old',
          toolName: 'core.web_fetch',
          isError: false,
          content: [{ type: ContentBlockType.TEXT, text: bigText }],
        },
      }),
      createEvent(2, {
        type: AgentEventType.ASSISTANT_MESSAGE,
        payload: { content: [{ type: ContentBlockType.TEXT, text: 'Continuing...' }] },
      }),
      createEvent(3, {
        type: AgentEventType.TOOL_RESULT,
        payload: {
          toolCallId: 'call_recent',
          toolName: 'core.web_fetch',
          isError: false,
          content: [{ type: ContentBlockType.TEXT, text: bigText }],
        },
      }),
    ]

    const projected = deriveMessages(events, {
      microcompact: {
        enabled: true,
        keepRecentToolResults: MICROCOMPACT_KEEP_RECENT,
        inlineCharLimit: MICROCOMPACT_INLINE_LIMIT,
      },
    })

    const oldBlock = projected[0]?.content[0]
    const recentBlock = projected[2]?.content[0]
    expect(oldBlock?.type).toBe(ContentBlockType.TOOL_RESULT)
    expect(recentBlock?.type).toBe(ContentBlockType.TOOL_RESULT)
    if (
      oldBlock?.type !== ContentBlockType.TOOL_RESULT ||
      recentBlock?.type !== ContentBlockType.TOOL_RESULT
    ) {
      return
    }
    const oldText =
      oldBlock.content[0]?.type === ContentBlockType.TEXT ? oldBlock.content[0].text : ''
    const recentText =
      recentBlock.content[0]?.type === ContentBlockType.TEXT ? recentBlock.content[0].text : ''
    expect(oldText).toContain('[Folded historical tool output: core.web_fetch')
    expect(recentText).toBe(bigText)
  })
})

describe('PromptComposer segmented prompt ordering and M4 reserved slots', () => {
  it('orders sections strictly by cache-stable slot sequence and populates M4 reserved slots', () => {
    const composed = composeSystemPrompt({
      runtimeContext: 'Session started at 2026-12-09T00:00:00Z',
      memories: [
        {
          namespaceType: MemoryNamespaceType.USER,
          category: 'preference',
          title: 'Language',
          content: 'Prefer concise Chinese explanations.',
        },
      ],
      skillsCatalog: [{ name: 'ops-guide', description: 'Safe operations checklist' }],
      toolInstructions: 'Always validate tool outputs.',
      safetyRules: ['Never reveal secrets', 'Attribution is not authorization'],
      baseIdentity: 'You are Elysia.',
      extraSections: [
        {
          id: 'plugin:custom-low',
          slot: PromptSectionSlot.CUSTOM,
          priority: HIGH_PRIORITY_VALUE,
          content: 'Second custom block',
        },
        {
          id: 'plugin:custom-high',
          slot: PromptSectionSlot.CUSTOM,
          priority: LOW_PRIORITY_VALUE,
          content: 'First custom block',
        },
      ],
    })

    expect(composed.sections.map((section) => section.slot)).toEqual([
      PromptSectionSlot.IDENTITY,
      PromptSectionSlot.SAFETY,
      PromptSectionSlot.TOOLS,
      PromptSectionSlot.SKILLS_CATALOG,
      PromptSectionSlot.MEMORY_CONTEXT,
      PromptSectionSlot.RUNTIME_CONTEXT,
      PromptSectionSlot.CUSTOM,
      PromptSectionSlot.CUSTOM,
    ])
    expect(composed.blocks[3]).toContain('<skills-catalog>')
    expect(composed.blocks[3]).toContain('- ops-guide: Safe operations checklist')
    expect(composed.blocks[4]).toContain('<memory-context>')
    expect(composed.blocks[4]).toContain('[user/preference] Language:')
    expect(composed.blocks[6]).toBe('First custom block')
    expect(composed.blocks[7]).toBe('Second custom block')
    expect(composed.estimatedTokens).toBeGreaterThan(0)
  })

  it('supports registered sections, disposable M4 slot contributors, overrides, and budget clamp', () => {
    const composer = new PromptComposer()
    composer.registerSection({
      id: 'core:identity',
      slot: PromptSectionSlot.IDENTITY,
      content: 'Default persona',
    })
    const detachSkillSlot = composer.registerSlotContributor(
      PromptSectionSlot.SKILLS_CATALOG,
      () => [
        {
          id: 'dynamic:skills',
          slot: PromptSectionSlot.SKILLS_CATALOG,
          content: '<skills-catalog>\n- deploy: Deploy workflow\n</skills-catalog>',
        },
      ],
    )

    const withOverride = composer.compose({ baseIdentity: 'Overridden persona' })
    expect(withOverride.blocks[0]).toBe('Overridden persona')
    expect(withOverride.text).toContain('deploy: Deploy workflow')

    detachSkillSlot()
    const afterDetach = composer.compose({
      runtimeContext: 'A'.repeat(PROMPT_BUDGET_CHARS),
      maxChars: PROMPT_BUDGET_CHARS,
    })
    expect(afterDetach.text).not.toContain('deploy: Deploy workflow')
    expect(afterDetach.text.length).toBeLessThanOrEqual(PROMPT_BUDGET_CHARS)

    // Non-finite maxChars (NaN / Infinity) must not silently empty the system prompt.
    const nanBudgetPrompt = composeSystemPrompt({
      baseIdentity: 'You are Elysia.',
      maxChars: Number.NaN,
    })
    expect(nanBudgetPrompt.blocks).toEqual(['You are Elysia.'])
  })
})
