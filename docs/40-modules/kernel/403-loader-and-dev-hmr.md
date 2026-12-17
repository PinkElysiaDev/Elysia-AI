# 403 · 插件装载器、条目树托管与开发态 HMR 边界

---

## 1. 一句话职责与通俗类比

- **一句话职责**：`ctx.loader` 是声明式插件条目树对账器（Reconciler），负责把 `elysia.config.json#entries` 精确同步为运行中的 Cordis Fiber 树，提供受限安全的 `when` 条件求值、分组启停、故障隔离与 `plugin/status-changed` 控制面状态聚合；而伴生的 `DevWatcher` 是**仅限开发期**的源码监听模块，在诚实面对纯 ESM 模块图不可卸载的前提下，提供有内存上限保护的局部热更与自动子进程重启升级。
- **通俗类比**：请务必把本模块里的两个角色彻底分开看——
  - **`ConfigReconciler` + `ctx.loader`（生产常开）**像**汽车仪表盘上的电子控制单元**：车子跑在高速上时，你随时开关空调、调座椅、换导航路线（改配置启停插件），不需要熄火重启引擎；
  - **`DevWatcher`（仅开发态）**像**4S 店维修车间里的热插拔实验台**：只允许在本地改代码调试时接上去快速替换某个叶子零件（插件 `.ts` 文件）；而且实验台自带“油污监测仪”——因为纯 ESM 换下来的旧零件外壳没法从 V8 内存里掏出来扔掉，换满一定次数或内存超标、或者改到了发动机核心包，实验台就会自动执行一次 1 秒的整机重启清零，绝不硬撑着内存泄漏。

---

## 2. 包归属、服务键与依赖边界

| 维度 | 规范定义 |
|---|---|
| **所属包** | `@elysia-ai/kernel`（`packages/kernel/src/loader/*`、`packages/kernel/src/dev/*`），架构层级 **L0** |
| **注册服务键** | `ctx.loader`（`LoaderService`） |
| **核心源码文件** | `src/loader/service.ts`、`src/loader/when-evaluator.ts`、`src/loader/diff.ts`、`src/loader/status-aggregator.ts`、`src/loader/module-resolver.ts`、`src/dev/dev-watcher.ts` |
| **强依赖** | `ctx.config`、Cordis 内置 `ctx.registry` / `ctx.events` / `ctx.logger` |
| **可选软探测** | 仅当某条目声明了 `entry.filter` 时，通过 `ctx.get('filters', true)` 探测 `@elysia-ai/runtime` 的过滤器编译服务并绑定作用域（保持 kernel 零静态依赖 runtime！） |
| **运行环境边界** | `ctx.loader`（配置对账）**全环境常开**；`DevWatcher`（源码监听）**仅在 `elysia dev` 显式启动时装配，生产模式（`elysia start` / `NODE_ENV=production`）物理不加载**。 |

---

## 3. 核心概念与工作机制

### 3.1 `ctx.loader`：声明式 `entries` 对账与最小化 Diff

告别 Koishi 时期用 `~plugin-name:xyz` 把启用状态、插件名、实例 ID 拧成麻花的 YAML 魔法键，Elysia-AI 用扁平有序的 `entries` 数组表达全部用户插件拓扑。每次启动或收到 L1 配置变更时，`ctx.loader.reconcile()` 执行严格的四步声明式对账：

1. **计算有效条目集（`enabled` × `group` × `when`）**：
   - 先应用 `group` 分组开关（若某组被管理员一键暂停，组内所有条目等效为 `inactive`）；
   - 再通过**安全 `when` 表达式求值器**判定环境条件是否为 `true`；
   - 最终得出本轮期望在线的目标映射 `desired: Map<EntryId, EffectiveEntry>`。
