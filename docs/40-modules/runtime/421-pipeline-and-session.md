# 421 · 消息管线、瞬时会话与自发消息治理（Pipeline & Session）

> **文档归属**：`docs/40-modules/runtime/421-pipeline-and-session.md`  
> **所属包**：`@elysia-ai/runtime`（L2） ｜ **核心服务键**：`ctx.runtime`  
> **前置契约**：[插件与服务 API](../../20-conventions/20-plugin-and-service-api.md) · [权威事件与管线](../../20-conventions/21-events-and-pipeline.md) · [配置与密钥](../../20-conventions/22-config-and-secrets.md) · [数据库表结构](../../30-data/30-database-schema.md)

---

## 1. 一句话职责与通俗类比

**一句话职责**：`ctx.runtime` 是 Elysia-AI 传统 Bot 确定性运行时的“总分拣台与入站流水线”，负责把协议层送来的原始事件转化为带身份与作用域过滤能力的瞬时 `InboundSession`，依次执行自发消息闸门、防回声保护、多 Bot 频道路由、洋葱中间件队列以及统一的错误翻译与出站拦截。

**通俗类比**：把机器人想象成一家 24 小时营业的客服中心：
- `protocol/message` 是刚送到前台的**未拆封原始快递包裹**，里面只写着平台原始信息；
- `ctx.runtime` 是**前台分拣流水线**：先看是不是自己刚寄出去的件（**自发消息闸门 + 防回声计数**），再确认今天是不是轮到这位客服值班（**多 Bot 频道路由**），然后查客户档案贴上身份标签（**`Principal`**），把包裹装进一个一次性拆件托盘（**`InboundSession`**）；
- 托盘沿着传送带依次经过安检、快捷指令柜台、业务专员、AI 智能体接待台（**分层 `order` 中间件**）；
- 快捷指令当场办完直接回复；如果是要花几分钟深入调研的 AI 任务，AI 接待台只需记下客户的**永久通讯地址（`ChannelTarget`）**，挥手说“我接走了（`handled()`）”，一次性托盘立刻回收销毁，后续流式回复和异步审批全部照着通讯地址单独寄出，绝不占着前台传送带不放！

---

## 2. 包归属、服务键与依赖边界

| 维度 | 规范定义 |
|---|---|
| **所属核心包** | `@elysia-ai/runtime`（`packages/runtime/src/runtime/`，架构层级 **L2**） |
| **提供服务键** | `ctx.runtime`（`RuntimeService`） |
| **强依赖（`inject`）** | `['config', 'db', 'protocol', 'identity', 'filters', 'i18n'] as const` |
| **同包协作服务** | `ctx.commands`（注册在 `order: 100`）、`ctx.permissions`（鉴权） |
| **可选/下游集成** | `@elysia-ai/bot-agent`（`ctx.fusion`，L4，主动向 `ctx.runtime` 注册 `order: 500` 中间件与旁听钩子）；**`@elysia-ai/runtime` 严禁依赖 `@elysia-ai/agent` 或 `@elysia-ai/bot-agent`** |
| **数据库表所有权** | **唯一写入属主**：`channels` 表（频道元信息、路由模式覆写、`flags` 原子位掩码）；只读关联 `identities` / `users`（经 `ctx.identity`） |
| **关联核心事件** | 订阅：`protocol/message`、`protocol/interaction`、`protocol/bot-status`、`runtime/after-send`（防回声登记）；发布：`runtime/session-created`（`emit`）；出站 `runtime/before-send` / `runtime/after-send` 由 `ctx.runtime.send` 构造 `OutboundFilterContext` 并通过 `options.filterContext` 透传，交由 `412` 底层 `MessageEncoder.send()` **全仓唯一派发一次** |

### 关键边界红线

1. **业务插件禁听 `protocol/message`**：普通插件必须接入 `ctx.runtime.middleware(...)`、`ctx.commands.register(...)` 或带过滤焊接的 `runtime/session-created`，禁止绕过 `ctx.runtime` 直接监听 `protocol/message`（否则会跳过自发消息闸门、多 Bot 路由与 `ctx.filters` 作用域过滤）。
2. **`InboundSession` 严禁跨轮持久化**：`InboundSession` 仅在单次入站管线执行期间存活；长耗时异步任务（Agent Turn、定时提醒、异步审批）只能持有纯数据 `session.target: ChannelTarget`。
3. **单一写入属主**：只有 `ctx.runtime` 可写 `channels` 表；其他模块读取频道元信息或修改频道路由/标志位必须调用 `ctx.runtime` 暴露的公开方法。

---

## 3. 核心概念与工作机制

### 3.1 完整入站消息管线架构图

