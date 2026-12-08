/**
 * Cross-platform jukebox commands (`ctx.commands` with `exposeAsTool: true`), permission
 * capability declarations (`ctx.permissions`), and optional prefix-less Bilibili danmaku
 * trigger bridging for `@elysia-ai/plugin-jukebox`.
 */

import type { Context, Disposable } from '@elysia-ai/kernel'
import { h } from '@elysia-ai/protocol'
import {
  type CommandInvocationContext,
  type CommandService,
  DefaultTier,
  handled,
  type IdentityService,
  type InboundSession,
  MiddlewareOrder,
  type PermissionScope,
  type PermissionService,
  type RuntimeService,
  ToolRiskLevel,
} from '@elysia-ai/runtime'
import { z } from 'zod'
import {
  JukeboxBlockMatchMode,
  JukeboxBlockTarget,
  type JukeboxServiceApi,
  type JukeboxSnapshot,
  MusicSourceKindSchema,
} from './config.ts'
import { extractSongRefFromOfficialUrl } from './sources/index.ts'
import { identifySourceByUrl } from './ssrf-guard.ts'

/** Permission capability required to request songs via `/点歌`. */
export const JUKEBOX_CAPABILITY_REQUEST = 'jukebox.request' as const

/** Permission capability required to skip or vote-skip via `/切歌`. */
export const JUKEBOX_CAPABILITY_SKIP = 'jukebox.skip' as const

/** Permission capability required to cancel one's own pending request via `/撤回点歌`. */
export const JUKEBOX_CAPABILITY_CANCEL_OWN = 'jukebox.cancel_own' as const

/** Administrative permission capability required for `/拉黑歌曲`, force-skip, and queue moderation. */
export const JUKEBOX_CAPABILITY_MANAGE = 'jukebox.manage' as const

/** Agent tool identifier exposed for `/点歌`. */
export const JUKEBOX_TOOL_REQUEST_SONG = 'jukebox.request_song' as const

/** Agent tool identifier exposed for `/切歌`. */
export const JUKEBOX_TOOL_SKIP_CURRENT = 'jukebox.skip_current' as const

/** Agent tool identifier exposed for `/撤回点歌`. */
export const JUKEBOX_TOOL_CANCEL_OWN = 'jukebox.cancel_own_song' as const

/** Agent tool identifier exposed for `/队列`. */
export const JUKEBOX_TOOL_GET_QUEUE = 'jukebox.get_queue' as const

const BILILIVE_PLATFORM_NAME = 'bililive'
const RUNTIME_SERVICE_KEY = 'runtime'
const DANMAKU_MIDDLEWARE_ORDER = MiddlewareOrder.COMMANDS + 5
const DANMAKU_MIDDLEWARE_NAME = 'jukebox:bililive-bare-commands'
const MAX_DISPLAY_QUEUE_ITEMS = 10
const NUMERIC_SONG_ID_PATTERN = /^\d{3,16}$/

const BARE_BILILIVE_EXACT_TRIGGERS: ReadonlySet<string> = new Set([
  '切歌',
  '撤回点歌',
  '队列',
  '当前播放',
])
const BARE_BILILIVE_PREFIX_TRIGGERS: readonly string[] = Object.freeze(['点歌 ', '切歌 '])

const RequestSongArgsSchema = z.object({
  query: z
    .string()
    .trim()
    .min(1)
    .meta({ positional: 0, rest: true, placeholder: '歌名/歌手/链接' })
    .describe('Song title, artist, song ID, or official HTTPS music URL to enqueue.'),
  source: MusicSourceKindSchema.optional()
    .meta({ short: 's' })
    .describe('Optional specific music source to search.'),
})

const SkipSongArgsSchema = z.object({
  reason: z
    .string()
    .trim()
    .optional()
    .meta({ positional: 0, rest: true, placeholder: '切歌原因' })
    .describe('Optional skip reason recorded in play history.'),
})

const EmptyCommandArgsSchema = z.object({})

