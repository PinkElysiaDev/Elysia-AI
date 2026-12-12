/**
 * Bidirectional Command <-> Tool native bridge (`@elysia-ai/bot-agent`):
 * - Projects `ctx.commands` entries declaring `exposeAsTool: true` into `ctx.agent`
 *   under `toolName ?? cmd__<normalized>` (default `deferred: true`), strictly forwarding
 *   the authenticated Turn `Principal` through `ctx.permissions` and the five-gate pipeline.
 * - Exposes explicit `bridgeCommandAsTool()` and `exposeToolAsCommand()` helpers bound
 *   cleanly to Cordis lifecycle disposables with zero direct database writes.
 */

import {
  AgentEventName,
  ContentBlockType,
  generateUuidV7,
  KeyedSerialLock,
  type PrincipalRef,
  ToolApprovalPolicy,
  type ToolEntry,
  type ToolEntryMetadata,
  ToolErrorCode,
  type ToolExecutionResult,
  ToolRiskLevel,
  type ToolRunContext,
} from '@elysia-ai/agent'
import {
  asUserId,
  type Context,
  type Disposable,
  ElysiaError,
  ErrorDomain,
  isPlainRecord,
} from '@elysia-ai/kernel'
import type { ChannelTarget } from '@elysia-ai/protocol'
import {
  type CommandInvocationContext,
  type CommandRegistryChangeEvent,
  type CommandService,
  DefaultTier,
  type ExposedCommandToolDescriptor,
  InvocationSource,
  type PermissionLevelDef,
  type PermissionPrincipal,
  type Principal,
  resolveDefaultTierRank,
  UserFlag,
} from '@elysia-ai/runtime'
import { z } from 'zod'
import { FusionErrorCode } from './config.ts'
import {
  buildChannelSharedConversationKey,
  buildDirectConversationKey,
} from './conversation-key.ts'

const BRIDGE_LOGGER_SCOPE = 'bot-agent:bridge'
const COMMAND_BRIDGE_TAG = 'command-bridge'
const DEFAULT_GUEST_RANK = 0
const BLOCKED_LEVEL_ID = 'blocked'
const FALLBACK_MEMBER_LEVEL_ID = 'member'
const FALLBACK_PLATFORM_UID = 'unknown'
const DIRECT_CONVERSATION_PREFIX = 'dm:'
const COMMAND_OK_FALLBACK_TEXT = 'Command executed successfully.'
const TOOL_COMMAND_CALL_PREFIX = 'cmd_call_'
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_NOT_FOUND = 404
const WHITESPACE_SPLIT_PATTERN = /\s+/

/**
 * Optional override settings accepted by {@link CommandToolBridge.bridgeCommandAsTool}.
 */
export interface BridgeCommandAsToolOptions {
  /** Whether the projected tool is deferred behind `tool_search` (defaults to `true`). */
  readonly deferred?: boolean
  /** Optional explicit approval policy overriding the default `ToolApprovalPolicy.AUTO`. */
  readonly needsApproval?: ToolApprovalPolicy
}

/**
 * Optional settings accepted by {@link CommandToolBridge.exposeToolAsCommand}.
 */
export interface ExposeToolAsCommandOptions {
  /** Optional command aliases registered alongside `commandName`. */
  readonly aliases?: readonly string[]
  /** Optional override description shown in `/help`. */
  readonly description?: string
  /** Whether to hide the command from `/help` listings (defaults to `false`). */
  readonly hidden?: boolean
}

/**
 * Construction dependencies accepted by {@link CommandToolBridge} and {@link createCommandToolBridge}.
 */
export interface CommandToolBridgeOptions {
  /** Owning Cordis context providing `agent`, `identity`, `permissions`, and logging. */
  readonly ctx: Context
  /** Active unified command registry (`ctx.commands`). */
  readonly commands: CommandService
  /** Optional callback notifying the host fusion service of persisted session targets (preserving `guildId`). */
  readonly onSessionTargetResolved?: (sessionId: string, target: ChannelTarget) => void
  /** Optional injectable wall-clock returning UTC epoch milliseconds. */
  readonly now?: () => number
}

