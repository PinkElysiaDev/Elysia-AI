import {
  type Disposable,
  ElysiaError,
  ErrorDomain,
  SessionUserError,
  type UserId,
} from '@elysia-ai/kernel'
import { z } from 'zod'
import { type FilterService, RuleScopeType } from '../filters/service.ts'
import type { I18nService } from '../i18n/service.ts'
import { IdentityErrorCode, type IdentityService } from '../identity/service.ts'
import { DefaultTier, type PermissionService } from '../permissions/service.ts'
import { RUNTIME_CHANNEL_ROUTING_CONFLICT_CODE } from '../runtime/routing.ts'
import type { RuntimeService } from '../runtime/service.ts'
import type { CommandInvocationContext, CommandService } from './service.ts'

const MS_PER_MINUTE = 60_000
const MIN_NON_EMPTY_LENGTH = 1
const HTTP_STATUS_BAD_REQUEST = 400
const HTTP_STATUS_FORBIDDEN = 403
const HTTP_STATUS_NOT_FOUND = 404
const HTTP_STATUS_CONFLICT = 409

/** Semantic capability identifiers enforced by the built-in operational command suite. */
export const ADMIN_OPS_CAPABILITY = {
  /** Issue or redeem one-time cross-platform identity bind codes (`/bind`). */
  IDENTITY_BIND: 'runtime:identity.bind',
  /** Unlink a secondary platform identity from the caller's unified account (`/unbind`). */
  IDENTITY_UNBIND: 'runtime:identity.unbind',
  /** Claim or release exclusive multi-bot channel ownership (`/claim`, `/unclaim`). */
  CHANNEL_CLAIM: 'runtime:channel.claim',
  /** Enable or disable a plugin in the current channel via `channel_rules` (`/plugin enable|disable`). */
  PLUGIN_RULE_MANAGE: 'runtime:plugin.manage',
} as const

/** Union of canonical {@link ADMIN_OPS_CAPABILITY} string values. */
export type AdminOpsCapability = (typeof ADMIN_OPS_CAPABILITY)[keyof typeof ADMIN_OPS_CAPABILITY]

/** Canonical command names registered by {@link registerAdminOpsCommands}. */
export const ADMIN_OPS_COMMAND_NAME = {
  BIND: 'bind',
  UNBIND: 'unbind',
  CLAIM: 'claim',
  UNCLAIM: 'unclaim',
  PLUGIN_ENABLE: 'plugin enable',
  PLUGIN_DISABLE: 'plugin disable',
} as const

/** Union of canonical {@link ADMIN_OPS_COMMAND_NAME} string values. */
export type AdminOpsCommandName =
  (typeof ADMIN_OPS_COMMAND_NAME)[keyof typeof ADMIN_OPS_COMMAND_NAME]

/** Zod v4 argument schema for `/bind [code]`. */
export const BindCommandArgsSchema = z.object({
  code: z
    .string()
    .trim()
    .min(MIN_NON_EMPTY_LENGTH)
    .optional()
    .describe('Optional 8-character one-time bind verification code to redeem')
    .meta({ positional: 0 }),
})

/** Zod v4 argument schema for `/unbind <platform>`. */
export const UnbindCommandArgsSchema = z.object({
  platform: z
    .string()
    .trim()
    .min(MIN_NON_EMPTY_LENGTH)
    .describe('Platform identifier to unlink from your unified account')
    .meta({ positional: 0 }),
})

/** Zod v4 argument schema for `/claim [botId]`. */
export const ClaimCommandArgsSchema = z.object({
  botId: z
    .string()
    .trim()
    .min(MIN_NON_EMPTY_LENGTH)
    .optional()
    .describe('Optional target botId to claim this channel')
    .meta({ positional: 0 }),
})

/** Zod v4 argument schema for `/plugin enable <pluginId>` and `/plugin disable <pluginId>`. */
export const PluginChannelRuleArgsSchema = z.object({
  pluginId: z
    .string()
    .trim()
    .min(MIN_NON_EMPTY_LENGTH)
    .describe('Target plugin entry ID to enable or disable in the current channel')
    .meta({ positional: 0 }),
})

/** Dependencies required by {@link registerAdminOpsCommands}. */
export interface AdminOpsCommandDeps {
  readonly commands: CommandService
  readonly identity: IdentityService
  readonly runtime: RuntimeService
  readonly permissions: PermissionService
  readonly filters: FilterService
  readonly i18n: I18nService
}

