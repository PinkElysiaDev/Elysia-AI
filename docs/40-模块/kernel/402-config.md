# 402 · config（ConfigStore）

> **一句话**：ConfigStore 是 `elysia.json` 的唯一读写口——它负责把文件变成"已校验、带版本号、带重载等级标注"的配置快照，并保证每次写入要么完整成功、要么完全不发生。
> **大白话**：配置文件是一张接线图。ConfigStore 是唯一被允许动这张图的人：他先检查你画得对不对（校验），再拍照存档（版本），最后整张换上去（原子写）；谁想偷偷改图，都得走他这道手续。

---

## 1. 一句话职责

**职责**：在"磁盘上的 `elysia.json`"与"内存中所有模块看到的配置"之间做唯一通道，保证四件事：

| # | 不变量 | 为什么 |
|---|---|---|
| C1 | **单一事实源**：除 ConfigStore 外，没有任何模块直接读或写 `elysia.json` | 否则 revision、校验、脱敏、审计全部被绕过 |
| C2 | **写前必校**：任何写入先过 schema 与业务校验，失败即拒绝且不改动现役状态 | 坏配置永远不应该上线 |
| C3 | **原子可见**：一次写入要么整体生效（新 revision），要么完全不变；不存在"改了一半" | 并发与崩溃下不产生混合配置 |
| C4 | **可追溯可回滚**：每次写入产生 revision 记录，任意历史版本可回滚 | 改坏了能退回去 |

**明确不做什么**：

| 不做 | 归谁 |
|---|---|
| 决定"哪些字段要重建 fiber"的执行动作 | [401-loader](401-loader.md) 与 [403-hmr](403-hmr.md)；ConfigStore 只**标注**等级并发出事件 |
| 监听文件变化 | [403-hmr](403-hmr.md)（它发现变化后调 ConfigStore） |
| 校验插件内部语义（token 是否有效、端口是否被占） | 业务模块；ConfigStore 只做 schema 与跨字段一致性 |
| 存动态数据（用户、频道、记忆） | 数据库；见 [30-数据模型总览](../../30-数据/30-数据模型总览.md) |
| 存密钥明文 | `data/credentials.json`；配置里只写 `${secret:name}` 引用 |

---

## 2. 架构位置与依赖

### 2.1 位置

```
L1 组装层
  ├─ 400 kernel（提供 fiber / effect / logger）
  ├─ 402 config  ← 本模块：文件的唯一通道
  ├─ 401 loader  —— 消费 EntryTreeInput，调 load()/commit()
  ├─ 403 hmr     —— 发现文件变化，调 apply()
  └─ 450 observability —— 消费 config/revision 写审计
        ▲
        │ 所有业务模块通过 ctx.config.<段> 读已解析配置
        │
L2/L3/L4 业务模块
```

config 处在 kernel 之上、loader 之下；它**不依赖** loader（避免环），只通过事件通知"配置变了"。

### 2.2 依赖

| 依赖 | 用途 |
|---|---|
| `@elysia-ai/kernel` | `Service` 基类、`ctx.effect`、`ctx.logger`、`ElysiaError` |
| `@elysia-ai/shared` | 常量、ULID、深度冻结工具 |
| `zod` | schema 校验与 `z.toJSONSchema` |
| `node:fs/promises`、`node:crypto` | 原子写、checksum |

**不依赖**：loader、hmr、database、任何 adapter。

### 2.3 依赖白名单（供 13 号文档核对）

`@elysia-ai/config` 只允许 import `@elysia-ai/kernel`、`@elysia-ai/shared`、`zod` 与 Node 内置。

---

## 3. 对外 API

### 3.1 核心类型

