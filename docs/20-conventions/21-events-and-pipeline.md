# 权威事件登记表与洋葱管线约定

> 本文档定义 Elysia-AI 的事件派发语义、全仓 **25 个权威核心事件**的精确契约、`Context.filter` 会话过滤焊接边界，以及 Bot 入站中间件和 Agent 五闸洋葱管线的工程规则。

---

## 一、一句话看懂本文档

大白话讲清楚事件和管线的分工：

> **事件总线分 5 种喊话方式（广播、并发等、顺序问、同步问、洋葱包）；事件名必须一字不差（没有星号通配符）；底层协议消息 `protocol/message` 是“原始快递包裹”不做过滤，只有经过 Runtime 拆包生成 `InboundSession` 后才会挂上 `[Context.filter]` 按频道/群组精准分拣。**

---

## 二、Cordis v4 五种派发模式全解

Cordis v4 的 `EventsService` 提供 5 种精确语义的派发方法。**选错派发模式是最常见的隐蔽 Bug 来源**，请务必按场景对号入座：

| 派发模式 | 大白话比喻 | 同步/异步 | 返回值与短路规则 | 错误处理行为 | 典型适用场景 |
|---|---|---|---|---|---|
| **`emit`** | 拿着大喇叭通知一声就走 | 同步 | 返回 `void`；**不短路**，所有监听器按顺序同步调用 | `@elysia-ai/kernel` 覆写了 `root.events.emit`：除 `internal/plugin` 外，对每个监听器做同步 `try/catch` 与异步 Promise `.catch()` 故障隔离，异常写入 `kernel:events` 错误日志，**不中断后续监听器也不向调用方抛错** | 状态通知、审计日志广播、轻量触发（如 `protocol/message`、`agent/event-appended`） |
| **`parallel`** | 同时把活分给所有人，等大家干完 | 异步 | 返回 `Promise<void>`；**不短路**，并发等待全部结束 | `@elysia-ai/kernel` 覆写了 `root.events.parallel`：对所有非 `internal/*` 事件逐监听器捕获异常并写入 `kernel:events` 错误日志，**不阻止其他监听器运行，也不向调用方抛出 `AggregateError`**（仅 `internal/*` 保留原始 `Promise.all` 语义） | 生命周期并行观测钩子（如 `agent/turn-start`、`agent/turn-end`） |
| **`serial`** | 按顺序挨个问，谁先给答复就停 | 异步 | 返回 `Promise<R>`；按序 `await`，遇到第一个 `isBailed(res)`（即非 `null` / `false` / `undefined`）立即**短路返回** | 异常立刻中断链条并向调用方 reject | 需要异步查询的“首个命中即接管”型责任链 |
| **`bail`** | `serial` 的纯同步极速版 | 同步 | 返回 `R`；同步逐个调用，遇到第一个 `isBailed(res)` 立即**短路返回** | 同步异常立刻中断并抛出 | 纯内存决策钩子、极低延迟的同步拦截校验 |
| **`waterfall`** | 俄罗斯套娃 / 洋葱中间件 | 同步或异步（由 `inner` 决定） | 最后一个参数为内层执行函数 `inner`；每层收到 `(...args, next)`，可改入参、包 `next()`、改返回值，或**不调 `next()` 直接短路** | 异常沿洋葱栈向上冒泡，外层可用 `try / catch` 捕获或转换 | 请求改写、流式包装、权限拦截与工具执行（如 `runtime/before-send`、`llm/stream`、`tools/*`） |

> **注意 `isBailed(value)` 的精确判定**：在 Cordis v4 中，只有 `null`、`false`、`undefined` 表示“继续交给下一个监听器”；数字 `0`、空字符串 `""`、`true`、任意对象都会触发短路返回！

### 两条绝对不能踩的铁律

#### 铁律 1：`waterfall` 中的 `next()` 只能调用一次，不调用即短路

Cordis v4 在 `waterfall` 内部对每个拦截器严格加锁：
- 重复调用 `next()` 会直接抛出 `Error('next() called multiple times')`；
- 忘记 `return await next()`（只写了 `await next()` 没 `return`），会导致内层返回值被吞成 `undefined`；
- 故意不调用 `next()` 是合法的**短路拦截**（例如敏感词过滤器拦截 `runtime/before-send` 直接丢弃消息），但必须明确返回符合契约的短路结果。

