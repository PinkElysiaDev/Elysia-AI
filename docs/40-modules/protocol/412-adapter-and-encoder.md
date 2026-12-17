# 412 · Adapter/Bot 契约、MessageEncoder 发送管线与 Satori 双向联邦桥

> 本文档定义 `@elysia-ai/protocol` 的运行时引擎：核心服务 `ctx.protocol`（`ProtocolService`）、`Adapter` 与 `WsClientAdapter` 断线重连基座、`Bot` 与 `MessageEncoder` 六阶段统一发送管线、`internal:` 临时媒体与 `JsonForm`，以及内置的 **Satori v1 双向联邦桥（Server + Client）**。

---

## 1. 一句话职责与通俗类比

> **一句话职责**：统一托管所有聊天平台的网络长连接与机器人账号（`ctx.protocol`），通过确定性的 `MessageEncoder` 管线把富消息 AST 安全送达目标频道，并借助内置的 Satori v1 双向联邦桥让 Elysia-AI 既能对外输出协议能力，也能零重写直接复用外部 Satori 生态适配器。

**通俗类比**：
- **`ctx.protocol`（`ProtocolService`）**就像**国际机场塔台与值机总控**：登记哪家航司（`Adapter`）的哪架飞机（`Bot`）在线执飞；不管谁要寄包裹，一律拿标准收件地址（`ChannelTarget`）交给总控 `ctx.protocol.send(...)`。
- **`WsClientAdapter`** 就像**带防串线保险丝的自动驾驶通信链路**：网络闪断时按指数退避重连，同时给每次连接贴上递增编号 `connectionId`，彻底防止“上一次断掉的旧连线迟到回调把刚连上的新连线给掐断”。
- **`MessageEncoder`** 就像**标准化打包发货流水线**：准备（`prepare`）→ 展开组件与平台降级（`transform`）→ 安检改写/拦截（`runtime/before-send`）→ 逐件装箱（`visit`）→ 分批装车发货并记录异常（`flush`）→ 回执归档（`runtime/after-send`）。
- **Satori 双向联邦桥**就像**国际航空代码共享联盟**：作为 **Satori Server**，可以把你接入的 Bot 能力以标准协议开放给外部工具；作为 **Satori Client**，连上社区现成的 Satori 适配器进程就能在本地自动“长出”标准 `Bot` 实例，不花一分重写成本！

---

## 2. 包归属、服务键与依赖边界

| 维度 | 规范定义 |
|---|---|
| **所属 npm 包** | `@elysia-ai/protocol`（核心协议层 `packages/protocol/src/index.ts`，层级：**L1**）；Satori v1 双向联邦引擎独立承载于 `Elysia-Plugins` 中的 `@elysia-ai/plugin-adapter-satori`（层级：**L6**） |
| **核心服务键** | `ctx.protocol`（`ProtocolService`，`static readonly provide = 'protocol' as const`） |
| **强依赖** | 仅强依赖 `@elysia-ai/kernel`（L0，使用 `Service`、`Context`、`ctx.effect`、`ctx.logger`、`ElysiaError`） |
| **可选软探测** | 需对外暴露 HTTP/WS 端点的适配器（如 `@elysia-ai/plugin-adapter-satori`、`adapter-onebot`、`adapter-telegram`、`adapter-lark`）默认支持独立端口监听；当 `mountOnWebui: true` 时，通过 `ctx.get('webui', true)` 可选探测并调用 **`ctx.webui.registerPublicApp('/public/<pluginId>', subApp, { pluginId, onUpgrade? })`**（例如 `/public/adapter-satori`、`/public/adapter-onebot`、`/public/adapter-telegram`、`/public/adapter-lark`）与常驻 Hono 宿主共端口挂载（自动隔离管理员 Cookie、插件卸载原子摘除，若 `ctx.webui` 不可用则自动降级为独立监听；**严禁把 `webui` 写进 `inject` 或 `dependencies`**） |
| **严禁依赖** | 严禁依赖 `@elysia-ai/database`、`@elysia-ai/runtime`、`@elysia-ai/agent`、`cordis`（红线 1、红线 2） |
| **L1/L2 零环路与单一派发点说明** | `MessageEncoder.send()` 是全仓 `runtime/before-send`（`waterfall`）与 `runtime/after-send`（`emit`）的**唯一派发点**。`SendOptions` 接收可选 `filterContext?: object`：当由 `@elysia-ai/runtime`（L2）的 `ctx.runtime.send()` 调用时，L2 构造带 `[Context.filter]` 焊接的 `OutboundFilterContext` 并通过 `options.filterContext` 透传进来作为事件 `thisArg`，从而同时满足按频道/会话作用域过滤与**零重复派发**；出站上下文 DTO（`SendOptions`、`OutboundSendContext`、`OutboundSentRecord`、`SendOutcome`）定义并导出自 `@elysia-ai/protocol`，严格保持 **L1 → L2 单向无环**。 |

---

## 3. 核心概念与工作机制

### 3.1 `ctx.protocol` 与 Cordis `ctx.effect` 自动托管关系

任何适配器插件（如 OneBot、Telegram、Satori Client）向 `ctx.protocol` 注册 `Adapter` 或 `Bot` 时，`ProtocolService` 通过 Cordis Tracker 自动把清理逻辑绑定到**调用方插件自己的 `ctx.effect`** 上：

```text
  适配器插件 Fiber (e.g. @elysia-ai/plugin-adapter-onebot)
    │
    ├─► ctx.protocol.registerAdapter(adapter)
    │     └── 自动在调用方 ctx.effect 记账：卸载时 stop() + 取消重连 + 注销 Adapter
    │
    └─► ctx.protocol.registerBot(bot)
          └── 自动在调用方 ctx.effect 记账：setStatus('disconnecting') → 解绑 → setStatus('offline')
                                            → 从 ProtocolService 注册表移除

  【当管理员在 WebUI 停用插件或触发 L1 热重载时】
    Cordis 按 LIFO 逆序执行清理：
      1) 拒绝新出站调用（返回 PROTO_BOT_OFFLINE）
      2) 中止未完成重连定时器与 AbortController
      3) 关闭底层 WebSocket / HTTP 监听句柄
      4) 广播 protocol/bot-status (offline) → 0 僵尸连接、0 内存泄漏
```

### 3.2 `MessageEncoder` 六阶段统一出站管线