```mermaid
flowchart TD
    A["@elysia-ai/protocol\nctx.emit('protocol/message', rawEvent)"] --> B{"1. 自发消息策略闸门\n检查 rawEvent.author.isSelf\n(严禁误用 isBot!)"}

    B -- "isSelf=true 且 policy='ignore'" --> Z1["直接丢弃\n记录 debug 指标"]
    B -- "isSelf=true 且 echoHop > maxSelfEchoHops" --> Z2["防回声熔断\n输出 WARN 告警并丢弃"]
    B -- "isSelf=true 且 policy='observe-only'" --> C1["标记 observeOnly=true\n仅投递 includeSelf=true 中间件"]
    B -- "isSelf=false 或 policy='passthrough'" --> C2["正常入站模式\nobserveOnly=false"]

    C1 --> D["2. 身份与目标装配\n• 构造不可变 target: ChannelTarget\n• ctx.identity.resolvePrincipal(event)\n• 同步/缓存 channels 档案"]
    C2 --> D

    D --> E{"3. 多 Bot 频道路由检查\n(shared / mention-only /\nprimary-bot / exclusive-auto)"}
    E -- "路由未命中\n(如非主 Bot 且未 @)" --> E2["记录诊断原因码 ROUTING_SKIPPED\n旁听类 middleware(includeUnrouted) 可观测\n常规中间件跳过"]
    E -- "路由命中" --> F["4. 构造瞬时 InboundSession\n• 焊接 InboundSession.prototype[Context.filter]\n• 派生 traceId / sessionId / AbortSignal"]

    F --> G["5. 派发作用域过滤事件\nctx.emit(session, 'runtime/session-created', session)\n(Cordis 自动执行 session[Context.filter](targetCtx))"]

    G --> H["6. 执行洋葱中间件队列 (MAX_DEPTH = 64)"]

    subgraph MW["分层 order 洋葱中间件队列"]
        direction TB
        M1["order < 0：前置安全、黑名单、限流、审计 (-100 / -50)"]
        M2["order = 100：统一指令系统 (ctx.commands)"]
        M3["order = 200：常规业务插件中间件 (默认槽位)"]
        M4["order = 500：Bot×Agent 融合入口 (ctx.fusion)\n入队 Durable Inbox 后立刻 return handled()"]
        M5["order = 900：兜底纠错 / 未命中提示"]
        M1 --> M2 --> M3 --> M4 --> M5
    end

    H --> MW

    MW -- "返回非空 Fragment" --> OUT["调用 session.send(result)\n经 ctx.runtime.send 透传 filterContext → ctx.protocol.send\n由 MessageEncoder 唯一派发 before/after-send"]
    MW -- "返回 handled()" --> FIN["静默终结管线"]
    MW -- "抛出 SessionUserError" --> ERR1["ctx.i18n 翻译 userMessageKey\n友好回复聊天，仅记 debug 日志"]
    MW -- "抛出系统异常 / ElysiaError" --> ERR2["记录 error 结构化日志\n可选回复脱敏兜底文案"]

    OUT --> END["7. 管线结束：标记 session.disposed = true\n释放瞬时引用，持久工作仅凭 ChannelTarget 异步推进"]
    FIN --> END
    ERR1 --> END
    ERR2 --> END
```

### 3.2 核心机制一：自发消息三态策略与防回声保护（根治 Koishi 痛点 1）

1. **严格区分 `author.isSelf` 与 `author.isBot`**：
   - `author.isSelf` 为 `true` **仅表示**发送者就是当前接收这条事件的 Bot 账号本身（由协议适配器对比平台账号标识后精确赋值）；
   - `author.isBot` 为 `true` 表示发送者是任意机器人账号（包括群里其他协作 Bot、桥接 Bot、第三方报时 Bot）；
   - **硬性红线**：自发消息闸门**只能**检查 `event.author.isSelf`，**绝对禁止**检查 `event.author.isBot`。如果你不希望响应第三方机器人，请在业务插件的 `filter` 表达式中显式写 `author.isBot == false`。
2. **三态策略 `selfMessagePolicy`（支持全局配置 L0 热更 + 频道位标志 `ChannelFlag.ALLOW_SELF_MESSAGE` 覆盖）**：
   - `'ignore'`：遇到 `author.isSelf === true` 直接丢弃，不创建 `InboundSession`，不触发任何中间件；
   - `'observe-only'`（**默认推荐**）：创建 `InboundSession`（`session.isSelf = true`、`session.observeOnly = true`），**跳过**所有未声明 `includeSelf: true` 的常规中间件与指令，但投递给显式声明 `{ includeSelf: true }` 的观测型中间件（如消息审计、群聊旁听缓冲 `AmbientContext`），让 Agent 能完整看到“自己刚才用别的插件在群里发了什么”；
   - `'passthrough'`：允许进入完整中间件与指令链（用于自动化自测、特定双号联动场景），但强制受 **Anti-Echo Guard** 约束。