```ts
// 正确示例：waterfall 标准洋葱写法
ctx.on('runtime/before-send', async (sendCtx, next) => {
  // 1. 前置处理：统一裁剪超长纯文本
  if (sendCtx.elements.length === 0) {
    return { cancelled: true, reason: 'empty-content' }
  }

  // 2. 放行给下一层（有且仅调用一次，并 return 其结果）
  const result = await next()

  // 3. 后置观测或修饰
  return result
})
```

#### 铁律 2：事件总线无通配符匹配

Cordis v4 的事件注册表是按精确键查找的哈希表（`_hooks[name]`），**不支持任何星号或前缀通配符订阅**。
- 如果你在代码里订阅带 `*` 的事件名，Cordis 不会报错，但这个监听器**永远不会被触发**；
- 若需要监听同一域下的多个事件，请显式列出精确事件名数组并逐个调用 `ctx.on`：

```ts
const PROTOCOL_LIFECYCLE_EVENTS = [
  'protocol/bot-status',
  'protocol/guild-member-changed',
  'protocol/request',
] as const

for (const eventName of PROTOCOL_LIFECYCLE_EVENTS) {
  ctx.on(eventName, (payload) => {
    logger.debug('received %s: %o', eventName, payload)
  })
}
```

> 仅核心调试与指标采集组件可使用 Cordis 内置的 `internal/dispatch` 元事件做全量旁路观测；普通业务插件禁止依赖 `internal/dispatch`。

---

## 三、全仓权威核心事件总登记表（25 个）

以下 **25 个精确字符串事件名**是全仓唯一权威约定。新增核心事件必须先在本表登记并在对应包的 `declare module '@elysia-ai/kernel'` 中补充类型定义（Cordis 内置生命周期元事件如 `internal/service` 属底座内部信号，不计入业务核心事件表）。

### 3.1 协议层事件（`@elysia-ai/protocol`，7 个）

| 精确事件名 | 派发模式 | 发布者 | 载荷类型 | 支持 `Context.filter` | 典型消费者 |
|---|---|---|---|---|---|
| `protocol/message` | `emit` | `@elysia-ai/protocol` | `InboundMessageEvent` | 否（原始协议事件） | `@elysia-ai/runtime`（唯一主入口）、协议审计器、Satori Server 联邦出口 |
| `protocol/message-updated` | `emit` | `@elysia-ai/protocol` | `MessageUpdatedEvent` | 否 | 群聊旁听缓冲更新、消息编辑审计插件 |
| `protocol/message-deleted` | `emit` | `@elysia-ai/protocol` | `MessageDeletedEvent` | 否 | 撤回留痕插件、Agent 上下文同步器 |
| `protocol/interaction` | `emit` | `@elysia-ai/protocol` | `InteractionEvent` | 否 | `@elysia-ai/runtime`（按钮/表单/斜杠交互）、`@elysia-ai/bot-agent`（跨端审批卡片回调） |
| `protocol/bot-status` | `emit` | `@elysia-ai/protocol` | `BotStatusEvent` | 否 | `@elysia-ai/webui`（在线状态推送）、告警插件、多 Bot 频道路由 |
| `protocol/guild-member-changed` | `emit` | `@elysia-ai/protocol` | `GuildMemberChangedEvent` | 否 | 入群欢迎/退群通知插件、权限缓存刷新器 |
| `protocol/request` | `emit` | `@elysia-ai/protocol` | `RequestEvent` | 否 | 好友/加群审批自动化插件、管理通知插件 |

### 3.2 运行时层事件（`@elysia-ai/runtime`，3 个）