const BlockSongArgsSchema = z.object({
  target: z
    .string()
    .trim()
    .min(1)
    .meta({ positional: 0, rest: true, placeholder: '关键词/歌曲ID/链接' })
    .describe('Blocked song keyword, artist keyword, song ID, or URL.'),
  source: MusicSourceKindSchema.optional()
    .meta({ short: 's' })
    .describe('Optional music source scope for this blacklist rule.'),
  reason: z
    .string()
    .trim()
    .optional()
    .meta({ short: 'r' })
    .describe('Optional human-readable block reason.'),
})

/**
 * Dependencies required to mount jukebox permissions and commands.
 */
export interface RegisterJukeboxCommandsDeps {
  readonly ctx: Context
  readonly jukebox: JukeboxServiceApi
  readonly commands: CommandService
  readonly permissions: PermissionService
  readonly identity: IdentityService
}

function buildPermissionScope(invocation: CommandInvocationContext<unknown>): PermissionScope {
  return {
    platform: invocation.target.platform,
    guildId: invocation.target.guildId ?? null,
    channelId: invocation.target.channelId,
  }
}

async function resolveActorUserId(
  invocation: CommandInvocationContext<unknown>,
  identity: IdentityService,
): Promise<string> {
  if (invocation.principal.userId !== null) return invocation.principal.userId
  const provisioned = await identity.resolveOrCreateAccount({
    platform: invocation.principal.platform,
    platformUid: invocation.principal.platformUid,
    displayName: invocation.principal.displayName,
    isBot: invocation.principal.isBot,
  })
  return provisioned.id
}

function formatQueueSnapshotSummary(snapshot: JukeboxSnapshot): string {
  const lines: string[] = []
  if (snapshot.current === null) {
    lines.push('当前没有正在播放的歌曲。')
  } else {
    const pauseTag = snapshot.paused ? ' [已暂停]' : ''
    const artistPart = snapshot.current.artist.length > 0 ? ` - ${snapshot.current.artist}` : ''
    lines.push(
      `正在播放${pauseTag}：${snapshot.current.title}${artistPart}（点歌人：${snapshot.current.userName}）`,
    )
  }

  if (snapshot.queue.length === 0) {
    lines.push('待播队列为空。')
    return lines.join('\n')
  }

  lines.push(`待播队列（共 ${String(snapshot.queue.length)} 首）：`)
  for (const [index, item] of snapshot.queue.slice(0, MAX_DISPLAY_QUEUE_ITEMS).entries()) {
    const artistPart = item.artist.length > 0 ? ` - ${item.artist}` : ''
    const priorityTag = item.priority > 0 ? ' [插队]' : ''
    lines.push(`${String(index + 1)}. ${item.title}${artistPart}${priorityTag}（${item.userName}）`)
  }
  return lines.join('\n')
}

function isBareBililiveJukeboxTrigger(trimmedText: string): boolean {
  if (BARE_BILILIVE_EXACT_TRIGGERS.has(trimmedText)) return true
  return BARE_BILILIVE_PREFIX_TRIGGERS.some((prefix) => trimmedText.startsWith(prefix))
}

function registerJukeboxCapabilities(permissions: PermissionService): readonly Disposable[] {
  return [
    permissions.registerCapability({
      id: JUKEBOX_CAPABILITY_REQUEST,
      description: 'Request and enqueue songs into the jukebox playback queue',
      defaultTier: DefaultTier.GUEST,
    }),
    permissions.registerCapability({
      id: JUKEBOX_CAPABILITY_SKIP,
      description: 'Skip own requested track or cast a vote-skip on the current song',
      defaultTier: DefaultTier.GUEST,
    }),
    permissions.registerCapability({
      id: JUKEBOX_CAPABILITY_CANCEL_OWN,
      description: 'Cancel the caller most recently requested pending song',
      defaultTier: DefaultTier.GUEST,
    }),
    permissions.registerCapability({
      id: JUKEBOX_CAPABILITY_MANAGE,
      description: 'Manage jukebox queue, force-skip tracks, and edit song blacklists',
      defaultTier: DefaultTier.MODERATOR,
    }),
  ]
}