3. **防回声跳数保护与突发熔断（Anti-Echo Guard）**：
   - `ctx.runtime` 维护一个固定容量的短窗口出站指纹环（默认窗口 `echoWindowMs = 15_000ms`、最大 `4096` 条，键为 `(platform, botId, channelId, messageId | contentHash)`），记录每条本框架发出消息的 `echoHop`（源自触发它的 `InboundSession.echoHop + 1`，主动推送从 `0` 起计），并在同一滑动窗口内统计单频道自发回声触发频次；
   - 当入站消息命中 `author.isSelf === true` 时，通过 `messageId`（优先）或窗口内内容指纹还原其 `echoHop`；
   - 若 `echoHop > runtime.maxSelfEchoHops`（默认 `2`）或单频道在 `echoWindowMs` 内触发突发回声熔断阈值，无论处于何种策略，**立刻熔断丢弃**并打印 `WARN` 日志（含 `echoHop`、`channelId`、`traceId`），从算法上保证 `passthrough` 模式下永不发生“自己回复自己”的刷屏雪崩。

### 3.3 核心机制二：彻底解决 `InboundSession` vs `ChannelTarget` 生命周期冲突

在前代 Bot 框架的混合 AI 改造中，最致命的架构冲突是：**试图把一个绑定了瞬时入站请求上下文的 `session` 对象，塞进耗时几十秒甚至数小时的 Agent 对话、流式编辑或人工审批回调里**——一旦中间件链路超时、对象引用被 GC 或插件 L1 热重载，整个异步回复就会崩溃或内存泄漏。

Elysia-AI 用清晰的双对象模型彻底切开“**同步/短平快入站处理**”与“**长耗时异步交付**”：

| 维度 | `InboundSession`（瞬时入站会话） | `ChannelTarget`（持久投递目标） |
|---|---|---|
| **存活周期** | 仅活在本次 `dispatchInbound()` 管线执行期内（通常 < 50ms，交互式 `prompt()` 除外） | 永久有效，纯 JSON 值对象，可序列化存入 SQLite / PostgreSQL |
| **携带内容** | 本次原始消息 AST、`Principal`、`echoHop`、`signal`、快捷 `reply()`/`prompt()`、以及不可变 `target` | `{ platform, botId, channelId, guildId?, threadId?, isDirect }` |
| **适合场景** | 中间件拦截、权限检查、快速指令同步回复（如 `/ping`、`/roll`） | Agent 流式投影（StreamHub）、跨端人工审批卡片、定时任务主动播报 |
| **融合层交接协议** | `ctx.fusion` 在 `order: 500` 中间件中读取 `session.target`、`session.principal` 和消息内容，**写入 `Agent` 的 Durable Inbox 后立刻 `return handled()`** | `InboundSession` 干净结束并释放；后续几十秒的 LLM 流式生成与工具审批全部经 `ctx.protocol.send(target, ...)` 送出 |

> **工程保障**：管线结束后 `InboundSession` 内部会置 `disposed = true`。如果某个插件错误地把 `session` 缓存到 `setTimeout` 里 5 分钟后再调用 `session.send()`，Runtime 在开发模式会立即打印 `WARN` 提示“请改用 `ctx.protocol.send(target, content)`”并退化转调 `target`（或严格模式抛 `RUNTIME_SESSION_DISPOSED`），从源头阻止引用泄漏。

### 3.4 核心机制三：洋葱中间件分层 `order` 与终结语义

所有入站处理逻辑按 `order` 从小到大排序组成洋葱队列（同 `order` 按注册顺序，`prepend: true` 插至该 `order` 队首）：

| 分层常量 | 数值区间 / 默认值 | 典型挂载者 | 职责说明 |
|---|---|---|---|
| `MiddlewareOrder.SECURITY` | `-100`（`< 0`） | 封禁检查、全局限流、反垃圾、黑匣子审计 | 最先执行，可直接在消息进入业务逻辑前静默拦截（`handled()`）或拦截报错 |
| `MiddlewareOrder.PREPROCESS` | `-50`（`< 0`） | 上下文增强、附件预处理、群聊旁听采样 | 观测或增强 `session.state`，一般执行后 `return await next()` |
| `MiddlewareOrder.COMMANDS` | `100` | `ctx.commands` 内置指令调度器 | 确定性前缀/斜杠指令优先于自然语言处理，毫秒级响应不消耗 LLM Token |
| `MiddlewareOrder.BUSINESS` | `200`（**默认槽位**） | 绝大多数第三方业务插件（关键词回复、游戏、管理插件） | 普通插件不填 `order` 时的默认层级，位于指令之后、AI 接管之前 |
| `MiddlewareOrder.FUSION` | `500` | `ctx.fusion`（`@elysia-ai/bot-agent`） | Bot×Agent 原生融合入口：判定唤醒条件（私聊/`@`/关键词），入队后立刻 `return handled()` |
| `MiddlewareOrder.FALLBACK` | `900` | 指令拼写模糊纠错建议、未知指令兜底 | 仅当上述所有层均未接管时执行，返回友好提示或静默结束 |

> **与 `21-events-and-pipeline.md` 的数值兼容说明**：`order` 本质是任意有限整数排序键；业务插件只需按语义区间选用常量（安全 `< 0`、指令 `100`、业务 `200`、融合 `500`、兜底 `900`），宽间隔设计保证插件间无需争夺相邻整数。

