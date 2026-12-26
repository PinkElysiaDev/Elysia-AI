import type {
  AgentSubmitMessageInput,
  ControlPlaneInboxMode,
  ControlPlaneLlmModelItem,
  ControlPlaneReasoningEffort,
  ControlPlaneTokenUsage,
} from '@elysia-ai/webui/contracts'
import { useCallback, useState } from 'react'
import type { StudioSelectOptionItem } from '../ui/index.ts'

/** Per-session tool approval mode controlling confirmation prompts for tool calls. */
export type ControlPlaneApprovalMode = 'ask-before-edits' | 'auto-approve' | 'full-control'

/** Per-session execution mode switching between normal turns and read-only plan turns. */
export type ControlPlaneExecutionMode = 'default' | 'plan'

/** Key used to store tuning overrides before a draft conversation receives a server session ID. */
export const DRAFT_TUNING_SESSION_KEY = '__draft__'
/** Default reasoning effort indicating no per-session override. */
export const DEFAULT_REASONING_EFFORT: '' | ControlPlaneReasoningEffort = ''
/** Default durable inbox strategy that queues messages until the active turn finishes. */
export const DEFAULT_INBOX_MODE: ControlPlaneInboxMode = 'followup'
/** Steer durable inbox strategy that injects messages into the active turn immediately. */
export const STEER_INBOX_MODE: ControlPlaneInboxMode = 'steer'
/** Default tool approval strategy allowing routine tools and confirming destructive ones. */
export const DEFAULT_APPROVAL_MODE: ControlPlaneApprovalMode = 'auto-approve'
/** Approval mode that prompts before any edit or write tool execution. */
export const ASK_BEFORE_EDITS_APPROVAL_MODE: ControlPlaneApprovalMode = 'ask-before-edits'
/** Approval mode granting automatic execution for all session tool calls. */
export const FULL_CONTROL_APPROVAL_MODE: ControlPlaneApprovalMode = 'full-control'
/** Standard execution mode allowing full configured tool access. */
export const DEFAULT_EXECUTION_MODE: ControlPlaneExecutionMode = 'default'
/** Read-only planning mode that produces a step-by-step plan before modifying anything. */
export const PLAN_EXECUTION_MODE: ControlPlaneExecutionMode = 'plan'
/** Prompt submitted automatically when the user approves a plan reply for execution. */
export const PLAN_EXECUTION_PROMPT = '请按照上述计划逐步执行。'

const STORAGE_KEY = 'elysia.studio.chatTuning.v1'
const MAX_STORED_SESSIONS = 24
const THOUSAND = 1_000
const MILLION = 1_000_000
const THOUSAND_BINARY = 1_024
const MILLION_BINARY = 1_048_576
const COMPACT_DECIMAL_PLACES = 1
const CONTEXT_WINDOW_DECIMAL_SCALE = 10
const MILLION_SUFFIX = 'M'
const THOUSAND_UPPER_SUFFIX = 'K'
const THOUSAND_LOWER_SUFFIX = 'k'
const REASONING_LABELS: Readonly<Record<ControlPlaneReasoningEffort, string>> = {
  off: '无思考',
  low: '低思考',
  medium: '中思考',
  high: '高思考',
}
const CAPABILITY_BADGE_SEPARATOR = ' · '
const SUMMARY_SEPARATOR = ' · '
const THINKING_BADGE_LABEL = '思考'
const VISION_BADGE_LABEL = '视觉'
const CUSTOM_PROMPT_SUMMARY_LABEL = '自定义提示词'
const TEMPERATURE_SUMMARY_PREFIX = 'T='
const MAX_TOKENS_SUMMARY_PREFIX = '上限 '
const MAX_STEPS_SUMMARY_SUFFIX = ' 步'
const DISABLED_TOOLS_SUMMARY_PREFIX = '禁用 '
const DISABLED_TOOLS_SUMMARY_SUFFIX = ' 工具'
const MEMORY_OFF_LABEL = '无记忆'
const STEER_LABEL = '即时插话'
const PLAN_MODE_SUMMARY_LABEL = '规划模式'
const APPROVAL_MODE_SUMMARY_LABELS: Readonly<Record<ControlPlaneApprovalMode, string>> = {
  'ask-before-edits': '修改前提问',
  'auto-approve': '自动审批',
  'full-control': '完全控制',
}

