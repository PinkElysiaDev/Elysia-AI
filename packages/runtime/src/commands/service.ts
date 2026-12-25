import {
  type Awaitable,
  type ConfigService,
  type Context,
  type Disposable,
  ElysiaError,
  ErrorDomain,
  isPlainRecord,
  type PermissionTierAlias,
  type RuntimeConfig,
  Service,
  SessionUserError,
} from '@elysia-ai/kernel'
import {
  type Bot,
  type ChannelTarget,
  type Element,
  ElementType,
  type Fragment,
  h,
  type InteractionEvent,
  InteractionKind,
  LoginStatus,
  type ProtocolService,
} from '@elysia-ai/protocol'
import { z } from 'zod'
import type { FilterEvalInput } from '../filters/ast.ts'
import { type FilterService, getScopedPluginId } from '../filters/service.ts'
import type { I18nService } from '../i18n/service.ts'
import type { IdentityService, Principal } from '../identity/service.ts'
import {
  PermissionErrorCode,
  type PermissionLevelDef,
  type PermissionScope,
  type PermissionService,
} from '../permissions/service.ts'
import {
  handled,
  MiddlewareOrder,
  type RuntimeService,
  resolveEventIdentityPlatform,
} from '../runtime/service.ts'
import type { InboundSession } from '../runtime/session.ts'
import { registerAdminOpsCommands } from './admin-ops.ts'
import { formatCommandUsage, parseCommandArgs, resolveCommandArgs } from './args.ts'
import {
  type CommandToken,
  RUNTIME_COMMAND_INVALID_ARGS_CODE,
  tokenizeCommandElements,
} from './tokenizer.ts'