**四条执行铁律**：
1. **终结条件**：返回非空 `Fragment`（非空 `string`、单个 `Element` 或非空 `Element[]`）→ 自动调用 `session.send(result)` 并终结；返回 `handled()` → 静默终结；返回 `undefined` / `null` → 仅当已调用 `return await next()` 才算正常交棒，未调 `next()` 且返回 `undefined` 时开发态打 `WARN` 并结束。
2. **深度上限 `MAX_DEPTH = 64`**：每次进入下一层中间件（含子管线重入）深度 `+1`，超过 `64` 立即熔断并抛出 `RUNTIME_MIDDLEWARE_MAX_DEPTH`。
3. **自动作用域继承**：`ctx.runtime.middleware(fn, opts)` 内部通过调用方 `ctx` 绑定 `Filter AST`；执行到该中间件前先校验 `ctx.filters.matchesContext(ownerCtx, session)`，不命中则直接透明跳过，不消耗深度配额。
4. **`SessionUserError` 自动翻译**：中间件或指令内部抛出 `SessionUserError` 时，管线最外层统一捕获，使用 `ctx.i18n.t(err.userMessageKey, err.userMessageParams, session.locale)` 翻译后自动回复，日志仅记 `debug` 级，绝不把正常用户误操作刷成红色 `ERROR` 堆栈。

### 3.5 出站拦截与发送闭环（单一派发点：`runtime/before-send` & `runtime/after-send`）

无论是瞬时 `session.send(fragment)` 还是异步 `ctx.runtime.send(target, fragment)`，出站均严格遵循**单点派发原则（零重复派发）**：
1. 补齐默认 `traceId`、`sessionId` 与 `echoHop`；
2. 构造 `OutboundFilterContext`（实现 `[Context.filter]`，按 `target` 匹配平台/群/频道过滤条件）；
3. 直接调用 `ctx.protocol.send(target, content, { ...options, filterContext })`——**`ctx.runtime.send` 本身不再重复派发 `runtime/before-send` 或 `runtime/after-send`**；
4. 底层 `@elysia-ai/protocol` 的 `MessageEncoder.send()`（详见 [412-adapter-and-encoder.md](../protocol/412-adapter-and-encoder.md)）作为**全仓唯一派发点**，使用 `options.filterContext` 作为事件 `thisArg` 依次执行：
   - 派发 `runtime/before-send`（`waterfall`），允许敏感词审核、频控流控、水印签名插件改写 `elements` 或短路取消；
   - 通过平台编码器完成分片发送；
   - 发送成功后派发 `runtime/after-send`（`emit`），供审计、统计与 WebUI 实时消息流消费；
5. `ctx.runtime` 监听 `runtime/after-send` 在 Anti-Echo Guard 环中登记出站消息 ID 与 `echoHop`，同时完整覆盖经 `ctx.runtime.send` 与直接经 `ctx.protocol.send` 发出的消息。

---

## 4. 核心 API 与契约定义

以下代码严格遵循 `erasableSyntaxOnly: true`（零 `enum`、零装饰器、纯 ESM）。

