/**
 * Declarative cross-platform protocol capability metadata table (`ProtocolMethods`)
 * and prototype-diff feature introspection (`detectBotFeatures`).
 */

/**
 * Functional domain categories grouping cross-platform protocol methods.
 */
export const MethodCategory = {
  MESSAGE: 'message',
  CHANNEL: 'channel',
  GUILD: 'guild',
  MEMBER: 'member',
  REACTION: 'reaction',
  UPLOAD: 'upload',
  INTERACTION: 'interaction',
  LOGIN: 'login',
  USER: 'user',
  REQUEST: 'request',
} as const

/** Union of all canonical {@link MethodCategory} string values. */
export type MethodCategory = (typeof MethodCategory)[keyof typeof MethodCategory]

/**
 * Declarative metadata record describing a single cross-platform protocol action.
 *
 * Serves as the single source of truth for `bot.features` self-detection,
 * Satori v1 server route dispatch, and remote client proxy binding.
 */
export interface ProtocolMethodSpec {
  /** Satori v1 HTTP endpoint suffix (e.g. `'message.create'` maps to `POST /v1/message.create`). */
  readonly satoriMethod: string
  /** Corresponding standard method name on the {@link Bot} class hierarchy. */
  readonly botMethod: string
  /** Functional domain category of this method. */
  readonly category: MethodCategory
  /** Whether automated callers may safely retry this method idempotently. */
  readonly idempotent: boolean
  /** Whether binary payloads should upgrade to `multipart/form-data`. */
  readonly multipart?: boolean
  /** Concise human-readable description of the protocol action. */
  readonly description: string
}

/**
 * Authoritative single-source-of-truth table of all 32 standard cross-platform
 * protocol methods supported across Elysia-AI adapters and Satori federation.
 */
