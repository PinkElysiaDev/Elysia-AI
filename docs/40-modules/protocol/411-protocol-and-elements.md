# 411 · Universal 协议模型、Methods 元表与 Element/h 富消息 AST

> 本文档定义 `@elysia-ai/protocol` 的数据契约内核：跨平台统一实体（Universal Entities）、持久投递地址 `ChannelTarget`、7 个协议层事件载荷、声明式 `ProtocolMethods` 元表，以及 12 个标准富消息元素 AST（`Element` / `h`）与面向 Bot×Agent 场景的降级渲染规范。

---

## 1. 一句话职责与通俗类比

> **一句话职责**：把 QQ（OneBot 11）、Telegram、Discord、飞书、企业微信、Satori 等形态迥异的聊天平台报文，统一抽象为**平台无关的不可变实体、`ChannelTarget` 投递地址、`ProtocolMethods` 能力元表与 12 种富消息 AST 元素**，让上层 Runtime、插件与 Agent“写一次逻辑，跑遍所有平台”。

**通俗类比**：
- **Universal 实体**就像**国际标准集装箱**：不管货物来自海运（Discord）、铁路（Telegram）还是公路（OneBot 11），进了港口都装进统一尺寸的箱子，码头吊车（Runtime 与插件）只认标准箱接口。
- **`ProtocolMethods` 元表**就像**统一设备说明书 + 自动体检表**：写一份声明表，框架自动算出每个 Bot 到底“会哪些技能（`bot.features`）”，还能直接生成 Satori 服务端路由和远程客户端代理，不用把同一套方法列表手抄三遍。
- **`Element` / `h` 富消息 AST**就像**跨平台虚拟 DOM**：业务层只管拼装“引用 + 文本 + 图片 + Markdown + 交互按钮”这棵结构树，绝不手拼脆弱的 CQ 码或各平台私有转义符；具体发出去是渲染成原生态卡片，还是在纯文本平台优雅降级，交给底层编码器决定。

---

## 2. 包归属、服务键与依赖边界

| 维度 | 规范定义 |
|---|---|
| **所属 npm 包** | `@elysia-ai/protocol`（Monorepo 路径：`packages/protocol/`，架构层级：**L1**） |
| **对应核心文件** | `src/universal.ts`、`src/target.ts`、`src/events.ts`、`src/methods.ts`、`src/elements.ts` |
| **关联服务键** | `ctx.protocol`（`ProtocolService`，详见 [412-adapter-and-encoder.md](./412-adapter-and-encoder.md)） |
| **允许依赖** | 仅强依赖 `@elysia-ai/kernel`（L0，引入 `ElysiaError`、`ErrorDomain`、`Context` 类型扩展与 Branded ID） |
| **严禁依赖** | 严禁直接 `import 'cordis'`（红线 1）；严禁依赖 `@elysia-ai/database`、`@elysia-ai/runtime`、`@elysia-ai/agent`、`@elysia-ai/bot-agent`、`@elysia-ai/webui`（红线 2） |
| **核心边界铁律** | `@elysia-ai/protocol` **绝不定义 `InboundSession`**！`InboundSession` 是挂载了 `[Context.filter]`、身份与快捷回复的运行时对象，唯一归属 `@elysia-ai/runtime`（见 [21-events-and-pipeline.md](../../20-conventions/21-events-and-pipeline.md)）。 |

### 三类“消息上下文”对象边界速查

| 对象 | 归属包 | 性质与生命周期 | 能否序列化落库 |
|---|---|---|---|
| `InboundMessageEvent` | `@elysia-ai/protocol` | 原始入站协议事件 DTO（不可变、**不焊** `[Context.filter]`），仅给 Runtime 与 Satori/审计设施消费 | 仅可按需脱敏归档，不作业务会话持有 |
| `ChannelTarget` | `@elysia-ai/protocol` | 纯 JSON 持久投递地址（`{ platform, botId, channelId, guildId?, threadId?, isDirect }`） | **专门为此而生**（定时任务、Agent 会话、审批回传必存它） |
| `InboundSession` | `@elysia-ai/runtime` | 单次消息管线执行期内的瞬时运行态会话（已焊 `[Context.filter]`） | **严禁落库或跨轮持有** |

---

## 3. 核心概念与工作机制

### 3.1 `user.isBot` 与 `author.isSelf` 严格分离机制

传统 Bot 框架最容易埋雷的一处设计，是混用“发消息的人是不是机器人”和“这条消息是不是我自己发的”。在真实群聊中，一个群里经常同时存在多个机器人（例如你的 Elysia-AI、报时机器人、GitHub 推送机器人）。如果用 `user.isBot` 防回声，你会把所有第三方 Bot 的有用消息全过滤掉；反之如果拿 `user.id` 硬比较却漏了平台或数据类型转换，又会导致无限自触发刷屏。

```text
  入站平台事件 (platform, botId/selfId, senderId, senderIsBot)
        │
        ▼  适配器归一化（统一字符串化比对）
  ┌──────────────────────────────────────────────────────────────┐
  │ MessageAuthor                                                │
  │   • user.isBot   : boolean  → “对方是不是个机器人账号？”       │
  │   • isSelf       : boolean  → “对方是不是正在收包的我本人？”    │
  │                               (严格等于 senderId === botId)  │
  └──────────────────────────────────────────────────────────────┘
        │
        ├─► isSelf === true                → 命中 SelfMessagePolicy（防自环核心开关）
        ├─► isSelf === false, isBot === true → 其他群机器人（按需监听或由插件决定忽略）
        └─► isSelf === false, isBot === false → 普通人类用户
```

### 3.2 `ProtocolMethods` 元表“一源三用”架构

`@elysia-ai/protocol` 把全部跨平台出站能力声明在一张结构化的 **`ProtocolMethods`** 常量元表中，作为单一真相来源（Single Source of Truth），同时驱动三条核心链路：

