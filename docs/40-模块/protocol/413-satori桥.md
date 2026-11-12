# 413 · satori 桥

> **一句话**：一个双向转换插头——`adapter-satori` 让 Elysia-AI 连上别人的 satori 服务端，`server-satori` 让 Elysia-AI 自己开一个 satori 服务端给别人连；两边都不改变内核的协议模型。
> **大白话**：家里插座是国标，朋友带来的是欧标插头。我们不重装电路，只买一个转换头。哪天朋友走了，转换头拔掉就行。

---

## 1. 一句话职责

用 satori 协议作为**兼容逃生口**：既能接进现有的 satori 生态（拿现成的平台覆盖），也能把 Elysia-AI 的能力以 satori 协议暴露出去；协议层内核仍然是自研的 `Event` / `Element`。

**明确定位**：satori 是**桥，不是地基**。

| 不做 | 说明 |
|---|---|
| 不让 satori 的类型进入公开 API | `@elysia-ai/protocol` 里没有一个 satori 类型；桥的包内部才 import satori 形状的对象 |
| 不追求 100% 协议覆盖 | 只实现"能跑通消息流"的子集；缺失的 API 显式返回 `not-implemented` |
| 不把 satori 当内部总线 | 内部事件走 cordis，跨实例走 satori 是被支持的**外部**用法 |
| 不承诺对 satori 上游版本的持续兼容 | 桥的维护优先级低于一等适配器（[414](414-onebot适配器.md)、[415](415-其他适配器.md)） |

> 决策依据见 [10-总体架构](../../10-架构/10-总体架构.md) 的 A3：**自研协议模型，satori 作桥**。理由是 satori 的演进节奏不受我们控制，把它的类型铺进内核会让"换协议"变成"重写内核"。

---

## 2. 架构位置与依赖

```
                    ┌─────────────────────────────┐
   外部 satori 服务端 │  adapter-satori（客户端角色） │──┐
                    └─────────────────────────────┘  │
                                                     │  Event / Element
                    ┌─────────────────────────────┐  │  （自研协议模型）
   外部 satori 客户端 │  server-satori（服务端角色）  │──┤
                    └─────────────────────────────┘  │
                                                     ▼
                                          ctx.bots / ctx.adapters
```

| 包 | 目录 | 角色 | 依赖 |
|---|---|---|---|
| `@elysia-ai/adapter-satori` | `packages/adapter-satori/` | 客户端：连别人的 satori 服务端，产出 `Bot` | `protocol`、`kernel`、`ws` |
| `@elysia-ai/server-satori` | `packages/server-satori/` | 服务端：开 HTTP+WS，接受 satori 客户端登录，把 `ctx.bots` 的能力暴露出去 | `protocol`、`kernel`、`webui`（复用 HTTP server 时可选用） |

| 项 | 值 |
|---|---|
| 服务键 | `ctx.satori`（`SatoriService`，管服务端侧的客户端会话）；客户端角色不新增服务，按普通适配器注册到 `ctx.adapters` |
| 依赖方向 | 两个包都只依赖 `protocol` 与 `kernel`，**不依赖 `runtime`、`agent`** |
| 被依赖 | 无（终端包） |
| 配置等级 | `adapter-satori` 的 `endpoint`/`token` 为 L1；`server-satori` 的监听端口为 L2（socket 需重建） |

**为什么客户端角色不叫 `plugin-adapter-satori`**：它是框架包（`packages/`）而非官方插件（`plugins/`），因为它承担"兼容逃生口"的架构职责；用户关掉它只是少一条路，但它的升级需要跟框架同步。命名遵循 [12-仓库与文件结构](../../10-架构/12-仓库与文件结构.md) §1 的树。

---

## 3. 对外 API

### 3.1 客户端角色：`adapter-satori`

```ts
import { z } from 'zod'

export const Config = z.object({
  /** satori 服务端地址，如 https://satori.example.com */
  endpoint: z.string().url(),
  /** 平台名：服务端侧一个 satori 实例可承载多个平台 */
  platform: z.string().default('satori'),
  /** 该服务端上要接入的账号（self_id 由服务端给出） */
  accounts: z.array(z.object({
    selfId: z.string(),          // satori 侧的 user_id
    token: z.string().default(''),
    name: z.string().optional(),
  })).default([]),
  /** 协议版本，用于握手 */
  version: z.string().default('1'),
  reconnect: z.object({
    enabled: z.boolean().default(true),
    initialDelayMs: z.number().default(1000),
    maxDelayMs: z.number().default(60000),
    factor: z.number().default(1.8),
    jitter: z.number().default(0.2),
    maxAttempts: z.number().default(0),
  }).default({}),
  sendRate: z.object({ limit: z.number().default(5), windowMs: z.number().default(1000) }).default({}),
  keepRawEvent: z.boolean().default(false),
})
export type Config = z.infer<typeof Config>
```

