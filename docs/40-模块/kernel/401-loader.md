# 401 · loader（启动编排与入口树）

> **一句话**：loader 把 `elysia.json` 里那张"接线图"变成一屋子真的在跑的插件——它负责定位 workspace、读配置、建根 Context、把 entry 树套成 fiber 树、解析每个 entry 指向哪个包、判定哪个插件是"必须起来"的，最后把整套东西跑起来。
> **大白话**：它是装修队队长。图纸（elysia.json）上说"这里装一个开关、那里装一盏灯"，队长负责去仓库把对应的东西领回来（解析包名）、按顺序装上（适配依赖）、通电试一遍；墙上那几个"总闸"（必须激活项）要是装不上，队长不会硬凑，而是当场停工并告诉你哪一行图纸有问题。

---

## 1. 一句话职责

**职责**：把静态配置变成运行中的 fiber 树，并保证"配置里声明的必须激活项"真的活着。

| 做 | 说明 |
|---|---|
| 定位 workspace 与配置文件 | 从 `--cwd` / `ELYSIA_HOME` / 当前目录向上找 `elysia.json` |
| 七个启动阶段 | 见 §5；每一阶段都有明确的失败策略 |
| entry 树 → fiber 树 | 每个 entry 最多对应**两个** fiber：外层等待壳 + 内层真插件 |
| 入口树 diff | 配置变了只动受影响的那几个 fiber，不做全量重启 |
| 插件解析 | 包名 / 相对路径 / 内置名 三种说明符统一解析成可 import 的 URL |
| 必须激活审计 | `required: true` 的 entry 起不来 → 启动失败（可配为降级） |
| 暴露 `ctx.loader` | 给 CLI、WebUI、hmr 用的运行时句柄 |

**它明确不做什么**：

| 不做 | 归谁 |
|---|---|
| 校验配置字段是否合法 | [402-config](402-config.md)（loader 只校验 entry 的**结构**） |
| 决定"改哪个字段要重启什么" | [403-hmr](403-hmr.md)（loader 只执行 `update` / `plugin` / `unplugin`） |
| 写文件、生成 revision | [402-config](402-config.md) |
| 插件内部行为 | 各插件 |
| 进程启停、信号、退出码 | [452-守护进程](../ops/452-守护进程.md)（loader 只**请求**退出） |

---

## 2. 架构位置与依赖

### 2.1 位置

loader 是 L1 组装层的**编排者**。它自己不实现任何业务，只是把 kernel 的原语按 entry 树的形状调用一遍。

```
   apps/cli（elysia start）
            │
            ▼
   ┌─────────────────────┐        ┌───────────────┐
   │       loader        │◄──────►│  config (402) │  entry 树读写与结构校验
   └──────┬───────┬──────┘        └───────────────┘
          │       │
          │       └────────────► hmr (403)：监听、分级、调用 loader 的 diff 原语
          │
          ▼
   kernel（Context / Fiber / plugin / effect）
          │
          ▼
   vendor/cordis-loader（EntryTree / Entry / EntryGroup / resolve）
```

### 2.2 依赖

| 依赖 | 用途 | 是否必需 |
|---|---|---|
| `@elysia-ai/kernel` + `@elysia-ai/kernel/loader` | Context、Fiber、EntryTree 原语 | 必需 |
| `@elysia-ai/config` | 读 entry 树、结构校验、revision、原子写（**只经接口，不直接读文件**） | 必需 |
| `@elysia-ai/shared` | 错误码、常量、路径工具 | 必需 |
| `chokidar` | 不直接依赖——文件监听从 hmr 传入回调 | 否 |

**关键约束**：loader 通过 `ctx.config` 服务拿 entry 树，**不自己打开 `elysia.json`**。这样"配置从哪来"只有 402 一个答案；测试里换成内存树也不用改 loader。

### 2.3 `ctx.loader` 服务的依赖关系

`ctx.loader` 在 S3 阶段 provide；`inject: ['loader']` 的插件会等到 loader 自检完成后才激活（靠 `[Service.check]` 报告"还没就绪"）。因此顺序是：**loader 先 ACTIVE → 其他插件陆续 ACTIVE → loader 的 S7 打开 WebUI**。这也是为什么 WebUI 能看到"启动中的插件"，而不是空白页。