2. **按稳定 `id` 计算最小化 Diff（四分类）**：
   - **`added`**（新出现且有效）：动态 `import()` 解析 ESM 插件导出 → 构造目标作用域（若带 `filter` 则绑定过滤子 Context）→ 挂载为受控 Cordis Fiber；
   - **`updated`**（同一 `id` 仍在目标集中）：
     - 仅 `config` 变化 → 调用已有 Fiber 的 `fiber.update(nextConfig)`（同时清除旧 `FAILED` 阀门，无需重导模块）；
     - `plugin` 模块标识或 `filter` 表达式变化 → 优雅 `dispose()` 旧 Fiber 后以新配置重新挂载；
   - **`removed` / `disabled`**（被删除、`enabled: false`、所属 `group` 被停用或 `when` 变 `false`）：精准 `dispose()` 对应 Fiber，释放全部 `ctx.effect` 资源，**绝不波及其他条目**；
   - **`unchanged`**（目标与当前运行态字节等价）：**0 操作、0 抖动**。
3. **单条目错误隔离与 `required` 启动审计**：
   - 任何单个条目在模块找不到、导出格式不合规、Zod Schema 校验失败或 `apply()` 抛错时，只把该条目对应的槽位标记为 `FiberStatus.FAILED` 并记录完整 `EntryDiagnostic`；**同级其他插件、`ctx.db` 与常驻 `ctx.webui` 100% 不受影响**；
   - 在 P4 启动宽限期（默认 `5000ms`）结束后执行 `auditPending()`：
     - 若某条目配置了 `required: true` 且处于 `FAILED` 或仍滞留 `PENDING`（依赖缺失），按运行策略进入降级诊断告警或非零退出（由 CLI 启动参数 `--strict-required` 决定）；
     - 若 `required: false`（默认），仅打印带缺失服务名的结构化 `WARN` 并在 WebUI 插件看板高亮。
4. **聚合 Cordis `internal/status` → 发射控制面权威事件 `plugin/status-changed`**：
   - 上层包和插件严禁直接监听 Cordis 私有事件 `internal/status`（也不应接触上游数字 `FiberState`）；
   - `ctx.loader` 内部订阅 `internal/status`，将底层状态翻译为纯字符串 `FiberStatus`，关联到对应的 `entryId`、`plugin`、`group` 与缺失依赖列表，做 `50ms` 窗口去重防抖后统一派发全仓权威事件 **`plugin/status-changed`**，驱动 `@elysia-ai/webui` 插件健康看板与运维告警插件实时刷新。

```mermaid
flowchart TD
  CFG["elysia.config.json#entries\n(经 ctx.config 校验通过)"] --> EVAL["① 有效集计算\nenabled && groupEnabled && safeEvalWhen(when)"]
  EVAL --> DIFF["② 按 entry.id 计算最小化 Diff"]

  DIFF --> ADD["Added: 动态 ESM import()\n-> 绑定可选 filter 作用域\n-> 挂载新 Fiber"]
  DIFF --> UPD["Updated:\n• 仅 config 变 -> fiber.update()\n• plugin/filter 变 -> dispose + 重挂"]
  DIFF --> DEL["Removed / Disabled:\n精准 fiber.dispose()\n(零波及兄弟条目与 WebUI)"]
  DIFF --> KEEP["Unchanged:\n0 操作 · 0 抖动"]

  ADD --> ISO["③ 单条目错误隔离\n失败仅该槽位落入 failed\n记录结构化 EntryDiagnostic"]
  UPD --> ISO
  ISO --> AGG["④ 内部监听 Cordis internal/status\n翻译为纯字符串 FiberStatus\n防抖聚合后 emit('plugin/status-changed')"]
  AGG --> UI["@elysia-ai/webui 健康看板\n& 运维告警插件"]
```

### 3.2 `when` 安全表达式求值器（严禁 `eval` / `new Function` / `!!js`）

配置文件经常被提交到 Git、由团队共享或由 Agent 编辑，如果像历史框架那样用 `!!js` 或 `new Function` 执行 `when` 条件，一旦配置被注入就会直接变成**远程任意代码执行（RCE）漏洞**。

`@elysia-ai/kernel` 内置约 200 行零依赖手写词法/递归下降求值器（`src/loader/when-evaluator.ts`），强制执行**白名单沙箱语法**：