```ts
export interface SatoriClientOptions {
  endpoint: string
  platform: string
  selfId: string
  token?: string
  version?: string
  signal?: AbortSignal
}

/** 低层客户端：只做 HTTP + WS 收发，不含 Bot 语义；供 adapter-satori 与测试使用 */
export class SatoriClient {
  constructor(options: SatoriClientOptions)
  /** 打开 WS 并完成 login 握手；resolve 时收到第一个 READY 帧 */
  connect(): Promise<void>
  close(): void
  /** HTTP 调用：POST /v1/<api> */
  call(api: SatoriApiName, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
  /** 事件流 */
  onEvent(handler: (event: SatoriEvent) => void): Disposable
  /** 连接状态 */
  readonly ready: boolean
  readonly selfId: string
  readonly platform: string
}
```

### 3.2 服务端角色：`server-satori`

```ts
export const Config = z.object({
  /** 监听地址；null 表示复用 webui 的 HTTP server */
  host: z.string().default('0.0.0.0'),
  port: z.number().int().min(1).max(65535).default(5141),
  /** 与 webui 共端口（路径前缀 /satori） */
  reuseWebuiServer: z.boolean().default(true),
  path: z.string().default('/satori'),
  /** 允许登录的客户端；空数组 = 拒绝所有（fail-closed） */
  tokens: z.array(z.object({
    token: z.string(),
    /** 该 token 可用的平台；空 = 全部 */
    platforms: z.array(z.string()).default([]),
    /** 该 token 可调用的 API 白名单；空 = 只读 */
    scopes: z.array(z.string()).default([]),
    label: z.string().optional(),
    expiresAt: z.number().optional(),
  })).default([]),
  limits: z.object({
    maxSessions: z.number().int().default(16),
    maxEventBuffer: z.number().int().default(512),
    heartbeatIntervalMs: z.number().int().default(10000),
    callTimeoutMs: z.number().int().default(15000),
  }).default({}),
  /** 暴露哪些 bot 给客户端 */
  expose: z.object({
    botIds: z.array(z.string()).default([]),     // 空 = 全部在线
    platforms: z.array(z.string()).default([]),  // 空 = 全部
    /** 是否允许客户端发消息 */
    allowSend: z.boolean().default(true),
    /** 是否允许客户端调用平台原生 API */
    allowCall: z.boolean().default(false),
  }).default({}),
})
export type Config = z.infer<typeof Config>
```

```ts
export interface SatoriService {
  /** 当前连接的外部客户端 */
  sessions(): readonly SatoriSession[]
  /** 某个 bot 上挂的客户端数 */
  sessionsOf(botId: BotId): readonly SatoriSession[]
  /** 主动踢掉一个会话（令牌吊销、配置变更） */
  disconnect(sessionId: string, reason: string): Promise<void>
  /** 监听器：方便 WebUI 展示"谁连着" */
  onSession(handler: (session: SatoriSession, action: 'open' | 'close') => void): Disposable
  readonly listening: boolean
  readonly address?: { host: string; port: number; path: string }
}

declare module '@elysia-ai/kernel' {
  interface Context {
    satori: SatoriService
  }
}
```

### 3.3 协议基线

我们实现的 satori 子集，按"**必须** / **尽力** / **不支持**"三档：

| 档 | 内容 | 理由 |
|---|---|---|
| **必须** | 登录握手（`login` + 令牌 + 平台/账号）、WS 事件流（含序号与心跳）、`message.create`、`message.get`、`channel.get`、`guild.get`/`guild.list`、`user.get`、`message.delete`（若平台支持）、`READY` 帧 | 没有这些，桥不通 |
| **尽力** | `message.update`、`guild.member.get`/`list`、`channel.list`、`reaction.*`、`message.create` 的 `channel_id`/`user_id` 双目标、富元素（`img`/`audio`/`video`/`file`/`quote`/`button`） | 平台支持就透传 |
| **不支持** | 平台私有的复杂结构（Discord 的 component interaction 细节、飞书卡片的交互回调）、Emoji 反应的部分类型、语音通话 | 显式 `not-implemented` |