```text
  ctx.protocol.send(target, content, options)
        │  查找 bot = getBot(target.platform, target.botId)
        ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │                 MessageEncoder 统一出站管线                          │
  │                                                                     │
  │  阶段 1: prepare()                                                   │
  │     校验 Bot 在线态与 AbortSignal，初始化平台缓冲与分片状态            │
  │                                  │                                  │
  │  阶段 2: transform(fragment)                                         │
  │     h.normalize() → 展开自定义组件 → 按 bot.capabilities 降级         │
  │     (如无原生按钮平台自动把 button/markdown 转为安全降级 AST)         │
  │                                  │                                  │
  │  阶段 3: ctx.waterfall(filterCtx, 'runtime/before-send', sendCtx, inner)  │
  │     全仓唯一派发点（可选 filterCtx 作 thisArg 支持按会话/频道过滤）：      │
  │     洋葱拦截、敏感词过滤、频控、水印改写，或直接短路 cancelled: true       │
  │                                  │                                  │
  │  阶段 4: visit(element) 逐节点遍历                                   │
  │     平台子类把 12 种 Element 译为原生段；遇分段边界（quote/超长）     │
  │     主动调用中间 flush() 切分多条消息                                 │
  │                                  │                                  │
  │  阶段 5: flush() 分片发送与容错                                      │
  │     调用平台 API（含 JsonForm 自动 JSON/multipart 升级）             │
  │     收集全部 messageIds；若部分分片失败，汇总抛出 AggregateError       │
  │                                  │                                  │
  │  阶段 6: ctx.emit(filterCtx, 'runtime/after-send', record)          │
  │     全仓唯一派发点：广播出站回执（含 messageIds/echoHop/traceId）     │
  │     供 Runtime Anti-Echo 登记、审计与 WebUI 实时流消费                │
  └─────────────────────────────────────────────────────────────────────┘
```

### 3.3 Satori v1 双向联邦桥拓扑

```text
  ┌──────────────────────────────┐        HTTP POST /v1/:method        ┌──────────────────────────────┐
  │   外部 Satori 客户端 / 工具   │ ──────────────────────────────────► │       Satori Server          │
  │  (其他 Bot / 外部 Agent 进程) │ ◄────────────────────────────────── │  (@elysia-ai/plugin-adapter-satori) │
  └──────────────────────────────┘   WS /v1/events (IDENTIFY + sn重放) │  • 读取 ProtocolMethods 元表  │
                                     GET /v1/proxy/:url (白名单代理)    │  • 5 分钟环形事件重放缓冲     │
                                                                       └──────────────▲───────────────┘
                                                                                      │ 读取/分派
                                                                            ┌─────────┴─────────┐
                                                                            │   ctx.protocol    │
                                                                            │  ProtocolService  │
                                                                            └─────────▲─────────┘
                                                                                      │ 自动孵化本地 Bot
  ┌──────────────────────────────┐        HTTP POST /v1/:method        ┌──────────────┴───────────────┐
  │ 外部 Satori Server / 社区进程 │ ◄────────────────────────────────── │       Satori Client          │
  │ (Chronocat / 社区适配器群)    │ ──────────────────────────────────► │  (继承 WsClientAdapter)      │
  └──────────────────────────────┘   WS /v1/events (READY → logins[])  │  • 零重写复用社区 Satori 生态 │
                                                                       └──────────────────────────────┘
```

---

## 4. 核心 API 与契约定义

### 4.1 `ProtocolService`（`ctx.protocol`）

```ts
import {
  Service,
  ElysiaError,
  ErrorDomain,
  type Context,
  type Disposable,
  type CancellableOptions,
} from '@elysia-ai/kernel'
import type {
  ChannelTarget,
  Fragment,
  Element,
  LoginStatus,
  ProtocolMethodName,
} from './universal.ts'

declare module '@elysia-ai/kernel' {
  interface Context {
    protocol: ProtocolService
  }
}

export interface SendOptions extends CancellableOptions {
  /** 关联链路追踪 ID */
  readonly traceId?: string
  /** 关联入站会话 ID（可选） */
  readonly sessionId?: string
  /** 防回声跳数：直接回复为 1，级联触发递增，超阈值由 Runtime 熔断 */
  readonly echoHop?: number
  /** 若目标平台支持引用，显式附加引用消息 ID */
  readonly quoteMessageId?: string
  /** 是否跳过本次 markdown/button 自动降级（仅调试用，默认 false） */
  readonly skipDegrade?: boolean
  /**
   * 可选出站作用域过滤上下文（作为 runtime/before-send 与 runtime/after-send 的事件 thisArg）。
   * 当由 L2 ctx.runtime.send() 调用时，传入已焊接 [Context.filter] 的 OutboundFilterContext，
   * 使 MessageEncoder.send() 作为全仓唯一派发点同时支持按会话/频道过滤与零重复派发。
   */
  readonly filterContext?: object
}

export interface SendResult {
  readonly messageIds: readonly string[]
  readonly cancelled: boolean
  readonly cancelReason?: string
  readonly chunksSent: number
}

export interface TempMediaMeta {
  readonly filename: string
  readonly mime: string
  /** 生存时间，默认 300_000 ms（5 分钟），上限 3_600_000 ms */
  readonly ttlMs?: number
  /** 单文件最大校验字节数，默认 16 MiB */
  readonly maxBytes?: number
}

export interface TempMediaHandle {
  /** 协议内部 URI，格式：internal:media/<opaqueToken> */
  readonly uri: string
  /** 若已启用 HTTP 暴露，提供可签名的只读下载路径 */
  readonly token: string
  readonly mime: string
  readonly filename: string
  readonly size: number
  readonly expiresAt: number
  readonly dispose: Disposable
}

export interface ResolvedMedia {
  readonly data: Uint8Array
  readonly mime: string
  readonly filename: string
}

export class ProtocolService extends Service {
  static readonly provide = 'protocol' as const
  static readonly inject = [] as const

  /** 注册适配器；自动绑定调用方 ctx.effect，插件卸载时自动调用 adapter.stop() */
  registerAdapter(_adapter: Adapter): Disposable {
    throw new Error('implemented in @elysia-ai/protocol')
  }

  /** 注册 Bot 实例；若同 (platform, botId) 已存在活跃实例，先校验冲突再登记，并绑定调用方 ctx.effect */
  registerBot(_bot: Bot): Disposable {
    throw new Error('implemented in @elysia-ai/protocol')
  }

  /** 按 (platform, botId) 精确查找在线或已登记的 Bot */
  getBot(_platform: string, _botId: string): Bot | undefined {
    throw new Error('implemented in @elysia-ai/protocol')
  }

  /** 返回当前已登记 Bot 的只读快照列表（绝不暴露内部 Map/Set 引用） */
  listBots(_filter?: {
    readonly platform?: string
    readonly status?: LoginStatus
  }): readonly Bot[] {
    throw new Error('implemented in @elysia-ai/protocol')
  }

  /**
   * 统一出站消息入口：
   * 校验 ChannelTarget → 定位目标 Bot → 驱动 MessageEncoder 六阶段管线。
   * Bot 离线或不存在时抛出 ElysiaError('PROTO_BOT_OFFLINE', { retryable: true })。
   */
  async send(
    _target: ChannelTarget,
    _content: Fragment,
    _options?: SendOptions,
  ): Promise<SendResult> {
    throw new Error('implemented in @elysia-ai/protocol')
  }

  /** 登记临时二进制媒体，返回 internal:media/<token> 句柄；随 TTL 或调用方插件卸载自动释放 */
  async registerMedia(
    _source: Uint8Array | Blob | ReadableStream<Uint8Array>,
    _meta: TempMediaMeta,
  ): Promise<TempMediaHandle> {
    throw new Error('implemented in @elysia-ai/protocol')
  }

  /** 解析 internal:media/<token>、data: URI 或受控外部 URL 为内存二进制，供编码器上传 */
  async resolveMedia(_uri: string, _options?: CancellableOptions): Promise<ResolvedMedia> {
    throw new Error('implemented in @elysia-ai/protocol')
  }
}
```