| 精确事件名 | 派发模式 | 发布者 | 载荷类型 | 支持 `Context.filter` | 典型消费者 |
|---|---|---|---|---|---|
| `runtime/session-created` | `emit` | `@elysia-ai/runtime` | `InboundSession`（`thisArg` 为 `session`） | **是**（已焊 `[Context.filter]`） | 作用域插件、入站中间件驱动、群聊旁听采样器 |
| `runtime/before-send` | `waterfall` | `@elysia-ai/protocol`（`MessageEncoder` 单一派发，接收 `ctx.runtime` 透传的可选 `OutboundFilterContext`） | `(sendCtx: OutboundSendContext, next)`（`thisArg` 可选绑定会话/目标过滤器） | **是** | 敏感词审核、频控流控、统一签名/水印、消息格式改写 |
| `runtime/after-send` | `emit` | `@elysia-ai/protocol`（`MessageEncoder` 单一派发，接收 `ctx.runtime` 透传的可选 `OutboundFilterContext`） | `OutboundSentRecord` | **是** | 发出消息持久化、统计打点、WebUI 实时消息流 |

> **单一派发者防重约定**：`runtime/before-send` 与 `runtime/after-send` 虽属运行时出站契约命名空间，但全仓有且仅有一个派发点——`@elysia-ai/protocol` 的 `MessageEncoder`（由 `ctx.runtime` 透传可选 `OutboundFilterContext`，严禁 `ctx.runtime` 与 `ctx.protocol` 双重派发），确保无论走 `ctx.runtime.send` 还是 Agent 异步经 `ChannelTarget` 出站，每条消息都精确触发一次出站拦截与审计。

### 3.3 Agent 层事件（`@elysia-ai/agent`，12 个）

| 精确事件名 | 派发模式 | 发布者 | 载荷类型 | 支持 `Context.filter` | 典型消费者 |
|---|---|---|---|---|---|
| `agent/turn-start` | `parallel` | `@elysia-ai/agent` | `AgentTurnStartEvent` | 否 | 并发计时器、Token 预算初始化、WebUI 活跃 Turn 看板 |
| `agent/turn-end` | `parallel` | `@elysia-ai/agent` | `AgentTurnEndEvent` | 否 | 记忆提炼触发器、账单结算、指标上报 |
| `agent/pre-step` | `waterfall` | `@elysia-ai/agent` | `(stepCtx: AgentStepContext, next)` | 否 | 三级上下文压缩器、四维记忆注入器、Skill 动态挂载器 |
| `agent/turn-stopping` | `waterfall` | `@elysia-ai/agent` | `(stopCtx: AgentTurnStoppingContext, next)` | 否 | 质量验收钩子（验证不通过可注入反馈继续下一步，但不可违背取消信号） |
| `llm/stream` | `waterfall` | `@elysia-ai/agent` | `(req: LlmStreamRequest, next)` | 否 | Prompt 脱敏、模型路由/降级代理、流式分片审计、缓存命中拦截 |
| `tools/pre-execute` | 串行 `collectEventCallbacks`（单调升级洋葱链） | `@elysia-ai/agent` | `(toolCtx: ToolExecutionContext, next)` | 否 | 参数预处理、G2 权限与安全策略守卫（`guard`）、G3 人工审批拦截（非 `ctx.waterfall`，内核按单调严格升序校验 `allow < require-approval < deny` 并阻断绕过） |
| `tools/execute` | `waterfall` | `@elysia-ai/agent` | `(toolCtx: ToolExecutionContext, next)` | 否 | 沙箱包装器、超时/重试装饰、Mock 测试替身 |
| `tools/post-execute` | `waterfall` | `@elysia-ai/agent` | `(postCtx: ToolPostExecuteContext, next)` | 否 | 工具输出脱敏、超大结果裁剪与落盘摘要、调用耗时统计 |
| `agent/turn-delta` | `emit` | `@elysia-ai/agent` | `AgentTurnDeltaEvent` | 否 | `@elysia-ai/bot-agent`（StreamHub IM 流式增量投影）、`@elysia-ai/webui`（经 `broadcastVolatile('agent.turnDelta', ...)` 逐 token 推送 ChatPage，零 DB 写入与零 `seq` 占用） |
| `agent/event-appended` | `emit` | `@elysia-ai/agent` | `AgentEventRecord` | 否 | `@elysia-ai/bot-agent`（StreamHub 扇出投影）、`@elysia-ai/webui`（已落盘持久化轨迹流 `agent.stream`） |
| `agent/approval-requested` | `emit` | `@elysia-ai/agent` | `ApprovalRequestEvent` | 否 | `@elysia-ai/bot-agent`（向聊天频道发送交互审批卡片）、`@elysia-ai/webui`（弹窗提醒） |
| `agent/approval-resolved` | `emit` | `@elysia-ai/agent` | `ApprovalResolvedEvent` | 否 | 审批卡片状态回写（已批准/已拒绝）、安全审计日志 |