- **仅允许读取的只读上下文变量**：
  - `env.<KEY>`（映射自受控只读环境变量快照，拒绝返回敏感密钥或未登记危险对象）
  - `platform`（`'win32' | 'linux' | 'darwin' | ...`）
  - `arch`（`'x64' | 'arm64' | ...`）
  - `nodeMajor`（如 `24`）
  - `mode`（`'dev' | 'prod'`）
  - `features.<flag>`（部署级特性开关布尔表）
- **仅允许的运算符与字面量**：
  - 字面量：字符串（单/双引号）、数字、布尔值 `true`/`false`、数组字面量 `['linux', 'darwin']`
  - 逻辑与比较：`&&`、`||`、`!`、`===`、`!==`、`==`、`!=`、`in`、括号分组 `(...)`
  - 严格限制：AST 最大节点数 `64`、最大嵌套深度 `8`；**禁止任何函数调用 `(...)`、赋值、模板字符串求值、以及 `__proto__` / `constructor` / `prototype` 属性访问**。
- **编译期预检**：`ctx.config` 在 P1 校验阶段就会先用 `parseWhenExpression(entry.when)` 做静态语法与白名单校验，非法表达式直接拦截在 `CONFIG_VALIDATION_FAILED`（附精确行列号），绝不留到运行时报错。

### 3.3 彻底区分 `ConfigReconciler`（生产）与 `DevWatcher`（开发态纯 ESM HMR）

这是 Node 24 纯 ESM 架构下**最容易被纸上谈兵吹牛、也最需要工程诚实讲透**的一条边界：

> [!IMPORTANT]
> **纯 ESM 环境下没有 `require.cache`！**
> 在 CommonJS 时代，老框架（如 Koishi v3）可以通过 `delete require.cache[id]` 强行把模块从缓存里删掉重装；但在 Node 24 纯 ESM（`"type": "module"`）规范中，**V8 的 ES Module Record Graph 一旦加载便永久常驻内存，语言标准与 Node 运行时均不提供卸载已加载 ESM 模块的 API**。

| 对比维度 | `ConfigReconciler` + `ctx.loader`（配置热更） | `DevWatcher`（源码热更 / Dev HMR） |
|---|---|---|
| **解决的问题** | 修改 `elysia.config.json`、启停插件、调整参数/过滤器、切换数据库 URL | 开发者本地修改 `.ts` 插件源码后免手动重启快速预览 |
| **启用环境** | **生产与开发全环境常开** | **仅 `elysia dev` 开发期显式开启；生产环境物理禁用** |
| **是否重导 ESM 模块** | **否**（复用已加载的模块函数/类，只重建 Fiber 实例与运行态） | **是**（仅限叶子业务插件，通过 URL query-busting 导入新版本模块） |
| **内存泄漏风险** | **零泄漏**（靠 Cordis 可逆 `ctx.effect` 与 V6 补丁 100% 回收旧实例） | **存在固有 V8 模块表滞留**（每次局部重载都会留下一份不可 GC 的旧模块记录） |
| **兜底边界** | 仅改 `webui.port` / `database.dialect` 升级为 L2 重启（退出码 `51`） | 命中核心包变更、重载次数超限或堆内存超阈值时，**自动升级为受控子进程重启（退出码 `51`）** |

#### 开发态局部重载的真实机制与 4 条自动重启升级红线

```mermaid
flowchart TD
  FS["DevWatcher 监听到源码文件变更\n(仅 elysia dev 模式，防抖 150ms)"] --> CLASSIFY{"变更路径归属判定"}

  CLASSIFY -->|"命中核心包 / 共享包 / 清单\n(packages/*, package.json, patches/*)"| ESC["【自动升级：受控子进程重启】\n原因: 共享类/协议变更易致 instanceof 分裂\n-> 调 kernel.shutdown(exitCode=51)\n-> CLI Supervisor 1s 内拉起干净新 Worker"]

  CLASSIFY -->|"命中已挂载的叶子插件\n(plugins/* 或用户本地插件目录)"| BUDGET{"检查 ESM 内存与次数护栏"}

  BUDGET -->|"localReloadCount >= 25\n或 heapDeltaMb >= 256\n或 heapRatio >= 0.75"| ESC

  BUDGET -->|"护栏内，允许局部热更"| LOCAL["【受控 ESM Query-Busting 局部重载】\n1. 先 fiber.dispose() 彻底释放旧插件全部 effect\n   (若卸载超时 > 5000ms -> 立即转 ESC 重启)\n2. localReloadCount++\n3. 动态 import(fileUrl + '?elysia_hmr=' + version)\n4. 挂载新模块到同一 entry.id，保持其余插件与 WebUI 在线"]
```

