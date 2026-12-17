import {
  type AdminApprovalTarget,
  type AdminApprovalTargetResolver,
  BotAgentFusionService,
  type BotAgentFusionServiceOptions,
} from '@elysia-ai/bot-agent'
import {
  type Context,
  definePlugin,
  type FusionConfig,
  FusionConfigSchema,
  HOST_RUNTIME_SERVICE_KEY,
  type HostRuntimeContext,
  type KernelPlugin,
  type PluginDefinition,
  type SecretRedactor,
} from '@elysia-ai/kernel'
import { type ChannelTarget, LoginStatus, type ProtocolService } from '@elysia-ai/protocol'
import type { AdminIdentityRecord, IdentityService, PermissionService } from '@elysia-ai/runtime'

/** Canonical workspace package identifier for `@elysia-ai/plugin-bot-agent`. */
export const PLUGIN_BOT_AGENT_PACKAGE_NAME = '@elysia-ai/plugin-bot-agent' as const

const FUSION_SERVICE_KEY = 'fusion' as const
const IDENTITY_SERVICE_KEY = 'identity' as const
const PROTOCOL_SERVICE_KEY = 'protocol' as const
const PERMISSIONS_SERVICE_KEY = 'permissions' as const
const DEFAULT_ADMIN_APPROVAL_MIN_RANK = 100

/** Authoritative Zod v4 configuration schema for the built-in Bot-Agent Fusion system plugin. */
export const Config = FusionConfigSchema

function resolveAdminMinimumRank(permissions: PermissionService | undefined): number {
  if (permissions === undefined || typeof permissions.listLevels !== 'function') {
    return DEFAULT_ADMIN_APPROVAL_MIN_RANK
  }
  let minAdminRank: number | undefined
  for (const level of permissions.listLevels()) {
    if (level.tierAlias === 'admin' || level.tierAlias === 'owner') {
      minAdminRank = minAdminRank === undefined ? level.rank : Math.min(minAdminRank, level.rank)
    }
  }
  return minAdminRank ?? DEFAULT_ADMIN_APPROVAL_MIN_RANK
}

function selectPreferredAdminTarget(
  identities: readonly AdminIdentityRecord[],
  onlineBotIdsByPlatform: ReadonlyMap<string, readonly string[]>,
  originTarget: ChannelTarget | null,
): AdminApprovalTarget | null {
  const ordered =
    originTarget !== null
      ? [
          ...identities.filter((item) => item.platform === originTarget.platform),
          ...identities.filter((item) => item.platform !== originTarget.platform),
        ]
      : identities

  for (const identity of ordered) {
    const botIds = onlineBotIdsByPlatform.get(identity.platform)
    if (botIds === undefined || botIds.length === 0) continue
    const preferredBotId =
      originTarget !== null &&
      originTarget.platform === identity.platform &&
      botIds.includes(originTarget.botId)
        ? originTarget.botId
        : botIds[0]
    if (preferredBotId === undefined) continue
    return Object.freeze({
      adminUserId: identity.userId,
      target: Object.freeze({
        platform: identity.platform,
        botId: preferredBotId,
        channelId: identity.platformUid,
        isDirect: true,
      }),
    })
  }
  return null
}

/**
 * Create a cross-channel admin approval target resolver reading live identity, protocol,
 * and permission services from the provided Cordis context.
 *
 * @param ctx - Active Cordis context.
 * @returns Async {@link AdminApprovalTargetResolver}.
 */
export function createAdminApprovalTargetResolver(ctx: Context): AdminApprovalTargetResolver {
  return async (_event, originTarget) => {
    const identitySvc = ctx.get(IDENTITY_SERVICE_KEY, true) as IdentityService | undefined
    const protocolSvc = ctx.get(PROTOCOL_SERVICE_KEY, true) as ProtocolService | undefined
    const permissionsSvc = ctx.get(PERMISSIONS_SERVICE_KEY, true) as PermissionService | undefined
    if (identitySvc === undefined || protocolSvc === undefined) return Object.freeze([])

    const onlineBots = protocolSvc.listBots({ status: LoginStatus.ONLINE })
    if (onlineBots.length === 0) return Object.freeze([])

    const onlineBotIdsByPlatform = new Map<string, string[]>()
    for (const bot of onlineBots) {
      const list = onlineBotIdsByPlatform.get(bot.platform) ?? []
      list.push(bot.botId)
      onlineBotIdsByPlatform.set(bot.platform, list)
    }

    const minRank = resolveAdminMinimumRank(permissionsSvc)
    const adminIdentities = await identitySvc.listAdminIdentities(minRank)
    const identitiesByUser = new Map<string, AdminIdentityRecord[]>()
    for (const record of adminIdentities) {
      const list = identitiesByUser.get(record.userId) ?? []
      list.push(record)
      identitiesByUser.set(record.userId, list)
    }

    const targets: AdminApprovalTarget[] = []
    for (const userIdentities of identitiesByUser.values()) {
      const selected = selectPreferredAdminTarget(
        userIdentities,
        onlineBotIdsByPlatform,
        originTarget,
      )
      if (selected !== null) targets.push(selected)
    }
    return Object.freeze(targets)
  }
}

/**
 * Assemble {@link BotAgentFusionServiceOptions} with shared secret redaction and
 * cross-channel admin approval resolution.
 *
 * @param ctx - Active Cordis context.
 * @param redactor - Optional shared secret redactor.
 * @returns Options ready for mounting {@link BotAgentFusionService}.
 */
export function buildFusionServiceOptions(
  ctx: Context,
  redactor?: SecretRedactor,
): BotAgentFusionServiceOptions {
  // Omit static `config` so BotAgentFusionService hot-reads `ctx.config.getSnapshot().data.fusion`
  // and inherits `runtime.nicknames` on L0 updates.
  return {
    ...(redactor !== undefined ? { redactor } : {}),
    resolveAdminTargets: createAdminApprovalTargetResolver(ctx),
  }
}

/** Built-in `@elysia-ai/plugin-bot-agent` system plugin mounting `BotAgentFusionService`. */
export const botAgentPlugin: PluginDefinition<FusionConfig> = definePlugin({
  name: 'plugin-bot-agent',
  inject: ['config', 'runtime', 'agent'] as const,
  Config: FusionConfigSchema,
  async apply(ctx: Context): Promise<void> {
    if (ctx.get(FUSION_SERVICE_KEY, true) !== undefined) return
    const hostRuntime = ctx.get(HOST_RUNTIME_SERVICE_KEY, true) as HostRuntimeContext | undefined
    await Promise.resolve(
      ctx.plugin(
        BotAgentFusionService as KernelPlugin<Record<string, unknown>>,
        buildFusionServiceOptions(ctx, hostRuntime?.redactor) as Record<string, unknown>,
      ),
    )
  },
  onConfigUpdate(): void {
    // L0 fusion settings are hot-read dynamically from ctx.config.getSnapshot().data.fusion.
  },
})

export default botAgentPlugin