**握手**（两个角色共用的语义，字段名以 satori 规范为准）：

```
客户端 → POST <endpoint>/v1/login
         { platform, user_id?, token? }
服务端 → 200 { code: 0, data: { identity, sn } }   或 { code: 非0, message }

客户端 → WS <endpoint>/v1/events?token=...&platform=...&user_id=...
服务端 → READY 帧（含 self 信息、sn 游标）
之后    → 双向：服务端推事件（带递增 sn），客户端发 PING，服务端回 PONG
```

**`sn`（序号）的作用**：断线重连时客户端可以带 `sn` 请求补发。**我们只在服务端角色实现补发**，且缓冲上限 `maxEventBuffer`；超出就告知客户端"必须重新拉全量"。客户端角色遇到服务端不补发时，接受"断线期间事件丢失"——这是桥的**已知能力边界**，必须写进文档而不是假装没有。

### 3.4 事件与元素映射表

**事件映射（satori → Elysia）**：

| satori 事件 | Elysia 事件 | 转换要点 |
|---|---|---|
| `message-created` | `message/created` | `channel.id` + `channel.type` → `subtype`；`user.id` → `User.id`；`message.elements` → `Element[]` |
| `message-updated` | `message/updated` | 同上传 `id` |
| `message-deleted` | `message/deleted` | 无 elements，`message.id` 保留 |
| `guild-added` / `guild-updated` / `guild-removed` | `guild/added` / `guild/updated` / `guild/removed` | 一对一 |
| `guild-member-added` / `-removed` / `-updated` | `member/added` / `member/removed` / `member/updated` | `member.user` → `Member.user` |
| `guild-role-*` | `notice/guild-role-*` | 降为通知（我们无角色模型） |
| `channel-added` / `-updated` / `-removed` | `channel/added` / `channel/updated` / `channel/removed` | 一对一 |
| `login-added` / `login-removed` / `login-updated` | `bot/added` / `bot/removed` / `bot/updated` | 服务端角色下才有 |
| `reaction-added` / `reaction-removed` | `reaction/added` / `reaction/removed` | — |
| `interaction/button` | `request/button` | `ticket` = 平台回调 id |
| `ping` / `pong` | 不对外发 | 只更新心跳时间 |
| 未识别的事件 | `meta/satori.<type>` | 保留 `raw`，只发 `bot/event` |

**元素映射（双向，一张表两个方向）**：

| Elysia Element | satori 元素 | 方向说明 |
|---|---|---|
| `text` | `text` | 直接对应 |
| `at` | `at`（`id`、`name`、`role="all"`） | 直接对应 |
| `sharp` | `sharp` | 直接对应 |
| `quote` | `quote`（`id`） | 直接对应 |
| `image` | `img`（`src`） | `src` 支持 http/data URI |
| `audio` | `audio`（`src`） | 同名 |
| `video` | `video`（`src`） | 同名 |
| `file` | `file`（`src`、`title`） | `name` ↔ `title` |
| `face` | `face`（`id`、`name`） | 同名 |
| `emoji` | `emoji`（`id`、`name`） | 同名 |
| `markdown` | `markdown` | 同名 |
| `code` | **无对应** | 转成 `text` 并加围栏，**同时**保留 `code` 元素的 `lang` 到 `text` 前缀 |
| `br` | `br` | 同名 |
| `p` | `p` | 同名 |
| `button` | `button` | 同名，但 `value` 语义要对齐（satori 的 button 带 `id` 用于交互回调） |
| 链接 | satori 的 `a` | Elysia 侧**没有** `a` 元素：链接就是 text。收到 `a` 时解码为 `text` + `attrs.href`（未知元素 `satori:a`） |
| 其他 | `<platform>:raw` | 未知元素通道，编码时丢弃 |

> **没有 `a` 元素是有意的**：聊天平台对链接的处理差异极大（有的自动预览、有的禁用、有的需要特殊标记）。把链接当成 text，需要预览时由平台决定，避免引入一个"看起来能点、其实各平台行为不一"的元素。satori 的 `a` 在解码时降级为 `text`，URL 放 `attrs.href` 供需要的一方读取。

**映射表是两向独立实现的**：解码表（satori → Elysia）与编码表（Elysia → satori）分别写在两个文件里，不共用一张表。理由是方向不对称（上面 `code` / `a` 两行就是证明），共用会逼着写 `if (direction)` 分支。

### 3.5 能力映射