```text
                  ┌──────────────────────────────────────┐
                  │   ProtocolMethods 声明式能力元表      │
                  │  (方法名 / Satori路由 / Zod入参出参)  │
                  └──────────────────┬───────────────────┘
                                     │
         ┌───────────────────────────┼───────────────────────────┐
         ▼                           ▼                           ▼
  ① Bot 能力自探测            ② Satori Server 路由表      ③ Satori Client 代理生成
  扫描 Bot 原型上是否覆盖      自动注册 POST /v1/:method   遍历元表动态挂接远程方法，
  对应方法，自动计算只读       统一校验请求体、鉴权并      自动调用远端 HTTP/Multipart，
  bot.features 集合           分派到目标 Bot 实例执行      无需手写几十个转发包装函数
```

### 3.3 `Element` / `h` 富消息 AST 流转机制

```text
  开发者 / 插件 / Agent 输出 Fragment
  (string | Element | Array<Fragment> | null | undefined)
        │
        ▼  h.normalize(fragment)
  规范化只读 Element[]（展平数组、合并相邻 text、剔除空值、校验深度）
        │
        ├─► 入站路径：h.toPlainText(elements) ──► 指令分词器 / Agent 文本上下文
        │
        └─► 出站路径：MessageEncoder.transform()
              ├─► 目标平台支持原生 markdown / button ──► 编码为平台富文本 / 交互卡片
              └─► 目标平台不支持（如 OneBot 11）      ──► 确定性降级为干净纯文本 + 编号指令提示
```

---

## 4. 核心 API 与契约定义

> 以下所有 TypeScript 契约均严格遵循 `erasableSyntaxOnly: true`（零 `enum`、零装饰器、全 `as const` 联合类型与 `verbatimModuleSyntax`）。

### 4.1 Universal 核心实体与 `ChannelTarget`

```ts
// ── 1. 频道类型（as const 替代 enum）──────────────────────────────
export const ChannelType = {
  TEXT: 'text',
  DIRECT: 'direct',
  CATEGORY: 'category',
  VOICE: 'voice',
} as const

export type ChannelType = (typeof ChannelType)[keyof typeof ChannelType]

export interface Channel {
  readonly id: string
  readonly type: ChannelType
  readonly name?: string
  readonly parentId?: string
  readonly guildId?: string
  readonly topic?: string
}

// ── 2. 群组与群角色 ───────────────────────────────────────────────
export interface Guild {
  readonly id: string
  readonly name?: string
  readonly avatar?: string
  readonly memberCount?: number
}

export interface GuildRole {
  readonly id: string
  readonly name: string
  readonly color?: number
  readonly position?: number
  readonly permissions?: string
  readonly hoist?: boolean
  readonly mentionable?: boolean
}

// ── 3. 用户、群成员与入站作者（显式区分 isBot 与 isSelf）──────────
export interface User {
  readonly id: string
  readonly name?: string
  readonly nick?: string
  readonly avatar?: string
  /** 账号本身是否为机器人类型（不可单独用于判定“是否自己发的消息”） */
  readonly isBot: boolean
}

export interface GuildMember {
  readonly user?: User
  readonly nick?: string
  readonly avatar?: string
  readonly joinedAt?: number
  readonly roles?: readonly string[]
}

export interface MessageAuthor {
  readonly user: User
  readonly member?: GuildMember
  /**
   * 强不变量：仅当发送者账号与接收本次事件的 Bot 自身账号一致时为 true。
   * 由适配器在构造事件时以 String(senderId) === String(bot.botId) 精确计算，
   * 下游 Runtime 的 SelfMessagePolicy 与防回声守卫只认此字段，绝不误读 user.isBot。
   */
  readonly isSelf: boolean
}

// ── 4. 标准消息实体 ───────────────────────────────────────────────
export interface Message {
  readonly id: string
  readonly elements: readonly Element[]
  /** 规范化后的纯文本投影缓存（等价于 h.toPlainText(elements)） */
  readonly text: string
  readonly channel: Channel
  readonly guild?: Guild
  readonly author: MessageAuthor
  readonly quote?: MessageQuoteRef
  readonly createdAt: number
  readonly updatedAt?: number
  /** 平台特有扩展元数据（必须可 JSON 序列化，如匿名标记、原始消息号） */
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface MessageQuoteRef {
  readonly id: string
  readonly authorId?: string
  readonly text?: string
  readonly elements?: readonly Element[]
}

// ── 5. 登录状态与 Login 实体 ──────────────────────────────────────
export const LoginStatus = {
  OFFLINE: 'offline',
  CONNECTING: 'connecting',
  ONLINE: 'online',
  RECONNECTING: 'reconnecting',
  DISCONNECTING: 'disconnecting',
} as const

export type LoginStatus = (typeof LoginStatus)[keyof typeof LoginStatus]

export interface Login {
  readonly platform: string
  /** 平台侧机器人账号唯一标识（在本地注册表中用作 botId） */
  readonly botId: string
  /** 兼容 Satori 协议字段别名，通常与 botId 相同 */
  readonly selfId: string
  readonly status: LoginStatus
  readonly user?: User
  readonly features: readonly ProtocolMethodName[]
  readonly proxyUrls?: readonly string[]
  readonly updatedAt: number
}

// ── 6. 持久可序列化投递地址 ChannelTarget ─────────────────────────
export interface ChannelTarget {
  /** 平台标识，如 'onebot' | 'telegram' | 'discord' | 'lark' | 'wecom' */
  readonly platform: string
  /** 负责投递的机器人账号 ID（对应 Login.botId / selfId） */
  readonly botId: string
  /** 目标频道 / 群聊 / 私聊会话 ID */
  readonly channelId: string
  /** 群聊 / 服务器 ID；私聊时必须省略（undefined） */
  readonly guildId?: string
  /** 子话题 / Thread / 帖子串 ID（Discord Thread、Telegram Forum Topic、飞书话题） */
  readonly threadId?: string
  /** 是否为点对点私聊目标 */
  readonly isDirect: boolean
}

/** 将 ChannelTarget 编码为稳定、可读、可作 Map 键的规范字符串 */
export function serializeChannelTargetKey(target: ChannelTarget): string {
  const parts = [
    encodeURIComponent(target.platform),
    encodeURIComponent(target.botId),
    target.isDirect ? 'dm' : 'ch',
    encodeURIComponent(target.guildId ?? ''),
    encodeURIComponent(target.channelId),
    encodeURIComponent(target.threadId ?? ''),
  ]
  return parts.join(':')
}
```