const ADMIN_OPS_I18N_ZH: Readonly<Record<string, unknown>> = Object.freeze({
  runtime: {
    identity: {
      bindCodeIssued:
        '一次性跨平台绑定码：{code}（有效期 {ttlMinutes} 分钟，切勿泄露给他人）。请在目标平台发送 /bind {code} 完成绑定。',
      bindSucceeded: '绑定成功！当前 {platform} 账号已关联至统一身份 {userId}。',
      bindCodeInvalid: '绑定码无效、已使用或已过期，请重新获取。',
      bindDirectOnly:
        '出于安全保护，/bind 仅允许在与机器人的私聊（直连会话）中执行，请切换至私聊重试。',
      bindRateLimited: '绑定码连续输错次数过多，已临时锁定，请在 {retryAfterSeconds} 秒后再试。',
      bindBlocked: '当前账号处于受限或封禁状态，无法执行跨平台绑定操作。',
      mergeConflict: '出于安全保护，禁止静默吞并高权、多平台或受限账号；请联系管理员处理。',
      selfBind: '无法将账号绑定到自身统一身份。',
      duplicatePlatform: '该统一账号已绑定平台 {platform} 的身份，禁止同平台重复绑定。',
      unboundAccount: '当前会话尚未关联统一身份账号，无法执行该操作。',
      platformNotBound: '你的统一账号尚未绑定平台 {platform}。',
      unlinkLastIdentity: '出于安全保护，禁止解绑账号的最后一个平台凭据身份。',
      unlinkForbidden: '无权解绑不属于当前操作者的平台身份。',
      unbindSucceeded: '已安全解绑平台 {platform} 的身份关联。',
    },
    command: {
      claimed: '已将当前频道独占认领给 Bot {botId}（primary-bot）。',
      unclaimed: '已释放当前频道的主响应 Bot 绑定（inherit）。',
      claimDirectUnsupported: '私聊会话无需执行频道认领操作。',
      claimBotNotFound: '目标 Bot "{botId}" 未在当前平台注册，无法认领频道。',
      pluginEnabled: '已在当前频道启用插件 "{pluginId}"。',
      pluginDisabled: '已在当前频道禁用插件 "{pluginId}"。',
    },
  },
})

const ADMIN_OPS_I18N_EN: Readonly<Record<string, unknown>> = Object.freeze({
  runtime: {
    identity: {
      bindCodeIssued:
        'One-time cross-platform bind code: {code} (valid for {ttlMinutes} min; do not share). Send /bind {code} on the target platform to finish binding.',
      bindSucceeded:
        'Account bound! This {platform} account is now linked to unified identity {userId}.',
      bindCodeInvalid: 'The bind verification code is invalid, already used, or expired.',
      bindDirectOnly:
        'For security, /bind can only be used in a direct message with the bot. Please switch to DM and try again.',
      bindRateLimited:
        'Too many failed bind attempts; temporarily locked. Try again in {retryAfterSeconds}s.',
      bindBlocked: 'Restricted or banned accounts cannot perform cross-platform binding.',
      mergeConflict:
        'Refusing to silently absorb a higher-privilege, multi-platform, or restricted account.',
      selfBind: 'Cannot bind an account to its own unified identity.',
      duplicatePlatform:
        'This unified account already has an identity bound on platform {platform}.',
      unboundAccount: 'Your current session is not linked to a unified user account.',
      platformNotBound:
        'Your unified account does not have a linked identity on platform {platform}.',
      unlinkLastIdentity:
        'Refusing to unlink the last remaining platform identity of this account.',
      unlinkForbidden: 'You cannot unlink a platform identity owned by another user.',
      unbindSucceeded: 'Successfully unlinked platform {platform} from your unified identity.',
    },
    command: {
      claimed: 'Channel claimed exclusively for bot {botId} (primary-bot).',
      unclaimed: 'Channel ownership has been released (inherit).',
      claimDirectUnsupported: 'Channel claiming is not applicable in direct messages.',
      claimBotNotFound: 'Target bot "{botId}" is not registered on this platform.',
      pluginEnabled: 'Enabled plugin "{pluginId}" in the current channel.',
      pluginDisabled: 'Disabled plugin "{pluginId}" in the current channel.',
    },
  },
})

function requireBoundUserId(inv: CommandInvocationContext<unknown>): UserId {
  if (inv.principal.userId !== null) return inv.principal.userId
  throw new SessionUserError({
    code: IdentityErrorCode.USER_NOT_FOUND,
    domain: ErrorDomain.RUNTIME,
    message: 'Unbound principal cannot perform account identity operations',
    httpStatus: HTTP_STATUS_BAD_REQUEST,
    userMessageKey: 'runtime.identity.unboundAccount',
  })
}

function createPlatformNotBoundError(platform: string): SessionUserError {
  return new SessionUserError({
    code: IdentityErrorCode.IDENTITY_NOT_FOUND,
    domain: ErrorDomain.RUNTIME,
    message: `Unified user has no linked identity on platform "${platform}"`,
    httpStatus: HTTP_STATUS_NOT_FOUND,
    userMessageKey: 'runtime.identity.platformNotBound',
    userMessageParams: { platform },
    details: { platform },
  })
}