function registerRequestSongCommand(deps: RegisterJukeboxCommandsDeps): Disposable {
  return deps.commands.register({
    name: '点歌',
    aliases: ['request', 'jukebox-request'],
    description: '搜索歌曲并加入点歌队列',
    args: RequestSongArgsSchema,
    requiredCapabilities: [JUKEBOX_CAPABILITY_REQUEST],
    exposeAsTool: true,
    toolName: JUKEBOX_TOOL_REQUEST_SONG,
    toolDescription:
      'Search a song by title, artist, ID, or official URL and add it to the jukebox queue.',
    riskLevel: ToolRiskLevel.LOW,
    handler: async (invocation) => {
      const userId = await resolveActorUserId(invocation, deps.identity)
      const isPrivileged = await deps.permissions.check(
        invocation.principal,
        JUKEBOX_CAPABILITY_MANAGE,
        buildPermissionScope(invocation),
      )
      const queued = await deps.jukebox.enqueue({
        queryOrTrack: invocation.args.query,
        userId,
        userName: invocation.principal.displayName,
        source: invocation.args.source,
        isPrivileged,
      })
      const artistPart = queued.artist.length > 0 ? ` - ${queued.artist}` : ''
      const statusText = queued.state === 'playing' ? '已开始播放' : '已加入点歌队列'
      return `${statusText}：${queued.title}${artistPart}（来源：${queued.source}）`
    },
  })
}

function registerSkipSongCommand(deps: RegisterJukeboxCommandsDeps): Disposable {
  return deps.commands.register({
    name: '切歌',
    aliases: ['skip', 'jukebox-skip'],
    description: '跳过当前正在播放的歌曲（本人/管理员立即切歌，其他观众参与投票切歌）',
    args: SkipSongArgsSchema,
    requiredCapabilities: [JUKEBOX_CAPABILITY_SKIP],
    exposeAsTool: true,
    toolName: JUKEBOX_TOOL_SKIP_CURRENT,
    toolDescription: 'Skip the currently playing song in the jukebox or cast a vote to skip it.',
    riskLevel: ToolRiskLevel.LOW,
    handler: async (invocation) => {
      const snapshot = deps.jukebox.getSnapshot()
      if (snapshot.current === null) return '当前没有正在播放的歌曲。'

      const userId = await resolveActorUserId(invocation, deps.identity)
      const isManager = await deps.permissions.check(
        invocation.principal,
        JUKEBOX_CAPABILITY_MANAGE,
        buildPermissionScope(invocation),
      )
      const canSkipImmediately =
        isManager || snapshot.current.isIdle || snapshot.current.userId === userId
      if (canSkipImmediately) {
        const skippedTitle = snapshot.current.title
        await deps.jukebox.skip(invocation.args.reason ?? 'command')
        return `已切歌：${skippedTitle}`
      }

      const vote = await deps.jukebox.voteSkip(userId)
      if (vote.isSkipped) {
        return `投票切歌通过（${String(vote.voteCount)}/${String(vote.threshold)}），已切歌。`
      }
      if (vote.isDuplicateVote) {
        return `你已投过切歌票（当前 ${String(vote.voteCount)}/${String(vote.threshold)}）。`
      }
      return `已投票切歌（${String(vote.voteCount)}/${String(vote.threshold)}）。`
    },
  })
}

function registerCancelOwnCommand(deps: RegisterJukeboxCommandsDeps): Disposable {
  return deps.commands.register({
    name: '撤回点歌',
    aliases: ['cancel-song', 'jukebox-cancel'],
    description: '撤回自己最近点播且尚未播放的歌曲',
    args: EmptyCommandArgsSchema,
    requiredCapabilities: [JUKEBOX_CAPABILITY_CANCEL_OWN],
    exposeAsTool: true,
    toolName: JUKEBOX_TOOL_CANCEL_OWN,
    toolDescription: 'Cancel the calling user most recently requested pending song.',
    riskLevel: ToolRiskLevel.LOW,
    handler: async (invocation) => {
      const userId = await resolveActorUserId(invocation, deps.identity)
      const removed = await deps.jukebox.cancelOwnLatest(userId)
      if (removed === null) return '当前队列中没有你待播的点歌记录。'
      return `已撤回点歌：${removed.title}`
    },
  })
}