```ts
// packages/config/src/types.ts
import type { EntryTreeInput } from '@elysia-ai/loader/types' // 类型仅此一处，避免运行时依赖
import type { ReloadLevel } from '@elysia-ai/kernel'        // 唯一定义在 400-kernel

export type { ReloadLevel }

/** 一次已校验的配置快照（不可变、深冻结） */
export interface ConfigSnapshot {
  /** 单调递增，从 1 开始；等于 config_revisions.revision */
  readonly revision: number
  /** 完整配置对象（深冻结） */
  readonly value: Readonly<ElysiaConfig>
  /** entry 树（plugins + adapters 已规范化为数组） */
  readonly tree: EntryTreeInput
  /** 每个 JSON Pointer → 该字段的 reloadLevel（未标注的按 L1） */
  readonly levels: Readonly<Record<string, ReloadLevel>>
  /** 文件内容 sha256，用于检测外部改动 */
  readonly checksum: string
  readonly loadedAt: number
}

/** 一次变更的差异描述 */
export interface ConfigDiff {
  readonly from: number
  readonly to: number
  /** 变化的 JSON Pointer 列表（按字典序） */
  readonly changedPaths: readonly string[]
  /** 按等级统计受影响的字段数 */
  readonly reloadLevels: Readonly<Record<ReloadLevel, number>>
  /** 被删除的 entry id */
  readonly removedEntries: readonly string[]
  /** 新增的 entry id */
  readonly addedEntries: readonly string[]
  /** 需要重建 fiber 的 entry id（config/inject/plugin 结构变化） */
  readonly rebuiltEntries: readonly string[]
}

/** 写入意图 */
export interface ConfigWriteRequest {
  /** 目标：整份替换 / 按 pointer 打补丁 */
  readonly kind: 'replace' | 'patch'
  readonly value: unknown
  /** 乐观锁：客户端认为当前 revision 是多少；不匹配则 CONFIG_CONFLICT */
  readonly baseRevision: number
  readonly actor: 'cli' | 'webui' | 'file-watch' | 'agent' | 'plugin'
  /** 审计备注 */
  readonly note?: string
}

export interface ValidationIssue {
  readonly pointer: string      // JSON Pointer，如 /plugins/fs-tools/config/root
  readonly message: string      // 人类可读
  readonly line?: number        // 源文件行号（能定位时）
  readonly column?: number
  readonly expected?: string
  readonly received?: string
}
```

### 3.2 服务接口

```ts
// packages/config/src/service.ts
export interface ConfigService {
  /** 启动期读取：解析 → 插值 → 校验 → 规范化 entry 树。失败抛 ConfigError */
  load(): Promise<ConfigSnapshot>

  /** 当前快照（已深冻结）；未 load 前抛 CONFIG_NOT_LOADED */
  readonly snapshot: ConfigSnapshot

  /** 按段读取已解析的根配置：ctx.config.runtime.selfMessage、ctx.config.authority.levels … */
  readonly runtime: Readonly<ElysiaConfig['runtime']>
  readonly authority: Readonly<ElysiaConfig['authority']>
  readonly database: Readonly<ElysiaConfig['database']>
  readonly i18n: Readonly<ElysiaConfig['i18n']>
  readonly agent: Readonly<ElysiaConfig['agent']>
  readonly webui: Readonly<ElysiaConfig['webui']>

  /**
   * 提交一次写入：校验 → 生成新快照 → 原子落盘 → 发 config/changed.
   * 不负责重建 fiber（由 loader/hmr 监听事件完成）。
   * @throws CONFIG_VALIDATE | CONFIG_CONFLICT | CONFIG_WRITE_LOCKED
   */
  commit(request: ConfigWriteRequest): Promise<ConfigDiff>

  /** 仅计算差异，不写入（WebUI 预览"保存后会影响什么"） */
  preview(request: ConfigWriteRequest): Promise<ConfigDiff>

  /** 历史（默认最近 20 条） */
  history(limit?: number): Promise<ConfigRevisionRecord[]>

  /** 回滚到某 revision：以该历史内容生成一次新的 commit */
  rollback(revision: number, actor: ConfigWriteRequest['actor']): Promise<ConfigDiff>

  /** 生成 elysia.schema.json（聚合已安装插件的 Config schema） */
  generateSchema(): Promise<string>

  /** 当前生效的插件 schema 注册表（loader 在 fiber 激活时登记） */
  registerSchema(pluginName: string, schema: StandardSchemaV1): Disposable

  /** 订阅配置变化（等价于 ctx.on('config/changed')，但保证拿到快照） */
  watch(listener: (diff: ConfigDiff, snapshot: ConfigSnapshot) => void): Disposable
}
```

**调用规范**：

