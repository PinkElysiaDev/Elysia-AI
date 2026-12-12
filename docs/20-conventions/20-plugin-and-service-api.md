# 插件契约、核心服务登记表与 API 规范

> 本文档是 Elysia-AI 插件与服务开发的**强制工程契约**。无论是编写框架内置核心包，还是开发第三方业务插件、平台适配器、Agent 工具扩展，所有代码都必须遵守本规范。

---

## 一、一句话看懂核心原则

如果用大白话概括 Elysia-AI 的插件模型，只需要记住一句话：

> **插件不是“启动就不管的脚本”，而是一块“可随时热插拔的乐高积木”。你在 `apply` 里向系统借了什么（事件监听、指令、定时器、网络长连接、UI 面板），就必须通过 `ctx.effect` 记在账本上；一旦插件停用或重载，框架按后进先出（LIFO）顺序自动归还，绝不留任何僵尸资源。**

这套模型直接建立在 **Cordis v4 的可逆副作用（`ctx.effect`）与二值化依赖注入** 之上，并与 Node ≥ 24.9 原生 TypeScript type-stripping（`erasableSyntaxOnly: true`）100% 兼容。

---

## 二、插件的两种标准写法

Elysia-AI 统一推荐两种插件形态：**函数式插件（`definePlugin`）** 用于绝大多数业务插件与功能扩展；**类式服务（`Service`）** 用于向全系统提供新的可注入能力（即新增一个 `ctx.<serviceKey>`）。

### 2.1 形态 A：函数式插件（推荐首选，90% 场景）

适用场景：注册指令、监听消息中间件、注册 Agent 工具、挂载 WebUI 面板、编写定时任务等**消费核心服务但不暴露新服务键**的插件。

```ts
import { definePlugin, type Context } from '@elysia-ai/kernel'
import { z } from 'zod'

export const Config = z.object({
  greeting: z.string().default('你好，欢迎来到 Elysia-AI！'),
  cooldownMs: z.number().int().min(0).default(3000),
})

export type Config = z.infer<typeof Config>

export default definePlugin({
  name: 'plugin-welcome',
  // 1. 声明强依赖：缺任一服务时插件处于 PENDING，不执行 apply
  inject: ['runtime', 'commands', 'scheduler'] as const,
  // 2. 同步配置 Schema（Zod v4 原生实现 Standard Schema v1）
  Config,

  // 3. apply 支持普通函数、async 函数，以及推荐的生成器 function* / async function*
  apply(ctx: Context, config: Config) {
    const logger = ctx.logger('plugin-welcome')
    const cooldownMap = new Map<string, number>()

    // 方式 1：使用内置服务返回的方法，底层自动挂接 ctx.effect，无需手动清理
    ctx.commands.register({
      name: 'hello',
      description: '发送欢迎语',
      args: z.object({
        target: z.string().optional(),
      }),
      handler: async ({ session, args }) => {
        const now = Date.now()
        const last = cooldownMap.get(session.userId) ?? 0
        if (now - last < config.cooldownMs) {
          return '操作太快啦，请稍后再试。'
        }
        cooldownMap.set(session.userId, now)
        return args.target ? `${config.greeting} @${args.target}` : config.greeting
      },
    })

    // 方式 2：自定义资源通过 ctx.effect + 生成器函数实现有序 LIFO 清理
    ctx.effect(function* () {
      const timer = setInterval(() => {
        const expireBefore = Date.now() - config.cooldownMs
        for (const [uid, ts] of cooldownMap) {
          if (ts < expireBefore) cooldownMap.delete(uid)
        }
      }, 60_000)

      // 第一个 yield：注册定时器清理逻辑
      yield () => clearInterval(timer)

      // 第二个 yield：清理内存状态，防止重载时引用残留
      yield () => {
        cooldownMap.clear()
        logger.debug('welcome cooldown cache cleared')
      }
    }, 'plugin-welcome:cooldown-gc')

    // 方式 3：可选能力通过 ctx.get(name, true) 按需探测，绝不写进 inject
    const webui = ctx.get('webui', true)
    if (webui) {
      webui.registerSlot({
        pluginId: 'plugin-welcome',
        slotId: 'stats',
        targetSlot: 'dashboard.widgets',
        title: '欢迎插件统计',
        assetHash: 'v1-welcome-stats',
        kind: 'schema-widget',
      })
    }
  },
})
```

