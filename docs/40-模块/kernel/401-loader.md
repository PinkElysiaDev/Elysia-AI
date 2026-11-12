# 401 · loader（启动编排与入口树）

> **一句话**：loader 把 `elysia.json` 里那张"接线图"变成一屋子真的在跑的插件——定位 workspace、读配置、建根 Context、把 entry 变成 fiber、解析每个 entry 指向哪个包、判定哪些是"必须起来"的，最后开门营业。
> **大白话**：它是装修队队长。图纸（elysia.json）上写着"这里装一个开关、那里装一盏灯"，队长负责去仓库把东西领回来（解析包名）、按顺序装上（适配依赖）、通电试一遍；墙上那几个"总闸"（必须激活项）装不上，队长不会硬凑，而是当场停工并指出图纸上哪一行有问题。

---

## 1. 一句话职责

**职责**：把静态配置变成运行中的 fiber 树，并保证配置里声明的"必须激活项"真的活着。

| 做 | 说明 |
|---|---|
| 定位 workspace 与配置文件 | `--cwd` → `ELYSIA_HOME` → 从当前目录向上找 `elysia.json` |
| 八个启动阶段（P0 + 七阶段） | 见 §5；每阶段有明确的失败语义与退出码 |
| entry 树 → fiber 树 | 每个 entry 最多对应**两个** fiber：外层等待壳 + 内层真插件 |
| 入口树 diff | 配置变了只动受影响的那几个 fiber，不做全量重启 |
| 插件解析 | 包名 / 相对路径 / 内置名 三种说明符统一解析成可 import 的 URL |
| 必须激活审计 | 未满足时全树 dispose 并退出（退出码 4） |
| 暴露 `ctx.loader` | 给 CLI、WebUI、hmr 用的运行时句柄 |

**它明确不做什么**：

| 不做 | 归谁 |
|---|---|
| 校验插件配置字段是否合法 | 底座在 fiber 的 `internal/config` 阶段用插件 schema 校验（见 [20-插件契约](../../20-约定/20-插件契约.md)） |
| 校验 JSON 语法、给出行列、版本与回滚 | [402-config](402-config.md) |
| 决定"改哪个字段要重启什么" | [403-hmr](403-hmr.md)（loader 只执行 `update` / `load` / `unload`） |
| 插件内部行为 | 各插件 |
| 进程启停、信号、心跳、重启策略 | [452-守护进程](../ops/452-守护进程.md)（loader 只**请求**退出） |

---

## 2. 架构位置与依赖

### 2.1 位置

loader 是 L1 组装层的**编排者**。它不实现任何业务，只把 kernel 的原语按 entry 树的形状调用一遍。

```
   apps/cli（elysia start）
            │
            ▼
   ┌─────────────────────┐        ┌───────────────┐
   │       loader        │◄──────►│  config (402) │  entry 树读写、语法与结构校验
   └──────┬───────┬──────┘        └───────────────┘
          │       │
          │       └────────────► hmr (403)：监听、分级，调用 loader 的 diff 原语
          │
          ▼
   kernel（Context / Fiber / plugin / effect / isolate）
          │
          ▼
   vendor/cordis-loader（EntryTree / Entry / EntryGroup / resolve）
```

### 2.2 依赖

| 依赖 | 用途 | 是否必需 |
|---|---|---|
| `@elysia-ai/kernel` + `@elysia-ai/kernel/loader` | Context、Fiber、EntryTree 原语 | 必需 |
| `@elysia-ai/config` | 读 entry 树、结构校验、revision、原子写 | 必需 |
| `@elysia-ai/shared` | 错误码、常量、路径工具 | 必需 |
| `chokidar` | **不直接依赖**——文件监听由 [403-hmr](403-hmr.md) 负责 | 否 |

包级依赖白名单见 [13-依赖规则](../../10-架构/13-依赖规则.md) §2：`loader` 允许 `kernel`、`config`、`shared`，禁止 `hmr`（hmr 反过来依赖 loader，避免环）。

**关键约束**：loader 通过 `ctx.config` 服务拿 entry 树，**自己不打开 `elysia.json`**。这样"配置从哪来"只有 402 一个答案；测试里换成内存树也不用改 loader。

### 2.3 `ctx.loader` 的上线时机

`ctx.loader` 在 P2 阶段 provide，带 `[Service.check]`：P3 之前报告"未就绪"，因此 `inject: ['loader']` 的插件会等到 entry 树套用之后才激活。这保证了任何插件读 `ctx.loader.entries()` 时拿到的是**完整**的树，而不是半成品。

---

## 3. 对外 API

### 3.1 `LoaderService`