const VALID_REASONING_EFFORTS: ReadonlySet<string> = new Set([
  DEFAULT_REASONING_EFFORT,
  ...Object.keys(REASONING_LABELS),
])
const VALID_INBOX_MODES: ReadonlySet<string> = new Set([DEFAULT_INBOX_MODE, STEER_INBOX_MODE])
const VALID_APPROVAL_MODES: ReadonlySet<string> = new Set([
  ASK_BEFORE_EDITS_APPROVAL_MODE,
  DEFAULT_APPROVAL_MODE,
  FULL_CONTROL_APPROVAL_MODE,
])
const VALID_EXECUTION_MODES: ReadonlySet<string> = new Set([
  DEFAULT_EXECUTION_MODE,
  PLAN_EXECUTION_MODE,
])

/** Per-session conversational tuning configuration persisted in Studio local storage. */
export interface AgentSessionTuningState {
  readonly systemPrompt: string
  readonly reasoningEffort: '' | ControlPlaneReasoningEffort
  readonly temperature: number | null
  readonly maxOutputTokens: number | null
  readonly maxSteps: number | null
  readonly disabledTools: readonly string[]
  readonly isMemoryEnabled: boolean
  readonly inboxMode: ControlPlaneInboxMode
  readonly approvalMode: ControlPlaneApprovalMode
  readonly executionMode: ControlPlaneExecutionMode
}

/** Optional tuning fields merged into `agent/submitMessage` only when overridden from defaults. */
export type SubmitMessageTuningPayload = Pick<
  AgentSubmitMessageInput,
  | 'systemPrompt'
  | 'temperature'
  | 'maxOutputTokens'
  | 'reasoningEffort'
  | 'maxSteps'
  | 'disabledTools'
  | 'isMemoryEnabled'
  | 'inboxMode'
> & {
  readonly approvalMode?: ControlPlaneApprovalMode
  readonly executionMode?: ControlPlaneExecutionMode
}

/** Baseline tuning state where every optional RPC override is omitted. */
export const DEFAULT_SESSION_TUNING: AgentSessionTuningState = {
  systemPrompt: '',
  reasoningEffort: DEFAULT_REASONING_EFFORT,
  temperature: null,
  maxOutputTokens: null,
  maxSteps: null,
  disabledTools: [],
  isMemoryEnabled: true,
  inboxMode: DEFAULT_INBOX_MODE,
  approvalMode: DEFAULT_APPROVAL_MODE,
  executionMode: DEFAULT_EXECUTION_MODE,
}

/** Shared composer callback bundle updating per-session tuning controls. */
export interface TuningComposerCallbacks {
  readonly onChangeReasoningEffort: (nextEffort: '' | ControlPlaneReasoningEffort) => void
  readonly onChangeInboxMode: (nextMode: ControlPlaneInboxMode) => void
  readonly onChangeApprovalMode: (nextMode: ControlPlaneApprovalMode) => void
  readonly onChangeExecutionMode: (nextMode: ControlPlaneExecutionMode) => void
  readonly onTogglePlanMode: () => void
}

interface StoredTuningMap {
  readonly order: readonly string[]
  readonly entries: Readonly<Record<string, AgentSessionTuningState>>
}

const EMPTY_STORED_MAP: StoredTuningMap = { order: [], entries: {} }

/**
 * Check whether an unknown value is a non-null, non-array plain object record.
 *
 * @param value - Unknown candidate value.
 * @returns `true` when the value can be safely indexed as a string-keyed record.
 */
export function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function getBrowserLocalStorage(): Storage | null {
  return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null
}

function parseFiniteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function parseDisabledTools(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0)
}

function parseAllowedString<TValue extends string>(
  value: unknown,
  allowedValues: ReadonlySet<string>,
  fallback: TValue,
): TValue {
  return typeof value === 'string' && allowedValues.has(value) ? (value as TValue) : fallback
}

function resolveTuningSessionKey(sessionId: string | null): string {
  return sessionId ?? DRAFT_TUNING_SESSION_KEY
}