satori 没有统一的能力声明，平台能力靠"调用失败"探知。我们的策略：

| Elysia 能力 | 在 satori 侧如何判定 |
|---|---|
| `message.create` | 恒为 `true`（协议必须支持） |
| `message.update` / `message.delete` | 登录后**不探测**，声明为 `true`，调用失败时抛 `CAPABILITY_MISSING`（并缓存该 bot 的失败结果 5 分钟） |
| `channel.get` / `guild.get` / `user.get` | 恒为 `true` |
| `guild.member.*` / `reaction.*` | 声明 `false`，除非配置里 `declareCapabilities` 显式打开 |
| `file.upload` | 声明 `false`（satori 没有统一的文件上传语义） |
| `textLimit` | 取配置 `textLimit`，缺省 4000 |

```ts
/** 配置里可显式声明能力，覆盖默认推断 */
declareCapabilities: z.array(z.string()).default([])
```

**为什么默认保守**：桥的另一端是别人的服务端，能力可能随对方部署而变。声明过多会让插件写出"在我的测试环境能用、到用户那里 500"。保守声明 + 失败缓存是更诚实的做法。

---

## 4. 数据结构

### 4.1 客户端角色的 bot

```ts
class SatoriBot extends Bot<SatoriAccountConfig> {
  private client?: SatoriClient
  private lastSn?: number

  protected async connect(signal: AbortSignal) {
    this.client = new SatoriClient({
      endpoint: this.adapter.endpoint,
      platform: this.adapter.platform,
      selfId: this.selfId,
      token: this.config.token,
      signal,
    })
    this.client.onEvent(e => this.onSatoriEvent(e))
    await this.client.connect()
  }

  protected async sendPayload(payload: EncodedMessage): Promise<MessageReceipt> {
    // 编码结果是 satori 元素数组；直接走 message.create
    const res = await this.client!.call('message.create', {
      channel_id: payload.channelId,
      content: payload.body,
    })
    return { id: (res as any).id, channelId: payload.channelId, createdAt: Date.now() }
  }
}
```

### 4.2 服务端角色的会话

```ts
export interface SatoriSession {
  readonly id: string                 // ULID
  readonly tokenLabel: string
  /** 客户端声明的平台 */
  readonly platform: string
  /** 登录的账号；未指定时为"虚拟 bot"（只读） */
  readonly selfId?: string
  /** 绑定的真实 bot（若 selfId 命中 ctx.bots） */
  readonly bot?: Bot
  readonly openedAt: number
  readonly lastPingAt: number
  /** 客户端消费到的最大 sn */
  sn: number
  /** 该会话可用的 API 集合 */
  readonly scopes: ReadonlySet<string>
  send(frame: SatoriFrame): void
  close(code: number, reason: string): void
}
```

### 4.3 帧结构

```ts
export interface SatoriFrame {
  op: number
  body?: unknown
  /** 序号，仅服务端 → 客户端的事件帧携带 */
  sn?: number
}
```

`op` 的具体数值以 satori 规范为准，实现里集中在 `packages/*/src/op.ts` 一处定义，**禁止在业务代码里写字面量数字**。测试用常量引用，避免"规范改了但代码没改"。

### 4.4 事件缓冲（服务端）

```ts
interface EventBuffer {
  /** 环形缓冲，按 sn 递增 */
  frames: SatoriFrame[]
  /** 最小可补发的 sn；更早的已被淘汰 */
  floor: number
}
```

每个会话一份缓冲。`maxEventBuffer` 满了就丢最旧的并把 `floor` 抬高；客户端请求的 `sn < floor` 时返回 `MUST_RESYNC`。

---

## 5. 生命周期

### 5.1 客户端角色

| 阶段 | 触发 | 状态 | 做什么 |
|---|---|---|---|
| 1 | `apply` | — | 解析 `endpoint`；不发请求 |
| 2 | `start()` | `offline` → `connecting` | 每个账号建 `SatoriBot`，并发 `connect()` |
| 3 | `login` 成功 + READY | `connecting` → `online` | 记录 `sn`；发 `bot/added` |
| 4 | WS 断开 | `online` → `reconnecting` | 带 `sn` 重连，请求补发 |
| 5 | 服务端返回 `MUST_RESYNC` | `reconnecting` → `connecting` | 丢弃本地状态，重新全量 READY |
| 6 | 令牌失效（401） | → `offline`（`auth-failed`） | **不重试** |
| 7 | 适配器卸载 | → `disposed` | 关 WS |