const COMMANDS_SERVICE_KEY = 'commands' as const
const COMMANDS_LOGGER_SCOPE = 'commands'
const COMMANDS_EFFECT_LABEL = 'commands:lifecycle'
const REGISTRY_CHANGE_EFFECT_LABEL = 'commands:onRegistryChange'
const INVOCATION_SIGNAL_EFFECT_LABEL = 'commands:invocation-signal'
const PROTOCOL_INTERACTION_EVENT = 'protocol/interaction' as const
const DEFAULT_OWNER_PLUGIN_ID = 'unknown'
const AT_ELEMENT_USER_TYPE = 'user'
const LEVEL_ID_BLOCKED = 'blocked'
const LEVEL_ID_MEMBER = 'member'
const LEVEL_ID_GUEST = 'guest'
const DEFAULT_COMMAND_PREFIX = '/'
const DEFAULT_FUZZY_MAX_DISTANCE = 2
const MIN_FUZZY_DISTANCE = 1
const MAX_FUZZY_DISTANCE = 3
const MIN_FUZZY_SIMILARITY = 0.6
const MAX_FUZZY_SUGGESTIONS = 3
const DEFAULT_SLASH_GUEST_RANK = 0
const TOOL_NAME_PREFIX = 'cmd__'
const MAX_TOOL_NAME_LENGTH = 128
const VALID_TOOL_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*$/
const NON_ALNUM_PATTERN = /[^a-zA-Z0-9]+/g
const EDGE_UNDERSCORE_PATTERN = /^_+|_+$/g
const WHITESPACE_SPLIT_PATTERN = /\s+/
const OPENING_QUOTE_PATTERN = /["'\u201c\u2018]/
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_CONFLICT = 409

const BUILTIN_I18N_ZH: Readonly<Record<string, unknown>> = Object.freeze({
  runtime: {
    internalError: '处理消息时发生内部错误，请稍后再试。',
    command: {
      notFound: '未找到指令：{commandName}',
      invalidArgs: '参数错误：{errors}\n{usage}',
      unclosedQuote: '参数中存在未闭合的引号 {quote}（位置 {offset}），请补全引号后重试。',
      promptCancelled: '已取消本次指令操作。',
      fuzzySuggestion: '未找到指令 {input}，你是不是想输入：{suggestions}',
      helpEmpty: '当前没有可用的指令。',
      helpHeader: '可用指令列表：',
      statusSummary:
        '运行状态：在线 Bot {onlineBots}/{totalBots}，已注册指令 {commands} 个，暴露工具 {tools} 个。',
    },
  },
  perm: {
    denied: '权限不足，无法执行该操作。',
  },
})

const BUILTIN_I18N_EN: Readonly<Record<string, unknown>> = Object.freeze({
  runtime: {
    internalError: 'An internal error occurred while processing your message.',
    command: {
      notFound: 'Unknown command: {commandName}',
      invalidArgs: 'Invalid arguments: {errors}\n{usage}',
      unclosedQuote: 'Unclosed quote {quote} at offset {offset}. Please close the quote and retry.',
      promptCancelled: 'Command cancelled.',
      fuzzySuggestion: 'Unknown command {input}. Did you mean: {suggestions}',
      helpEmpty: 'No commands are available.',
      helpHeader: 'Available commands:',
      statusSummary:
        'Status: {onlineBots}/{totalBots} bots online, {commands} commands registered, {tools} tools exposed.',
    },
  },
  perm: {
    denied: 'Permission denied.',
  },
})

/** Risk level classification shared with Agent tool approval policies. */
export const ToolRiskLevel = {
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  CRITICAL: 'critical',
} as const

/** Union of valid {@link ToolRiskLevel} string values. */
export type ToolRiskLevel = (typeof ToolRiskLevel)[keyof typeof ToolRiskLevel]

/** Execution origin identifying how a command handler was invoked. */
export const InvocationSource = {
  COMMAND: 'command',
  SLASH: 'slash',
  TOOL: 'tool',
} as const

/** Union of valid {@link InvocationSource} string values. */
export type InvocationSource = (typeof InvocationSource)[keyof typeof InvocationSource]

/** Canonical error codes emitted by {@link CommandServiceImpl}. */
export const CommandErrorCode = {
  NOT_FOUND: 'RUNTIME_COMMAND_NOT_FOUND',
  INVALID_ARGS: RUNTIME_COMMAND_INVALID_ARGS_CODE,
  INVALID_SPEC: 'RUNTIME_COMMAND_INVALID_SPEC',
  CONFLICT: 'RUNTIME_COMMAND_CONFLICT',
} as const

/** Union of all canonical {@link CommandErrorCode} string values. */
export type CommandErrorCode = (typeof CommandErrorCode)[keyof typeof CommandErrorCode]

/** Unified handler execution context passed to both human chat and Agent Tool invocations. */
export interface CommandInvocationContext<TArgs> {
  readonly source: InvocationSource
  readonly commandName: string
  readonly args: TArgs
  readonly target: ChannelTarget
  readonly principal: Principal
  readonly locale: string
  readonly signal: AbortSignal
  /** Present for human chat (`command`/`slash`); strictly `null` when invoked as an Agent Tool. */
  readonly session: InboundSession | null
  /** Render a localized plain-text message using `invocation.locale`. */
  t(key: string, params?: Readonly<Record<string, unknown>>): string
  /** Render a localized rich-message element list using `invocation.locale`. */
  render(key: string, params?: Readonly<Record<string, unknown>>): readonly Element[]
}

/** Structured or rich output returned by a {@link CommandSpec.handler}. */
export type CommandHandlerOutput = Fragment | Record<string, unknown> | undefined

/** Declarative specification accepted by {@link CommandService.register}. */
export interface CommandSpec<TSchema extends z.ZodObject = z.ZodObject> {
  /** Canonical space-delimited command path (e.g. `'group ban'`). */
  readonly name: string
  /** Optional trigger aliases (e.g. `['禁言']`). */
  readonly aliases?: readonly string[]
  /** Human-readable command description or i18n key. */
  readonly description: string
  /** Synchronous Zod v4 object schema driving chat parsing, `/help`, and Agent Tool export. */
  readonly args?: TSchema
  /** Semantic permission capabilities required to execute this command. */
  readonly requiredCapabilities?: readonly string[]
  /** Recommended default tier registered on `ctx.permissions` when specified. */
  readonly defaultTier?: PermissionTierAlias
  /** Optional custom usage line overriding auto-generated usage help. */
  readonly usage?: string
  /** Hide command from `/help` and fuzzy typo suggestions. */
  readonly hidden?: boolean
  /** Mark command for synchronization to platform native slash command APIs. */
  readonly nativeSlash?: boolean
  /** Explicitly opt in to exposing this command to the Agent tool bridge (defaults to `false`). */
  readonly exposeAsTool?: boolean
  /** Custom tool identifier; defaults to `cmd__<normalized_name>`. */
  readonly toolName?: string
  /** Tool description required when `exposeAsTool === true`. */
  readonly toolDescription?: string
  /** Risk classification for Agent tool approval gates (defaults to `'low'`). */
  readonly riskLevel?: ToolRiskLevel
  /** Unified command handler returning a rich fragment, structured record, or void. */
  readonly handler: (
    ctx: CommandInvocationContext<z.infer<TSchema>>,
  ) => Awaitable<void> | Awaitable<CommandHandlerOutput>
}

/** Metadata descriptor exposed for commands opting into `exposeAsTool: true`. */
export interface ExposedCommandToolDescriptor {
  readonly commandName: string
  readonly toolName: string
  readonly description: string
  readonly argsSchema: z.ZodObject
  readonly requiredCapabilities: readonly string[]
  readonly riskLevel: ToolRiskLevel
  readonly ownerPluginId: string
}

/** Registry lifecycle notification emitted when commands are registered or unloaded. */
export interface CommandRegistryChangeEvent {
  readonly kind: 'registered' | 'unregistered'
  readonly commandName: string
  readonly exposedTool: ExposedCommandToolDescriptor | null
}

/** Structured invocation payload accepted by {@link CommandService.invokeProgrammatic}. */
export interface ProgrammaticInvokeInput {
  readonly commandName: string
  readonly rawArgs: Record<string, unknown>
  readonly target: ChannelTarget
  readonly principal: Principal
  readonly locale?: string
  readonly signal?: AbortSignal
  readonly source?: InvocationSource
}

/** Structured outcome returned by {@link CommandService.invokeProgrammatic}. */
export interface ProgrammaticInvokeResult {
  readonly ok: boolean
  readonly output: Fragment | Record<string, unknown> | null
  readonly text: string
  readonly errorCode?: string
}

/** Command resolution match returned by {@link CommandService.resolve}. */
export interface ResolvedCommandMatch {
  readonly commandName: string
  readonly rawTokens: readonly CommandToken[]
}

/** Summary entry returned by {@link CommandService.list}. */
export interface CommandListItem {
  readonly name: string
  readonly aliases: readonly string[]
  readonly description: string
  readonly exposeAsTool: boolean
  readonly requiredCapabilities: readonly string[]
}

/** Descriptor payload passed to platform bots supporting native slash command sync. */
export interface NativeSlashDescriptor {
  readonly name: string
  readonly description: string
  readonly argsSchema?: z.ZodObject
}

/** Options accepted by {@link CommandService.syncNativeCommands}. */
export interface SyncNativeCommandsOptions {
  readonly platform?: string
  readonly botId?: string
  readonly signal?: AbortSignal
}

/** Result summary returned by {@link CommandService.syncNativeCommands}. */
export interface SyncNativeCommandsResult {
  readonly syncedBots: number
  readonly skippedBots: number
}

/** Optional configuration overrides accepted by {@link CommandServiceImpl}. */
export interface CommandServiceOptions {
  readonly promptTimeoutMs?: number
  readonly fuzzySuggestEnabled?: boolean
  readonly fuzzySuggestMaxDistance?: number
  readonly directNeedsPrefix?: boolean
}

/** Authoritative contract for the `ctx.commands` unified command & Tool-bridge service. */
export interface CommandService extends Service {
  /** Register a command bound to caller `ctx.effect` and `ctx.filters`. */
  register<TSchema extends z.ZodObject = z.ZodObject>(spec: CommandSpec<TSchema>): Disposable
  /** Resolve an element stream against the command Trie with longest-prefix matching. */
  resolve(
    elements: readonly Element[],
    options?: { readonly prefixes?: readonly string[]; readonly isDirect?: boolean },
  ): ResolvedCommandMatch | null
  /** Execute a matched command inside an inbound session (handling prompts and permissions). */
  execute(session: InboundSession, input?: readonly Element[]): Promise<Fragment | null>
  /** Invoke a registered command programmatically (e.g. from Agent Tool bridge or WebUI). */
  invokeProgrammatic(input: ProgrammaticInvokeInput): Promise<ProgrammaticInvokeResult>
  /** Return a shallow readonly snapshot of all commands exposed as Agent tools. */
  listExposedTools(): readonly ExposedCommandToolDescriptor[]
  /** Subscribe to command registration/unregistration notifications bound to caller `ctx.effect`. */
  onRegistryChange(listener: (event: CommandRegistryChangeEvent) => void): Disposable
  /** Synchronize commands marked `nativeSlash: true` to capable platform bots. */
  syncNativeCommands(options?: SyncNativeCommandsOptions): Promise<SyncNativeCommandsResult>
  /** List registered commands optionally filtered by visibility and session scope. */
  list(filter?: {
    readonly includeHidden?: boolean
    readonly session?: InboundSession
  }): readonly CommandListItem[]
}

interface ExtendedCommandRuntimeConfig extends RuntimeConfig {
  readonly directNeedsPrefix?: boolean
  readonly fuzzySuggest?: {
    readonly enabled?: boolean
    readonly maxDistance?: number
  }
}

interface CommandDependencyServices {
  readonly config: ConfigService
  readonly runtime: RuntimeService
  readonly permissions: PermissionService
  readonly filters: FilterService
  readonly i18n: I18nService
  readonly protocol: ProtocolService
  readonly identity: IdentityService
}

interface RegisteredCommand {
  readonly id: symbol
  readonly name: string
  readonly segments: readonly string[]
  readonly aliases: readonly string[]
  readonly triggerPaths: readonly (readonly string[])[]
  readonly description: string
  readonly args?: z.ZodObject
  readonly requiredCapabilities: readonly string[]
  readonly usage?: string
  readonly isHidden: boolean
  readonly isNativeSlash: boolean
  readonly exposedTool: ExposedCommandToolDescriptor | null
  readonly ownerCtx: Context
  readonly handler: (
    ctx: CommandInvocationContext<Record<string, unknown>>,
  ) => Awaitable<void> | Awaitable<CommandHandlerOutput>
}

interface CommandTrieNode {
  readonly children: Map<string, CommandTrieNode>
  entry: RegisteredCommand | null
}

interface BotWithSlashSync extends Bot {
  syncSlashCommands?(
    commands: readonly NativeSlashDescriptor[],
    signal?: AbortSignal,
  ): Promise<void> | void
}

function createTrieNode(): CommandTrieNode {
  return { children: new Map(), entry: null }
}

function normalizeCommandSegments(rawPath: string): readonly string[] {
  return rawPath
    .trim()
    .toLowerCase()
    .split(WHITESPACE_SPLIT_PATTERN)
    .filter((segment) => segment.length > 0)
}

function deriveOwnerPluginId(ctx: Context): string {
  const scopedPluginId = getScopedPluginId(ctx)
  if (scopedPluginId !== undefined && scopedPluginId.length > 0) return scopedPluginId
  const fiberName = ctx.fiber?.name
  return typeof fiberName === 'string' && fiberName.trim().length > 0
    ? fiberName
    : DEFAULT_OWNER_PLUGIN_ID
}

function deriveDefaultToolName(normalizedName: string): string {
  const slug = normalizedName.replace(NON_ALNUM_PATTERN, '_').replace(EDGE_UNDERSCORE_PATTERN, '')
  return slug.length > 0 ? `${TOOL_NAME_PREFIX}${slug}` : ''
}

function createCommandError(
  code: CommandErrorCode,
  message: string,
  httpStatus: number,
  details?: Readonly<Record<string, unknown>>,
): ElysiaError {
  return new ElysiaError({
    code,
    domain: ErrorDomain.RUNTIME,
    message,
    httpStatus,
    details,
  })
}

function buildPermissionScope(target: ChannelTarget): PermissionScope {
  return {
    platform: target.platform,
    guildId: target.guildId ?? null,
    channelId: target.channelId,
  }
}

function assertJsonSchemaExportable(argsSchema: z.ZodObject, normalizedName: string): void {
  try {
    z.toJSONSchema(argsSchema)
  } catch (error: unknown) {
    throw createCommandError(
      CommandErrorCode.INVALID_SPEC,
      `Command "${normalizedName}" args schema cannot be exported to JSON Schema`,
      HTTP_STATUS_BAD_REQUEST,
      {
        commandName: normalizedName,
        cause: error instanceof Error ? error.message : String(error),
      },
    )
  }
}

function validateAndBuildExposedTool(
  spec: CommandSpec,
  normalizedName: string,
  requiredCapabilities: readonly string[],
  ownerPluginId: string,
): ExposedCommandToolDescriptor | null {
  if (spec.exposeAsTool !== true) return null

  const description = spec.toolDescription?.trim() ?? ''
  if (description.length === 0) {
    throw createCommandError(
      CommandErrorCode.INVALID_SPEC,
      `Command "${normalizedName}" has exposeAsTool=true and requires a non-empty toolDescription`,
      HTTP_STATUS_BAD_REQUEST,
      { commandName: normalizedName },
    )
  }

  const toolName = spec.toolName?.trim() || deriveDefaultToolName(normalizedName)
  if (toolName.length > MAX_TOOL_NAME_LENGTH || !VALID_TOOL_NAME_PATTERN.test(toolName)) {
    throw createCommandError(
      CommandErrorCode.INVALID_SPEC,
      `Invalid exposed toolName "${toolName}" for command "${normalizedName}"`,
      HTTP_STATUS_BAD_REQUEST,
      { commandName: normalizedName, toolName },
    )
  }

  const argsSchema = spec.args ?? z.object({})
  assertJsonSchemaExportable(argsSchema, normalizedName)

  return Object.freeze({
    commandName: normalizedName,
    toolName,
    description,
    argsSchema,
    /* check-capabilities: dynamic */
    requiredCapabilities,
    riskLevel: spec.riskLevel ?? ToolRiskLevel.LOW,
    ownerPluginId,
  })
}

function isSelfAtElement(element: Element, selfBotId: string | undefined): boolean {
  if (selfBotId === undefined || element.type !== ElementType.AT) return false
  const attrs = element.attrs as { readonly id?: string; readonly type?: string }
  return attrs.id === selfBotId && (attrs.type === undefined || attrs.type === AT_ELEMENT_USER_TYPE)
}

function stripLeadingSelfMentions(
  elements: readonly Element[],
  selfBotId: string | undefined,
): readonly Element[] {
  let cursor = 0
  while (cursor < elements.length) {
    const element = elements[cursor]
    if (element === undefined) break
    if (isSelfAtElement(element, selfBotId)) {
      cursor += 1
      continue
    }
    if (element.type === ElementType.TEXT) {
      const content = String((element.attrs as { readonly content?: string }).content ?? '')
      if (content.trim().length === 0) {
        cursor += 1
        continue
      }
    }
    break
  }
  return elements.slice(cursor)
}

function stripCommandPrefixFromElements(
  elements: readonly Element[],
  prefixes: readonly string[],
  isDirect: boolean,
  isDirectNeedsPrefix: boolean,
  selfBotId?: string,
): { readonly elements: readonly Element[]; readonly matchedPrefix: string | null } | null {
  const cleaned = stripLeadingSelfMentions(elements, selfBotId)
  const first = cleaned[0]
  if (first === undefined || first.type !== ElementType.TEXT) return null

  const rawFirstText = String(
    (first.attrs as { readonly content?: string }).content ?? '',
  ).trimStart()
  if (rawFirstText.length === 0) return null

  const sortedPrefixes = [...prefixes]
    .filter((prefix) => prefix.length > 0)
    .sort((a, b) => b.length - a.length)

  for (const prefix of sortedPrefixes) {
    if (!rawFirstText.startsWith(prefix)) continue
    const remainder = rawFirstText.slice(prefix.length)
    const nextElements: Element[] =
      remainder.length > 0 ? [h.text(remainder), ...cleaned.slice(1)] : [...cleaned.slice(1)]
    return { elements: nextElements, matchedPrefix: prefix }
  }

  if (isDirect && !isDirectNeedsPrefix) {
    return { elements: [h.text(rawFirstText), ...cleaned.slice(1)], matchedPrefix: null }
  }
  return null
}

function extractLeadingUnquotedCommandWord(elements: readonly Element[]): string | null {
  for (const element of elements) {
    if (element.type !== ElementType.TEXT) return null
    const trimmed = String(
      (element.attrs as { readonly content?: string }).content ?? '',
    ).trimStart()
    if (trimmed.length === 0) continue
    const firstWord = trimmed.split(WHITESPACE_SPLIT_PATTERN)[0] ?? ''
    if (firstWord.length === 0 || OPENING_QUOTE_PATTERN.test(firstWord)) return null
    return firstWord.toLowerCase()
  }
  return null
}

function computeDamerauLevenshtein(
  source: string,
  target: string,
  maxDistance = Number.POSITIVE_INFINITY,
): number {
  const lenA = source.length
  const lenB = target.length
  if (Math.abs(lenA - lenB) > maxDistance) return maxDistance + 1
  if (lenA === 0) return lenB
  if (lenB === 0) return lenA

  const matrix: number[][] = Array.from({ length: lenA + 1 }, () =>
    Array.from({ length: lenB + 1 }, () => 0),
  )
  for (let i = 0; i <= lenA; i += 1) {
    const row = matrix[i]
    if (row !== undefined) row[0] = i
  }
  for (let j = 0; j <= lenB; j += 1) {
    const firstRow = matrix[0]
    if (firstRow !== undefined) firstRow[j] = j
  }

  for (let i = 1; i <= lenA; i += 1) {
    const prevRow = matrix[i - 1] as number[]
    const currRow = matrix[i] as number[]
    let rowMin = currRow[0] ?? i
    for (let j = 1; j <= lenB; j += 1) {
      const cost = source[i - 1] === target[j - 1] ? 0 : 1
      let best = Math.min(
        (prevRow[j] ?? 0) + 1,
        (currRow[j - 1] ?? 0) + 1,
        (prevRow[j - 1] ?? 0) + cost,
      )
      if (i > 1 && j > 1 && source[i - 1] === target[j - 2] && source[i - 2] === target[j - 1]) {
        const prevPrevRow = matrix[i - 2] as number[]
        best = Math.min(best, (prevPrevRow[j - 2] ?? 0) + 1)
      }
      currRow[j] = best
      if (best < rowMin) rowMin = best
    }
    // For OSA distance, rowMin > maxDistance implies every cell in later rows also exceeds maxDistance.
    if (rowMin > maxDistance) return maxDistance + 1
  }
  return (matrix[lenA] as number[])[lenB] ?? Math.max(lenA, lenB)
}

function isElementRecord(value: unknown): value is Element {
  return isPlainRecord(value) && typeof value.type === 'string' && isPlainRecord(value.attrs)
}

function projectHandlerOutputToFragment(raw: CommandHandlerOutput | undefined): Fragment | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw)) return raw as readonly Element[]
  if (isElementRecord(raw)) return raw
  return JSON.stringify(raw)
}