---

## 3. 对外 API

### 3.1 `LoaderService`

```ts
import type { Context, Fiber, Disposable } from '@elysia-ai/kernel'

export interface LoaderService {
  /** 当前 workspace 绝对路径（data 目录的父目录） */
  readonly workspace: string
  /** 配置文件绝对路径 */
  readonly configFile: string
  /** 本次启动的时间戳（ms），用于"启动耗时"与日志对齐 */
  readonly bootAt: number

  /** 当前 entry 树的只读快照（按 id 索引，跨层用 `:` 拼接） */
  entries(): ReadonlyMap<string, EntrySnapshot>
  /** 某个 entry 对应的 fiber（无则 undefined） */
  fiberOf(id: string): Fiber | undefined
  /** 全部 fiber 快照，供 WebUI 插件状态表使用 */
  fibers(): readonly FiberSnapshot[]

  /** 单 entry 级操作，返回可撤销句柄 */
  load(id: string): Promise<Fiber>
  unload(id: string): Promise<void>
  update(id: string, config: unknown): Promise<Fiber>
  /** 按 tree diff 批量收敛到目标树（hmr 的主要入口） */
  reconcile(target: EntryTreeInput): Promise<ReconcileResult>

  /** 请求进程退出（由守护进程实现真正的退出语义） */
  exit(code: ExitCode, reason: string): void

  /** 重跑"必须激活审计"，返回失败清单；不会自动退出 */
  audit(): Promise<AuditReport>
}

export interface EntrySnapshot {
  readonly id: string
  readonly name: string
  readonly config: unknown
  readonly inject: Record<string, unknown>
  readonly isolate: Record<string, true | string>
  readonly disabled: boolean
  readonly required: boolean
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
  readonly unchanged: readonly string[]
  readonly failed: readonly { id: string; code: string; message: string }[]
  /** 需要重启进程才能生效的项（交给 hmr / 守护进程） */
  readonly restartRequired: readonly { id: string; field: string; level: 'L2' | 'L3' }[]
}

export interface AuditReport {
  readonly ok: boolean
  readonly missing: readonly { id: string; reason: string; pointer?: string }[]
  readonly degraded: readonly { id: string; reason: string }[]
}
```

### 3.2 `resolve()`：插件说明符解析

```ts
export type PluginSpecifier =
  | { kind: 'package'; specifier: string; resolved: string }  // '@elysia-ai/plugin-adapter-onebot'
  | { kind: 'relative'; specifier: string; resolved: string } // './plugins/my-plugin/index.ts'
  | { kind: 'builtin'; specifier: string; resolved: string }  // 'builtin:webui'

export function resolveEntryName(
  name: string,
  baseUrl: string,
  options?: { allowBuiltin?: boolean },
): Promise<PluginSpecifier>
```

规则见 §4.4。

### 3.3 `EntryTreeInput`：与 402 共享的形状

```ts
/** 402 产出的、已通过 schema 校验的 entry 树；loader 只读它 */
export interface EntryTreeInput {
  readonly root: readonly EntryInput[]
}

export interface EntryInput {
  id: string
  name: string
  config?: unknown
  inject?: Record<string, unknown>
  isolate?: Record<string, true | string>
  disabled?: boolean
  required?: boolean
  /** group 插件的子 entry；`config` 此时必须是数组 */
  children?: readonly EntryInput[]
}
```

**注意**：`EntryTreeInput` 是 config 包与 loader 之间的契约形状。config 包负责把 `elysia.json` 的 `plugins` 数组校验成它；loader 不重复校验。字段级校验（比如 `config.token` 是不是字符串）在 fiber 的 `internal/config` 阶段由插件自己的 schema 做。

---

## 4. 数据结构

### 4.1 entry 结构