```ts
import type { Context, Fiber, Disposable } from '@elysia-ai/kernel'

export interface LoaderService {
  /** workspace 绝对路径（`data/` 的父目录） */
  readonly workspace: string
  /** 配置文件绝对路径 */
  readonly configFile: string
  /** 本次启动的时间戳（ms），用于启动耗时与日志对齐 */
  readonly bootAt: number
  /** 当前阶段：0..7，8 表示已启动完成 */
  readonly phase: number

  /** 当前 entry 树的只读快照（按 id 索引；group 子 entry 用 `父id:子id`） */
  entries(): ReadonlyMap<string, EntrySnapshot>
  /** 某个 entry 对应的内层 fiber */
  fiberOf(id: string): Fiber | undefined
  /** 全部 fiber 快照，供 WebUI 插件状态表使用 */
  fibers(): readonly FiberSnapshot[]

  /** 单 entry 操作，返回可撤销 / 可等待句柄 */
  load(id: string): Promise<Fiber>
  unload(id: string): Promise<void>
  update(id: string, config: unknown): Promise<Fiber>
  /** 按树 diff 批量收敛到目标树（hmr 的主入口） */
  reconcile(target: EntryTreeInput): Promise<ReconcileResult>

  /** 请求进程退出（真正实现由宿主注入） */
  exit(code: ExitCode, reason: string): void

  /** 重跑"必须激活审计"，返回报告；不会自动退出 */
  audit(): Promise<AuditReport>
}

export type ExitCode = 0 | 1 | 2 | 3 | 4 | 5 | 51 | 52
```

### 3.2 快照类型

```ts
export interface EntrySnapshot {
  readonly id: string
  readonly plugin: string
  readonly config: unknown
  readonly inject: Record<string, unknown>
  readonly isolate: Record<string, true | string>
  readonly disabled: boolean
  readonly required: boolean
  /** adapter 与普通插件的区别只影响展示，不影响生命周期 */
  readonly kind: 'plugin' | 'adapter'
  readonly state: 'idle' | 'loading' | 'active' | 'failed' | 'disabled'
  readonly error?: { code: string; message: string; pointer?: string }
}

export interface FiberSnapshot {
  readonly uid: number | null
  readonly entryId: string | null
  readonly name: string
  readonly state: 'PENDING' | 'LOADING' | 'ACTIVE' | 'FAILED' | 'UNLOADING' | 'DISPOSED'
  readonly epoch: string
  readonly effectCount: number
  readonly since: number
}

export interface ReconcileResult {
  readonly added: readonly string[]
  readonly removed: readonly string[]
  readonly updated: readonly string[]
  readonly rebuilt: readonly string[]      // inject / plugin 变了，整体重建
  readonly unchanged: readonly string[]
  readonly failed: readonly { id: string; code: string; message: string }[]
  /** 需要 worker 或进程重启才能生效的项（交给 hmr / 守护进程） */
  readonly restartRequired: readonly { id: string; field: string; level: 'L2' | 'L3' }[]
}

export interface AuditReport {
  readonly ok: boolean
  readonly missing: readonly { id: string; reason: string; pointer?: string }[]
  readonly degraded: readonly { id: string; reason: string }[]
}
```

### 3.3 `resolveEntryPlugin()`：插件说明符解析

```ts
export type PluginSpecifier =
  | { kind: 'package'; specifier: string; resolved: string }
  | { kind: 'relative'; specifier: string; resolved: string }
  | { kind: 'builtin'; specifier: string; resolved: string }

export function resolveEntryPlugin(
  plugin: string,
  baseUrl: string,
  options?: { allowBuiltin?: boolean },
): Promise<PluginSpecifier>
```

规则见 §4.4。

### 3.4 `EntryTreeInput`：与 402 共享的契约形状

```ts
/** 402 产出的、已通过结构校验的 entry 树；loader 只读它 */
export interface EntryTreeInput {
  readonly plugins: readonly EntryInput[]
  readonly adapters: readonly EntryInput[]
}

export interface EntryInput {
  /** 配置里的 map key */
  id: string
  /** 包名 / 相对路径 / `builtin:` 名 */
  plugin: string
  config?: unknown
  inject?: Record<string, unknown>
  isolate?: Record<string, true | string>
  disabled?: boolean
  /** 默认为 false；缺省时按 loader.entryDefaults.required */
  required?: boolean
  /** 过滤器表达式，原样透传给 runtime 的 filter compiler，loader 不解析 */
  filter?: unknown
  /** 人类注释，loader 忽略 */
  $comment?: string
  /** group 插件的子 entry（config 此时必须是数组） */
  children?: readonly EntryInput[]
}
```

