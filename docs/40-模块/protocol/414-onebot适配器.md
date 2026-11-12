# 414 · OneBot 11 适配器

> **一句话**：把 OneBot 11（QQ 的事实标准接口）接进框架——支持 HTTP、正向 WS、反向 WS 三种连法，把它的消息段与 CQ 码翻译成 `Element[]`，把它的通知与请求翻译成 `Event`。
> **大白话**：QQ 这片江湖没有官方 API，只有一群"民间接口"（NapCat、Lagrange、go-cqhttp 之类）说同一门方言叫 OneBot 11。这个适配器就是方言翻译器。

---

## 1. 一句话职责

实现 `@elysia-ai/plugin-adapter-onebot`：三种传输模式、完整事件映射、消息段与 CQ 码双模编码、多账号、限速、`echo` 请求关联、断线重连与鉴权（token / secret）。

**为什么 OneBot 是首个一等适配器**：

| 理由 | 说明 |
|---|---|
| 没有官方 API | QQ 官方机器人接口覆盖面窄；OneBot 是社区唯一事实标准 |
| 参考项目已弃用 | koishi 的官方 onebot 适配器已标"官方支持已停止"（社区接手）。我们把它做成一等公民，是差异点 |
| 生态成熟 | NapCat / Lagrange 等实现稳定，协议文本公开 |
| 覆盖面广 | 群、私聊、通知、请求全覆盖，是测试协议层抽象能力的最佳样本 |

**明确不做什么**：

| 不做 | 说明 |
|---|---|
| 不实现 OneBot 服务端 | 我们只当客户端；服务端由 NapCat 等实现提供 |
| 不支持 OneBot 12 | 那是另一套协议（不同的 API 命名与事件结构）。M4 之后再评估 |
| 不内置 CQ 码解析之外的 QQ 私有协议 | 不做签名、不做协议逆向 |
| 不处理 `go-cqhttp` 特有扩展 | 只认 OneBot 11 标准字段；扩展字段进 `attrs` |

---

## 2. 架构位置与依赖

```
plugins/adapter-onebot/
├── src/
│   ├── index.ts        # 插件入口：apply + Config
│   ├── adapter.ts      # OneBotAdapter（实现 Adapter）
│   ├── bot.ts          # OneBotBot（HTTP / 正向WS / 反向WS 三种传输）
│   ├── transport/
│   │   ├── http.ts     # 每请求一个 POST
│   │   ├── ws-forward.ts
│   │   └── ws-reverse.ts   # 内含一个 HTTP server 供 OneBot 实现回连
│   ├── encoder.ts      # 消息段 ↔ Element[]；CQ 码模式
│   ├── event.ts        # 原始事件 → Event
│   ├── cq.ts           # CQ 码转义/解析
│   ├── api.ts          # OneBot action 名与参数类型
│   └── config.ts       # zod schema
└── tests/
```

| 项 | 值 |
|---|---|
| 包名 | `@elysia-ai/plugin-adapter-onebot` |
| 目录 | `plugins/adapter-onebot/` |
| 依赖 | `@elysia-ai/elysia`（peer）、`@elysia-ai/protocol`（peer）、`zod`；无第三方 QQ SDK |
| 平台名 | `onebot`（`platform` 字段固定此值，全部键形如 `onebot:12345`） |
| 支持的传输 | `http`（正向 HTTP）、`ws-forward`（我们连它）、`ws-reverse`（它连我们） |
| 配置等级 | `protocol`/`endpoint`/`token` 为 L1；`sendRate`/`useCQCode` 为 L0 |

---

## 3. 对外 API

### 3.1 配置 schema