interface BridgedCommandProjection {
  readonly commandName: string
  readonly toolName: string
  readonly dispose: Disposable
}

function normalizeCommandKey(rawName: string): string {
  return rawName
    .trim()
    .toLowerCase()
    .split(WHITESPACE_SPLIT_PATTERN)
    .filter((segment) => segment.length > 0)
    .join(' ')
}

function isDestructiveRiskLevel(riskLevel: ToolRiskLevel): boolean {
  return riskLevel === ToolRiskLevel.HIGH || riskLevel === ToolRiskLevel.CRITICAL
}

/**
 * Map a numeric permission rank onto the nearest configured {@link PermissionLevelDef} ID.
 *
 * @param rank - Authoritative integer permission rank.
 * @param levels - Active ordered/unordered permission level definitions.
 * @returns Matched level identifier (falling back to `'blocked'` or `'member'`).
 */
export function resolveLevelIdForRank(rank: number, levels: readonly PermissionLevelDef[]): string {
  const sorted = [...levels].sort((left, right) => left.rank - right.rank)
  const exact = sorted.find((level) => level.rank === rank)
  if (exact !== undefined) return exact.id

  let matchedId = rank <= 0 ? BLOCKED_LEVEL_ID : FALLBACK_MEMBER_LEVEL_ID
  for (const level of sorted) {
    if (level.rank <= rank) matchedId = level.id
  }
  return matchedId
}

/**
 * Resolve the configured rank assigned to the guest default tier.
 *
 * @param levels - Active permission level definitions.
 * @returns Configured guest rank (or `0` if absent).
 */
export function resolveGuestRank(levels: readonly PermissionLevelDef[]): number {
  const guest = levels.find(
    (level) => level.tierAlias === DefaultTier.GUEST || level.id === DefaultTier.GUEST,
  )
  return guest?.rank ?? DEFAULT_GUEST_RANK
}

/**
 * Check whether a resolved {@link PermissionPrincipal} is banned or at/below blocked rank.
 *
 * @param principal - Authoritative permission principal snapshot.
 * @returns `true` if the principal must be denied execution fail-closed.
 */
export function isPrincipalBlocked(principal: PermissionPrincipal): boolean {
  return (principal.flags & UserFlag.BANNED) !== 0 || principal.level <= 0
}

function extractRolesFromMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
): readonly string[] {
  const raw = metadata?.fusionRoles
  if (!Array.isArray(raw)) return Object.freeze([])
  return Object.freeze(raw.filter((item): item is string => typeof item === 'string'))
}

/**
 * Extract a validated frozen {@link ChannelTarget} from Turn/tool execution metadata.
 *
 * @param metadata - Optional metadata map propagated on `AgentStepContext` or `ToolExecutionContext`.
 * @returns Frozen {@link ChannelTarget}, or `null` when absent or malformed.
 */
export function extractFusionTargetFromMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
): ChannelTarget | null {
  const raw = metadata?.fusionTarget
  if (!isPlainRecord(raw)) return null
  if (
    typeof raw.platform !== 'string' ||
    typeof raw.botId !== 'string' ||
    typeof raw.channelId !== 'string' ||
    typeof raw.isDirect !== 'boolean'
  ) {
    return null
  }
  return Object.freeze({
    platform: raw.platform,
    botId: raw.botId,
    channelId: raw.channelId,
    isDirect: raw.isDirect,
    guildId: typeof raw.guildId === 'string' ? raw.guildId : undefined,
    threadId: typeof raw.threadId === 'string' ? raw.threadId : undefined,
  })
}

/**
 * Build the composite in-flight tool-call correlation key used across `tools/execute` hooks.
 *
 * @param turnId - Active Turn identifier.
 * @param toolCallId - Tool call identifier within the Turn.
 * @returns Deterministic correlation key.
 */
