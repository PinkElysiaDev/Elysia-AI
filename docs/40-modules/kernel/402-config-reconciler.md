# 402 · JSONC 配置引擎、三方合并、原子写与 L0/L1 热协调

---

## 1. 一句话职责与通俗类比

- **一句话职责**：`ctx.config` 负责以 **JSONC（保注释、支持尾逗号）** 解析与原子写回 `elysia.config.json`，通过 **Zod v4 同步校验**给出精确到 `file:line:column + JSON Pointer + 修复建议` 的诊断，解析 `${secret:*}` 与 `${env:*}` 双信任密钥源并拦截生产明文，并在三方并发编辑（磁盘手改 / WebUI / Agent）下执行乐观版本合并与 **L0 / L1 / L2 最小扰动热协调**。
- **通俗类比**：把 `ctx.config` 想象成**一间同时装有图纸版本锁、保险箱与分路断路器的智能总控室**——
  - 你和同事在纸质蓝图（`elysia.config.json`）边缘写的中文批注（注释），机器每次改图都会原封不动保留；
  - 真正的门禁卡密码全锁在旁边的小保险箱（`data/secrets.json`）或环境变量里，蓝图上只贴编号标签；
  - 谁改了哪个房间的开关，总控室先比对版本号防止互相覆盖，再精确决定“只调参数不拉闸（L0）”、“只断那间房的分支空开（L1，绝不碰总控台 WebUI）”，还是“必须停机换主闸（L2）”。

---

## 2. 包归属、服务键与依赖边界

| 维度 | 规范定义 |
|---|---|
| **所属包** | `@elysia-ai/kernel`（`packages/kernel/src/config/*`），架构层级 **L0** |
| **注册服务键** | `ctx.config`（`ConfigService`） |
| **核心源码文件** | `src/config/service.ts`、`src/config/parser.ts`、`src/config/secrets.ts`、`src/config/writer.ts`、`src/config/diff-tier.ts`、`src/config/watcher.ts`、`src/config/schema.ts` |
| **依赖项** | `jsonc-parser`、`zod`（v4）、`node:fs/promises`、`node:crypto`、同包 `SecretRedactor` 与 `ctx.events` |
| **硬依赖红线** | **严格零依赖 `@elysia-ai/database`！** 配置修改后的历史版本审计（`config_revisions`）完全通过派发权威事件 **`config/reconciled`** 实现解耦：当 `ctx.db` 在线时由 `@elysia-ai/database` 异步订阅落账；即使数据库宕机或尚未初始化，`ctx.config` 依然 100% 正常工作并写盘保留本地备份。 |

---

## 3. 核心概念与工作机制

### 3.1 JSONC 解析、Zod v4 同步校验与精准行列定位

传统配置报错只抛一句 `Expected number, received string`，用户面对几百行配置无从下手。`ctx.config` 在解析层构建了“**CST 偏移索引 + Zod 路径回溯**”两级定位器：

1. **AST/CST 解析**：使用 `jsonc-parser` 的 `parseTree(rawText, parseErrors, { allowTrailingComma: true })` 同时保留语法树节点（含每个键值的精确字节 `offset` 和 `length`）与原始文本。
2. **行首偏移表二分查找**：对原始文本一次性扫描 `\n` 构建 `lineStarts: number[]`，任意 `offset` 可在 `O(log L)` 内换算为 `1-based line:column`。
3. **严格同步 Zod v4 校验**：执行 `RootConfigSchema.safeParse(resolvedObject)`（严禁异步 `.refine` / `.transform`，满足 Cordis v4 同步 `resolveConfig` 契约）。
4. **错误富化与修复建议**：对每条 Zod Issue，利用 `findNodeAtLocation(rootNode, issue.path)` 找回对应 JSONC 节点偏移，拼装为标准 `ConfigValidationIssue`：
   - 位置：`elysia.config.json:63:21`
   - 指针：`/entries/2/config/cooldownMs`（RFC 6901 JSON Pointer）
   - 原因 + 可执行修复提示（例如“期望为 >= 0 的整数，实际收到字符串 `"5000"`；修复：去掉引号改为 `5000`”）。