### 4.2 `Adapter` 基类与 `WsClientAdapter` 通用重连基座

`WsClientAdapter` 把最容易写错的 4 件事一次性做扎实：**`connectionId` 防陈旧回调、指数退避 + Full Jitter、心跳看门狗、URL Token 日志脱敏**。

```ts
// Node 端必须显式引入 `ws` 库（严禁使用全局 WHATWG `new WebSocket()`，
// 因标准浏览器/WHATWG WebSocket 构造器不支持自定义 HTTP Header，会静默丢弃 Authorization 鉴权头！）
import WebSocket from 'ws'

export interface WsReconnectPolicy {
  readonly baseDelayMs: number
  readonly maxDelayMs: number
  readonly jitterRatio: number
  /** 连接持续存活超过该时长后重置重试计数，默认 30_000 ms */
  readonly stableResetMs: number
  /** 命中此类 WS Close Code 时判定为配置/鉴权永久错误，停止重试 */
  readonly fatalCloseCodes: readonly number[]
  readonly heartbeatIntervalMs: number
  readonly heartbeatTimeoutMs: number
}

export const DefaultWsReconnectPolicy: WsReconnectPolicy = {
  baseDelayMs: 1_000,
  maxDelayMs: 60_000,
  jitterRatio: 0.25,
  stableResetMs: 30_000,
  fatalCloseCodes: [4001, 4003, 4004],
  heartbeatIntervalMs: 15_000,
  heartbeatTimeoutMs: 10_000,
}

/** 脱敏 URL 中的凭证（?access_token=... / ?token=... / user:pass@host），绝不写入明文日志 */
export function redactUrlCredentials(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.username) parsed.username = '***'
    if (parsed.password) parsed.password = '***'
    for (const key of [...parsed.searchParams.keys()]) {
      if (/token|secret|key|auth|pass/i.test(key)) {
        parsed.searchParams.set(key, '***')
      }
    }
    return parsed.toString()
  } catch {
    return '[INVALID_URL_REDACTED]'
  }
}

export abstract class Adapter {
  abstract readonly platform: string
  protected readonly ctx: Context
  protected readonly bots = new Set<Bot>()

  constructor(ctx: Context) {
    this.ctx = ctx
  }

  abstract start(signal: AbortSignal): Promise<void>
  abstract stop(): Promise<void>
}

export abstract class WsClientAdapter extends Adapter {
  #connectionId = 0
  #attempt = 0
  #socket: WebSocket | null = null
  #retryTimer: ReturnType<typeof setTimeout> | null = null
  #stableTimer: ReturnType<typeof setTimeout> | null = null
  #stopped = false

  protected readonly policy: WsReconnectPolicy

  constructor(ctx: Context, policy?: Partial<WsReconnectPolicy>) {
    super(ctx)
    this.policy = { ...DefaultWsReconnectPolicy, ...policy }
  }

  /**
   * 子类实现：构造连接 URL 与自定义握手请求头（优先使用 Authorization Header，而非 URL Query）。
   * 底层使用 Node `ws` 库透传 `{ headers: prepared.headers }`，确保鉴权头完整送达服务端。
   */
  protected abstract prepareSocket(signal: AbortSignal): Promise<{
    readonly url: string
    readonly protocols?: readonly string[]
    readonly headers?: Readonly<Record<string, string>>
  }>

  protected abstract onOpen(socket: WebSocket, connectionId: number): void | Promise<void>
  protected abstract onMessage(data: unknown, connectionId: number): void | Promise<void>
  protected onClose(_code: number, _reason: string, _connectionId: number): void {}

  override async start(signal: AbortSignal): Promise<void> {
    this.#stopped = false
    signal.addEventListener(
      'abort',
      () => {
        void this.stop()
      },
      { once: true },
    )
    await this.#dial(signal)
  }

  override async stop(): Promise<void> {
    this.#stopped = true
    // 递增 connectionId，使在途旧连接的一切延迟回调自动失效
    this.#connectionId += 1
    this.#clearTimers()
    const ws = this.#socket
    this.#socket = null
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      ws.close(1000, 'adapter stopping')
    }
  }

  async #dial(signal: AbortSignal): Promise<void> {
    if (this.#stopped || signal.aborted) return
    const logger = this.ctx.logger(`adapter:${this.platform}`)
    const connId = ++this.#connectionId

    let prepared: Awaited<ReturnType<WsClientAdapter['prepareSocket']>>
    try {
      prepared = await this.prepareSocket(signal)
    } catch (err) {
      logger.warn({ err, attempt: this.#attempt }, 'prepareSocket failed, scheduling reconnect')
      this.#scheduleReconnect(signal)
      return
    }

    if (connId !== this.#connectionId || this.#stopped || signal.aborted) return
    const safeUrl = redactUrlCredentials(prepared.url)
    logger.info({ url: safeUrl, connectionId: connId }, 'connecting websocket')

    const ws = prepared.protocols?.length
      ? new WebSocket(prepared.url, [...prepared.protocols], { headers: prepared.headers })
      : new WebSocket(prepared.url, { headers: prepared.headers })
    this.#socket = ws

    ws.addEventListener('open', () => {
      // 陈旧连接守卫：只处理当前活跃世代的回调
      if (connId !== this.#connectionId || this.#stopped) {
        ws.close(1000, 'stale connection')
        return
      }
      this.#stableTimer = setTimeout(() => {
        if (connId === this.#connectionId) this.#attempt = 0
      }, this.policy.stableResetMs)
      void Promise.resolve(this.onOpen(ws, connId)).catch((err: unknown) => {
        logger.error({ err, connectionId: connId }, 'onOpen handler error')
      })
    })

    ws.addEventListener('message', (ev) => {
      if (connId !== this.#connectionId || this.#stopped) return
      void Promise.resolve(this.onMessage(ev.data, connId)).catch((err: unknown) => {
        logger.error({ err, connectionId: connId }, 'onMessage handler error')
      })
    })

    ws.addEventListener('close', (ev) => {
      if (connId !== this.#connectionId) return // 忽略过期连接的延迟 close
      this.#clearTimers()
      this.#socket = null
      this.onClose(ev.code, ev.reason, connId)

      if (this.#stopped || signal.aborted) return
      if (this.policy.fatalCloseCodes.includes(ev.code)) {
        logger.error(
          { code: ev.code, reason: ev.reason, url: safeUrl },
          'fatal websocket close code received, auto-reconnect halted',
        )
        return
      }
      this.#scheduleReconnect(signal)
    })

    ws.addEventListener('error', () => {
      if (connId !== this.#connectionId || this.#stopped) return
      logger.warn({ url: safeUrl, connectionId: connId }, 'websocket transport error')
    })
  }

  #scheduleReconnect(signal: AbortSignal): void {
    if (this.#stopped || signal.aborted) return
    const exp = Math.min(this.policy.maxDelayMs, this.policy.baseDelayMs * 2 ** this.#attempt)
    const jitter = exp * this.policy.jitterRatio * (Math.random() * 2 - 1)
    const delayMs = Math.max(200, Math.round(exp + jitter))
    this.#attempt += 1

    const logger = this.ctx.logger(`adapter:${this.platform}`)
    logger.warn({ delayMs, attempt: this.#attempt }, 'scheduling websocket reconnect')

    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null
      void this.#dial(signal)
    }, delayMs)
  }

  #clearTimers(): void {
    if (this.#retryTimer) {
      clearTimeout(this.#retryTimer)
      this.#retryTimer = null
    }
    if (this.#stableTimer) {
      clearTimeout(this.#stableTimer)
      this.#stableTimer = null
    }
  }
}
```

