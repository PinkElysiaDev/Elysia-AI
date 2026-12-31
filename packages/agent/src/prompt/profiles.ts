import type { Disposable } from '@elysia-ai/kernel'
import type { PrincipalRef } from '../session/types.ts'
import { TOOL_SEARCH_TOOL_NAME } from '../tools/tool-search.ts'
import type { ToolCategory, ToolEntryMetadata, ToolFilterContext } from '../tools/types.ts'
import type { PromptSection } from './composer.ts'
import { SKILL_READ_TOOL_NAME } from './skills.ts'

/**
 * Built-in control tools exempted from category-level allow/deny filters unless explicitly
 * restricted by `allowedTools` or `disabledTools`.
 */
const BUILTIN_CONTROL_TOOL_NAMES: ReadonlySet<string> = new Set([
  TOOL_SEARCH_TOOL_NAME,
  SKILL_READ_TOOL_NAME,
])
const PROFILE_SORT_LOCALE = 'en-US'

/**
 * Declarative tool visibility and execution policy owned by an {@link AgentProfileDefinition}.
 */
export interface AgentProfileToolPolicy {
  /** Explicit tool name allowlist; empty array `[]` disables all tools. */
  readonly allowedTools?: readonly string[]
  /** Explicit tool name denylist applied after allowlist matching. */
  readonly disabledTools?: readonly string[]
  /** Allowed {@link ToolCategory} values (exempts built-in `tool_search` and `skill.read`). */
  readonly allowedCategories?: readonly ToolCategory[]
  /** Denied {@link ToolCategory} values (exempts built-in `tool_search` and `skill.read`). */
  readonly deniedCategories?: readonly ToolCategory[]
}

/**
 * Dynamic resolution context passed to profile hooks at the start of every Turn/Step.
 */
export interface AgentProfileResolveContext {
  /** Active Agent session identifier. */
  readonly sessionId: string
  /** Active Turn identifier. */
  readonly turnId: string
  /** Immutable authenticated principal that triggered the Turn. */
  readonly principal: PrincipalRef
  /** Optional cross-platform scope context for channel/scene-aware policies. */
  readonly filterContext?: ToolFilterContext
  /** Optional opaque metadata forwarded from Turn submission. */
  readonly metadata?: Readonly<Record<string, unknown>>
}

/**
 * Declarative source profile governing prompt composition, memory recall, default model,
 * and tool category visibility for a logical Agent entrypoint (e.g. `im:persona`, `webui:assistant`).
 */
export interface AgentProfileDefinition {
  /** Globally unique stable profile identifier. */
  readonly id: string
  /** Human-readable display label shown in control plane selectors. */
  readonly displayName: string
  /** Optional concise description of the profile's role and scope. */
  readonly description?: string
  /** When true, omits default generic agent/workspace identity & runtime boilerplate so pure roleplay personas stay clean. */
  readonly isExclusivePersona?: boolean
  /** Whether static runtime context sections are included (defaults to `!isExclusivePersona`). */
  readonly shouldIncludeRuntimeContext?: boolean
  /** Whether engine-level automatic scene-scoped memory recall executes for this profile (defaults to `true`). */
  readonly shouldAutoRecallMemory?: boolean
  /** Optional dynamic resolver returning the default `<providerId>/<modelName>` for turns using this profile. */
  readonly resolveDefaultModelId?: () => string | undefined
  /** Optional dynamic resolver contributing profile-owned system prompt sections. */
  readonly resolveSystemSections?: (ctx: AgentProfileResolveContext) => readonly PromptSection[]
  /** Optional dynamic resolver returning the active {@link AgentProfileToolPolicy} for a step. */
  readonly resolveToolPolicy?: (ctx: AgentProfileResolveContext) => AgentProfileToolPolicy
}

/**
 * Evaluate whether a tool passes an {@link AgentProfileToolPolicy}.
 *
 * Built-in control tools (`tool_search`, `skill.read`) remain allowed under category filters
 * unless explicitly excluded by `allowedTools` or listed in `disabledTools`.
 *
 * @param toolName - Exact registered tool name.
 * @param metadata - Frozen static tool metadata (used for `category` checks).
 * @param policy - Active profile tool policy, or `undefined` when no profile policy applies.
 * @returns `true` if the tool is permitted by `policy`.
 */
export function isToolAllowedByProfilePolicy(
  toolName: string,
  metadata: ToolEntryMetadata | undefined,
  policy: AgentProfileToolPolicy | undefined,
): boolean {
  if (policy === undefined) return true

  if (policy.allowedTools !== undefined && !policy.allowedTools.includes(toolName)) {
    return false
  }
  if (policy.disabledTools?.includes(toolName)) {
    return false
  }
  if (BUILTIN_CONTROL_TOOL_NAMES.has(toolName)) {
    return true
  }

  const category = metadata?.category
  if (
    policy.allowedCategories !== undefined &&
    (category === undefined || !policy.allowedCategories.includes(category))
  ) {
    return false
  }
  if (category !== undefined && policy.deniedCategories?.includes(category)) {
    return false
  }
  return true
}

/**
 * In-memory registry of declarative {@link AgentProfileDefinition} entries owned by `AgentService`.
 */
export class AgentProfileRegistry {
  private readonly profiles = new Map<string, AgentProfileDefinition>()

  /**
   * Register or replace a profile definition keyed by `profile.id`.
   *
   * @param profile - Declarative source profile definition.
   * @returns Idempotent {@link Disposable} unregistering the profile if it is still current.
   */
  register(profile: AgentProfileDefinition): Disposable {
    const normalizedId = profile.id.trim()
    if (normalizedId.length === 0) {
      throw new Error('AgentProfileDefinition.id must be a non-empty string')
    }
    const stored: AgentProfileDefinition = Object.freeze({
      ...profile,
      id: normalizedId,
    })
    this.profiles.set(normalizedId, stored)
    return () => {
      if (this.profiles.get(normalizedId) === stored) {
        this.profiles.delete(normalizedId)
      }
    }
  }

  /**
   * Look up a registered profile by exact `profileId`.
   *
   * @param profileId - Exact profile identifier.
   * @returns Registered {@link AgentProfileDefinition}, or `undefined` when not found.
   */
  get(profileId: string): AgentProfileDefinition | undefined {
    return this.profiles.get(profileId)
  }

  /**
   * List all registered profiles sorted deterministically by `id` (`en-US`).
   *
   * @returns Frozen array of {@link AgentProfileDefinition} entries.
   */
  list(): readonly AgentProfileDefinition[] {
    return Object.freeze(
      [...this.profiles.values()].sort((left, right) =>
        left.id.localeCompare(right.id, PROFILE_SORT_LOCALE),
      ),
    )
  }

  /**
   * Remove all registered profiles during service teardown.
   */
  clear(): void {
    this.profiles.clear()
  }
}

/**
 * Create a fresh {@link AgentProfileRegistry} instance.
 *
 * @returns Newly initialized {@link AgentProfileRegistry}.
 */
export function createAgentProfileRegistry(): AgentProfileRegistry {
  return new AgentProfileRegistry()
}