function projectHandlerOutputToText(raw: CommandHandlerOutput | undefined): {
  readonly output: Fragment | Record<string, unknown> | null
  readonly text: string
} {
  if (raw === undefined || raw === null) return { output: null, text: '' }
  if (typeof raw === 'string') return { output: raw, text: raw }
  if (Array.isArray(raw)) {
    return { output: raw as readonly Element[], text: h.toPlainText(raw as readonly Element[]) }
  }
  if (isElementRecord(raw)) {
    return { output: raw, text: h.toPlainText(raw) }
  }
  return { output: raw as Record<string, unknown>, text: JSON.stringify(raw) }
}

function resolveFuzzyMaxDistance(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_FUZZY_MAX_DISTANCE
  return Math.min(Math.max(MIN_FUZZY_DISTANCE, Math.trunc(raw)), MAX_FUZZY_DISTANCE)
}

function resolveSlashGuestRank(levels: readonly PermissionLevelDef[]): number {
  const guest = levels.find((lvl) => lvl.tierAlias === LEVEL_ID_GUEST || lvl.id === LEVEL_ID_GUEST)
  return guest?.rank ?? DEFAULT_SLASH_GUEST_RANK
}

function resolveLevelIdForRank(rank: number, levels: readonly PermissionLevelDef[]): string {
  const sorted = [...levels].sort((left, right) => left.rank - right.rank)
  const exact = sorted.find((lvl) => lvl.rank === rank)
  if (exact !== undefined) return exact.id

  let matchedId = rank <= 0 ? LEVEL_ID_BLOCKED : LEVEL_ID_MEMBER
  for (const lvl of sorted) {
    if (lvl.rank <= rank) matchedId = lvl.id
  }
  return matchedId
}

