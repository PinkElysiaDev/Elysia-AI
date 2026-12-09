# 401 · 内核外观、Cordis v4 补丁治理与启动编排

---

## 1. 一句话职责与通俗类比

- **一句话职责**：`@elysia-ai/kernel` 是 Elysia-AI 全仓**唯一允许直接导入 `cordis`** 的 L0 底座外观包，负责收口 Cordis v4 反应式插件引擎、治理 `cordis@4.0.0-rc.12` 的 V6 并发补丁、提供可擦除 TS 友好 API、内置 Pino + 1000 条环形缓冲与双保险密钥脱敏日志系统，并编排全进程的五阶段冷启动（P0→P4）与安全优雅关机。
- **通俗类比**：把 Elysia-AI 想象成一座现代化大楼，`@elysia-ai/kernel` 就是**地下总配电房 + 全楼标准插座面板**——
  - 外部电网（上游 `cordis`）进大楼前必须先经过我们的稳压与防拉弧保护箱（V6 并发补丁与 `shuttingDown` 总闸）；
  - 楼上所有住户（L1–L6 核心包与第三方插件）只管插我们提供的统一国标插座（`definePlugin` / `Service` / `ctx.logger`），永远不用、也不允许自己去撬墙扒外部高压线（`import 'cordis'`）。

---

## 2. 包归属、服务键与依赖边界

| 维度 | 规范定义 |
|---|---|
| **所属包** | `@elysia-ai/kernel`（`packages/kernel`），架构层级 **L0** |
| **核心源码文件** | `src/index.ts`、`src/cordis-facade.ts`、`src/fiber-status.ts`、`src/bootstrap.ts`、`src/shutdown.ts`、`src/scope.ts`、`src/errors.ts`、`src/logging/pino-exporter.ts`、`src/logging/ring-buffer.ts`、`src/logging/redactor.ts` |
| **导出/封装的底座服务键** | `ctx.events`、`ctx.logger`、`ctx.reflect`、`ctx.registry`（Cordis 4 大内置底座服务，经 kernel 强类型外观重导出） |
| **同包伴生业务服务键** | `ctx.config`（详见 [402-config-reconciler.md](./402-config-reconciler.md)）、`ctx.loader`（详见 [403-loader-and-dev-hmr.md](./403-loader-and-dev-hmr.md)） |
| **允许的外部依赖** | 精确锁定 `"cordis": "4.0.0-rc.12"`（**严禁 `^` / `~`**）、`pino`、`jsonc-parser`、`zod`（v4）、可选 `@opentelemetry/api` |
| **禁止依赖红线** | **严禁依赖 L1–L6 任何业务包**（包括 `database`、`protocol`、`runtime`、`agent`、`bot-agent`、`webui`）；同时全仓除本包外**严禁任何其他包或插件出现 `import 'cordis'`**（由基于 TS AST 的 `scripts/check-deps.mjs` / `scripts/check-arch.mjs` 强拦截） |

---

## 3. 核心概念与工作机制

### 3.1 Cordis 单口封装与 `FiberState` → `FiberStatus` 可擦除适配

上游 `cordis@4.0.0-rc.12` 在类型声明中使用了 `const enum FiberState`（数字内联枚举 `0..5`）。在 Node ≥ 24.9 原生 type-stripping 与 `erasableSyntaxOnly: true` 约束下，直接向上层透出 `const enum` 会触发编译报错或跨包版本内联漂移。

`@elysia-ai/kernel` 在边界层将其**彻底隔离并翻译**为纯字符串常量对象 `FiberStatus`：

- `kernel` 内部仅在 `src/fiber-status.ts` 一处按数值映射读取底层 `fiber.state`；
- 对外全部导出字符串联合类型 `'pending' | 'loading' | 'active' | 'failed' | 'unloading' | 'disposed'`，天然可读、可直接序列化为 JSON 发给 WebUI 和日志，100% 兼容 `erasableSyntaxOnly: true`。