### 5.2 服务端角色

| 阶段 | 触发 | 做什么 |
|---|---|---|
| 1 | `apply` | 复用 webui server 或自开 HTTP server；注册路由 `POST /v1/:api`、`GET /v1/events`（WS upgrade） |
| 2 | 收到 `login` | 校验 token（含过期、平台白名单）→ 建 `SatoriSession` → 返回身份 |
| 3 | WS 建立 | 发 READY 帧（含 self、sn 游标、可用 API 列表） |
| 4 | 运行 | 订阅 `bot/event`（`parallel`）→ 过滤 `expose` → 转成 satori 帧 → 广播给会话 |
| 5 | 收到 `call` | 校验 scope → 找到 bot → 调 `bot.send*` / `bot.callApi` → 回结果 |
| 6 | 心跳超时 | `close(4000, 'heartbeat timeout')` |
| 7 | 卸载 | 关闭全部会话（`1001 going away`）→ 关 server（若是自己开的） |

**订阅方式**：服务端角色只订阅 `bot/event`——这是协议层为"旁路消费者"设计的事件（见 [410](410-协议模型.md) §7.1），保证桥不会漏掉任何事件，也不会因为漏订阅某个专用事件而让远端"看不到某类消息"。

### 5.3 一个典型联邦场景

```
Elysia 实例 A（server-satori 开在 /satori）
   └─ 挂了 adapter-onebot，管着 QQ 群
        │
        │ satori 协议（HTTP + WS）
        ▼
Elysia 实例 B（adapter-satori 连 A）
   └─ 把 QQ 群的消息当成普通消息处理
```

在 B 看来，A 就是一个"平台叫 `satori`"的适配器；A 的 `ctx.bots` 在 B 里变成若干 `SatoriBot`。B 的插件完全不知道自己面对的是另一个 Elysia 实例。

---

## 6. 配置项

### 6.1 客户端角色

```jsonc
{
  "entries": {
    "adapter-satori": {
      "name": "@elysia-ai/adapter-satori",
      "config": {
        "endpoint": "https://satori.example.com",
        "platform": "satori",
        "version": "1",
        "accounts": [
          { "selfId": "123456", "token": "satori-token", "name": "远端小伊" }
        ],
        "reconnect": {
          "enabled": true,
          "initialDelayMs": 1000,
          "maxDelayMs": 60000,
          "factor": 1.8,
          "jitter": 0.2,
          "maxAttempts": 0
        },
        "sendRate": { "limit": 5, "windowMs": 1000 },
        "declareCapabilities": ["message.delete"],
        "textLimit": 4000,
        "keepRawEvent": false
      }
    }
  }
}
```

| 字段 | 默认 | 类型 | 等级 | 说明 |
|---|---|---|---|---|
| `endpoint` | 无（必填） | url | L1 | 服务端地址，改它要重建连接 |
| `platform` | `"satori"` | string | L1 | 在对端眼里我们是什么平台 |
| `version` | `"1"` | string | L1 | 协议版本，握手时上报 |
| `accounts` | `[]` | array | L1 | 空 = 适配器在线但无 bot |
| `reconnect.*` | 见 [411](411-适配器契约.md) §6.1 | object | L1 | 与所有适配器一致 |
| `declareCapabilities` | `[]` | string[] | L0 | 强制声明为支持的能力；默认保守推断 |
| `textLimit` | `4000` | int | L0 | 分段长度；对端的实际限制未知，保守取值 |
| `keepRawEvent` | `false` | bool | L0 | 保留 satori 原始事件 |

### 6.2 服务端角色

```jsonc
{
  "entries": {
    "server-satori": {
      "name": "@elysia-ai/server-satori",
      "config": {
        "reuseWebuiServer": true,
        "host": "0.0.0.0",
        "port": 5141,
        "path": "/satori",
        "tokens": [
          {
            "token": "change-me",
            "platforms": [],
            "scopes": ["message.create", "message.get", "channel.get", "guild.get", "user.get"],
            "label": "实验用客户端",
            "expiresAt": null
          }
        ],
        "limits": {
          "maxSessions": 16,
          "maxEventBuffer": 512,
          "heartbeatIntervalMs": 10000,
          "callTimeoutMs": 15000
        },
        "expose": {
          "botIds": [],
          "platforms": [],
          "allowSend": true,
          "allowCall": false
        }
      }
    }
  }
}
```

