# 21 · 服务与 API 约定

> **一句话**：服务是"出厂即上货架"的资源——构造函数最后一行把自己注册进当前 fiber，插件卸载时自动下架；`ctx` 是唯一入口，读服务必须先声明依赖，写属性必须先声明供给。
> **大白话**：服务是插座，`inject` 是插头声明。没申请的电不能偷用，没装的插座不能硬插。

---

## 1. 什么是服务

一个**服务** = 一个类 + 一个 ctx 上的键 + 一份给使用者的能力面。

```ts
import { Service, type Context } from '@elysia-ai/kernel'

export class ToolsService extends Service {
  static inject = ['systemPrompt', 'events']    // 依赖别的服务
  static Config = ToolsConfig                   // 可被 intercept 覆写的配置面

  constructor(ctx: Context) {
    super(ctx, 'tools')                         // ★ 注册到 ctx.tools
  }

  register(def: ToolDefinition): Disposable { /* ... */ }
}
```

三件事同时发生：

1. `ctx.reflect.provide('tools', this)` —— 上货架；
2. 这个 provide 被包成 effect 挂在**宿主 fiber** 的账本上 —— 宿主卸载自动下架；
3. `static inject` 进入 epoch 计算 —— 依赖换实例，本服务重建。

## 2. 什么时候该做服务

| 做服务 | 不做服务 |
|---|---|
| 提供可被多个插件调用的能力（`ctx.tools`、`ctx.commands`、`ctx.llm`） | 只被自己插件用的内部工具函数 |
| 有生命周期资源（连接池、注册表、订阅） | 无状态纯函数 |
| 需要分层配置（不同 isolate 域不同参数） | 参数极少且固定 |
| 需要被 isolate 隔离（不同 bot 不同数据库） | 天然全局唯一且无状态 |

## 3. Context 类型扩展

### 3.1 declare module 合并

新服务必须在包内做模块增强，使用者才能获得类型：

```ts
declare module '@elysia-ai/kernel' {
  interface Context {
    tools: ToolsService
  }
}

// 可调用服务（既能 ctx.tools(...) 又能 ctx.tools.register(...)）
declare module '@elysia-ai/kernel' {
  interface Context {
    logger: LoggerService & ((name?: string) => Logger)
  }
}
```

**规则**：

- 增强写在**定义服务**的包里，不在使用者包里。
- 同一键只允许一处增强；重复增强会导致 `never` 类型（CI 用类型测试防）。
- 可选服务用可选属性 `database?: DatabaseService`，使用时必须判空。

### 3.2 ctx 上的三种成员

| 成员类型 | 声明方式 | 读 | 写 |
|---|---|---|---|
| **service** | `ctx.set(name, value)` 或 Service 构造 | 需 `inject` 或 `ctx.get()` | 只能在提供它的 fiber 里写 |
| **accessor** | `ctx.reflect.define(name, descriptor)` | 直接读（会运行 getter） | 走 setter |
| **普通属性** | 不推荐 | — | — |

**禁止**直接给 `ctx.foo = ...` 赋值来扩展 API——那会触发 `cannot set property without provide`。用 `ctx.set()`。

## 4. 服务基类的四个能力符号

| 符号 | 作用 | 何时用 |
|---|---|---|
| `[Service.invoke]` | 让服务可调用：`ctx.logger('name')` 同时保留全部方法 | 需要"函数 + 对象"双身份时 |
| `[Service.init]` | 构造后的异步开工仪式，返回值进 effect 账本 | 需要异步初始化（连数据库、拉目录）时 |
| `[Service.check]` | 注册时的验收标准，返回 false 视为未就绪 | 服务依赖外部条件（如平台能力）时 |
| `[Service.metadata]` | 声明可被 `intercept` 覆写的配置面 | 需要分层配置时 |

### 4.1 `[Service.init]`

```ts
export class AgentSessionService extends Service {
  static inject = ['database']

  constructor(ctx: Context) { super(ctx, 'sessions') }

  protected async [Service.init]() {
    await this.ctx.database.migrate('agent_sessions')
    this.ctx.logger('sessions').info('session store ready')
  }
}
```

`init` 抛错 = 服务注册失败 = 宿主 fiber FAILED。**不要把可恢复错误放在 init 里**。

### 4.2 `[Service.metadata]` 与 intercept

```ts
export class LlmService extends Service {
  static Config = z.object({
    provider: z.string().default('anthropic'),
    model: z.string().default('claude-sonnet-5-5'),
    temperature: z.number().min(0).max(2).default(1),
  })
  static [Service.metadata] = { config: LlmService.Config }
}
```

使用方在 `inject` 时可携带配置：

```ts
class MyAgent {
  @Inject('llm', { model: 'claude-haiku-5-5' })
  llm: LlmService
}
```

优先级：**内层 intercept > 外层 intercept > 注入配置**。这让"某个子代理用更便宜的模型"不需要复制服务实现。

## 5. 可调用服务（invoke）

```ts
export class LoggerService extends Service {
  static [Service.invoke] = true

  constructor(ctx: Context) {
    super(ctx, 'logger')
    // 返回的函数体：ctx.logger('name') → 取/建具名 logger
    return createCallable('logger', this, (name?: string) => this.get(name))
  }
}
```

实现细节由底座接管（把原型链焊到 Function.prototype），服务作者只需提供"调用时做什么"。