**注意分工**：`elysia.json` 的 `plugins` / `adapters` 是两个"键为实例 id 的对象"（见 [23-配置约定](../../20-约定/23-配置约定.md) §3），402 负责把它们**规范化成数组**并补齐 `id`、做结构校验；loader 只消费 `EntryTreeInput`，不重复校验字段。字段内容（`config.token` 是不是字符串）由插件自己的 schema 在 fiber 的 `internal/config` 阶段校验。

---

## 4. 数据结构

### 4.1 entry 在配置文件里长什么样

```json
{
  "adapters": {
    "onebot-main": {
      "plugin": "@elysia-ai/plugin-adapter-onebot",
      "config": { "mode": "ws-reverse", "port": 6700, "selfId": "10001" }
    }
  },
  "plugins": {
    "fs-tools": {
      "plugin": "@elysia-ai/plugin-tool-fs",
      "disabled": false,
      "required": true,
      "inject": { "database": null },
      "config": { "root": "./workspace" },
      "filter": { "$or": [{ "$eq": [{ "$": "guildId" }, "123"] }] },
      "$comment": "只在这个群里开文件工具"
    }
  }
}
```

| 字段 | 必需 | 语义 | 校验归属 |
|---|---|---|---|
| map key | 是 | entry 的稳定 id；**不允许含 `:`**（`:` 是跨层分隔符） | 402 |
| `plugin` | 是 | 模块说明符；见 §4.4 | loader |
| `config` | 否 | 传给插件；`group` 插件时必须是子 entry 数组 | loader（形状）+ 插件 schema（内容） |
| `inject` | 否 | 补充/覆盖插件的 `static inject`；值可为 `null` 或 intercept 配置 | loader |
| `isolate` | 否 | `true` = 私有副本（后缀 `#<id>`）；字符串 = 命名共享域（后缀 `@<label>`） | loader |
| `disabled` | 否 | 禁用；entry 保留但不建 fiber | loader |
| `required` | 否 | **必须激活**；不满足时审计失败 | loader |
| `filter` | 否 | 过滤器表达式，加载期编译 | runtime（filter compiler） |
| `$comment` | 否 | 注释，loader 忽略 | — |

`adapters` 与 `plugins` 的差别只有一点：`adapters` 里的 entry 期望提供 `Bot` 能力，在 P5 会等它登录；两者的 fiber 生命周期完全相同。**为什么分两张表**：WebUI 的"平台"页与"插件"页是两类操作，"至少要配一个适配器"这类检查也只想扫适配器。

### 4.2 id 语义

| 规则 | 说明 |
|---|---|
| 唯一性 | 同一张表内唯一；group 子 entry 跨层用 `:` 拼接后全局唯一（`grp:a`） |
| 字符集 | `[a-z0-9][a-z0-9_-]*`，长度 ≤ 64；**禁止空格、`.`、`:`、`/`** |
| 稳定性 | id 是 diff 的主键。**改 id = 删一个 + 加一个**，会触发卸载与重新加载 |
| 层级 | group 的子 entry id 只在组内唯一；对外寻址用全路径 |
| 大小写 | 区分大小写，但 lint 要求全小写（避免 `Help` / `help` 两个实例） |

### 4.3 匿名 entry 的问题与取舍

cordis 上游允许省略 id 并在读文件时自动补，"同父 + 同位置"的匿名 entry 会沿旧 id 续命。Elysia-AI **不采用**这个机制：

| 方案 | 优点 | 缺点 |
|---|---|---|
| 自动补 id（上游做法） | 文件简洁 | 续命规则复杂；在中间插一行会让后面全部重载；用户无法引用这个 entry |
| **要求显式 id**（本项目） | diff 稳定、可寻址、WebUI 能直接定位 | 文件稍长；模板与 `elysia config add` 必须自动生成一个好 id |

实现上：402 在 `elysia config add` 时生成 `<包名末段>-<4位随机>`，并在写回前检查冲突。手写文件缺 id → 结构校验失败，错误提示"给这个插件起个名字，例如 `fs-tools`"。

### 4.4 插件说明符解析（三种）

| 形态 | 例 | 解析方式 | 备注 |
|---|---|---|---|
| **包名** | `@elysia-ai/plugin-tool-fs` | 以 `configFile` 所在目录为基准做 `import.meta.resolve`；失败回退 Node 原生 `import()` 解析 | 裸包名必须解析到**用户项目**的 `node_modules`，不是框架自己的 |
| **相对路径** | `./plugins/echo/index.ts` | 以 `configFile` 目录为 `baseUrl`；Windows 盘符路径先转 `file://` URL | 支持 `.ts` 直跑（Node 24 type-stripping） |
| **内置名** | `builtin:webui` | 查 `BUILTIN_PLUGINS` 表 | 默认禁止用户使用（`loader.allowBuiltin: false`） |