> **字段命名对齐说明**：`ChannelTarget.botId` 是本协议层与 `ctx.protocol.getBot(platform, botId)` 的统一规范键名；在 Satori 联邦协议报文与外部平台词汇中常称为 `selfId` / `accountId`，`Login` 对象同时保留 `botId` 与 `selfId`（默认等值），保证跨文档与联邦互通零歧义。

### 4.2 协议层 7 个权威事件契约

所有协议层事件均通过 `ctx.emit(...)` 派发，**不挂接 `[Context.filter]`**，并与 [21-events-and-pipeline.md](../../20-conventions/21-events-and-pipeline.md) 中的 7 个精确字符串事件名 100% 一致：

```ts
export interface ProtocolEventBase {
  /** 单调递增或 UUIDv7 事件唯一 ID，供幂等去重与 Satori 重放使用 */
  readonly eventId: string
  readonly platform: string
  readonly botId: string
  readonly timestamp: number
  /** 平台原始载荷快照（仅用于诊断或 raw 透传，业务插件禁止强依赖） */
  readonly raw?: unknown
}

/** 1. protocol/message */
export interface InboundMessageEvent extends ProtocolEventBase {
  readonly type: 'message'
  readonly target: ChannelTarget
  readonly message: Message
  readonly author: MessageAuthor
  /** 是否为匿名/临时隐私消息；为 true 时下游应跳过持久化用户建档 */
  readonly isAnonymous?: boolean
}

/** 2. protocol/message-updated */
export interface MessageUpdatedEvent extends ProtocolEventBase {
  readonly type: 'message-updated'
  readonly target: ChannelTarget
  readonly message: Message
}

/** 3. protocol/message-deleted */
export interface MessageDeletedEvent extends ProtocolEventBase {
  readonly type: 'message-deleted'
  readonly target: ChannelTarget
  readonly messageId: string
  readonly operatorId?: string
}

/** 4. protocol/interaction */
export const InteractionKind = {
  BUTTON: 'button',
  COMMAND: 'command',
  FORM: 'form',
} as const

export type InteractionKind = (typeof InteractionKind)[keyof typeof InteractionKind]

export interface InteractionEvent extends ProtocolEventBase {
  readonly type: 'interaction'
  readonly kind: InteractionKind
  /** 平台签发的一次性交互应答令牌（用于调用 interaction.reply） */
  readonly interactionId: string
  readonly interactionToken?: string
  readonly target: ChannelTarget
  readonly author: MessageAuthor
  /** 按钮 ID / 指令名 / 表单 ID */
  readonly actionId: string
  readonly messageId?: string
  readonly values?: Readonly<Record<string, unknown>>
}

/** 5. protocol/bot-status */
export interface BotStatusEvent extends ProtocolEventBase {
  readonly type: 'bot-status'
  readonly previousStatus: LoginStatus
  readonly status: LoginStatus
  readonly login: Login
  readonly reason?: string
}

/** 6. protocol/guild-member-changed */
export const GuildMemberChangeAction = {
  ADDED: 'added',
  REMOVED: 'removed',
  UPDATED: 'updated',
} as const

export type GuildMemberChangeAction =
  (typeof GuildMemberChangeAction)[keyof typeof GuildMemberChangeAction]

export interface GuildMemberChangedEvent extends ProtocolEventBase {
  readonly type: 'guild-member-changed'
  readonly action: GuildMemberChangeAction
  readonly guild: Guild
  readonly member: GuildMember
  readonly user: User
  readonly operatorId?: string
  readonly reason?: string
}

/** 7. protocol/request */
export const ProtocolRequestKind = {
  FRIEND: 'friend',
  GUILD_INVITE: 'guild-invite',
  GUILD_MEMBER_JOIN: 'guild-member-join',
} as const

export type ProtocolRequestKind = (typeof ProtocolRequestKind)[keyof typeof ProtocolRequestKind]

export interface RequestEvent extends ProtocolEventBase {
  readonly type: 'request'
  readonly kind: ProtocolRequestKind
  /** 用于后续调用 friend.approve / guild.member.approve 的平台请求标识 */
  readonly requestId: string
  readonly user: User
  readonly guild?: Guild
  readonly comment?: string
}
```

### 4.3 声明式 `ProtocolMethods` 元表

`ProtocolMethods` 覆盖聊天机器人与 Agent 融合所需的全部核心动作，使用纯只读对象字面量（零 `enum`、零装饰器）描述：