```ts
import { z } from 'zod'

export const Config = z.object({
  /** 连法 */
  protocol: z.enum(['http', 'ws-forward', 'ws-reverse']).default('ws-reverse'),

  /**
   *  - http / ws-forward：OneBot 实现的地址（http:// 或 ws://）
   *  - ws-reverse：我们监听的地址（ws://0.0.0.0:6700，从中取端口）
   */
  endpoint: z.string().default('ws://127.0.0.1:6700'),

  /** access_token（OneBot 的 Authorization: Bearer） */
  token: z.string().default(''),
  /** 反向 WS 的签名密钥（OneBot 的 HMAC-SHA1 secret） */
  secret: z.string().default(''),

  /** 多账号：一项一个 selfId；ws-reverse 模式下用于识别/白名单 */
  accounts: z.array(z.object({
    selfId: z.string(),
    name: z.string().optional(),
    disabled: z.boolean().default(false),
  })).default([]),

  /** 反向 WS：未在 accounts 里声明的 selfId 是否允许接入 */
  allowUndeclared: z.boolean().default(false),

  /** 消息格式：false=消息段数组，true=CQ 码字符串 */
  useCQCode: z.boolean().default(false),

  /** 群名片优先于 QQ 昵称作为展示名 */
  preferNickname: z.boolean().default(true),

  /** 是否把 onebot 的 raw 消息段塞进元素的 attrs（排查用） */
  keepRawSegments: z.boolean().default(false),

  reconnect: z.object({
    enabled: z.boolean().default(true),
    initialDelayMs: z.number().int().min(100).default(1000),
    maxDelayMs: z.number().int().default(60000),
    factor: z.number().default(1.8),
    jitter: z.number().min(0).max(1).default(0.2),
    maxAttempts: z.number().int().default(0),
  }).default({}),

  /** 发送限速：QQ 对同群高频消息非常敏感 */
  sendRate: z.object({
    limit: z.number().int().min(1).default(5),
    windowMs: z.number().int().min(100).default(1000),
    /** 群聊额外保守一档：0 = 不额外限制 */
    groupLimit: z.number().int().default(3),
  }).default({}),

  http: z.object({
    /** 单个请求超时 */
    timeoutMs: z.number().int().default(15000),
    /** 连接池大小 */
    keepAlive: z.boolean().default(true),
  }).default({}),

  ws: z.object({
    /** 心跳超时（OneBot 的 meta_event/heartbeat 间隔由服务端定） */
    heartbeatTimeoutMs: z.number().int().default(90000),
    /** 反向 WS 单帧最大字节 */
    maxPayloadBytes: z.number().int().default(8388608),
    /** 反向 WS 路径 */
    path: z.string().default('/onebot'),
  }).default({}),

  keepRawEvent: z.boolean().default(false),
})
export type Config = z.infer<typeof Config>
```

### 3.2 三种传输形态

| 模式 | 谁发起 TCP | 发消息 | 收事件 | 适用 |
|---|---|---|---|---|
| `http` | 我们（每请求一次） | `POST http://host:port/<action>`，body 为 JSON | **收不到**（OneBot 用 HTTP POST 上报到我们的另一个端口） | 只发送、不需接收；或配 `http-post` 上报 |
| `ws-forward` | 我们 | WS 上发 `{action, params, echo}` | 同一条 WS 上收 | OneBot 实现与我们在同一内网，稳定 |
| `ws-reverse` | **它** | WS 上发（同 forward） | 同一条 WS | **推荐**：适配器不需要知道实现装在哪，适合容器/反代 |

**`http` 模式的完整形态**：OneBot 11 的 HTTP 有两半——**调用**（我们 POST 给它）与**上报**（它 POST 给我们）。所以 `protocol: 'http'` 时适配器实际要：

1. 起一个 HTTP server 监听 `http.reportPort`（默认 `endpoint` 的端口 +1）接收上报；
2. 校验上报请求的 `X-Signature`（若配了 `secret`）；
3. 对每个 action 发 `POST` 到 `endpoint`。

```ts
http: z.object({
  timeoutMs: z.number().int().default(15000),
  keepAlive: z.boolean().default(true),
  /** 上报端口；null = 不自开，由外部反代到路径 */
  reportPort: z.number().int().nullable().default(null),
  reportPath: z.string().default('/onebot/event'),
}).default({})
```

`reportPort` 默认 `null` 意味着"不自开 server"——推荐用户用 `ws-reverse`，因为两半配置容易错位（调用能通、上报不通，表现为"能发不能收"）。

### 3.3 Bot 的方法（在基类之上的 OneBot 专有）

```ts
export interface OneBotBot {
  /** 原生 action 调用：call('set_group_card', { group_id, user_id, card }) */
  call<T = unknown>(action: OneBotAction, params: Record<string, unknown>, signal?: AbortSignal): Promise<T>

  /** 便捷：群名片 */
  setGroupCard(groupId: string, userId: string, card: string): Promise<void>
  /** 便捷：禁言（秒）；0 = 解除 */
  muteGroupMember(groupId: string, userId: string, durationSec: number): Promise<void>
  /** 便捷：踢人 */
  kickGroupMember(groupId: string, userId: string, rejectAddRequest?: boolean): Promise<void>
  /** 便捷：处理加好友/加群请求 */
  handleRequest(flag: string, approve: boolean, remark?: string): Promise<void>
  /** 便捷：合并转发 */
  sendForward(channelId: string, nodes: ForwardNode[]): Promise<MessageReceipt>

  /** 当前连接模式 */
  readonly protocol: 'http' | 'ws-forward' | 'ws-reverse'
  /** 账号信息（login_info 缓存） */
  readonly info?: { nickname: string; avatar?: string }
}

export interface ForwardNode {
  type: 'user' | 'node'
  /** type='user' 时：消息 id */
  id?: string
  /** type='node' 时：自定义节点 */
  userId?: string
  nickname?: string
  elements?: readonly Element[]
}

export type OneBotAction =
  | 'send_msg' | 'send_private_msg' | 'send_group_msg'
  | 'delete_msg' | 'get_msg' | 'get_forward_msg'
  | 'send_like' | 'set_friend_add_request' | 'set_group_add_request'
  | 'get_login_info' | 'get_stranger_info' | 'get_friend_list'
  | 'get_group_info' | 'get_group_list' | 'get_group_member_info' | 'get_group_member_list'
  | 'get_group_honor_info' | 'get_cookies' | 'get_csrf_token'
  | 'set_group_card' | 'set_group_name' | 'set_group_leave'
  | 'set_group_special_title' | 'set_group_ban' | 'set_group_whole_ban'
  | 'set_group_anonymous_ban' | 'set_group_kick'
  | 'get_status' | 'get_version_info' | 'set_restart' | 'clean_cache'
  // 扩展（NapCat / Lagrange 常见，非标准）
  | (string & {})
```