### 3.4 控制面与跨仓身份联动事件（`@elysia-ai/kernel` 声明，3 个）

| 精确事件名 | 派发模式 | 发布者 | 载荷类型 | 支持 `Context.filter` | 典型消费者 |
|---|---|---|---|---|---|
| `config/reconciled` | `emit` | `@elysia-ai/kernel` | `ConfigReconciledEvent` | 否 | L0 配置热读模块、`@elysia-ai/webui`（配置视图同步）、`@elysia-ai/database`（`config_revisions` 审计落账） |
| `plugin/status-changed` | `emit` | `@elysia-ai/kernel` | `PluginStatusChangedEvent` | 否 | `@elysia-ai/webui`（插件健康看板 `plugin.delta`）、运维告警插件 |
| `identity/users-merged` | 显式 `collectEventCallbacks` 逐监听捕获 | `@elysia-ai/runtime`（`ctx.identity`；契约声明于 `@elysia-ai/kernel`） | `IdentityUsersMergedEvent` | 否 | `ctx.permissions`、`ctx.agent`、`@elysia-ai/plugin-memory`、直播插件等属主服务（重绑自身表 `user_id`；失败监听器精准落入 `identity_rebind_failures` 供定向重试） |

### 3.5 TypeScript 权威事件类型扩展示例

```ts
import type { Awaitable } from '@elysia-ai/kernel'

declare module '@elysia-ai/kernel' {
  interface Events {
    // 协议层
    'protocol/message'(event: InboundMessageEvent): void
    'protocol/message-updated'(event: MessageUpdatedEvent): void
    'protocol/message-deleted'(event: MessageDeletedEvent): void
    'protocol/interaction'(event: InteractionEvent): void
    'protocol/bot-status'(event: BotStatusEvent): void
    'protocol/guild-member-changed'(event: GuildMemberChangedEvent): void
    'protocol/request'(event: RequestEvent): void

    // 运行时层
    'runtime/session-created'(this: InboundSession, session: InboundSession): void
    'runtime/before-send'(
      this: OutboundFilterContext,
      sendCtx: OutboundSendContext,
      next: () => Promise<SendOutcome>,
    ): Promise<SendOutcome>
    'runtime/after-send'(this: OutboundFilterContext, record: OutboundSentRecord): void

    // Agent 层
    'agent/turn-start'(event: AgentTurnStartEvent): Awaitable<void>
    'agent/turn-end'(event: AgentTurnEndEvent): Awaitable<void>
    'agent/pre-step'(stepCtx: AgentStepContext, next: () => Promise<StepResult>): Promise<StepResult>
    'agent/turn-stopping'(
      stopCtx: AgentTurnStoppingContext,
      next: () => Promise<TurnStopDecision>,
    ): Promise<TurnStopDecision>
    'llm/stream'(
      req: LlmStreamRequest,
      next: () => Promise<AsyncIterable<LlmStreamChunk>>,
    ): Promise<AsyncIterable<LlmStreamChunk>>
    'tools/pre-execute'(
      toolCtx: ToolExecutionContext,
      next: () => Promise<ToolPreExecuteDecision>,
    ): Promise<ToolPreExecuteDecision>
    'tools/execute'(
      toolCtx: ToolExecutionContext,
      next: () => Promise<ToolExecutionResult>,
    ): Promise<ToolExecutionResult>
    'tools/post-execute'(
      postCtx: ToolPostExecuteContext,
      next: () => Promise<ToolExecutionResult>,
    ): Promise<ToolExecutionResult>
    'agent/turn-delta'(event: AgentTurnDeltaEvent): void
    'agent/event-appended'(record: AgentEventRecord): void
    'agent/approval-requested'(event: ApprovalRequestEvent): void
    'agent/approval-resolved'(event: ApprovalResolvedEvent): void

    // 控制面与跨仓身份联动
    'config/reconciled'(event: ConfigReconciledEvent): void
    'plugin/status-changed'(event: PluginStatusChangedEvent): void
    'identity/users-merged'(event: IdentityUsersMergedEvent): Awaitable<void>
  }
}
```

