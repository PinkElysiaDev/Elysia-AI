# 400 · kernel（底座唯一入口）

> **一句话**：kernel 把内嵌的 cordis v4 收成一个 import 面，并在上面补 Elysia-AI 自己的原语——错误基类、可逆副作用便捷封装、定时器、等待器、类型辅助；除它以外，全仓没有任何文件可以直接 `import '@elysia-ai/cordis*'`。
> **大白话**：kernel 是整栋楼的**配电箱**。所有插件都从这一个箱子里取电（Context、Service、事件、日志），箱子背后接的是 vendor 那台发电机；哪天要换发电机，只改箱子里的接线，屋里所有插座都不用动。

---

## 1. 一句话职责

**职责**：提供 `@elysia-ai/kernel` 这一个包，作为底座（`vendor/cordis/**`）与全部业务代码之间**唯一的、不可绕过的**中间层。

**它做什么**：

| 做 | 说明 |
|---|---|
| re-export 底座 | `Context` / `Service` / `Fiber` / `Registry` / `EventsService` / `Logger` / `Schema` / `Disposable` / `Effect` / `Inject` |
| 提供 Elysia 错误体系 | `ElysiaError` 基类 + 类型化的错误码表 + 各包按域扩展错误码 |
| 提供便捷原语 | `ctx.effect()`、`ctx.setTimeout()`、`ctx.setInterval()`、`ctx.sleep()`、`ctx.until()`、`ctx.throttle()`、`ctx.debounce()`、`ctx.effects()` |
| 定门规 | "读需 inject、写需 provide"在类型层与运行期双重把关 |
| 类型辅助 | `defineConfig()`、`Context` 模块增强约定、`Plugin` 类型归一 |

**它明确不做什么**：

| 不做 | 归谁 |
|---|---|
| 读配置文件、解析 entry 树 | [401-loader](401-loader.md) |
| 校验/写入 `elysia.json`、版本与回滚 | [402-config](402-config.md) |
| 监听文件、决定重载粒度 | [403-hmr](403-hmr.md) |
| 任何业务语义（消息、指令、agent、工具） | 上层各域 |
| 日志落盘、指标、审计写库 | [450-可观测性](../ops/450-可观测性.md)（kernel 只保留底座内置的环形缓冲） |
| 进程启停、退出码 | [452-守护进程](../ops/452-守护进程.md) |

> kernel 不是"框架的工具箱"。凡是**只有一个域会用**的东西，放那个域自己的包里；只有"所有域都会用、且必须与底座绑定"的东西才进 kernel。这条判断标准决定了 kernel 永远保持在一个可通读的体量。

---

## 2. 架构位置与依赖

### 2.1 位置

kernel 在 [总体架构](../../10-架构/10-总体架构.md) 的 L1 组装层的最底部：它上面是 loader / config / hmr / observability，再上面是 L2 契约层、L3 runtime、L4 agent。它是**唯一允许向下摸到 L0** 的包。

```
        L2  protocol · database · llm
                    │
        L1  loader · config · hmr · observability
                    │  （全部只认 kernel）
              ┌─────▼─────┐
              │  kernel   │  ← 全仓唯一 import 面
              └─────┬─────┘
                    │  （只有它可以 import vendor）
        ┌───────────▼────────────┐
        │ vendor/cordis（7 个包） │
        │ @elysia-ai/cordis*     │
        └────────────────────────┘
```

### 2.2 依赖白名单

| 方向 | 允许 | 禁止 |
|---|---|---|
| kernel → vendor | `@elysia-ai/cordis`、`@elysia-ai/cordis-timer`、`@elysia-ai/cordis-logger-console` | 其余 vendor 包（loader/include/hmr/group 由 `packages/loader`、`packages/hmr` 通过 kernel 暴露的次级入口使用） |
| kernel → shared | `@elysia-ai/shared` 的类型与常量 | shared 反向依赖 kernel |
| 任意包 → kernel | ✔ 唯一合法方向 | 任意包 → vendor（见下） |
| kernel → 上层任何包 | ✘ | 循环依赖 |

### 2.3 三道闸门（同一规则，三种强制手段）

| 闸门 | 位置 | 行为 |
|---|---|---|
| ESLint `no-restricted-imports` | 根 `eslint.config.js` | 除 `packages/kernel/**` 外，任何文件出现 `@elysia-ai/cordis` 前缀 → **error** |
| `package.json` | 每个业务包 | 不声明对 vendor 的依赖（`pnpm` 装不上，物理上摸不到） |
| CI 脚本 | `scripts/check-vendor-imports.mjs` | 全仓 grep + 白名单比对，任何越界直接失败 |

**为什么三道**：lint 能被 `// eslint-disable` 绕过；依赖声明能被 `pnpm add` 绕过；CI 是最后一道，跑在干净 checkout 上、不可本地关闭。

### 2.4 二次入口（kernel 对 vendor 能力的受控再暴露）

kernel 不止 `index.ts` 一个入口，还提供四个**语义化**子入口，把 vendor 的周边包按用途包起来，避免业务代码直接面对 `cordis-loader` 这种名字：

| 子入口 | 内容 | 谁用 |
|---|---|---|
| `@elysia-ai/kernel` | 核心：Context / Service / Fiber / 事件 / 日志 / 错误 / 原语 | 所有包与插件 |
| `@elysia-ai/kernel/loader` | `EntryTree`、`EntryGroup`、`Entry`、`resolve()` 等树原语 | 仅 `packages/loader`、`packages/hmr` |
| `@elysia-ai/kernel/include` | 文件支撑树与原子写原语 | 仅 `packages/config` |
| `@elysia-ai/kernel/hmr` | 三阶段部分重载原语 | 仅 `packages/hmr` |