```ts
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

export type MethodCategory = (typeof MethodCategory)[keyof typeof MethodCategory]

export interface ProtocolMethodSpec {
  /** Satori v1 HTTP 路径名，如 'message.create' → POST /v1/message.create */
  readonly satoriMethod: string
  /** 对应 Bot 类上的标准方法名，如 'createMessage' */
  readonly botMethod: string
  readonly category: MethodCategory
  /** 是否允许幂等重试（GET/读操作为 true，发消息为 false） */
  readonly idempotent: boolean
  /** 是否优先启用 multipart/form-data 传输二进制（如 upload.create） */
  readonly multipart?: boolean
  readonly description: string
}

export const ProtocolMethods = {
  // ── 消息域 ──
  'message.create': {
    satoriMethod: 'message.create',
    botMethod: 'createMessage',
    category: MethodCategory.MESSAGE,
    idempotent: false,
    description: '向目标频道发送一条标准消息并返回已发送消息列表',
  },
  'message.get': {
    satoriMethod: 'message.get',
    botMethod: 'getMessage',
    category: MethodCategory.MESSAGE,
    idempotent: true,
    description: '按消息 ID 获取单条消息详情',
  },
  'message.update': {
    satoriMethod: 'message.update',
    botMethod: 'editMessage',
    category: MethodCategory.MESSAGE,
    idempotent: true,
    description: '原地编辑已发送消息（高能力平台流式打字机核心原语）',
  },
  'message.delete': {
    satoriMethod: 'message.delete',
    botMethod: 'deleteMessage',
    category: MethodCategory.MESSAGE,
    idempotent: true,
    description: '撤回或删除指定消息',
  },
  'message.list': {
    satoriMethod: 'message.list',
    botMethod: 'listMessages',
    category: MethodCategory.MESSAGE,
    idempotent: true,
    description: '按游标分页拉取频道历史消息',
  },

  // ── 频道域 ──
  'channel.get': {
    satoriMethod: 'channel.get',
    botMethod: 'getChannel',
    category: MethodCategory.CHANNEL,
    idempotent: true,
    description: '获取频道信息',
  },
  'channel.list': {
    satoriMethod: 'channel.list',
    botMethod: 'listChannels',
    category: MethodCategory.CHANNEL,
    idempotent: true,
    description: '游标分页列举群组下全部频道',
  },
  'channel.create': {
    satoriMethod: 'channel.create',
    botMethod: 'createChannel',
    category: MethodCategory.CHANNEL,
    idempotent: false,
    description: '创建新子频道或话题 Thread',
  },
  'channel.update': {
    satoriMethod: 'channel.update',
    botMethod: 'updateChannel',
    category: MethodCategory.CHANNEL,
    idempotent: true,
    description: '修改频道名称或主题',
  },
  'channel.delete': {
    satoriMethod: 'channel.delete',
    botMethod: 'deleteChannel',
    category: MethodCategory.CHANNEL,
    idempotent: true,
    description: '删除指定频道',
  },
  'channel.mute': {
    satoriMethod: 'channel.mute',
    botMethod: 'muteChannel',
    category: MethodCategory.CHANNEL,
    idempotent: true,
    description: '开启或解除频道全员禁言',
  },

  // ── 群组与成员域 ──
  'guild.get': {
    satoriMethod: 'guild.get',
    botMethod: 'getGuild',
    category: MethodCategory.GUILD,
    idempotent: true,
    description: '获取群组详情',
  },
  'guild.list': {
    satoriMethod: 'guild.list',
    botMethod: 'listGuilds',
    category: MethodCategory.GUILD,
    idempotent: true,
    description: '游标分页列举当前 Bot 加入的群组',
  },
  'guild.member.get': {
    satoriMethod: 'guild.member.get',
    botMethod: 'getGuildMember',
    category: MethodCategory.MEMBER,
    idempotent: true,
    description: '获取群成员资料',
  },
  'guild.member.list': {
    satoriMethod: 'guild.member.list',
    botMethod: 'listGuildMembers',
    category: MethodCategory.MEMBER,
    idempotent: true,
    description: '游标分页列举群成员',
  },
  'guild.member.kick': {
    satoriMethod: 'guild.member.kick',
    botMethod: 'kickGuildMember',
    category: MethodCategory.MEMBER,
    idempotent: false,
    description: '将成员移出群组',
  },
  'guild.member.mute': {
    satoriMethod: 'guild.member.mute',
    botMethod: 'muteGuildMember',
    category: MethodCategory.MEMBER,
    idempotent: true,
    description: '禁言或解除禁言单个群成员',
  },
  'guild.member.nick': {
    satoriMethod: 'guild.member.nick',
    botMethod: 'setGuildMemberNick',
    category: MethodCategory.MEMBER,
    idempotent: true,
    description: '修改群成员群名片',
  },
  'guild.role.list': {
    satoriMethod: 'guild.role.list',
    botMethod: 'listGuildRoles',
    category: MethodCategory.MEMBER,
    idempotent: true,
    description: '列举群组角色列表',
  },
  'guild.role.set': {
    satoriMethod: 'guild.role.set',
    botMethod: 'setGuildMemberRole',
    category: MethodCategory.MEMBER,
    idempotent: true,
    description: '为成员授予群角色',
  },
  'guild.role.unset': {
    satoriMethod: 'guild.role.unset',
    botMethod: 'unsetGuildMemberRole',
    category: MethodCategory.MEMBER,
    idempotent: true,
    description: '撤销成员群角色',
  },

  // ── 表情回应域 ──
  'reaction.create': {
    satoriMethod: 'reaction.create',
    botMethod: 'createReaction',
    category: MethodCategory.REACTION,
    idempotent: true,
    description: '对消息添加表情回应（Reaction）',
  },
  'reaction.delete': {
    satoriMethod: 'reaction.delete',
    botMethod: 'deleteReaction',
    category: MethodCategory.REACTION,
    idempotent: true,
    description: '移除消息上的表情回应',
  },
  'reaction.list': {
    satoriMethod: 'reaction.list',
    botMethod: 'listReactions',
    category: MethodCategory.REACTION,
    idempotent: true,
    description: '分页获取某表情的回应用户列表',
  },

  // ── 媒体上传域 ──
  'upload.create': {
    satoriMethod: 'upload.create',
    botMethod: 'uploadMedia',
    category: MethodCategory.UPLOAD,
    idempotent: false,
    multipart: true,
    description: '上传二进制媒体并返回平台可引用 URI',
  },

  // ── 交互响应域 ──
  'interaction.reply': {
    satoriMethod: 'interaction.reply',
    botMethod: 'replyInteraction',
    category: MethodCategory.INTERACTION,
    idempotent: false,
    description: '应答按钮点击、斜杠指令或表单交互（消除转圈加载态）',
  },
  'interaction.update': {
    satoriMethod: 'interaction.update',
    botMethod: 'updateInteractionMessage',
    category: MethodCategory.INTERACTION,
    idempotent: true,
    description: '就地更新交互卡片状态（如将审批按钮刷新为“已批准”）',
  },

  // ── 登录、用户与审批域 ──
  'login.get': {
    satoriMethod: 'login.get',
    botMethod: 'getLogin',
    category: MethodCategory.LOGIN,
    idempotent: true,
    description: '获取当前 Bot 登录实体与能力快照',
  },
  'user.get': {
    satoriMethod: 'user.get',
    botMethod: 'getUser',
    category: MethodCategory.USER,
    idempotent: true,
    description: '按用户 ID 获取用户信息',
  },
  'friend.list': {
    satoriMethod: 'friend.list',
    botMethod: 'listFriends',
    category: MethodCategory.USER,
    idempotent: true,
    description: '游标分页列举好友列表',
  },
  'friend.approve': {
    satoriMethod: 'friend.approve',
    botMethod: 'approveFriendRequest',
    category: MethodCategory.REQUEST,
    idempotent: false,
    description: '同意或拒绝好友申请',
  },
  'guild.member.approve': {
    satoriMethod: 'guild.member.approve',
    botMethod: 'approveGuildMemberRequest',
    category: MethodCategory.REQUEST,
    idempotent: false,
    description: '同意或拒绝加群/入群邀请申请',
  },
} as const satisfies Record<string, ProtocolMethodSpec>

export type ProtocolMethodName = keyof typeof ProtocolMethods
```