/**
 * Authoritative L2 unified command service (`ctx.commands`) managing subcommand Trie
 * routing, Element-aware Zod parsing, interactive prompting, Levenshtein fuzzy
 * suggestions, and native Command-to-Agent Tool bridging.
 */
export class CommandServiceImpl extends Service implements CommandService {
  /** Authoritative Cordis service key mounted at `ctx.commands`. */
  static readonly provide = COMMANDS_SERVICE_KEY
  /** Required peer services injected before `CommandServiceImpl` initializes. */
  static readonly inject = [
    'config',
    'runtime',
    'permissions',
    'filters',
    'i18n',
    'protocol',
    'identity',
  ] as const

  private readonly serviceCtx: Context
  private readonly options: CommandServiceOptions
  private readonly trieRoot: CommandTrieNode = createTrieNode()
  private readonly commandsByName = new Map<string, RegisteredCommand>()
  private readonly exposedToolNames = new Map<string, string>()
  private readonly registryListeners = new Set<(event: CommandRegistryChangeEvent) => void>()

  /**
   * Construct a {@link CommandServiceImpl} bound to the owning Cordis {@link Context}.
   *
   * @param ctx - Owning service context.
   * @param options - Optional prompting and fuzzy-suggestion overrides.
   */
  constructor(ctx: Context, options: CommandServiceOptions = {}) {
    super(ctx, CommandServiceImpl.provide)
    this.serviceCtx = ctx
    this.options = options
  }

  /**
   * Mount built-in i18n messages, command/fallback middlewares, native slash interaction
   * handling, and core `/help`, `/status`, `/bind`, `/unbind`, `/claim`, `/unclaim` commands.
   */
  async [Service.init](): Promise<void> {
    this.serviceCtx.effect(() => {
      const deps = this.getDeps()
      const disposers: Disposable[] = [
        deps.i18n.define('zh-CN', BUILTIN_I18N_ZH),
        deps.i18n.define('en', BUILTIN_I18N_EN),
        ...this.mountCommandMiddlewares(deps.runtime),
        this.mountSlashInteractionListener(),
        ...this.registerBuiltInCommands(),
        registerAdminOpsCommands({
          commands: this,
          identity: deps.identity,
          runtime: deps.runtime,
          permissions: deps.permissions,
          filters: deps.filters,
          i18n: deps.i18n,
        }),
      ]

      return () => {
        for (const dispose of disposers.reverse()) {
          dispose()
        }
        this.trieRoot.children.clear()
        this.trieRoot.entry = null
        this.commandsByName.clear()
        this.exposedToolNames.clear()
        this.registryListeners.clear()
      }
    }, COMMANDS_EFFECT_LABEL)
  }

  /** @inheritdoc */
  register<TSchema extends z.ZodObject = z.ZodObject>(spec: CommandSpec<TSchema>): Disposable {
    const callerCtx = this.ctx
    const entry = this.buildValidatedCommandEntry(spec, callerCtx)
    const capDisposers: Disposable[] = []

    const disposeEffect = callerCtx.effect(() => {
      this.assertNoCommandConflict(entry)
      this.insertCommandIntoRegistry(entry)
      if (spec.defaultTier !== undefined) {
        this.registerDeclaredCapabilities(entry, spec.defaultTier, capDisposers)
      }
      this.notifyRegistryChange({
        kind: 'registered',
        commandName: entry.name,
        exposedTool: entry.exposedTool,
      })

      return () => {
        for (const disposeCap of capDisposers.splice(0)) {
          disposeCap()
        }
        this.removeCommandFromRegistry(entry)
        this.notifyRegistryChange({
          kind: 'unregistered',
          commandName: entry.name,
          exposedTool: entry.exposedTool,
        })
      }
    }, `commands.register(${entry.name})`)

    return () => {
      disposeEffect()
    }
  }

  /** @inheritdoc */
  resolve(
    elements: readonly Element[],
    options?: { readonly prefixes?: readonly string[]; readonly isDirect?: boolean },
  ): ResolvedCommandMatch | null {
    const matched = this.resolveEntryFromElements(
      elements,
      options?.prefixes ?? this.getCommandPrefixes(),
      options?.isDirect === true,
    )
    if (matched === null) return null
    return { commandName: matched.entry.name, rawTokens: matched.rawTokens }
  }

  /** @inheritdoc */
  async execute(session: InboundSession, input?: readonly Element[]): Promise<Fragment | null> {
    const { response } = await this.executeMatched(session, input)
    return response
  }

  private async invokeMatchedCommand(
    entry: RegisteredCommand,
    rawTokens: readonly CommandToken[],
    session: InboundSession,
    prefix: string,
  ): Promise<Fragment | null> {
    const { signal, cleanup } = this.createBoundInvocationSignal(entry.ownerCtx, session.signal)
    try {
      const parsedArgs = await this.resolveOrPromptArgs(entry, rawTokens, session, prefix, signal)
      if (parsedArgs === null) {
        return session.t('runtime.command.promptCancelled')
      }
      const invocationCtx = this.buildInvocationContext(
        entry.name,
        InvocationSource.COMMAND,
        parsedArgs,
        session.target,
        session.principal,
        session.locale,
        signal,
        session,
      )
      const rawResult = await entry.handler(invocationCtx)
      return projectHandlerOutputToFragment(rawResult === undefined ? undefined : rawResult)
    } finally {
      cleanup()
    }
  }