子入口在 `package.json` 的 `exports` 里逐个列出，`./internal/*` 置 `null`；ESLint 再按"包 → 允许的子入口"做白名单（例如 `plugins/*` 只允许根入口）。

---

## 3. 对外 API

### 3.1 底座 re-export（根入口）

```ts
// packages/kernel/src/index.ts —— 只做聚合，不写实现
export {
  Context,
  Fiber,
  FiberState,
  Service,
  Registry,
  EventsService,
  Logger,
  Inject,
} from '@elysia-ai/cordis'

export type {
  Disposable,
  Effect,
  SyncEffect,
  AsyncEffect,
  Plugin,
  InjectOptions,
  Listener,
} from '@elysia-ai/cordis'

// Standard Schema V1：只导出类型，不导出任何校验库
export type { StandardSchemaV1, StandardResult } from '@standard-schema/spec'

export { ElysiaError, KernelError, isElysiaError } from './error.ts'
export { defineConfig, type ConfigMeta, type ReloadLevel } from './config.ts'
export { installPrimitives } from './primitives.ts'
export type { EffectNode, UntilOptions, LogLevel, LogMessage } from './types.ts'
```

**约定**：kernel 的 `index.ts` 里**不允许出现业务逻辑**，只允许 `export ... from`、类型定义、以及不超过 20 行的纯工具。

### 3.2 错误体系（与 [24-错误与日志](../../20-约定/24-错误与日志.md) 同一套类）

kernel 提供基类与**错误码类型层**；各域按 [24-错误与日志](../../20-约定/24-错误与日志.md) §1.1 定义子类（`ConfigError` / `PluginError` / `AdapterError` / `SessionError` / `ToolError` / `LlmError` / `SandboxError` / `WebuiError`）。字段与 24 完全一致，不另立一套：

```ts
export interface ElysiaErrorOptions {
  details?: Record<string, unknown>
  /** 明确回答"重试有没有意义"，默认 false */
  retryable?: boolean
  /** i18n key，不是自然语言；没有则用户看到通用文案 */
  userMessage?: string
  cause?: unknown
  /** JSON Pointer，指向出错的配置位置（如 `/plugins/fs-tools/config/root`） */
  pointer?: string
}

export class ElysiaError extends Error {
  readonly code: string
  readonly details?: Record<string, unknown>
  readonly retryable: boolean
  readonly userMessage?: string
  readonly pointer?: string

  constructor(code: string, options?: ElysiaErrorOptions)

  /** 结构化序列化：日志、RPC、审计统一走它，禁止直接 JSON.stringify(err) */
  toJSON(): ElysiaErrorJson

  /** 把任意 unknown 收敛成 ElysiaError；非错误对象包成 fallback 码 */
  static from(err: unknown, fallback: string): ElysiaError
}

export interface ElysiaErrorJson {
  name: string
  code: string
  message: string
  details?: Record<string, unknown>
  retryable: boolean
  userMessage?: string
  pointer?: string
  cause?: ElysiaErrorJson | string
}

export function isElysiaError(err: unknown): err is ElysiaError
```

**类型层**（不改变运行时行为，只是让 `code` 与 `details` 对齐）：

```ts
/** 各包通过 declare module 往这张表里加自己的码；它是「已知码 → details 形状」的字典 */
export interface ElysiaErrorMap {
  // KERNEL_* 是本包新增的码，需按 24 §1.3 的规矩登记进那张表
  KERNEL_EFFECT_INVALID: { fiber: string; got: string }
  KERNEL_INACTIVE_EFFECT: { fiber: string }
  KERNEL_DISPOSED_CONTEXT: { fiber: string; operation: string }
  KERNEL_SERVICE_DUPLICATE: { name: string; owner: string }
  KERNEL_UNINJECTED_READ: { name: string; plugin: string }
  KERNEL_UNTIL_TIMEOUT: { target: string; waitedMs: number }
  KERNEL_FORBIDDEN_INTERNAL: { event: string }

  // 已由 24 §1.3 登记、kernel 只是产出方的码
  PLUGIN_CYCLE: { chain: string[] }
  PLUGIN_APPLY_FAILED: { fiber: string; plugin: string }
}

export type KnownErrorCode = keyof ElysiaErrorMap
```

**命名规矩**（照 24 §1.2）：`<域>_<原因>`，大写下划线。kernel 的域前缀是 `KERNEL`；凡是 24 已经登记过的概念（依赖环 `PLUGIN_CYCLE`、apply 失败 `PLUGIN_APPLY_FAILED`），**一律复用已有码，不许另造一个 `KERNEL_CIRCULAR_INJECT`**。

**为什么这里既有 `string` 又有 `KnownErrorCode`**：`ElysiaError.code` 必须是 `string`——它要能承载第三方插件自定义的码，闭成联合类型会让插件无法扩展。类型层的价值在**消费侧**：`switch (err.code)` 命中已登记的码时，`err.details` 会被收窄成对应形状；写测试与 WebUI 错误映射都靠它。

### 3.3 Context 增强（kernel 自己声明的部分）