---

## 四、会话过滤焊接契约（`protocol/message` vs `runtime/session-created`）

这是 Elysia-AI 最容易被误解、也最需要写清楚的一条架构边界：**为什么底层协议事件不做过滤，过滤必须焊在 `InboundSession` 上？**

```text
  聊天平台适配器 (OneBot / Telegram / Discord / 飞书 / Satori)
        │
        ▼  ctx.emit('protocol/message', rawEvent)
  ┌──────────────────────────────────────────────────────────┐
  │ InboundMessageEvent（@elysia-ai/protocol）               │
  │  • 纯不可变 DTO，不焊 [Context.filter]                   │
  │  • 面向全量基础设施：日志归档、联邦转发、Runtime 入口     │
  └─────────────────────────┬────────────────────────────────┘
                            │ @elysia-ai/runtime 接管：
                            │ 1) 多 Bot 同群去重与频道路由
                            │ 2) 解析跨平台身份与语言偏好
                            │ 3) 包装为瞬时 InboundSession
                            ▼  ctx.emit(session, 'runtime/session-created', session)
  ┌──────────────────────────────────────────────────────────┐
  │ InboundSession（@elysia-ai/runtime）                     │
  │  • InboundSession.prototype[Context.filter] 已焊接       │
  │  • 派发时 Cordis v4 自动执行 session[Context.filter](ctx) │
  │  • 委托 ctx.filters 对每个插件的 Filter AST 求值         │
  └─────────────────────────┬────────────────────────────────┘
                            │ 仅命中的插件作用域会收到事件
                            ▼
        Bot 入站中间件管线 → 统一指令解析 → Bot×Agent 融合接管
```

### 焊接核心代码契约

在 `@elysia-ai/runtime` 中，`InboundSession` 原型直接实现 Cordis v4 的 `[Context.filter]` 协议符号：

```ts
import { Context } from '@elysia-ai/kernel'

export class InboundSession {
  // ... 会话属性：platform, botId, channelId, guildId, userId, isDirect, elements, text ...

  /**
   * 焊接到 Cordis v4 事件过滤协议：
   * 当使用 ctx.emit(session, 'runtime/session-created', session) 派发时，
   * Cordis 会对每一个未标记 { global: true } 的监听器执行此判定。
   * 严格采用 Fail-Closed 策略（matchesContextFailClosed）：ctx.filters 离线或不可用时返回 false，
   * 防止过滤器故障期间绕过群白名单/禁用规则泄露消息。
   */
  [Context.filter](targetCtx: Context): boolean {
    const filters = targetCtx.get('filters', true)
    if (!filters) return false
    return filters.matchesContext(targetCtx, this)
  }
}
```

### 开发者使用边界（绝不混淆）

- **普通业务插件**：**禁止**直接监听 `protocol/message`！监听它意味着你绕过了管理员在配置里给插件设置的 `filter`（群白名单/平台限制）、绕过了多 Bot 同群路由去重，也绕过了防自环保护。请统一使用 `ctx.runtime.middleware(...)`、`ctx.commands.register(...)` 或在必要时监听 `runtime/session-created`。
- **基础设施组件**（如 Satori Server、原始消息黑匣子审计）：才允许监听 `protocol/message`，且必须自己处理好幂等与防自环。

---

## 五、Bot 入站中间件洋葱管线约定

所有面向聊天消息的自定义拦截逻辑，统一通过 `ctx.runtime.middleware` 注册，而非直接拼装零散事件监听器。

### 5.1 标准签名与分层优先级