| 字段 | 默认 | 类型 | 等级 | 说明 |
|---|---|---|---|---|
| `reuseWebuiServer` | `true` | bool | L2 | 与 WebUI 共用端口（路径 `/satori`）；关闭则自开端口 |
| `host` / `port` | `0.0.0.0` / `5141` | — | L2 | 仅在 `reuseWebuiServer=false` 时生效 |
| `path` | `"/satori"` | string | L2 | 路由前缀 |
| `tokens` | `[]` | array | L0 | **空 = 拒绝所有连接**（fail-closed） |
| `tokens[].scopes` | `[]` | string[] | L0 | 空 = 只读（可拉事件，不可发消息） |
| `limits.maxSessions` | `16` | int | L0 | 超出直接拒绝新会话 |
| `limits.maxEventBuffer` | `512` | int | L0 | 每会话事件缓冲条数 |
| `limits.heartbeatIntervalMs` | `10000` | int | L0 | 服务端主动 PING 间隔 |
| `limits.callTimeoutMs` | `15000` | int | L0 | 单次 API 调用超时 |
| `expose.botIds` | `[]` | string[] | L0 | 空 = 全部在线 bot |
| `expose.platforms` | `[]` | string[] | L0 | 空 = 全部平台；**建议显式限制**，否则会把不该外露的账号暴露出去 |
| `expose.allowSend` | `true` | bool | L0 | 客户端能否发消息 |
| `expose.allowCall` | `false` | bool | L0 | 客户端能否调用平台原生 API（默认关闭：原生 API 无能力模型，无法审计） |

---

## 7. 事件与扩展点

### 7.1 本页发出的事件

| 事件 | 参数 | 模式 | 角色 |
|---|---|---|---|
| `satori/session-open` | `(session)` | `emit` | 服务端 |
| `satori/session-close` | `(session, reason)` | `emit` | 服务端 |
| `satori/call` | `(session, api, params)` | `waterfall` | 服务端：**可改写或否决**外部调用 |
| `satori/resync` | `(session, requestedSn)` | `emit` | 服务端：客户端请求补发超出缓冲 |
| `satori/connected` | `(bot, endpoint)` | `emit` | 客户端 |
| `satori/protocol-error` | `(side, error)` | `emit` | 两侧：帧格式错、未知 op |

**`satori/call` 是所有外部调用的唯一闸门**：

```ts
ctx.on('satori/call', (session, api, params) => {
  // 外部客户端想给某个群发消息：只允许白名单群
  if (api === 'message.create' && !ALLOWED.has(params.channel_id)) {
    throw new SatoriError('forbidden', 'channel not allowed')
  }
  return { ...params, extra: 'x' }   // 返回对象 = 改写参数
})
```

返回值语义：`undefined` = 不改；返回对象 = 替换参数；抛错 = 拒绝（客户端收到 `code != 0`）。这与 cordis 的 `waterfall` 一致（见 [22-事件与中间件](../../20-约定/22-事件与中间件.md)）。

### 7.2 扩展点

| 想扩展 | 做法 |
|---|---|
| 自定义 satori 平台名到我们的 `platform` 的映射 | 客户端配置 `platform` |
| 服务端额外的 API | 注册 `satori/call` 监听器，`api` 以 `elysia.*` 前缀命名 |
| 外部客户端鉴权 | `tokens` + `satori/call` 双层 |
| 事件过滤 | `expose` + `satori/call` 里按 `api` 判定 |

**禁止**：在桥里加业务逻辑（如"外部客户端发的消息自动进 agent"）。要这样做，装 `bot-agent-bridge` 插件——它和桥互不认识。

---

## 8. 错误处理与降级

### 8.1 错误码

```ts
export class SatoriError extends ElysiaError {
  constructor(
    code:
      | 'SATORI_CONNECT_FAILED' | 'SATORI_AUTH_FAILED' | 'SATORI_PROTOCOL_MISMATCH'
      | 'SATORI_FRAME_INVALID' | 'SATORI_NOT_IMPLEMENTED' | 'SATORI_TIMEOUT'
      | 'SATORI_FORBIDDEN' | 'SATORI_SESSION_LIMIT' | 'SATORI_MUST_RESYNC',
    message: string,
    detail?: { side?: 'client' | 'server'; api?: string; status?: number; cause?: unknown },
  )
}
```

**错误码到 satori 响应的映射**（服务端角色）：