function sanitizeTuningState(rawValue: unknown): AgentSessionTuningState | null {
  if (!isPlainRecord(rawValue)) return null
  return {
    systemPrompt: typeof rawValue.systemPrompt === 'string' ? rawValue.systemPrompt : '',
    reasoningEffort: parseAllowedString(
      rawValue.reasoningEffort,
      VALID_REASONING_EFFORTS,
      DEFAULT_REASONING_EFFORT,
    ),
    temperature: parseFiniteOrNull(rawValue.temperature),
    maxOutputTokens: parseFiniteOrNull(rawValue.maxOutputTokens),
    maxSteps: parseFiniteOrNull(rawValue.maxSteps),
    disabledTools: parseDisabledTools(rawValue.disabledTools),
    isMemoryEnabled: rawValue.isMemoryEnabled !== false,
    inboxMode: parseAllowedString(rawValue.inboxMode, VALID_INBOX_MODES, DEFAULT_INBOX_MODE),
    approvalMode: parseAllowedString(
      rawValue.approvalMode,
      VALID_APPROVAL_MODES,
      DEFAULT_APPROVAL_MODE,
    ),
    executionMode: parseAllowedString(
      rawValue.executionMode,
      VALID_EXECUTION_MODES,
      DEFAULT_EXECUTION_MODE,
    ),
  }
}

function loadStoredTuningMap(): StoredTuningMap {
  const storage = getBrowserLocalStorage()
  if (!storage) return EMPTY_STORED_MAP
  try {
    const rawJson = storage.getItem(STORAGE_KEY)
    if (!rawJson) return EMPTY_STORED_MAP
    const parsed: unknown = JSON.parse(rawJson)
    if (!isPlainRecord(parsed) || !isPlainRecord(parsed.entries)) return EMPTY_STORED_MAP
    const rawOrder = Array.isArray(parsed.order)
      ? parsed.order.filter((key): key is string => typeof key === 'string' && key.length > 0)
      : Object.keys(parsed.entries)
    const entries: Record<string, AgentSessionTuningState> = {}
    const order: string[] = []
    for (const key of rawOrder) {
      const sanitized = sanitizeTuningState(parsed.entries[key])
      if (!sanitized) continue
      entries[key] = sanitized
      order.push(key)
    }
    return pruneTuningMap(order, entries)
  } catch {
    return EMPTY_STORED_MAP
  }
}

function persistStoredTuningMap(tuningMap: StoredTuningMap): void {
  const storage = getBrowserLocalStorage()
  if (!storage) return
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(tuningMap))
  } catch {
    // Ignore storage quota or private-mode failures; in-memory state remains authoritative.
  }
}

function filterDisabledTools(
  disabledTools: readonly string[],
  availableToolNames?: ReadonlySet<string>,
): readonly string[] {
  const unique = Array.from(new Set(disabledTools))
  if (!availableToolNames) return unique
  return unique.filter((toolName) => availableToolNames.has(toolName))
}

function pruneTuningMap(
  order: readonly string[],
  entries: Readonly<Record<string, AgentSessionTuningState>>,
): StoredTuningMap {
  const trimmedOrder = order.slice(-MAX_STORED_SESSIONS)
  const trimmedEntries: Record<string, AgentSessionTuningState> = {}
  for (const key of trimmedOrder) {
    const entry = entries[key]
    if (entry !== undefined) trimmedEntries[key] = entry
  }
  return { order: trimmedOrder, entries: trimmedEntries }
}

function removeTuningEntry(previous: StoredTuningMap, key: string): StoredTuningMap {
  if (previous.entries[key] === undefined) return previous
  const remainingEntries: Record<string, AgentSessionTuningState> = { ...previous.entries }
  delete remainingEntries[key]
  return {
    order: previous.order.filter((existing) => existing !== key),
    entries: remainingEntries,
  }
}

/**
 * Resolve the effective model ID to send with `agent/submitMessage`.
 * Filters stale candidate IDs (e.g. a removed default like `openai/gpt-4.1`) against online
 * models so chats always route to an available model instead of failing server-side.
 *
 * @param params - Manual selection, session model, configured default, and online model list.
 * @returns Effective model ID, or `''` when no model is known at all.
 */
export function resolveEffectiveChatModelId(params: {
  readonly selectedModelId: string
  readonly sessionModelId?: string
  readonly defaultModel: string
  readonly models: readonly ControlPlaneLlmModelItem[]
}): string {
  const { selectedModelId, sessionModelId, defaultModel, models } = params
  if (models.length === 0) {
    return selectedModelId || sessionModelId || defaultModel
  }
  const onlineIds = new Set(models.map((item) => item.id))
  const candidates = [selectedModelId, sessionModelId ?? '', defaultModel]
  for (const candidate of candidates) {
    if (candidate.length > 0 && onlineIds.has(candidate)) return candidate
  }
  return models[0]?.id ?? ''
}