```ts
export const MiddlewareOrder = {
  /** 安全风控、黑名单、全局限流 */
  SECURITY: -100,
  /** 前置会话增强、上下文预处理 */
  PREPROCESS: -50,
  /** 统一指令解析器内置槽位（指令优先于常规业务与 Agent 融合） */
  COMMANDS: 100,
  /** 默认常规业务中间件 */
  BUSINESS: 200,
  /** Bot×Agent 自然语言融合接管 */
  FUSION: 500,
  /** 兜底纠错与未命中提示 */
  FALLBACK: 900,
} as const

export type MiddlewareOrder = (typeof MiddlewareOrder)[keyof typeof MiddlewareOrder]

/** 显式声明“消息已被我处理完毕，请停止后续中间件，但不要再额外发消息” */
export const HANDLED: unique symbol = Symbol.for('elysia.runtime.handled')
export function handled(): typeof HANDLED {
  return HANDLED
}

export type MiddlewareResult =
  | void
  | null
  | undefined
  | string
  | readonly Element[]
  | typeof HANDLED

export type MiddlewareFn = (
  session: InboundSession,
  next: () => Promise<MiddlewareResult>,
) => Awaitable<MiddlewareResult>

export interface MiddlewareOptions {
  /** 数值越小越先执行，默认 MiddlewareOrder.BUSINESS (200) */
  readonly order?: number
  /** 是否接收 Bot 自己发出的消息；默认 false（强防回声死循环） */
  readonly includeSelf?: boolean
  /** 同 order 内部是否插队到最前面，默认 false */
  readonly prepend?: boolean
}
```

### 5.2 四条运行时铁律

1. **默认屏蔽自发消息**：只要 `session.isSelf === true`，除非中间件显式声明 `{ includeSelf: true }`，否则直接跳过，从根源消灭“Bot 自己触发自己刷屏”的事故。
2. **明确终结条件**：
   - 返回**非空字符串**或**非空 `Element[]`**：Runtime 自动调用 `session.send(result)` 发送回复，并**终结**后续中间件；
   - 返回 **`handled()`**：静默终结后续中间件，不额外发消息（适合中间件内部已经手动调过 `session.send` 或执行了静默吞掉）；
   - 返回 `undefined` / `null` 且调用了 `return await next()`：交给下一层继续处理；
   - **既不调用 `next()` 又返回 `undefined`**：被视为漏写 `next()` 的潜在 Bug，开发模式打印 `WARN`，并视同未处理结束本链。
3. **重入深度硬上限 `MAX_DEPTH = 64`**：中间件链调用栈深度上限固定为 `64`。一旦超过（常见于错误地在中间件内循环构造伪造入站消息），立即熔断并抛出 `RUNTIME_MIDDLEWARE_MAX_DEPTH` 错误。
4. **作用域自动生效**：`ctx.runtime.middleware` 自动继承调用方 `ctx` 上的 Filter AST 作用域，只在命中插件过滤条件的频道/群聊里生效，且卸载插件时自动注销。

### 5.3 正反例对比

```ts
// 正例：清晰使用 order、next() 与 handled()
ctx.runtime.middleware(
  async (session, next) => {
    if (session.text.trim() === 'ping') {
      return 'pong!' // 返回非空消息，自动回复并终结管线
    }
    if (isMutedUser(session.userId)) {
      return handled() // 静默吞掉，不继续交给指令和 Agent
    }
    return await next() // 放行给后续指令与 Agent
  },
  { order: MiddlewareOrder.SECURITY },
)
```

---

## 六、Agent 洋葱拦截与五闸工具管道约定

在 `@elysia-ai/agent` 中，每次 LLM 思考与工具调用都不是裸调函数，而是穿过一条严格受控的洋葱管线与**五闸工具管道（Five-Gate Tool Pipeline）**：

```text
  Agent Turn Step
    │
    ├─► [waterfall] agent/pre-step        （注入记忆 / 三级压缩 / 动态 Skill）
    ├─► [waterfall] llm/stream            （模型路由 / 流式脱敏 / 缓存代理）
    │
    ▼  LLM 发起 ToolCall
  ┌─────────────────────────────────────────────────────────────────────┐
  │                     五闸工具管道（Five-Gate Pipeline）               │
  │                                                                     │
  │  G1 参数校验       Zod Schema 严格校验与默认值填充                    │
  │        │                                                            │
  │  G2 策略守卫       [collectEventCallbacks 串行洋葱] tools/pre-execute → guard 单调否决闸 │
  │        │                                                            │
  │  G3 人工审批       高危工具挂起，派发 agent/approval-requested        │
  │        │                                                            │
  │  G4 受控执行       [waterfall] tools/execute + 超时 + AbortSignal    │
  │        │                                                            │
  │  G5 输出裁剪       [waterfall] tools/post-execute 脱敏、截断与审计    │
  └─────────────────────────────────────────────────────────────────────┘
    │
    └─► [waterfall] agent/turn-stopping   （决定结束或注入反馈继续下一 Step）
```