| 内部错误 | satori 响应 |
|---|---|
| `SATORI_FORBIDDEN` | `{ code: 403, message }` |
| `NOT_FOUND` | `{ code: 404, message }` |
| `SATORI_NOT_IMPLEMENTED` | `{ code: 501, message }` |
| `SATORI_TIMEOUT` | `{ code: 504, message }` |
| 其他内部错误 | `{ code: 500, message }`（**不带堆栈**，堆栈只进本地日志） |

`code` 的具体数值以 satori 规范为准；实现集中在 `src/code.ts`。

### 8.2 降级矩阵

| 情况 | 客户端角色 | 服务端角色 |
|---|---|---|
| 对端返回未知元素 | 解码为 `satori:<type>` 未知识别元素，降级为 text | 未知元素按 [412](412-消息编码器.md) 降级 |
| 对端不支持某 API | 抛 `SATORI_NOT_IMPLEMENTED`；缓存 5 分钟 | 返回 `501` |
| 断线重连无法补发 | 接受丢失，发 `satori/resync` 事件 | 返回 `MUST_RESYNC` |
| 心跳丢失 | 视为断线，进重连 | 关会话 |
| 令牌过期 | `auth-failed`，不重试 | `403`，关会话 |
| 帧解析失败 | 记 warn，跳过该帧 | 关会话（协议污染不可容忍） |
| 会话数超限 | — | `SATORI_SESSION_LIMIT`，拒绝新连接 |
| 事件缓冲溢出 | — | 抬高 `floor`，客户端需 resync |

**服务端的安全底线（fail-closed）**：

1. `tokens` 为空 → 拒绝所有连接（不是"允许所有"）。
2. `scopes` 为空 → 只读，不能发消息。
3. `expose.platforms` 与 `expose.botIds` 都为空 → 暴露**全部**在线 bot。这是唯一的例外，且必须在启动日志里打一条醒目的 warn。更安全的默认是"都为空 = 不暴露任何 bot"，但那会让第一次配置的人以为坏了。取舍写在 §12。

### 8.3 观测

```
satori.client.connect.total{ok}          counter
satori.client.resync.total               counter
satori.server.session.active             gauge
satori.server.call.total{api,code}       counter
satori.server.call.duration{api}         histogram
satori.server.event.dropped{reason}      counter
```

---

## 9. 与其他模块的边界

| 模块 | 交界 | 规矩 |
|---|---|---|
| protocol（[410](410-协议模型.md)） | Event / Element / Bot / Adapter | 桥**不扩展**协议类型；缺的东西走 `satori:*` 未知元素 |
| Encoder（[412](412-消息编码器.md)） | 客户端角色的 encoder | satori 的编码就是"元素树直传"，编码器只做降级与非支持元素的剔除 |
| runtime（[420](../runtime/420-消息管线.md)） | 只经事件 | 桥不认识 Session |
| webui（[440](../webui/440-webui宿主.md)） | 服务端复用 HTTP server | 桥不自己实现静态资源与鉴权；复用宿主的连接与会话 |
| 部署（[451](../ops/451-部署.md)） | 端口与反代 | 生产环境应把 `/satori` 放在内网或加 IP 白名单 |

**一条容易踩的边界**：`server-satori` 与 `webui` 共用端口时，**不能**复用 WebUI 的登录态。WebUI 的 token 是人用的（`webui_tokens` 表），satori 的 token 是机器用的（配置里的 `tokens` 数组）。混用会让"给一个机器人发消息"变成"登录控制台"。两者鉴权逻辑独立，只共用 TCP 端口与 HTTP 路由分发。

---

## 10. 测试要点

| 类型 | 用例 | 断言 |
|---|---|---|
| 单元 | 事件映射：`message-created` → `MessageEvent` | `subtype` 由 `channel.type` 正确推导（私聊/群/频道） |
| 单元 | 元素往返：`at`/`img`/`quote`/`button` | 编解码后语义等价 |
| 单元 | `code` 元素 → satori | 变成带围栏的 `text`，`degraded` 记录一次 |
| 单元 | 收到 `a` 元素 | 变成 `text` + `attrs.href`，不被当成可点击链接 |
| 单元 | 未知 satori 元素 | `satori:xxx`，`keepUnknown=false` 时丢弃 |
| 单元 | `sn` 缺口检测 | 客户端发现 `sn` 跳跃 → 发 `satori/resync` → 触发全量重拉 |
| 单元 | 服务端 `tokens=[]` | 登录返回 403，且启动日志有 warn |
| 单元 | 服务端 `scopes=[]` 的会话调 `message.create` | `403`，事件流仍可用 |
| 集成 | 客户端角色对假 satori 服务端 | 登录 → 收消息 → 发送 → 断线 → 重连补发 |
| 集成 | 服务端角色 + 假客户端 | 登录 → 收到 READY → 收到 `bot/event` 转发的帧 → 调 API 成功 |
| 集成 | 两个 Elysia 实例联邦 | A 收 QQ 消息 → B 收到并回复 → A 发出 → 用户看到 |
| 集成 | 心跳超时 | 会话被关闭，`satori/session-close` 触发 |
| 安全 | 会话尝试调 `expose` 之外的 bot | `403`，不泄露 bot 是否存在 |
| 性能 | 1000 事件广播给 8 个会话 | < 50 ms，无事件错序 |