### 3.2 双信任源密钥解析、生产防明文与响应掩码

`ctx.config` 只承认两种受信任的动态密钥占位符，全部在**加载到内存的瞬间即时求值，绝不写回 `elysia.config.json`**：

| 占位符语法 | 解析来源 | 缺失时行为 | 典型场景 |
|---|---|---|---|
| **`${secret:key}`** | 本地 `data/secrets.json`（POSIX 强制 `0600` 权限，Windows 限当前用户 ACL） | 立即抛出 `CONFIG_SECRET_NOT_FOUND`（带精准行列号） | 本地部署、桌面端、通过 WebUI 面板录入管理 |
| **`${env:VAR_NAME}`** | 当前进程 `process.env[VAR_NAME]` | 立即抛出 `CONFIG_SECRET_NOT_FOUND`（带精准行列号） | Docker / Kubernetes / CI / 云平台 Secret 注入 |

#### 生产严格模式防明文拦截（`CONFIG_SECRET_PLAINTEXT`）

在配置校验阶段，扫描器会结合根配置与各插件的 Zod Schema 元信息 `.meta({ secret: true })`，核查每一个敏感字段在原始 JSONC 中的字面值：

- 若原始值**既不是 `${secret:...}` 也不是 `${env:...}`**：
  - 当 `NODE_ENV === 'production'` 或 `runtime.strictSecrets === true`（默认开启）时，**直接拒绝加载/提交**，抛出 `CONFIG_SECRET_PLAINTEXT` 并指明精确 `file:line:column` 及迁移命令 `elysia secret set <key>`；
  - 仅当非生产环境且显式配置 `runtime.strictSecrets: false` 时，降级打印醒目 `WARN` 日志放行。
- **全链路自动注册脱敏与掩码视图**：
  - 凡经 `${secret:*}`、`${env:*}` 或标注 `secret: true` 解析出的非空字符串，立刻注册进 `kernel.redactor`（触发日志与堆栈全文擦除）；
  - 向 WebUI / RPC / Agent 暴露配置时，一律走 `ctx.config.getMaskedSnapshot()`，敏感字段永不吐明文，统一返回掩码描述对象 `{ masked: true, source: 'secret' | 'env' | 'plaintext', ref?: string, value: '***' }`。

### 3.3 L0 / L1 / L2 热更新分级决策器与配置 Diff 算法

当新配置通过语法、密钥与 Schema 校验后，**Diff 与分级决策器**对「旧规范化配置」与「新规范化配置」执行结构化递归比对，生成脱敏后的 RFC 6902 Patch、受影响路径列表与变更的 `entry.id` 集合，并按**最高影响级别（`L2 > L1 > L0`）**路由：

```mermaid
flowchart TD
  NEW["校验通过的新配置快照\n(已解密钥、已冻结)"] --> DIFF["结构化 Diff 计算器\n生成脱敏 RFC 6902 Patch\n+ changedPointers + affectedEntryIds"]
  DIFF --> TIER{"决策最高热更等级\nmax(tier of changedPointers)"}

  TIER -->|"L0: 仅 runtime.* / agent.* 等热读项"| L0["【L0 零重启热读】\n1. 原子替换内存只读快照\n2. 触发匹配路径的 watch(pointer) 回调\n3. 发射 config/reconciled (level='L0')\n-> 0 Fiber 重载 · 0 连接中断"]

  TIER -->|"L1: entries[*] 变更 / database.url 或 pool 变更"| L1["【L1 精确子树重载】\n1. 原子替换内存只读快照\n2. 若 database.* 变更: 仅重载 database 根子 Fiber 及其依赖子树\n3. 若 entries 变更: 调用 ctx.loader.reconcile(nextEntries)\n4. 发射 config/reconciled (level='L1')\n-> ctx.webui 纹丝不动 · WS 0 断连"]

  TIER -->|"L2: webui.host / port / tls\n或 database.dialect 切换"| L2["【L2 受控进程重启】\n1. 新配置已原子落盘\n2. 发射 config/reconciled (level='L2', restartRequired=true)\n3. 通知控制面预告并走 kernel.shutdown(exitCode=51)\n-> Supervisor 1-2s 内拉起新 Worker，前端无感续订"]
```