四条硬升级红线（命中任一即放弃 query-busting，干净退出 `51` 由 Supervisor 瞬时拉起新进程清零 V8 内存）：

1. **共享内核/基类变更**：任何落在 `packages/*`（8 个核心包）、`package.json`、`tsconfig*.json` 或多插件共享工具模块的文件改动——因为局部重载会导致“旧插件持有的 `ElysiaError` / `InboundSession` 类引用”与“新加载模块的引用”变成两份不同对象，引发灾难性的 `instanceof` 失效；
2. **累计局部重载次数触顶**：单 Worker 进程生命周期内累计 query-busting 重载达到 `maxLocalReloads`（默认 **`25` 次**）；
3. **V8 堆内存增长触顶**：`process.memoryUsage().heapUsed` 较冷启动稳态基线净增长超过 `maxHeapDeltaMb`（默认 **`256 MiB`**），或 `heapUsed / heapStatistics.heap_size_limit >= 0.75`；
4. **旧 Fiber 卸载异常或超时**：旧插件存在顽固资源导致 `fiber.dispose()` 超过 `5000ms` 未收敛或抛错。

---

## 4. 核心 API 与契约定义

以下代码 100% 符合 Node ≥ 24.9 与 `erasableSyntaxOnly: true`（无 `enum`、无装饰器、无构造函数参数属性、无 `require.cache`、无事件通配符）：

```ts
// packages/kernel/src/loader/types.ts
import type { FiberStatus } from '../fiber-status.ts'
import type { ConfigEntry } from '../config/types.ts'
import type { PageQuery, PageResult } from '../cordis-facade.ts'

export interface EntryDiagnostic {
  readonly code: string
  readonly message: string
  readonly stack?: string
  readonly missingServices?: readonly string[]
  readonly occurredAt: number
}

export interface EntryRuntimeRecord {
  readonly id: string
  readonly plugin: string
  readonly group?: string
  readonly enabled: boolean
  readonly required: boolean
  readonly whenMatched: boolean
  readonly status: FiberStatus
  readonly epoch: number
  readonly reloadCount: number
  readonly diagnostic?: EntryDiagnostic
  readonly updatedAt: number
}

export interface ReconcileDiffSummary {
  readonly added: readonly string[]
  readonly updated: readonly string[]
  readonly removed: readonly string[]
  readonly unchanged: readonly string[]
  readonly failed: readonly string[]
  readonly durationMs: number
}

/** 聚合自 Cordis 内部状态的权威控制面事件载荷 */
export interface PluginStatusChangedEvent {
  readonly changes: ReadonlyArray<{
    readonly entryId: string
    readonly plugin: string
    readonly group?: string
    readonly previousStatus: FiberStatus | null
    readonly currentStatus: FiberStatus
    readonly epoch: number
    readonly missingServices: readonly string[]
    readonly errorMessage?: string
  }>
  readonly timestamp: number
}

export interface LoaderService {
  /** 将目标 entries 数组对账到当前运行中的 Fiber 树（内部串行化防竞态） */
  reconcile(
    entries: readonly ConfigEntry[],
    options?: { readonly reason?: string },
  ): Promise<ReconcileDiffSummary>

  /** 快捷启停/重载单个条目（经 ctx.config.patch 持久化并自动对账） */
  enableEntry(id: string, actor?: string): Promise<void>
  disableEntry(id: string, actor?: string): Promise<void>
  reloadEntry(id: string): Promise<EntryRuntimeRecord>

  /** 分组级批量启停（运行期覆盖或持久化） */
  setGroupEnabled(group: string, enabled: boolean): Promise<ReconcileDiffSummary>

  /** 查询条目运行快照（返回冻结拷贝，不暴露内部可变 Map） */
  getEntryStatus(id: string): EntryRuntimeRecord | undefined
  listEntries(query?: PageQuery & { readonly group?: string; readonly status?: FiberStatus }): PageResult<EntryRuntimeRecord>

  /** 启动宽限期后审计所有滞留 PENDING 或 FAILED 的条目 */
  auditPending(graceMs?: number): Promise<readonly EntryRuntimeRecord[]>
}
```