导出归一化（三形态统一）：

1. 具名导出 `plugin` 优先于默认导出（兼容 `export const plugin = {...}`）；
2. 默认导出是函数 → 函数插件；
3. 默认导出是有 `apply` 方法的对象 → 对象插件；
4. 默认导出是类（`typeof === 'function'` 且 `prototype.apply` 或构造函数形态）→ 类插件；
5. 其余 → `LOADER_INVALID_PLUGIN`，错误信息必须打印**实际拿到的类型**（`got object without apply`）。

### 4.5 `Entry` 与它的两个 fiber

```
Entry(id='llm', inject={ anthropic: null })
  └─ outerFiber（'loader:outer'）   ← 只声明 inject 的等待壳
       └─ innerFiber                ← 依赖就绪后才建
Entry(id='commands', inject={})
  └─ innerFiber ── ACTIVE           ← 无依赖，直接建
```

**为什么要有壳**：依赖消失时只卸载到壳这一层，内层是壳的子 fiber；依赖回来时壳还活着，内层原位重建，`entry.innerFiber` 的引用也能被 loader 追踪。没有壳的话，一次依赖抖动就会让 entry 从树上"消失再出现"，diff 会误判成"删除 + 新增"，进而丢掉 entry 的其它状态。

### 4.6 `EntryTreeInput` → 内部结构的映射

| 输入 | 内部 | 说明 |
|---|---|---|
| map key → `id` | `Entry.id` | 唯一键 |
| `plugin` | `Entry.name` | 参与"plugin 变了就整体重建"的判定 |
| `inject` | `Entry.inject` | 决定是否需要 outerFiber |
| `isolate` | ctx 原型链上的隔离符号映射 | 见 §4.7 |
| `children` | 子 `EntryGroup` | group 插件的 `config` 即子数组 |

### 4.7 isolate 的落地

| 声明 | 效果 |
|---|---|
| `{"database": true}` | 该 entry 的 ctx 上 `database` 换成**私有符号**（`#<entryId>`）；子树继承这个域 |
| `{"database": "shared-a"}` | 换成命名符号（`@shared-a`）；所有声明同一 label 的 entry 看到**同一个**服务 |
| 未声明 | 沿用外层（父 entry / 根）的服务视图 |

隔离是**单向**的：内层看得到外层（除非内层覆盖），外层看不到内层。切换 isolate 时依次做：生成新符号映射 → 算服务 diff → 换 ctx 原型链 → 重载 fiber → 把旧实现搬到新符号 → 通知依赖方 → 清理空域。

---

## 5. 生命周期

### 5.1 启动阶段（P0 准备 + P1–P7 七阶段）

命名与 [14-生命周期](../../10-架构/14-生命周期.md) §1 保持一致：P0 是准备步（确定"在哪启动"），P1–P7 是七个正式阶段。

| # | 阶段 | 谁做 | 失败语义 |
|---|---|---|---|
| **P0** | **定位 workspace** | `--cwd` → `ELYSIA_HOME` → 从 `process.cwd()` 向上找 `elysia.json`（最多 8 层）；`ELYSIA_CONFIG` 可直接指定文件，优先级最高 | 找不到 → `LOADER_NO_CONFIG`，打印搜索过的路径，**退出码 1** |
| **P1** | **读配置** | 委托 `ctx.config.load()`；返回 `EntryTreeInput` + revision 号 | 语法/schema 错 → 打印 `file:line:col` + JSON Pointer，**退出码 2**，不启动 |
| **P2** | **建根 Context** | `new Context()` → provide logger/events → `ctx.plugin(LoaderPlugin)` 让 `ctx.loader` 上线 | 建不起来 = 框架级故障，**退出码 3**（守护进程退避重启） |
| **P3** | **套用 entry 树** | 按树序逐个建 Entry（不等待激活）；`disabled` 的只登记不建 fiber | 单个 entry 结构非法 → 记录并跳过；`required` 由 P6 兜底 |
| **P4** | **解析依赖与激活** | 静态检查 inject 图：成环 → `KERNEL_CIRCULAR_INJECT` 列完整环；然后 fiber 自行 PENDING→LOADING→ACTIVE | 成环 = 硬失败（**退出码 2**，属配置错误、不重启）；缺失服务 = 继续等 |
| **P5** | **服务就绪** | 数据库迁移、适配器登录、调度器启动、agent 服务注册；等所有 fiber 稳定或 `settleTimeout` 到期 | 数据库失败 = 致命（退出码 3）；适配器失败 = 降级（记 warn，可重试） |
| **P6** | **必须激活审计** | 跑 `audit()`：`required: true` 的 entry 必须 ACTIVE | 失败 → 全树 dispose → **退出码 4**；`strictBoot: false` 时降级 |
| **P7** | **对外服务** | 打开 WebUI 监听、CLI 打印就绪、守护进程心跳开始 | 端口占用 → **退出码 5**；WebUI 起不来但 CLI 可用 → warn 并继续 |