---

## 11. 反模式 / 禁止事项

1. ❌ **把 satori 类型放进 `@elysia-ai/protocol` 的导出面**。桥的存在意义就是把它挡在外面。
2. ❌ **在没有 token 的情况下默认放行**。空 `tokens` = 拒绝。
3. ❌ **把 satori 当作多实例之间的首选通信方式**。它是兼容层；我们自己的多实例能力（若有）应该走 WebUI 的 RPC。
4. ❌ **在桥里做消息去重**。协议层已经做了（[410](410-协议模型.md) §5.2）；桥重复做会让"同一消息在两个 Elysia 实例间来回反弹"。
5. ❌ **信任客户端声明的 `platform`**。它只是路由提示；`expose` 与 `scopes` 才是闸门。
6. ❌ **给外部客户端开放 `call`（平台原生 API）而不审计**。默认关闭，打开时必须进 `audit_logs`。
7. ❌ **在 satori 帧里塞我们的私有字段**（`__elysia_session` 之类）。对端不认识会丢，且破坏协议兼容。
8. ❌ **把 `sn` 当作持久化游标**。它只在会话生命周期内有效；重启后必须重新 READY。
9. ❌ **用 satori 桥替代一等适配器**。"先接 satori 再说"会导致能力缺失、限速失控、错误码丢失——桥是逃生口，不是主路。

---

## 12. 未决事项

### 12.1 服务端默认暴露范围

- **方案 A（当前）**：`expose.botIds` 与 `expose.platforms` 都为空时暴露全部在线 bot，启动日志 warn。上手快，但一个配错的反代就能让外人给所有群发消息。
- **方案 B**：都为空时不暴露任何 bot，必须显式列出。安全，但首次配置的体验是"连上了但什么也看不到"，容易误判为 bug。

倾向 B + WebUI 上提供"一键暴露全部（含风险提示）"按钮——把默认安全与上手简单分开。需要 [440-webui宿主](../webui/440-webui宿主.md) 配合。

### 12.2 是否实现 satori 的 `message.create` 到"多平台广播"

satori 允许一个服务端承载多个平台，客户端可以不带 `platform` 直接发消息。

- **方案 A**：不支持，客户端必须显式指定 `platform` + `channel_id`。语义清晰。
- **方案 B**：不带 `platform` 时按 `ctx.bots.pick()` 选一个 bot。方便但有歧义（"我到底发到哪了"）。

倾向 A。歧义在联邦场景下会被放大：两个 Elysia 实例互相连着时，模糊目标很容易造成消息环。

### 12.3 `server-satori` 是否要支持"上游 satori 服务端级联"

即 A 连 B、B 连 C 的链式转发。

- **方案 A**：不专门支持。级联天然可以工作（每跳都是一个普通 satori 客户端），但 `sn` 与事件 id 会在每跳重新生成，去重失效。
- **方案 B**：在帧里透传 `origin_id`（原始平台的 message id），各跳去重时都用它。

倾向 B，但需要先在协议层把 `Event.id` 的语义从"平台消息 id"改成"原始消息 id + 跳数"——这会动 [410](410-协议模型.md)，必须在 M2 前定下来，越晚改成本越高。

### 12.4 依赖策略

桥是否 vendor 一份 satori 的协议定义（像 cordis 那样），还是直接依赖 `@satorijs/protocol` npm 包？

- **方案 A**：直接依赖 npm 包。省事，但上游一改就跟着抖；我们只用到其中很小一部分。
- **方案 B**：只依赖**类型**（devDependency），运行时零依赖，字段名在我们自己的 `src/satori-types.ts` 里重新声明一遍。

倾向 B：桥的价值在于"窄"，vendoring 整个协议定义与"不把 satori 铺进内核"的原则自相矛盾。
