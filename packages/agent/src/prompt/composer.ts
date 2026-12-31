import type { MemoryNamespaceType } from '@elysia-ai/database'
import type { Disposable } from '@elysia-ai/kernel'
import { estimateTextTokens } from '../llm/token-meter.ts'

/**
 * Deterministic ordered system prompt slots arranged from highest prompt-cache stability
 * (`identity`) to most dynamic per-step context (`runtime_context` / `custom`).
 *
 * Reserves `skills_catalog` and `memory_context` slots for M4 SKILL.md and 4D memory recall.
 */
export const PromptSectionSlot = {
  /** Core persona and role identity instructions (highest cache stability). */
  IDENTITY: 'identity',
  /** Security boundaries, trust rules, and non-negotiable guardrails. */
  SAFETY: 'safety',
  /** Tool calling protocol and execution discipline instructions. */
  TOOLS: 'tools',
  /** Reserved M4 slot: compact `SKILL.md` catalog index (`name` + one-line description). */
  SKILLS_CATALOG: 'skills_catalog',
  /** Reserved M4 slot: recalled four-dimensional long-term memory entries (`<memory-context>`). */
  MEMORY_CONTEXT: 'memory_context',
  /** Per-session / per-step dynamic runtime environment metadata. */
  RUNTIME_CONTEXT: 'runtime_context',
  /** Plugin-contributed trailing instructions. */
  CUSTOM: 'custom',
} as const

/** Union of all valid {@link PromptSectionSlot} identifiers. */
export type PromptSectionSlot = (typeof PromptSectionSlot)[keyof typeof PromptSectionSlot]

/**
 * Authoritative slot emission order maximizing prefix prompt-cache stability.
 */
export const PROMPT_SLOT_ORDER: readonly PromptSectionSlot[] = Object.freeze([
  PromptSectionSlot.IDENTITY,
  PromptSectionSlot.SAFETY,
  PromptSectionSlot.TOOLS,
  PromptSectionSlot.SKILLS_CATALOG,
  PromptSectionSlot.MEMORY_CONTEXT,
  PromptSectionSlot.RUNTIME_CONTEXT,
  PromptSectionSlot.CUSTOM,
])

const SLOT_RANK_MAP: ReadonlyMap<PromptSectionSlot, number> = new Map(
  PROMPT_SLOT_ORDER.map((slot, index) => [slot, index]),
)

const DEFAULT_SECTION_PRIORITY = 100
const SECTION_BLOCK_SEPARATOR = '\n\n'
const TRUNCATION_MARKER = '\n...[truncated]'
const CORE_IDENTITY_SECTION_ID = 'core:identity'
const CORE_SAFETY_SECTION_ID = 'core:safety'
const CORE_SAFETY_SECTION_TITLE = 'Safety & Boundaries'
const CORE_TOOLS_SECTION_ID = 'core:tools'
const CORE_TOOLS_SECTION_TITLE = 'Tool Usage'
const M4_SKILLS_CATALOG_SECTION_ID = 'm4:skills-catalog'
const M4_MEMORY_CONTEXT_SECTION_ID = 'm4:memory-context'
const CORE_RUNTIME_CONTEXT_SECTION_ID = 'core:runtime-context'

/**
 * Single ordered section participating in system prompt assembly.
 */
export interface PromptSection {
  /** Stable identifier used for deterministic deduplication/replacement within a slot. */
  readonly id: string
  /** Target ordered slot governing cache placement. */
  readonly slot: PromptSectionSlot
  /** Optional Markdown-style section heading prepended to `content`. */
  readonly title?: string
  /** Body text for this section (blank sections are omitted). */
  readonly content: string
  /** Relative priority within the same slot (lower renders earlier; defaults to `100`). */
  readonly priority?: number
  /** Hint indicating whether this section is stable across steps for prompt caching. */
  readonly isCacheable?: boolean
}

/**
 * Compact skill catalog entry reserved for the M4 `skills_catalog` prompt slot.
 */
export interface SkillCatalogSlotItem {
  readonly name: string
  readonly description: string
}

/**
 * Recalled memory entry reserved for the M4 `memory_context` prompt slot.
 */
export interface MemoryPromptSlotItem {
  readonly namespaceType: MemoryNamespaceType
  readonly category: string
  readonly title: string
  readonly content: string
  readonly confidence?: number
}