**P5 的"稳定"定义**：没有 fiber 处于 LOADING/UNLOADING，且 PENDING 集合在 `settleTimeout` 内不再变化。PENDING 不算失败——它只是"服务还没来"。

**为什么 P5 与 P6 分开**：适配器登录可能耗时数秒（网络握手），而审计只关心 fiber 是否 ACTIVE。混在一起会让"WebUI 必须等 QQ 登录成功"变成事实，违反"WebUI 是标配、平台是可选项"的定位。

**为什么 P7 在 P6 之后**：必须先确认"必须有的都有"，再开门。开门后才发现缺东西，用户看到的是一个残缺界面，而错误已经被埋进日志。

### 5.2 单 entry 的状态迁移

| 从 | 触发 | 到 | 做什么 |
|---|---|---|---|
| `idle` | P3 建 Entry | `loading` | 解析模块 → 设 ctx 原型链（isolate）→ 有 inject 就建 outerFiber |
| `loading` | 插件函数正常返回 | `active` | 登记 `entry.innerFiber`；发 `loader/entry` |
| `loading` | 插件函数抛错 | `failed` | 记录 error；`required` 项进入 P6 失败清单 |
| `loading` | `disabled` 变 true | `disabled` | 卸载并保留 entry |
| `active` | 仅 `config` 变（L0/L1） | `active` | L0 换引用 / L1 `innerFiber.update(config)`，**不重建** |
| `active` | `inject` / `plugin` 变 | `loading` → `active` | **整体重建**（`init(dispose())`） |
| `active` | entry 从树中删除 | （消失） | `dispose()` 并等待回滚完成 |
| `failed` | 再次 `load(id)` | `loading` | 唯一复活通道（等价于 fiber 的 `update`） |

### 5.3 启动时长预算

| 阶段 | 目标 | 超预算怎么办 |
|---|---|---|
| P0–P1 | < 30ms | — |
| P2–P3 | < 50ms | — |
| P4 | < 10ms（纯内存图检查） | — |
| P5 | ≤ `settleTimeout`（默认 10s） | warn + 列出未就绪清单，继续 |
| P6 | < 20ms（审计） | 按 `strictBoot` 处理 |
| P7 | < 50ms（监听 + 就绪日志） | 端口占用退出码 5 |

总目标：**单进程、单 SQLite、默认插件集冷启动 < 2s**（见 [00-项目定位](../../00-总纲/00-项目定位.md) §6）。

### 5.4 退出路径

loader 不直接 `process.exit()`，只调 `this.exit(code, reason)` 并发 `loader/exit` 事件；实现由宿主注入（CLI 或测试夹具）。这样测试里能"记录并断言退出码"，不需要真的杀进程。

| 码 | 含义 | 守护进程行为（[14-生命周期](../../10-架构/14-生命周期.md) §7） |
|---|---|---|
| 0 | 正常退出 | 不重启 |
| 1 | 启动参数/路径错误 | 不重启 |
| 2 | 配置校验失败 | 不重启，打印修复建议 |
| 3 | 底座初始化失败 | 退避重启（最多 3 次） |
| 4 | 必须激活审计失败 | 不重启 |
| 5 | 端口占用 | 不重启 |
| 51 | 请求全量重载（L2/L3） | 立即拉起新 worker |
| 52 | 请求真正退出（`elysia stop`） | 不重启 |

---

## 6. 配置项

`elysia.json` 的 `loader` 段：

```json
{
  "loader": {
    "strictBoot": true,
    "settleTimeout": 10000,
    "preload": [],
    "deny": [],
    "allowBuiltin": false,
    "maxEntries": 500,
    "entryDefaults": { "required": false }
  }
}
```

| 字段 | 类型 | 默认 | 等级 | 说明 |
|---|---|---|---|---|
| `loader.strictBoot` | `boolean` | `true` | L3 | 审计失败时是否退出进程（`false` 时降级并写审计） |
| `loader.settleTimeout` | `integer`（ms） | `10000` | L2 | P5 等待稳定的上限 |
| `loader.preload` | `string[]` | `[]` | L3 | entry 树之前按序预加载的包（注册框架级服务，如 database） |
| `loader.deny` | `string[]` | `[]` | L1 | 禁止加载的包名，支持 glob（`@evil/*`） |
| `loader.allowBuiltin` | `boolean` | `false` | L1 | 是否允许用户在 entry 里写 `builtin:` |
| `loader.maxEntries` | `integer` | `500` | L1 | entry 总数上限，超限启动失败 |
| `loader.entryDefaults.required` | `boolean` | `false` | L0 | 未写 `required` 时的默认值 |