/**
 * Count how many tuning fields deviate from {@link DEFAULT_SESSION_TUNING}.
 *
 * @param tuning - Current session tuning state.
 * @param availableToolNames - Optional set of currently registered tool names to filter stale disables.
 * @returns Number of active overrides.
 */
export function countActiveTuningOverrides(
  tuning: AgentSessionTuningState,
  availableToolNames?: ReadonlySet<string>,
): number {
  let count = 0
  if (tuning.systemPrompt.trim().length > 0) count += 1
  if (tuning.reasoningEffort !== '') count += 1
  if (tuning.temperature !== null) count += 1
  if (tuning.maxOutputTokens !== null) count += 1
  if (tuning.maxSteps !== null) count += 1
  if (filterDisabledTools(tuning.disabledTools, availableToolNames).length > 0) count += 1
  if (!tuning.isMemoryEnabled) count += 1
  if (tuning.inboxMode !== DEFAULT_INBOX_MODE) count += 1
  if (tuning.approvalMode !== DEFAULT_APPROVAL_MODE) count += 1
  if (tuning.executionMode !== DEFAULT_EXECUTION_MODE) count += 1
  return count
}

/**
 * Build a concise Chinese summary badge string for active tuning overrides, or `null` when default.
 *
 * @param tuning - Current session tuning state.
 * @param availableToolNames - Optional set of registered tool names.
 * @returns Compact summary label for the composer bar, or `null` if unmodified.
 */
export function formatTuningSummaryLabel(
  tuning: AgentSessionTuningState,
  availableToolNames?: ReadonlySet<string>,
): string | null {
  const summaryParts: string[] = []
  if (tuning.executionMode === PLAN_EXECUTION_MODE) summaryParts.push(PLAN_MODE_SUMMARY_LABEL)
  if (tuning.approvalMode !== DEFAULT_APPROVAL_MODE) {
    summaryParts.push(APPROVAL_MODE_SUMMARY_LABELS[tuning.approvalMode])
  }
  if (tuning.systemPrompt.trim().length > 0) summaryParts.push(CUSTOM_PROMPT_SUMMARY_LABEL)
  if (tuning.reasoningEffort !== '') summaryParts.push(REASONING_LABELS[tuning.reasoningEffort])
  if (tuning.temperature !== null) {
    summaryParts.push(
      `${TEMPERATURE_SUMMARY_PREFIX}${tuning.temperature.toFixed(COMPACT_DECIMAL_PLACES)}`,
    )
  }
  if (tuning.maxOutputTokens !== null) {
    summaryParts.push(`${MAX_TOKENS_SUMMARY_PREFIX}${String(tuning.maxOutputTokens)}`)
  }
  if (tuning.maxSteps !== null) {
    summaryParts.push(`${String(tuning.maxSteps)}${MAX_STEPS_SUMMARY_SUFFIX}`)
  }
  const disabledCount = filterDisabledTools(tuning.disabledTools, availableToolNames).length
  if (disabledCount > 0) {
    summaryParts.push(
      `${DISABLED_TOOLS_SUMMARY_PREFIX}${String(disabledCount)}${DISABLED_TOOLS_SUMMARY_SUFFIX}`,
    )
  }
  if (!tuning.isMemoryEnabled) summaryParts.push(MEMORY_OFF_LABEL)
  if (tuning.inboxMode === STEER_INBOX_MODE) summaryParts.push(STEER_LABEL)
  return summaryParts.length > 0 ? summaryParts.join(SUMMARY_SEPARATOR) : null
}

/**
 * Build the sparse RPC tuning payload containing only non-default overrides so existing
 * default `agent/submitMessage` payloads remain minimal and backward-compatible.
 *
 * @param tuning - Current session tuning state.
 * @param availableToolNames - Optional set of registered tool names.
 * @returns Sparse object ready to spread into `agent/submitMessage`.
 */