```mermaid
flowchart LR
  subgraph UP["上游底座 (仅 packages/kernel 内部可见)"]
    CORDIS["cordis@4.0.0-rc.12\n+ patches/cordis@4.0.0-rc.12.patch\n(V6 三项并发加固)"]
  end

  subgraph FACADE["@elysia-ai/kernel 隔离外观"]
    API["公开 API 出口\ncreateKernel / definePlugin\nService / Context / FiberStatus"]
    LATCH["shuttingDown 不可逆门闩\n+ shutdownKernel 安全关机"]
    LOG["日志桥接管线\nLoggerService -> SecretRedactor\n-> Pino + 1000 条环形缓冲"]
    BOOT["P0 -> P4 五阶段\n冷启动编排器 + 启动审计"]
  end

  subgraph UPPER["L1-L6 所有上层包与第三方插件"]
    BIZ["database / protocol / runtime\nagent / bot-agent / webui / plugins/*"]
  end

  CORDIS --> API
  CORDIS --> LATCH
  CORDIS --> LOG
  API --> BIZ
  LATCH --> BOOT
  LOG --> BIZ
```

### 3.2 `cordis@4.0.0-rc.12` 锁版与 V6 三项并发加固补丁治理

我们在 `packages/kernel/package.json` 精确锁死 `"cordis": "4.0.0-rc.12"`，并通过 pnpm 原生 `patchedDependencies` 在仓库根目录维护唯一补丁 `patches/cordis@4.0.0-rc.12.patch`。经对上游源码逐行核验，`rc.12` 已内置依赖序销毁、`FAILED` 单向阀门和 `epoch` 收敛，但高并发热重载下仍存在 3 处重入竞态缺口，由本补丁精确封死：

| 补丁项 | 原始源码缺陷（`rc.12`） | V6 补丁精确修复动作 | 消除的线上事故 |
|---|---|---|---|
| **加固 1：阻断 `UNLOADING` 期新建 effect** | `fiber._unload()` 执行期间状态已切至 `UNLOADING`，但若有插件清理回调误调 `ctx.effect()`、`ctx.on()` 或 `ctx.plugin()`，新副作用仍可能逃逸挂入已快照的清理队列之外。 | 在 `Context.prototype.effect` 及相关注册入口增加前置守卫：只要 owner Fiber 处于 `UNLOADING` 或 `DISPOSED`，立即拒绝注册并抛出 `CordisError('INACTIVE_EFFECT')`（由 kernel 统一映射为 `KERNEL_INACTIVE_EFFECT`）。 | 杜绝插件卸载后残留“幽灵定时器和僵尸事件监听器”导致的内存泄漏与重复回复。 |
| **加固 2：提前将 wrapper 压入 `_disposables` 防 setup 重入漏清** | 若等 `effect` 的 setup 函数（尤其是 `async function*`）跑完再把清理 wrapper 压入 `fiber._disposables`，一旦 setup 中途抛错、或在 `await` 间隙外部并发触发 `unload`，前半段已经 `yield` 登记的资源将无人清理。 | 在调用 setup 体**之前**，先把持有局部 LIFO 栈的 `wrapper` 同步压入 `fiber._disposables`；setup 过程中每 `yield` 一个清理函数即实时入栈，无论中途抛错还是被并发中止，都能严格按 LIFO 完整回滚。 | 彻底消灭半初始化状态下的连接池泄漏、未关闭 WebSocket 与悬空文件句柄。 |
| **加固 3：先绑定 `this.dispose` 再派发 `internal/plugin`** | 子 Fiber 创建时若先 `emit('internal/plugin', fiber)` 再把子 Fiber 绑定到父 Fiber 的清理链，一旦同步监听器在回调中抛错或直接取消该插件，子 Fiber 会脱离父树变成不可回收的孤儿。 | 调整构造时序：先在父 Fiber 注册清理回调并绑定子 Fiber 的 `this.dispose`，随后再派发 `internal/plugin`；同时在 teardown 观察者广播循环中为每个观察者独立 `try / catch`，防止单个坏观察者中断同级清理。 | 保障插件树拓扑永远闭合，杜绝单个诊断监听器抛错把整条卸载链路打断。 |

#### 何时从 `pnpm patch` 升维为局部源码 Vendor？（量化治理阀）

我们不盲目提前 vendor 上游源码，但制定了清晰、客观的**三条升维触发阈值**（任一条件命中即立项将 `cordis` 核心约 1900 行代码迁入 `vendor/cordis`，并因为单口外观隔离，上层 7 个核心包与所有插件 **0 行代码改动**）：