**`deny` 的动机**：`elysia.json` 可能来自模板、市场或 agent 生成。denylist 是配置层面唯一能表达"无论怎么写，这个包就是不许跑"的开关——比事后审计有用。

**为什么没有 `loader.timeout` 之类的全局超时**：每个阶段的超时语义不同（P1 是文件 I/O，P5 是网络握手），一个全局超时只能取最松的那个，等于没设。

---

## 7. 事件与扩展点

### 7.1 loader 发出的事件

| 事件 | 模式 | 载荷 | 时机 |
|---|---|---|---|
| `loader/phase` | `emit` | `{ phase: number; name: string }` | 每个阶段开始（CLI 进度条、启动耗时统计） |
| `loader/entry` | `emit` | `EntrySnapshot` | entry 状态变化（建 / 激活 / 失败 / 删除） |
| `loader/reconcile` | `emit` | `ReconcileResult` | 一次 diff 收敛完成 |
| `loader/audit` | `emit` | `AuditReport` | 审计完成（P6 与手动 `audit()` 都发） |
| `loader/exit` | `emit` | `{ code: ExitCode; reason: string }` | 请求退出时 |

事件命名遵循 [22-事件与中间件](../../20-约定/22-事件与中间件.md) §1.3 的 `<域>/<动作>` 规范。

### 7.2 扩展点

| 想扩展 | 做什么 | 说明 |
|---|---|---|
| 新的插件来源（如从 URL 加载） | 实现 `PluginResolver` 注册到 `loader.resolvers` | 解析顺序：自定义 → 内置 → 包名 → 相对路径 |
| 启动期额外检查 | `ctx.on('loader/phase', ...)` 在指定阶段检查，失败时 `ctx.loader.exit(2, ...)` | 例："必须配了至少一个适配器" |
| 自定义 entry 字段 | 在 `elysia.schema.json` 的 schema 里加；402 透传；插件自己从 `config` 读 | loader 不认识业务字段 |
| 干预 diff 粒度 | 在插件上声明 `static reloadHint = 'rebuild'` | 强制"config 变了也整体重建"（有些插件无法热更新配置） |
| 订阅启动完成 | 监听 `loader/phase` 的 `phase === 8`（或 `phase === 7` 完成） | 比"猜某个服务何时就绪"可靠 |

---

## 8. 错误处理与降级

### 8.1 错误码

| 码 | 何时 | 退出码 |
|---|---|---|
| `LOADER_NO_CONFIG` | P0 找不到 `elysia.json` | 1 |
| `LOADER_CONFIG_INVALID` | P1 解析/校验失败（含行列与 pointer） | 2 |
| `LOADER_ENTRY_INVALID` | entry 结构非法（缺 `plugin`、id 含 `:` 或 `.`、group 的 config 不是数组） | 2（P1 时）/ 记录（运行期 diff 时） |
| `LOADER_UNKNOWN_BUILTIN` | `builtin:` 名不在表里 | 2 |
| `LOADER_INVALID_PLUGIN` | 模块导出不是合法插件形态 | 记录 → entry `failed` |
| `LOADER_MODULE_NOT_FOUND` | 包名/路径解析失败 | 记录 → entry `failed`（错误必须带配置文件位置栈） |
| `LOADER_DENIED` | 命中 `loader.deny` | 记录 → entry `failed` + 审计 |
| `LOADER_TOO_MANY_ENTRIES` | 超过 `maxEntries` | 2 |
| `LOADER_REQUIRED_MISSING` | 审计失败 | 4 |
| `LOADER_PORT_IN_USE` | P7 端口被占用 | 5 |
| `LOADER_PRELOAD_FAILED` | `loader.preload` 里某项失败 | 3 |

### 8.2 分阶段失败策略

| 阶段 | 姿态 | 理由 |
|---|---|---|
| P0 | **硬失败** | 没有配置文件就没有任何可做的事 |
| P1 | **硬失败** | 配置错必须让人看见；静默用默认值会让"我改了但它没生效"变成常态 |
| P2 | **硬失败**（退避重启） | 底座起不来，重启可能是瞬时资源问题 |
| P3 | **软失败**（记录并跳过该 entry） | 一个插件的结构错误不该拖垮整机 |
| P4 | **成环硬失败 / 缺失软失败** | 成环是设计错误，永不自愈；缺失可能只是顺序问题 |
| P5 | **数据库硬失败 / 适配器软失败** | 平台登录依赖外部网络，不能让本地功能陪葬 |
| P6 | **按 `strictBoot`** | 必须激活项是运维对"这台机器必须干嘛"的承诺 |
| P7 | **端口硬失败 / WebUI 软失败** | CLI 仍可用；WebUI 挂了不该让 bot 掉线 |