```ts
declare module '@elysia-ai/kernel' {
  interface Context {
    // ---- 可逆副作用 ----
    /** 登记一个 effect；返回值可调用（提前撤销）也可 await（拿到撤销函数） */
    effect<T>(effect: Effect<T> | (() => Effect<T>), options?: { label?: string }): Disposable & Promise<Disposable>

    /** 当前 fiber 的 effect 树快照（只读，供 WebUI / `elysia doctor` 展示） */
    effects(): readonly EffectNode[]

    // ---- 定时器（等价于 ctx.effect(() => { const t = setTimeout(...); return () => clearTimeout(t) })）----
    setTimeout(callback: () => void, delay: number): Disposable
    setInterval(callback: () => void, delay: number): Disposable
    sleep(ms: number, signal?: AbortSignal): Promise<void>

    // ---- 节流 / 防抖（返回的函数带 dispose）----
    throttle<F extends (...args: any[]) => any>(fn: F, wait: number, options?: { leading?: boolean; trailing?: boolean }): F & Disposable
    debounce<F extends (...args: any[]) => any>(fn: F, wait: number): F & Disposable

    // ---- 等待器 ----
    /** 等某个服务可用，或某个 fiber 进入 ACTIVE */
    until(target: string | Fiber, options?: UntilOptions): Promise<void>

    // ---- 门规（底座的 reflect 面，此处只列语义）----
    get<K extends keyof Context>(name: K): Context[K] | undefined
    set<K extends string, V>(name: K, value: V): void
    provide<K extends string, V>(name: K, value: V, check?: (value: V) => boolean): void

    isolate(name: string, label?: string): Context
    intercept(name: string, config: object): Context
    plugin(plugin: Plugin, config?: unknown): Fiber
  }
}
```

关键语义：

| API | 语义 | 常见误用 |
|---|---|---|
| `ctx.effect(fn)` | 现在执行 `fn`，把它返回的清理器挂到**当前 fiber** 账上；fiber 卸载时逆序撤销 | 用它包同步纯计算（没有清理需求，白记一笔账） |
| `ctx.effects()` | 返回只读快照，不是活对象 | 拿它去"手动撤销某个 effect"（撤销走返回值） |
| `ctx.until('database')` | 等到 `database` 在**当前隔离域视图**里可用；超时抛 `KERNEL_UNTIL_TIMEOUT` | 用它替代 `inject`（这是给"非插件上下文"，比如 CLI 脚本、测试夹具用的） |
| `ctx.setTimeout` | 返回 `Disposable`，fiber 卸载自动清 | 在 `ctx.setTimeout` 外层再套 `ctx.effect`（重复记账） |
| `ctx.sleep(ms, signal)` | 可中断的延时；`signal` 中止时抛 `AbortError` | 在 `apply` 顶部 `await ctx.sleep(...)` 阻塞激活 |
| `ctx.throttle` / `ctx.debounce` | 返回的函数**同时**是 `Disposable`；fiber 卸载自动清掉挂起调用 | 把返回值解构掉（`const { ... } = fn` 会丢掉 dispose 能力） |

### 3.4 `defineConfig` 与 `ReloadLevel`

字段元数据的**主渠道是 zod 的 `.meta()`**（与 [14-生命周期](../../10-架构/14-生命周期.md) §3.2、[23-配置约定](../../20-约定/23-配置约定.md) §7 一致）：

```ts
const Config = z.object({
  template: z.string().default('你好').meta({ reloadLevel: 'L0' }),
  token: z.string().meta({ reloadLevel: 'L1', secret: true }),
})
```

kernel 只负责**定义这些键的类型**，并提供 `defineConfig` 给"用的不是 zod"的插件兜底：

```ts
export type ReloadLevel = 'L0' | 'L1' | 'L2' | 'L3'

export interface ConfigMeta {
  /** 该字段变更后的生效等级；缺省视为 L1（最保守的非重启选择） */
  reloadLevel?: ReloadLevel
  /** 该字段是密钥：写入时脱敏、读取时从 credentials.json 合并 */
  secret?: boolean
  /** WebUI 表单提示；不参与校验 */
  ui?: { label?: string; group?: string; hidden?: boolean }
}

/**
 * 无 meta 能力的 schema（valibot / arktype / 手写 Standard Schema）用它补元数据。
 * zod 插件不需要它——直接写 .meta()。
 */
export function defineConfig<T extends StandardSchemaV1>(
  schema: T,
  meta?: Record<string, ConfigMeta>,
): T
```

`defineConfig` **不做校验**，校验永远由底座在 `internal/config` 阶段执行。它解决的问题只是"元数据往哪放"；两种写法最终都汇进 402 的同一张字段元数据表，`elysia.schema.json` 与 WebUI 表单都从那张表读。

**为什么不对两种写法都强制统一**：`.meta()` 与字段定义写在一起，不会漂移；`defineConfig` 的集中表更适合从别处移植过来的 schema。强行二选一，成本大于收益——代价是 kernel 要保证两条路产出**完全等价**的元数据。

---

## 4. 数据结构

### 4.1 `FiberState` 六态

```ts
export const enum FiberState {
  PENDING = 0,    // 依赖未满足，从未激活
  LOADING = 1,    // 正在执行插件函数（含 await）
  ACTIVE = 2,     // 插件函数执行完毕，effect 全部登记
  FAILED = 3,     // 插件函数抛错 / 配置校验失败
  DISPOSED = 4,   // 永久死亡，uid 置空
  UNLOADING = 5,  // 正在逆序回滚 effect
}
```

状态是**推导**出来的，不是随便赋值的：`uid === null` → DISPOSED；`_error` 非空 → FAILED；`epoch` 有效 → ACTIVE；否则 PENDING。LOADING / UNLOADING 是流水线运行期间的过渡态。

### 4.2 `Fiber` 字段