### 3.4 消息段类型

```ts
export type OneBotSegment =
  | { type: 'text'; data: { text: string } }
  | { type: 'face'; data: { id: string } }
  | { type: 'image'; data: { file: string; url?: string; subType?: 0 | 1; summary?: string } }
  | { type: 'record'; data: { file: string; url?: string; magic?: 0 | 1 } }
  | { type: 'video'; data: { file: string; url?: string } }
  | { type: 'at'; data: { qq: string; name?: string } }        // qq='all' 表示全体
  | { type: 'rps'; data: {} }
  | { type: 'dice'; data: {} }
  | { type: 'shake'; data: {} }
  | { type: 'poke'; data: { type: string; id: string; name?: string } }
  | { type: 'anonymous'; data: { ignore?: 0 | 1 } }
  | { type: 'share'; data: { url: string; title: string; content?: string; image?: string } }
  | { type: 'contact'; data: { type: 'qq' | 'group'; id: string } }
  | { type: 'location'; data: { lat: string; lon: string; title?: string; content?: string } }
  | { type: 'music'; data: { type: 'qq' | '163' | 'xm'; id: string } }
  | { type: 'reply'; data: { id: string } }
  | { type: 'forward'; data: { id: string } }
  | { type: 'node'; data: { user_id?: string; nickname?: string; content?: string | OneBotSegment[] } }
  | { type: 'xml'; data: { data: string; resid?: number } }
  | { type: 'json'; data: { data: string; resid?: number } }
  | { type: 'card'; data: { type: 'qq' | 'group'; id: string } }
  | { type: 'tts'; data: { text: string } }
  | (string & {})
```

---

## 4. 数据结构

### 4.1 事件映射表

**消息事件**：

```ts
interface OneBotMessageEvent {
  post_type: 'message'
  message_type: 'private' | 'group'
  sub_type: string           // private: friend/group/other；group: normal/anonymous/notice
  message_id: number
  message: string | OneBotSegment[]
  raw_message: string
  font: number
  user_id: number
  self_id: number
  time: number
  sender: { user_id: number; nickname: string; card?: string; role?: 'owner' | 'admin' | 'member'; title?: string }
  // group 专有
  group_id?: number
  anonymous?: { id: number; name: string; flag: string }
}
```

| 原始 | Elysia |
|---|---|
| `message_type: 'private'` | `subtype: 'private'`，`channel.type = Direct`，`guildId` 为空 |
| `message_type: 'group'` | `subtype: 'group'`，`channel.type = Text`，`guild.id = String(group_id)` |
| `sender.card` | `User.nick`（群名片）；`User.name` 取 `nickname` |
| `anonymous` 存在 | `User.name = '匿名用户'`，`User.id = 'anon:' + flag`（**匿名者没有真实 uid**） |
| `message_id` | `Message.id = String(message_id)` |
| `time`（秒） | `timestamp = time * 1000` |
| `self_id` | `botId = 'onebot:' + self_id` |
| `sub_type: 'notice'`（群通知消息） | `subtype: 'group'` + `event.notice = true` 属性（`attrs` 里） |

**通知事件**：

| OneBot `notice_type` / `sub_type` | Elysia 事件 | 关键字段映射 |
|---|---|---|
| `group_upload` | `notice/group-upload` | `file` → `target.file`（`Resource{src: url, name, size}`） |
| `group_admin`（set/unset） | `notice/group-admin` | `target.user`，`operator`，`attrs.set` |
| `group_decrease`（leave/kick/kick_me） | `member/removed` | `member.user = target`，`operator`（leave 时为自己） |
| `group_increase`（approve/invite） | `member/added` | 同上，反向 |
| `friend_add` | `notice/friend-add` | `user` |
| `group_recall` | `message/deleted` | `channel` 来自 `group_id`，`messageId` |
| `friend_recall` | `message/deleted` | `channel` 为私聊频道 |
| `notify/poke` | `notice/poke` | `user = target_id`，`operator = sender_id`；`group_id` 可为空 |
| `notify/lucky_king` | `notice/lucky-king` | `target.user = target_id` |
| `notify/honor` | `notice/honor` | `attrs.honor_type` |
| `notify/input_status`（扩展） | `notice/input-status` | 只发 `bot/event`，不建专用事件 |
| `group_card`（扩展） | `member/updated` | `member.nick` 变化 |
| `offline_file`（扩展） | `notice/offline-file` | `target.file` |

**请求事件**：