```ts
import { Context, Service, type Awaitable, type Disposable } from '@elysia-ai/kernel'
import type { Element, InboundMessageEvent, ChannelTarget } from '@elysia-ai/protocol'
import type { Principal } from '../identity/service.ts'

export const SelfMessagePolicy = {
  IGNORE: 'ignore',
  OBSERVE_ONLY: 'observe-only',
  PASSTHROUGH: 'passthrough',
} as const

export type SelfMessagePolicy =
  (typeof SelfMessagePolicy)[keyof typeof SelfMessagePolicy]

export const MiddlewareOrder = {
  SECURITY: -100,
  PREPROCESS: -50,
  COMMANDS: 100,
  BUSINESS: 200,
  FUSION: 500,
  FALLBACK: 900,
} as const

export type MiddlewareOrder =
  (typeof MiddlewareOrder)[keyof typeof MiddlewareOrder]

export const MAX_MIDDLEWARE_DEPTH = 64

export const HANDLED: unique symbol = Symbol.for('elysia.runtime.handled')
export function handled(): typeof HANDLED {
  return HANDLED
}

/** 业务层可返回的富消息片段 */
export type Fragment = string | Element | readonly Element[]

export type MiddlewareResult = void | null | undefined | Fragment | typeof HANDLED

export type MiddlewareFn = (
  session: InboundSession,
  next: () => Promise<MiddlewareResult>,
) => Awaitable<MiddlewareResult>

export interface MiddlewareOptions {
  /** 排序权重，数值越小越先执行；默认 MiddlewareOrder.BUSINESS (200) */
  readonly order?: number
  /** 是否接收 Bot 自发消息（author.isSelf === true）；默认 false */
  readonly includeSelf?: boolean
  /** 是否在多 Bot 路由未命中时仍以只读观测身份接收（供旁听缓冲）；默认 false */
  readonly includeUnrouted?: boolean
  /** 同 order 内部插队到最前；默认 false */
  readonly prepend?: boolean
  /** 调试与诊断面板可读名称 */
  readonly name?: string
}

export interface SendOptions {
  /** 回复引用指定消息 ID */
  readonly quoteMessageId?: string
  /** 透传取消信号 */
  readonly signal?: AbortSignal
  /** 触发来源追踪（供防回声与审计关联） */
  readonly traceId?: string
  readonly sessionId?: string
  readonly echoHop?: number
  /** 由 ctx.runtime.send 自动构造并透传给 ctx.protocol.send 的 OutboundFilterContext */
  readonly filterContext?: object
}

export interface SendOutcome {
  readonly cancelled: boolean
  readonly reason?: string
  readonly messageIds: readonly string[]
}

export interface OutboundSendContext {
  readonly target: ChannelTarget
  elements: Element[]
  readonly options: SendOptions
  readonly traceId: string
  readonly echoHop: number
}

export interface OutboundSentRecord {
  readonly target: ChannelTarget
  readonly messageIds: readonly string[]
  readonly elements: readonly Element[]
  readonly traceId: string
  readonly sentAt: number
}

export interface PromptOptions {
  /** 等待用户输入超时时间（毫秒），默认 60_000 */
  readonly timeoutMs?: number
  /** 外部取消信号 */
  readonly signal?: AbortSignal
  /** 允许取消交互的口令，默认 ['取消', 'cancel'] */
  readonly cancelKeywords?: readonly string[]
}

export interface InboundSession {
  readonly sessionId: string
  readonly traceId: string
  readonly timestamp: number

  /** 持久可序列化的投递目标：异步任务与 Agent 必须保存此字段而非 session 本身 */
  readonly target: ChannelTarget
  /** 跨平台解析后的触发主体（权限引擎唯一认可的 Principal） */
  readonly principal: Principal

  // 快捷只读投影字段（与 target / principal / rawEvent 对齐，供过滤器与插件直读）
  readonly platform: string
  readonly botId: string
  readonly channelId: string
  /** 群组/服务器 ID；空值归一化规则：无群上下文（如私聊）时固定为 undefined，而非 null */
  readonly guildId?: string
  /** 子话题/线程 ID；无子话题上下文时为 undefined */
  readonly threadId?: string
  readonly isDirect: boolean
  readonly messageId: string
  readonly userId: string | null
  readonly platformUid: string

  /** 严格依据 rawEvent.author.isSelf，绝不混用 author.isBot */
  readonly isSelf: boolean
  readonly isBot: boolean
  /** 当 selfMessagePolicy='observe-only' 或路由仅观测时为 true */
  readonly observeOnly: boolean
  readonly isMentionedSelf: boolean
  readonly echoHop: number

  /** 原始协议事件与规范化内容 */
  readonly rawEvent: InboundMessageEvent
  readonly elements: readonly Element[]
  readonly text: string
  /** 剥离前缀 / @自身 后的纯文本（供指令与纠错使用） */
  readonly strippedText: string

  /** 有效解析语言（user > channel > global） */
  readonly locale: string
  /** 绑定入站生命周期与插件卸载的取消信号 */
  readonly signal: AbortSignal
  /** 管线内临时键值袋（跨中间件传递中间态，随 session 释放） */
  readonly state: Map<string, unknown>
  /** 会话是否已离开入站执行期 */
  readonly disposed: boolean

  /** 焊接 Cordis v4 作用域过滤协议 */
  [Context.filter](targetCtx: Context): boolean

  /** 快捷回复当前频道（内部自动走 runtime/before-send 与防回声登记） */
  send(content: Fragment, options?: SendOptions): Promise<SendOutcome>
  /** 回复并引用当前入站消息 */
  reply(content: Fragment, options?: Omit<SendOptions, 'quoteMessageId'>): Promise<SendOutcome>
  /** 使用当前 session.locale 翻译文案 */
  t(key: string, params?: Readonly<Record<string, unknown>>): Fragment
  /** 交互式等待同一用户在同一频道的下一条回复（超时或取消返回 null） */
  prompt(options?: PromptOptions): Promise<string | null>
}

export interface ChannelRecord {
  readonly platform: string
  readonly channelId: string
  readonly guildId: string | null
  readonly type: 'direct' | 'group' | 'channel' | 'thread'
  readonly name: string
  readonly locale: string | null
  readonly routingMode: string
  readonly primaryBotId: string | null
  readonly flags: number
  readonly updatedAt: number
}

export interface RuntimeService extends Service {
  /** 注册入站中间件，自动绑定调用方 ctx.effect 与 Filter 作用域 */
  middleware(fn: MiddlewareFn, options?: MiddlewareOptions): Disposable

  /** 手动向持久目标发消息（构造 OutboundFilterContext 并透传 options.filterContext 给 ctx.protocol.send，由 412 底层唯一派发 before/after-send） */
  send(target: ChannelTarget, content: Fragment, options?: SendOptions): Promise<SendOutcome>

  /** 内部/测试入口：将标准化入站事件送入完整管线 */
  dispatchInbound(event: InboundMessageEvent): Promise<void>

  /** 频道档案管理（channels 表唯一写入入口） */
  getChannel(platform: string, channelId: string): Promise<ChannelRecord | null>
  upsertChannel(input: Omit<ChannelRecord, 'flags' | 'updatedAt'>): Promise<ChannelRecord>
  setChannelFlag(platform: string, channelId: string, mask: number, enabled: boolean): Promise<void>
  setChannelLocale(platform: string, channelId: string, locale: string | null): Promise<void>
}
```