function createBindDirectOnlyError(platform: string, channelId: string): SessionUserError {
  return new SessionUserError({
    code: IdentityErrorCode.BIND_DIRECT_ONLY,
    domain: ErrorDomain.PERM,
    message: '/bind is restricted to direct messages to prevent bind code exposure',
    httpStatus: HTTP_STATUS_FORBIDDEN,
    userMessageKey: 'runtime.identity.bindDirectOnly',
    details: { platform, channelId },
  })
}

async function handleBindCommand(
  identity: IdentityService,
  inv: CommandInvocationContext<z.infer<typeof BindCommandArgsSchema>>,
): Promise<string> {
  if (!inv.target.isDirect) {
    throw createBindDirectOnlyError(inv.target.platform, inv.target.channelId)
  }
  if (inv.args.code !== undefined) {
    const result = await identity.redeemBindCode({
      code: inv.args.code,
      platform: inv.principal.platform,
      platformUid: inv.principal.platformUid,
      username: inv.principal.displayName,
    })
    return inv.t('runtime.identity.bindSucceeded', {
      userId: result.userId,
      platform: inv.principal.platform,
    })
  }

  const userId = requireBoundUserId(inv)
  const ticket = await identity.createBindCode(userId, inv.principal.platform)
  const ttlMinutes = Math.max(1, Math.ceil(ticket.ttlMs / MS_PER_MINUTE))
  return inv.t('runtime.identity.bindCodeIssued', {
    code: ticket.code,
    ttlMinutes,
  })
}

async function handleUnbindCommand(
  identity: IdentityService,
  inv: CommandInvocationContext<z.infer<typeof UnbindCommandArgsSchema>>,
): Promise<string> {
  const userId = requireBoundUserId(inv)
  const identities = await identity.listIdentities(userId)
  const targetLink = identities.find((item) => item.platform === inv.args.platform)
  if (targetLink === undefined) {
    throw createPlatformNotBoundError(inv.args.platform)
  }

  const isUnlinked = await identity.unlinkPlatform(targetLink.platform, targetLink.platformUid, {
    expectedUserId: userId,
  })
  if (!isUnlinked) {
    throw createPlatformNotBoundError(inv.args.platform)
  }
  return inv.t('runtime.identity.unbindSucceeded', { platform: targetLink.platform })
}

async function handleClaimCommand(
  runtime: RuntimeService,
  inv: CommandInvocationContext<z.infer<typeof ClaimCommandArgsSchema>>,
): Promise<string> {
  if (inv.target.isDirect) {
    return inv.t('runtime.command.claimDirectUnsupported')
  }
  const targetBotId = inv.args.botId ?? inv.target.botId
  try {
    await runtime.routing.claim(inv.target.platform, inv.target.channelId, targetBotId)
  } catch (error: unknown) {
    if (error instanceof ElysiaError && error.code === RUNTIME_CHANNEL_ROUTING_CONFLICT_CODE) {
      throw new SessionUserError({
        code: RUNTIME_CHANNEL_ROUTING_CONFLICT_CODE,
        domain: ErrorDomain.RUNTIME,
        message: error.message,
        httpStatus: HTTP_STATUS_CONFLICT,
        userMessageKey: 'runtime.command.claimBotNotFound',
        userMessageParams: { botId: targetBotId },
        details: error.details,
      })
    }
    throw error
  }
  return inv.t('runtime.command.claimed', { botId: targetBotId })
}

async function handleUnclaimCommand(
  runtime: RuntimeService,
  inv: CommandInvocationContext<unknown>,
): Promise<string> {
  if (inv.target.isDirect) {
    return inv.t('runtime.command.claimDirectUnsupported')
  }
  await runtime.routing.unclaim(inv.target.platform, inv.target.channelId)
  return inv.t('runtime.command.unclaimed')
}

async function handlePluginChannelRuleCommand(
  filters: FilterService,
  isEnabled: boolean,
  inv: CommandInvocationContext<z.infer<typeof PluginChannelRuleArgsSchema>>,
): Promise<string> {
  const updatedBy = inv.principal.userId ?? `${inv.principal.platform}:${inv.principal.platformUid}`
  await filters.setChannelRule({
    scopeType: RuleScopeType.CHANNEL,
    scopeId: `${inv.target.platform}:${inv.target.channelId}`,
    pluginId: inv.args.pluginId,
    enabled: isEnabled,
    updatedBy,
  })
  const key = isEnabled ? 'runtime.command.pluginEnabled' : 'runtime.command.pluginDisabled'
  return inv.t(key, { pluginId: inv.args.pluginId })
}