| OneBot | Elysia |
|---|---|
| `request_type: 'friend'` | `request/friend`，`user`，`comment`，`ticket = flag` |
| `request_type: 'group'`（add/invite） | `request/group-add` / `request/group-invite`，`guild` 来自 `group_id`，`ticket = flag` |

**元事件**：

| OneBot | Elysia |
|---|---|
| `meta_event_type: 'lifecycle'`（enable/disable/connect） | `meta/ready`（`enable`/`connect`）或 `meta/error`（`disable`） |
| `meta_event_type: 'heartbeat'` | `meta/heartbeat`，**同时**调 `bot.heartbeat()` |
| 未知 `meta_event_type` | `meta/onebot.<type>` |

**没进上表的 `sub_type`**（如某些实现的私有通知）→ `notice/onebot.<notice_type>.<sub_type>`，只发 `bot/event` + 对应 `notice/*` 泛型事件，不做专用映射。

### 4.2 消息段 ↔ Element 映射

| OneBot 段 | Elysia | 备注 |
|---|---|---|
| `text` | `text` | 直接 |
| `face` | `face`（`id`） | 映射表见 [412](412-消息编码器.md) §4.4 |
| `image` | `image` | 优先 `url`，其次 `file`；`file` 为本地路径时转 `file://` |
| `record` | `audio` | `magic: 1` 表示变声，进 `attrs` |
| `video` | `video` | 同 image |
| `at` | `at` | `qq='all'` → `role: 'all'`；`name` 保留 |
| `reply` | `quote` | `id` |
| `forward` | `forward` 未知元素 `onebot:forward` | 我们的元素表没有"合并转发"——它是消息容器，不是内容 |
| `node` | `onebot:node` | 仅出现在 `send_forward_msg` 里 |
| `json` / `xml` | `onebot:json` / `onebot:xml`（`attrs.data`） | **安全风险**：卡片可携带钓鱼链接，默认降级为 text `[卡片消息]` |
| `share` | `onebot:share`（`attrs`） | 同上 |
| `contact` / `card` | `sharp`（频道）/ `text` | `contact.type='group'` → `sharp`；`'qq'` → `onebot:contact` |
| `location` | `onebot:location` | 文本降级为 `[位置 lat,lon title]` |
| `music` | `onebot:music` | 降级为链接 |
| `poke` | `onebot:poke` | 微信/QQ 的"拍一拍" |
| `rps` / `dice` / `shake` | `onebot:rps` 等 | 降级为 `[猜拳]` / `[骰子]` / `[窗口抖动]` |
| `anonymous` | 丢弃 | 无跨平台语义 |
| `tts` | `tts` → 编码为 `record` | 仅发送方向 |
| 未知段 | `onebot:<type>` | `keepRawSegments=false` 时丢弃 |

### 4.3 CQ 码

CQ 码是 OneBot 的字符串序列化格式：`[CQ:type,key=value,...]`，文本里混排。

```
[CQ:at,qq=123456] 你好 [CQ:face,id=178][CQ:image,file=abc.image,url=https://...]
```

**转义规则**（必须严格，顺序不能错）：

| 原文 | 转义后 |
|---|---|
| `&` | `&amp;` |
| `[` | `&#91;` |
| `]` | `&#93;` |
| `,` | `&#44;` |

解析时按**逆序**替换：`&#44;` → `,`，`&#93;` → `]`，`&#91;` → `[`，`&amp;` → `&`。**必须最后处理 `&amp;`**，否则 `&amp;#91;` 会被二次解码成 `[`。

```ts
export function escapeCQ(text: string): string
export function unescapeCQ(text: string): string
/** 把字符串切成 (text | segment) 序列；非法 CQ 码原样当文本 */
export function parseCQ(input: string): { text: string } | OneBotSegment[]
export function stringifyCQ(segments: readonly OneBotSegment[]): string
```

**解析的容错**：`[CQ:foo]`（不认识的 type）与 `[CQ:image`（没闭合）都必须**原样当文本**，绝不抛错——一条消息里出现一个坏 CQ 码，不该让整条消息丢掉。

**`useCQCode` 的适用面**：

| 场景 | 建议 |
|---|---|
| 老实现（go-cqhttp 早期）只支持 CQ | `true` |
| NapCat / Lagrange | `false`（消息段更精确，无转义歧义） |
| 发送含 `[` `]` 的文本 | 两种模式都正确（转义逻辑相同） |

默认 `false`。CQ 模式的价值是**排查兼容性**：如果消息段模式发出去的内容不对，切 CQ 试试能快速定位是实现的问题还是我们的问题。

### 4.4 `echo` 字段与会话

OneBot 的 WS 是**全双工多路复用**：我们发 `{action, params, echo}`，它回 `{status, retcode, data, echo}`。`echo` 是我们自己生成的请求 id（ULID），用于把响应与请求对上。

```ts
interface PendingCall {
  echo: string
  action: OneBotAction
  resolve(value: unknown): void
  reject(error: Error): void
  timer: Disposable
}
```

规则：