### 4.3 `Bot` 基类、`BotCapabilities` 与 `MessageEncoder`

#### 1. `BotCapabilities` 与 `Bot` 基类

```ts
import {
  LoginStatus,
  detectBotFeatures,
  type Login,
  type User,
  type Message,
  type ProtocolMethodName,
} from './universal.ts'

export interface BotCapabilities {
  /** 是否支持原地编辑消息实现流式打字机（Telegram/Discord/飞书为 true，OneBot 11 为 false） */
  readonly streamingEdit: boolean
  /** 建议最小流式编辑节流间隔（ms）；不支持流式编辑时为 null */
  readonly minEditIntervalMs: number | null
  /** 是否原生支持回复引用（quote） */
  readonly nativeQuote: boolean
  /** 是否原生支持子话题（Thread / Forum Topic） */
  readonly nativeThread: boolean
  /** 是否原生支持可点击交互按钮与卡片 */
  readonly nativeButtons: boolean
  /** 是否原生渲染 Markdown */
  readonly nativeMarkdown: boolean
  /** 单条消息硬字数上限 */
  readonly maxTextLength: number
  /** 推荐安全分段字数阈值（留出转义与标题余量） */
  readonly safeChunkLength: number
  /** 推荐群/频道级每秒发送上限 */
  readonly recommendedRatePerSec: number
}

export abstract class Bot {
  abstract readonly platform: string
  abstract readonly botId: string
  abstract readonly capabilities: BotCapabilities

  #status: LoginStatus = LoginStatus.OFFLINE
  #user: User | undefined
  #features: readonly ProtocolMethodName[] | null = null

  readonly ctx: Context

  constructor(ctx: Context) {
    this.ctx = ctx
  }

  get status(): LoginStatus {
    return this.#status
  }

  get user(): User | undefined {
    return this.#user
  }

  /** 基于 ProtocolMethods 元表延迟自探测并缓存当前子类实际覆写的能力列表 */
  get features(): readonly ProtocolMethodName[] {
    if (!this.#features) {
      this.#features = detectBotFeatures(this, Bot.prototype)
    }
    return this.#features
  }

  setStatus(next: LoginStatus, reason?: string): void {
    const previousStatus = this.#status
    if (previousStatus === next) return
    this.#status = next
    this.ctx.emit('protocol/bot-status', {
      eventId: crypto.randomUUID(),
      type: 'bot-status',
      platform: this.platform,
      botId: this.botId,
      timestamp: Date.now(),
      previousStatus,
      status: next,
      login: this.toLogin(),
      reason,
    })
  }

  setUser(user: User): void {
    this.#user = user
  }

  toLogin(): Login {
    return {
      platform: this.platform,
      botId: this.botId,
      selfId: this.botId,
      status: this.#status,
      user: this.#user,
      features: this.features,
      updatedAt: Date.now(),
    }
  }

  /** 每个具体平台 Bot 必须提供对应的 MessageEncoder 实现 */
  abstract createEncoder(target: ChannelTarget, options?: SendOptions): MessageEncoder

  /** 默认标准消息发送入口：实例化 MessageEncoder 并运行完整六阶段管线 */
  async sendMessage(
    target: ChannelTarget,
    content: Fragment,
    options?: SendOptions,
  ): Promise<SendResult> {
    const encoder = this.createEncoder(target, options)
    return encoder.send(content)
  }

  // ── 协议方法基类占位（子类覆写哪些，bot.features 自动探测到哪些） ──
  async createMessage(
    target: ChannelTarget,
    content: Fragment,
    options?: SendOptions,
  ): Promise<readonly Message[]> {
    const res = await this.sendMessage(target, content, options)
    return res.messageIds.map((id) => ({
      id,
      elements: [],
      text: '',
      channel: { id: target.channelId, type: target.isDirect ? 'direct' : 'text', guildId: target.guildId },
      author: {
        user: this.#user ?? { id: this.botId, isBot: true },
        isSelf: true,
      },
      createdAt: Date.now(),
    }))
  }

  async editMessage(
    _target: ChannelTarget,
    _messageId: string,
    _content: Fragment,
    _options?: CancellableOptions,
  ): Promise<void> {
    throw this.unsupported('message.update')
  }

  async deleteMessage(
    _target: ChannelTarget,
    _messageId: string,
    _options?: CancellableOptions,
  ): Promise<void> {
    throw this.unsupported('message.delete')
  }

  async uploadMedia(
    _media: ResolvedMedia,
    _options?: CancellableOptions,
  ): Promise<string> {
    throw this.unsupported('upload.create')
  }

  protected unsupported(method: ProtocolMethodName): ElysiaError {
    return new ElysiaError({
      code: 'PROTO_UNSUPPORTED_CAPABILITY',
      domain: ErrorDomain.PROTOCOL,
      message: `Platform "${this.platform}" does not support protocol method "${method}"`,
      httpStatus: 501,
      retryable: false,
      details: { platform: this.platform, botId: this.botId, method },
    })
  }
}
```