#### 默认路径分级决策表

| 变更路径模式 | 判定级别 | 实际执行动作 | 是否影响 `ctx.webui` |
|---|---|---|---|
| `/runtime/prefixes`、`/runtime/nicknames`、`/runtime/defaultLocale`、`/runtime/selfMessagePolicy`、`/runtime/strictSessionDisposedGuard`、`/runtime/permissionLevels`、`/runtime/defaultChannelRouting`、`/runtime/log/level`、`/runtime/log/ringBufferSize` | **L0** | 替换内存快照 + 触发 `watch`（`ringBufferSize` 原地动态扩缩容） | 完全无影响 |
| `/agent/defaultModel`、`/agent/maxStepsPerTurn`、`/agent/maxConcurrentTurns`、`/agent/defaultTemperature`、`/agent/approvalTimeoutMs` | **L0** | 替换内存快照，下一次 Step/Turn 即时生效（`defaultTemperature` 直连 LLM 请求） | 完全无影响 |
| `/runtime/log/file/enabled` | **L1** | 重建日志落盘输出流，不影响业务与控制面 | 零影响，不断连 |
| `/runtime/log/file/dir`、`/runtime/log/file/maxFileSizeMb`、`/runtime/log/file/maxDays`、`/runtime/otel/*` | **L2** | 变更日志轮转目录/配额或 OTel 导出器配置，落盘后触发受控退出码 `51` 重启 | 预告后 1–2s 自动重连补洞 |
| `/entries/<idx>/*`（新增/删除/启停/修改单条目 `config`/`when`/`filter`/`group`） | **L1** | `ctx.loader.reconcile()` 按 `id` 仅更新受影响 Fiber | **零影响，不断连** |
| `/database/url`、`/database/pool/*`（同方言变更） | **L1** | 仅卸载并重建 `database` 根子 Fiber 及依赖 `ctx.db` 的业务子树 | **零影响，不断连**（因 `webui` 不强依赖 `db`） |
| `/webui/auth/*` | **L0** | 内存刷新鉴权配置 | 零中断 |
| `/webui/host`、`/webui/port`、`/webui/enabled`、`/webui/tls/*` | **L2** | 落盘后触发受控退出码 `51` 交接守护进程重启 | 预告后 1–2s 自动重连补洞 |
| `/database/dialect`（跨方言切换：SQLite ↔ PostgreSQL） | **L2** | 落盘后触发受控退出码 `51` 干净切换底层连接驱动与恢复流程 | 预告后 1–2s 自动重连补洞 |

### 3.4 三方并发写回保护、保注释编辑与 Windows 原子 `rename`

现实生产环境中，配置文件往往面临**三方并发写入者**：管理员在编辑器里**磁盘手改**、`@elysia-ai/webui` 表单点击保存（**WebUI 修改**）、以及授权运维工具或 CLI 自动补丁（**Agent 修改**）。为了绝不丢注释、绝不互相覆盖、绝不把文件写坏成 0 字节，`ctx.config.patch()` 执行严格的**六步并发写回协议**：