#### 一源三用核心驱动函数

```ts
/**
 * 1) bot.features 自探测：
 * 比较子类实例与基类原型：只要子类覆写了对应 botMethod（不等于基类默认的
 * 未实现占位函数），就自动将该 satoriMethod 纳入 bot.features。
 */
export function detectBotFeatures(
  botInstance: object,
  basePrototype: object,
): readonly ProtocolMethodName[] {
  const features: ProtocolMethodName[] = []
  const instanceRecord = botInstance as Record<string, unknown>
  const baseRecord = basePrototype as Record<string, unknown>

  for (const [methodName, spec] of Object.entries(ProtocolMethods) as Array<
    [ProtocolMethodName, ProtocolMethodSpec]
  >) {
    const impl = instanceRecord[spec.botMethod]
    const baseImpl = baseRecord[spec.botMethod]
    if (typeof impl === 'function' && impl !== baseImpl) {
      features.push(methodName)
    }
  }
  return Object.freeze(features)
}
```

- **驱动 Satori Server 路由**：服务端仅需监听一条通配参数路由 `POST /v1/:method`，查 `ProtocolMethods[method]` 是否存在（不在元表直接返回 404），校验目标 Bot 的 `bot.features.includes(method)`（不支持直接返回 501 `PROTO_UNSUPPORTED_CAPABILITY`），然后透传参数调用 `bot[spec.botMethod](...)`。
- **驱动 Satori Client 代理**：当 Satori Client 从远端 `READY` 报文收到某个远程账号的 `login.features` 数组时，仅对 `login.features` 中存在的 `ProtocolMethods` 条目在 `SatoriRemoteBot` 实例上动态绑定远程 HTTP 调用函数；未列出的能力保持基类默认实现（抛 `PROTO_UNSUPPORTED_CAPABILITY`），因此本地 `bot.features` 与远端能力天然 100% 同步！

---

### 4.4 富消息元素 AST `Element` 与工厂函数 `h`（精确 12 个核心元素）

Elysia-AI 刻意收紧标准元素词汇表至 **12 个高内聚核心元素**，既覆盖传统 IM 刚需，也原生拥抱 Bot×Agent 富文本与交互审批场景：

| # | 元素类型 | 核心属性（`attrs`） | 允许子节点 | 典型用途 |
|---|---|---|---|---|
| 1 | `text` | `content: string` | 否 | 纯文本节点 |
| 2 | `at` | `id?`, `name?`, `role?`, `type?: 'user' \| 'all' \| 'here' \| 'role'` | 否 | 提及成员、角色或全体成员 |
| 3 | `sharp` | `id: string`, `name?` | 否 | 提及群内某个子频道 |
| 4 | `quote` | `id: string`, `authorId?`, `channelId?` | 可选摘要 | 引用回复指定消息 |
| 5 | `image` | `src: string`, `alt?`, `width?`, `height?`, `mime?`, `cache?`, `timeoutMs?` | 否 | 图片（支持 `https://`、`data:`、`internal:media/`） |
| 6 | `audio` | `src: string`, `durationMs?`, `title?`, `mime?` | 否 | 语音条或音频文件 |
| 7 | `video` | `src: string`, `poster?`, `durationMs?`, `width?`, `height?`, `mime?` | 否 | 短视频或媒体流 |
| 8 | `file` | `src: string`, `filename: string`, `size?`, `mime?` | 否 | 通用附件下载 |
| 9 | `button` | `id: string`, `type: 'action' \| 'link' \| 'input'`, `label?`, `text?`, `href?`, `style?: 'primary' \| 'secondary' \| 'danger'`, `disabled?` | 可选展示标签 | 审批确认、指令快捷操作、外链跳转 |
| 10 | `markdown` | `content: string`, `flavor?: 'commonmark' \| 'gfm' \| 'telegram-v2'` | 否 | Agent 流式输出的代码块、列表、加粗与表格 |
| 11 | `card` | `title?`, `subtitle?`, `footer?`, `color?`, `collapsible?` | **是**（可嵌套 `text` / `markdown` / `image` / `button`） | 审批单、任务进度板、结构化公告 |
| 12 | `raw` | `platform: string`, `payload: unknown`, `fallbackText?: string` | 否 | 平台私有逃生舱（如 QQ 表情包/合并转发、飞书原生卡片 JSON） |

#### 核心类型与工厂 `h` 定义