### 4.1 典型使用示例：Bot×Agent 融合层交接模式

```ts
import { definePlugin, type Context } from '@elysia-ai/kernel'
import { MiddlewareOrder, handled } from '@elysia-ai/runtime'

export default definePlugin({
  name: 'fusion-entry-demo',
  inject: ['runtime', 'agent'] as const,
  apply(ctx: Context) {
    ctx.runtime.middleware(
      async (session, next) => {
        if (!session.isDirect && !session.isMentionedSelf) {
          return await next()
        }

        // 只取可序列化的 target 与 principal，绝不把瞬时 session 本身传给异步 Turn！
        // 同时严守红线 4（@elysia-ai/agent 不感知 @elysia-ai/protocol 的 ChannelTarget）：
        // 由融合层（@elysia-ai/bot-agent）先按四列路由字段解析或创建 Agent sessionId，
        // 再仅以 sessionId / content / principal 调用 ctx.agent.submitTurn()。
        const target = session.target
        const conversationKey = [
          target.platform,
          target.botId,
          target.isDirect ? 'dm' : 'ch',
          target.channelId,
          target.threadId ?? '',
        ].join(':')

        const agentSession =
          (await ctx.agent.findLatestSession(conversationKey)) ??
          (await ctx.agent.createSession({
            conversationKey,
            platform: target.platform,
            botId: target.botId,
            channelId: target.channelId,
            threadId: target.threadId,
            ownerUserId: session.principal.userId ?? undefined,
          }))

        await ctx.agent.submitTurn({
          sessionId: agentSession.id,
          content: [{ type: 'text', text: session.strippedText }],
          principal: session.principal,
          metadata: { traceId: session.traceId },
        })

        // 立即静默终结入站管线，让 InboundSession 干净释放
        return handled()
      },
      { order: MiddlewareOrder.FUSION, name: 'fusion:agent-entry' },
    )
  },
})
```

---

## 5. 数据结构、存储与配置项

### 5.1 数据库表：`channels`（`ctx.runtime` 为唯一写入属主）