function registerAdminOpsCapabilities(permissions: PermissionService): Disposable[] {
  return [
    permissions.registerCapability({
      id: ADMIN_OPS_CAPABILITY.IDENTITY_BIND,
      description: 'Generate or redeem one-time cross-platform identity bind codes',
      defaultTier: DefaultTier.MEMBER,
    }),
    permissions.registerCapability({
      id: ADMIN_OPS_CAPABILITY.IDENTITY_UNBIND,
      description: 'Safely unlink a secondary platform identity from the caller account',
      defaultTier: DefaultTier.MEMBER,
    }),
    permissions.registerCapability({
      id: ADMIN_OPS_CAPABILITY.CHANNEL_CLAIM,
      description: 'Claim or unclaim exclusive bot ownership for a channel',
      defaultTier: DefaultTier.ADMIN,
    }),
    permissions.registerCapability({
      id: ADMIN_OPS_CAPABILITY.PLUGIN_RULE_MANAGE,
      description: 'Enable or disable plugins for the current channel via dynamic channel_rules',
      defaultTier: DefaultTier.ADMIN,
    }),
  ]
}

function registerOpsCommandEntries(deps: AdminOpsCommandDeps): Disposable[] {
  return [
    deps.commands.register({
      name: ADMIN_OPS_COMMAND_NAME.BIND,
      aliases: ['绑定'],
      description: 'Generate a one-time cross-platform bind code or redeem an existing code',
      args: BindCommandArgsSchema,
      requiredCapabilities: [ADMIN_OPS_CAPABILITY.IDENTITY_BIND],
      handler: (inv) => handleBindCommand(deps.identity, inv),
    }),
    deps.commands.register({
      name: ADMIN_OPS_COMMAND_NAME.UNBIND,
      aliases: ['解绑'],
      description: 'Safely unlink a platform identity from your unified account',
      args: UnbindCommandArgsSchema,
      requiredCapabilities: [ADMIN_OPS_CAPABILITY.IDENTITY_UNBIND],
      handler: (inv) => handleUnbindCommand(deps.identity, inv),
    }),
    deps.commands.register({
      name: ADMIN_OPS_COMMAND_NAME.CLAIM,
      description: 'Claim this channel exclusively for a bot (primary-bot)',
      args: ClaimCommandArgsSchema,
      requiredCapabilities: [ADMIN_OPS_CAPABILITY.CHANNEL_CLAIM],
      handler: (inv) => handleClaimCommand(deps.runtime, inv),
    }),
    deps.commands.register({
      name: ADMIN_OPS_COMMAND_NAME.UNCLAIM,
      description: 'Release exclusive bot ownership for this channel (inherit)',
      requiredCapabilities: [ADMIN_OPS_CAPABILITY.CHANNEL_CLAIM],
      handler: (inv) => handleUnclaimCommand(deps.runtime, inv),
    }),
    deps.commands.register({
      name: ADMIN_OPS_COMMAND_NAME.PLUGIN_ENABLE,
      description: 'Enable a plugin entry in the current channel via channel_rules',
      args: PluginChannelRuleArgsSchema,
      requiredCapabilities: [ADMIN_OPS_CAPABILITY.PLUGIN_RULE_MANAGE],
      handler: (inv) => handlePluginChannelRuleCommand(deps.filters, true, inv),
    }),
    deps.commands.register({
      name: ADMIN_OPS_COMMAND_NAME.PLUGIN_DISABLE,
      description: 'Disable a plugin entry in the current channel via channel_rules',
      args: PluginChannelRuleArgsSchema,
      requiredCapabilities: [ADMIN_OPS_CAPABILITY.PLUGIN_RULE_MANAGE],
      handler: (inv) => handlePluginChannelRuleCommand(deps.filters, false, inv),
    }),
  ]
}

/**
 * Register the built-in cross-platform operational command suite (`/bind`, `/unbind`,
 * `/claim`, `/unclaim`, `/plugin enable`, `/plugin disable`), their semantic
 * `ctx.permissions` capabilities, and localized `zh-CN`/`en` messages.
 *
 * Every command strictly enforces authorization through `ctx.permissions` with zero
 * hardcoded rank checks or bypasses.
 *
 * @param deps - Runtime, command, identity, permission, filter, and i18n service collaborators.
 * @returns Idempotent {@link Disposable} unregistering all commands, capabilities, and locales.
 */
export function registerAdminOpsCommands(deps: AdminOpsCommandDeps): Disposable {
  const disposers: Disposable[] = [
    deps.i18n.define('zh-CN', ADMIN_OPS_I18N_ZH),
    deps.i18n.define('en', ADMIN_OPS_I18N_EN),
    ...registerAdminOpsCapabilities(deps.permissions),
    ...registerOpsCommandEntries(deps),
  ]

  let isDisposed = false
  return () => {
    if (isDisposed) return
    isDisposed = true
    for (const dispose of disposers.reverse()) {
      dispose()
    }
  }
}