1. **补丁膨胀阈值**：`patches/cordis@*.patch` 累计净变更超过 **250 行**，或修改触及超过 **3 个上游核心文件**；
2. **上游滞后/分叉阈值**：我们向上游提交的 P0/P1 稳定性修复 PR 超过 **60 天** 未合入，或上游正式版路线与 Elysia-AI 的纯 ESM / 调度语义发生不可调和分歧；
3. **供应链停更阈值**：上游仓库连续 **180 天** 无实质维护提交且滞留 RC 阶段，导致新 Node 版本兼容性或安全问题无人承接。

### 3.3 内置日志桥接：Cordis `LoggerService` + Pino + 1000 条环形缓冲 + 双保险脱敏

业务代码与插件严禁直接 `import pino` 或使用 `console.log`，统一经 `ctx.logger('scope')` 写入，在 kernel 内部流经一条**零数据库依赖**的三段式脱敏日志管线：

1. **来源归因注入**：自动附带 Cordis 当前调用栈的 `fiberId`、插件名 `plugin`、以及子 logger 绑定的 `traceId` / `sessionId` / `turnId`。
2. **双保险密钥擦除（离开进程前强制执行）**：
   - **第一道（结构化字段名擦除）**：Pino `redact` 规则匹配任意嵌套层级的敏感键名（`*password*`、`*secret*`、`*token*`、`*apiKey*`、`*api_key*`、`*authorization*`、`*cookie*`、`*privateKey*`、`*credential*`），统一替换为 `"[REDACTED]"`；
   - **第二道（已注册密钥原文 + 高熵特征全文扫描）**：`SecretRedactor` 持有 `ctx.config` 注册的全部活跃明文密钥集合（长度 ≥ 6 避免误伤短词，按长度降序构造高效匹配器）及常见凭证正则（`Bearer <token>`、`scheme://user:pass@host`），对日志消息文本、`Error.message`、`Error.stack` 与任意字符串字段做二次全文替换 `"***"`。
3. **双路无阻塞输出（可选第三路 OTel）**：
   - **1000 条内存环形缓冲（`LogRingBuffer`）**：每条日志分配全局单调 `seq`，供常驻 `@elysia-ai/webui` 首屏拉取与断线后按 `lastSeq` 补洞；数据库宕机时日志面板照常工作；
   - **Pino Exporter**：生产环境异步写单行 NDJSON 到 stdout 与 `data/logs/`，开发环境接 `pino-pretty` 紧凑彩色输出；
   - **可选 OpenTelemetry Bridge**：开启配置后自动将当前活跃 Span 的 `traceId` / `spanId` 注入日志上下文。

### 3.4 五阶段冷启动编排与 `shuttingDown` 安全关机门闩

> [!CAUTION]
> **致命源码陷阱：`root.fiber.dispose()` 等于 `restart()`！**
> 在 `cordis@4.0.0-rc.12` 中，根 Context 的 `root.fiber.dispose` 实现为 `() => this.restart()`——它的本意是“清空所有子插件然后把根 Fiber 自己复活”。如果在 `SIGINT`/`SIGTERM` 时直接调 `root.fiber.dispose()`，根 Fiber 会在卸载完成后试图重新进入 `LOADING`，造成关机期幽灵重载或进程永不退出。

因此 `@elysia-ai/kernel` 严禁直接调用 `root.fiber.dispose()`，而是封装了独立的 **`shuttingDown` 不可逆门闩**与 **`shutdownKernel()`** 关机协议：