```ts
// packages/kernel/src/loader/when-evaluator.ts
export interface WhenEvalContext {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly platform: string
  readonly arch: string
  readonly nodeMajor: number
  readonly mode: 'dev' | 'prod'
  readonly features: Readonly<Record<string, boolean>>
}

export interface CompiledWhenExpression {
  readonly source: string
  evaluate(ctx: WhenEvalContext): boolean
}

/**
 * 纯白名单词法/递归下降解析器：
 * 严禁 eval / new Function，拒绝函数调用与原型链属性 (__proto__/constructor/prototype)
 */
export function compileWhenExpression(source: string): CompiledWhenExpression
```

```ts
// packages/kernel/src/dev/dev-watcher.ts
export const DevHmrAction = {
  IGNORE: 'ignore',
  LOCAL_RELOAD: 'local-reload',
  PROCESS_RESTART: 'process-restart',
} as const

export type DevHmrAction = (typeof DevHmrAction)[keyof typeof DevHmrAction]

export interface DevWatcherOptions {
  readonly enabled: boolean
  readonly watchRoots: readonly string[]
  readonly coreRestartPrefixes: readonly string[]
  readonly debounceMs?: number
  readonly maxLocalReloads?: number
  readonly maxHeapDeltaMb?: number
  readonly maxHeapRatio?: number
  readonly disposeTimeoutMs?: number
}

export interface DevHmrDecision {
  readonly action: DevHmrAction
  readonly changedFiles: readonly string[]
  readonly affectedEntryIds: readonly string[]
  readonly reason: string
}
```

---

## 5. 数据结构、存储与配置项

### 5.1 内存条目槽位表（`ManagedEntrySlot`）

`ctx.loader` 内部维护私有 `Map<string, ManagedEntrySlot>`，对外绝不泄露可变引用：

```ts
interface ManagedEntrySlot {
  readonly id: string
  entry: ConfigEntry
  moduleUrl: string
  pluginExport: unknown
  fiber: FiberHandle | null
  status: FiberStatus
  epoch: number
  reloadCount: number
  whenMatched: boolean
  diagnostic: EntryDiagnostic | undefined
  updatedAt: number
}
```

### 5.2 条目与开发期配置项

| 配置位置 | 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|---|
| `elysia.config.json#entries[i]` | `id` | `string` | 必填 | 全配置唯一稳定 ID（`/^[a-zA-Z0-9._:-]{1,64}$/`） |
| `elysia.config.json#entries[i]` | `plugin` | `string` | 必填 | ESM 包名（如 `@elysia-ai/plugin-adapter-onebot`）或相对项目根的 `.ts`/`.js` 路径 |
| `elysia.config.json#entries[i]` | `enabled` | `boolean` | 必填 | 显式启停开关 |
| `elysia.config.json#entries[i]` | `required` | `boolean` | `false` | 标记为核心必需条目；P4 审计未就绪时触发严格告警或退出 |
| `elysia.config.json#entries[i]` | `group` | `string` | 可选 | 逻辑分组名，用于 WebUI 折叠展示与 `setGroupEnabled` 批量操作 |
| `elysia.config.json#entries[i]` | `when` | `string` | 可选 | 白名单安全条件表达式（如 `"env.NODE_ENV !== 'test' && platform === 'linux'"`） |
| `elysia.config.json#entries[i]` | `filter` | `FilterNode \| string`（在 `kernel` 中按 `unknown` 透传） | 可选 | 独立 Filter AST 对象或表达式字符串，由 `ctx.loader` 作为不透明值透传给 `ctx.filters` 编译并绑定该条目的 Context 作用域（避免 L0→L2 反向导入） |
| `elysia.config.json#entries[i]` | `config` | `Record<string, unknown>` | `{}` | 传给插件的同步 Zod 校验配置对象 |
| CLI / `elysia dev` 选项 | `dev.hmr.maxLocalReloads` | `number` | `25` | 单 Worker 局部 ESM 重载次数上限，触顶自动退出 `51` 重启清零内存 |
| CLI / `elysia dev` 选项 | `dev.hmr.maxHeapDeltaMb` | `number` | `256` | 较基线堆内存净增阈值（MiB），触顶自动重启 |