```mermaid
sequenceDiagram
  autonumber
  participant CALLER as 写入方 (WebUI / Agent / CLI)
  participant CFG as ctx.config (WriteMutex)
  participant DISK as 磁盘 (elysia.config.json)
  participant BUS as ctx.events
  participant DB as ctx.db (可选在线)

  CALLER->>CFG: patch({ expectedRev, actor, edits })
  CFG->>CFG: ① 获取进程内 WriteMutex 串行化
  CFG->>DISK: ② 重读磁盘最新文本并算 diskHash
  alt 磁盘未外部改动 且 expectedRev === currentRev
    CFG->>CFG: ③ 直接以当前文本为基线，用 jsonc-parser modify()+applyEdits() 保注释打补丁
  else 磁盘有外部手改 (diskHash !== baseHash)
    CFG->>CFG: ③ 三方合并检测: 计算磁盘外部改动路径与本次 edits 路径是否相交
    alt 路径无冲突 (可安全三方合并)
      CFG->>CFG: 以最新磁盘文本为基线重放 edits (保留外部手改与全部注释)
    else 路径冲突 或 expectedRev 落后且不允许自动合并
      CFG-->>CALLER: 抛出 StaleWriteError (CONFIG_CONFLICT 409, 附 currentRev 与冲突路径)
    end
  end
  CFG->>CFG: ④ 预校验闸门 (JSONC + 密钥 + Zod v4 同步校验，失败即中止不碰磁盘)
  CFG->>DISK: ⑤ 滚动备份 -> 写同目录 .tmp -> fileHandle.sync() (fsync)\n-> 原子 rename (Windows EACCES/EBUSY/EPERM 最多 10 次线性退避)
  CFG->>CFG: ⑥ 递增 rev、更新快照与自写回声指纹、执行 L0/L1/L2 协调
  CFG->>BUS: emit('config/reconciled', event)
  BUS--)DB: 若 ctx.db 在线，异步写入 config_revisions (脱敏 patch + snapshot_hash)
  CFG-->>CALLER: 返回 ConfigPatchResult (新 rev + level + diff)
```

#### Windows 原子替换 10 次线性退避细则

在 Windows 上，杀毒软件（如 Windows Defender 实时扫描）或文件索引服务会在 `.tmp` 刚写完 `fsync` 后的几毫秒内短暂锁住文件句柄，导致紧接着的 `fs.rename(tmpPath, targetPath)` 抛出 `EACCES`、`EBUSY` 或 `EPERM`。

- 写回器固定在 `elysia.config.json` **同一目录**生成临时文件（避免跨盘符 `EXDEV` 错误）；
- 完成 `fileHandle.writeFile(...)` 与 `await fileHandle.sync()` 并关闭句柄后，执行原子 `fs.rename`；
- 若捕获 `EACCES` / `EBUSY` / `EPERM`，执行 **最多 10 次线性退避重试**（第 `k` 次等待 `25 * k` ms，即 `25ms, 50ms, 75ms, ..., 250ms`，总退避窗口约 1.375 秒）；
- 若 10 次全部耗尽，清理残留 `.tmp` 文件并抛出可重试错误 `CONFIG_WRITE_LOCKED`（HTTP `503`），原 `elysia.config.json` 毫发无损。

---

## 4. 核心 API 与契约定义

以下接口定义 100% 遵守 `erasableSyntaxOnly: true`（纯 `as const` 对象联合类型、无装饰器、无构造函数参数属性）：