### 8.3 降级路径

| 情况 | 降级行为 |
|---|---|
| `loader.preload` 某项失败 | 硬失败（preload 是框架级依赖，如 database） |
| 某 entry import 抛语法错误 | entry `failed`，其余继续；`elysia doctor` 指出该 entry |
| `settleTimeout` 到了还有 PENDING | warn + 列出 `{id, 缺的服务名}`，继续启动 |
| `strictBoot: false` 且审计失败 | error 摘要 + 写 `audit_logs`（`action: 'boot.degraded'`），继续 |
| WebUI 端口被占用 | warn，跳过 WebUI，不退出 |

**为什么不给"跳过 P1"的开关**：配置错就启动，等于把错误推迟到运行时以更难看的方式爆出来（token 变成 `undefined` → 平台 401）。宁可现在挡住。

---

## 9. 与其他模块的边界

| 邻居 | loader 负责 | 邻居负责 | 交界物 |
|---|---|---|---|
| [400-kernel](400-kernel.md) | 调用 `ctx.plugin` / `ctx.isolate` / `ctx.intercept` | 提供这些原语与 Fiber 状态机 | `Fiber`、`Effect` |
| [402-config](402-config.md) | 消费 `EntryTreeInput`；调 `config.load()` / `config.commit()` | 读文件、语法与结构校验、revision、原子写 | `EntryTreeInput`、`ConfigSnapshot` |
| [403-hmr](403-hmr.md) | 提供 `reconcile` / `load` / `unload` / `update` | 决定"何时调哪个"、重载分级、三阶段重载 | `ReconcileResult` |
| [450-可观测性](../ops/450-可观测性.md) | 发 `loader/phase` 等事件 | 记录启动耗时、审计写库 | `EntrySnapshot` |
| [452-守护进程](../ops/452-守护进程.md) | 调 `exit(code, reason)` | 实现退出、重启、心跳 | 退出码协议 |
| runtime / agent 各模块 | 按 entry 加载它们 | 各自的服务与事件 | `ctx.loader.entries()` |

**边界纪律**：

- loader **不认识**任何具体插件名——`webui`、`adapter-onebot` 只出现在 `builtin:` 表与模板里，不出现在 loader 逻辑里。
- loader **不解析** `filter` 字段的内容，整块交给 runtime 的 filter compiler；编译失败时由 runtime 抛错，loader 只负责把错误挂到该 entry 上。
- config **不调用** `ctx.plugin`——它只产出树，执行永远是 loader 的事。

---

## 10. 测试要点

| # | 用例 | 断言 |
|---|---|---|
| 1 | 最小启动 | `elysia.json` + 一个 entry → `loader/phase` 事件按 P0…P7 顺序发出 |
| 2 | 找不到配置 | 退出码 1，错误信息列出搜索过的 8 个路径 |
| 3 | 配置语法错 | 退出码 2，错误含 `file:line:col` 与 JSON Pointer |
| 4 | 单 entry 抛错 | 该 entry `failed`，其余 entry 仍 ACTIVE，进程不退出 |
| 5 | 依赖注入 | `inject: ['database']` 的 entry 在 database ACTIVE 后才 ACTIVE |
| 6 | 依赖缺失 | entry 停在 PENDING；`settleTimeout` 后 warn；进程继续 |
| 7 | 依赖成环 | P4 硬失败（退出码 3），错误列出完整环 `a → b → c → a` |
| 8 | 必须激活缺失 | `required: true` 的 entry failed → 退出码 4，`loader/audit` 载荷含 id |
| 9 | `strictBoot: false` | 同上但继续运行，并写一条 `boot.degraded` 审计 |
| 10 | 显式 id 校验 | 缺 id / id 含 `:` / 含 `.` → `LOADER_ENTRY_INVALID`，提示如何命名 |
| 11 | id 改名 | 改 id → 表现为 remove + add，旧 fiber DISPOSED、新 fiber ACTIVE |
| 12 | 仅改 config | 断言 `entry.innerFiber.uid` **不变**、config 引用已换 |
| 13 | 改 inject | 断言整体重建（uid 变），新 fiber 的 inject 生效 |
| 14 | 改 plugin | 同 id 换包 → dispose 旧 + 建新，`ReconcileResult.rebuilt` 含该 id |
| 15 | disabled 切换 | true → fiber 卸载但 entry 保留；false → 重新加载 |
| 16 | isolate 私有 | 两个 entry 各声明 `{"database": true}` → 两个独立实例 |
| 17 | isolate 共享 | 两个 entry 声明同一 label → 同一个实例 |
| 18 | 说明符解析 | 包名/相对路径/`builtin:` 三形态各 1 例；未知 builtin 报 `LOADER_UNKNOWN_BUILTIN` |
| 19 | `loader.deny` | 命中 denylist 的 entry 不加载，且有一行 error 日志 |
| 20 | `maxEntries` | 超限启动失败，错误给出实际数量 |
| 21 | 冷启动耗时 | 默认插件集 < 2s（进 CI 的 performance 用例） |
| 22 | reconcile 幂等 | 连续 100 次树 diff 与一次性 diff 结果等价 |
| 23 | 退出协议 | `exit(51)` 不直接 kill 进程，`loader/exit` 事件被测试夹具捕获 |
| 24 | 端口占用 | 占用 `webui.port` 后启动 → 退出码 5，错误含端口与占用进程提示 |