```ts
export const ElementType = {
  TEXT: 'text',
  AT: 'at',
  SHARP: 'sharp',
  QUOTE: 'quote',
  IMAGE: 'image',
  AUDIO: 'audio',
  VIDEO: 'video',
  FILE: 'file',
  BUTTON: 'button',
  MARKDOWN: 'markdown',
  CARD: 'card',
  RAW: 'raw',
} as const

export type ElementType = (typeof ElementType)[keyof typeof ElementType]

export interface ElementAttrsMap {
  readonly text: { readonly content: string }
  readonly at: {
    readonly id?: string
    readonly name?: string
    readonly role?: string
    readonly type?: 'user' | 'all' | 'here' | 'role'
  }
  readonly sharp: { readonly id: string; readonly name?: string }
  readonly quote: { readonly id: string; readonly authorId?: string; readonly channelId?: string }
  readonly image: {
    readonly src: string
    readonly alt?: string
    readonly width?: number
    readonly height?: number
    readonly mime?: string
    readonly cache?: boolean
    readonly timeoutMs?: number
  }
  readonly audio: {
    readonly src: string
    readonly durationMs?: number
    readonly title?: string
    readonly mime?: string
  }
  readonly video: {
    readonly src: string
    readonly poster?: string
    readonly durationMs?: number
    readonly width?: number
    readonly height?: number
    readonly mime?: string
  }
  readonly file: {
    readonly src: string
    readonly filename: string
    readonly size?: number
    readonly mime?: string
  }
  readonly button: {
    readonly id: string
    readonly type: 'action' | 'link' | 'input'
    readonly label?: string
    readonly text?: string
    readonly href?: string
    readonly style?: 'primary' | 'secondary' | 'danger'
    readonly disabled?: boolean
  }
  readonly markdown: {
    readonly content: string
    readonly flavor?: 'commonmark' | 'gfm' | 'telegram-v2'
  }
  readonly card: {
    readonly title?: string
    readonly subtitle?: string
    readonly footer?: string
    readonly color?: string
    readonly collapsible?: boolean
  }
  readonly raw: {
    readonly platform: string
    readonly payload: unknown
    readonly fallbackText?: string
  }
}

export interface Element<T extends ElementType = ElementType> {
  readonly type: T
  readonly attrs: ElementAttrsMap[T]
  readonly children: readonly Element[]
}

/** 业务侧可自由传入的消息片段类型（经 h.normalize 统一收敛为 Element[]） */
export type Fragment =
  | null
  | undefined
  | boolean
  | string
  | number
  | Element
  | readonly Fragment[]

export interface ParseElementOptions {
  readonly maxDepth?: number
  readonly maxNodes?: number
  readonly maxBytes?: number
}

export interface PlainTextOptions {
  /** 是否保留 @用户名 文本，默认 true */
  readonly includeAt?: boolean
  /** 媒体占位格式，默认 'bracket'（如 [图片]），设为 'omit' 则省略 */
  readonly mediaStyle?: 'bracket' | 'omit'
  /** 是否输出 button 文本标签，默认 true */
  readonly includeButtons?: boolean
}

export interface ElementFactory {
  <T extends ElementType>(
    type: T,
    attrs: ElementAttrsMap[T],
    ...children: readonly Fragment[]
  ): Element<T>

  // 12 个强类型快捷构造器
  text(content: string): Element<'text'>
  at(id: string, name?: string): Element<'at'>
  atAll(): Element<'at'>
  sharp(id: string, name?: string): Element<'sharp'>
  quote(id: string, attrs?: Omit<ElementAttrsMap['quote'], 'id'>): Element<'quote'>
  image(src: string, attrs?: Omit<ElementAttrsMap['image'], 'src'>): Element<'image'>
  audio(src: string, attrs?: Omit<ElementAttrsMap['audio'], 'src'>): Element<'audio'>
  video(src: string, attrs?: Omit<ElementAttrsMap['video'], 'src'>): Element<'video'>
  file(
    src: string,
    filename: string,
    attrs?: Omit<ElementAttrsMap['file'], 'src' | 'filename'>,
  ): Element<'file'>
  button(attrs: ElementAttrsMap['button'], ...children: readonly Fragment[]): Element<'button'>
  markdown(content: string, flavor?: ElementAttrsMap['markdown']['flavor']): Element<'markdown'>
  card(attrs: ElementAttrsMap['card'], ...children: readonly Fragment[]): Element<'card'>
  raw(platform: string, payload: unknown, fallbackText?: string): Element<'raw'>

  // AST 规范化、序列化、查询与纯文本工具
  normalize(fragment: Fragment): readonly Element[]
  escape(text: string, inline?: boolean): string
  unescape(text: string): string
  stringify(fragment: Fragment): string
  parse(xml: string, options?: ParseElementOptions): readonly Element[]
  select<T extends ElementType>(
    elements: readonly Element[],
    type: T,
    predicate?: (el: Element<T>) => boolean,
  ): readonly Element<T>[]
  toPlainText(fragment: Fragment, options?: PlainTextOptions): string
  degradeMarkdownToPlainText(content: string): string
  degradeButtonsToFallback(
    buttons: readonly Element<'button'>[],
    options?: { readonly commandPrefix?: string },
  ): readonly Element[]
}
```

#### 安全 XML 序列化与解析契约

在配置模板、i18n 文案、调试日志与 Satori 协议报文之间，`Element[]` 可无损互转为类 XML 字符串（例如 `<quote id="m_101"/><at id="10086"/> 你好 <image src="https://example.com/a.png"/>`）：

1. **严格单遍状态机词法扫描**：禁止用脆弱的嵌套正则解析 XML，防止 ReDoS 灾难性回溯。
2. **安全反转义铁律（防二次解码）**：
   - `h.escape` 必须**最先**转义 `&` → `&amp;`，再转义 `<`、`>`、`"`、`'`；
   - `h.unescape` 必须**单遍替换**（`text.replace(/&(?:amp|lt|gt|quot|#39);/g, ...)`）或把 `&amp;` 留到**最后**解码，杜绝 `&amp;lt;` 被二次解码成 `<` 的标签注入漏洞。
3. **仅允许 12 个标准标签白名单**：遇到未知标签名（如 `<script>`、`<img onerror=...>`）时，**不将其提升为可执行节点**，按纯文本转义保留或显式报错，绝不向 WebUI 或平台注入未授权标签。
4. **防实体爆炸与深度轰炸**：禁用 DTD / 外部实体（XXE）；超过 `maxDepth = 32`、`maxNodes = 2048` 或 `maxBytes = 1 MiB` 立即拒绝并抛出 `PROTO_INVALID_ELEMENT`。