export const ProtocolMethods = {
  'message.create': {
    satoriMethod: 'message.create',
    botMethod: 'createMessage',
    category: MethodCategory.MESSAGE,
    idempotent: false,
    description: 'Send a standard message to a target channel and return sent message records',
  },
  'message.get': {
    satoriMethod: 'message.get',
    botMethod: 'getMessage',
    category: MethodCategory.MESSAGE,
    idempotent: true,
    description: 'Fetch a single message by ID',
  },
  'message.update': {
    satoriMethod: 'message.update',
    botMethod: 'editMessage',
    category: MethodCategory.MESSAGE,
    idempotent: true,
    description: 'Edit a previously sent message in place for streaming or status updates',
  },
  'message.delete': {
    satoriMethod: 'message.delete',
    botMethod: 'deleteMessage',
    category: MethodCategory.MESSAGE,
    idempotent: true,
    description: 'Recall or delete a message by ID',
  },
  'message.list': {
    satoriMethod: 'message.list',
    botMethod: 'listMessages',
    category: MethodCategory.MESSAGE,
    idempotent: true,
    description: 'List historical channel messages with cursor pagination',
  },

  'channel.get': {
    satoriMethod: 'channel.get',
    botMethod: 'getChannel',
    category: MethodCategory.CHANNEL,
    idempotent: true,
    description: 'Fetch channel metadata',
  },
  'channel.list': {
    satoriMethod: 'channel.list',
    botMethod: 'listChannels',
    category: MethodCategory.CHANNEL,
    idempotent: true,
    description: 'List channels within a guild with cursor pagination',
  },
  'channel.create': {
    satoriMethod: 'channel.create',
    botMethod: 'createChannel',
    category: MethodCategory.CHANNEL,
    idempotent: false,
    description: 'Create a sub-channel or discussion thread',
  },
  'channel.update': {
    satoriMethod: 'channel.update',
    botMethod: 'updateChannel',
    category: MethodCategory.CHANNEL,
    idempotent: true,
    description: 'Update channel title or topic metadata',
  },
  'channel.delete': {
    satoriMethod: 'channel.delete',
    botMethod: 'deleteChannel',
    category: MethodCategory.CHANNEL,
    idempotent: true,
    description: 'Delete a channel',
  },
  'channel.mute': {
    satoriMethod: 'channel.mute',
    botMethod: 'muteChannel',
    category: MethodCategory.CHANNEL,
    idempotent: true,
    description: 'Enable or disable channel-wide mute',
  },

  'guild.get': {
    satoriMethod: 'guild.get',
    botMethod: 'getGuild',
    category: MethodCategory.GUILD,
    idempotent: true,
    description: 'Fetch guild details',
  },
  'guild.list': {
    satoriMethod: 'guild.list',
    botMethod: 'listGuilds',
    category: MethodCategory.GUILD,
    idempotent: true,
    description: 'List guilds joined by this bot with cursor pagination',
  },
  'guild.member.get': {
    satoriMethod: 'guild.member.get',
    botMethod: 'getGuildMember',
    category: MethodCategory.MEMBER,
    idempotent: true,
    description: 'Fetch guild member profile',
  },
  'guild.member.list': {
    satoriMethod: 'guild.member.list',
    botMethod: 'listGuildMembers',
    category: MethodCategory.MEMBER,
    idempotent: true,
    description: 'List guild members with cursor pagination',
  },
  'guild.member.kick': {
    satoriMethod: 'guild.member.kick',
    botMethod: 'kickGuildMember',
    category: MethodCategory.MEMBER,
    idempotent: false,
    description: 'Remove a member from a guild',
  },
  'guild.member.mute': {
    satoriMethod: 'guild.member.mute',
    botMethod: 'muteGuildMember',
    category: MethodCategory.MEMBER,
    idempotent: true,
    description: 'Mute or unmute a guild member',
  },
  'guild.member.nick': {
    satoriMethod: 'guild.member.nick',
    botMethod: 'setGuildMemberNick',
    category: MethodCategory.MEMBER,
    idempotent: true,
    description: 'Set or clear a guild member nickname',
  },
  'guild.role.list': {
    satoriMethod: 'guild.role.list',
    botMethod: 'listGuildRoles',
    category: MethodCategory.MEMBER,
    idempotent: true,
    description: 'List roles defined in a guild',
  },
  'guild.role.set': {
    satoriMethod: 'guild.role.set',
    botMethod: 'setGuildMemberRole',
    category: MethodCategory.MEMBER,
    idempotent: true,
    description: 'Assign a guild role to a member',
  },
  'guild.role.unset': {
    satoriMethod: 'guild.role.unset',
    botMethod: 'unsetGuildMemberRole',
    category: MethodCategory.MEMBER,
    idempotent: true,
    description: 'Revoke a guild role from a member',
  },

  'reaction.create': {
    satoriMethod: 'reaction.create',
    botMethod: 'createReaction',
    category: MethodCategory.REACTION,
    idempotent: true,
    description: 'Add an emoji reaction to a message',
  },
  'reaction.delete': {
    satoriMethod: 'reaction.delete',
    botMethod: 'deleteReaction',
    category: MethodCategory.REACTION,
    idempotent: true,
    description: 'Remove an emoji reaction from a message',
  },
  'reaction.list': {
    satoriMethod: 'reaction.list',
    botMethod: 'listReactions',
    category: MethodCategory.REACTION,
    idempotent: true,
    description: 'List users who reacted with a given emoji',
  },

  'upload.create': {
    satoriMethod: 'upload.create',
    botMethod: 'uploadMedia',
    category: MethodCategory.UPLOAD,
    idempotent: false,
    multipart: true,
    description: 'Upload binary media and return a platform-addressable URI',
  },

  'interaction.reply': {
    satoriMethod: 'interaction.reply',
    botMethod: 'replyInteraction',
    category: MethodCategory.INTERACTION,
    idempotent: false,
    description: 'Acknowledge and reply to a button, slash command, or form interaction',
  },
  'interaction.update': {
    satoriMethod: 'interaction.update',
    botMethod: 'updateInteractionMessage',
    category: MethodCategory.INTERACTION,
    idempotent: true,
    description: 'Update an interactive card message in place after interaction handling',
  },

  'login.get': {
    satoriMethod: 'login.get',
    botMethod: 'getLogin',
    category: MethodCategory.LOGIN,
    idempotent: true,
    description: 'Fetch current bot login state and capability snapshot',
  },
  'user.get': {
    satoriMethod: 'user.get',
    botMethod: 'getUser',
    category: MethodCategory.USER,
    idempotent: true,
    description: 'Fetch user profile by user ID',
  },
  'friend.list': {
    satoriMethod: 'friend.list',
    botMethod: 'listFriends',
    category: MethodCategory.USER,
    idempotent: true,
    description: 'List bot friends with cursor pagination',
  },
  'friend.approve': {
    satoriMethod: 'friend.approve',
    botMethod: 'approveFriendRequest',
    category: MethodCategory.REQUEST,
    idempotent: false,
    description: 'Approve or reject an incoming friend request',
  },
  'guild.member.approve': {
    satoriMethod: 'guild.member.approve',
    botMethod: 'approveGuildMemberRequest',
    category: MethodCategory.REQUEST,
    idempotent: false,
    description: 'Approve or reject a guild join or invitation request',
  },
} as const satisfies Record<string, ProtocolMethodSpec>

/** Union of all canonical Satori / protocol method keys in {@link ProtocolMethods}. */
export type ProtocolMethodName = keyof typeof ProtocolMethods

const PROTOCOL_METHOD_ENTRIES = Object.entries(ProtocolMethods) as ReadonlyArray<
  readonly [ProtocolMethodName, ProtocolMethodSpec]
>

/**
 * Narrow an arbitrary string to a registered {@link ProtocolMethodName}.
 *
 * @param methodName - Candidate method identifier.
 * @returns `true` when `methodName` exists in {@link ProtocolMethods}.
 */
export function isProtocolMethodName(methodName: string): methodName is ProtocolMethodName {
  return Object.hasOwn(ProtocolMethods, methodName)
}

/**
 * Introspect a bot instance against its base class prototype to derive the frozen
 * list of protocol methods actively implemented (overridden) by the subclass.
 *
 * @param botInstance - Concrete bot instance or subclass prototype to inspect.
 * @param basePrototype - Base class prototype holding default placeholder stubs.
 * @returns Frozen read-only list of supported {@link ProtocolMethodName} entries.
 */
export function detectBotFeatures(
  botInstance: object,
  basePrototype: object,
): readonly ProtocolMethodName[] {
  const features: ProtocolMethodName[] = []
  const instanceRecord = botInstance as Record<string, unknown>
  const baseRecord = basePrototype as Record<string, unknown>

  for (const [methodName, spec] of PROTOCOL_METHOD_ENTRIES) {
    const impl = instanceRecord[spec.botMethod]
    const baseImpl = baseRecord[spec.botMethod]
    if (typeof impl === 'function' && impl !== baseImpl) {
      features.push(methodName)
    }
  }

  return Object.freeze(features)
}