### 两条不可逾越的安全铁律

#### 铁律 A：`guard` 单调否决不可翻案

在 `tools/pre-execute` 管线中，决策状态只有严格递增的危险等级序：`allow` → `require-approval` → `deny`：

```ts
export const ToolGuardAction = {
  ALLOW: 'allow',
  REQUIRE_APPROVAL: 'require-approval',
  DENY: 'deny',
} as const

export type ToolGuardAction = (typeof ToolGuardAction)[keyof typeof ToolGuardAction]
```

- 任何外层或后置拦截器**只能收紧决策**（把 `allow` 升级为 `require-approval` 或 `deny`），**绝对禁止放松决策**（把 `deny` 改回 `allow` 或跳过审批），也禁止在返回非 `deny` 结果时不调用 `next()` 绕过后续守卫；
- `@elysia-ai/agent` 内核不直接走通用 `ctx.waterfall`，而是通过 `collectEventCallbacks(this.ctx, 'tools/pre-execute')` 驱动串行洋葱链，在每层返回后执行单调性与绕过断言；一旦检测到翻案或跳过企图，立即拒绝工具执行、记录高危安全日志并抛出 `TOOL_GUARD_MONOTONICITY_VIOLATION`（或 Fail-Closed 拦截）。

#### 铁律 B：取消信号（`AbortSignal`）熔断不可被中间件吞掉

当用户主动取消对话、管理员中止 Turn、执行超时或插件热卸载时，`ctx.signal` 会立刻进入 `aborted === true` 状态：
- 任何 `agent/pre-step`、`llm/stream`、`tools/*`、`agent/turn-stopping` 的 `waterfall` 拦截器**严禁**捕获 `AbortError` 后返回伪造的成功结果试图继续推进状态机；
- 内核在每一闸的入口与出口都会强制调用 `signal.throwIfAborted()`，确保取消操作具备最高优先级、确定性地收敛到终态。

```ts
// 正确写法：在 waterfall 拦截器里透传信号，且不吞掉取消异常
ctx.on('tools/execute', async (toolCtx, next) => {
  toolCtx.signal.throwIfAborted()
  try {
    return await next()
  } catch (err) {
    // 若已取消，原样重抛，绝不重试或吞掉
    if (toolCtx.signal.aborted) throw err
    // 仅对非取消类瞬时错误做观测记录
    logger.warn({ tool: toolCtx.toolName, err }, 'tool execution failed')
    throw err
  }
})
```

---

## 七、事件与管线开发自查清单

- [ ] 选用的派发模式（`emit` / `parallel` / `serial` / `bail` / `waterfall`）与返回值/错误处理预期一致。
- [ ] 全仓监听的事件名均为上表登记的精确字符串，未出现任何星号通配符模式。
- [ ] 所有 `waterfall` 监听器严格做到 `next()` 最多调用一次，非短路路径均正确 `return await next()`。
- [ ] 业务消息处理均接入 `ctx.runtime.middleware` 或 `runtime/session-created`，未绕过过滤器直接监听 `protocol/message`。
- [ ] Bot 中间件默认未盲目开启 `includeSelf: true`，且终结意图清晰（返回回复、`handled()` 或 `return await next()`）。
- [ ] Agent 拦截器严格遵守 `guard` 单调收紧原则，且在 `catch` 分支中优先放行 `signal.aborted` 异常。

---

**关联文档**：
- 上一篇：[插件契约、核心服务登记表与 API 规范](./20-plugin-and-service-api.md)
- 下一篇：[JSONC 配置契约、热更分级与密钥管理](./22-config-and-secrets.md)
- 生命周期全景：[全链路生命周期](../10-architecture/13-lifecycle.md)