> **为什么推荐在复杂初始化中使用生成器 `function*` / `async function*`？**
> 假设你的插件要依次“打开连接 A → 订阅频道 B → 启动心跳 C”。如果第 2 步抛错，普通函数里你必须写一堆嵌套 `try / finally` 来回滚第 1 步；而在 `ctx.effect(async function* () { ... })` 中，每完成一步就 `yield () => cleanup()`，一旦后续步骤失败或插件卸载，Cordis v4 会严格按照 **C → B → A（后进先出）** 自动回滚所有已成功分配的资源，彻底杜绝半初始化泄漏。

### 2.2 形态 B：类式服务（`Service`，用于提供新的 `ctx.<key>`）

适用场景：需要向其他插件提供统一能力接口的模块（例如核心数据库服务、协议服务、第三方知识库检索服务等）。

```ts
import { Context, Service } from '@elysia-ai/kernel'
import { z } from 'zod'

// 1. 通过 TypeScript 模块扩充，让全仓在 ctx 上获得强类型补全
declare module '@elysia-ai/kernel' {
  interface Context {
    knowledge: KnowledgeService
  }
}

export const KnowledgeConfig = z.object({
  endpoint: z.string().url(),
  apiKey: z.string().min(1).meta({ secret: true }),
  timeoutMs: z.number().int().min(500).default(10_000),
})

export type KnowledgeConfig = z.infer<typeof KnowledgeConfig>

export interface SearchHit {
  readonly id: string
  readonly score: number
  readonly snippet: string
}

export class KnowledgeService extends Service {
  // 2. 严禁使用装饰器；全部使用标准静态只读字段声明元信息
  static readonly provide = 'knowledge' as const
  static readonly inject = ['config', 'db'] as const
  static readonly Config = KnowledgeConfig

  #config: KnowledgeConfig
  #client: { close(): Promise<void>; query(q: string, signal?: AbortSignal): Promise<SearchHit[]> } | null = null

  constructor(
    ctx: Context,
    config: KnowledgeConfig,
  ) {
    // 父类自动在 ctx.reflect 上注册 'knowledge' 服务键
    super(ctx, KnowledgeService.provide)
    // 严格遵守 erasableSyntaxOnly: true，严禁使用 TS 参数属性（private readonly config）
    this.#config = config
  }

  // 3. 异步连接探测、握手与资源挂载全部放进 [Service.init]()
  async [Service.init]() {
    const logger = this.ctx.logger('knowledge')

    await this.ctx.effect(async () => {
      const controller = new AbortController()
      const client = await connectKnowledgeBackend(this.#config, controller.signal)
      this.#client = client
      logger.info('knowledge service connected to %s', this.#config.endpoint)

      return async () => {
        controller.abort()
        this.#client = null
        await client.close()
        logger.info('knowledge service disconnected')
      }
    }, 'knowledge:connection')
  }

  async search(query: string, options?: { signal?: AbortSignal }): Promise<readonly SearchHit[]> {
    if (!this.#client) {
      throw new Error('KnowledgeService is not initialized')
    }
    return this.#client.query(query, options?.signal)
  }
}

async function connectKnowledgeBackend(
  _config: KnowledgeConfig,
  _signal: AbortSignal,
) {
  return {
    async query(_q: string, _signal?: AbortSignal): Promise<SearchHit[]> {
      return []
    },
    async close() {},
  }
}
```

---

## 三、五条硬性禁令（红线对照表）

以下做法在 Elysia-AI 中**明令禁止**，Code Review 与 CI 静态检查会直接打回：