| 字段 | 类型 | 含义 |
|---|---|---|
| `uid` | `number \| null` | 工牌号；`null` 表示已 DISPOSED |
| `name` | `string` | 插件名（配置覆盖、日志归因、isolate 分组的目标） |
| `config` | `unknown` | 已通过 schema 校验并被 intercept 合并后的配置 |
| `inject` | `Record<string, unknown>` | 依赖表；参与 epoch 计算 |
| `epoch` | `string` | 依赖指纹 = 重启次数 + 每个依赖的实例号；变了就重载 |
| `disposables` | `Disposable[]` | 逆序回滚账本 |
| `parent` | `Fiber \| null` | 父 fiber；父卸载 → 子级联卸载 |
| `ctx` | `Context` | 本 fiber 专属 ctx（影子原型链的根） |

### 4.3 `Effect` 五形态

| # | 形态 | 写法 | 语义 |
|---|---|---|---|
| ① | 清理函数 | `return () => cleanup()` | 现在就把"退货单"交出来 |
| ② | 同步生成器 | `function* () { yield d1; yield d2 }` | 边干活边分期登记 |
| ③ | Promise | `return promise.then(() => cleanup)` | 忙完再交 |
| ④ | 异步生成器 | `async function* () { yield d1; ... }` | 异步分期登记；每轮前检查 epoch，过期即停 |
| ⑤ | 空值 | `return` / `return undefined` | 无副作用 |

**回滚规则**（四条硬规矩）：

1. **逆序**：按登记顺序倒着执行（登记 `[d1, d2, d3]`，回滚 `d3 → d2 → d1`）。
2. **串行**：清理函数若返回 Promise，串成链 `await`，不许 fire-and-forget。
3. **隔离**：单个清理抛错只记日志，不打断其余清理；最终以 `AggregateError` 上报。
4. **过期不续账**：异步生成器每轮循环前比对 epoch，变了就停止推进，已 yield 的照常回滚。

**合法 effect 的判定**（与底座一致）：函数 → ①；有 `Symbol.iterator` → ②；thenable → ③；有 `Symbol.asyncIterator` → ④；`null`/`undefined` → ⑤；其它 → 抛 `TypeError('Invalid effect')`，kernel 侧包成 `KERNEL_INVALID_EFFECT`。

### 4.4 `Service` 四个能力符号

| 符号 | 作用 | 何时用 |
|---|---|---|
| `[Service.invoke]` | 让服务可调用（`ctx.logger('name')` 同时保留全部方法） | 需要"函数 + 对象"双身份 |
| `[Service.init]` | 构造后的异步开工仪式；返回的清理器进账本 | 连数据库、拉目录、预热缓存 |
| `[Service.check]` | 注册时的验收标准，返回 `false` 视为未就绪 | 依赖外部条件（平台能力、许可证） |
| `[Service.metadata]` | 声明可被 `intercept` 覆写的配置面 | 分层配置（子代理用便宜模型） |

`Service` 构造函数最后一句必须是 `super(ctx, '<name>')`——**构造即 provide**，provide 本身是一条 effect，宿主 fiber 卸载自动下架。服务之间禁止互相 `new`（会绕过 fiber 与账本）。

### 4.5 `EffectNode`（自省结构）

```ts
export interface EffectNode {
  readonly label: string                       // 默认取调用栈里的函数名，可被 options.label 覆盖
  readonly seq: number                         // 登记序号，回滚时倒序
  readonly state: 'pending' | 'settled' | 'disposed' | 'failed'
  readonly children: readonly EffectNode[]     // 用 ctx.effect 嵌套出来的子树
}

export interface UntilOptions {
  /** 0 表示不超时；默认 0 */
  timeout?: number
  /** 中止等待；中止时 reject AbortError（不算错误，调用方自行处理） */
  signal?: AbortSignal
}
```

### 4.6 `LogMessage`

```ts
export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal'

export interface LogMessage {
  sn: number                 // 全局递增序号
  ts: number                 // Unix 毫秒
  name: string               // logger 名，默认取调用方插件名（kebab-case）
  level: LogLevel
  args: unknown[]
  fiber?: WeakRef<Fiber>     // 能追溯到是哪个插件实例打的
  traceId?: string           // 关联一次请求/一次 turn（由 observability 注入）
}
```

`ctx.logger` 是 callable 服务：`ctx.logger.info(...)` 直接用；`ctx.logger('sessions')` 取具名实例。默认 exporter 只往**环形缓冲**（默认 1000 条）写，控制台输出由 `@elysia-ai/cordis-logger-console` 或 observability 注册的 exporter 负责——这样"框架报错时还没有 logger"的鸡生蛋问题不存在。

---

## 5. 生命周期

### 5.1 进程级三段

| 段 | 触发者 | 发生什么 |
|---|---|---|
| 建立 | `packages/loader` 的 P2 阶段 | `new Context()` 建根 ctx → 根 fiber 直接 ACTIVE（覆盖旧版 `ready` 语义） |
| 运行 | 各 fiber 自行加载/卸载 | kernel 只提供原语，不感知业务 |
| 收束 | 守护进程 / 信号处理（[14-生命周期](../../10-架构/14-生命周期.md) §5） | 根 fiber `dispose()` → effect 逆序回滚 → 最后发 `internal/dispose`（兜底通知，不是清理入口） |

### 5.2 fiber 状态迁移（谁触发 → 进入什么状态 → 做什么）