### 4.5 Bot×Agent 场景专项：`markdown` 与交互 `button` 降级语义

Agent 的输出天然富含代码块、列表与表格（`markdown`），且高危工具审批、多选澄清天然依赖交互按钮（`button` / `card`）。不同聊天平台对这两类元素的支持度天差地别，协议层在 `@elysia-ai/protocol` 内提供**确定性、可测试的标准降级函数**，供 `MessageEncoder` 在不支持的平台上自动调用：

#### 1. `markdown` 降级策略矩阵

| 目标平台能力等级 | 典型平台 | 渲染行为 |
|---|---|---|
| **原生 Markdown** | Discord、Telegram（MarkdownV2 转义）、WebUI | 保留 `markdown` 语义，按目标方言做精确特殊字符转义 |
| **卡片内富文本** | 飞书（Interactive Card `lark_md`）、企业微信 | 映射进卡片 Markdown 段，自动将不支持的 HTML 标签清洗为纯文本 |
| **纯文本平台** | **OneBot 11（QQ 群/私聊）**、短信/精简通道 | 调用 `h.degradeMarkdownToPlainText(content)`：去除 `**`/`__`/`~~` 装饰符，保留多行代码块内容并加缩进/围栏分隔线，将 `[标题](https://...)` 展开为 `标题 (https://...)`，将 Markdown 表格折叠为逐行 `列名: 值` 清单 |

#### 2. 交互 `button` 降级策略矩阵

| 目标平台能力等级 | 典型平台 | 渲染与回传行为 |
|---|---|---|
| **原生交互按钮** | Discord（ActionRow）、Telegram（InlineKeyboard）、飞书（Card Button）、WebUI | 直接编码为原生按钮；用户点击后平台回调转化为标准 `protocol/interaction` 事件 |
| **无原生按钮平台** | **OneBot 11（无官方 Bot 资质的普通协议端）** | 调用 `h.degradeButtonsToFallback(buttons)` 自动生成编号纯文本操作指引：<br>`link` 按钮 → `• 查看详情: https://...`<br>`action` 按钮 → `[1] 批准执行（回复 /act 1）  [2] 拒绝（回复 /act 2）`<br>上层融合层在收到 `/act 1` 时将其映射为同构的 `InteractionEvent`，审批闭环照样跑通！ |

---

## 5. 数据结构、存储与配置项

### 5.1 存储边界

`@elysia-ai/protocol` **不拥有也不写入任何数据库表**。其产出的 `ChannelTarget` 与 `Element` 均为纯 JSON 可序列化值对象，供其他模块按单一写入属主原则持久化：
- `scheduled_jobs.target_json`（属主 `@elysia-ai/runtime`）存放 `ChannelTarget`；
- `agent_sessions`（属主 `@elysia-ai/agent`）不存 `ChannelTarget` JSON 列，而是通过四列路由字段（`platform`、`bot_id`、`channel_id`、`thread_id`）及稳定逻辑会话键 `conversation_key` 索引对话，由上层融合层（`@elysia-ai/bot-agent`）与 `ChannelTarget` 双向映射；
- `agent_approvals`（属主 `@elysia-ai/agent`）可通过 `ChannelTarget` 定位跨端审批卡片所在频道。

### 5.2 `ChannelTarget` 同步 Zod Schema

```ts
import { z } from 'zod'

export const ChannelTargetSchema = z
  .object({
    platform: z.string().min(1).max(64),
    botId: z.string().min(1).max(128),
    channelId: z.string().min(1).max(128),
    guildId: z.string().min(1).max(128).optional(),
    threadId: z.string().min(1).max(128).optional(),
    isDirect: z.boolean(),
  })
  .refine((val) => !(val.isDirect && val.guildId !== undefined), {
    message: 'Direct ChannelTarget must not carry guildId',
    path: ['guildId'],
  })
```

### 5.3 安全解析限制常量与错误码

```ts
export const ProtocolLimits = {
  MAX_ELEMENT_DEPTH: 32,
  MAX_ELEMENT_NODES: 2048,
  MAX_XML_BYTES: 1024 * 1024, // 1 MiB
  MAX_TEXT_LENGTH: 128 * 1024,
} as const
```

关联错误码（遵循 [23-errors-logging-and-style.md](../../20-conventions/23-errors-logging-and-style.md) `PROTO_*` 域）：
- `PROTO_INVALID_ELEMENT`（HTTP 400，不可重试）：XML 解析超深/超节点/非法属性或未知必需字段。
- `PROTO_INVALID_TARGET`（HTTP 400，不可重试）：`ChannelTarget` 缺失 `platform`/`botId`/`channelId` 或私聊误带 `guildId`。
- `PROTO_UNSUPPORTED_CAPABILITY`（HTTP 501，不可重试）：调用了目标 Bot `features` 中未声明的协议方法。

---

## 6. 生命周期与并发/异常边界

1. **不可变性防御**：所有由 `h(...)` 与 `h.normalize(...)` 构造的 `Element` 节点及其 `attrs`、`children` 在创建阶段执行浅冻结（`Object.freeze`），避免多个事件监听器并发读同一条 `InboundMessageEvent` 时发生隐蔽的原地变异污染。
2. **异常输入容错**：
   - `h.normalize([null, undefined, false, '', 0, 'hello'])`：布尔值与 `null/undefined` 被安全过滤；数字 `0` 保留为 `text('0')`（不因 falsy 丢数据）；相邻文本节点自动合并为单个 `text` 节点以减少下游碎片。
   - `raw` 元素跨平台防御：若某条消息包含 `h.raw('onebot', { type: 'poke', data: ... }, '[戳一戳]')`，被转发到 Telegram 时，Telegram 编码器检查 `el.attrs.platform !== 'telegram'`，自动降级为 `el.attrs.fallbackText`（若未提供则安全忽略并记 `debug` 日志），**绝不崩溃也不乱发原始 JSON**。