| 禁令 | 为什么禁止（大白话原因） | 正确替代写法 |
|---|---|---|
| **1. 禁止传统 `ready` / `dispose` 生命周期事件** | Koishi 时代的 `ready` / `dispose` 无法表达“步骤间依赖顺序”与“半初始化失败回滚”，极易造成热重载后僵尸监听器与内存泄漏。 | 一律使用 `ctx.effect(fn, label)` 或 `async [Service.init]()`，以返回值或 `yield` 登记可逆清理函数。 |
| **2. 禁止异步 Zod 配置校验** | Cordis v4 的 `resolveConfig` 是**严格同步**的；若 `Config` Schema 中使用了异步 `.refine(async ...)` 或 `.transform(async ...)`，框架会直接抛出 `TypeError: Async config validation is not supported`。 | Schema 只做纯同步的结构、范围、格式校验；网络连通性测试、Token 鉴权探测全部放到 `[Service.init]()` 或 `apply()` 的 `ctx.effect` 内执行。 |
| **3. 禁止脱离 `ctx` 泄漏资源或跨 `ctx` 借用挂载** | 直接裸写 `setInterval`、全局 `Map` 缓存、未登记的 WebSocket 连接，卸载插件后它们还在后台空转吃内存；拿插件 A 的 `ctx` 给插件 B 注册监听器，会导致 B 卸载后回调仍被调用。 | 所有定时器、连接、子进程、监听都必须登记到**当前插件自己的 `ctx.effect`** 中；对外暴露注册 API 的服务应利用 Cordis tracker 自动绑定到调用方 `this.ctx`。 |
| **4. 禁止在 `UNLOADING` / `DISPOSED` 清理期注册新 effect** | 插件正在卸载时 Fiber 已进入非活跃态，此时调用 `ctx.effect`、`ctx.on`、`ctx.plugin` 会立即抛出 `CordisError('INACTIVE_EFFECT')`，打断后续清理链路。 | 清理函数只负责“释放、关闭、取消、删除”，绝不在清理回调中触发二次订阅、新建子任务或重连逻辑。 |
| **5. 禁止非可擦除 TS 语法与 CJS/通配符遗留写法** | Node ≥ 24.9 原生 type-stripping 拒绝运行含运行时语义的 TS 语法；纯 ESM 不可做 CJS 模块缓存 hack；Cordis v4 事件总线仅支持精确字符串键。 | 用 `as const` 对象替代 TypeScript 枚举关键字；用静态字段替代装饰器；用精确事件名数组替代星号通配符；详见 [编码规范](./23-errors-logging-and-style.md)。 |

---

## 四、依赖注入语义二值化规范

Koishi 时期存在 `inject: { required: [...], optional: [...] }` 的复杂对象写法，导致插件依赖图边界模糊、半成品服务被误读。Elysia-AI 严格遵循 Cordis v4 的**二值化语义**：一个服务对你来说，要么是**没有就不能活（强依赖）**，要么是**有就锦上添花（可选能力）**。

### 4.1 强依赖：声明在 `inject`

- **写法**：`inject: ['db', 'commands'] as const`（函数式）或 `static readonly inject = ['db', 'commands'] as const`（类式）。
- **语义保证**：
  1. 只要列表里任意一个服务尚未进入 `ACTIVE` 状态，当前插件就乖乖停在 `PENDING`，`apply` 不会执行；
  2. 一旦某个强依赖服务因为配置热更（L1）而重载或卸载，Cordis v4 会自动先按依赖逆序销毁你的插件，等新服务就绪后再以全新 epoch 自动重新挂载你的插件；
  3. 在 `apply` 内部直接访问 `ctx.db`、`ctx.commands` 100% 保证存在且处于就绪态，无需反复判空。

### 4.2 可选能力：显式调用 `ctx.get(key, true)`

- **写法**：不要把可选服务写进 `inject`，直接在需要的地方调用 `ctx.get('webui', true)`。
- **为什么强烈建议第二个参数传 `true`（严格模式）？**
  - `ctx.get('webui', false)`（宽松模式）在目标服务刚构造完成、但 `[Service.init]` 还没跑完（处于 `LOADING`）时就可能把实例交给你，你调用它的方法可能撞上未初始化状态；
  - `ctx.get('webui', true)`（严格模式）只有当服务真正进入 `ACTIVE` 且健康检查通过时才返回实例，否则安全返回 `undefined`。

### 4.3 进阶推荐：用“子插件隔离”优雅响应可选服务动态上线

如果你的插件既想在没有 `webui` 时正常运行，又想在管理员半小时后才开启 `webui` 时**自动把面板挂上去**，最佳工程实践不是手写繁琐的 `internal/service` 监听，而是把 WebUI 扩展拆成一个轻量内部子插件：