| 从 | 触发 | 到 | 做什么 |
|---|---|---|---|
| （无） | 父 ctx `plugin()` | PENDING | 发工牌、派生 ctx、算 inject、作为 effect 挂到父账上 |
| PENDING | 依赖全部就绪 | LOADING | 校验配置（`internal/config`）→ 执行插件函数 |
| PENDING | 依赖永不出现 | PENDING | 静默等待，不报错、不阻塞邻居；`elysia doctor` 会列出来 |
| LOADING | 插件函数正常返回 | ACTIVE | 所有 effect 已登记；跨 ACTIVE 边界 → 通知依赖方重算 epoch |
| LOADING | 插件函数抛错 / 校验失败 | FAILED | 记录 `_error`，广播 `internal/status`；**不自动重试** |
| LOADING | 执行期间被 dispose | UNLOADING | 回滚已登记的部分 |
| ACTIVE | 依赖换实例（epoch 变）/ `update()` | UNLOADING | 逆序回滚全部 effect |
| ACTIVE | 父 fiber 卸载 | UNLOADING | 同上（级联） |
| UNLOADING | 回滚完成且仍有新 epoch | LOADING | 直接重建，不再经过 PENDING |
| UNLOADING | 回滚完成且无新 epoch | DISPOSED | `uid = null`，ctx 永久失效 |
| FAILED | `fiber.update(newConfig)` | LOADING | 这是**唯一**的复活通道 |
| FAILED | `dispose()` | DISPOSED | — |
| 任意 | `dispose()` | UNLOADING → DISPOSED | — |

**惯性锁**：同一 fiber 同时只允许一条加载/卸载流水线。流水线运行期间的 epoch 变化不打断它，而是被记下来，结束时对比新旧 epoch 决定"再跑一轮"还是"收敛"。所以连发三次 `update()`，只有最后一次真正生效。

### 5.3 effect 记账的三条时间线

**注册**：

```
apply(ctx)
  ├─ ctx.on(...)          → 登记"注销监听"
  ├─ ctx.setInterval(...) → 登记"clearInterval"
  ├─ ctx.plugin(child)    → 登记"卸载子 fiber"（挂父账）
  └─ ctx.effect(async function* () {
        const conn = await connect()   // 异步初始化
        yield () => conn.close()       // 登记清理
     })
```

**卸载（正常路径）**：

```
dispose(fiber)
  → 状态置 UNLOADING，广播 internal/status
  → 先把 disposables 整个 splice 出来（幂等：再调用为空转）
  → 逆序逐条执行；返回 Promise 的串行 await
  → 每完成一条，通知它用到的供应商"我不用你了"（release）
  → 全部完成 → uid = null → DISPOSED
```

**依赖序销毁（拆房子先拆里屋）**：供应商卸载前先 `while (dependents.length) await`，等所有依赖方清完再关自己。效果是拆除波从叶子（纯消费者）向根（供应商）传播；同层互不依赖的并行清理。这条保证了"消费者在清理阶段还能打最后一条日志"。

### 5.4 已死 ctx 的行为

`dispose()` 之后 `uid = null`，任何在它上面产生 effect 的尝试都抛 `KERNEL_INACTIVE_EFFECT`。**不静默忽略**——静默忽略会让"卸载后还在注册监听器"的 bug 藏起来。异步回调里持有旧 ctx 时，先 `ctx.effects()` 或 `fiber.state` 判活，或直接用 `ctx.until` 的 `signal` 中断。

---

## 6. 配置项

### 6.1 一个特殊约束：kernel 先于配置

kernel 在**读 `elysia.json` 之前**就必须能工作（S2 阶段配置错了要报错，报错要用 logger）。所以 kernel 的参数**不放在 `elysia.json` 里**，而是走两级：

| 级 | 来源 | 何时生效 | 用途 |
|---|---|---|---|
| 引导级 | 环境变量 `ELYSIA_KERNEL_*` | 进程启动即读 | 决定 logger 初始化形态、门规严格度 |
| 运行级 | `elysia.json` → `workspace.logLevel` | 配置加载完成后覆盖 | 只覆盖日志级别这一个字段 |

`workspace.logLevel` 是 [23-配置约定](../../20-约定/23-配置约定.md) §3 里已有的字段，kernel 不新增顶层段。

```bash
# 引导级环境变量（全部可选，前缀 ELYSIA_KERNEL_）
ELYSIA_KERNEL_LOG_LEVEL=info
ELYSIA_KERNEL_LOG_FORMAT=pretty       # pretty | json
ELYSIA_KERNEL_LOG_BUFFER=1000
ELYSIA_KERNEL_STRICT_GATES=true
ELYSIA_KERNEL_TRACE_OUTER_STACK=true
```

```json
{
  "workspace": {
    "dataDir": "./data",
    "logLevel": "info"
  }
}
```

| 参数 | 类型 | 默认值 | 运行期可否改 | 说明 |
|---|---|---|---|---|
| `ELYSIA_KERNEL_LOG_LEVEL` / `workspace.logLevel` | `trace\|debug\|info\|warn\|error\|fatal` | `"info"` | ✔ L0 | 全局默认级别；exporter 可按名字覆写 |
| `ELYSIA_KERNEL_LOG_FORMAT` | `pretty\|json` | `"pretty"`（TTY）/ `"json"`（非 TTY） | ✘（L2） | 控制台渲染格式 |
| `ELYSIA_KERNEL_LOG_BUFFER` | `integer` | `1000` | ✘（L2） | 环形缓冲容量；WebUI 日志回放读它 |
| `ELYSIA_KERNEL_STRICT_GATES` | `boolean` | `true` | ✘（L2） | 未注入读服务时抛 `KERNEL_UNINJECTED_READ` |
| `ELYSIA_KERNEL_TRACE_OUTER_STACK` | `boolean` | `true` | ✘（L2） | 捕获 effect 登记现场调用栈 |