### 5.3 存储边界

- **数据库写入**：**零写入**（所有条目声明以 `elysia.config.json` 为单一真相源，运行状态仅驻留内存并通过 `plugin/status-changed` 推送）。

---

## 6. 生命周期与并发/异常边界

1. **串行对账队列（Reconcile Queue）**：
   - `ctx.loader.reconcile()` 内部持有单通道串行锁；若短时间内连续触发 3 次 L1 配置提交，仅保留最新一份目标快照并按顺序收敛，杜绝两个 `reconcile` 并发操作同一 `entry.id` 造成重复挂载。
2. **模块解析与导出校验隔离**：
   - `module-resolver.ts` 通过标准 ESM `import.meta.resolve`（相对于部署根目录 `rootDir`）定位插件入口，**禁止路径穿越到非预期系统目录**；
   - 加载后校验默认导出或具名导出是否满足 `definePlugin` 规范（含 `apply` 函数）或继承自 `Service`；不合格模块直接落入 `FiberStatus.FAILED` 并记录 `KERNEL_RECONCILE_FAILED`，不抛未捕获异常打崩主进程。
3. **`entry.filter` 作用域动态绑定与降级**：
   - 当 `entry.filter` 非空时，`ctx.loader` 通过 `ctx.get('filters', true)` 编译 Filter AST 并创建受限作用域子 Context 挂载插件；
   - 若某次部署尚未加载 `@elysia-ai/runtime`（无 `ctx.filters`）而某条目却强行指定了 `filter`，遵循 **Fail-Closed 安全原则**：拒绝放宽成全量匹配，而是让该条目停留在等待 `filters` 的 `PENDING`（或报错诊断），防止未授权群聊被意外放行！
4. **开发态 HMR 的 `instanceof` 分裂与断链兜底**：
   - 若叶子插件 A 导出了自定义类或服务被叶子插件 B 强依赖，当 `DevWatcher` 检测到变更插件属于“被其他条目 `inject` 的服务提供者”时，也会自动将决策从 `LOCAL_RELOAD` 提升为 `PROCESS_RESTART`，避免消费者与提供者之间产生跨模块版本割裂。
5. **生产环境物理防误开**：
   - `DevWatcher` 构造函数强制检查 `if (process.env.NODE_ENV === 'production') throw new ElysiaError(...)`；`elysia start` 入口根本不注册 `DevWatcher`，彻底消除生产跑文件监听与 query-busting 的风险。

---

## 7. 关键测试验收场景