```ts
import { definePlugin, type Context } from '@elysia-ai/kernel'

const WebuiPanelAddon = definePlugin({
  name: 'plugin-audit:webui-addon',
  // 子插件把 webui 声明为强依赖：webui 上线自动挂载，webui 下线自动卸载，主插件丝毫不受影响！
  inject: ['webui'] as const,
  apply(ctx: Context) {
    ctx.webui.registerSlot({
      pluginId: 'plugin-audit',
      slotId: 'audit-log',
      targetSlot: 'nav.sidebar',
      title: '审计日志',
      assetHash: 'v1-audit-sidebar',
      kind: 'mcp-app',
      mcpAppId: 'audit-viewer',
    })
  },
})

export default definePlugin({
  name: 'plugin-audit',
  inject: ['runtime'] as const,
  apply(ctx: Context) {
    // 主业务逻辑：不依赖 webui，始终正常运行
    ctx.runtime.middleware(async (_session, next) => next())

    // 挂接可选子插件：零手工状态机，天然可逆热插拔
    ctx.plugin(WebuiPanelAddon)
  },
})
```

---

## 五、核心服务权威登记表（15 个业务服务 + 4 个底座服务）

全仓所有文档、代码、插件清单与权限声明中的服务键，**必须严格以此表为单一真相来源**，禁止私自发明同义词别名（如把 `ctx.commands` 写成 `ctx.cmd` 或把 `ctx.db` 写成 `ctx.database`）。

### 5.1 Cordis v4 内置底座服务（4 个）

| 服务键 | 所属包 | 主要职责 | 典型方法预览 | 详细规范 |
|---|---|---|---|---|
| `ctx.events` | `cordis`（由 `@elysia-ai/kernel` 重导出） | 精确字符串事件总线与五种派发引擎（支持 `Context.filter` 作用域过滤） | `ctx.on()`、`ctx.once()`、`ctx.emit()`、`ctx.parallel()`、`ctx.serial()`、`ctx.bail()`、`ctx.waterfall()` | [事件与管线规范](./21-events-and-pipeline.md) |
| `ctx.logger` | `cordis` + `@elysia-ai/kernel` | 分域结构化日志入口，对接 Pino Exporter 与 1000 条内存环形缓冲及密钥脱敏 | `ctx.logger('scope')`、`logger.info()`、`logger.warn()`、`logger.error()`、`logger.debug()` | [错误、日志与编码规范](./23-errors-logging-and-style.md) |
| `ctx.reflect` | `cordis` | 服务注册、隔离域解析、调用方上下文追踪（Tracker）与访问拦截 | `ctx.get(name, strict)`、`ctx.provide()`、`ctx.isolate()`、`ctx.intercept()` | [子模块总索引](../40-modules/40-index.md) |
| `ctx.registry` | `cordis` | 插件 Fiber 树管理、依赖拓扑调度与 epoch 启停引擎 | `ctx.plugin(plugin, config)`、`ctx.registry.get(plugin)`、`fiber.dispose()` | [全链路生命周期](../10-architecture/13-lifecycle.md) |

### 5.2 Elysia-AI 核心业务服务（15 个）