#### 2. `MessageEncoder` 统一六阶段管线与 `AggregateError`

```ts
import { h } from './elements.ts'

export interface OutboundSendContext {
  readonly target: ChannelTarget
  readonly bot: Bot
  elements: Element[]
  readonly options: SendOptions
}

export interface SendOutcome {
  readonly cancelled: boolean
  readonly reason?: string
  readonly messageIds: readonly string[]
}

export interface OutboundSentRecord {
  readonly target: ChannelTarget
  readonly messageIds: readonly string[]
  readonly elements: readonly Element[]
  readonly echoHop: number
  readonly traceId?: string
  readonly sessionId?: string
  readonly timestamp: number
}

export abstract class MessageEncoder {
  protected readonly bot: Bot
  protected readonly target: ChannelTarget
  protected readonly options: SendOptions
  protected readonly results: string[] = []
  protected readonly errors: unknown[] = []

  constructor(bot: Bot, target: ChannelTarget, options: SendOptions = {}) {
    this.bot = bot
    this.target = target
    this.options = options
  }

  /** 阶段 1：前置准备（检查在线状态、取消信号与平台特有缓冲） */
  protected async prepare(): Promise<void> {
    this.options.signal?.throwIfAborted()
    if (this.bot.status !== LoginStatus.ONLINE) {
      throw new ElysiaError({
        code: 'PROTO_BOT_OFFLINE',
        domain: ErrorDomain.PROTOCOL,
        message: `Bot ${this.bot.platform}:${this.bot.botId} is ${this.bot.status}`,
        httpStatus: 503,
        retryable: true,
        details: { platform: this.bot.platform, botId: this.bot.botId, status: this.bot.status },
      })
    }
  }

  /** 阶段 2：规范化、组件展开与基于 bot.capabilities 的确定性降级 */
  protected async transform(fragment: Fragment): Promise<Element[]> {
    const normalized = [...h.normalize(fragment)]
    if (this.options.quoteMessageId && !normalized.some((el) => el.type === 'quote')) {
      normalized.unshift(h.quote(this.options.quoteMessageId))
    }
    if (this.options.skipDegrade) return normalized

    const output: Element[] = []
    const pendingButtons: Element<'button'>[] = []

    const flushButtons = () => {
      if (pendingButtons.length === 0) return
      if (this.bot.capabilities.nativeButtons) {
        output.push(...pendingButtons)
      } else {
        output.push(...h.degradeButtonsToFallback(pendingButtons))
      }
      pendingButtons.length = 0
    }

    for (const el of normalized) {
      if (el.type === 'button') {
        pendingButtons.push(el as Element<'button'>)
        continue
      }
      flushButtons()
      if (el.type === 'markdown' && !this.bot.capabilities.nativeMarkdown) {
        output.push(h.text(h.degradeMarkdownToPlainText((el as Element<'markdown'>).attrs.content)))
      } else {
        output.push(el)
      }
    }
    flushButtons()
    return output
  }

  /** 阶段 4：子类逐节点编码；可在内部调用 this.flush() 完成分片 */
  protected abstract visit(element: Element): Promise<void>

  /** 阶段 5：子类将当前缓冲发出，并把生成的消息 ID 推入 this.results */
  protected abstract flush(): Promise<void>

  /** 完整执行六阶段发送管线 */
  async send(fragment: Fragment): Promise<SendResult> {
    await this.prepare()
    const elements = await this.transform(fragment)
    const sendCtx: OutboundSendContext = {
      target: this.target,
      bot: this.bot,
      elements,
      options: this.options,
    }

    const filterCtx = this.options.filterContext
    const innerSend = async (): Promise<SendOutcome> => {
      if (sendCtx.elements.length === 0) {
        return { cancelled: true, reason: 'empty-content', messageIds: [] }
      }
      for (const el of sendCtx.elements) {
        this.options.signal?.throwIfAborted()
        await this.visit(el)
      }
      await this.safeFlush()

      if (this.errors.length > 0) {
        const agg = new AggregateError(
          this.errors,
          `MessageEncoder failed with ${this.errors.length} chunk error(s); partialMessageIds=${this.results.join(',')}`,
        )
        Object.assign(agg, { partialMessageIds: [...this.results] })
        throw agg
      }

      return { cancelled: false, messageIds: [...this.results] }
    }

    // 阶段 3（全仓唯一派发点）：触发 runtime/before-send waterfall（允许改写 elements 或短路取消）
    // 当上层 ctx.runtime.send 传入带 [Context.filter] 的 filterContext 时，作为 thisArg 启用作用域过滤
    const outcome = filterCtx
      ? await this.bot.ctx.waterfall(filterCtx, 'runtime/before-send', sendCtx, innerSend)
      : await this.bot.ctx.waterfall('runtime/before-send', sendCtx, innerSend)

    // 阶段 6（全仓唯一派发点）：成功发送至少一条时广播 runtime/after-send
    if (!outcome.cancelled && outcome.messageIds.length > 0) {
      const record: OutboundSentRecord = {
        target: this.target,
        messageIds: outcome.messageIds,
        elements: sendCtx.elements,
        echoHop: this.options.echoHop ?? 1,
        traceId: this.options.traceId,
        sessionId: this.options.sessionId,
        timestamp: Date.now(),
      }
      if (filterCtx) {
        this.bot.ctx.emit(filterCtx, 'runtime/after-send', record)
      } else {
        this.bot.ctx.emit('runtime/after-send', record)
      }
    }

    return {
      messageIds: outcome.messageIds,
      cancelled: outcome.cancelled,
      cancelReason: outcome.reason,
      chunksSent: outcome.messageIds.length,
    }
  }

  /** 子类在中间分片调用此方法：单片失败收集进 this.errors，不丢弃已成功发送的 messageIds */
  protected async safeFlush(): Promise<void> {
    try {
      await this.flush()
    } catch (err) {
      this.errors.push(err)
    }
  }
}
```