```json
{
  "id": "adapter-onebot",
  "name": "@elysia-ai/plugin-adapter-onebot",
  "config": { "endpoint": "ws://127.0.0.1:6700", "selfId": "10001" },
  "inject": {},
  "isolate": {},
  "disabled": false,
  "required": true,
  "filter": { "$or": [{ "$eq": [{ "$": "guildId" }, "123" ] }] }
}
```

| 字段 | 必需 | 语义 | 校验归属 |
|---|---|---|---|
| `id` | 是 | entry 的稳定标识；**不允许含 `:`**（`:` 是跨层分隔符） | loader（结构校验） |
| `name` | 是 | 模块说明符；见 §4.4 | loader |
| `config` | 否 | 传给插件；`group` 插件时必须是数组 | loader（形状）+ 插件 schema（内容） |
| `inject` | 否 | 覆盖/补充插件的 `static inject`；值可为 `null` 或 intercept 配置 | loader |
| `isolate` | 否 | `true` = 私有副本（后缀 `#<id>`）；字符串 = 命名共享域（后缀 `@<label>`） | loader |
| `disabled` | 否 | 禁用；entry 保留在文件里但不建 fiber | loader |
| `required` | 否 | **必须激活**；起不来则按 `strictBoot` 处理 | loader（审计） |
| `filter` | 否 | 过滤器表达式；由 runtime 的 filter compiler 在加载期编译 | runtime（[425](../runtime/425-过滤器.md)） |

### 4.2 id 语义

| 规则 | 说明 |
|---|---|
| 唯一性 | 同一层内唯一；跨层用 `:` 拼接后全局唯一（`group1:child2`） |
| 字符集 | `[a-z0-9][a-z0-9-]*`，长度 ≤ 64；**禁止空格、`.`、`:`、`/`** |
| 稳定性 | id 是 diff 的主键。**改 id = 删一个 + 加一个**，会触发卸载与重新加载 |
| 生成 | 允许省略 `id`；loader 生成 `auto-<8位>` 并**只在内存里存在**，写回文件时保持省略（见 §4.3 的续命规则） |
| 层级 | group 的子 entry 的 `id` 只在组内唯一；对外寻址用全路径 |

### 4.3 匿名 entry 的"续命"

省略 `id` 时，每次读文件都会生成新的随机 id → 会导致"在它旁边加一个插件，保存后它重启了"。修复办法：

> 如果新文件里某个匿名 entry 与上一次读时"**同父 + 同位置索引**"的旧匿名 entry 形状完全一致，就沿用旧 id。

一致性判定只看 `name` 与 `config` 的深比较（`disabled` 变化不算——那本来就该重载）。这条规则不落盘，只活在 loader 的内存索引里。

### 4.4 插件说明符解析（三种）

| 形态 | 例 | 解析方式 | 备注 |
|---|---|---|---|
| **包名** | `@elysia-ai/plugin-tool-fs` | 以 `configFile` 所在目录为基准做 `import.meta.resolve`（失败时回退到 Node 原生 `import()` 的解析） | 裸包名必须解析到**用户项目**的 `node_modules`，不是框架自己的 |
| **相对路径** | `./plugins/echo/index.ts` | 以 `configFile` 目录为 `baseUrl` 解析；Windows 盘符路径先转 `file://` URL | 支持 `.ts` 直跑（Node 24 type-stripping） |
| **内置名** | `builtin:webui` | 查 `BUILTIN_PLUGINS` 表，映射到框架包内路径 | 仅框架自己用；用户写内置名报 `LOADER_UNKNOWN_BUILTIN` |

导出的归一化（三形态统一）：

1. 默认导出是函数 → 函数插件；
2. 默认导出是有 `apply` 的对象 → 对象插件；
3. 默认导出是类（`typeof === 'function'` 且有原型方法）→ 类插件；
4. 具名导出 `plugin` 优先于默认导出（兼容 `export const plugin = {...}`）。
5. 都不是 → `LOADER_INVALID_PLUGIN`，错误信息必须打印**实际拿到的类型**（`got object without apply`）。

### 4.5 `Entry` 与两个 fiber