1. `echo` 用 ULID，**永不复用**。
2. 每个 `call` 有超时（`http.timeoutMs` / `ws` 下同值），超时后从 `pending` 里删除并 reject `SEND_TIMEOUT`。
3. 收到**没有匹配 echo** 的响应 → debug 日志 + 丢弃（可能是上一个连接的超时响应）。
4. `retcode !== 0` → 按 §8 的错误码表映射，`status: 'failed'` 也一样。
5. 连接断开时，把所有 `pending` 全部 reject（`BOT_NOT_ONLINE`），**不重发**——聊天消息重发会造成重复。

### 4.5 昵称与群名片

QQ 有两套名字：`nickname`（QQ 昵称，全局）与 `card`（群名片，本群有效）。

```ts
function toUser(sender: OneBotMessageEvent['sender'], preferNickname: boolean): User {
  const card = sender.card?.trim()
  const name = sender.nickname?.trim()
  return {
    id: String(sender.user_id),
    // nick 永远放群名片（本群语境）
    nick: card || undefined,
    // name 永远是全局昵称，用于跨群识别同一人
    name: preferNickname ? (name || card) : (card || name),
    isBot: false,
  }
}
```

**`preferNickname` 的语义**：`true`（默认）时 `User.name` 优先取 QQ 昵称——用户改群名片不影响身份服务的"人"。`false` 时优先群名片——适合"每个群希望看到不同称呼"的场景。

**@ 的显示名**：OneBot 的 `at` 段有时带 `name`，有时不带。不带时我们只能渲染成 `@123456`（数字），这是平台限制，插件不应假设 `at` 一定有名字。

### 4.6 匿名消息

群匿名（`anonymous` 字段存在）时，`sender.user_id` 是 **0 或随机值**，不能当身份用。

```ts
if (event.anonymous) {
  user = { id: `anon:${event.anonymous.flag}`, name: '匿名用户', nick: event.anonymous.name }
}
```

`flag` 在同一条消息内稳定，跨消息不稳定。**身份服务不会给匿名用户建 `identities` 行**（[426](../runtime/426-身份服务.md) 会跳过 `anon:` 前缀）。匿名用户默认无任何权限。

---

## 5. 生命周期

### 5.1 `ws-reverse`（推荐）的连接建立

```
适配器 apply
  └─ 起 HTTP server，监听 path=/onebot（ws upgrade 走同端口）
       │
       │ OneBot 实现（NapCat）主动连：
       │   GET /onebot?access_token=xxx
       │   Header: X-Self-ID: 123456
       │           X-Signature: sha1=HMAC-SHA1(secret, body)
       ▼
  ① 校验 access_token（等于任一 account.token）
  ② 校验 X-Signature（若 secret 非空）
  ③ 取 header 里的 X-Self-ID
       ├─ 在 accounts 里且未 disabled → 建/复用 OneBotBot，状态 connecting
       ├─ 不在 accounts 但 allowUndeclared=true → 建 bot（name 用 login_info 拉）
       └─ 否则 → 立即 close(4003, 'undeclared self_id')
  ④ 发 get_login_info 拿 nickname/avatar
  ⑤ 进入 online，发 bot/added
  ⑥ 开始处理该连接上的事件帧
```

**一个 selfId 对应一条连接**。同一 selfId 的新连接进来时，**踢掉旧连接**（`close(4001, 'replaced')`）——QQ 允许同一账号被两个实现登录时行为诡异，我们必须保证一个 bot 只有一条活连接。

### 5.2 `ws-forward` 的连接建立

```
bot.start()
  └─ new WebSocket(`${endpoint}?access_token=${token}`, { headers: { 'X-Self-ID': selfId } })
       ├─ 连不上 → reconnecting（退避）
       └─ 连上 → 发 get_login_info → online
```

**`ws-forward` 的一个陷阱**：一个 OneBot 实现（尤其 go-cqhttp 的单账号模式）通常只接受**一条** WS 连接。所以 `ws-forward` 模式下 `accounts` 长度只能是 1；配多了会互相踢。适配器在 `start()` 时检测并报错 `ADAPTER_START_FAILED`，提示改用 `ws-reverse`。

### 5.3 `http` 模式

```
apply
  └─ 若 http.reportPort 非 null：起 HTTP server 收上报
       └─ POST reportPath，body 为 OneBot 事件，带 X-Signature
bot.start()
  └─ 发一次 get_login_info 探活 → online / reconnecting
```

`http` 模式**没有"连接"**：`online` 的含义是"上次探活成功"。心跳靠定时探活（默认 30s 一次 `get_status`）。用户配置容易"能发不能收"，`elysia doctor adapter` 会专门检查 `reportPort` 是否可达。

### 5.4 重连与状态

| 情况 | 处理 |
|---|---|
| WS 断开 | `reconnecting`，退避重连（`ws-forward` 主动重连；`ws-reverse` 等对方连） |
| 心跳超时（90s 无任何帧） | 主动 `close()`，进 `reconnecting` |
| `retcode: 100`（账号被风控/下线） | `bot/removed('auth-failed')`，不重连 |
| `retcode: 1400`（token 错） | 同上 |
| 被踢出群 | 不影响 bot 状态，发 `member/removed(self)` |
| 实现重启 | 表现为 WS 断开 → 重连 |