```mermaid
sequenceDiagram
  autonumber
  participant BOOT as BootstrapOrchestrator
  participant K as Kernel (P0-P1)
  participant UI as WebUI 控制面 (P2)
  participant DB as Database (P3)
  participant BIZ as 业务内核与插件树 (P4)

  Note over BOOT,K: ── 冷启动 P0 -> P4 ──
  BOOT->>K: P0: createKernel() 建根 Context + 日志脱敏 + shuttingDown=false
  BOOT->>K: P1: 挂载 ctx.config & ctx.loader 解析 JSONC + 密钥
  BOOT->>UI: P2: 在根下独立子 Fiber 挂载 ctx.webui (零 DB 依赖)
  BOOT->>DB: P3: 挂载 ctx.db (连接 + 迁移 + 崩溃恢复 + 订阅 config/reconciled)
  BOOT->>BIZ: P4: 挂载 protocol -> runtime -> agent -> bot-agent -> entries
  BOOT->>K: 启动宽限期后执行 auditRequiredServices() 报告超时 PENDING 插件

  Note over BOOT,BIZ: ── 优雅关机 (SIGINT / SIGTERM / L2 重启码 51) ──
  BOOT->>K: ① 置位 shuttingDown = true (不可逆，拒绝一切新插件与新 effect)
  BOOT->>BIZ: ② 停止入站与调度 + 广播关机/重启预告 + 排水在途任务
  BOOT->>BIZ: ③ 显式 dispose 根下全部业务子 Fiber (绝不调 root.fiber.dispose!)
  BOOT->>DB: ④ 显式 dispose ctx.db 子 Fiber (WAL truncate + 关闭连接池)
  BOOT->>UI: ⑤ 最后 dispose ctx.webui 子 Fiber (优雅关闭 WS 与 HTTP Server)
  BOOT->>K: ⑥ flush Pino / OTel 并返回目标退出码 (0 或 51)
```

---

## 4. 核心 API 与契约定义

以下全部代码严格符合 Node ≥ 24.9 与 `erasableSyntaxOnly: true`（无 `enum`、无装饰器、无构造函数参数属性）。

### 4.1 可擦除 `FiberStatus` 与插件定义外观

```ts
// packages/kernel/src/fiber-status.ts
export const FiberStatus = {
  PENDING: 'pending',
  LOADING: 'loading',
  ACTIVE: 'active',
  FAILED: 'failed',
  UNLOADING: 'unloading',
  DISPOSED: 'disposed',
} as const

export type FiberStatus = (typeof FiberStatus)[keyof typeof FiberStatus]

export interface FiberSnapshot {
  readonly uid: number | null
  readonly name: string
  readonly status: FiberStatus
  readonly epoch: number
  readonly waitingFor: readonly string[]
  readonly errorMessage?: string
  readonly updatedAt: number
}
```

```ts
// packages/kernel/src/cordis-facade.ts
import type { z } from 'zod'

export type Awaitable<T> = T | Promise<T>
export type Disposable = () => void
export type AsyncDisposableFn = () => Awaitable<void>

export interface PluginDefinition<TConfig = Record<string, unknown>> {
  readonly name: string
  readonly inject?: readonly string[]
  readonly Config?: z.ZodType<TConfig>
  readonly reusable?: boolean
  apply(ctx: Context, config: TConfig): Awaitable<void>
}

/** 业务插件统一入口（90% 场景推荐），零装饰器、强类型推断 */
export function definePlugin<TConfig = Record<string, unknown>>(
  spec: PluginDefinition<TConfig>,
): PluginDefinition<TConfig> {
  return spec
}

export interface CreateKernelOptions {
  readonly deploymentId?: string
  readonly rootDir: string
  readonly configPath?: string
  readonly logLevel?: LogLevel
  readonly ringBufferSize?: number
  readonly prettyLogs?: boolean
}

export interface KernelHandle {
  readonly root: Context
  readonly deploymentId: string
  readonly isShuttingDown: () => boolean
  readonly redactor: SecretRedactor
  readonly logBuffer: LogRingBuffer
  /** 注册受控根子 Fiber（纳入关机逆序分组管理，避免裸挂失控） */
  mountRootChild(
    group: 'control-plane' | 'database' | 'business',
    plugin: unknown,
    config?: Record<string, unknown>,
  ): FiberHandle
  shutdown(options?: ShutdownOptions): Promise<ShutdownReport>
}
```

### 4.2 安全关机与五阶段冷启动契约

```ts
// packages/kernel/src/shutdown.ts
export const ShutdownReason = {
  SIGNAL: 'signal',
  L2_RESTART: 'l2_restart',
  FATAL_ERROR: 'fatal_error',
  MANUAL: 'manual',
} as const

export type ShutdownReason = (typeof ShutdownReason)[keyof typeof ShutdownReason]

export interface ShutdownOptions {
  readonly reason: ShutdownReason
  /** 正常退出为 0，致命启动失败为 1，L2 受控重启为 51，强制停机（FORCED_HALT）为 52 */
  readonly exitCode?: 0 | 1 | 51 | 52
  /** 业务排水宽限毫秒，默认 8000 */
  readonly drainTimeoutMs?: number
  /** 总关机硬超时保险丝毫秒，默认 15000 */
  readonly hardTimeoutMs?: number
  /** 在卸载子 Fiber 前执行的自定义排水钩子（如中止在途 Agent Turn） */
  readonly onDrain?: (signal: AbortSignal) => Promise<void>
}

export interface ShutdownReport {
  readonly exitCode: number
  readonly durationMs: number
  readonly timedOut: boolean
  readonly disposedGroups: readonly string[]
  readonly errors: readonly string[]
}
```