```
Entry(id='database', inject={})
  └─ innerFiber ── ACTIVE   ← 真插件
Entry(id='llm', inject={ anthropic: null })
  └─ outerFiber('loader:outer')  ← 等待壳，只声明 inject
       └─ innerFiber             ← 依赖就绪后才建
```

**为什么要有壳**：依赖消失时只卸载到壳这一层，内层 fiber 是壳的子 fiber；依赖回来时壳还活着，内层原位重建，`entry.innerFiber` 的引用也能被 loader 追踪。没有壳的话，一次依赖抖动就会让 entry 从树上消失再出现，diff 会误判成"删除 + 新增"。

### 4.6 `EntryTreeInput` → 内部 `Entry` 的映射

| 输入 | 内部 | 说明 |
|---|---|---|
| `id` | `Entry.id` | 唯一键 |
| `name` | `Entry.name` | 参与"name 变了就整体重建"的判定 |
| `inject` | `Entry.inject` | 决定是否需要 outerFiber |
| `isolate` | ctx 原型链上的隔离符号映射 | 见 §4.7 |
| `children` | 子 `EntryGroup` | group 插件的 `config` 即子数组 |

### 4.7 isolate 的落地

| 声明 | 效果 |
|---|---|
| `{"database": true}` | 该 entry 的 ctx 上 `database` 换成一个**私有符号**（`#<entryId>`）；子树继承这个域 |
| `{"database": "shared-a"}` | 换成命名符号（`@shared-a`）；所有声明同一 label 的 entry 看到**同一个**服务 |
| 未声明 | 沿用外层（父 entry / 根）的服务视图 |

隔离是**单向**的：内层看得到外层（除非内层覆盖），外层看不到内层。切换 isolate 时 loader 依次做：生成新符号映射 → 算服务 diff → 换 ctx 原型链 → 重载 fiber → 把旧实现搬到新符号 → 通知依赖方 → 清理空域。

---

## 5. 生命周期

### 5.1 七个启动阶段

| # | 阶段 | 谁做 | 失败策略 |
|---|---|---|---|
| **S1** | **定位 workspace** | CLI 传 `--cwd`；否则从 `ELYSIA_HOME`；否则从 `process.cwd()` 向上找 `elysia.json`，最多 8 层 | 找不到 → `LOADER_NO_CONFIG`，打印搜索过的路径列表，退出码 1 |
| **S2** | **读 `elysia.json`** | 委托 `ctx.config.load()`；返回已校验的 `EntryTreeInput` 与 revision 号 | JSON 语法错 / schema 错 → **不启动**，打印 `file:line:col` + JSON Pointer；退出码 1 |
| **S3** | **建根 Context** | `new Context()`，provide 内置服务（logger、events），`ctx.plugin(LoaderPlugin)` 让 loader 服务上线 | 根 fiber 建不起来 = 框架级故障，直接崩并打印栈 |
| **S4** | **套用 entry 树** | 按树序逐个建 Entry（不等待激活）；`disabled` 的只登记不建 fiber | 单个 entry 结构非法 → 记录并继续（这是**结构**错误，S2 本该拦住） |
| **S5** | **解析依赖** | 静态检查 inject 图：成环 → 报 `KERNEL_CIRCULAR_INJECT` 并列出环；缺失服务 → 列出来但**不算失败**（可能由后面的插件提供） | 成环 → 启动失败；缺失 → 继续，等 S7 审计 |
| **S6** | **服务启动与适配器登录** | 等所有 fiber 进入 ACTIVE/FAILED/PENDING 的稳定态（有上限，见 §6 `settleTimeout`）；适配器自己负责登录，loader 只等 `adapter/ready` 或超时 | 超时 → 记录未就绪清单，继续（登录失败不应阻塞本地指令） |
| **S7** | **必须激活审计 → 打开 WebUI** | 跑 `audit()`：`required: true` 的 entry 必须 ACTIVE；然后触发 `webui` 插件启动监听 | 审计失败 → 按 `strictBoot` 决定退出（默认退出，码 2）还是降级；WebUI 起不来 → 打 warn，进程继续（可用 CLI） |