#### 3. 内建 `internal:` 临时媒体路由与 `JsonForm` 自动升级

- **`internal:media/<token>` 临时媒体路由**：
  - 某些平台（如 OneBot 11 发图、部分 Webhook 平台）只接受可下载 URL 或 Base64，或者跨平台转发时源图来自即将过期的 QQ 直链/本地生成的图表。
  - 通过 `ctx.protocol.registerMedia(bytes, { filename, mime, ttlMs })` 获得 `internal:media/<32字节随机十六进制token>`：
    1. 适配器本地消费时，直接调用 `ctx.protocol.resolveMedia(uri)` 零网络拷贝拿到内存 `Uint8Array`；
    2. 外部进程（如远程 NapCat 或 Satori Client）需要 HTTP 拉取时，若开启了临时媒体 HTTP 端点，映射为带签名的短时路由 `GET /protocol/internal-media/<token>`（严格校验随机 Token，不映射任何文件系统路径，彻底杜绝目录穿越）；
    3. 全实例实施硬内存配额（默认总上限 `128 MiB`，单文件默认上限 `16 MiB`），TTL 到期或注册方插件卸载时立即回收。

- **`JsonForm` 自动 JSON / `multipart/form-data` 升级**：
  ```ts
  export interface BinaryPart {
    readonly data: Uint8Array | Blob
    readonly filename: string
    readonly mime: string
  }

  /**
   * 自动检测请求载荷是否含二进制附件：
   * - 纯 JSON 标量 → 输出 application/json（零多余开销）；
   * - 任意字段含 Blob / Uint8Array / BinaryPart → 自动升级为 FormData（multipart/form-data）。
   */
  export function encodeJsonForm(payload: Record<string, unknown>): {
    readonly body: string | FormData
    readonly headers: Readonly<Record<string, string>>
  } {
    const hasBinary = Object.values(payload).some(
      (v) => v instanceof Uint8Array || v instanceof Blob || isBinaryPart(v),
    )
    if (!hasBinary) {
      return {
        body: JSON.stringify(payload),
        headers: { 'content-type': 'application/json; charset=utf-8' },
      }
    }

    const form = new FormData()
    for (const [key, value] of Object.entries(payload)) {
      if (value === undefined) continue
      if (value instanceof Blob) {
        form.append(key, value)
      } else if (value instanceof Uint8Array) {
        form.append(key, new Blob([value]), `${key}.bin`)
      } else if (isBinaryPart(value)) {
        const blob =
          value.data instanceof Blob ? value.data : new Blob([value.data], { type: value.mime })
        form.append(key, blob, value.filename)
      } else {
        form.append(key, typeof value === 'string' ? value : JSON.stringify(value))
      }
    }
    // 注意：FormData 不手写 Content-Type，交由 fetch 自动生成带 boundary 的请求头
    return { body: form, headers: {} }
  }

  function isBinaryPart(v: unknown): v is BinaryPart {
    return (
      typeof v === 'object' &&
      v !== null &&
      'data' in v &&
      'filename' in v &&
      'mime' in v
    )
  }
  ```

---

### 4.4 Satori v1 双向联邦桥（`Elysia-Plugins` · `@elysia-ai/plugin-adapter-satori`）

Satori v1 联邦核心引擎（`SatoriServer`、`SatoriClientAdapter`、`SatoriOpcode` 与 `proxyUrls` SSRF 校验器）基于 `ProtocolMethods` 元表独立实现于 `Elysia-Plugins` 官方 L6 插件 **`@elysia-ai/plugin-adapter-satori`**（保持 `@elysia-ai/protocol` L1 核心包极简零 HTTP/WS 协议栈膨胀），以 `mode: 'client' | 'server' | 'both'` 统一封装其配置、密钥解析与生命周期，方便用户在 `elysia.config.json` 的 `entries` 中按插件独立启停，并支持 `server.mountOnWebui: true` 经 `ctx.webui.registerPublicApp('/public/adapter-satori', ...)` 共端口复用常驻 WebUI 宿主（含 `onUpgrade` 接管 WebSocket 事件流）。

#### 1. Satori Server 契约

- **HTTP API 端点**：`POST {basePath}/v1/:method`
  - 请求头鉴权：`Authorization: Bearer <token>`（使用 `crypto.timingSafeEqual` 常量时间比对，拒绝时序攻击）；
  - 账号路由头：`Satori-Platform` + `Satori-User-ID`（兼容 Satori 早期 `X-Platform` / `X-Self-ID`）；
  - 自动查询 `ProtocolMethods[method]`：未在元表登记返回 `404`；目标 Bot 离线返回 `503`；`bot.features` 不包含该方法返回 `501`；`upload.create` 等自动解析 `multipart/form-data` 并转发至 `bot.uploadMedia`。
- **WebSocket 事件流**：`WS {basePath}/v1/events`
  - 信令操作码（使用 `as const` 对象替代 `enum`）：
    ```ts
    export const SatoriOpcode = {
      EVENT: 0,
      PING: 1,
      PONG: 2,
      IDENTIFY: 3,
      READY: 4,
      META: 5,
    } as const

    export type SatoriOpcode = (typeof SatoriOpcode)[keyof typeof SatoriOpcode]
    ```
  - 订阅本地全部 7 个协议层事件（显式枚举精确事件名数组逐个 `ctx.on`，严禁通配符！），统一序列化为 Satori v1 事件帧并赋予单调递增 `sn: number`。
- **5 分钟环形事件重放（Ring Buffer）**：
  - 服务端在内存中维护定界环形队列（默认 `replayWindowMs: 300_000` 即 5 分钟，`maxBufferedEvents: 5000`，以先达到者为准淘汰旧帧）；
  - 客户端发送 `IDENTIFY { token, sn?: number }`：
    1. 校验 Token 通过后立即回发 `READY { logins: [...], proxyUrls: [...] }`；
    2. 若客户端携带 `sn`，且 `sn >= ringBuffer.oldestSn - 1`，服务端按 `sn + 1 .. latestSn` 严格有序补发断线期间遗漏的 `OP.EVENT` 帧，实现零漏消息热重连；
    3. 若 `sn` 已滑出 5 分钟窗口，仅下发当前最新 `READY` 快照，并在日志记 `warn`。