```ts
// packages/kernel/src/bootstrap.ts
export const StartupStage = {
  P0_KERNEL: 'P0_KERNEL',
  P1_CONFIG: 'P1_CONFIG',
  P2_CONTROL_PLANE: 'P2_CONTROL_PLANE',
  P3_DATABASE: 'P3_DATABASE',
  P4_BUSINESS: 'P4_BUSINESS',
} as const

export type StartupStage = (typeof StartupStage)[keyof typeof StartupStage]

export interface StartupAuditItem {
  readonly fiberName: string
  readonly entryId?: string
  readonly status: FiberStatus
  readonly missingServices: readonly string[]
  readonly required: boolean
  readonly errorMessage?: string
}

export interface StartupAuditReport {
  readonly passed: boolean
  readonly elapsedMs: number
  readonly degraded: boolean
  readonly pendingItems: readonly StartupAuditItem[]
  readonly failedItems: readonly StartupAuditItem[]
}
```

### 4.3 脱敏器与 1000 条环形日志缓冲契约

```ts
// packages/kernel/src/logging/types.ts
export const LogLevel = {
  TRACE: 'trace',
  DEBUG: 'debug',
  INFO: 'info',
  WARN: 'warn',
  ERROR: 'error',
  FATAL: 'fatal',
} as const

export type LogLevel = (typeof LogLevel)[keyof typeof LogLevel]

export interface LogEntry {
  readonly seq: number
  readonly timestamp: number
  readonly level: LogLevel
  readonly scope: string
  readonly message: string
  readonly fiberId?: string
  readonly plugin?: string
  readonly traceId?: string
  readonly sessionId?: string
  readonly turnId?: string
  readonly fields?: Readonly<Record<string, unknown>>
}

export interface SecretRedactor {
  /** 注册一个运行时明文密钥（长度 < 6 忽略，避免误伤短标识符） */
  register(secretValue: string): void
  /** 配置重载后整体刷新活跃密钥集合，防止过期引用堆积 */
  replaceAll(secretValues: Iterable<string>): void
  /** 对纯文本、错误栈执行原文与高熵特征擦除 */
  redactString(input: string): string
  /** 深拷贝并擦除对象中敏感键与敏感值 */
  redactValue(value: unknown): unknown
}

export interface LogRingBuffer {
  readonly capacity: number
  push(entry: Omit<LogEntry, 'seq'>): LogEntry
  /** 查询 seq > afterSeq 的增量日志；若 afterSeq 已滑出窗口返回 expired: true */
  queryAfter(afterSeq: number, limit?: number): {
    readonly items: readonly LogEntry[]
    readonly latestSeq: number
    readonly expired: boolean
  }
  subscribe(listener: (entry: LogEntry) => void): Disposable
}
```

---

## 5. 数据结构、存储与配置项

### 5.1 内存核心数据结构

- **根子 Fiber 分组表**：`Map<'control-plane' | 'database' | 'business', Set<FiberHandle>>`
  - 确保优雅关机时严格按 **`business` → `database` → `control-plane`** 三个批次有序 `dispose()`，彻底避免在数据库还在写收尾事件时先把 DB 关掉，或业务还在报错时先把 WebUI 诊断流掐断。
- **环形日志缓冲（`LogRingBuffer`）**：定长环形槽位数组（默认 `capacity = 1000`）+ 写入指针 `head` + 全局单调序号 `nextSeq` + 最旧可用序号 `minSeq`。时间复杂度插入 `O(1)`，增量拉取 `O(k)`，内存占用恒定约 1–2 MiB。
- **四层业务作用域路径（`ScopePath`）**：
  ```ts
  export interface ScopePath {
    readonly deploymentId: string
    readonly botId?: string
    readonly channelId?: string
    readonly sessionId?: string
  }
  ```