- 业务模块**只读** `ctx.config.<段>` 的冻结对象；不持有引用做缓存（L0 热读会换引用，见 §5.3）。
- 调用 `commit()` 的只有：`cli`、`webui`、`agent`、`loader`（**仅启动期规范化后的回写**，用于补齐 id 与 `$comment` 迁移结果）、`file-watch`（走内部分支，见 §5.5）。运行期的 entry 增删改一律由 hmr 触发，loader 自身不主动提交。
- `generateSchema()` 只在 `elysia config schema` 与启动后首次变化时调用，**不在每次 commit 时调用**（聚合成本高）。

### 3.3 事件

| 事件 | 模式 | 载荷 | 发出时机 |
|---|---|---|---|
| `config/revision` | `emit` | `{ revision, actor, at }` | 每次 commit 成功后（轻量，供前端角标） |
| `config/changed` | `emit` | `ConfigDiff` | commit 成功后，含等级统计（供 hmr 决定动作） |
| `config/invalid` | `emit` | `{ issues: ValidationIssue[], source }` | 校验失败（不改变状态，供 UI 展示） |
| `secret/missing` | `emit` | `{ name, pointer }` | 引用了一个不存在的 secret |

---

## 4. 数据结构

### 4.1 根配置形状（`ElysiaConfig`）

顶层段白名单以 [23-配置约定](../../20-约定/23-配置约定.md) §3 的"顶层段白名单"为准，本节与之逐项对应；各段的字段细节由归属模块页定义（下表的注释链接）。

```ts
export interface ElysiaConfig {
  readonly $schema?: string
  readonly version: number                    // 配置格式版本，见 §4.4
  readonly workspace: {
    readonly dataDir: string                  // 相对 workspace 根
    readonly logLevel: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal'
  }
  readonly runtime: {
    readonly selfMessage: 'process' | 'drop'
    readonly ownership: 'shared' | 'exclusive' | 'tagged'
    readonly middlewareDepth: number           // 硬上限 64
    readonly maxListeners: number
  }
  readonly authority: {
    readonly levels: number                    // 1..32
    readonly names: readonly string[]          // 长度必须等于 levels
    readonly default: number
    readonly commandDefault: number
  }
  readonly permissions?: PermissionsConfig                    // 见 424 §6
  readonly filters?: FiltersConfig                            // 见 425 §6
  readonly database: DatabaseConfig
  readonly i18n: { readonly default: string; readonly fallbacks: readonly string[] }
  readonly agent: AgentConfig                                 // sandbox/compaction/memory 的形状以 438 §6、437 §6 为准
  readonly loader?: LoaderConfig                              // 见 401 §6
  readonly hmr?: HmrConfig                                    // 见 403 §6
  readonly observability?: ObservabilityConfig                // 见 450 §6
  readonly server?: ServerConfig                              // 见 451 §6
  readonly daemon?: DaemonConfig                              // 见 452 §6
  readonly cli?: CliConfig                                    // 见 452 §6
  readonly webui: { readonly enabled: boolean; readonly port: number; readonly open: boolean }
  readonly adapters: Record<string, EntryInputLike>   // 键 = 实例 id
  readonly plugins: Record<string, EntryInputLike>    // 键 = 实例 id
}
```

### 4.2 字段元数据（reloadLevel / secret）

字段的重载等级与敏感性**写在插件自己的 zod schema 上**，由 ConfigStore 收集：

```ts
const Config = z.object({
  root: z.string().default('./workspace').meta({ reloadLevel: 'L1' }),
  followSymlinks: z.boolean().default(false).meta({ reloadLevel: 'L0' }),
  poolSize: z.number().int().min(1).default(8).meta({ reloadLevel: 'L2' }),
  apiKey: z.string().meta({ secret: true }),   // 必须走 ${secret:...}
})
```

ConfigStore 的收集规则：

| 情况 | 采用的等级 |
|---|---|
| 字段有 `.meta({ reloadLevel })` | 使用标注值 |
| 无标注 | `L1`（最保守的"不重启"级别） |
| 标注 `L2`/`L3` | 记录并在启动报告与 CI 里列出（数量上限告警） |
| `secret: true` 但值不是 `${secret:...}` | 校验失败 `CONFIG_SECRET_INLINE` |

### 4.3 快照的冻结与指针表