**S6 的"稳定态"定义**：没有任何 fiber 处于 LOADING/UNLOADING，且 PENDING 集合在 `settleTimeout` 内不再变化。PENDING 不算失败——它只是"服务还没来"。

**为什么 S6 和 S7 要分开**：适配器登录可能耗时数秒（网络握手），而"必须激活审计"只关心 fiber 是否 ACTIVE。混在一起会让"WebUI 必须等 QQ 登录成功"变成事实，违反"WebUI 是标配、平台是可选项"的定位。

### 5.2 单 entry 的状态迁移

| 从 | 触发 | 到 | 做什么 |
|---|---|---|---|
| `idle` | S4 建 Entry | `loading` | import 模块 → 设 ctx 原型链（isolate）→ 有 inject 就建 outerFiber |
| `loading` | 插件函数正常返回 | `active` | 登记 `entry.innerFiber`；发 `loader/entry` |
| `loading` | 插件函数抛错 | `failed` | 记录 error；`required` 项进入审计失败清单 |
| `loading` | `disabled` 变 true | `disabled` | 卸载并保留 entry |
| `active` | 仅 config 变（L1） | `active` | `innerFiber.update(config)`，不重建 |
| `active` | `inject` / `name` 变 | `loading` → `active` | **整体重建**（`init(dispose())`） |
| `active` | entry 从树中删除 | （消失） | `dispose()` 并等待回滚完成 |
| `failed` | 再次 `load(id)` | `loading` | 唯一复活通道（等价于 fiber 的 `update`） |

### 5.3 启动时长预算

| 阶段 | 目标 | 超预算怎么办 |
|---|---|---|
| S1–S2 | < 30ms | — |
| S3–S4 | < 50ms | — |
| S5 | < 10ms（纯内存图检查） | — |
| S6 | ≤ `settleTimeout`（默认 10s） | 打 warn，列出未就绪清单，继续 |
| S7 | < 20ms（审计）+ WebUI 监听 | 审计失败按 `strictBoot` 处理 |

总目标：**单进程、单 SQLite、默认插件集冷启动 < 2s**（见 [00-项目定位](../../00-总纲/00-项目定位.md) §6）。

### 5.4 退出路径

loader 不直接 `process.exit()`，只调 `this.exit(code, reason)`：

| 码 | 含义 | 谁处理 |
|---|---|---|
| `0` | 正常结束 | CLI |
| `1` | 配置错误（S1/S2） | CLI 打印并退出 |
| `2` | 必须激活审计失败 | CLI 打印清单并退出 |
| `51` | 请求全量重载（worker 重启） | [452-守护进程](../ops/452-守护进程.md) |
| `52` | 真正退出（不重启） | 守护进程 |