| # | 服务键 | 所属包 | 主要职责 | 典型方法预览 | 详细规范 |
|---|---|---|---|---|---|
| 1 | `ctx.config` | `@elysia-ai/kernel` | JSONC 配置加载、保注释原子写回、`${secret:*}` / `${env:*}` 内存解析与 L0/L1/L2 变更分级协调 | `getSnapshot()`、`getSecret(name)`、`patch(edits)`、`watch(pointer, fn)` | [配置与密钥管理](./22-config-and-secrets.md) |
| 2 | `ctx.loader` | `@elysia-ai/kernel` | 声明式 `entries` 配置树对账（Reconciler）、分组与 `when` 条件编排、子树精确热重载与崩溃隔离 | `reconcile()`、`enableEntry(id)`、`disableEntry(id)`、`reloadEntry(id)`、`listEntries()` | [子模块总索引](../40-modules/40-index.md) |
| 3 | `ctx.db` | `@elysia-ai/database` | 基于 Kysely 的强类型数据库抽象（SQLite / PostgreSQL）、显式 SQL 迁移引擎与事务边界管理 | `kysely`、`transaction(fn)`、`migrateToLatest()`、`healthCheck()` | [数据库表结构 DDL](../30-data/30-database-schema.md) |
| 4 | `ctx.protocol` | `@elysia-ai/protocol` | 跨平台协议交换层：多平台适配器注册、Bot 实例表、Universal 实体、Methods 元表、Element(h) 富消息 AST 与 Satori 双向联邦 | `registerAdapter()`、`getBot(platform, selfId)`、`listBots()`、`send(target, content)`、`encode()` | [子模块总索引](../40-modules/40-index.md) |
| 5 | `ctx.runtime` | `@elysia-ai/runtime` | Bot 入站消息管线、`InboundSession` 瞬时会话构建、洋葱中间件编排、防自环保护与多 Bot 频道路由 | `middleware(fn, opts)`、`routeChannel(target)`、`dispatchInbound(event)` | [事件与管线规范](./21-events-and-pipeline.md) |
| 6 | `ctx.commands` | `@elysia-ai/runtime` | 统一指令系统（Zod 参数校验、自动生成帮助、子指令树、跨端交互绑定），并与 Agent Tool 双向互转 | `register(spec)`、`resolve(input)`、`execute(session, input)`、`list(filter)` | [子模块总索引](../40-modules/40-index.md) |
| 7 | `ctx.permissions` | `@elysia-ai/runtime` | 两层动态权限引擎（全局身份等级 + 频道/能力点细粒度策略），驱动指令与 Agent 工具统一鉴权 | `check(subject, capability, scope)`、`grant()`、`revoke()`、`registerCapability()` | [子模块总索引](../40-modules/40-index.md) |
| 8 | `ctx.filters` | `@elysia-ai/runtime` | 独立 Filter AST 词法/语法引擎与求值器，与 `InboundSession.prototype[Context.filter]` 焊接实现零侵入作用域过滤 | `parse(expr)`、`compile(ast)`、`evaluate(compiled, session)`、`scope(ctx, expr)` | [事件与管线规范](./21-events-and-pipeline.md) |
| 9 | `ctx.identity` | `@elysia-ai/runtime` | 跨平台统一账号与身份绑定服务（QQ / Telegram / Discord / WebUI 账号映射到同一全局主体） | `resolveAccount(platform, userId)`、`linkPlatform()`、`unlinkPlatform()` | [子模块总索引](../40-modules/40-index.md) |
| 10 | `ctx.i18n` | `@elysia-ai/runtime` | 国际化和本地化文案服务，支持按用户/频道/全局优先级解析语言包与参数插值 | `define(locale, dict)`、`t(key, params, locale?)`、`resolveLocale(session)` | [子模块总索引](../40-modules/40-index.md) |
| 11 | `ctx.scheduler` | `@elysia-ai/runtime` | 持久化与内存混合定时调度器（Cron / 一次性延迟 / 分布式防重），自动绑定 `ctx.effect` 清理 | `cron(expr, fn, opts)`、`after(ms, fn)`、`schedulePersistent(job)`、`cancel(id)` | [子模块总索引](../40-modules/40-index.md) |
| 12 | `ctx.llm` | `@elysia-ai/agent` | 统一大模型网关与 Provider 注册表（OpenAI / Anthropic / Gemini / 本地模型），支持流式输出、Token 计费与熔断降级 | `registerProvider()`、`stream(req, opts)`、`complete(req, opts)`、`listModels()` | [子模块总索引](../40-modules/40-index.md) |
| 13 | `ctx.agent` | `@elysia-ai/agent` | Agent 一等公民内核：10 态 `TurnPhase` 状态机（`TurnMachine`）、Durable Inbox、事件溯源日志、五闸工具管道、三级压缩、四维记忆、Skill、MCP 与子代理 | `submitTurn(input)`、`cancelTurn(turnId)`、`registerTool(tool)`、`resolveApproval()`、`getThread()` | [总体系统架构](../10-architecture/10-system-architecture.md) |
| 14 | `ctx.fusion` | `@elysia-ai/bot-agent` | Bot×Agent 原生双向融合桥：群聊旁听缓冲、防抖合批、Command↔Tool 双向桥接、StreamHub 多端流式投影与跨端交互审批 | `bridgeCommandAsTool()`、`exposeToolAsCommand()`、`attachChannel(config)`、`projectStream()` | [总体系统架构](../10-architecture/10-system-architecture.md) |
| 15 | `ctx.webui` | `@elysia-ai/webui` | 常驻控制平面（基于 Hono），**不强依赖 `ctx.db`**，L1 热重载全程零断连；提供管理控制台、RPC/WS、UI Slot 与 MCP App 承载 | `registerRoute()`、`registerRpc()`、`registerSlot()`、`registerMcpApp()`、`broadcast()` | [总体系统架构](../10-architecture/10-system-architecture.md) |