**`ws-reverse` 下"重连"不归我们做**：对方会自己回来。我们只负责在等待时把状态标成 `reconnecting`，并拒绝 `send`（`BOT_NOT_ONLINE`）。

### 5.5 发送路径

```
bot.send(channelId, elements)
  ├─ ① encoder.encode(elements, { capabilities })
  │      └─ useCQCode ? stringifyCQ(segments) : segments
  ├─ ② 按 channelId 判群聊/私聊
  │      群聊 → send_group_msg { group_id, message }
  │      私聊 → send_private_msg { user_id, message }
  ├─ ③ 限速：群聊额外用 groupLimit
  ├─ ④ transport.send(action, params) → echo 关联
  └─ ⑤ 从 data.message_id 取 id → MessageReceipt
```

---

## 6. 配置项

```jsonc
{
  "entries": {
    "adapter-onebot": {
      "plugin": "@elysia-ai/plugin-adapter-onebot",
      "config": {
        "protocol": "ws-reverse",
        "endpoint": "ws://0.0.0.0:6700",
        "token": "your-access-token",
        "secret": "",
        "accounts": [
          { "selfId": "123456789", "name": "小伊", "disabled": false }
        ],
        "allowUndeclared": false,
        "useCQCode": false,
        "preferNickname": true,
        "keepRawSegments": false,
        "reconnect": {
          "enabled": true,
          "initialDelayMs": 1000,
          "maxDelayMs": 60000,
          "factor": 1.8,
          "jitter": 0.2,
          "maxAttempts": 0
        },
        "sendRate": { "limit": 5, "windowMs": 1000, "groupLimit": 3 },
        "http": {
          "timeoutMs": 15000,
          "keepAlive": true,
          "reportPort": null,
          "reportPath": "/onebot/event"
        },
        "ws": {
          "heartbeatTimeoutMs": 90000,
          "maxPayloadBytes": 8388608,
          "path": "/onebot"
        },
        "keepRawEvent": false
      }
    }
  }
}
```

| 字段 | 默认 | 等级 | 说明 |
|---|---|---|---|
| `protocol` | `"ws-reverse"` | L1 | 切模式要重建连接 |
| `endpoint` | `"ws://127.0.0.1:6700"` | L1 | 见 §3.2 |
| `token` | `""` | L1 | 空 = 不校验（**仅限本机**，生产必须设） |
| `secret` | `""` | L1 | 反向 WS 签名；空 = 不校验 |
| `accounts` | `[]` | L1 | 空 + `ws-reverse` + `allowUndeclared=false` = 拒绝所有连接 |
| `allowUndeclared` | `false` | L0 | 允许未声明 selfId 接入（**危险**：任何知道 token 的实现都能冒充） |
| `useCQCode` | `false` | L0 | 消息段 vs CQ 字符串 |
| `preferNickname` | `true` | L0 | 见 §4.5 |
| `keepRawSegments` | `false` | L0 | 原始段进 `attrs.raw`（排查用） |
| `sendRate.limit` / `windowMs` | `5` / `1000` | L0 | 单账号窗口限速 |
| `sendRate.groupLimit` | `3` | L0 | 群聊更严格；0 = 不限 |
| `ws.heartbeatTimeoutMs` | `90000` | L0 | 收不到任何帧超过此时长 → 断线 |
| `http.reportPort` | `null` | L1 | `http` 模式的上报端口 |

**关于限速的建议值**：QQ 对"同群短时间高频"非常敏感，实测经验是群聊 **3 条/秒**、私聊 5 条/秒不会被风控；超过后可能被临时禁言甚至冻结账号。默认值取这个经验值的下限。agent 流式输出必须做**节流合并**（见 [439](../agent/439-bot-agent桥.md)），不能把每个 token 都发一条。

---

## 7. 事件与扩展点

### 7.1 发出的事件

除 [411](411-适配器契约.md) §7.1 的通用事件外，本适配器特有：

| 事件 | 参数 | 说明 |
|---|---|---|
| `onebot/connected` | `(bot, protocol)` | 连接建立 + 登录信息已拉取 |
| `onebot/disconnected` | `(bot, code, reason)` | WS 关闭 |
| `onebot/api-error` | `(bot, action, retcode, message)` | 任一 action 返回非 0 |
| `onebot/undeclared` | `(selfId)` | 有未声明账号尝试接入（被拒） |
| `onebot/raw` | `(bot, payload)` | 仅 `keepRawEvent=true`；调试用 |

### 7.2 扩展点

| 想扩展 | 做法 |
|---|---|
| 私有消息段（NapCat 的 `markdown` 等） | 在 `encoder.ts` 注册 handler；元素名 `onebot:<type>` |
| 私有 action | `bot.call('napcat_xxx', params)` 直接调 |
| 消息改写（如自动 @ 发送者） | `ctx.on('message/before-send', …)` |
| 加群审批自动化 | 监听 `request/group-add`，调 `bot.handleRequest(flag, true)` |
| 撤回自己的消息 | `bot.deleteMessage(channelId, messageId)`（2 分钟内） |