```ts
// packages/kernel/src/config/types.ts
import { ElysiaError, ErrorDomain } from '../errors.ts'
import type { Disposable } from '../cordis-facade.ts'

export const HotReloadLevel = {
  L0_HOT_READ: 'L0',
  L1_SUBTREE_RELOAD: 'L1',
  L2_PROCESS_RESTART: 'L2',
} as const

export type HotReloadLevel = (typeof HotReloadLevel)[keyof typeof HotReloadLevel]

export interface ConfigValidationIssue {
  readonly code: string
  readonly filePath: string
  readonly line: number
  readonly column: number
  readonly jsonPointer: string
  readonly message: string
  readonly suggestion?: string
}

export interface JsoncPatchOp {
  /** JSON Path 分段数组，如 ['entries', 0, 'config', 'cooldownMs'] */
  readonly path: readonly (string | number)[]
  /** 设为 undefined 表示删除该属性/数组元素 */
  readonly value: unknown
}

export interface ConfigPatchRequest {
  /** 乐观锁基准版本号；必须与当前 rev 匹配，否则抛出 StaleWriteError */
  readonly expectedRev: number
  /** 操作来源标识，如 'webui:admin' | 'cli:local' | 'agent:ops' */
  readonly actor: string
  /** 变更人类可读摘要（用于日志与 config_revisions 审计） */
  readonly summary: string
  /** 局部保注释修改操作列表 */
  readonly edits: readonly JsoncPatchOp[]
  /** 是否仅做预校验与分级预测而不落盘生效，默认 false */
  readonly dryRun?: boolean
  /** 磁盘存在无冲突外部手改时是否允许三方自动合并，默认 true */
  readonly allowThreeWayMerge?: boolean
}

export interface RedactedPatchItem {
  readonly op: 'add' | 'remove' | 'replace'
  readonly path: string
  readonly value?: unknown
}

export interface ConfigPatchResult {
  readonly rev: number
  readonly snapshotHash: string
  readonly level: HotReloadLevel
  readonly restartRequired: boolean
  readonly changedPointers: readonly string[]
  readonly affectedEntryIds: readonly string[]
  readonly redactedPatch: readonly RedactedPatchItem[]
  readonly reconciledAt: number
}

export interface ConfigReconciledEvent {
  readonly status: 'applied' | 'rejected'
  readonly rev: number
  readonly actor: string
  readonly summary: string
  readonly level: HotReloadLevel
  readonly restartRequired: boolean
  readonly snapshotHash: string
  readonly redactedPatch: readonly RedactedPatchItem[]
  readonly changedPointers: readonly string[]
  readonly affectedEntryIds: readonly string[]
  readonly issues?: readonly ConfigValidationIssue[]
  readonly timestamp: number
}

export class StaleWriteError extends ElysiaError {
  readonly expectedRev: number
  readonly currentRev: number
  readonly conflictPointers: readonly string[]

  constructor(params: {
    readonly expectedRev: number
    readonly currentRev: number
    readonly conflictPointers: readonly string[]
  }) {
    super({
      code: 'CONFIG_CONFLICT',
      domain: ErrorDomain.CONFIG,
      message: `Config version mismatch: expected rev ${params.expectedRev}, current rev ${params.currentRev}`,
      httpStatus: 409,
      retryable: true,
      details: {
        expectedRev: params.expectedRev,
        currentRev: params.currentRev,
        conflictPointers: params.conflictPointers,
      },
    })
    this.name = 'StaleWriteError'
    this.expectedRev = params.expectedRev
    this.currentRev = params.currentRev
    this.conflictPointers = params.conflictPointers
  }
}

export interface ConfigSnapshot {
  readonly rev: number
  readonly snapshotHash: string
  readonly loadedAt: number
  readonly data: Readonly<ElysiaRootConfig>
}

export interface ConfigService {
  /** 获取当前冻结的只读配置快照（L0 热读统一入口，禁止跨请求缓存可变引用） */
  getSnapshot(): ConfigSnapshot
  /** 获取面向 WebUI/API 的全脱敏配置视图（敏感字段永不返回明文） */
  getMaskedSnapshot(): {
    readonly rev: number
    readonly snapshotHash: string
    readonly rawJsonc: string
    readonly data: Readonly<Record<string, unknown>>
  }
  /** 仅限受控内部调用：读取指定密钥当前解析值 */
  getSecret(key: string): string | undefined
  /** 原子写入/更新 data/secrets.json 中的托管密钥，并刷新脱敏集合 */
  setSecret(key: string, value: string): Promise<void>
  deleteSecret(key: string): Promise<boolean>
  listSecretKeys(): readonly string[]
  /** 仅校验给定 JSONC 文本，返回结构化错误列表（不改内存与磁盘） */
  validate(rawText: string): {
    readonly ok: boolean
    readonly issues: readonly ConfigValidationIssue[]
  }
  /** 带乐观锁、三方合并、保注释原子写与 L0/L1/L2 协调的权威配置提交入口 */
  patch(request: ConfigPatchRequest): Promise<ConfigPatchResult>
  /** 手动或由文件监听触发从磁盘重新加载并协调 */
  reloadFromDisk(actor?: string): Promise<ConfigReconciledEvent>
  /** 订阅特定 JSON Pointer（精确路径，无通配符）的 L0 变更 */
  watch(pointer: string, listener: (nextValue: unknown, prevValue: unknown) => void): Disposable
}
```