**为什么这些不进配置文件**：它们决定"框架怎么报告问题"。如果配置文件本身坏了，配置里的日志级别就读不到——那正是最需要日志的时刻。引导级参数只能来自进程环境，这是唯一可靠的位置。

**为什么 `STRICT_GATES` 允许关**：测试夹具与一次性脚本需要"随便读一下"。默认 `true`，关闭时启动日志必打一条 `warn`——让"我关过它"留下痕迹。

---

## 7. 事件与扩展点

### 7.1 五种派发模式（必须按语义选，不能随手用 `emit`）

| 方法 | 同步性 | 返回值 | 失败行为 | 典型用途 |
|---|---|---|---|---|
| `ctx.emit(name, ...)` | 同步 | `void` | 监听器抛错**直接向上抛** | 纯通知（`message/created`） |
| `ctx.parallel(name, ...)` | 异步并发 | `void` | 聚合为 `AggregateError` | 多个独立观察者（审计、统计） |
| `ctx.serial(name, ...)` | 异步串行 | 首个"中止"结果短路 | 首个 reject 直接抛 | 有序钩子（启动检查链） |
| `ctx.bail(name, ...)` | 同步串行 | 首个非 `null/false/undefined` 值短路 | 抛错直接抛 | 否决式判定（"要不要处理"） |
| `ctx.waterfall(name, ...args, next)` | 洋葱 | 由最外层决定 | 支持异步 | 改写/拦截（工具五闸、配置解析） |

**选择口诀**：**通知用 `emit`，观察用 `parallel`，次序用 `serial`，否决用 `bail`，改写用 `waterfall`。**

`waterfall` 的硬规矩：`next()` 只能调一次（重复调用直接抛）；不调 `next()` 等于截断，后面的监听器看不到事件；这是所有"可拦截"语义的地基，所以监听器里**不许**把 `next` 存起来延后调用。

### 7.2 `internal/*` 事件族与业务可见性

v4 的 `internal/*` 是框架自己的神经信号，共 10 个。**业务代码只允许监听其中 3 个**，其余由 kernel 用 lint 规则禁止：

| 事件 | 载荷 | 业务可否监听 | 理由 |
|---|---|---|---|
| `internal/plugin(fiber)` | fiber | ✔ 只读 | 做插件清单、面板状态、测试断言 |
| `internal/status(fiber, old)` | 状态变化 | ✔ 只读 | 观测"某插件为何没起来"（对外镜像为 `plugin/status`） |
| `internal/service(name, value)` | 服务值变化 | ✔ 只读 | 观测服务供给变化（注意 isolate 过滤） |
| `internal/config(fiber, next)` | 原始配置 + next | ✘ | 配置校验的唯一入口，改它等于绕开 schema |
| `internal/commit(fiber, cfg)` | 原始配置 | ✘ | 持久化钩子，归 402/401 |
| `internal/update(cfg, next)` | 已解析配置 + 重启函数 | ✘ | 重载决策归 403，业务插手会产生"隐形重启" |
| `internal/get(ctx, name, err, next)` | 属性读取 | ✘ | 性能热点 + 门规执行点 |
| `internal/set(ctx, name, value, err, next)` | 属性写入 | ✘ | 同上 |
| `internal/listener(name, fn, opts)` | 监听器注册 | ✘ | 全局监听器表，改它等于改事件系统 |
| `internal/dispatch(mode, name, args, thisArg)` | 任意派发 | ✘ | 调试探针；业务监听会让所有事件多一层开销 |

规则落地方式：kernel 导出一个 `FORBIDDEN_INTERNAL_EVENTS` 常量，ESLint 用 `no-restricted-syntax` 检查 `ctx.on('internal/...')` 的字面量参数；运行期再在 `ctx.on` 的包装里做一次判断（`packages/kernel/src/events-guard.ts`），命中即抛 `KERNEL_FORBIDDEN_INTERNAL`。

### 7.3 `internal/dispose` 的定位

v4 已删除 v3 的 `ready` / `dispose` 生命周期事件——**清理只有一个正确写法：`ctx.effect()` 返回撤销函数**（见 [14-生命周期](../../10-架构/14-生命周期.md) §8 的"禁止使用已删除事件"）。

`internal/dispose` 是进程关闭前的**兜底通知**，只用于"打最后一条日志""上报一次指标"。它有三个硬约束：

1. 监听器里**不许做 I/O**（数据库可能已 flush、连接可能已关）；
2. 监听器抛错只记日志，不阻止关闭；
3. 任何"必须发生的清理"写在 effect 里，不写在这里。

kernel 不额外发明 `kernel/ready` —— 需要"框架起来了"的信号，用 `internal/status` 观察根 fiber，或监听 loader 的启动阶段事件（见 [401-loader](401-loader.md) §7.1）。

### 7.4 扩展点清单

| 想扩展 | 做什么 | 不需要改 |
|---|---|---|
| 新的可逆资源类型 | `ctx.effect()` 返回清理器 | kernel |
| 新的能力面 | 写 `Service` 子类并在 `declare module` 里加键 | kernel |
| 新的错误域 | `declare module '@elysia-ai/kernel' { interface ElysiaErrorMap { ... } }` | kernel 源码 |
| 新的字段元数据 | `defineConfig(schema, meta)` | 校验逻辑 |
| 新的日志出口 | `ctx.logger.exporter(fn)`（effect 自动注销） | 日志调用点 |

---

## 8. 错误处理与降级

### 8.1 kernel 错误码