---

## 8. 错误处理与降级

### 8.1 `retcode` 映射

| OneBot `retcode` | 含义 | 我们的错误 | 处理 |
|---|---|---|---|
| `0` / `1` | 成功 | — | 正常返回 |
| `100` | 参数缺失/格式错 | `SEND_FAILED` | 抛给调用方，记 error（这是我们的 bug） |
| `102` / `103` / `104` | 操作失败/超时/凭证失效 | `API_ERROR` | 抛 |
| `106` | 消息被风控 | `SEND_FAILED`（`detail.blocked = true`） | 抛 + `onebot/api-error` |
| `1200` | 上传文件失败 | `SEND_FAILED` | 抛 |
| `1400` | token 无效 | `BOT_AUTH_FAILED` | 断开 + 不重连 |
| `1401` | 未登录 | `BOT_AUTH_FAILED` | 断开 + 重连一次 |
| `1403` | 无权限 | `CAPABILITY_MISSING` | 抛 |
| `1404` | 资源不存在 | `NOT_FOUND` | 抛 |
| `1500` | 服务端内部错误 | `TRANSIENT` | 重试一次 |
| 其他 | — | `API_ERROR` | 抛，`detail.retcode` 保留 |

### 8.2 降级矩阵

| 情况 | 处理 |
|---|---|
| 消息含 `json`/`xml` 卡片 | 默认降级为 `text("[卡片消息]")`；`keepRawSegments=true` 时保留原段（**但编码回来时仍走降级**） |
| 消息含不支持的段 | `onebot:<type>`，编码时丢弃 |
| 图片只有 `file` 没有 `url`（本地文件） | 转 `file://`；若实现不共享文件系统则编码失败 → 降级为 `[图片]` |
| 发送超长消息 | 按 [412](412-消息编码器.md) §8.3 分段；但**QQ 对连续多条同样敏感**，段间间隔取 `500ms`（比其他平台长） |
| 发送被风控（`106`） | 不重试；把原文与 retcode 记入 audit，`session.send` 抛错 |
| `at` 段缺 `name` | 渲染为 `@<数字>` |
| 匿名消息 | `User.id = anon:<flag>`，无权限 |
| 心跳断流 | 主动断开重连 |
| `allowUndeclared=false` 收到未知 selfId | `close(4003)`，发 `onebot/undeclared` |
| 一个 selfId 已有连接又来新连接 | 踢旧的（`4001 replaced`），发 `bot/status` 两条 |

### 8.3 观测

```
onebot.connection.total{protocol,ok}        counter
onebot.reconnect.total                      counter
onebot.call.total{action,retcode}           counter
onebot.call.duration{action}                histogram
onebot.rate.wait.total                      counter（因限速等待的次数）
onebot.segment.unknown{type}                counter
```

`onebot.rate.wait.total` 持续增长说明有人在刷屏或 agent 流式输出没做节流——这是最值得告警的指标。

---

## 9. 与其他模块的边界

| 模块 | 交界 | 规矩 |
|---|---|---|
| protocol（[410](410-协议模型.md)） | Event / Element | 适配器只翻译，不改模型 |
| Encoder（[412](412-消息编码器.md)） | `MessageEncoder` | OneBot 的 encoder 用 `EncoderBuilder` 组装；CQ 与消息段是两个 `join` 实现 |
| runtime（[420](../runtime/420-消息管线.md)） | 只经事件 | 适配器不认识 Session |
| 身份服务（[426](../runtime/426-身份服务.md)） | `platform='onebot'`，`platform_uid = user_id` | 匿名用户不落库 |
| 调度（[428](../runtime/428-调度.md)） | 可选：跨账号群级限速 | 适配器内建的窗口是必须的 |
| 部署（[451](../ops/451-部署.md)） | `ws-reverse` 需开放端口 | 建议只监听 `127.0.0.1` + 反代 |

**边界提醒**：OneBot 的 `get_group_member_list` 在 2000 人大群里可能返回几十 MB。适配器不做缓存（缓存是身份服务的事），但**必须**支持分页与超时——`getGuildMemberList` 的实现要能被打断。

---

## 10. 测试要点