- **`proxyUrls` 媒体白名单代理（严格 SSRF 防护）**：
  - 路由：`GET {basePath}/v1/proxy/{encodedUrl}`（要求携带有效 Bearer Token 或服务端签发的短期 HMAC 签名）；
  - **四重 SSRF 防线**：
    1. 仅允许 `http:` / `https:` 协议（直接拒绝 `file:`、`gopher:`、`data:` 等）；
    2. 目标 URL 必须前缀匹配 `config.proxyUrlAllowlist` 或当前在线 Bot 显式登记的 `login.proxyUrls`；
    3. DNS 解析后强制拒绝回环与私网地址（`127.0.0.0/8`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`169.254.0.0/16`、`::1`、`fc00::/7`、`fe80::/10`），且**禁用自动跟随 3xx 跳转**（防止经重定向绕过 IP 检查）；
    4. 限制响应体最大字节数（默认 `32 MiB`）与流式超时（默认 `15s`）。

#### 2. Satori Client 契约

- 继承自 `WsClientAdapter`，通过 `endpoint`（如 `http://127.0.0.1:5500`）连接外部 Satori v1 服务端（Chronocat、独立部署的社区 Satori 适配器或另一台 Elysia-AI）；
- 建立 WS 连接后立即发送 `IDENTIFY { token, sn: this.#lastSn }`：
  - 收到 `READY { logins, proxyUrls }`：遍历 `logins`，为每个远程账号自动实例化一个 `SatoriRemoteBot` 并调用 `ctx.protocol.registerBot(remoteBot)`；
  - 收到 `login-added` / `login-updated` / `login-removed`：动态增删更新本地对应 `SatoriRemoteBot` 与其状态；
  - 收到 `message-created` / `message-updated` / `message-deleted` / `interaction/*` / `guild-member-*` / `friend-request` 等事件：转换为 Elysia-AI 7 个标准协议层事件并更新 `this.#lastSn = frame.body.sn`；
- **零重写自动代理**：`SatoriRemoteBot` 构造时读取远端 `login.features` 与 `ProtocolMethods` 元表，将每个远程支持的方法自动映射为 `POST {endpoint}/v1/{satoriMethod}`（走 `encodeJsonForm` 自动 JSON/multipart 升级），业务插件、指令与 Agent 完全感知不到这个 Bot 是本地原生还是远程 Satori 联邦！

---

## 5. 数据结构、存储与配置项

### 5.1 同步 Zod 配置 Schema（敏感字段必标 `secret: true`）

`@elysia-ai/plugin-adapter-satori` 通过单一主入口导出三模配置契约（`server` / `client` 均使用 Zod v4 `.prefault({})`）：

```ts
import { z } from 'zod'

export const SatoriAdapterMode = {
  CLIENT: 'client',
  SERVER: 'server',
  BOTH: 'both',
} as const

export type SatoriAdapterMode = (typeof SatoriAdapterMode)[keyof typeof SatoriAdapterMode]

export const SatoriServerConfigSchema = z.object({
  host: z.string().min(1).default('127.0.0.1'),
  port: z.number().int().min(0).max(65535).default(5500),
  /** 默认空串直接暴露 /v1/*；按需可自定义前缀如 "/satori" */
  basePath: z.string().default(''),
  /** true 时通过 ctx.get('webui', true) 调用 ctx.webui.registerPublicApp('/public/adapter-satori', ...) 共端口挂载 */
  mountOnWebui: z.boolean().default(false),
  token: z.string().trim().min(16).optional().meta({ secret: true }),
  replayWindowMs: z.number().int().min(1_000).max(1_800_000).default(300_000),
  maxBufferedEvents: z.number().int().min(1).max(50_000).default(5_000),
  proxyUrlAllowlist: z.array(z.url()).default([]),
  maxProxyBytes: z.number().int().min(1024).default(32 * 1024 * 1024),
  proxyTimeoutMs: z.number().int().min(500).default(15_000),
})

export const SatoriClientConfigSchema = z.object({
  endpoint: z.url().optional(),
  token: z.string().trim().min(16).optional().meta({ secret: true }),
  /** 可选平台前缀隔离，防止与本地直连适配器撞号 */
  platformPrefix: z.string().min(1).max(32).optional(),
  heartbeatIntervalMs: z.number().int().min(1_000).default(15_000),
  heartbeatTimeoutMs: z.number().int().min(500).default(10_000),
  requestTimeoutMs: z.number().int().min(500).default(15_000),
})

export const SatoriAdapterConfigSchema = z.object({
  mode: z.enum(['client', 'server', 'both']).default('client'),
  server: SatoriServerConfigSchema.prefault({}),
  client: SatoriClientConfigSchema.prefault({}),
})
```

### 5.2 `elysia.config.json` 配置示例（严格遵循 `entries` 数组）

```jsonc
{
  "entries": [
    {
      "id": "satori-server-main",
      "plugin": "@elysia-ai/plugin-adapter-satori",
      "enabled": true,
      "group": "federation",
      "config": {
        "mode": "server",
        "server": {
          "host": "127.0.0.1",
          "port": 5500,
          "basePath": "",
          "mountOnWebui": false,
          "token": "${secret:satori.server_token}",
          "replayWindowMs": 300000,
          "maxBufferedEvents": 5000,
          "proxyUrlAllowlist": ["https://gchat.qpic.cn/", "https://cdn.discordapp.com/"]
        }
      }
    },
    {
      "id": "satori-client-community-bridge",
      "plugin": "@elysia-ai/plugin-adapter-satori",
      "enabled": true,
      "group": "adapters",
      "config": {
        "mode": "client",
        "client": {
          "endpoint": "http://127.0.0.1:5501",
          "token": "${env:EXTERNAL_SATORI_TOKEN}",
          "requestTimeoutMs": 15000
        }
      }
    }
  ]
}
```

---

## 6. 生命周期与并发/异常边界

1. **L1 插件热重载有序清理**：
   - 当某个适配器条目在 `elysia.config.json` 中被修改配置或停用时，Cordis v4 销毁该条目 Fiber，按 LIFO 倒序执行 `registerBot` → `registerAdapter` 登记的清理回调；
   - 清理回调内绝不发起新重连或新 `ctx.effect` 注册（严守红线，杜绝 `KERNEL_INACTIVE_EFFECT`）。
2. **`WsClientAdapter` 并发竞态防护**：
   - 若旧连接 A 正在关闭中、同时触发了重连建立新连接 B，此时 A 的延迟 `close` 事件到达，因其闭包中的 `connId` 小于 `this.#connectionId`，会被首行守卫直接丢弃，绝不把 B 误判为断线；
   - 只有连接连续存活达到 `stableResetMs`（默认 30s）才把 `#attempt` 重置为 `0`，避免“连上 1 秒立刻被踢”陷入高频 1 秒重连风暴。