export function buildCallMetadataKey(turnId: string, toolCallId: string): string {
  return `${turnId}:${toolCallId}`
}

/**
 * Resolve the originating {@link ChannelTarget} for a session from Turn metadata or persisted
 * `agent_sessions` routing coordinates.
 *
 * @param ctx - Owning Cordis context exposing `ctx.agent`.
 * @param sessionId - Target Agent session identifier.
 * @param metadata - Optional Turn/tool execution metadata containing `fusionTarget`.
 * @returns Frozen {@link ChannelTarget}, or `null` if session does not exist.
 */
export async function resolveOriginChannelTarget(
  ctx: Context,
  sessionId: string,
  metadata?: Readonly<Record<string, unknown>>,
): Promise<ChannelTarget | null> {
  const fromMetadata = extractFusionTargetFromMetadata(metadata)
  if (fromMetadata !== null) return fromMetadata

  const session = await ctx.agent.getSession(sessionId)
  if (session === null) return null
  return Object.freeze({
    platform: session.route.platform,
    botId: session.route.botId,
    channelId: session.route.channelId,
    isDirect: session.conversationKey.startsWith(DIRECT_CONVERSATION_PREFIX),
    threadId: session.route.threadId ?? undefined,
  })
}

function buildBlockedCommandPrincipal(
  brandedId: ReturnType<typeof asUserId>,
  displayName: string,
  platform: string,
): Principal {
  return Object.freeze({
    userId: brandedId,
    platform,
    platformUid: FALLBACK_PLATFORM_UID,
    displayName,
    level: 0,
    levelId: BLOCKED_LEVEL_ID,
    flags: UserFlag.BANNED,
    locale: null,
    isBound: false,
    isSelf: false,
    isBot: false,
    roles: Object.freeze([]),
  })
}

function buildGuestCommandPrincipal(
  displayName: string,
  platform: string,
  levels: readonly PermissionLevelDef[],
  roles: readonly string[],
): Principal {
  const guestRank = resolveGuestRank(levels)
  return Object.freeze({
    userId: null,
    platform,
    platformUid: FALLBACK_PLATFORM_UID,
    displayName,
    level: guestRank,
    levelId: resolveLevelIdForRank(guestRank, levels),
    flags: 0,
    locale: null,
    isBound: false,
    isSelf: false,
    isBot: false,
    roles,
  })
}

async function resolveAuthoritativeCommandPrincipal(
  ctx: Context,
  principalRef: PrincipalRef,
  target: ChannelTarget,
  roles: readonly string[],
): Promise<Principal> {
  const levels = ctx.permissions.listLevels()
  const userId = principalRef.userId
  if (userId === null || userId.length === 0) {
    return buildGuestCommandPrincipal(principalRef.displayName, target.platform, levels, roles)
  }

  const brandedId = asUserId(userId)
  const userRecord = await ctx.identity.getUser(brandedId)
  if (userRecord === null) {
    return buildBlockedCommandPrincipal(brandedId, principalRef.displayName, target.platform)
  }
  const identities = await ctx.identity.listIdentities(brandedId)
  const matchedIdentity = identities.find((link) => link.platform === target.platform)
  return Object.freeze({
    userId: userRecord.id,
    platform: target.platform,
    platformUid: matchedIdentity?.platformUid ?? userRecord.id,
    displayName: userRecord.displayName,
    level: userRecord.level,
    levelId: resolveLevelIdForRank(userRecord.level, levels),
    flags: userRecord.flags,
    locale: userRecord.locale,
    isBound: true,
    isSelf: false,
    isBot: false,
    roles,
  })
}

/**
 * Construct a frozen single-text-block {@link ToolExecutionResult}.
 *
 * @param isOk - Whether tool execution succeeded.
 * @param text - Human- and model-readable outcome text.
 * @param options - Optional error code (when `!isOk`) and structured metadata.
 * @returns Frozen {@link ToolExecutionResult}.
 */