```ts
interface SnapshotInternals {
  snapshot: ConfigSnapshot
  /** 指针 → 值的扁平索引，用于 O(1) 取字段与 diff */
  pointers: Map<string, unknown>
  /** 指针 → 等级 */
  levels: Map<string, ReloadLevel>
}
```

- 快照与指针表在 `load()`/`commit()` 时**一次性重建**，不做增量更新——配置对象小（KB 级），重建成本可忽略，换来"不可能出现半新半旧"。
- 快照深冻结：任何模块试图修改会在严格模式下抛错（开发期立刻发现误用）。

### 4.4 配置格式版本与迁移

| 项 | 规则 |
|---|---|
| 当前版本 | `version: 1` |
| 缺省 | 缺少 `version` 视为 1 |
| 读取到更低版本 | 依次执行 `config-migrations/` 中的迁移，备份原文件为 `elysia.json.v<N>.bak` |
| 读取到更高版本 | 拒绝启动（`CONFIG_VERSION_TOO_NEW`），提示升级程序 |
| 迁移后 | 写入新版本并追加 `$comment: "自动从 vN 迁移"` |

迁移函数签名（纯函数，便于测试）：

```ts
export interface ConfigMigration {
  readonly from: number
  readonly to: number
  migrate(raw: unknown): unknown
}
```

### 4.5 敏感信息

| 项 | 规则 |
|---|---|
| 存储 | `data/credentials.json`（0600），结构 `{ "tg-token": "..." }` |
| 引用 | 配置值写 `"${secret:tg-token}"` |
| 解析 | 启动与每次 commit 后从凭据库取；缺失发 `secret/missing`，该字段保持 `undefined` 并让插件在 `internal/config` 阶段报错 |
| 读接口 | 业务拿到的是明文（运行时需要），但**永远不出现在**：日志、RPC 响应、`config.history()`、`generateSchema()` 的默认值 |
| 写入 | `ctx.config.commit()` 遇到 `${secret:...}` 原样保存，不解析成明文落盘 |

---

## 5. 生命周期

### 5.1 启动期（被 loader P1 调用）

```
ctx.config.load()
  ├─ ① 定位文件：`ELYSIA_CONFIG`（若设置）→ `--cwd`/`ELYSIA_HOME` 下的 `elysia.json` → 从 cwd 向上查 8 层 → 报错（列搜索路径）
  ├─ ② 读字节 + 计算 sha256（记录 checksum）
  ├─ ③ JSON.parse（失败：CONFIG_PARSE，带 line/col）
  ├─ ④ 版本检查与迁移（§4.4）
  ├─ ⑤ 环境变量插值：${env:NAME} / ${env:NAME:-default}
  │      └─ 缺失且无默认 → CONFIG_VALIDATE（issues 含变量名）
  ├─ ⑥ secret 引用检查（缺失只警告，不致命）
  ├─ ⑦ 根 schema 校验（zod）→ 得出 issues（带 pointer + line/col）
  ├─ ⑧ 业务一致性校验：
  │      · authority.names.length === authority.levels
  │      · middlewareDepth ≤ 64
  │      · entry id 不含 ':' '.' 与空白
  │      · adapters/plugins 的键唯一
  │      · filter 表达式语法（交给 runtime 的 compiler，仅做语法预检）
  ├─ ⑨ 规范化：plugins/adapters 的 map → EntryInput[]（补 id）
  ├─ ⑩ 收集 reloadLevel 表（根配置字段 + 插件 schema 的 meta）
  ├─ ⑪ 构建快照 → 深冻结 → 保存
  └─ ⑫ 返回 ConfigSnapshot
```

**失败语义**：任一步失败 → 抛 `ConfigError` → loader 以退出码 2 终止。**不提供"跳过校验"开关**（理由见 [401-loader](401-loader.md) §8）。

**注意时序**：第 ⑩ 步收集插件 schema 时，绝大多数插件**尚未加载**（它们在 P3 才建 fiber）。因此：

1. 启动期先只收集根配置字段的等级；
2. 每个插件 fiber 激活时调 `ctx.config.registerSchema(name, schema)` 补登记；
3. 插件首次加载后，若其字段等级被读取，使用"登记表里最新的一份"；
4. 若某字段在登记前被 diff（理论上不会发生），按 `L1` 处理并记 warn。

### 5.2 运行期写入（`commit`）