> **编码注意**：调用方（如 Agent 运维工具或 CLI）遇到 `StaleWriteError` 时，应执行标准的“**重新 `getSnapshot()` → 重新计算 `edits` → 携带新 `expectedRev` 重试（最多 3 次）**”循环，绝不可跳过版本检查强行覆写。

---

## 5. 数据结构、存储与配置项

### 5.1 `elysia.config.json` 权威 8 顶层键

全仓锁定 8 个顶层键，Zod Schema 使用 `.strict()` 拦截拼错的顶层字段：

1. `$schema`（可选字符串）：指向 `./node_modules/@elysia-ai/kernel/schemas/elysia.config.schema.json`。
2. `schemaVersion`（字面量 `1`）：主配置格式版本。
3. `runtime`：全局指令前缀、昵称（`nicknames`，默认 `['爱莉希雅', '爱莉', 'Elysia']`）、默认语言、自发消息策略（默认 `'observe-only'`）、`strictSecrets`、两层动态权限等级表 `permissionLevels`、多 Bot 默认频道路由 `defaultChannelRouting`、日志（`log.level` / `log.ringBufferSize` / `log.file.*`）、`otel.*`、`outbound.*` 与关机宽限配置。
4. `database`：`dialect`（`'sqlite' | 'postgres'`）、`url`、`pool`。
5. `webui`：`enabled`、`host`、`port`、`basePath`、`auth`（`mode: 'token' | 'cookie' | 'both'`）、`tls?`（直连 Node `https.createServer`）、`trustedProxies`、`allowedOrigins`、`maxUploadBytes`、`ws`。
6. `agent`：`defaultModel`、`maxStepsPerTurn`、`maxConcurrentTurns`、`defaultTemperature`、`microcompact`、`compaction`（含 `maxReactiveCompactsPerTurn` / `reactiveCompactMinReclaimRatio`）、`toolsSecurity`（含 `approvalTimeoutMs` / `sandbox`）、`skills`、`subagents`（不再包含 `agent.memory.*` / `agent.mcp.*`）。
7. `fusion`：Bot×Agent 原生融合全局配置（`mode`、`delegatedPlatforms`、`defaultRoutingMode`、`autoForkOnQuote`、`trigger`、`ambient`、`coalesce`、`busyPolicy`、`streaming`、`rateLimit`、`approvalRelay`；`trigger.nicknames` 省略时继承 `runtime.nicknames`）。
8. `entries`：扁平 `ConfigEntry[]` 数组（含 `id`、`plugin`、`enabled`、`required?`、`group?`、`when?`、`filter?`、`config`）。

### 5.2 文件存储载体与权限

| 文件路径 | 格式 | 权限要求 | 写盘策略 | 保留策略 |
|---|---|---|---|---|
| `elysia.config.json` | JSONC（UTF-8） | 默认项目权限 | `jsonc-parser` 保注释修改 → 同目录 `.tmp` → `fsync` → 10 次线性退避原子 `rename` | 每次改前备份旧版 |
| `data/secrets.json` | 紧凑 JSON（`{ version: 1, secrets: Record<string, string> }`） | POSIX `0600`（启动时若发现放宽至组/他人可读则打 `WARN` 或强制修正） | 同目录 `.tmp`（mode `0600`）→ `fsync` → 10 次线性退避原子 `rename` | 不入 Git，不进 `config_revisions` |
| `data/backups/config/elysia.config.<ts>.json` | JSONC 原始快照 | 默认 | 写新配置前拷贝落盘 | 默认滚动保留最近 **20 份** |

### 5.3 与 `config_revisions` 表的零依赖事件桥接契约