| 测试文件 | 验收场景与断言标准 |
|---|---|
| `loader-reconcile.test.ts` | **最小化 Diff 零波及**：加载 10 个测试条目，仅修改 `entries[3].config`，断言其余 9 个条目的 Fiber `uid`、`epoch` 与 `reloadCount` 完全不变，只有 `entries[3]` 执行了 `fiber.update()`。 |
| `loader-group-and-when.test.ts` | **分组启停与 `when` 过滤**：验证 `setGroupEnabled('community', false)` 精准卸载该组全部条目且不影响 `adapters` 组；验证合法 `when` 表达式按 `env` / `platform` / `mode` 精确筛选。 |
| `when-security.test.ts` | **`when` 沙箱防 RCE 攻击**：喂入 `process.exit(1)`、`constructor.constructor('return process')()`、`env.__proto__`、超深括号嵌套（> 8 层）等 20 条恶意输入，断言 100% 被解析器拒绝并抛出 `CONFIG_VALIDATION_FAILED`，无任何副作用执行。 |
| `loader-isolation-audit.test.ts` | **单条目崩溃隔离 & `plugin/status-changed` 聚合**：同时加载正常插件 A、抛错插件 B（`required: false`）、缺依赖插件 C；断言 A 保持 `active`、B 进入 `failed`、C 停在 `pending`；断言 `plugin/status-changed` 精确推送三者纯字符串 `FiberStatus`；`auditPending()` 准确报告 C 的 `missingServices`。 |
| `dev-hmr-boundaries.test.ts` | **纯 ESM HMR 决策与自动升级验收**：① 修改 `plugins/demo-leaf/index.ts` 返回 `action: 'local-reload'`，旧 Fiber 清理后新版本生效；② 连续局部重载达 25 次后第 26 次自动返回 `action: 'process-restart'`；③ 修改 `packages/runtime/src/index.ts` 直接返回 `action: 'process-restart'`；④ 模拟堆内存超阈值直接返回 `action: 'process-restart'`；⑤ `NODE_ENV=production` 初始化 `DevWatcher` 必抛错拒绝。 |

---

## 8. 设计权衡与常见误区

### 关键设计权衡

1. **受限白名单 `when` 求值器 vs `node:vm` / `eval`**
   - 哪怕是 `node:vm` 在 Node.js 官方文档中也明确标注**不是安全沙箱**（极易逃逸拿到宿主 `process`）。手写 200 行无函数调用、无原型链访问的白名单 AST 求值器，既覆盖 99.9% 的环境开关需求，又从根本上杜绝配置注入 RCE。
2. **诚实承认纯 ESM 模块图无法 GC + 阈值自动升级重启，vs 假装“无限热重载”**
   - 任何宣称纯 ESM 下仅靠 `?t=Date.now()` 就能 7×24 小时无限热重载且不漏内存的方案都是自欺欺人。把“配置热更（零泄漏、生产常开）”和“开发源码热更（有次数/内存红线、触顶 1 秒干净重启）”明确拆成两套机制，是最务实、最可靠的工程方案。

### 开发者常见误区

- **误区 1：把生产环境的 L1 配置热更误当成 HMR**
  - 生产环境修改插件参数、切换数据库 URL、启停条目走的是 `ctx.config` + `ctx.loader`（不重新导入 ESM 模块、0 内存泄漏），完全不需要、也严禁开启 `DevWatcher`。
- **误区 2：在 Node 24 纯 ESM 项目里寻找 `require.cache` 或试图用第三方 loader hook 卸载 ESM**
  - 纯 ESM 不存在 `require.cache`；强行魔改模块加载钩子极易导致跨包 `instanceof` 错乱与原生 addon（如 `better-sqlite3`）崩溃。
- **误区 3：在业务插件或 WebUI 中直接监听 Cordis 私有事件 `internal/status`**
  - `internal/status` 属于内核内部协议（且载荷绑定上游数字 `FiberState`）；外部消费者必须统一订阅标准控制面事件 **`plugin/status-changed`**。
- **误区 4：当 `ctx.filters` 不可用时，默认忽略 `entry.filter` 放行插件**
  - 这会造成严重的安全越权（原本只限测试群的插件突然在全网群生效）；必须严格 Fail-Closed，未就绪时保持 `PENDING` 不予放行。

---

## 关联文档

- 上一篇：[402 · JSONC 配置引擎、三方合并、原子写与 L0/L1 热协调](./402-config-reconciler.md)
- 模块总索引：[40 · 子模块设计总索引](../40-index.md)
- 插件契约与服务登记表：[20-plugin-and-service-api.md](../../20-conventions/20-plugin-and-service-api.md)
- CLI 双进程守护与退出码 51：[451 · CLI、双进程守护与可观测性](../ops/451-cli-daemon-and-observability.md)