/**
 * Declarative inputs accepted by {@link composeSystemPrompt} and {@link PromptComposer.compose}.
 */
export interface PromptComposeInput {
  /** Base persona or system identity text placed in the `identity` slot. */
  readonly baseIdentity?: string
  /** Security and boundary instructions placed in the `safety` slot. */
  readonly safetyRules?: readonly string[]
  /** Tool usage guidance placed in the `tools` slot. */
  readonly toolInstructions?: string
  /** Reserved M4 slot: compact skill catalog index entries. */
  readonly skillsCatalog?: readonly SkillCatalogSlotItem[]
  /** Reserved M4 slot: recalled four-dimensional long-term memories. */
  readonly memories?: readonly MemoryPromptSlotItem[]
  /** Dynamic per-step runtime context placed near the tail for prompt-cache efficiency. */
  readonly runtimeContext?: string
  /** Additional arbitrary sections routed into any {@link PromptSectionSlot}. */
  readonly extraSections?: readonly PromptSection[]
  /** Optional total character ceiling applied cleanly from tail sections backward. */
  readonly maxChars?: number
  /**
   * Optional slots whose static registered sections and slot contributors are suppressed
   * (for example `identity` and `runtime_context` under `isExclusivePersona` profiles).
   * Explicitly supplied `extraSections` are never suppressed.
   */
  readonly suppressedSlots?: readonly PromptSectionSlot[]
}

/**
 * Dynamic contributor hook registered on {@link PromptComposer} for a specific slot.
 */
export type PromptSlotContributor = (input: PromptComposeInput) => readonly PromptSection[]

/**
 * Deterministic assembled prompt output ready for `LlmStreamRequest.system`.
 */
export interface ComposedPrompt {
  /** Ordered non-empty system prompt blocks aligned with `LlmStreamRequest.system`. */
  readonly blocks: readonly string[]
  /** Ordered normalized sections retained in the composed output. */
  readonly sections: readonly PromptSection[]
  /** Full concatenated prompt text joined with double newlines. */
  readonly text: string
  /** Heuristic token estimate for the composed system prompt. */
  readonly estimatedTokens: number
}

interface OrderedSectionEntry {
  readonly section: PromptSection
  readonly slotRank: number
  readonly priority: number
  readonly orderIndex: number
}

/**
 * Format compact skill metadata into the reserved M4 `<skills-catalog>` block.
 *
 * @param items - Skill index entries (`name` + `description`).
 * @returns Formatted block string, or empty string when `items` is empty.
 */
export function formatSkillsCatalogSection(items: readonly SkillCatalogSlotItem[]): string {
  const lines = items
    .filter((item) => item.name.trim().length > 0)
    .map((item) => `- ${item.name.trim()}: ${item.description.trim()}`)
  if (lines.length === 0) return ''
  return `<skills-catalog>\n${lines.join('\n')}\n</skills-catalog>`
}

/**
 * Format recalled four-dimensional memories into the reserved M4 `<memory-context>` block.
 *
 * @param items - Recalled memory entries permitted for the active conversation scope.
 * @returns Formatted block string, or empty string when `items` is empty.
 */
export function formatMemoryContextSection(items: readonly MemoryPromptSlotItem[]): string {
  const lines = items
    .filter((item) => item.content.trim().length > 0)
    .map((item) => {
      const titlePart = item.title.trim().length > 0 ? ` ${item.title.trim()}:` : ''
      return `- [${item.namespaceType}/${item.category}]${titlePart} ${item.content.trim()}`
    })
  if (lines.length === 0) return ''
  return `<memory-context>\n${lines.join('\n')}\n</memory-context>`
}

function renderSectionBlock(section: PromptSection): string {
  const body = section.content.trim()
  if (body.length === 0) return ''
  const title = section.title?.trim() ?? ''
  return title.length > 0 ? `## ${title}\n${body}` : body
}