  private async executeMatched(
    session: InboundSession,
    input?: readonly Element[],
  ): Promise<{ readonly isMatched: boolean; readonly response: Fragment | null }> {
    const prefixes = this.getCommandPrefixes()
    const matched = this.resolveEntryFromElements(
      input ?? session.elements,
      prefixes,
      session.isDirect,
      session.botId,
    )
    if (matched === null) return { isMatched: false, response: null }

    const { entry, rawTokens, matchedPrefix } = matched
    if (!this.getDeps().filters.matchesContext(entry.ownerCtx, session)) {
      return { isMatched: false, response: null }
    }

    await this.assertSessionPermission(entry, session)
    const prefix = matchedPrefix ?? prefixes[0] ?? DEFAULT_COMMAND_PREFIX
    const response = await this.invokeMatchedCommand(entry, rawTokens, session, prefix)
    return { isMatched: true, response }
  }

  /** @inheritdoc */
  async invokeProgrammatic(input: ProgrammaticInvokeInput): Promise<ProgrammaticInvokeResult> {
    const normalizedName = normalizeCommandSegments(input.commandName).join(' ')
    const entry = this.commandsByName.get(normalizedName)
    if (entry === undefined) {
      return Object.freeze({
        ok: false,
        output: null,
        text: `${CommandErrorCode.NOT_FOUND}: Command "${input.commandName}" is not registered`,
        errorCode: CommandErrorCode.NOT_FOUND,
      })
    }

    const argsResult = this.validateProgrammaticArgs(entry, input.rawArgs)
    if (!argsResult.ok) return argsResult.failure

    const isAllowed = await this.checkEntryCapabilities(entry, input.principal, input.target)
    if (!isAllowed) {
      return Object.freeze({
        ok: false,
        output: null,
        text: `${PermissionErrorCode.DENIED}: Missing required capabilities [${entry.requiredCapabilities.join(', ')}]`,
        errorCode: PermissionErrorCode.DENIED,
      })
    }

    return this.runProgrammaticHandler(entry, argsResult.args, input)
  }

  /** @inheritdoc */
  listExposedTools(): readonly ExposedCommandToolDescriptor[] {
    const exposed: ExposedCommandToolDescriptor[] = []
    for (const entry of this.commandsByName.values()) {
      if (entry.exposedTool !== null) exposed.push(entry.exposedTool)
    }
    return Object.freeze(exposed)
  }

  /** @inheritdoc */
  onRegistryChange(listener: (event: CommandRegistryChangeEvent) => void): Disposable {
    const callerCtx = this.ctx
    const disposeEffect = callerCtx.effect(() => {
      this.registryListeners.add(listener)
      return () => {
        this.registryListeners.delete(listener)
      }
    }, REGISTRY_CHANGE_EFFECT_LABEL)

    return () => {
      disposeEffect()
    }
  }

  /** @inheritdoc */
  async syncNativeCommands(
    options: SyncNativeCommandsOptions = {},
  ): Promise<SyncNativeCommandsResult> {
    const descriptors: NativeSlashDescriptor[] = []
    for (const entry of this.commandsByName.values()) {
      if (!entry.isNativeSlash) continue
      descriptors.push(
        Object.freeze({
          name: entry.name,
          description: entry.description,
          argsSchema: entry.args,
        }),
      )
    }

    const bots = this.getDeps().protocol.listBots({ platform: options.platform })
    let syncedBots = 0
    let skippedBots = 0
    for (const bot of bots) {
      if (options.signal?.aborted) break
      if (options.botId !== undefined && bot.botId !== options.botId) continue
      const slashBot = bot as BotWithSlashSync
      if (typeof slashBot.syncSlashCommands === 'function') {
        await slashBot.syncSlashCommands(descriptors, options.signal)
        syncedBots += 1
      } else {
        skippedBots += 1
      }
    }
    return Object.freeze({ syncedBots, skippedBots })
  }

  /** @inheritdoc */
  list(filter?: {
    readonly includeHidden?: boolean
    readonly session?: InboundSession
  }): readonly CommandListItem[] {
    const deps = this.getDeps()
    const commands: CommandListItem[] = []
    for (const entry of this.commandsByName.values()) {
      if (
        (filter?.includeHidden !== true && entry.isHidden) ||
        (filter?.session !== undefined &&
          !deps.filters.matchesContext(entry.ownerCtx, filter.session))
      ) {
        continue
      }
      commands.push(
        Object.freeze({
          name: entry.name,
          aliases: entry.aliases,
          description: entry.description,
          exposeAsTool: entry.exposedTool !== null,
          /* check-capabilities: dynamic */
          requiredCapabilities: entry.requiredCapabilities,
        }),
      )
    }
    return Object.freeze(commands.sort((a, b) => a.name.localeCompare(b.name)))
  }

  private getDeps(): CommandDependencyServices {
    return this.serviceCtx as unknown as CommandDependencyServices
  }

  private getRuntimeConfig(): ExtendedCommandRuntimeConfig {
    return this.getDeps().config.getSnapshot().data.runtime as ExtendedCommandRuntimeConfig
  }

  private getCommandPrefixes(): readonly string[] {
    const prefixes = this.getRuntimeConfig().prefixes
    return prefixes.length > 0 ? prefixes : [DEFAULT_COMMAND_PREFIX]
  }

  private collectNormalizedAliases(
    normalizedName: string,
    primarySegments: readonly string[],
    rawAliases: readonly string[] | undefined,
  ): {
    readonly aliases: readonly string[]
    readonly triggerPaths: readonly (readonly string[])[]
  } {
    const aliases: string[] = []
    const triggerPaths: (readonly string[])[] = [primarySegments]
    const seenPaths = new Set<string>([normalizedName])
    for (const rawAlias of rawAliases ?? []) {
      const aliasSegments = normalizeCommandSegments(rawAlias)
      if (aliasSegments.length === 0) continue
      const aliasKey = aliasSegments.join(' ')
      if (seenPaths.has(aliasKey)) continue
      seenPaths.add(aliasKey)
      aliases.push(aliasKey)
      triggerPaths.push(aliasSegments)
    }
    return { aliases: Object.freeze(aliases), triggerPaths: Object.freeze(triggerPaths) }
  }

  private buildValidatedCommandEntry<TSchema extends z.ZodObject>(
    spec: CommandSpec<TSchema>,
    ownerCtx: Context,
  ): RegisteredCommand {
    const primarySegments = normalizeCommandSegments(spec.name)
    if (primarySegments.length === 0) {
      throw createCommandError(
        CommandErrorCode.INVALID_SPEC,
        'Command name must be a non-empty string',
        HTTP_STATUS_BAD_REQUEST,
      )
    }
    const normalizedName = primarySegments.join(' ')
    const { aliases, triggerPaths } = this.collectNormalizedAliases(
      normalizedName,
      primarySegments,
      spec.aliases,
    )
    const requiredCapabilities = Object.freeze([...(spec.requiredCapabilities ?? [])])
    const exposedTool = validateAndBuildExposedTool(
      spec as unknown as CommandSpec,
      normalizedName,
      requiredCapabilities,
      deriveOwnerPluginId(ownerCtx),
    )

    return {
      id: Symbol(normalizedName),
      name: normalizedName,
      segments: Object.freeze(primarySegments),
      aliases,
      triggerPaths,
      description: spec.description,
      args: spec.args,
      /* check-capabilities: dynamic */
      requiredCapabilities,
      usage: spec.usage,
      isHidden: spec.hidden === true,
      isNativeSlash: spec.nativeSlash === true,
      exposedTool,
      ownerCtx,
      handler: spec.handler as unknown as RegisteredCommand['handler'],
    }
  }