function registerQueueCommand(deps: RegisterJukeboxCommandsDeps): Disposable {
  return deps.commands.register({
    name: '队列',
    aliases: ['当前播放', 'queue', 'nowplaying', 'np'],
    description: '查看当前播放曲目与待播点歌队列',
    args: EmptyCommandArgsSchema,
    requiredCapabilities: [],
    exposeAsTool: true,
    toolName: JUKEBOX_TOOL_GET_QUEUE,
    toolDescription: 'Get the currently playing song and pending songs in the jukebox queue.',
    riskLevel: ToolRiskLevel.LOW,
    handler: () => formatQueueSnapshotSummary(deps.jukebox.getSnapshot()),
  })
}

function registerBlockSongCommand(deps: RegisterJukeboxCommandsDeps): Disposable {
  return deps.commands.register({
    name: '拉黑歌曲',
    aliases: ['block-song', 'jukebox-block'],
    description: '新增点歌黑名单规则并自动清理队列中的命中曲目',
    args: BlockSongArgsSchema,
    requiredCapabilities: [JUKEBOX_CAPABILITY_MANAGE],
    exposeAsTool: false,
    handler: async (invocation) => {
      const rawTarget = invocation.args.target
      const extractedUrlRef = extractSongRefFromOfficialUrl(rawTarget)
      const isNumericId = extractedUrlRef === null && NUMERIC_SONG_ID_PATTERN.test(rawTarget)
      const createdBy = invocation.principal.userId ?? invocation.principal.displayName
      const rule =
        extractedUrlRef !== null
          ? await deps.jukebox.addBlockRule({
              source: invocation.args.source ?? extractedUrlRef.source,
              songId: extractedUrlRef.songId,
              pattern: '',
              target: JukeboxBlockTarget.SONG,
              matchMode: JukeboxBlockMatchMode.EXACT,
              reason: invocation.args.reason ?? '',
              createdBy,
            })
          : await deps.jukebox.addBlockRule({
              source: invocation.args.source ?? identifySourceByUrl(rawTarget) ?? '',
              songId: isNumericId ? rawTarget : '',
              pattern: isNumericId ? '' : rawTarget,
              target: isNumericId ? JukeboxBlockTarget.SONG : JukeboxBlockTarget.ANY,
              matchMode: JukeboxBlockMatchMode.CONTAINS,
              reason: invocation.args.reason ?? '',
              createdBy,
            })
      return `已拉黑歌曲规则（ID: ${rule.id}）：${rule.songId || rule.pattern}`
    },
  })
}

function registerOptionalBililiveShortcutMiddleware(
  ctx: Context,
  commands: CommandService,
): Disposable | null {
  const runtime = ctx.get(RUNTIME_SERVICE_KEY, true) as RuntimeService | undefined
  if (runtime === undefined || typeof runtime.middleware !== 'function') return null

  return runtime.middleware(
    async (session: InboundSession, next) => {
      if (session.platform !== BILILIVE_PLATFORM_NAME) return next()
      const plainText = h.toPlainText(session.elements).trim()
      if (!isBareBililiveJukeboxTrigger(plainText)) return next()

      const response = await commands.execute(session, [h.text(`/${plainText}`)])
      if (response !== null) {
        await session.reply(response)
      }
      return handled()
    },
    { order: DANMAKU_MIDDLEWARE_ORDER, name: DANMAKU_MIDDLEWARE_NAME },
  )
}

/**
 * Register all standard jukebox permissions, `exposeAsTool`-enabled commands, and optional
 * prefix-less Bilibili Live danmaku command triggers.
 *
 * @param deps - Service context, jukebox API, and injected runtime services.
 * @returns Composite {@link Disposable} tearing down all registrations cleanly.
 */
export function registerJukeboxCommands(deps: RegisterJukeboxCommandsDeps): Disposable {
  const disposers: Disposable[] = [
    ...registerJukeboxCapabilities(deps.permissions),
    registerRequestSongCommand(deps),
    registerSkipSongCommand(deps),
    registerCancelOwnCommand(deps),
    registerQueueCommand(deps),
    registerBlockSongCommand(deps),
  ]

  const shortcutDisposer = registerOptionalBililiveShortcutMiddleware(deps.ctx, deps.commands)
  if (shortcutDisposer !== null) {
    disposers.push(shortcutDisposer)
  }

  return () => {
    for (const dispose of disposers.reverse()) {
      dispose()
    }
  }
}