`@elysia-ai/kernel` 不导入也不调用 `@elysia-ai/database`。在 P3 阶段 `ctx.db` 启动后，由 `@elysia-ai/database` 主动订阅 `config/reconciled` 完成落账：

```ts
// 位于 packages/database/src/config-audit-bridge.ts（示意：由 database 单向依赖 kernel）
ctx.on('config/reconciled', (event) => {
  if (event.status !== 'applied') return
  // 异步写入 config_revisions（rev, actor, summary, patch_json, snapshot_hash, created_at）
  // 写入失败仅记录 warn 日志，绝不反向阻塞或回滚已生效的 elysia.config.json
  void persistConfigRevision(ctx.db, event).catch((err) => {
    ctx.logger('database').warn({ err, rev: event.rev }, 'failed to record config_revisions')
  })
})
```

---

## 6. 生命周期与并发/异常边界

1. **运行期热更失败安全回滚铁律**：
   - 无论是磁盘外改触发 `reloadFromDisk()` 还是 WebUI 提交 `patch()`，一旦出现 JSONC 语法错、Schema 校验失败、`${secret:*}` 缺失或生产明文违规，`ctx.config` **拒绝替换当前内存快照**，保持上一份有效配置继续平稳服务，并发射 `config/reconciled (status: 'rejected', issues)` 推送精准行列错误给 WebUI 与日志。
2. **文件监听防抖与自写回声抑制**：
   - `fs.watch` 监听 `elysia.config.json`（及父目录 rename 事件，兼容 Vim/VS Code 的原子保存行为），防抖窗口默认 `250ms`；
   - 每次通过 `ctx.config.patch()` 落盘后，记录刚写入文本的 `lastWrittenHash`；随后 `fs.watch` 触发重读时若 `diskHash === lastWrittenHash`，直接静默跳过，避免一次保存触发两次协调。
3. **三方并发竞争边界**：
   - 进程内所有 `patch()` 与 `reloadFromDisk()` 共享同一把异步 `WriteMutex`，杜绝同时生成两份互相覆盖的 `.tmp`；
   - 若编辑器正在保存半截文件导致短时 JSONC 语法报错，`reloadFromDisk()` 按失败安全回滚静默保留旧快照并打 `WARN`，待编辑器写完下一帧触发监听即可自动恢复。
4. **敏感密钥热刷新边界**：
   - 调用 `setSecret(key, newValue)` 修改某个 API Key 或 Bot Token 后，`ctx.config` 自动定位引用了 `${secret:<key>}` 的 `entries`（例如对应适配器或 LLM Provider），精准触发这些条目的 **L1 子树重载**，并同步更新 `kernel.redactor` 活跃脱敏集，无需重启整机。

---

## 7. 关键测试验收场景