```
commit(request)
  ├─ ① 快照存在检查（未 load → CONFIG_NOT_LOADED）
  ├─ ② 乐观锁：request.baseRevision === snapshot.revision ?
  │      └─ 否 → 尝试三方合并（§5.4）；仍冲突 → CONFIG_CONFLICT
  ├─ ③ 构造候选配置（replace 或按 pointer 打补丁）
  ├─ ④ 与 load() 相同的校验链（④–⑨）
  ├─ ⑤ 计算 ConfigDiff（与当前快照比）
  ├─ ⑥ 无变化（diff 为空）→ 直接返回，不写盘、不发事件
  ├─ ⑦ 写入路径（按来源区分）：
  │      · cli / webui / agent → 原子写 elysia.json
  │      · file-watch → 不写（文件就是来源）
  ├─ ⑧ 写 config_revisions（新 revision + 快照 + JSON Patch）
  ├─ ⑨ 换快照引用（重建指针表、深冻结）
  ├─ ⑩ emit 'config/changed'（先）→ emit 'config/revision'（后）
  └─ ⑪ 返回 ConfigDiff
```

**顺序纪律**：先落盘、再落 revision 表、再换内存快照、最后发事件。事件监听者（hmr）看到事件时，磁盘与内存已经一致。

### 5.3 L0 热读的实现

L0 字段变更时，ConfigStore **整体换快照引用**（不重建指针表以外的东西），并保证：

1. 所有 `ctx.config.<段>` 的 getter 返回**当前快照**的对应段——不是缓存。
2. 业务模块若在构造时把配置解构进字段（`this.tpl = config.template`），那是它们自己的 L1 行为；kernel 文档要求"需要 L0 的模块用 getter 读"。
3. `ctx.config.watch()` 的监听者在事件发出时已能看到新快照。

### 5.4 并发写入与三方合并

```
客户端 A: baseRevision=5, patch {a: 1}
客户端 B: baseRevision=5, patch {b: 2}
当前     : revision=6（磁盘上已有别人写入的 b: 2）

A 提交 → 6 ≠ 5 → 合并：
  · 取 revision 6 的快照为基底
  · 应用 A 的 patch
  · 检查 A 改的 pointer 是否也在 5→6 的 diff 里
        · 不在 → 合并成功，产生 revision 7
        · 在   → CONFIG_CONFLICT，返回冲突 pointer 列表
```

**合并粒度**：字段级（JSON Pointer）。数组整体视为一个字段（不做元素级合并）——数组的语义合并太容易出错。

**文件是最终权威**：外部进程改了文件 → hmr 检测到 checksum 变化 → 以**文件内容**为准生成新快照（`actor: 'file-watch'`），并写一条 audit 说明"文件被外部修改，覆盖了运行时的 N 处改动"。

### 5.5 文件监听分支

hmr 检测到文件变化后调用：

```ts
await ctx.config.commit({
  kind: 'replace',
  value: parsedFromDisk,
  baseRevision: ctx.config.snapshot.revision,
  actor: 'file-watch',
})
```

- 这种情况下 `request.value` 已经是文件内容，ConfigStore **不写回文件**（避免与编辑器抢写）。
- 校验失败 → 不替换快照，发 `config/invalid`，文件保持原样（下轮监听会再试）。
- 连续 3 次校验失败 → hmr 暂停监听 30s 并在日志与 WebUI 提示（防止编辑器保存中间态造成刷屏）。

### 5.6 卸载

config 是启动期常驻服务，不随插件卸载。`ctx.config` 随根 fiber 销毁时一起失效。

---

## 6. 配置项

ConfigStore 自身的参数（写在 `workspace` 与内部默认值，不从插件 entry 配置）：

| 键 | 默认 | 等级 | 说明 |
|---|---|---|---|
| `workspace.dataDir` | `./data` | L2 | 数据根；变更属于运行形态变更 |
| `workspace.logLevel` | `info` | L0 | |
| 内部：`maxHistory` | `100` | — | 保留的 revision 条数（超出删最旧，每月保留一条快照） |
| 内部：`writeRetries` | `5` | — | Windows 下 rename 占用重试次数 |
| 内部：`writeRetryBaseMs` | `100` | — | 指数退避基数 |
| 内部：`schemaRegenDebounceMs` | `500` | — | `elysia.schema.json` 重新生成防抖 |