export function buildTextToolResult(
  isOk: boolean,
  text: string,
  options?: {
    readonly errorCode?: string
    readonly metadata?: Readonly<Record<string, unknown>>
  },
): ToolExecutionResult {
  return Object.freeze({
    ok: isOk,
    errorCode: isOk ? undefined : options?.errorCode,
    isRetryable: false,
    content: Object.freeze([Object.freeze({ type: ContentBlockType.TEXT, text })]),
    metadata: options?.metadata,
  })
}

function buildPrincipalRefFromCommand(
  principal: Principal,
  levels: readonly PermissionLevelDef[],
): PrincipalRef {
  const adminMinRank = resolveDefaultTierRank(DefaultTier.ADMIN, levels)
  const isAdmin =
    adminMinRank !== null &&
    principal.level >= adminMinRank &&
    (principal.flags & UserFlag.BANNED) === 0
  return Object.freeze({
    userId: principal.userId,
    displayName: principal.displayName,
    role: principal.levelId,
    isAdmin,
  })
}

function formatToolResultForCommand(result: ToolExecutionResult): string {
  const parts: string[] = []
  for (const block of result.content) {
    if (block.type === ContentBlockType.TEXT && block.text.length > 0) {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function createBridgeConfigError(
  message: string,
  httpStatus: number,
  details?: Readonly<Record<string, unknown>>,
): ElysiaError {
  return new ElysiaError({
    code: FusionErrorCode.INVALID_CONFIG,
    domain: ErrorDomain.AGENT,
    message,
    httpStatus,
    retryable: false,
    details,
  })
}

/**
 * Bidirectional native bridge projecting `ctx.commands` (`exposeAsTool: true`) into
 * `ctx.agent` and exposing Agent tools back as deterministic Bot commands.
 */
export class CommandToolBridge {
  private readonly ctx: Context
  private readonly commands: CommandService
  private readonly onSessionTargetResolved:
    | ((sessionId: string, target: ChannelTarget) => void)
    | undefined
  private readonly now: () => number
  private readonly sessionLocks = new KeyedSerialLock()
  private readonly projectionsByCommand = new Map<string, BridgedCommandProjection>()
  private readonly manualOverrides = new Map<string, BridgeCommandAsToolOptions>()
  private readonly activeCallMetadata = new Map<
    string,
    Readonly<Record<string, unknown>> | undefined
  >()
  private readonly exposedCommands = new Set<Disposable>()
  private unsubscribeRegistry: Disposable | null = null
  private unsubscribeExecuteHook: Disposable | null = null
  private isDisposed = false

  /**
   * Construct and immediately attach a {@link CommandToolBridge}.
   *
   * @param options - Cordis context, active `CommandService`, and optional wall-clock.
   */
  constructor(options: CommandToolBridgeOptions) {
    this.ctx = options.ctx
    this.commands = options.commands
    this.onSessionTargetResolved = options.onSessionTargetResolved
    this.now = options.now ?? Date.now
    this.attach()
  }

  /**
   * Return the frozen list of currently projected command tool names registered on `ctx.agent`.
   */
  listBridgedToolNames(): readonly string[] {
    return Object.freeze([...this.projectionsByCommand.values()].map((item) => item.toolName))
  }

  /**
   * Explicitly bridge an exposed command into `ctx.agent` with custom `deferred` or
   * `needsApproval` overrides.
   *
   * @param commandName - Canonical registered command path (e.g. `'weather'` or `'group ban'`).
   * @param options - Optional deferred visibility and approval policy overrides.
   * @returns Idempotent {@link Disposable} reverting the override when disposed.
   */
  bridgeCommandAsTool(commandName: string, options: BridgeCommandAsToolOptions = {}): Disposable {
    const normalized = normalizeCommandKey(commandName)
    const descriptor = this.findExposedDescriptor(normalized)
    if (descriptor === null) {
      throw createBridgeConfigError(
        `Command "${commandName}" is not registered with exposeAsTool=true`,
        HTTP_STATUS_NOT_FOUND,
        { commandName },
      )
    }

    this.manualOverrides.set(normalized, options)
    this.projectExposedCommand(descriptor)

    let isReverted = false
    return () => {
      if (isReverted) return
      isReverted = true
      if (this.manualOverrides.get(normalized) !== options) return
      this.manualOverrides.delete(normalized)
      if (this.isDisposed) return
      const current = this.findExposedDescriptor(normalized)
      if (current !== null) {
        this.projectExposedCommand(current)
      }
    }
  }

  /**
   * Expose a registered Agent tool as a deterministic Bot command on `ctx.commands`.
   *
   * Invocations execute directly through `ctx.agent.executeTool` (all five security gates)
   * using the calling chat user's authenticated `Principal` and `ChannelTarget`.
   *
   * @param toolName - Exact registered Agent tool name.
   * @param commandName - Target command name registered in `ctx.commands`.
   * @param options - Optional aliases, description override, and visibility flag.
   * @returns Idempotent {@link Disposable} unregistering the command.
   */
  exposeToolAsCommand(
    toolName: string,
    commandName: string,
    options: ExposeToolAsCommandOptions = {},
  ): Disposable {
    const toolMeta = this.findAgentToolMetadata(toolName)
    if (toolMeta === null) {
      throw createBridgeConfigError(
        `Agent tool "${toolName}" is not registered and cannot be exposed as a command`,
        HTTP_STATUS_NOT_FOUND,
        { toolName, commandName },
      )
    }
    if (normalizeCommandKey(commandName).length === 0) {
      throw createBridgeConfigError(
        'Exposed command name must be a non-empty string',
        HTTP_STATUS_BAD_REQUEST,
        { toolName, commandName },
      )
    }

    const argsSchema =
      toolMeta.inputSchema instanceof z.ZodObject ? toolMeta.inputSchema : undefined
    const disposeCommand = this.commands.register({
      name: commandName,
      aliases: options.aliases,
      description: options.description ?? toolMeta.description,
      args: argsSchema,
      /* check-capabilities: dynamic */
      requiredCapabilities: toolMeta.requiredCapabilities,
      hidden: options.hidden,
      exposeAsTool: false,
      handler: (inv) => this.executeExposedToolCommand(toolName, inv),
    })

    let isDisposedHandle = false
    const wrappedDispose: Disposable = () => {
      if (isDisposedHandle) return
      isDisposedHandle = true
      this.exposedCommands.delete(wrappedDispose)
      disposeCommand()
    }
    this.exposedCommands.add(wrappedDispose)
    return wrappedDispose
  }

  /**
   * Unsubscribe from `ctx.commands.onRegistryChange()` and unregister all projected tools
   * and exposed commands cleanly.
   */
  dispose(): void {
    if (this.isDisposed) return
    this.isDisposed = true
    this.unsubscribeRegistry?.()
    this.unsubscribeRegistry = null
    this.unsubscribeExecuteHook?.()
    this.unsubscribeExecuteHook = null
    this.activeCallMetadata.clear()

    for (const projection of [...this.projectionsByCommand.values()]) {
      projection.dispose()
    }
    this.projectionsByCommand.clear()
    this.manualOverrides.clear()

    for (const disposeCommand of [...this.exposedCommands]) {
      disposeCommand()
    }
    this.exposedCommands.clear()
  }

  private attach(): void {
    this.unsubscribeExecuteHook = this.ctx.on(
      AgentEventName.TOOLS_EXECUTE,
      async (toolCtx, next) => {
        const key = buildCallMetadataKey(toolCtx.turnId, toolCtx.toolCallId)
        this.activeCallMetadata.set(key, toolCtx.metadata)
        try {
          return await next()
        } finally {
          this.activeCallMetadata.delete(key)
        }
      },
    )
    for (const descriptor of this.commands.listExposedTools()) {
      this.projectExposedCommand(descriptor)
    }
    this.unsubscribeRegistry = this.commands.onRegistryChange((event) => {
      this.handleRegistryChange(event)
    })
  }

  private handleRegistryChange(event: CommandRegistryChangeEvent): void {
    if (this.isDisposed) return
    const normalized = normalizeCommandKey(event.commandName)
    if (event.kind === 'unregistered') {
      this.removeProjectedCommand(normalized)
      return
    }
    if (event.exposedTool !== null) {
      this.projectExposedCommand(event.exposedTool)
    }
  }

  private findExposedDescriptor(
    normalizedCommandName: string,
  ): ExposedCommandToolDescriptor | null {
    for (const descriptor of this.commands.listExposedTools()) {
      if (normalizeCommandKey(descriptor.commandName) === normalizedCommandName) {
        return descriptor
      }
    }
    return null
  }

  private findAgentToolMetadata(toolName: string): ToolEntryMetadata | null {
    const tools = this.ctx.agent.listTools({ includeDeferred: true })
    return tools.find((item) => item.name === toolName) ?? null
  }

  private removeProjectedCommand(normalizedCommandName: string): void {
    const existing = this.projectionsByCommand.get(normalizedCommandName)
    if (existing === undefined) return
    this.projectionsByCommand.delete(normalizedCommandName)
    existing.dispose()
  }

  private projectExposedCommand(descriptor: ExposedCommandToolDescriptor): void {
    const normalized = normalizeCommandKey(descriptor.commandName)
    this.removeProjectedCommand(normalized)

    const override = this.manualOverrides.get(normalized)
    const entry = this.buildCommandToolEntry(descriptor, override)
    try {
      const dispose = this.ctx.agent.registerTool(entry)
      this.projectionsByCommand.set(normalized, {
        commandName: descriptor.commandName,
        toolName: descriptor.toolName,
        dispose,
      })
    } catch (error: unknown) {
      this.ctx.logger(BRIDGE_LOGGER_SCOPE).warn(
        {
          err: error,
          commandName: descriptor.commandName,
          toolName: descriptor.toolName,
        },
        'failed to project exposed command into ctx.agent',
      )
    }
  }

  private buildCommandToolEntry(
    descriptor: ExposedCommandToolDescriptor,
    override?: BridgeCommandAsToolOptions,
  ): ToolEntry<Record<string, unknown>, Record<string, unknown>> {
    return {
      name: descriptor.toolName,
      description: descriptor.description,
      inputSchema: descriptor.argsSchema,
      readOnly: false,
      destructive: isDestructiveRiskLevel(descriptor.riskLevel),
      concurrencySafe: false,
      riskLevel: descriptor.riskLevel,
      /* check-capabilities: dynamic */
      requiredCapabilities: descriptor.requiredCapabilities,
      needsApproval: override?.needsApproval ?? ToolApprovalPolicy.AUTO,
      deferred: override?.deferred ?? true,
      tags: Object.freeze([
        COMMAND_BRIDGE_TAG,
        `command:${descriptor.commandName}`,
        `owner:${descriptor.ownerPluginId}`,
      ]),
      execute: (resolvedInput, runCtx) =>
        this.executeProjectedCommand(descriptor, resolvedInput, runCtx),
    }
  }

  private async executeProjectedCommand(
    descriptor: ExposedCommandToolDescriptor,
    resolvedInput: Readonly<Record<string, unknown>>,
    runCtx: ToolRunContext,
  ): Promise<ToolExecutionResult> {
    runCtx.signal.throwIfAborted()
    const metadata = this.activeCallMetadata.get(
      buildCallMetadataKey(runCtx.turnId, runCtx.toolCallId),
    )
    const target = await resolveOriginChannelTarget(this.ctx, runCtx.sessionId, metadata)
    if (target === null) {
      return buildTextToolResult(
        false,
        `Cannot invoke command "${descriptor.commandName}": missing channel target for session "${runCtx.sessionId}"`,
        { errorCode: ToolErrorCode.EXECUTION_FAILED },
      )
    }

    const roles = extractRolesFromMetadata(metadata)
    const principal = await resolveAuthoritativeCommandPrincipal(
      this.ctx,
      runCtx.principal,
      target,
      roles,
    )
    const result = await this.commands.invokeProgrammatic({
      commandName: descriptor.commandName,
      rawArgs: { ...resolvedInput },
      target,
      principal,
      signal: runCtx.signal,
      source: InvocationSource.TOOL,
    })
    runCtx.signal.throwIfAborted()

    if (!result.ok) {
      return buildTextToolResult(false, result.text, {
        errorCode: result.errorCode ?? ToolErrorCode.EXECUTION_FAILED,
        metadata: Object.freeze({ commandName: descriptor.commandName }),
      })
    }

    return buildTextToolResult(true, result.text || COMMAND_OK_FALLBACK_TEXT, {
      metadata: Object.freeze({
        commandName: descriptor.commandName,
        output: result.output,
      }),
    })
  }

  private async resolveOrCreateCommandSession(
    inv: CommandInvocationContext<Record<string, unknown>>,
  ): Promise<string> {
    const conversationKey = inv.target.isDirect
      ? buildDirectConversationKey(
          inv.target.platform,
          inv.target.botId,
          inv.principal.userId,
          inv.principal.platformUid,
        )
      : buildChannelSharedConversationKey(
          inv.target.platform,
          inv.target.botId,
          inv.target.channelId,
        )

    const sessionRecord = await this.sessionLocks.runExclusive(conversationKey, async () => {
      const existing = await this.ctx.agent.findLatestSession(conversationKey)
      if (existing !== null) return existing
      return this.ctx.agent.createSession({
        conversationKey,
        platform: inv.target.platform,
        botId: inv.target.botId,
        channelId: inv.target.channelId,
        threadId: inv.target.threadId ?? null,
        ownerUserId: inv.principal.userId,
      })
    })
    this.onSessionTargetResolved?.(sessionRecord.id, Object.freeze({ ...inv.target }))
    return sessionRecord.id
  }

  private async executeExposedToolCommand(
    toolName: string,
    inv: CommandInvocationContext<Record<string, unknown>>,
  ): Promise<string> {
    const timestamp = this.now()
    const principalRef = buildPrincipalRefFromCommand(
      inv.principal,
      this.ctx.permissions.listLevels(),
    )
    const turnId = generateUuidV7(timestamp)
    const stepId = generateUuidV7(timestamp)
    const sessionId = await this.resolveOrCreateCommandSession(inv)
    const item = await this.ctx.agent.executeTool(
      {
        toolCallId: `${TOOL_COMMAND_CALL_PREFIX}${turnId}`,
        toolName,
        rawInput: { ...inv.args },
      },
      {
        sessionId,
        turnId,
        stepId,
        principal: principalRef,
        signal: inv.signal,
        metadata: Object.freeze({
          fusionTarget: inv.target,
          fusionScope: Object.freeze({
            platform: inv.target.platform,
            guildId: inv.target.guildId,
            channelId: inv.target.channelId,
          }),
          fusionRoles: inv.principal.roles,
        }),
      },
    )
    return formatToolResultForCommand(item.result)
  }
}

/**
 * Factory constructing and attaching a {@link CommandToolBridge}.
 *
 * @param options - Cordis context, active `CommandService`, and optional wall-clock.
 * @returns Active {@link CommandToolBridge}.
 */
export function createCommandToolBridge(options: CommandToolBridgeOptions): CommandToolBridge {
  return new CommandToolBridge(options)
}