---

## 11. 反模式 / 禁止事项

1. ❌ **loader 自己 `fs.readFileSync('elysia.json')`** —— 必须经 402，否则 revision、原子写、脱敏全部绕过。
2. ❌ **在 P1 阶段调用 `ctx.plugin`** —— 建 fiber 是 P3 的事；提前建会让"配置错"和"插件错"混在一起。
3. ❌ **用数组下标当 entry 身份** —— 用户在中间插一行，后面全部错位重载。
4. ❌ **在 id 里放 `:` 或 `.`** —— 跨层寻址会解析错父节点；`.` 与包名路径混淆。
5. ❌ **给每个 entry 都强制加 outerFiber** —— 无 `inject` 的 entry 多一层壳，纯浪费，且让 PENDING 语义模糊。
6. ❌ **吞掉 import 错误只打 debug** —— "包不存在"是最常见的用户错误，必须 `error` 且提示"检查 `package.json` 依赖"。
7. ❌ **让 `required` 默认 `true`** —— 所有插件都成硬依赖，缺一个可选插件就无法启动。
8. ❌ **在 loader 里写"某插件的特殊逻辑"**（`if (plugin === 'webui') ...`）—— 需要特殊行为就加通用 entry 字段或插件元数据。
9. ❌ **直接 `process.exit()`** —— 必须走 `exit()`，否则测试拦不住、守护进程接不了。
10. ❌ **reconcile 时全量卸载重建** —— 违反 [02-六痛点对策](../../00-总纲/02-六痛点对策.md) 的"变更粒度可控"；diff 必须按 id 精确到 entry。

---

## 12. 未决事项

### 12.1 `required` 的粒度：entry 级还是"能力级"

| 候选 | 优点 | 缺点 |
|---|---|---|
| **A. entry 级 `required: true`**（当前） | 简单可解释：写在哪一行就管哪一行 | 表达不了"至少有一个适配器活着"这类**集合**约束 |
| **B. 增加 `requirements` 段**：`{"atLeastOne": ["adapters.*"]}` | 能表达真实运维需求（"至少要有一个平台能收发"） | schema 变复杂；错误信息要说清"哪个集合不满足"，实现成本高 |

倾向 A + 轻量补充：`loader.requireAdapters: boolean`（默认 `false`），只为"至少一个适配器 ACTIVE"这一个最常见场景开后门。B 排到 M4。

### 12.2 是否支持"运行时插入 entry 但不写文件"

当前所有 entry 变更都要求经 402 落盘（`config.commit()`）；hmr 的三阶段重载中途失败时需要回滚到"上一次合法树"。

| 候选 | 优点 | 缺点 |
|---|---|---|
| **A. 严格：先落盘再生效**（当前） | 文件永远等于运行态，重启后行为可复现 | 只读文件系统上热重载能力整体失效 |
| **B. 内存态优先，落盘异步** | 只读环境仍可热重载 | 文件与运行态可能不一致；"重启后为什么变了"难以解释 |

倾向 A；只读文件系统时**显式禁用**热重载并在 WebUI 标注 `read-only`，而不是偷偷跑内存态。

### 12.3 P5 的超时是否要按适配器分别配置

当前只有一个 `settleTimeout`。若某个平台登录就是慢（企业内网 + 飞书），全局 10s 可能不够；但按 entry 配超时要引入新字段 `entry.timeout`。

倾向：先不加，等真实案例。临时绕过办法是把该适配器标成 `required: false`（它本来就该是），慢登录只影响它自己。