  private assertNoCommandConflict(entry: RegisteredCommand): void {
    for (const pathSegments of entry.triggerPaths) {
      const existing = this.lookupExactTrieEntry(pathSegments)
      if (existing !== null) {
        throw createCommandError(
          CommandErrorCode.CONFLICT,
          `Command path "${pathSegments.join(' ')}" conflicts with existing command "${existing.name}"`,
          HTTP_STATUS_CONFLICT,
          { path: pathSegments.join(' '), existingCommand: existing.name },
        )
      }
    }

    if (entry.exposedTool !== null && this.exposedToolNames.has(entry.exposedTool.toolName)) {
      throw createCommandError(
        CommandErrorCode.CONFLICT,
        `Exposed tool name "${entry.exposedTool.toolName}" is already registered`,
        HTTP_STATUS_CONFLICT,
        { toolName: entry.exposedTool.toolName },
      )
    }
  }

  private insertCommandIntoRegistry(entry: RegisteredCommand): void {
    this.commandsByName.set(entry.name, entry)
    if (entry.exposedTool !== null) {
      this.exposedToolNames.set(entry.exposedTool.toolName, entry.name)
    }
    for (const pathSegments of entry.triggerPaths) {
      let node = this.trieRoot
      for (const segment of pathSegments) {
        let child = node.children.get(segment)
        if (child === undefined) {
          child = createTrieNode()
          node.children.set(segment, child)
        }
        node = child
      }
      node.entry = entry
    }
  }

  private removeCommandFromRegistry(entry: RegisteredCommand): void {
    if (this.commandsByName.get(entry.name)?.id === entry.id) {
      this.commandsByName.delete(entry.name)
    }
    if (
      entry.exposedTool !== null &&
      this.exposedToolNames.get(entry.exposedTool.toolName) === entry.name
    ) {
      this.exposedToolNames.delete(entry.exposedTool.toolName)
    }
    for (const pathSegments of entry.triggerPaths) {
      this.clearTriePath(this.trieRoot, pathSegments, 0, entry.id)
    }
  }

  private clearTriePath(
    node: CommandTrieNode,
    segments: readonly string[],
    depth: number,
    entryId: symbol,
  ): boolean {
    if (depth === segments.length) {
      if (node.entry?.id === entryId) node.entry = null
      return node.entry === null && node.children.size === 0
    }
    const segment = segments[depth]
    if (segment === undefined) return false
    const child = node.children.get(segment)
    if (child === undefined) return false
    if (this.clearTriePath(child, segments, depth + 1, entryId)) {
      node.children.delete(segment)
    }
    return node.entry === null && node.children.size === 0
  }

  private lookupExactTrieEntry(segments: readonly string[]): RegisteredCommand | null {
    let node: CommandTrieNode | undefined = this.trieRoot
    for (const segment of segments) {
      node = node.children.get(segment)
      if (node === undefined) return null
    }
    return node.entry
  }

  private registerDeclaredCapabilities(
    entry: RegisteredCommand,
    defaultTier: PermissionTierAlias,
    disposers: Disposable[],
  ): void {
    const permissions = this.getDeps().permissions
    const existingIds = new Set(permissions.listCapabilities().map((cap) => cap.id))
    for (const capId of entry.requiredCapabilities) {
      if (existingIds.has(capId)) continue
      disposers.push(
        permissions.registerCapability({
          id: capId,
          description: entry.description,
          defaultTier,
        }),
      )
    }
  }

  private resolveEntryFromElements(
    elements: readonly Element[],
    prefixes: readonly string[],
    isDirect: boolean,
    selfBotId?: string,
  ): {
    readonly entry: RegisteredCommand
    readonly rawTokens: readonly CommandToken[]
    readonly matchedPrefix: string | null
  } | null {
    const isDirectNeedsPrefix =
      this.options.directNeedsPrefix ?? this.getRuntimeConfig().directNeedsPrefix ?? false
    const stripped = stripCommandPrefixFromElements(
      elements,
      prefixes,
      isDirect,
      isDirectNeedsPrefix,
      selfBotId,
    )
    if (stripped === null) return null

    const leadingWord = extractLeadingUnquotedCommandWord(stripped.elements)
    const hasExplicitPrefix = stripped.matchedPrefix !== null
    if (leadingWord === null || !this.hasLeadingCommandCandidate(leadingWord, hasExplicitPrefix)) {
      return null
    }

    let tokens: readonly CommandToken[]
    try {
      tokens = tokenizeCommandElements(stripped.elements)
    } catch (error: unknown) {
      if (!hasExplicitPrefix) return null
      throw error
    }

    const match = this.matchLongestTriePrefix(tokens)
    if (match === null) return null
    return {
      entry: match.entry,
      rawTokens: tokens.slice(match.consumedCount),
      matchedPrefix: stripped.matchedPrefix,
    }
  }

  private isFuzzySuggestEnabled(): boolean {
    return this.options.fuzzySuggestEnabled ?? this.getRuntimeConfig().fuzzySuggest?.enabled ?? true
  }

  private resolveEffectiveFuzzyMaxDistance(): number {
    return resolveFuzzyMaxDistance(
      this.options.fuzzySuggestMaxDistance ?? this.getRuntimeConfig().fuzzySuggest?.maxDistance,
    )
  }

  private hasLeadingCommandCandidate(wordLower: string, hasExplicitPrefix: boolean): boolean {
    if (this.trieRoot.children.has(wordLower)) return true
    // Prefixless messages never emit fuzzy typo suggestions, so skip the catalog edit-distance scan.
    if (!hasExplicitPrefix || !this.isFuzzySuggestEnabled()) return false

    const maxDistance = this.resolveEffectiveFuzzyMaxDistance()
    for (const entry of this.commandsByName.values()) {
      if (entry.isHidden) continue
      const bestDistance = this.computeBestTriggerDistance(wordLower, entry, maxDistance)
      if (bestDistance !== null) return true
    }
    return false
  }