### 5.3 官方 L6 扩展插件服务键（与核心服务严格分账）

以下 8 个服务键属于官方通用能力仓 `Elysia-Plugins`（`Elysia-Plugins/docs/README.md`）与 B 站直播 Vtuber 套件 `Elysia-Vtuber`（`Elysia-Vtuber/docs/60-vtuber-plugins/60-vtuber-suite-overview.md`），**与上方 4+15 个核心服务严格分账**：它们均为按需启用的 L6 插件，通过标准 `Service` 类与 `declare module '@elysia-ai/kernel'` 扩充注册。**架构单向红线：L0–L5 任意核心包严禁反向依赖或硬引用下述扩展服务键**；上层插件之间的可选联动一律通过 `ctx.get('<key>', true)` 严格探测或子插件隔离接入。

| # | 服务键 | 所属仓库与 L6 包 | 强依赖（`inject`） | 主要职责 | 专属规范 |
|---|---|---|---|---|---|
| 1 | `ctx.memory` | `Elysia-Plugins` · `@elysia-ai/plugin-memory` | `['db']` | 四维长期记忆（`global`/`guild`/`channel`/`user`）、回合后增量提炼、Dream 整合与身份合并重绑 | `Elysia-Plugins/docs/61-plugin-memory.md` |
| 2 | `ctx.mcp` | `Elysia-Plugins` · `@elysia-ai/plugin-mcp` | `['agent']` | MCP `stdio` / `streamable_http` 客户端生命周期与两阶段代际原子工具替换 | `Elysia-Plugins/docs/62-plugin-mcp.md` |
| 3 | `ctx.tts` | `Elysia-Plugins` · `@elysia-ai/plugin-tts` | `['db']` | 多通道语音合成（支持无头 `synthesize()`、出站内容审查与可选 `ctx.audio` 播报及本地 LRU 缓存） | `Elysia-Plugins/docs/65-plugin-tts.md` |
| 4 | `ctx.bililive` | `Elysia-Vtuber` · `@elysia-ai/adapter-bililive` | `['protocol', 'identity', 'db']` | B 站直播 `open` / `hybrid` / `web` 三模协议接入、连击合并、三层防回声与直播领域事件派发 | `Elysia-Vtuber/docs/60-vtuber-plugins/61-adapter-bililive.md` |
| 5 | `ctx.audio` | `Elysia-Vtuber` · `@elysia-ai/plugin-audio` | `['config']` | 托管无状态 `audio-executor` 的 `music` / `voice` 双总线播放、自动闪避（Auto-Ducking）与 30Hz 实时电平流 | `Elysia-Vtuber/docs/60-vtuber-plugins/62-plugin-audio.md` |
| 6 | `ctx.live2d` | `Elysia-Vtuber` · `@elysia-ai/plugin-live2d` | `['config']` | 跨平台 WebGL2 模型渲染中心（`fstat` 限域校验、表情/动作/换装/舞台、WS 限流、30Hz 口型同步与 `/overlay/live2d`） | `Elysia-Vtuber/docs/60-vtuber-plugins/63-plugin-live2d.md` |
| 7 | `ctx.jukebox` | `Elysia-Vtuber` · `@elysia-ai/plugin-jukebox` | `['audio', 'commands', 'permissions', 'identity', 'db']` | 6 音源多平台点歌台、舰长/SC 插队、双重黑名单、空闲歌单轮播与持久化播放队列 | `Elysia-Vtuber/docs/60-vtuber-plugins/64-plugin-jukebox.md` |
| 8 | `ctx.liveStudio` | `Elysia-Vtuber` · `@elysia-ai/plugin-live-studio` | `['runtime', 'db']` | 零 Token 即时规则、高密度弹幕自适应攒批认知（`AdaptiveBatcher`）、OBS 5 路只读叠加层与导播台扩展 | `Elysia-Vtuber/docs/60-vtuber-plugins/66-plugin-live-studio.md` |