### 5.2 关联配置项（全部来自 `elysia.config.json#runtime`）

| 配置路径 | 类型 | 默认值 | 热更级别 | 说明 |
|---|---|---|---|---|
| `runtime.log.level` | `LogLevel` | `'info'` | **L0** | 全局最低日志输出级别，动态调整即时生效 |
| `runtime.log.ringBufferSize` | `number`（100–20000） | `1000` | **L0** | 内存环形缓冲容量，供 WebUI 实时控制台与断线补洞 |
| `runtime.log.file.enabled` | `boolean` | `true` | **L1** | 是否输出 NDJSON 日志文件至 `data/logs/`（嵌套于 `runtime.log.file`，对齐 `451`） |
| `runtime.startupAuditGraceMs` | `number` | `5000` | **L0** | P4 启动完成后等待 `PENDING` 插件就绪的审计宽限期 |
| `runtime.shutdownDrainMs` | `number` | `8000` | **L0** | 优雅关机排水宽限时间（超时强制进入子 Fiber 卸载） |

### 5.3 存储依赖边界

- **数据库依赖**：**零依赖**（绝不读/写任何 SQLite 或 PostgreSQL 表）。
- **磁盘写入**：仅在开启文件日志时由 Pino 异步输出流写入 `data/logs/elysia-YYYY-MM-DD.ndjson`。

---

## 6. 生命周期与并发/异常边界

1. **`shuttingDown` 门闩并发防重入**：
   - `shutdownKernel()` 是幂等单例 Promise：连续收到两次 `SIGTERM` 时复用同一个关机 Promise；若用户连续敲两次 `Ctrl+C`（`SIGINT`），CLI 守护进程可触发立即强退。
   - 一旦 `shuttingDown = true`，内核外观层拦截一切 `root.plugin()` 与新 `ctx.effect()` 注册并抛出 `KERNEL_INACTIVE_EFFECT`，防止关机途中异步定时器拉起新插件。
2. **顶层多 `ctx.effect` 并发清理陷阱**：
   - Cordis `Fiber._unload()` 对挂在同级 `_disposables` 上的多个独立 `ctx.effect` 使用 `Promise.all` 并发销毁。
   - 因此 kernel 文档与独立工具函数 `orderedEffect(ctx, generatorFn, label)`（底层委托标准 `ctx.effect(function* () { ... })`）引导所有有先后关闭顺序的资源折叠进单个生成器 `function*` / `async function*`，保证严格 LIFO 串行回滚。
3. **`FAILED` 单向阀门**：
   - 任何 Fiber 在 `LOADING` 抛错后落入 `FiberStatus.FAILED`，**不会**因上游服务抖动而自动死循环重跑；必须由管理员或配置更新显式调用 `fiber.update()` 清除错误后才能重新尝试加载。
4. **单条日志异常不拖垮主线程**：
   - 脱敏器与环形缓冲对循环引用对象、大 Buffer、不可序列化 BigInt 均有安全兜底；即使磁盘满导致 Pino 文件流报错，也仅降级到 stderr + 内存环形缓冲，不抛出未捕获异常杀掉主进程。
5. **异常错误码边界**：
   - `KERNEL_INACTIVE_EFFECT`（500，不可重试）：在 `UNLOADING` / `DISPOSED` / `shuttingDown` 状态注册副作用；
   - `KERNEL_SERVICE_UNAVAILABLE`（503，可重试）：服务未进入 `ACTIVE`；
   - `KERNEL_DEPENDENCY_CYCLE`（500，不可重试）：启动审计或依赖注册检测到静态/动态环。

---

## 7. 关键测试验收场景

以下测试套件位于 `packages/kernel/test/`，为 CI 必过门禁：