3. **无外部 I/O 保证**：`universal.ts`、`target.ts`、`methods.ts`、`elements.ts` 保持 100% 纯计算与纯数据结构，无任何网络/文件/定时器副作用，可在浏览器端（WebUI 预览渲染）与无头单元测试中零依赖运行。

---

## 7. 关键测试验收场景

| # | 验收场景 | 输入与断言要点 |
|---|---|---|
| 1 | `user.isBot` 与 `author.isSelf` 解耦 | 构造群内另一 Bot 发出的消息（`user.isBot: true, author.isSelf: false`）与自己发出的消息（`user.isBot: true, author.isSelf: true`），断言两字段独立准确，不互相推导。 |
| 2 | `ChannelTarget` 校验与序列化往返 | 私聊带 `guildId` 被 `ChannelTargetSchema` 同步拒绝；含特殊冒号字符的 `channelId` 经 `serializeChannelTargetKey` 编码后无键冲突。 |
| 3 | `ProtocolMethods` 驱动 `bot.features` 自探测 | 子类仅覆写 `createMessage` 与 `editMessage` 时，`detectBotFeatures` 精确返回 `['message.create', 'message.update']`，不包含未覆写方法。 |
| 4 | 12 种元素规范化与文本合并 | `h.normalize(['a', ['b', null, false, 0], h.at('u1')])` 产出 `[text('ab0'), at('u1')]`，零多余空文本节点。 |
| 5 | XML 序列化/解析防二次解码与注入 | 文本含 `&amp;lt;image src="x"/&gt;` 经 `h.stringify` → `h.parse` 往返后仍为纯文本字面量，绝不被误解析为 `image` 元素。 |
| 6 | 恶意嵌套 XML 防护 | 构造深度为 64 层 `<card>` 或超过 2048 节点的 XML 串，`h.parse` 同步抛出 `ElysiaError('PROTO_INVALID_ELEMENT')` 且耗时 < 10ms。 |
| 7 | `h.toPlainText` 投影一致性 | 包含 `quote`、`at`、`image`、`markdown`、`button` 的复合树，能按选项生成干净可读纯文本，供指令解析与 Agent 上下文使用。 |
| 8 | `markdown` 纯文本降级 | 包含 GFM 表格、代码块、链接、粗体的 `markdown` 节点经 `degradeMarkdownToPlainText` 处理后，可读性强、无残留 `**` 乱码且保留完整 URL。 |
| 9 | 交互 `button` 降级 | 包含 `action` 与 `link` 按钮的列表经 `degradeButtonsToFallback` 处理后，确定性生成带序号指引与链接文本的 `Element[]`。 |
| 10 | `raw` 跨平台安全降级 | `h.raw('onebot', { foo: 1 }, '[不支持的内容]')` 在非 `onebot` 平台编码时输出 `fallbackText` 而不抛出未捕获异常。 |

---

## 8. 设计权衡与常见误区

### 关键设计权衡

1. **为什么精确锁定 12 个核心元素，而不是像 HTML 一样支持几十种标签？**
   - **取舍**：每增加一个标准元素，所有平台适配器（OneBot、Telegram、Discord、飞书、企业微信、WebUI）都要实现双向映射与降级测试，维护成本呈 `O(元素数 × 平台数)` 爆炸。锁定 12 个最高频核心元素，其余平台特有玩法统一收口到 `raw(platform, payload, fallbackText)`，既保证核心体验 100% 互通，又不牺牲单平台扩展性。
2. **为什么 `ProtocolMethods` 是运行时常量元表，而不是纯 TypeScript 接口？**
   - **取舍**：TypeScript 类型在 Node 24.9 原生 type-stripping 执行期会被完全擦除。如果只靠 TS 接口，Satori 服务端路由表、Bot `features` 能力探测、Satori 客户端代理就必须各自再维护一份硬编码方法名数组，迟早漂移不一致。用一份运行时 `as const` 元表同时推导类型和驱动运行时，彻底消除“三处手抄”的维护泥潭。
3. **为什么不把 `InboundSession` 放在 `@elysia-ai/protocol`？**
   - **取舍**：`InboundSession` 必须依赖 `ctx.filters`（过滤器 AST 求值）、`ctx.identity`（跨平台身份）、`ctx.i18n`（本地化）和 `ctx.runtime`（路由去重）。若放在协议层，会直接造成 L1 反向依赖 L2 的架构循环，并让纯协议联邦（Satori）被迫背上整个数据库与运行时包袱。

### 常见误区避坑

- **误区 1：用 `if (event.author.user.isBot) return` 代替 `if (event.author.isSelf) return`**
  - 正解：防自环必须只认 `author.isSelf`；是否响应其他第三方机器人属于可配置策略，二者绝不能划等号。
- **误区 2：在业务插件中直接监听 `protocol/message`**
  - 正解：业务插件应使用 `ctx.runtime.middleware` 或 `ctx.commands.register`。直接监听 `protocol/message` 会绕过 `Context.filter` 群白名单、多 Bot 频道路由和防自环保护。
- **误区 3：把定时任务或 Agent 会话绑定到 `InboundSession` 而非 `ChannelTarget`**
  - 正解：任何需要跨越当前调用栈（延迟 5 秒、定时任务、异步审批回传）的出站投递，只提取并保存 `session.target`（即 `ChannelTarget`）。
- **误区 4：手拼 `<image src="${userInput}"/>` XML 字符串**
  - 正解：永远优先调用 `h.image(userInput)` 构造 AST 对象，或先经 `h.escape(userInput, true)` 转义，杜绝属性闭合注入。

---

**关联文档**：
- 下一篇：[412 · Adapter/Bot 契约、MessageEncoder 发送管线与 Satori 双向联邦桥](./412-adapter-and-encoder.md)
- 适配器实战：[413 · OneBot 11 一等适配器与多平台适配规范](./413-onebot-and-adapters.md)
- 事件总线契约：[21-events-and-pipeline.md](../../20-conventions/21-events-and-pipeline.md)
- 全局术语表：[03-glossary.md](../../00-overview/03-glossary.md)