---

## 六、`package.json` 的 `"elysia"` 插件清单声明规范

为了让 WebUI 插件市场、静态依赖分析器、权限预审界面与 CLI 在**不执行插件代码的前提下**就能准确识别插件身份，每个 Elysia-AI 插件包都必须在 `package.json` 中提供 `"elysia"` 清单字段。

### 6.1 清单 TypeScript 契约

```ts
export const PluginKind = {
  PLUGIN: 'plugin',
  ADAPTER: 'adapter',
  PROVIDER: 'provider',
  SKILL_PACK: 'skill-pack',
  THEME: 'theme',
} as const

export type PluginKind = (typeof PluginKind)[keyof typeof PluginKind]

export interface ElysiaPluginManifest {
  /** 清单格式版本，当前固定为 1 */
  manifestVersion: 1
  /** 插件类别 */
  kind: PluginKind
  /** 面向人类的展示名称 */
  displayName: string
  /** 简短功能描述（建议 60 字以内） */
  description: string
  /** 分类标签，如 'agent' | 'moderation' | 'adapter' | 'utility' */
  category: string
  /** 兼容的最低框架版本（SemVer 范围） */
  minEngineVersion: string
  /** 静态服务拓扑声明（应与代码中的 provide / inject 保持一致） */
  services?: {
    provide?: readonly string[]
    inject?: readonly string[]
    optional?: readonly string[]
  }
  /** 推荐向管理员申请的权限能力点清单 */
  permissions?: ReadonlyArray<{
    capability: string
    reason: string
    defaultLevel?: 'owner' | 'admin' | 'member' | 'guest'
  }>
  /** 暴露给常驻 WebUI 的扩展点与 MCP App */
  ui?: {
    slots?: ReadonlyArray<{
      slot: string
      id: string
      title: string
      entry: string
    }>
    mcpApps?: ReadonlyArray<{
      id: string
      title: string
      toolName: string
      entry: string
    }>
  }
}
```

### 6.2 `package.json` 完整示例

```json
{
  "name": "@elysia-ai/plugin-github-assistant",
  "version": "1.0.0",
  "type": "module",
  "exports": {
    ".": "./dist/index.js"
  },
  "peerDependencies": {
    "@elysia-ai/kernel": "^0.1.0"
  },
  "elysia": {
    "manifestVersion": 1,
    "kind": "plugin",
    "displayName": "GitHub 研发助手",
    "description": "将 GitHub Issue/PR 查询与审阅能力注册为 Bot 指令和 Agent 工具",
    "category": "developer",
    "minEngineVersion": ">=0.1.0",
    "services": {
      "inject": ["commands", "agent", "fusion"],
      "optional": ["webui"]
    },
    "permissions": [
      {
        "capability": "github.issue.read",
        "reason": "读取关联仓库的 Issue 与 PR 列表",
        "defaultLevel": "member"
      },
      {
        "capability": "github.pr.comment",
        "reason": "以机器人身份在 PR 下发表评审意见",
        "defaultLevel": "admin"
      }
    ],
    "ui": {
      "slots": [
        {
          "slot": "nav.sidebar",
          "id": "github-repos",
          "title": "GitHub 仓库",
          "entry": "./dist/ui/sidebar.js"
        }
      ],
      "mcpApps": [
        {
          "id": "pr-diff-viewer",
          "title": "PR 差异审阅器",
          "toolName": "github_inspect_pr",
          "entry": "./dist/ui/pr-diff-app.html"
        }
      ]
    }
  }
}
```

---

## 七、核心服务与公共 API 设计通则

为确保 15 个核心服务与第三方扩展拥有一致、可预测的开发体验，所有公共 API 必须遵循以下 5 条通则：

### 7.1 返回 `Disposable` 且优先自动挂接 `ctx.effect`