| 测试文件 | 验收场景与断言标准 |
|---|---|
| `fiber-concurrency.test.ts` | **V6 加固 1**：在 `ctx.effect` 清理回调内部调用 `ctx.effect()` / `ctx.on()`，断言立刻抛出 `KERNEL_INACTIVE_EFFECT` 且卸载后监听数为 0。 |
| `fiber-concurrency.test.ts` | **V6 加固 2**：`async function*` setup 先 `yield cleanupA`、`yield cleanupB`，第 3 步抛错或中途被外部 `dispose()`，断言按 **B → A** 顺序 100% 执行清理，无泄漏。 |
| `fiber-concurrency.test.ts` | **V6 加固 3**：在 `internal/plugin` 同步回调中抛错或立即调用 `fiber.dispose()`，断言不产生孤儿 Fiber，且同级其他观察者仍正常收到通知。 |
| `fiber-concurrency.test.ts` | **Epoch 收敛 & FAILED 阀门**：50ms 内连发 5 次 `fiber.update()`，断言最终仅收敛到第 5 次配置；插件抛错落入 `failed` 后重启上游服务不会自动重跑，仅显式 `update()` 可复活。 |
| `shutdown.test.ts` | **安全关机顺序与禁 `root.fiber.dispose()`**：注入 spy 断言 `root.fiber.dispose` 调用次数严格为 `0`；验证子 Fiber 卸载完成顺序严格满足 `business` 先于 `database`、最后 `control-plane`；注入卡死插件验证 `hardTimeoutMs` 保险丝兜底返回 `timedOut: true`。 |
| `logging-redactor.test.ts` | **双保险密钥零泄漏**：注册测试密钥 `sk-test-secret-998877`，分别放入对象 `apiKey` 字段、嵌套 `headers.Authorization`、纯文本 `Error.message`、数据库连接串 `postgres://user:pass@host/db`，断言 Pino NDJSON 输出与 `LogRingBuffer` 均 0 处包含明文。 |
| `bootstrap-degraded.test.ts` | **P2 塔台优先降级验收**：模拟 P3 数据库连接报错，断言 P2 控制平面子 Fiber 保持 `active`，日志环形缓冲可读出完整 P3 报错，P4 审计报告准确指出业务插件处于 `pending` 且 `missingServices: ['db']`。 |

---

## 8. 设计权衡与常见误区

### 关键设计权衡

1. **精确锁版 + 最小 `pnpm patch` vs 全量源码 Vendor**
   - 我们选择了“单口封装 + 精确锁死 `cordis@4.0.0-rc.12` + 最小 V6 补丁”，换取极低的上游跟进成本与轻量仓库；同时以 3 条量化逃生阀保证未来一旦上游失活或补丁膨胀，可无痛切为局部源码 vendor。
2. **内存 1000 条环形缓冲 vs 全量日志写 SQLite**
   - 把高频运行日志写进 SQLite 会严重拖慢 WAL 并与 `agent_events` 争抢写锁，且数据库挂掉时日志反而看不了；用内存环形缓冲承接 WebUI 实时诊断 + Pino NDJSON 异步落盘归档，兼顾极速吞吐与极端故障可用性。

### 开发者常见误区

- **误区 1：在业务包或插件里图省事直接 `import { Context } from 'cordis'`**
  - 会被 CI `check-arch.mjs` 直接拦截；必须统一 `import { Context, Service, definePlugin } from '@elysia-ai/kernel'`。
- **误区 2：把存在关闭先后依赖的两个资源写成两个独立的顶层 `ctx.effect`**
  - 卸载时 Cordis 会 `Promise.all` 并发清理它们导致竞态报错；务必折叠进同一个 `function*` / `async function*` 生成器 effect，或拆分为父子 `inject` 服务。
- **误区 3：用 `ctx.get('db', false)` 读取可选服务**
  - 宽松模式会返回仍在 `LOADING`（`[Service.init]` 未完成）的半成品实例；全仓强制使用严格模式 `ctx.get('db', true)`。
- **误区 4：在进程退出处理器中直接调用 `root.fiber.dispose()`**
  - 会触发根 Fiber `restart()` 陷阱；必须统一调用 `kernel.shutdown({ reason, exitCode })`。

---

## 关联文档

- 下一篇：[402 · JSONC 配置引擎、三方合并、原子写与 L0/L1 热协调](./402-config-reconciler.md)
- 插件装载与 HMR：[403 · 插件装载器、条目树托管与开发态 HMR 边界](./403-loader-and-dev-hmr.md)
- 技术选型 ADR：[11-tech-stack.md](../../10-architecture/11-tech-stack.md)
- 全链路生命周期：[13-lifecycle.md](../../10-architecture/13-lifecycle.md)
- 错误日志与编码规范：[23-errors-logging-and-style.md](../../20-conventions/23-errors-logging-and-style.md)