| 测试文件 | 验收场景与断言标准 |
|---|---|
| `config-jsonc-writer.test.ts` | **保注释无损编辑**：构造含行注释 `//`、块注释 `/* */`、空行与尾逗号的 JSONC，经 `patch()` 修改深层 `entries[1].config.cooldownMs` 并新增条目后，断言原有全部注释字节级完整保留。 |
| `config-diagnostics.test.ts` | **精确行列与 Pointer 定位**：分别注入语法缺逗号、Zod 类型错、未知顶层键 3 类错误，断言返回精确 `line`、`column`、`jsonPointer` 与非空 `suggestion`。 |
| `config-secrets.test.ts` | **双源解析、防明文与掩码**：验证 `${secret:*}` 与 `${env:*}` 正常解析且永不写回配置文件；`NODE_ENV=production` 写入明文 token 必抛 `CONFIG_SECRET_PLAINTEXT`；引用不存在密钥必抛 `CONFIG_SECRET_NOT_FOUND`；`getMaskedSnapshot()` 0 处明文泄漏。 |
| `config-reconciler-tier.test.ts` | **L0 / L1 / L2 精确分流**：修改 `runtime.prefixes` 断言返回 `level: 'L0'` 且 0 个 Fiber 重建；修改 `entries[0].config` 或 `database.url` 断言返回 `level: 'L1'` 且 `ctx.webui` Fiber 的 `uid` / `epoch` 纹丝不动；修改 `webui.port` 断言返回 `level: 'L2'` 与 `restartRequired: true`。 |
| `config-concurrency-windows.test.ts` | **三方合并 + `StaleWriteError` + Windows 10 次重试**：① 磁盘外部修改 `runtime.nicknames` 同时 WebUI 提交修改 `agent.defaultTemperature` → 三方合并成功且两者均保留；② 二者同改 `runtime.prefixes` → 抛出 `StaleWriteError (409)`；③ Mock `fs.rename` 前 9 次抛出 `EBUSY`、第 10 次成功 → 断言成功落盘且无残留 `.tmp`；第 10 次仍失败 → 抛出 `CONFIG_WRITE_LOCKED` 且清理 `.tmp`。 |
| `config-no-db-decoupling.test.ts` | **零 DB 依赖验收**：在未加载 `@elysia-ai/database` 的纯内核环境中执行 `patch()`，断言落盘成功、发射 `config/reconciled` 且无任何 DB 报错；随后挂载模拟 `ctx.db` 订阅器，再次 `patch()` 断言脱敏 patch 成功写入 `config_revisions`。 |

---

## 8. 设计权衡与常见误区

### 关键设计权衡

1. **三方合并仅对“不相交 JSON Path”自动合并，同路径冲突严格抛 `StaleWriteError`**
   - 不试图做黑盒级文本行合并（容易把配置语义合坏），而是在 AST Path 层面做确定性判定：互不相交则自动保留双方改动，撞在同一路径则透明报错交由调用方重读重试。
2. **用 `config/reconciled` 事件桥接审计表，绝不让 `kernel` 感知 `database`**
   - 牺牲了“配置文件写入与数据库审计行处于同一分布式 ACID 事务”的理论洁癖，换取了极其关键的架构收益：数据库挂掉、连接串写错或迁移失败时，管理员依然能通过 `ctx.config` 修改数据库配置并一键救活系统。

### 开发者常见误区

- **误区 1：在插件启动时把 L0 配置项拷贝到模块级变量（如 `const prefixes = ctx.config.getSnapshot().data.runtime.prefixes`）**
  - 结果是管理员在 WebUI 改了命令前缀后根本不生效。L0 配置必须在每次使用时现读 `ctx.config.getSnapshot()`，或通过 `ctx.config.watch('/runtime/prefixes', ...)` 同步更新。
- **误区 2：监听不存在的旧事件名 `config/committed`**
  - 全仓唯一权威配置协调事件是 **`config/reconciled`**，订阅错误名称会永远收不到通知。
- **误区 3：在业务代码或 CLI 脚本里手写 `fs.writeFile('elysia.config.json', JSON.stringify(obj, null, 2))`**
  - 这会瞬间蒸发用户所有注释、绕过三方合并与备份，还在 Windows 下存在 0 字节损坏风险。任何程序化改配置必须统一走 `ctx.config.patch()`。
- **误区 4：在插件 Zod `Config` Schema 中编写异步 `.refine(async ...)`**
  - 会直接触发 Cordis v4 同步校验异常；网络连通性、Token 有效性检测应放在 `[Service.init]()` 或 `ctx.effect` 中异步执行。

---

## 关联文档

- 上一篇：[401 · 内核外观、Cordis v4 补丁治理与启动编排](./401-kernel-and-cordis.md)
- 下一篇：[403 · 插件装载器、条目树托管与开发态 HMR 边界](./403-loader-and-dev-hmr.md)
- 配置与密钥总规范：[22-config-and-secrets.md](../../20-conventions/22-config-and-secrets.md)
- 四分存储与审计表：[30-database-schema.md](../../30-data/30-database-schema.md)、[31-storage-and-migrations.md](../../30-data/31-storage-and-migrations.md)