3. **长消息分片部分失败（`AggregateError`）**：
   - 假设一条长回复被 `MessageEncoder` 切分为 3 段发送，第 1 段成功返回 `msg_1`，第 2 段触发 `429 PROTO_RATE_LIMITED`，第 3 段取消；
   - `MessageEncoder.send()` 抛出 `AggregateError`，且挂载 `partialMessageIds: ['msg_1']`，上层可精准识别已发部分，避免对整条消息盲目重试造成重复刷屏。
4. **Satori Server 慢客户端背压保护**：
   - 若某个外部 Satori Client 长期不读取数据导致 `ws.bufferedAmount > 4 MiB`，服务端主动以自定义关闭码 `4009 (slow consumer)` 断开该连接，由客户端重连后通过 `IDENTIFY(sn)` 补帧恢复，绝不拖垮本机内存。

---

## 7. 关键测试验收场景

| # | 验收场景 | 验证要点 |
|---|---|---|
| 1 | 插件卸载自动断连清理 | 挂载测试适配器并注册 Bot 后 `fiber.dispose()`，断言 `adapter.stop()` 被调用、WS 句柄关闭、`getBot()` 返回 `undefined` 且广播 `protocol/bot-status(offline)`。 |
| 2 | `connectionId` 防陈旧回调 | 模拟旧 WS 连接在新连接已建立后才派发 `close` 与 `message` 事件，断言新连接不受影响、不触发二次重连、不派发脏消息。 |
| 3 | URL Token 日志脱敏 | 连接 `ws://127.0.0.1:3001/?access_token=topsecret123` 时检查捕获的日志输出，断言明文 `topsecret123` 绝对未出现，已替换为 `***`。 |
| 4 | `runtime/before-send` 改写与短路 | 注册 `waterfall` 监听器：用例 A 追加文本后缀并 `return await next()`，断言发出内容含后缀；用例 B 不调 `next()` 直接返回 `{ cancelled: true }`，断言底层 `flush()` 0 次调用且不触发 `runtime/after-send`。 |
| 5 | `MessageEncoder` 分片部分失败 | 构造 3 段消息并在第 2 段注入错误，断言抛出 `AggregateError` 且 `partialMessageIds` 精确包含第 1 段消息 ID。 |
| 6 | `JsonForm` 自动升级 | 纯字符串对象输出 `application/json`；加入 `Uint8Array` 后自动输出 `FormData` 且保留正确 `filename` 与 `mime`。 |
| 7 | `internal:` 临时媒体与过期回收 | 注册临时图片后可被 `resolveMedia` 还原同字节内容；TTL 到期或注册方卸载后再次读取返回未找到错误，内存配额归零。 |
| 8 | Satori Server `IDENTIFY(sn)` 5 分钟重放 | 客户端断线期间产生 5 条协议事件，重连发送 `IDENTIFY(sn)`，断言按 `sn` 严格顺序补齐全部 5 条事件且无重复。 |
| 9 | Satori Server `proxyUrls` SSRF 拦截 | 请求 `http://127.0.0.1:5140/api/config`、`http://169.254.169.254/latest/meta-data` 及 302 跳转内网地址，全部返回 `403` 拒绝。 |
| 10 | Satori Client 零重写孵化本地 Bot | 启动本地 Satori Server 挂载 Mock Bot，用 Satori Client 连接后断言 `ctx.protocol.getBot(...)` 自动出现镜像 Bot，收发消息与 `bot.features` 100% 透传一致。 |

---

## 8. 设计权衡与常见误区

### 关键设计权衡

1. **为什么统一强制使用 `ctx.protocol.send(target, content)`，而不是让业务代码直接拿原生 SDK 客户端发消息？**
   - **取舍**：收口到 `MessageEncoder` 后，敏感词审核、全局出站审计、防回声 `echoHop` 计数、平台字数分片、`markdown`/`button` 自动降级全部一次生效；否则只要有一个插件绕过管线直接调平台 API，整套风控与审批机制就会出现旁路漏洞。
2. **为什么将 Satori 双向联邦基于 `ProtocolMethods` 元表独立拆至 `Elysia-Plugins/@elysia-ai/plugin-adapter-satori` 而非塞进 `@elysia-ai/protocol` 核心包？**
   - **取舍**：Satori 协议与 `ProtocolMethods` 元表、`Element` AST、`Login` 模型高度同构，因此由元表驱动路由生成可保证与协议层 0 漂移；同时将其拆为 L6 官方插件 `@elysia-ai/plugin-adapter-satori`（位于 `Elysia-Plugins`）可让不启用 Satori 联邦的用户保持 `Elysia-AI` 核心仓极简零额外依赖。
3. **为什么 `WsClientAdapter` 同时需要 `connectionId` 而不只是 `if (this.ws === ws)`？**
   - **取舍**：在异步 `prepareSocket`（例如先请求 HTTP 换取动态 WS Gateway 地址）阶段，还没来得及创建 `WebSocket` 实例就可能发生 `stop()` 或二次触发。`connectionId` 覆盖了从“发起拨号前”到“彻底关闭后”的全异步窗口，是更完备的世代栅栏（Epoch Fence）。

### 常见误区避坑

- **误区 1：在 `ctx.effect` 清理回调中调用重连或注册新监听**
  - 正解：卸载阶段 Fiber 已非活跃，任何新注册都会立刻抛出 `KERNEL_INACTIVE_EFFECT`。清理回调只能做 `stop / close / clearTimeout / delete`。
- **误区 2：在 `runtime/before-send` 中只写了 `await next()` 忘记 `return`**
  - 正解：`waterfall` 必须 `return await next()`，否则返回值变成 `undefined`，会导致 `MessageEncoder` 无法读取 `SendOutcome`。
- **误区 3：给 Satori Server 的 `proxyUrls` 配置通配允许所有域名**
  - 正解：开放任意域名代理等同于给内网开了 SSRF 跳板；必须仅放行明确的聊天平台 CDN 前缀并保留私网 IP 阻断器。
- **误区 4：把二进制文件先 Base64 拼进大 JSON 传给 `upload.create`**
  - 正解：Base64 会带来 33% 体积膨胀与额外内存拷贝，务必通过 `encodeJsonForm` 自动升级为 `multipart/form-data`。

---

**关联文档**：
- 上一篇：[411 · Universal 协议模型、Methods 元表与 Element/h 富消息 AST](./411-protocol-and-elements.md)
- 下一篇：[413 · OneBot 11 一等适配器与多平台适配规范](./413-onebot-and-adapters.md)
- 插件契约与服务表：[20-plugin-and-service-api.md](../../20-conventions/20-plugin-and-service-api.md)
- 错误与日志规范：[23-errors-logging-and-style.md](../../20-conventions/23-errors-logging-and-style.md)