| 类型 | 用例 | 断言 |
|---|---|---|
| 单元 | CQ 转义 `a&b[c]d,e` | `a&amp;b&#91;c&#93;d&#44;e` |
| 单元 | CQ 反转义 `&amp;#91;` | `&#91;`（不二次解码成 `[`） |
| 单元 | `parseCQ('[CQ:foo]')` | 原样当文本 |
| 单元 | `parseCQ('[CQ:image')`（未闭合） | 原样当文本，不抛错 |
| 单元 | 群消息映射 | `subtype='group'`，`guild.id` = group_id，`user.nick` = card |
| 单元 | `card` 为空的群消息 | `nick=undefined`，`name` = nickname |
| 单元 | 匿名消息 | `user.id` 以 `anon:` 开头，`name='匿名用户'` |
| 单元 | `at` `qq='all'` | `element.role === 'all'` |
| 单元 | `reply` 段 | 变成 `quote`，`quote.id` 正确 |
| 单元 | `json` 卡片默认配置 | 降级为 `text('[卡片消息]')` |
| 单元 | `echo` 超时 | reject `SEND_TIMEOUT`，pending 被清理 |
| 单元 | 收到无匹配 echo 的响应 | 不抛错，debug 日志 |
| 单元 | 连接断开时有 3 个 pending | 全部 reject `BOT_NOT_ONLINE`，不重发 |
| 集成 | `ws-forward` 配 2 个账号 | 启动失败，`ADAPTER_START_FAILED` 提示改 ws-reverse |
| 集成 | 反向 WS：未声明 selfId 接入 | `close(4003)`，发 `onebot/undeclared` |
| 集成 | 反向 WS：同 selfId 二次接入 | 旧连接 `4001`，新连接 online |
| 集成 | 群聊限速：1s 内发 10 条 | 分 4 批（3+3+3+1），无丢失 |
| 集成 | 收到 `106`（风控） | 不重试，`onebot/api-error` 触发，audit 有一条 |
| 契约 | Config 对 `{}` 校验 | 通过，默认 `ws-reverse` + 0 账号 |
| 端到端 | 真实 NapCat（docker） | 启动 → 收到群消息 → 回复 → 撤回 |

---

## 11. 反模式 / 禁止事项

1. ❌ **把 OneBot 的 `user_id` 直接当全框架 `userId`**。必须经 `makeUid('onebot', id)`。
2. ❌ **信任 `allowUndeclared: true`**。它意味着任何知道 token 的人都能冒充任意 QQ 号。
3. ❌ **`ws-forward` 配多个账号**。会互相踢，必须报错而不是"尽力而为"。
4. ❌ **把 `json`/`xml` 卡片原样转发**。钓鱼卡片是 QQ 生态的常见攻击面，默认降级。
5. ❌ **把 `get_group_member_list` 放进消息处理热路径**。2000 人群一次几十 MB，必须懒加载 + 缓存。
6. ❌ **消息发送失败后无限重试**。风控（106）重试只会加重惩罚。
7. ❌ **在适配器里做管理员判断**（读 `sender.role`）。`role` 只放进 `attrs`，权限判定归权限模块。
8. ❌ **把匿名用户当真实用户**。`user_id` 在匿名时是垃圾值。
9. ❌ **依赖 `retcode` 的具体数值做业务逻辑**，除了 §8.1 那几条明确的。实现之间的 retcode 会漂移。
10. ❌ **用 `http` 模式却不配上报**，然后奇怪"为什么收不到消息"。

---

## 12. 未决事项

### 12.1 OneBot 12 的接入时机

- **方案 A**：M4 之后单独做 `adapter-onebot12`（协议差异大：`message` 变成 `segments` 数组、`user_id` 变字符串、事件模型重写）。两个包并存。
- **方案 B**：在同一个包里用 `protocol-version` 配置分支，运行期切换。

倾向 A。B 会让一个包里有两条几乎不相交的代码路径，测试成本翻倍。

### 12.2 群成员缓存的归属

`get_group_member_list` 太贵，必须有缓存。

- **方案 A**：适配器内部 LRU（5 分钟 TTL，100 群）。简单，但多个适配器各缓存一份。
- **方案 B**：身份服务统一缓存（`channels`/`identities` 表 + 内存 LRU），适配器只提供 `fetch`。

倾向 B（一致性更好，`@` 名字解析也要用）。但需要身份服务提供"批量刷新"接口，见 [426](../runtime/426-身份服务.md) 的未决事项。

### 12.3 合并转发（`forward` / `node`）的模型化

当前 `forward` 是未知元素 `onebot:forward`，意味着跨平台不可用。

- **方案 A**：新增内置元素 `forward`（带 `messages: Message[]` 子结构），所有平台按各自方式实现（Discord → 多条消息 + 引用）。
- **方案 B**：保持平台私有，跨平台由插件自己拆。

倾向 A，但要动 [410](410-协议模型.md) 的元素表，且 `forward` 的嵌套深度会与 `maxElementDepth` 冲突——需要在 M2 之前把"元素树深度"的定义改为"不含 forward 子消息"。越晚改代价越大。

### 12.4 是否支持"多实现混挂"

同一个 QQ 号，同时挂 NapCat（主）与 Lagrange（备），主挂了自动切备。

- **方案 A**：不支持。一个 selfId 一条连接，备只能人工切换。
- **方案 B**：`accounts[].primary` + `failover` 组，适配器做故障转移。复杂但实用。

倾向 A（先不做）。B 需要在 Bot 状态机上加"多传输"概念，与 [411](411-适配器契约.md) 的"一个 bot 一个连接"模型冲突，要改就得改基类。