| 码 | 何时 | 可恢复 |
|---|---|---|
| `KERNEL_INACTIVE_EFFECT` | 在已 dispose 的 ctx 上产生 effect | 否（这是 bug） |
| `KERNEL_INVALID_EFFECT` | effect 返回了非法值（如数字、普通对象） | 否（这是 bug） |
| `KERNEL_DUPLICATE_SERVICE` | 同一隔离域内重复 provide 同名服务 | 否 |
| `KERNEL_CIRCULAR_INJECT` | 依赖成环（A 等 B、B 等 A） | 否；`elysia doctor` 启动时先查 |
| `KERNEL_UNTIL_TIMEOUT` | `ctx.until` 超时 | 是（调用方可重试/降级） |
| `KERNEL_DISPOSED_CONTEXT` | 使用已卸载 fiber 的 ctx 做读写 | 否 |
| `KERNEL_ALREADY_BOUND` | 在错误的 ctx 上绑定/越权绑定 | 否 |
| `KERNEL_UNINJECTED_READ` | `strictGates: true` 下读取未 inject 的服务 | 是（补 `inject` 即可） |
| `KERNEL_FORBIDDEN_INTERNAL` | 监听了禁止业务使用的 `internal/*` 事件 | 是（改事件或走公开事件） |

**`KERNEL_CIRCULAR_INJECT` 为什么不在运行期检测**：运行期检测需要遍历图，且成环的表现是"两个 fiber 永远 PENDING"，很难和"服务确实还没起来"区分。正确做法是在 `elysia doctor` 与 loader 的 S5 阶段做静态检查，把错误提前到启动期。

### 8.2 effect 内部错误

| 场景 | 行为 |
|---|---|
| effect 体同步抛错 | 已登记的部分立即回滚 → 错误上抛 → 插件函数失败 → fiber FAILED |
| effect 返回的 Promise reject | 兜底回滚已收集部分 → reject 传播 |
| 清理函数抛错 | 记 `error` 日志（带 fiber 与 effect label），继续执行其余清理；全部结束后以 `AggregateError` 上报给 `dispose()` 的调用方 |
| 异步回调里的未捕获异常 | `ctx.effect` 的包装层负责 `try/catch` + `logger.error` + **吞掉**，绝不冒泡成 `unhandledRejection` |
| 生成器提前 return | 已 yield 的清理器照常回滚 |

**为什么清理错误不能中断回滚**：回滚是"关水关电"的最后机会。第一条清理炸了就停下，后面的句柄永久泄漏。宁可带着 AggregateError 报告"有 3 个句柄没关干净"，也不能让进程留着半个连接池。

### 8.3 降级路径

| 依赖坏了 | 降级 |
|---|---|
| logger exporter 缺失 | 内置环形缓冲兜底；根阶段直接用 `process.stderr.write`（唯一允许的裸输出） |
| `ctx.effect` 在 FAILED fiber 上调用 | 抛 `KERNEL_INACTIVE_EFFECT`；框架不提供"失败后继续记账"的模式 |
| `ctx.until` 目标永不就绪 | 超时抛错；调用方决定是退出还是带病运行 |
| 门规检测到未注入读取 | `strictGates: true` 抛 `KERNEL_UNINJECTED_READ`；`false` 只 warn，并附"哪个插件在哪个文件读的哪个服务" |

**fail-closed 原则在这里的表现**：宁可启动失败，也不要带着"某个服务其实是 undefined"的状态长跑。启动失败能被 `elysia doctor` 复现，长跑中的 undefined 只会变成半夜的随机崩溃。

---

## 9. 与其他模块的边界

| 邻居 | kernel 负责 | 邻居负责 | 交界物 |
|---|---|---|---|
| `vendor/cordis` | 唯一 import 方；封装成稳定 API | 提供 Fiber / effect / Service / 事件 / 日志 | 子入口白名单 |
| `packages/shared` | 使用其类型与常量 | 纯类型、错误码常量、无状态工具 | `ElysiaErrorMap` 的常量来源 |
| [401-loader](401-loader.md) | 提供 `ctx.plugin` / `ctx.until` / `ElysiaError` | 决定何时加载谁、entry 树、必须激活审计 | `ctx.loader` 服务的 fiber 句柄 |
| [402-config](402-config.md) | 提供 `defineConfig` 与 `ReloadLevel` 类型 | 校验、写入、版本、回滚 | schema 与字段元数据 |
| [403-hmr](403-hmr.md) | 提供 `ctx.effect` 让监听器可回收 | 文件监听、重载分级、三阶段重载 | effect 账本 |
| runtime / agent | 提供 `Service` / 事件原语 | 全部业务语义 | 无（它们只依赖 kernel 的公开面） |
| [450-可观测性](../ops/450-可观测性.md) | 提供日志骨架与环形缓冲 | 落盘、指标、审计、traceId 注入 | `LogMessage`、`logger.exporter` |

**反向禁令**：kernel 不 import 任何 `packages/*` 或 `plugins/*`；kernel 不读 `process.env`（唯一例外是 §6.1 列出的 `ELYSIA_KERNEL_*` 引导参数，每个都必须在本文登记）；kernel 不认识 `elysia.json` 的文件格式，只接受 `workspace.logLevel` 这一个值。

---

## 10. 测试要点