function buildCorePromptSections(input: PromptComposeInput): PromptSection[] {
  const sections: PromptSection[] = []
  if (input.baseIdentity && input.baseIdentity.trim().length > 0) {
    sections.push({
      id: CORE_IDENTITY_SECTION_ID,
      slot: PromptSectionSlot.IDENTITY,
      content: input.baseIdentity,
      isCacheable: true,
    })
  }
  if (input.safetyRules && input.safetyRules.length > 0) {
    const rulesBody = input.safetyRules
      .map((rule) => rule.trim())
      .filter((rule) => rule.length > 0)
      .map((rule) => `- ${rule}`)
      .join('\n')
    if (rulesBody.length > 0) {
      sections.push({
        id: CORE_SAFETY_SECTION_ID,
        slot: PromptSectionSlot.SAFETY,
        title: CORE_SAFETY_SECTION_TITLE,
        content: rulesBody,
        isCacheable: true,
      })
    }
  }
  if (input.toolInstructions && input.toolInstructions.trim().length > 0) {
    sections.push({
      id: CORE_TOOLS_SECTION_ID,
      slot: PromptSectionSlot.TOOLS,
      title: CORE_TOOLS_SECTION_TITLE,
      content: input.toolInstructions,
      isCacheable: true,
    })
  }
  return sections
}

function buildDynamicAndReservedSections(input: PromptComposeInput): PromptSection[] {
  const sections: PromptSection[] = []
  if (input.skillsCatalog && input.skillsCatalog.length > 0) {
    const formatted = formatSkillsCatalogSection(input.skillsCatalog)
    if (formatted.length > 0) {
      sections.push({
        id: M4_SKILLS_CATALOG_SECTION_ID,
        slot: PromptSectionSlot.SKILLS_CATALOG,
        content: formatted,
        isCacheable: true,
      })
    }
  }
  if (input.memories && input.memories.length > 0) {
    const formatted = formatMemoryContextSection(input.memories)
    if (formatted.length > 0) {
      sections.push({
        id: M4_MEMORY_CONTEXT_SECTION_ID,
        slot: PromptSectionSlot.MEMORY_CONTEXT,
        content: formatted,
        isCacheable: false,
      })
    }
  }
  if (input.runtimeContext && input.runtimeContext.trim().length > 0) {
    sections.push({
      id: CORE_RUNTIME_CONTEXT_SECTION_ID,
      slot: PromptSectionSlot.RUNTIME_CONTEXT,
      content: input.runtimeContext,
      isCacheable: false,
    })
  }
  return sections
}

function buildInputSections(input: PromptComposeInput): readonly PromptSection[] {
  return [
    ...buildCorePromptSections(input),
    ...buildDynamicAndReservedSections(input),
    ...(input.extraSections ?? []),
  ]
}

function deduplicateAndSortSections(sections: readonly PromptSection[]): readonly PromptSection[] {
  const byId = new Map<string, OrderedSectionEntry>()
  for (let index = 0; index < sections.length; index += 1) {
    const section = sections[index]
    if (!section || section.content.trim().length === 0) continue
    const slotRank = SLOT_RANK_MAP.get(section.slot) ?? PROMPT_SLOT_ORDER.length
    byId.set(section.id, {
      section,
      slotRank,
      priority: section.priority ?? DEFAULT_SECTION_PRIORITY,
      orderIndex: index,
    })
  }

  return [...byId.values()]
    .sort((left, right) => {
      if (left.slotRank !== right.slotRank) return left.slotRank - right.slotRank
      if (left.priority !== right.priority) return left.priority - right.priority
      return left.orderIndex - right.orderIndex
    })
    .map((entry) => Object.freeze({ ...entry.section, content: entry.section.content.trim() }))
}

function applyCharacterBudget(
  sections: readonly PromptSection[],
  maxChars: number | undefined,
): { readonly sections: readonly PromptSection[]; readonly blocks: readonly string[] } {
  const renderedBlocks = sections.map((section) => renderSectionBlock(section))
  if (maxChars === undefined || !Number.isFinite(maxChars) || maxChars <= 0) {
    return { sections, blocks: renderedBlocks }
  }

  const keptSections: PromptSection[] = []
  const keptBlocks: string[] = []
  let remainingChars = maxChars

  for (let index = 0; index < sections.length; index += 1) {
    const section = sections[index]
    const block = renderedBlocks[index]
    if (!section || !block) continue
    const separatorCost = keptBlocks.length > 0 ? SECTION_BLOCK_SEPARATOR.length : 0
    if (block.length + separatorCost <= remainingChars) {
      keptSections.push(section)
      keptBlocks.push(block)
      remainingChars -= block.length + separatorCost
      continue
    }
    const availableForBody = remainingChars - separatorCost - TRUNCATION_MARKER.length
    if (availableForBody > 0) {
      const truncated = `${block.slice(0, availableForBody)}${TRUNCATION_MARKER}`
      keptSections.push(section)
      keptBlocks.push(truncated)
    }
    break
  }

  return { sections: keptSections, blocks: keptBlocks }
}