示例（`elysia.json` 的相关片段）：

```jsonc
{
  "version": 1,
  "workspace": { "dataDir": "./data", "logLevel": "info" }
}
```

---

## 7. 事件与扩展点

### 7.1 发出的事件

| 事件 | 载荷 | 监听者 |
|---|---|---|
| `config/changed` | `ConfigDiff` | hmr（决定 L0/L1/L2/L3 动作）、WebUI（刷新表单） |
| `config/revision` | `{ revision, actor, at }` | observability（审计）、WebUI（角标） |
| `config/invalid` | `{ issues, source }` | WebUI（错误提示）、CLI（打印） |
| `secret/missing` | `{ name, pointer }` | WebUI（引导去设置）、observability（warn） |

### 7.2 扩展点

| 想扩展 | 做法 |
|---|---|
| 给某个字段加新等级 | 在插件 schema 上 `.meta({ reloadLevel })`；不使用未登记等级 |
| 加一个新的根配置段 | 先改 [23-配置约定](../../20-约定/23-配置约定.md) 与本文档 §4.1，再加 schema |
| 自定义校验 | 插件在 `internal/config` 阶段（fiber 内）做业务校验；ConfigStore 不提供钩子 |
| 自定义 secret 后端 | 替换 `credentials` 服务实现（M4 之后） |

**不提供**"配置校验钩子"扩展：让任意插件参与根配置校验会引入启动期的不确定性（校验顺序、失败归属）。跨字段校验写在 ConfigStore 的业务规则表里。

---

## 8. 错误处理与降级

### 8.1 错误码

| 码 | 触发 | 可重试 | 用户可见文案方向 |
|---|---|---|---|
| `CONFIG_PARSE` | JSON 语法错误 | ✘ | 指出行列与附近字符 |
| `CONFIG_VALIDATE` | schema/业务校验失败 | ✘ | 逐条列出 pointer + 期望 |
| `CONFIG_NOT_LOADED` | 未 load 就读快照 | ✘ | 内部错误 |
| `CONFIG_CONFLICT` | 乐观锁冲突且无法合并 | ✘ | 列出冲突字段，提示刷新后重试 |
| `CONFIG_WRITE_LOCKED` | 文件被占用（Windows） | ✔ | 提示关闭占用程序 |
| `CONFIG_VERSION_TOO_NEW` | 配置版本高于程序 | ✘ | 提示升级 |
| `CONFIG_SECRET_INLINE` | secret 字段写了明文 | ✘ | 提示改用 `${secret:...}` |
| `CONFIG_SCHEMA_UNKNOWN` | 引用了未安装插件的 schema | ✘ | 提示先安装或移除 entry |

### 8.2 降级策略

| 场景 | 行为 |
|---|---|
| 文件缺失 | 致命（退出码 2），但若存在 `elysia.json.bak` 提示可用 |
| 插件 schema 未注册 | 该插件字段按 `unknown` 放行，fiber 激活时自己校验（最终仍会报错，只是晚一步） |
| 历史表写入失败 | 配置写入仍成功，记 error 日志（revision 能力降级，不影响运行） |
| secret 缺失 | 不致命；该字段 `undefined`，插件报错 |
| 文件监听期间校验失败 | 保持旧快照运行，发 `config/invalid`（见 §5.5） |

### 8.3 与崩溃的关系

- 写入是 `tmp + fsync + rename`，崩溃后磁盘上要么旧内容要么新内容。
- 启动时清理残留 `.tmp`（超过 1 分钟的），并记一条 info。
- `config_revisions` 与文件内容可能短暂不一致（文件已写、revision 未写就崩溃）→ 启动时若检测到 checksum 与最新 revision 不同，补写一条 revision。

---

## 9. 与其他模块的边界