`exit()` 的实现由宿主注入（CLI 或测试夹具），loader 只发事件。这样测试里可以把 `exit` 换成"记录并断言"，不需要真的杀进程。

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
    "entryDefaults": {
      "required": false
    }
  }
}
```

| 字段 | 类型 | 默认 | 等级 | 说明 |
|---|---|---|---|---|
| `loader.strictBoot` | `boolean` | `true` | L3 | 必须激活审计失败时是否退出进程 |
| `loader.settleTimeout` | `integer`（ms） | `10000` | L2 | S6 等待稳定的上限 |
| `loader.preload` | `string[]` | `[]` | L3 | 在 entry 树之前按顺序预加载的包（用于注册内置服务，如 database） |
| `loader.deny` | `string[]` | `[]` | L1 | 禁止加载的包名（glob 支持 `@evil/*`） |
| `loader.allowBuiltin` | `boolean` | `false` | L1 | 是否允许用户在 entry 里写 `builtin:` 说明符 |
| `loader.maxEntries` | `integer` | `500` | L1 | entry 数量上限，超限启动失败（防"配置文件生成器失控"） |
| `loader.entryDefaults.required` | `boolean` | `false` | L0 | 未写 `required` 时的默认值 |

**`deny` 的动机**：用户项目的 `elysia.json` 可能来自模板、市场、或 agent 生成。一个 denylist 让运维能"无论配置怎么写，这个包就是不许跑"——这是配置层面唯一能拦住恶意/误装插件的开关，比事后审计有用。

---

## 7. 事件与扩展点

### 7.1 loader 发出的事件

| 事件 | 模式 | 载荷 | 时机 |
|---|---|---|---|
| `loader/phase` | `emit` | `{ phase: 1..7, name: string }` | 每个阶段开始（CLI 进度条、启动耗时统计用） |
| `loader/entry` | `emit` | `EntrySnapshot` | entry 状态变化（建/激活/失败/删除） |
| `loader/reconcile` | `emit` | `ReconcileResult` | 一次 diff 收敛完成 |
| `loader/audit` | `emit` | `AuditReport` | 审计完成（S7 与手动 `audit()` 都发） |
| `loader/exit` | `emit` | `{ code: ExitCode; reason: string }` | 请求退出时 |

### 7.2 扩展点

| 想扩展 | 做什么 | 说明 |
|---|---|---|
| 新插件来源（如从 URL 加载） | 实现一个 `PluginResolver` 并注册到 `loader.resolvers` | 解析顺序：自定义 → 内置 → 包名 → 相对路径 |
| 启动期额外检查 | `ctx.on('loader/phase', ...)` 在特定阶段做检查，失败时 `ctx.loader.exit(2, ...)` | 例如"必须配置了至少一个适配器" |
| 自定义 entry 字段 | 在 `elysia.json` 的 schema 里加，config 包透传，插件自己从 `config` 读 | loader 不认识业务字段 |
| 干预 diff 粒度 | 在插件上声明 `static reloadHint = 'rebuild'` | 强制"config 变了也整体重建"（有些插件无法热更新配置） |

---

## 8. 错误处理与降级

### 8.1 错误码

| 码 | 何时 | 退出码 |
|---|---|---|
| `LOADER_NO_CONFIG` | S1 找不到 `elysia.json` | 1 |
| `LOADER_CONFIG_INVALID` | S2 解析/schema 失败（含行列与 pointer） | 1 |
| `LOADER_ENTRY_INVALID` | entry 结构非法（缺 `name`、`id` 含 `:`、group 的 config 不是数组） | 1（S2 时）/ 记录（运行期 diff 时） |
| `LOADER_UNKNOWN_BUILTIN` | `builtin:` 名不在表里 | 1 |
| `LOADER_INVALID_PLUGIN` | 模块导出不是合法插件形态 | 记录 → entry `failed` |
| `LOADER_MODULE_NOT_FOUND` | 包名/路径解析失败 | 记录 → entry `failed`（错误信息必须带配置文件位置栈） |
| `LOADER_DENIED` | 命中 `loader.deny` | 记录 → entry `failed`，并打 audit 日志 |
| `LOADER_TOO_MANY_ENTRIES` | 超过 `maxEntries` | 1 |
| `LOADER_REQUIRED_MISSING` | 审计失败 | 2（`strictBoot: true`） |

### 8.2 分阶段失败策略（重要）

| 阶段 | 失败时的姿态 | 理由 |
|---|---|---|
| S1 | **硬失败** | 没有配置文件就没有任何可做的事 |
| S2 | **硬失败** | 配置错必须让人看见；静默用默认值会让"我改了但它没生效"变成常态 |
| S4 | **软失败**（记录并跳过该 entry） | 一个插件的结构错误不该拖垮整机；`required` 会在 S7 兜底 |
| S5 | **成环硬失败 / 缺失软失败** | 成环是设计错误，永远不会自愈；缺失可能只是顺序问题 |
| S6 | **软失败**（超时 → 记录并继续） | 平台登录依赖外部网络，不能让本地功能陪葬 |
| S7 审计 | **按 `strictBoot`** | 默认严格：必须激活项是运维对"这台机器必须干嘛"的承诺 |
| S7 WebUI | **软失败** | CLI 仍可用；WebUI 挂了不该导致 bot 掉线 |

### 8.3 降级路径

| 情况 | 降级行为 |
|---|---|
| `loader.preload` 里有包加载失败 | 硬失败（preload 是框架级依赖，如 database） |
| 某 entry import 抛语法错误 | entry `failed`，其余继续；`elysia doctor` 会指出该 entry |
| `loader.settleTimeout` 到了还有 PENDING | 打 `warn` + 列出 `{id, 缺的服务名}`，继续启动 |
| `strictBoot: false` 且审计失败 | 打 `error` 摘要，写入 `audit_logs`（`action: 'boot.degraded'`），继续 |
| WebUI 端口被占用 | 打 `warn`，跳过 WebUI，不退出 |

**为什么不给"跳过 S2"的开关**：配置错就启动，等于把错误推迟到运行时以更难看的方式爆出来（比如 token 是 `undefined` 导致平台 401）。宁可现在挡住。

---

## 9. 与其他模块的边界

| 邻居 | loader 负责 | 邻居负责 | 交界物 |
|---|---|---|---|
| [400-kernel](400-kernel.md) | 调用 `ctx.plugin` / `ctx.isolate` / `ctx.intercept` | 提供这些原语与 Fiber 状态机 | `Fiber`、`Effect` |
| [402-config](402-config.md) | 消费 `EntryTreeInput`；调 `config.load()` / `config.commit()` | 读文件、schema 校验、revision、原子写 | `EntryTreeInput`、`ConfigSnapshot` |
| [403-hmr](403-hmr.md) | 提供 `reconcile` / `load` / `unload` / `update` | 决定"何时调哪个"、重载分级、三阶段重载 | `ReconcileResult` |
| [450-可观测性](../ops/450-可观测性.md) | 发 `loader/phase` 等事件 | 记录启动耗时、审计写库 | `EntrySnapshot` |
| [452-守护进程](../ops/452-守护进程.md) | 调 `exit(code, reason)` | 实现退出、重启、心跳 | 退出码协议 |
| runtime / agent 各模块 | 按 entry 加载它们 | 各自的服务与事件 | `ctx.loader.entries()` |

**边界纪律**：

- loader **不认识**任何具体插件名（`webui`、`adapter-onebot` 之类只出现在 `builtin:` 表与模板里）。
- loader **不解析** `filter` 字段的内容——它把整块交给 runtime 的 filter compiler；编译失败时由 runtime 抛错，loader 只负责把错误挂到该 entry 上。
- config **不调用** `ctx.plugin`——它只产出树，执行永远是 loader 的事。

---

## 10. 测试要点

| # | 用例 | 断言 |
|---|---|---|
| 1 | 最小启动 | 只有 `elysia.json` + 一个 entry → 7 个 `loader/phase` 事件按序发出 |
| 2 | 找不到配置 | S1 退出码 1，错误信息列出搜索过的 8 个路径 |
| 3 | 配置语法错 | S2 退出码 1，错误含 `file:line:col` 与 JSON Pointer |
| 4 | 单 entry 抛错 | 该 entry `failed`，其余 entry 仍 ACTIVE，进程不退出 |
| 5 | 依赖注入 | `inject: ['database']` 的 entry 在 database ACTIVE 后才 ACTIVE |
| 6 | 依赖缺失 | entry 停在 PENDING；`settleTimeout` 后打 warn；进程继续 |
| 7 | 依赖成环 | S5 硬失败，错误信息列出完整环 `a → b → c → a` |
| 8 | 必须激活缺失 | `required: true` 的 entry failed → 退出码 2，`loader/audit` 的事件载荷含 id |
| 9 | `strictBoot: false` | 同上但进程继续，且写了一条 `boot.degraded` 审计 |
| 10 | 匿名 entry 续命 | 在匿名 entry 旁边插入新 entry 保存 → 原 entry 的 fiber 未被重建（epoch 不变） |
| 11 | id 改名 | 改 id → 表现为 remove + add，断言旧 fiber DISPOSED、新 fiber ACTIVE |
| 12 | 仅改 config | 断言 `entry.innerFiber.uid` **不变**、config 引用已换 |
| 13 | 改 inject | 断言整体重建（uid 变），新 fiber 的 inject 生效 |
| 14 | disabled 切换 | true → fiber 卸载但 entry 保留；false → 重新加载 |
| 15 | isolate 私有 | 两个 entry 各声明 `{"database": true}` → 两个独立的 database 实例 |
| 16 | isolate 共享 | 两个 entry 声明同一 label → 拿到同一个实例 |
| 17 | 说明符解析 | 包名/相对路径/`builtin:` 三形态各 1 例；未知 builtin 报 `LOADER_UNKNOWN_BUILTIN` |
| 18 | `loader.deny` | 命中 denylist 的 entry 不加载，且有一行 error 日志 |
| 19 | `maxEntries` | 超限启动失败，错误信息给出实际数量 |
| 20 | 冷启动耗时 | 默认插件集 < 2s（进 CI 的 performance 用例） |
| 21 | 多次 reconcile | 连续 100 次树 diff 结果与一次性 diff 等价（幂等） |
| 22 | 退出协议 | `exit(51)` 不直接 kill 进程，事件被测试夹具捕获 |

---

## 11. 反模式 / 禁止事项

1. ❌ **loader 自己 `fs.readFileSync('elysia.json')`** —— 必须经 402；否则 revision、原子写、脱敏全部绕过。
2. ❌ **在 S2 阶段调用 `ctx.plugin`** —— 建 fiber 是 S4 的事；提前建会让"配置错"和"插件错"混在一起。
3. ❌ **用数组下标当 entry 身份** —— 用户在中间插一行，后面全部错位重载；身份只能是 `id`。
4. ❌ **在 `id` 里放 `:`** —— 跨层寻址会解析错父节点。
5. ❌ **每个 entry 都强制要 outerFiber** —— 无 `inject` 的 entry 多一层壳，纯属浪费，且会让 PENDING 语义变模糊。
6. ❌ **吞掉 import 错误只打 debug** —— 包不存在是最常见的用户错误，必须是 `error` 且带"检查 `package.json` 依赖"的提示。
7. ❌ **让 `required` 变成默认 `true`** —— 那样所有插件都成了硬依赖，缺一个可选插件就无法启动。
8. ❌ **在 loader 里写"某插件的特殊逻辑"**（`if (name === 'webui') ...`）—— 需要特殊行为就加通用的 entry 字段或插件元数据。
9. ❌ **`process.exit()` 直接写在 loader 内部** —— 必须走 `exit()`，否则测试无法拦截、守护进程无法接管。
10. ❌ **reconcile 时全量卸载重建** —— 违反 [02-六痛点对策](../../00-总纲/02-六痛点对策.md) 的"变更粒度可控"；diff 必须按 id 精确到 entry。

---

## 12. 未决事项

### 12.1 `required` 的粒度：entry 级还是"能力级"

| 候选 | 优点 | 缺点 |
|---|---|---|
| **A. entry 级 `required: true`**（当前倾向） | 简单、可解释：写在哪一行就管哪一行 | 表达不了"至少有一个适配器活着"这类**集合**约束 |
| **B. 增加 `requirements` 段**：`{"atLeastOne": ["adapter-*"]}` | 能表达真实运维需求（"至少要有一个平台能收发"） | schema 变复杂；错误信息要说清"哪个集合不满足"，实现成本高 |

倾向 A + 一个轻量补充：`loader.requireCapabilities: string[]`（插件在 `package.json` 的 `elysia.kind`/`capabilities` 里声明）。M4 再评估 B。

### 12.2 是否支持"运行时插入 entry 但不写文件"

当前所有 entry 变更都要求经 402 落盘（`config.commit()`）。hmr 的三阶段重载如果中途失败，需要回滚到"上一次合法树"。

| 候选 | 优点 | 缺点 |
|---|---|---|
| **A. 严格：先落盘再生效** | 文件永远等于运行态，重启后行为可复现 | 写盘失败（只读文件系统）时整个热重载能力失效 |
| **B. 内存态优先，落盘异步** | 只读环境下仍可热重载 | 文件与运行态可能不一致；"重启后为什么变了"难以解释 |

倾向 A；只读文件系统时**显式禁用**热重载并在 WebUI 标注 `read-only`，而不是偷偷跑内存态。