## 6. isolate：同一个服务键，多个世界

```ts
// bot A 用 DB-A，bot B 用 DB-B
ctx.isolate('database', 'bot-a').plugin(DatabasePlugin, { url: 'sqlite:a.db' })
ctx.isolate('database', 'bot-b').plugin(DatabasePlugin, { url: 'sqlite:b.db' })
```

- `isolate(name)` 不传 label → 每次一个**全新**隔离域（父子互不可见）。
- `isolate(name, label)` 传同一 label → **共享**同一域（同名的两个插件看到同一个服务）。
- 隔离是**单向**的：内层能看到外层的同名服务（除非内层覆盖），外层看不到内层的。

**Elysia-AI 的使用约定**：

| 服务 | 隔离策略 |
|---|---|
| `database` | 每个 bot 组可独立（`isolate('database', groupId)`） |
| `llm` | 默认共享；子代理可用 `isolate('llm', 'cheap')` 指向便宜模型 |
| `tools` | 每个 agent 用 `restrict()` 收窄，不用 isolate |
| `logger` | 不隔离，靠名字归因 |

## 7. 服务 API 的书写规范

### 7.1 方法签名

```ts
// ✔ 好：明确 options 对象、返回 Disposable
register(tool: ToolDefinition, options?: { scope?: Scope; when?: Predicate }): Disposable

// ✘ 坏：布尔参数、返回 void
register(tool: ToolDefinition, global: boolean, condition: Function): void
```

**规则**：

1. 参数超过 2 个 → 用 options 对象。
2. 注册类方法一律返回 `Disposable`（调用即撤销）。
3. 异步方法必须接受 `signal?: AbortSignal`（可取消）。
4. 公开类型用 `readonly`，不暴露内部可变结构。
5. 错误一律抛 `ElysiaError` 子类（见 [24-错误与日志](24-错误与日志.md)），不返回 `null` 表示失败。

### 7.2 命名

| 前缀 | 语义 | 例 |
|---|---|---|
| `get*` | 同步查询，找不到返回 undefined | `getByName()` |
| `list*` | 返回数组 | `listModels()` |
| `resolve*` | 查询 + 补全/校验，找不到抛错 | `resolveAccount()` |
| `create*` / `register*` | 产生新实体，返回句柄/Disposable | `registerTool()` |
| `update*` / `set*` | 修改已有 | `updateConfig()` |
| `remove*` / `dispose*` | 删除 | `removeBinding()` |
| `on*` | 事件订阅 | `onMessage()` |

### 7.3 文档块

每个公开方法必须有 TSDoc，至少含：一句话、参数说明、抛错条件、示例。

```ts
/**
 * 注册一个工具到当前作用域。
 * @param def 工具定义；`def.schema` 用于生成模型可见的 JSON Schema
 * @param options.scope 注册作用域；默认全局
 * @returns 撤销函数，调用后工具立即从所有 agent 的工具面消失
 * @throws {ElysiaError} `TOOL_DUPLICATE` 同名工具已存在于同一作用域
 */
register(def: ToolDefinition, options?: RegisterOptions): Disposable
```

## 8. 事件式 API vs 服务式 API

| 需求 | 服务 | 事件 |
|---|---|---|
| 需要返回值 | ✔ | 用 `waterfall` 可返回 |
| 需要"谁都能参与改写" | — | ✔ |
| 一次性调用、有明确接收者 | ✔ | — |
| 广播通知 | — | ✔ |
| 需要否决/拦截执行链 | 事件（waterfall） | ✔ |

**经验法则**：**"做一件事"用服务，"发生一件事"用事件**。

## 9. 插件对外 API 面的最小化

包的 `index.ts` 只能导出：

1. 插件本身（`apply` / 类 / 对象）；
2. `Config` schema 与推导类型；
3. 该包**承诺**给其他插件用的服务类与类型；
4. 必须给使用者的事件名常量。

**不许导出**：内部工具函数、私有类型、实现类（除非设计为可继承）。

`exports` 里 `"./internal/*": null` 是第二道闸（见 [12-仓库与文件结构](../10-架构/12-仓库与文件结构.md) §3.1）。

## 10. 版本与兼容

- 服务的方法只增不减：删方法 = major。
- 参数对象加可选字段 = minor；加必填字段 = major。
- 事件名一旦发布不改名：新增事件、废弃旧事件（`internal/deprecated` 日志警告一个 minor 周期）。

## 11. 反模式

1. ❌ 服务方法返回 `void` 且不返回撤销句柄（注册类）。
2. ❌ 在服务里 `ctx.on(...)` 却不经 effect（底座已包，但要确认不是裸 emitter）。
3. ❌ 用 `ctx.get('database')!` 绕过 inject（类型上合法，语义上逃逸响应式）。
4. ❌ 在服务构造函数里做异步 I/O（用 `[Service.init]`）。
5. ❌ 服务之间互相 `new`（会绕过 fiber 与 effect 账本）。
6. ❌ 把 `DatabaseService` 的具体驱动类型暴露进公开签名。

## 12. 未决事项

- 是否需要"服务清单自动生成"（`elysia doctor --services` 输出 API 面），待 observability 定稿。
- isolate 的 label 是否需要全局注册表防拼写错误（`'bot-a'` vs `'bota'`），暂定靠常量文件约定。