| # | 用例 | 断言 |
|---|---|---|
| 1 | 函数插件加载 | `apply` 执行一次 → fiber ACTIVE → 卸载后 effect 全撤销 |
| 2 | effect 五形态 | 五种返回值都能正确登记；非法值抛 `KERNEL_INVALID_EFFECT` |
| 3 | 逆序回滚 | 注册 3 个 effect，断言清理顺序为 `[3,2,1]` |
| 4 | 异步清理串行 | 三个 async 清理器，断言第二个开始时第一个已 resolve |
| 5 | 清理抛错隔离 | 第 2 个清理抛错 → 第 1、3 个仍执行 → 最终 AggregateError 含 1 项 |
| 6 | epoch 切换 | 依赖换实例 → 旧 fiber 卸载 → 新配置重建；连发 3 次 update 只生效最后一次 |
| 7 | 惯性锁 | 卸载中再次 update → 不并发，卸载结束后重建（断言状态序列 LOADING→UNLOADING→LOADING→ACTIVE） |
| 8 | 死 ctx | dispose 后调 `ctx.effect` → `KERNEL_INACTIVE_EFFECT` |
| 9 | 门规 | 未 inject 就读服务 → 抛；`ctx.get` 未注入 → 返回 undefined |
| 10 | 重复 provide | 同域重复注册 → `KERNEL_DUPLICATE_SERVICE`，错误信息含原提供者名 |
| 11 | isolate | 内层看不到外层被隔离的服务；同 label 的两个 ctx 共享 |
| 12 | intercept 优先级 | 内层 intercept > 外层 intercept > 注入时携带的配置 |
| 13 | 事件五模式 | `emit` 抛错上抛；`parallel` 聚合成 AggregateError；`bail` 首个真值短路；`waterfall` 不调 next 即截断；`next()` 重复调用抛错 |
| 14 | internal 白名单 | 业务代码 `ctx.on('internal/config')` 被 lint 与运行期双重拒绝 |
| 15 | 类型测试 | 同一个键两处 `declare module` → 类型变 `never`（CI 用 `tsd`/`expect-type` 断言失败） |
| 16 | 依赖序销毁 | 消费者清理里读供应商 → 时间线必须是 `['consumer read', 'provider closed']` |
| 17 | 泄漏检查 | 1000 次加载/卸载后，监听器计数与定时器计数回到基线 |
| 18 | 归属 | 每个包只允许导入白名单内的子入口（CI 脚本断言） |

---

## 11. 反模式 / 禁止事项

1. ❌ **在业务包里 `import '@elysia-ai/cordis'`** —— 必须经 kernel；这是全仓最硬的一条。
2. ❌ **用裸 `setInterval` / `setTimeout` / `fs.watch` / `new WebSocket`** —— 一律走 `ctx.setInterval` / `ctx.setTimeout` / `ctx.effect`。
3. ❌ **手写 `class MyError extends Error`** —— 必须继承 `ElysiaError` 并在 `ElysiaErrorMap` 登记码，否则日志与 RPC 拿不到结构化上下文。
4. ❌ **`ctx.foo = value` 直接赋值** —— 会触发 `cannot set property without provide`；用 `ctx.set()` 或 Service。
5. ❌ **用 `ctx.get('database')!` 绕过 inject** —— 类型上合法，语义上逃逸响应式；依赖就消失时不会重载，只会 NPE。
6. ❌ **把 `next` 存起来延后调用**（waterfall）—— 破坏洋葱顺序，且 `next` 只允许调一次。
7. ❌ **在 `apply` 顶部 `await` 长任务** —— fiber 卡在 LOADING，依赖它的插件全部 PENDING；改用异步生成器 effect。
8. ❌ **监听 `internal/config` / `internal/update` / `internal/get|set`** —— 见 §7.2，配置与重载决策有唯一归属。
9. ❌ **在 kernel 里加业务语义**（"顺便帮忙读一下环境变量""顺便加个默认插件"）—— kernel 一旦有业务，就会被业务反向依赖。
10. ❌ **把 `Effect.length` / 内部字段当公开 API** —— 只用本文列出的签名；底座升级时内部字段会变。
11. ❌ **吞掉清理时的错误** —— 必须记日志，且最终上报 AggregateError。

---

## 12. 未决事项

### 12.1 kernel 是否暴露 `ctx.patch()`（运行时打补丁）

| 候选 | 优点 | 缺点 |
|---|---|---|
| **A. 不暴露**（当前倾向） | 语义干净：改行为只有"改配置 / 换插件"两条路 | 用户想做"只改某个插件某个方法"时无路可走，只能 fork 插件 |
| **B. 暴露受限 patch** | 满足小改动的现实需求 | 与 [01-设计理念](../../00-总纲/01-设计理念.md) 原则五冲突；补丁链会让"最终行为是什么"难以回答；调试成本高 |

倾向 A。若 M5 之后有真实需求，先做成**独立插件**（`plugin-patch`），不进 kernel。

### 12.2 `ctx.until` 的语义边界

| 候选 | 优点 | 缺点 |
|---|---|---|
| **A. 只等"当前隔离域视图"里的服务**（当前倾向） | 与门规一致，不会意外跨域拿到别家的 database | 跨域等待需要显式传 ctx，API 稍绕 |
| **B. 允许传 isolate label 跨域等待** | 一处调用解决"等 bot-a 的数据库" | 鼓励跨域耦合；isolate 的意义被削弱 |

倾向 A：跨域需求用 `ctx.isolate('database', 'bot-a').until('database')` 表达，而不是给 `until` 加参数。

### 12.3 是否内置跨进程结构化日志的 trace 字段

`LogMessage.traceId` 目前由 observability 注入。是否把 `AsyncLocalStorage` 的上下文传播做进 kernel（`ctx.trace(fn)`），取决于 agent 长跑场景的排障需求——倾向放到 [450-可观测性](../ops/450-可观测性.md) 里做，kernel 只留字段。