export function buildSubmitTuningPayload(
  tuning: AgentSessionTuningState,
  availableToolNames?: ReadonlySet<string>,
): SubmitMessageTuningPayload {
  const trimmedPrompt = tuning.systemPrompt.trim()
  const activeDisabledTools = filterDisabledTools(tuning.disabledTools, availableToolNames)
  return {
    ...(trimmedPrompt.length > 0 ? { systemPrompt: trimmedPrompt } : {}),
    ...(tuning.temperature !== null ? { temperature: tuning.temperature } : {}),
    ...(tuning.maxOutputTokens !== null ? { maxOutputTokens: tuning.maxOutputTokens } : {}),
    ...(tuning.reasoningEffort !== '' ? { reasoningEffort: tuning.reasoningEffort } : {}),
    ...(tuning.maxSteps !== null ? { maxSteps: tuning.maxSteps } : {}),
    ...(activeDisabledTools.length > 0 ? { disabledTools: activeDisabledTools } : {}),
    ...(!tuning.isMemoryEnabled ? { isMemoryEnabled: false } : {}),
    ...(tuning.inboxMode === STEER_INBOX_MODE ? { inboxMode: STEER_INBOX_MODE } : {}),
    ...(tuning.approvalMode !== DEFAULT_APPROVAL_MODE ? { approvalMode: tuning.approvalMode } : {}),
    ...(tuning.executionMode !== DEFAULT_EXECUTION_MODE
      ? { executionMode: tuning.executionMode }
      : {}),
  }
}

/**
 * Flip between standard execution mode and read-only plan mode.
 *
 * @param currentMode - Active session execution mode.
 * @returns The opposite execution mode.
 */
export function toggleSessionExecutionMode(
  currentMode: ControlPlaneExecutionMode,
): ControlPlaneExecutionMode {
  return currentMode === PLAN_EXECUTION_MODE ? DEFAULT_EXECUTION_MODE : PLAN_EXECUTION_MODE
}

/**
 * Create the standard composer tuning change callbacks backed by a session tuning updater.
 *
 * @param updateTuning - Session tuning updater from the conversation controller.
 * @returns Callback handlers for reasoning effort, inbox, approval, and execution modes.
 */
export function buildTuningComposerCallbacks(
  updateTuning: (updater: (current: AgentSessionTuningState) => AgentSessionTuningState) => void,
): TuningComposerCallbacks {
  return {
    onChangeReasoningEffort: (nextEffort) =>
      updateTuning((current) => ({ ...current, reasoningEffort: nextEffort })),
    onChangeInboxMode: (nextMode) =>
      updateTuning((current) => ({ ...current, inboxMode: nextMode })),
    onChangeApprovalMode: (nextMode) =>
      updateTuning((current) => ({ ...current, approvalMode: nextMode })),
    onChangeExecutionMode: (nextMode) =>
      updateTuning((current) => ({ ...current, executionMode: nextMode })),
    onTogglePlanMode: () =>
      updateTuning((current) => ({
        ...current,
        executionMode: toggleSessionExecutionMode(current.executionMode),
      })),
  }
}

/**
 * Build a {@link StudioSelectOptionItem} for an LLM model with optional source description
 * and capability badge metadata.
 *
 * @param model - Registered LLM model item.
 * @param label - Formatted option label for the target selector.
 * @param shouldIncludeDescription - Whether to include provider/source description below the label.
 * @returns Select option item ready for {@link StudioSelect}.
 */
export function buildModelSelectOption(
  model: ControlPlaneLlmModelItem,
  label: string,
  shouldIncludeDescription = true,
): StudioSelectOptionItem {
  const capabilityBadge = formatModelCapabilityBadge(model)
  return {
    value: model.id,
    label,
    ...(shouldIncludeDescription
      ? { description: model.sourceDisplayName ?? model.providerId }
      : {}),
    ...(capabilityBadge.length > 0 ? { badge: capabilityBadge } : {}),
  }
}

function formatContextWindow(contextWindow: number): string {
  if (contextWindow >= MILLION_BINARY) {
    const millions =
      Math.round((contextWindow / MILLION_BINARY) * CONTEXT_WINDOW_DECIMAL_SCALE) /
      CONTEXT_WINDOW_DECIMAL_SCALE
    return `${String(millions)}${MILLION_SUFFIX}`
  }
  if (contextWindow >= THOUSAND_BINARY) {
    return `${String(Math.round(contextWindow / THOUSAND_BINARY))}${THOUSAND_UPPER_SUFFIX}`
  }
  return String(contextWindow)
}