function finalizeComposedSections(
  sections: readonly PromptSection[],
  maxChars: number | undefined,
): ComposedPrompt {
  const orderedSections = deduplicateAndSortSections(sections)
  const budgeted = applyCharacterBudget(orderedSections, maxChars)
  const text = budgeted.blocks.join(SECTION_BLOCK_SEPARATOR)

  return Object.freeze({
    blocks: Object.freeze(budgeted.blocks),
    sections: Object.freeze(budgeted.sections),
    text,
    estimatedTokens: estimateTextTokens(text),
  })
}

/**
 * Deterministically assemble a segmented system prompt ordered by {@link PROMPT_SLOT_ORDER}.
 *
 * Blank inputs and empty M4 reserved slots (`skillsCatalog`, `memories`) are omitted cleanly.
 *
 * @param input - Structured prompt slot values and optional extra sections.
 * @returns Frozen {@link ComposedPrompt} ready for `LlmStreamRequest.system`.
 */
export function composeSystemPrompt(input: PromptComposeInput = {}): ComposedPrompt {
  return finalizeComposedSections(buildInputSections(input), input.maxChars)
}

/**
 * Extensible segmented system prompt composer maintaining static registered sections and
 * dynamic per-slot contributors (including M4 `skills_catalog` and `memory_context` slots).
 */
export class PromptComposer {
  readonly #staticSections = new Map<string, PromptSection>()
  readonly #slotContributors = new Map<PromptSectionSlot, Set<PromptSlotContributor>>()

  /**
   * Register a reusable static {@link PromptSection} that participates in every {@link compose} call.
   *
   * @param section - Section definition keyed by `section.id`.
   * @returns Synchronous {@link Disposable} removing the section.
   */
  registerSection(section: PromptSection): Disposable {
    this.#staticSections.set(section.id, section)
    return () => {
      if (this.#staticSections.get(section.id) === section) {
        this.#staticSections.delete(section.id)
      }
    }
  }

  /**
   * Register a dynamic contributor invoked during {@link compose} for the specified slot.
   *
   * Enables M4 memory recall and `SKILL.md` catalog plugins to attach cleanly without
   * modifying M2 prompt composition internals.
   *
   * @param slot - Target {@link PromptSectionSlot}.
   * @param contributor - Pure function yielding zero or more sections for `slot`.
   * @returns Synchronous {@link Disposable} detaching the contributor.
   */
  registerSlotContributor(slot: PromptSectionSlot, contributor: PromptSlotContributor): Disposable {
    let contributors = this.#slotContributors.get(slot)
    if (!contributors) {
      contributors = new Set<PromptSlotContributor>()
      this.#slotContributors.set(slot, contributors)
    }
    contributors.add(contributor)
    return () => {
      contributors.delete(contributor)
      if (contributors.size === 0) {
        this.#slotContributors.delete(slot)
      }
    }
  }

  /**
   * Compose the final ordered system prompt by merging registered static sections,
   * slot contributors, and per-step {@link PromptComposeInput} overrides.
   *
   * Per-step `input` fields override static sections sharing the same `id`.
   *
   * @param input - Optional per-step prompt inputs and budget constraints.
   * @returns Frozen {@link ComposedPrompt}.
   */
  compose(input: PromptComposeInput = {}): ComposedPrompt {
    const suppressedSet =
      input.suppressedSlots !== undefined && input.suppressedSlots.length > 0
        ? new Set(input.suppressedSlots)
        : null
    const mergedSections: PromptSection[] = [...this.#staticSections.values()].filter(
      (section) => suppressedSet === null || !suppressedSet.has(section.slot),
    )
    for (const slot of PROMPT_SLOT_ORDER) {
      if (suppressedSet?.has(slot)) continue
      mergedSections.push(...this.#collectSlotSections(slot, input))
    }
    mergedSections.push(...buildInputSections(input))
    return finalizeComposedSections(mergedSections, input.maxChars)
  }

  #collectSlotSections(slot: PromptSectionSlot, input: PromptComposeInput): PromptSection[] {
    const contributors = this.#slotContributors.get(slot)
    if (!contributors) return []
    const collected: PromptSection[] = []
    for (const contributor of contributors) {
      collected.push(...contributor(input))
    }
    return collected
  }
}