任何“注册型” API（注册中间件、注册指令、注册工具、注册定时任务、注册 UI Slot）都必须：
1. 在内部把清理逻辑自动登记到**调用方的 `ctx.effect`**（这样插件卸载时即使忘了调返回值也会自动清理）；
2. 同时返回一个幂等的 `Disposable`（`() => void` 或 `() => Promise<void>`），支持调用方在插件运行期间提前主动反注册。

```ts
export type Disposable = () => void
export type AsyncDisposableFn = () => void | Promise<void>

// 推荐：调用方既可忽略返回值（随插件自动释放），也可手动提前 dispose()
const dispose = ctx.commands.register(spec)
```

### 7.2 异步操作显式透传 `AbortSignal`

凡是涉及网络请求、LLM 流式生成、子进程执行、长耗时 DB 查询或外部工具调用的异步 API，参数选项对象中**必须**支持 `signal?: AbortSignal`：

```ts
export interface CancellableOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}
```

服务内部应使用 `AbortSignal.any(...)` 将调用方信号、超时信号（`AbortSignal.timeout(ms)`）以及插件卸载信号合并，确保任何一方触发取消时底层请求立刻中止，不浪费 Token 与连接池。

### 7.3 列表查询统一游标分页契约

禁止把不带上限的整表数组直接暴露给上层或 WebUI。所有列表类读取 API 统一采用**不透明游标分页（Keyset / Cursor Pagination）**，避免大表 `OFFSET` 性能塌方与数据变动引起的翻页重复/漏行：

```ts
export interface PageQuery {
  /** 上一页返回的游标；首页不传或传 undefined */
  readonly cursor?: string
  /** 单页条数，服务端应设默认值（如 50）与硬上限（如 200） */
  readonly limit?: number
}

export interface PageResult<T> {
  readonly items: readonly T[]
  /** 还有下一页时为不透明字符串，到达末尾时为 null */
  readonly nextCursor: string | null
}
```

### 7.4 不暴露可变内部状态

服务方法对外返回集合或配置对象时：
- **禁止**把内部维护的 `Map`、`Set` 或数组引用直接 `return` 出去（防止某个插件不小心 `.push()` 或 `.clear()` 污染整个框架状态）；
- 统一返回浅拷贝快照、`ReadonlyArray<T>`、`ReadonlyMap<K, V>` 或冻结的只读配置快照（`Object.freeze`）。

### 7.5 选项对象优于长位置参数

超过 2 个参数的函数，从第 2 或第 3 个参数起统一收敛为一个具名 `options` 对象，避免出现 `send(target, content, true, false, undefined, 3000)` 这类可读性灾难。

---

## 八、插件开发与 Code Review 自查清单

提交新插件或新核心服务前，请逐项核对：

- [ ] 插件导出符合函数式 `definePlugin` 或类式 `Service` 规范，且无任何装饰器与 TypeScript `enum`。
- [ ] `Config` Zod Schema 100% 同步；网络/鉴权探测已移至 `[Service.init]()` 或 `apply()` 的 `ctx.effect`。
- [ ] 所有强依赖均列在 `inject`；所有可选能力均通过 `ctx.get(key, true)` 访问或拆分为独立子插件。
- [ ] 所有定时器、连接、文件句柄、事件监听均挂载在当前插件自身的 `ctx.effect`（或由自动托管的服务 API 创建），卸载后无任何资源残留。
- [ ] 清理回调内不包含任何新注册行为（防止 `INACTIVE_EFFECT`）。
- [ ] 异步 I/O 方法已接受并正确传递 `signal?: AbortSignal`。
- [ ] 列表接口遵循 `{ items, nextCursor }` 游标分页，且未暴露内部可变容器引用。
- [ ] `package.json` 的 `"elysia"` 清单已准确填写服务依赖、推荐权限能力点与 UI 扩展声明。

---

**关联文档**：
- 下一篇：[权威事件登记表与洋葱管线约定](./21-events-and-pipeline.md)
- 配置与热更：[JSONC 配置契约、热更分级与密钥管理](./22-config-and-secrets.md)
- 错误与编码：[统一错误码体系、结构化日志与 TypeScript 编码规范](./23-errors-logging-and-style.md)