/**
 * Format model capability metadata (context window, reasoning, vision) for selector badges.
 *
 * @param model - Registered LLM model item.
 * @returns Combined compact capability badge string (may be empty).
 */
export function formatModelCapabilityBadge(model: ControlPlaneLlmModelItem): string {
  const badges: string[] = []
  if (typeof model.contextWindow === 'number' && model.contextWindow > 0) {
    badges.push(formatContextWindow(model.contextWindow))
  }
  if (model.supportsReasoning) badges.push(THINKING_BADGE_LABEL)
  if (model.supportsVision) badges.push(VISION_BADGE_LABEL)
  return badges.join(CAPABILITY_BADGE_SEPARATOR)
}

/**
 * Sum all mutually exclusive token usage buckets on a session summary.
 *
 * @param usage - Optional session token usage object.
 * @returns Total tokens consumed across input, cache, output, and reasoning buckets.
 */
export function sumTokenUsage(usage: ControlPlaneTokenUsage | undefined): number {
  if (!usage) return 0
  return usage.uncachedInput + usage.cacheRead + usage.cacheWrite + usage.output + usage.reasoning
}

/**
 * Format a total token count compactly for session rail metadata (e.g. `1.2k`, `3.4M`).
 *
 * @param total - Non-negative token count.
 * @returns Compact formatted token count string.
 */
export function formatCompactTokenCount(total: number): string {
  if (total >= MILLION) {
    return `${(total / MILLION).toFixed(COMPACT_DECIMAL_PLACES)}${MILLION_SUFFIX}`
  }
  if (total >= THOUSAND) {
    return `${(total / THOUSAND).toFixed(COMPACT_DECIMAL_PLACES)}${THOUSAND_LOWER_SUFFIX}`
  }
  return String(total)
}

/**
 * Manage per-session tuning overrides in React state synced with `localStorage`,
 * capped to the 24 most recent sessions and migrating draft tuning on first turn creation.
 */
export function useSessionTuningMap() {
  const [storedMap, setStoredMap] = useState<StoredTuningMap>(() => loadStoredTuningMap())

  const commitMap = useCallback((updater: (previous: StoredTuningMap) => StoredTuningMap): void => {
    setStoredMap((previous) => {
      const next = updater(previous)
      persistStoredTuningMap(next)
      return next
    })
  }, [])

  const getTuning = useCallback(
    (sessionId: string | null): AgentSessionTuningState => {
      const key = resolveTuningSessionKey(sessionId)
      return storedMap.entries[key] ?? DEFAULT_SESSION_TUNING
    },
    [storedMap.entries],
  )

  const updateTuning = useCallback(
    (
      sessionId: string | null,
      updater: (current: AgentSessionTuningState) => AgentSessionTuningState,
    ): void => {
      const key = resolveTuningSessionKey(sessionId)
      commitMap((previous) => {
        const current = previous.entries[key] ?? DEFAULT_SESSION_TUNING
        const nextTuning = updater(current)
        if (countActiveTuningOverrides(nextTuning) === 0) {
          return removeTuningEntry(previous, key)
        }
        const nextOrder = [...previous.order.filter((existing) => existing !== key), key]
        return pruneTuningMap(nextOrder, { ...previous.entries, [key]: nextTuning })
      })
    },
    [commitMap],
  )

  const resetTuning = useCallback(
    (sessionId: string | null): void => {
      const key = resolveTuningSessionKey(sessionId)
      commitMap((previous) => removeTuningEntry(previous, key))
    },
    [commitMap],
  )

  const migrateDraftTuning = useCallback(
    (newSessionId: string): void => {
      commitMap((previous) => {
        const draftTuning = previous.entries[DRAFT_TUNING_SESSION_KEY]
        if (!draftTuning) return previous
        const nextEntries: Record<string, AgentSessionTuningState> = { ...previous.entries }
        delete nextEntries[DRAFT_TUNING_SESSION_KEY]
        if (nextEntries[newSessionId] === undefined) {
          nextEntries[newSessionId] = draftTuning
        }
        const filteredOrder = previous.order.filter(
          (key) => key !== DRAFT_TUNING_SESSION_KEY && key !== newSessionId,
        )
        return pruneTuningMap([...filteredOrder, newSessionId], nextEntries)
      })
    },
    [commitMap],
  )

  return { getTuning, updateTuning, resetTuning, migrateDraftTuning }
}