严格对齐 [数据库表结构 DDL](../../30-data/30-database-schema.md#54-channels--频道群元信息与路由策略覆写)：

| 列名 | 类型（SQLite / PG） | 约束与语义 |
|---|---|---|
| `platform` | `TEXT` | 复合主键第 1 列 |
| `channel_id` | `TEXT` | 复合主键第 2 列 |
| `guild_id` | `TEXT` | 可为空（私聊或无群组概念平台为 `NULL`） |
| `type` | `TEXT` | `'direct' \| 'group' \| 'channel' \| 'thread'` |
| `name` | `TEXT` | 频道名称快照（收到事件发现变化时低频异步刷新） |
| `locale` | `TEXT` | 频道级语言覆写（BCP-47），`NULL` 继承全局默认 |
| `routing_mode` | `TEXT` | 频道级多 Bot 路由覆写（详见 [423-权限与频道路由](./423-permissions-and-routing.md)） |
| `primary_bot_id` | `TEXT` | 主响应 Bot 的 `botId` |
| `flags` | `INTEGER` / `BIGINT` | 频道位掩码，**强制使用 SQL 原子位运算**（`flags \| mask` / `flags & ~mask`）更新 |
| `updated_at` | `INTEGER` / `BIGINT` | UTC 毫秒时间戳 |

```ts
export const ChannelFlag = {
  /** 允许此频道突破默认策略，放行机器人自发消息进入 passthrough */
  ALLOW_SELF_MESSAGE: 1 << 0,
  /** 启用群聊旁听缓冲（AmbientContext） */
  AMBIENT_BUFFER: 1 << 1,
  /** 频道静音：入站可记录，禁止主动出站常规回复 */
  MUTED: 1 << 2,
} as const

export type ChannelFlag = (typeof ChannelFlag)[keyof typeof ChannelFlag]
```

### 5.2 配置项（`elysia.config.json` → `runtime` 段）

| 配置路径 | 类型 | 默认值 | 热更级别 | 说明 |
|---|---|---|---|---|
| `runtime.selfMessagePolicy` | `'ignore' \| 'observe-only' \| 'passthrough'` | `'observe-only'` | **L0 热读** | 全局自发消息处理策略（依据 `author.isSelf`） |
| `runtime.maxSelfEchoHops` | `integer` (`0..16`) | `2` | **L0 热读** | 防回声最大跳数；超过立刻熔断丢弃 |
| `runtime.echoWindowMs` | `integer` (`1000..120000`) | `15000` | **L0 热读** | 防回声出站指纹追踪与单频道突发回声熔断的滑动时间窗口时长 |
| `runtime.promptDefaultTimeoutMs` | `integer` (`5000..600000`) | `60000` | **L0 热读** | `session.prompt()` 默认等待超时 |
| `runtime.strictSessionDisposedGuard` | `boolean` | `false` | **L0 热读** | 已销毁 `InboundSession` 被复用时的行为：`false` 记 `WARN` 退化转调 `target`，`true` 直接抛 `RUNTIME_SESSION_DISPOSED` |
| `runtime.prefixes` | `string[]` | `['/', '.']` | **L0 热读** | 全局指令前缀（与 `ctx.commands` 共享） |
| `runtime.nicknames` | `string[]` | `[]` | **L0 热读** | 机器人昵称唤醒词（自动剥离进 `strippedText`） |
| `runtime.emitUserErrorFallback` | `boolean` | `true` | **L0 热读** | 捕获非 `SessionUserError` 未知异常时是否向聊天发送脱敏兜底提示 |

---

## 6. 生命周期与并发/异常边界

### 6.1 服务生命周期与可逆清理（`ctx.effect`）

- `RuntimeService` 在 `[Service.init]()` 中注册：
  1. 监听 `protocol/message` 与 `protocol/interaction`，登记在 `this.ctx.effect` 中；
  2. 启动 Anti-Echo 过期指纹定期清理定时器与 `channels` LRU 内存缓存（容量默认 `4096`，TTL `5min`），在清理回调中 `clearInterval` 并清空缓存；
  3. 当任意业务插件卸载时，其通过 `ctx.runtime.middleware(...)` 挂载的中间件自动从有序数组中摘除，并立即中止该插件发起的活跃 `session.prompt()` 等待器。

### 6.2 并发与 `session.prompt()` 竞态处理

- **高并发入站无全局锁**：不同频道、不同用户的入站消息并发进入各自独立的 `InboundSession`，互不阻塞；
- **`session.prompt()` 精准劫持与防重入**：
  - 当某指令调用 `session.prompt()` 时，Runtime 在内存挂起表登记键 `(platform, botId, channelId, platformUid)` 的单次 waiter；
  - 同一用户在同一频道发来的下一条非自发消息，在进入 `order: 100` 指令层之前（位于 `PREPROCESS` 末尾）被 waiter 优先截获，直接 resolve 该 waiter 并返回 `handled()`；
  - 若同一用户在已有未决 waiter 时再次触发新的 `prompt()`，旧 waiter 立刻以 `null` 取消，避免挂起泄漏；
  - 超时或 `AbortSignal` 触发时自动摘除 waiter 并返回 `null`。

### 6.3 异常边界与权威错误码

| 异常场景 | 抛出类型 / 错误码 | 处理方式 |
|---|---|---|
| 中间件递归/循环重入超过 64 层 | `ElysiaError('RUNTIME_MIDDLEWARE_MAX_DEPTH')` | 立即熔断本条管线，打 `error` 日志（带完整中间件名称栈），不崩溃进程 |
| 业务/指令抛出预期错误（缺参、无权、冷却） | `SessionUserError`（如 `RUNTIME_COMMAND_INVALID_ARGS`、`PERM_DENIED`） | 自动调用 `session.t(err.userMessageKey, err.userMessageParams)` 回复；日志仅记 `debug` |
| 业务中间件漏写 `next()` 又返回 `undefined` | 不抛错（防线降级） | 开发态打 `WARN` 指明中间件所属插件与 `name`，视同结束本链 |
| `runtime/before-send` 重复调用 `next()` | Cordis `Error('next() called multiple times')` | 捕获并记录故障插件名，终止本次出站 |
| 已销毁的 `InboundSession` 被异步回调复用 | 开发态 `WARN` / 严格模式 `ElysiaError('RUNTIME_SESSION_DISPOSED')` | 阻止错误持有瞬时会话，引导改用 `ctx.runtime.send(target, ...)` |

---

## 7. 关键测试验收场景

| 编号 | 场景名称 | Given（前置条件） | When（触发操作） | Then（预期验收结果） |
|---|---|---|---|---|
| **T-421-01** | 自发消息三态隔离 | 注册普通中间件 A（默认）与观测中间件 B（`includeSelf: true`） | 分别在 `ignore` / `observe-only` / `passthrough` 下注入 `author.isSelf = true` 事件 | `ignore`：A、B 均不触发；`observe-only`：仅 B 触发且 `session.observeOnly === true`；`passthrough`：A、B 均触发 |
| **T-421-02** | 绝不误杀第三方 Bot | 配置 `selfMessagePolicy = 'ignore'` | 注入 `author.isSelf = false && author.isBot = true` 的外部机器人消息 | 正常进入中间件管线与指令系统，不被自发消息闸门拦截 |
| **T-421-03** | 防回声跳数熔断 | `selfMessagePolicy = 'passthrough'`、`maxSelfEchoHops = 2`，注册无条件回显中间件 | 注入一条普通用户消息并模拟平台回推 Bot 自发消息 | 回显到第 2 跳后第 3 跳被 Anti-Echo Guard 拦截丢弃，记录 `WARN`，无死循环 |
| **T-421-04** | 分层 `order` 与终结语义 | 分别在 `-100`、`100`、`200`、`500`、`900` 注册中间件 | 1）`100` 返回 `'ok'`；2）`500` 按 `session.target` 路由字段解析 `sessionId` 并调 `submitTurn({ sessionId, content, principal })` 后返回 `handled()` | 1）自动发 `'ok'` 且 `200/500/900` 不执行；2）不额外发消息、`900` 不执行、`session.disposed === true`，异步回复仍可经 `target` 送达 |
| **T-421-05** | `MAX_DEPTH = 64` 熔断 | 注册递归触发 `dispatchInbound` 或 65 层嵌套中间件 | 注入 1 条测试消息 | 第 65 层抛出 `RUNTIME_MIDDLEWARE_MAX_DEPTH`，不触发 Node `RangeError: Maximum call stack size exceeded` |
| **T-421-06** | `Context.filter` 作用域隔离 | 插件 A 配置 `filter: guildId == 'g_1'`，插件 B 无 filter | 发送 `guildId: 'g_2'` 消息与私聊消息（`guildId: undefined`） | `runtime/session-created` 与中间件仅触发插件 B，插件 A 两次均不触发 |
| **T-421-07** | `SessionUserError` 优雅翻译 | 插件抛出 `SessionUserError({ code: 'PERM_DENIED', userMessageKey: 'perm.denied' })` | 用户语言为 `en-US` 触发该插件 | 聊天收到英文友好提示；日志缓冲中无 `error` 级记录，仅有 `debug` 级轨迹 |
| **T-421-08** | 插件卸载零残留 | 插件注册中间件并正挂起一个 `session.prompt()` | 热卸载该插件 Fiber | 中间件立即从管线移除，挂起中的 `prompt()` 立刻以 `null` 结束，无内存泄漏 |

---

## 8. 设计权衡与常见误区

### 8.1 关键设计权衡

1. **为什么 `InboundSession` 不做成持久化实体，而要拆分出 `ChannelTarget`？**
   - 瞬时入站对象带有原始适配器引用、`AbortSignal`、`state` 临时袋，一旦允许被长耗时任务捕获，就会把短期请求内存永久钉死在堆里，且插件热重载时无法序列化恢复。把投递地址剥离为纯 JSON 的 `ChannelTarget` 后，定时任务、Agent 长对话与跨进程重启恢复全部变得简单可靠。
2. **为什么默认 `selfMessagePolicy` 选择 `'observe-only'` 而不是 `'ignore'`？**
   - 在纯传统 Bot 时代，`'ignore'` 最省事；但在 Bot×Agent 融合时代，用户常先敲 `/weather`（由传统指令回复），紧接着 `@AI 帮我根据刚才的天气安排行程`。如果是 `'ignore'`，旁听缓冲完全看不到 Bot 自己发出的天气回复，AI 会直接“失忆”。`'observe-only'` 既能避免触发常规插件回环，又能让旁听缓冲和审计系统看到完整对话流，是两全其美的默认选项。

### 8.2 开发者常见误区

- **误区 1：在中间件里写 `if (session.isBot) return` 当成防自环**  
  ❌ 这会把群里的第三方合作机器人一起误杀；防自环已由框架基于 `author.isSelf` 自动处理，业务中间件默认不会收到自发消息。
- **误区 2：把 `session` 存进 `Map` 或 `setTimeout` 里延迟回复**  
  ❌ 请只保存 `const target = session.target`，延迟到期后调用 `await ctx.runtime.send(target, ...)`。
- **误区 3：调用 `await next()` 却忘记 `return`**  
  ❌ 写成 `await next()` 而不 `return await next()`，会吞掉内层中间件返回的 `Fragment` 或 `handled()`，导致下游回复凭空消失。
- **误区 4：直接监听 `protocol/message` 写业务逻辑**  
  ❌ 会彻底绕过管理员在 WebUI 配置的 `filter` 群白名单与多 Bot 频道路由，属于架构违规。

---

**关联文档**：
- 下一篇：[422 · 统一指令系统、Command↔Tool 桥接与 i18n](./422-commands-and-i18n.md)
- 权限与多 Bot 路由：[423 · 两层动态权限模型与多 Bot 频道路由](./423-permissions-and-routing.md)
- 过滤器引擎：[424 · 独立 Filter AST 引擎、O(1) 编译与动态规则](./424-filter-engine.md)