| 邻居 | config 负责 | 邻居负责 | 交界物 |
|---|---|---|---|
| [400-kernel](400-kernel.md) | 使用 Service/effect/logger | 提供原语与状态机 | `Service`、`ElysiaError` |
| [401-loader](401-loader.md) | 读文件、校验、规范化为 `EntryTreeInput`、revision、原子写 | 把树变成 fiber；调 `load()` / `commit()` | `EntryTreeInput`、`ConfigSnapshot` |
| [403-hmr](403-hmr.md) | 接受 `commit({actor:'file-watch'})` | 监听文件、防抖、决定何时提交 | `ConfigWriteRequest` |
| [450-可观测性](../ops/450-可观测性.md) | 发 `config/revision` | 写 `audit_logs`、展示 | 事件载荷 |
| [425-过滤器](../runtime/425-过滤器.md) | 原样透传 `filter` 字段，仅做语法预检 | 把表达式编译为谓词 | `filter` 字段 |
| [23-配置约定](../../20-约定/23-配置约定.md) | 实现该文档描述的规则 | 定义规则本身 | — |

**三条最容易写错的边界**：

1. **config 不调 `ctx.plugin()`**——产树与执行树是两件事。
2. **config 不 import loader 的运行时值**——只允许 `import type { EntryTreeInput }`，避免环。
3. **hmr 不自己解析 JSON**——它只把字节交给 config，否则校验与 revision 又分叉了。

---

## 10. 测试要点

| # | 用例 | 断言 |
|---|---|---|
| 1 | 最小配置 | `load()` 返回 revision=1，快照深冻结 |
| 2 | 语法错 | `CONFIG_PARSE`，issue 含 line/col |
| 3 | 未知字段 | 严格模式下 `CONFIG_VALIDATE`，pointer 精确 |
| 4 | 插值 | `${env:X}` 有值/缺失/带默认 三种结果 |
| 5 | secret 引用 | 明文写 secret → `CONFIG_SECRET_INLINE` |
| 6 | 版本迁移 | v1 文件 → 迁移后写回，保留备份 |
| 7 | 原子写 | 模拟 rename 失败 → 重试 → 最终 `CONFIG_WRITE_LOCKED` 且原文件不变 |
| 8 | 乐观锁 | 并发两个 baseRevision 相同的 patch，一个成功一个冲突或合并 |
| 9 | 无变化写入 | diff 为空 → 不写盘、不发事件 |
| 10 | 指针表 | 1000 个字段读取，每次 O(1)（基准） |
| 11 | 等级收集 | 插件 schema 的 meta 被正确登记；未标注按 L1 |
| 12 | 文件权威 | 外部改文件 → `actor:'file-watch'` → 快照更新、不写回 |
| 13 | 崩溃残留 | 存在 `.tmp` → 启动清理并 warn |
| 14 | 回滚 | `rollback(n)` 产生新 revision，内容等于历史 n |
| 15 | 脱敏 | `history()` 与 RPC 中 secret 字段为 `***` |

**基准**：`load()` 对 500 个 entry 的配置 < 20ms；`preview()` < 5ms。

---

## 11. 反模式

1. ❌ 任何模块直接 `fs.readFile('elysia.json')`（绕过校验与 revision）。
2. ❌ 在业务代码里缓存 `ctx.config.agent` 对象（L0 换引用后读到旧值）。
3. ❌ 用 `commit()` 存动态数据（用户、频道、记忆）。
4. ❌ 在配置里写表达式/脚本（只允许 `${env:...}` 与 `${secret:...}`）。
5. ❌ 给所有字段标 `L3`（"反正重启最稳"——这会让"不重启"承诺失效）。
6. ❌ 在 `config/changed` 监听器里同步写盘（重入）。
7. ❌ 把 `config_revisions` 当业务表查询（它只用于回滚与审计）。
8. ❌ 把 secret 明文写进 `$comment`（会进版本库）。

---

## 12. 未决事项

- **`schemaRegenDebounceMs` 的粒度**：当前是"全局防抖"，多插件连续激活会多次触发；候选方案 A：合并到一次微批（推荐）；方案 B：仅在 `elysia config schema` 命令时生成，运行期不自动生成。倾向 A + 提供 B 作为关闭开关。
- **配置段是否支持 `extends`**：允许用户项目继承模板配置能减少重复，但会让"最终配置是什么"难以推理。候选：A 不支持（当前）；B 支持但 `elysia config show --resolved` 必须给出完全展开的结果。待在 M3 用户测试后定。
- **`config_revisions` 的保留策略**：当前"最近 100 条 + 每月一条"。若用户频繁通过 WebUI 调参，100 条可能只覆盖几天。候选：按时间保留（最近 30 天全留 + 每月快照）。