  private matchLongestTriePrefix(
    tokens: readonly CommandToken[],
  ): { readonly entry: RegisteredCommand; readonly consumedCount: number } | null {
    let node: CommandTrieNode = this.trieRoot
    let deepest: { readonly entry: RegisteredCommand; readonly consumedCount: number } | null = null

    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]
      if (token === undefined || token.kind !== 'text' || token.isQuoted) break
      const child: CommandTrieNode | undefined = node.children.get(token.value.toLowerCase())
      if (child === undefined) break
      node = child
      if (node.entry !== null) {
        deepest = { entry: node.entry, consumedCount: index + 1 }
      }
    }
    return deepest
  }

  private async assertSessionPermission(
    entry: RegisteredCommand,
    session: InboundSession,
  ): Promise<void> {
    const isAllowed = await this.checkEntryCapabilities(entry, session.principal, session.target)
    if (isAllowed) return
    throw new SessionUserError({
      code: PermissionErrorCode.DENIED,
      domain: ErrorDomain.PERM,
      message: `Permission denied for command "${entry.name}"`,
      userMessageKey: 'perm.denied',
      httpStatus: HTTP_STATUS_FORBIDDEN,
      details: {
        commandName: entry.name,
        /* check-capabilities: dynamic */
        requiredCapabilities: entry.requiredCapabilities,
      },
    })
  }

  private async checkEntryCapabilities(
    entry: RegisteredCommand,
    principal: Principal,
    target: ChannelTarget,
  ): Promise<boolean> {
    if (entry.requiredCapabilities.length === 0) return true
    return this.getDeps().permissions.checkAll(
      principal,
      entry.requiredCapabilities,
      buildPermissionScope(target),
    )
  }

  private async resolveOrPromptArgs(
    entry: RegisteredCommand,
    rawTokens: readonly CommandToken[],
    session: InboundSession,
    prefix: string,
    signal: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    if (entry.args === undefined) return {}

    const initial = resolveCommandArgs(entry.args, rawTokens, {
      commandName: entry.name,
      prefix,
    })
    if (initial.ok) return initial.args
    if (initial.missingPromptFields.length === 0) {
      return parseCommandArgs(entry.args, rawTokens, { commandName: entry.name, prefix })
    }

    const augmentedTokens: CommandToken[] = [...rawTokens]
    for (const field of initial.missingPromptFields) {
      const promptKey = field.meta.promptKey
      if (promptKey === undefined) continue
      const promptText = session.t(promptKey)
      if (promptText.length > 0) {
        await session.send(promptText)
      }
      const answer = await session.prompt({
        timeoutMs: this.options.promptTimeoutMs,
        signal,
      })
      if (answer === null) return null
      augmentedTokens.push({
        kind: 'option',
        name: field.name,
        isShort: false,
        isNegated: false,
        inlineValue: answer,
        rawOffset: 0,
      })
    }

    return parseCommandArgs(entry.args, augmentedTokens, { commandName: entry.name, prefix })
  }

  private validateProgrammaticArgs(
    entry: RegisteredCommand,
    rawArgs: Record<string, unknown>,
  ):
    | { readonly ok: true; readonly args: Record<string, unknown> }
    | { readonly ok: false; readonly failure: ProgrammaticInvokeResult } {
    if (entry.args === undefined) return { ok: true, args: rawArgs }
    const parsed = entry.args.safeParse(rawArgs)
    if (parsed.success) return { ok: true, args: parsed.data }

    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'args'}: ${issue.message}`)
      .join('; ')
    return {
      ok: false,
      failure: Object.freeze({
        ok: false,
        output: null,
        text: `${CommandErrorCode.INVALID_ARGS}: ${summary}`,
        errorCode: CommandErrorCode.INVALID_ARGS,
      }),
    }
  }

  private async runProgrammaticHandler(
    entry: RegisteredCommand,
    validatedArgs: Record<string, unknown>,
    input: ProgrammaticInvokeInput,
  ): Promise<ProgrammaticInvokeResult> {
    const deps = this.getDeps()
    const locale = input.locale ?? deps.i18n.resolveLocale({ userLocale: input.principal.locale })
    const { signal, cleanup } = this.createBoundInvocationSignal(entry.ownerCtx, input.signal)
    const invocationCtx = this.buildInvocationContext(
      entry.name,
      input.source ?? InvocationSource.TOOL,
      validatedArgs,
      input.target,
      input.principal,
      locale,
      signal,
      null,
    )

    try {
      const raw = await entry.handler(invocationCtx)
      const projected = projectHandlerOutputToText(raw === undefined ? undefined : raw)
      return Object.freeze({ ok: true, output: projected.output, text: projected.text })
    } catch (error: unknown) {
      if (error instanceof SessionUserError) {
        const rendered =
          error.userMessageKey !== undefined
            ? deps.i18n.t(error.userMessageKey, error.userMessageParams, locale)
            : error.message
        return Object.freeze({
          ok: false,
          output: null,
          text: `${error.code}: ${rendered}`,
          errorCode: error.code,
        })
      }
      throw error
    } finally {
      cleanup()
    }
  }

  private buildInvocationContext(
    commandName: string,
    source: InvocationSource,
    args: Record<string, unknown>,
    target: ChannelTarget,
    principal: Principal,
    locale: string,
    signal: AbortSignal,
    session: InboundSession | null,
  ): CommandInvocationContext<Record<string, unknown>> {
    const i18n = this.getDeps().i18n
    return {
      source,
      commandName,
      args,
      target,
      principal,
      locale,
      signal,
      session,
      t: (key, params) => i18n.t(key, params, locale),
      render: (key, params) => i18n.renderElements(key, params, locale),
    }
  }

  private createBoundInvocationSignal(
    ownerCtx: Context,
    parentSignal?: AbortSignal,
  ): { readonly signal: AbortSignal; readonly cleanup: () => void } {
    const controller = new AbortController()
    const onParentAbort = (): void => controller.abort()
    if (parentSignal?.aborted) {
      controller.abort()
    } else {
      parentSignal?.addEventListener('abort', onParentAbort, { once: true })
    }

    let isOwnerDisposing = false
    let disposeOwnerEffect: (() => void) | null = null
    try {
      const dispose = ownerCtx.effect(() => {
        return () => {
          isOwnerDisposing = true
          controller.abort()
        }
      }, INVOCATION_SIGNAL_EFFECT_LABEL)
      disposeOwnerEffect = () => {
        if (!isOwnerDisposing) dispose()
      }
    } catch {
      controller.abort()
    }

    return {
      signal: controller.signal,
      cleanup: () => {
        parentSignal?.removeEventListener('abort', onParentAbort)
        disposeOwnerEffect?.()
        disposeOwnerEffect = null
      },
    }
  }

  private async buildFuzzySuggestion(session: InboundSession): Promise<Fragment | null> {
    if (!this.isFuzzySuggestEnabled() || session.observeOnly) return null

    const prefixes = this.getCommandPrefixes()
    const stripped = stripCommandPrefixFromElements(
      session.elements,
      prefixes,
      false,
      true,
      session.botId,
    )
    if (stripped === null || stripped.matchedPrefix === null) return null

    const attempted = h.toPlainText(stripped.elements).trim().split(WHITESPACE_SPLIT_PATTERN)[0]
    if (attempted === undefined || attempted.length === 0) return null

    const maxDistance = this.resolveEffectiveFuzzyMaxDistance()
    const candidates = await this.findAuthorizedFuzzyCandidates(
      attempted.toLowerCase(),
      session,
      maxDistance,
    )
    if (candidates.length === 0) return null

    const prefix = stripped.matchedPrefix
    return session.t('runtime.command.fuzzySuggestion', {
      input: `${prefix}${attempted}`,
      suggestions: candidates.map((name) => `${prefix}${name}`).join(', '),
    })
  }

  private async findAuthorizedFuzzyCandidates(
    attemptedLower: string,
    session: InboundSession,
    maxDistance: number,
  ): Promise<readonly string[]> {
    const deps = this.getDeps()
    const scored: { readonly name: string; readonly distance: number }[] = []

    for (const entry of this.commandsByName.values()) {
      if (entry.isHidden || !deps.filters.matchesContext(entry.ownerCtx, session)) continue
      const isPermitted = await this.checkEntryCapabilities(
        entry,
        session.principal,
        session.target,
      )
      if (!isPermitted) continue

      const bestDistance = this.computeBestTriggerDistance(attemptedLower, entry, maxDistance)
      if (bestDistance !== null) {
        scored.push({ name: entry.name, distance: bestDistance })
      }
    }

    scored.sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name))
    return scored.slice(0, MAX_FUZZY_SUGGESTIONS).map((candidate) => candidate.name)
  }

  private computeBestTriggerDistance(
    attemptedLower: string,
    entry: RegisteredCommand,
    maxDistance: number,
  ): number | null {
    let best: number | null = null
    const triggers = [entry.name, ...entry.aliases]
    for (const trigger of triggers) {
      if (Math.abs(attemptedLower.length - trigger.length) > maxDistance) continue
      const distance = computeDamerauLevenshtein(attemptedLower, trigger, maxDistance)
      if (distance > maxDistance) continue
      const maxLen = Math.max(attemptedLower.length, trigger.length)
      const similarity = maxLen === 0 ? 0 : 1 - distance / maxLen
      if (distance >= MIN_FUZZY_DISTANCE && similarity >= MIN_FUZZY_SIMILARITY) {
        if (best === null || distance < best) best = distance
      }
    }
    return best
  }

  private notifyRegistryChange(event: CommandRegistryChangeEvent): void {
    const frozen = Object.freeze(event)
    for (const listener of [...this.registryListeners]) {
      try {
        listener(frozen)
      } catch (error: unknown) {
        this.serviceCtx
          .logger(COMMANDS_LOGGER_SCOPE)
          .error({ err: error, commandName: event.commandName }, 'registry change listener threw')
      }
    }
  }

  private mountCommandMiddlewares(runtime: RuntimeService): Disposable[] {
    return [
      runtime.middleware(
        async (session, next) => {
          const { isMatched, response } = await this.executeMatched(session)
          if (!isMatched) return next()
          return response !== null ? response : handled()
        },
        { order: MiddlewareOrder.COMMANDS, name: 'commands:dispatcher' },
      ),
      runtime.middleware(
        async (session, next) => {
          const suggestion = await this.buildFuzzySuggestion(session)
          return suggestion !== null ? suggestion : next()
        },
        { order: MiddlewareOrder.FALLBACK, name: 'commands:fuzzy-suggest' },
      ),
    ]
  }

  private mountSlashInteractionListener(): Disposable {
    return this.serviceCtx.on(PROTOCOL_INTERACTION_EVENT, (event: InteractionEvent) => {
      if (event.kind !== InteractionKind.COMMAND) return
      void this.handleSlashInteraction(event).catch((error: unknown) => {
        this.serviceCtx
          .logger(COMMANDS_LOGGER_SCOPE)
          .error({ err: error, actionId: event.actionId }, 'failed to handle slash interaction')
      })
    })
  }

  private async resolveSlashPrincipal(event: InteractionEvent): Promise<Principal> {
    const deps = this.getDeps()
    const identityPlatform = resolveEventIdentityPlatform(event)
    const account = await deps.identity.resolveAccount(identityPlatform, event.author.user.id)
    const levels = deps.permissions.listLevels()
    const level = account?.level ?? resolveSlashGuestRank(levels)
    const levelId = resolveLevelIdForRank(level, levels)

    return Object.freeze({
      userId: account?.id ?? null,
      platform: identityPlatform,
      platformUid: event.author.user.id,
      displayName:
        account?.displayName ??
        event.author.user.nick ??
        event.author.user.name ??
        event.author.user.id,
      level,
      levelId,
      flags: account?.flags ?? 0,
      locale: account?.locale ?? null,
      isBound: account !== null,
      isSelf: event.author.isSelf,
      isBot: event.author.user.isBot,
      roles: Object.freeze([...(event.author.member?.roles ?? [])]),
    })
  }

  private async handleSlashInteraction(event: InteractionEvent): Promise<void> {
    const entry = this.lookupExactTrieEntry(normalizeCommandSegments(event.actionId))
    if (entry === null) return

    const principal = await this.resolveSlashPrincipal(event)
    const evalInput: FilterEvalInput = {
      platform: event.platform,
      botId: event.botId,
      channelId: event.target.channelId,
      guildId: event.target.guildId ?? undefined,
      threadId: event.target.threadId ?? undefined,
      userId: principal.userId,
      platformUid: principal.platformUid,
      isDirect: event.target.isDirect,
      isSelf: event.author.isSelf,
      isBot: event.author.user.isBot,
      principal: { level: principal.level, levelId: principal.levelId },
    }
    const deps = this.getDeps()
    if (!deps.filters.matchesContext(entry.ownerCtx, evalInput)) return

    const result = await this.invokeProgrammatic({
      commandName: entry.name,
      rawArgs: { ...(event.values ?? {}) },
      target: event.target,
      principal,
      source: InvocationSource.SLASH,
    })
    if (result.text.length > 0) {
      await deps.runtime.send(event.target, result.text)
    }
  }

  private registerBuiltInCommands(): Disposable[] {
    const helpSchema = z.object({
      command: z
        .string()
        .optional()
        .describe('Optional command name to inspect')
        .meta({ positional: 0, rest: true }),
    })

    return [
      this.register({
        name: 'help',
        aliases: ['帮助'],
        description: 'Show available commands or detailed help for a specific command',
        args: helpSchema,
        handler: async (inv) => this.handleHelpCommand(inv.args.command, inv),
      }),
      this.register({
        name: 'status',
        aliases: ['状态'],
        description: 'Show runtime bot, command, and exposed tool status',
        handler: (inv) => this.handleStatusCommand(inv),
      }),
    ]
  }

  private async handleHelpCommand(
    query: string | undefined,
    inv: CommandInvocationContext<unknown>,
  ): Promise<string> {
    const prefix = this.getCommandPrefixes()[0] ?? DEFAULT_COMMAND_PREFIX
    if (query !== undefined && query.trim().length > 0) {
      return this.formatSingleCommandHelp(query, prefix, inv)
    }

    const lines: string[] = []
    for (const entry of this.commandsByName.values()) {
      if (!(await this.isCommandVisibleToInvocation(entry, inv))) continue
      lines.push(`${prefix}${entry.name} - ${entry.description}`)
    }
    lines.sort()
    if (lines.length === 0) return inv.t('runtime.command.helpEmpty')
    return `${inv.t('runtime.command.helpHeader')}\n${lines.join('\n')}`
  }

  private async formatSingleCommandHelp(
    rawQuery: string,
    prefix: string,
    inv: CommandInvocationContext<unknown>,
  ): Promise<string> {
    const segments = normalizeCommandSegments(rawQuery)
    const normalized = segments.join(' ')
    const entry = this.lookupExactTrieEntry(segments)
    if (entry === null || !(await this.isCommandVisibleToInvocation(entry, inv))) {
      return inv.t('runtime.command.notFound', { commandName: normalized || rawQuery })
    }
    const usage = entry.usage ?? formatCommandUsage(entry.name, entry.args, prefix)
    return `${prefix}${entry.name} - ${entry.description}\n${usage}`
  }

  private async isCommandVisibleToInvocation(
    entry: RegisteredCommand,
    inv: CommandInvocationContext<unknown>,
  ): Promise<boolean> {
    if (
      entry.isHidden ||
      (inv.session !== null && !this.getDeps().filters.matchesContext(entry.ownerCtx, inv.session))
    ) {
      return false
    }
    return this.checkEntryCapabilities(entry, inv.principal, inv.target)
  }

  private handleStatusCommand(inv: CommandInvocationContext<unknown>): string {
    const bots = this.getDeps().protocol.listBots()
    const onlineBots = bots.filter((bot) => bot.status === LoginStatus.ONLINE).length
    return inv.t('runtime.command.statusSummary', {
      onlineBots,
      totalBots: bots.length,
      commands: this.commandsByName.size,
      tools: this.exposedToolNames.size,
    })
  }
}
