# 451 · CLI 唯一入口、轻量双进程守护、可观测性与部署（CLI, Daemon & Observability）

> **所属层**：L6 · 应用与运维层（Apps & Operations）｜**核心包**：`@elysia-ai/cli`（`apps/cli/`），协同 `@elysia-ai/kernel` 日志/追踪桥与 `@elysia-ai/webui` 健康探针

---

## 一、一句话职责与通俗类比

**一句话职责**：`@elysia-ai/cli` 是 Elysia-AI 全仓**唯一的应用可执行入口**，统一承接项目脚手架、开发态热监控（`DevWatcher`）、配置校验回滚、一键环境体检（`doctor`）、会话 `.jsonl` 导出，以及基于 IPC 心跳与确定性退出码（`0` / `1` / `2` / `51` / `52`）的**轻量双进程守护协议**；同时与内核 Pino/环形缓冲/可选 OTel 观测体系、`/healthz` & `/readyz` 探针和容器/反代部署模板共同构成开箱即用的生产运维基线。

**通俗类比**：把 Elysia-AI 的运维体系想象成**一艘现代远洋货轮的单一驾驶台与轻量化机舱值守系统**：
- **唯一入口（`elysia` CLI）**：启航（`start`）、试航调试（`dev`）、船体体检（`doctor`）、查海图核对（`config validate`）、打捞黑匣子录像（`export-session`）全在同一个驾驶台完成，绝不让船员满甲板找七八个零散脚本；
- **轻量化双进程守护（Supervisor ↔ Worker）**：值班轮机长（Supervisor）盯着主机（Worker）的脉搏心跳（IPC）。如果主机回报“已完成计划性换装（退出码 **`51`**）”，轮机长立刻无缝启动新主机；如果主机回报“油路装反了/端口被占（退出码 **`1`**）”或“紧急锁机（退出码 **`52`**）”，轮机长立刻停手大声告警，**绝不傻乎乎地无限点火把引擎烧成废铁**；
- **可观测性与探针**：仪表盘不靠外部数据库也能在 1000 条黑匣子缓存里实时看日志，船外的码头调度（Kubernetes / Docker / Nginx）随时可通过 `/healthz` 和 `/readyz` 知道船是否活着、哪个货舱正在检修降级。

---

## 二、包归属、服务键与依赖边界

### 2.1 包与模块归属矩阵

| 职责模块 | 所属包与路径 | 定位与边界说明 |
|---|---|---|
| **CLI 唯一入口与双进程守护** | `@elysia-ai/cli`（`apps/cli/`，二进制名 `elysia`） | 位于架构最顶层 L6，负责编排 `P0 → P4` 冷启动（`bootstrap.ts`）与轻量双进程守护（`supervisor.ts`）。**严禁任何 L0~L5 核心包或插件反向依赖 `@elysia-ai/cli`！** |
| **开箱零代码模板** | `@elysia-ai/starter`（`Elysia-Plugins/apps/starter/`） | 仅依赖 `@elysia-ai/cli` 与官方插件仓基础插件，通过 `elysia init` 生成结构一致的部署目录。 |
| **结构化日志与 OTel 桥** | `@elysia-ai/kernel`（`src/logging/pino-exporter.ts`、`src/logging/otel-bridge.ts`） | P0 阶段装配：Cordis `ctx.logger` → 密钥双保险脱敏 → Pino NDJSON + 1000 条内存环形缓冲 + 可选 `@opentelemetry/api` OTLP 导出。零数据库依赖。 |
| **健康与就绪 HTTP 探针** | `@elysia-ai/webui`（`packages/webui/src/service.ts`） | 在 P2 阶段随控制平面单端口直接注册 `GET /healthz` 与 `GET /readyz`（无独立指标 HTTP 端点；`routes/diagnostics.ts` 仅承载 `system/*`、`diagnostics/*`、`identity/*` RPC），即使 P3 数据库宕机仍可正常应答探针。 |

### 2.2 为什么坚持“CLI 唯一应用入口原则”（师法 `dsh`）？

在不少 Node 开源项目中，用户常常困惑于“到底该跑 `node dist/index.js`、`pnpm start`、`tsx server.ts` 还是 `pm2 start ecosystem.config.cjs`”，导致环境变量加载顺序不一、退出码 `51` 无人接管、Windows 与 Linux 行为割裂。
Elysia-AI 借鉴 `dsh` 的单一应用入口纪律：
1. **无论本地开发、systemd 托管还是 Docker 容器部署，统一只认 `elysia <subcommand>` 这一个入口**；
2. 无需额外安装笨重的 PM2 / Forever 即可获得 L2 受控重载（退出码 `51`）、IPC 心跳防卡死与崩溃退避熔断；
3. 同时原生友好兼容 Docker PID-1 与 `systemd`，正确转发 `SIGINT` / `SIGTERM` 并尊重 6 步优雅关机协议。

---

## 三、核心概念与工作机制

### 3.1 `@elysia-ai/cli` 全量命令矩阵

| 命令 | 典型用法 | 核心职责 | 备注 / 关键选项 |
|---|---|---|---|
| **`elysia init`** | `elysia init [dir] [--force]` | 交互式/静默初始化新部署目录 | 生成带中文注释的 `elysia.config.json`、`skills/`、`.gitignore`、`data/`，自动收紧密钥文件权限为 `0600` |
| **`elysia start`** | `elysia start [--config <path>] [--safe-mode] [--no-supervisor]` | 生产模式启动（默认拉起轻量 Supervisor → Worker） | `--safe-mode`：单个业务插件配置报错时仅标记该条 `FAILED` 而不阻断 P2 控制面启动；`--no-supervisor`：单进程直跑（适合外部调试器附加） |
| **`elysia dev`** | `elysia dev [--config <path>] [--watch <dir>] [--no-supervisor]` | 开发模式启动，启用 **`DevWatcher`** 与彩色 `pino-pretty` | 监听 `elysia.config.json`、`skills/**/*.md` 及本地工作区插件构建产物变更：自动按 L0/L1 通知运行中 Worker 局部重载；核心底座变更通过 IPC 触发优雅 L2（退出码 `51`） |
| **`elysia web`** | `elysia web [--config <path>] [--host <host>] [--port <port>] [--safe-mode] [--no-supervisor]`<br>`elysia web open [--no-open] \| url \| auth-reset \| token-create` | 启动/管理控制平面 | 直接启动 WebUI（支持 `--port 0`）；`open`/`url` 打开或打印地址；`auth-reset` 离线重置 `data/webui-auth.json`；`token-create --role observer` 签发 API 令牌 |
| **`elysia config`** | `elysia config validate [path]`<br>`elysia config diff [--against <file> \| --latest-backup]`<br>`elysia config rollback [--to <file>] [--list] [--yes]`<br>`elysia config migrate [--dry-run \| --apply]` | 配置全生命周期离线/在线治理 | `validate` 输出精确 `file:line:column` 校验报告；`diff` 输出脱敏 RFC 6902 差异；`rollback` 通过 **`--to <file>`** 指定备份（不接受位置参数）并原子写回滚；`migrate` 检测 `schemaVersion` 并保注释预览/原子应用配置迁移 |
| **`elysia secret`** | `elysia secret set <key> [value] [--from-env <VAR> \| --stdin]`<br>`elysia secret migrate [--dry-run \| --apply]` | 密钥库读写与明文迁移 | `set` 校验键名并以 `0600` 原子写入 `data/secrets.json`（永不回显明文）；`migrate` 扫描配置中明文敏感字段迁移至 `SecretStore` 并保注释替换为 `${secret:<key>}` |
| **`elysia backup`** | `elysia backup [--output <dir>] [--include-secrets]` | 一致性时间戳热备 | 打包 `elysia.config.json` 与 SQLite `VACUUM INTO` 在线一致快照；默认排除 `data/secrets.json`（加 `--include-secrets` 显式包含） |
| **`elysia doctor`** | `elysia doctor [--config <path>] [--json] [--fix-perms]` | 一键全栈环境体检 | 逐项检查 Node ≥ 24.9、`elysia.config.json` 与密钥引用、`0600` 文件权限、WebUI 端口占用、SQLite 完整性及 `identity_rebind_failures` 待处理积压 |
| **`elysia identity`** | `elysia identity rebind-failures [--retry] [--id <id>] [--from <uid> --to <uid>] [--json]` | 身份合并重绑失败排查与重放 | 无 `--retry` 时只读直查 `identity_rebind_failures`（不启动 Agent/LLM）；离线 `--retry` 仅装配核心服务监听器（`permissions` / `agent`），**未加载的外部插件监听器按 Fail-Closed 策略跳过并保持 `pending`**，提示通过在线运行实例的 WebUI Owner RPC `identity/retryRebindFailures` 触发完整重放；支持 `--from <uid> --to <uid>` 直接幂等重放单对用户 |
| **`elysia export-session`** | `elysia export-session <sessionId> [--out <path>] [--config <path>]` | 导出标准 `.jsonl` 会话档案 | 从 `agent_sessions` 与 `agent_events` 按 `seq` 游标流式导出（首行会话头 + 后续每行一条事件 JSON），**强制经过 Secret Redactor 二次脱敏**，支持 stdout 或原子落盘 |

### 3.2 轻量双进程守护协议（Supervisor ↔ Worker）

在默认 `elysia start` / `elysia dev` 模式下，`@elysia-ai/cli` 启动一个极轻量（内存常驻 < 25MB、零业务依赖）的 **Supervisor 父进程**，通过 `child_process.fork()` 拉起运行 `bootstrap.ts` 的 **Worker 子进程**，并建立双向 Node IPC 通道：

```mermaid
stateDiagram-v2
  [*] --> SPAWNING: elysia start / dev 拉起 Supervisor
  SPAWNING --> RUNNING: fork(bootstrap.ts) + 建立 IPC 通道

  RUNNING --> READY: 收到 worker:ready（稳定运行 ≥ 30s 后清零崩溃退避计数）
  READY --> READY: 每 10s IPC ping/pong 心跳（连续 3 次超时判定事件循环假死）

  READY --> CONTROLLED_RELOAD: Worker 退出码 == 51（L2 受控热重载请求）
  CONTROLLED_RELOAD --> SPAWNING: 0 退避立即拉起全新 Worker（前端 WS 自动按 lastSeq 补洞）

  RUNNING --> FATAL_EXIT: 退出码 == 1（配置/启动致命错）或 52（强制安全停机）
  READY --> FATAL_EXIT: 退出码 == 52（强制停机）
  FATAL_EXIT --> [*]: 拒绝盲目重启！输出诊断并原码退出 (1 / 52)

  RUNNING --> CRASH_BACKOFF: 退出码 == 2 (RUNTIME_CRASH) / 其他非零 / OOM / 心跳假死强杀
  READY --> CRASH_BACKOFF: 退出码 == 2 (RUNTIME_CRASH) / 其他非零 / OOM / 心跳假死强杀
  CRASH_BACKOFF --> SPAWNING: 60s 内崩溃 < 5 次，指数退避 1s→2s→4s→8s→16s 后拉起
  CRASH_BACKOFF --> BREAKER_OPEN: 60s 内崩溃 ≥ 5 次（触发熔断器）
  BREAKER_OPEN --> [*]: 停止重启防风暴，输出崩溃摘要并以码 1 退出

  READY --> DRAINING: 收到 SIGINT / SIGTERM，Supervisor 转发优雅关机信号并启动 15s 保险丝
  DRAINING --> [*]: Worker 完成 6 步 shutdownKernel 退出码 0 → Supervisor 退出 0
```

#### 五项确定性退出码铁律（启动致命错与运行期崩溃严格分离）

| 退出码 | 常量名 | 触发语义 | Supervisor 行为 | 为什么这样定？ |
|---|---|---|---|---|
| **`0`** | `ExitCode.OK` | 正常优雅退出（完成 `shutdownKernel`） | 立即退出 `0`，**不重启** | 正常停机或容器缩容 |
| **`1`** | `ExitCode.FATAL_STARTUP` | 启动/配置致命错误（如顶层 JSONC 语法损坏、严格模式明文密钥、端口已被占用、数据库迁移校验和不匹配） | 打印清晰诊断摘要，**绝不重启**，原样退出 `1` | 彻底杜绝“配置少写个括号，守护进程每秒重启一次疯狂把磁盘日志打满”的事故 |
| **`2`** | `ExitCode.RUNTIME_CRASH` | Worker 就绪后的运行期未捕获异常 / 未处理 Promise 拒绝 | 触发**指数退避（1s → 2s → 4s → 8s → 16s）+ 熔断上限（60s 内最多 5 次）** | 将“启动期致命配置错（`1`，绝不重启）”与“运行期偶发崩溃（`2`，退避自愈）”彻底分流，消除 Node 默认异常码 1 与 `FATAL_STARTUP` 的冲突 |
| **`51`** | `ExitCode.CONTROLLED_RELOAD` | 受控 **L2 重载**（修改 `webui.port`/`database.dialect`、升级插件包、或 `DevWatcher` 触发） | **零退避**立即拉起全新 Worker | 延续双进程平滑替换的经典约定，且只在真正的 L2 变更时触发（L0/L1 永不退出进程！） |
| **`52`** | `ExitCode.FORCED_HALT` | 管理员紧急熔断停机或严重安全隔离锁定 | 立即停止守护并原样退出 `52`，**不重启** | 防止紧急止血后被守护进程偷偷拉起 |
| **其他非零 / 信号** | `SIGKILL` / OOM / 心跳假死 | 进程被 OS 强杀或事件循环假死 | 同退出码 `2` 触发**指数退避 + 60s 内 5 次熔断** | 既能从偶发底层抖动自愈，又保证坏掉的 Worker 不会引发无限重启风暴 |

### 3.3 可观测性全景：Pino + 1000 条环形缓冲 + 探针 + 可选 OTel

```mermaid
flowchart LR
  subgraph SOURCES["观测数据源 (全仓统一通过 L0 接口)"]
    LOG["ctx.logger('scope')\n(Cordis def-site 归因 + traceId/sessionId/turnId)"]
    METRIC["轻量运行指标收集器\n(事件循环延迟 · WS 连接 · QPS · 活跃 Turn · Token)"]
    SPAN["@opentelemetry/api Tracer\n(默认零开销 No-op，开启后记录入站→LLM→工具 Span)"]
  end

  REDACT["Secret Redactor 双保险脱敏闸门\n① 敏感字段名擦除  ② 已注册明文密钥指纹全文替换为 ***"]

  subgraph SINKS["多路零 DB 依赖观测出口"]
    RING["1000 条内存环形缓冲\n(带单调 seq，直供 WebUI 日志台与断线补洞)"]
    PINO["Pino Exporter\n开发: pino-pretty 彩色终端\n生产: stdout + data/logs/*.ndjson 轮转"]
    PROBES["HTTP 探针端点 (@elysia-ai/webui)\nGET /healthz (存活) · GET /readyz (模块就绪/降级)"]
    OTLP["可选 OpenTelemetry OTLP Exporter\n(对接 Grafana Tempo / Jaeger / Datadog)"]
  end

  LOG --> REDACT
  REDACT --> RING
  REDACT --> PINO
  METRIC --> PROBES
  SPAN -.->|"runtime.otel.enabled = true"| OTLP
```

#### `/healthz` 与 `/readyz` 的严格区分

| 端点 | 探针定位 | 鉴权策略 | 状态码与语义 |
|---|---|---|---|
| **`GET /healthz`** | **存活探针（Liveness）** | 公开免鉴权（不暴露任何内部细节） | 控制平面事件循环正常且未进入 `shuttingDown` 返回 **`200 { "status": "ok" }`**；正在关机返回 **`503 { "status": "shutting_down" }`**。专供 Docker `HEALTHCHECK` 与 K8s `livenessProbe` 判断进程是否假死。 |
| **`GET /readyz`** | **就绪与降级探针（Readiness）** | 未登录仅返回脱敏摘要 `{ status, degradedModulesCount }`；携带合法 `observer`/`owner` 凭据时返回完整健康快照 `{ status, serverEpoch, uptimeMs, services, fibers, degradedModulesCount }` | 全部核心与软探测服务健康且 `fibers.failed === 0` 时返回 **`200 { "status": "ok", ... }`**；若存在 `fibers.failed > 0` 或 `services.db !== 'active'`，状态为 **`"degraded"`**，非严格模式仍返回 **`200`**（避免 K8s 把还能救火的控制平面直接摘流杀掉）；显式传参 `?strict=true` 或 `?strict=1` 时 `degraded` 返回 **`503`**，`shutting_down` 恒返回 **`503`**。 |

---

## 四、核心 API 与契约定义

### 4.1 退出码与 Supervisor ↔ Worker IPC 协议

严格遵循 `erasableSyntaxOnly: true`，全部使用 `as const` 对象替代 `enum`：

```ts
export const ExitCode = {
  OK: 0,
  FATAL_STARTUP: 1,
  RUNTIME_CRASH: 2,
  CONTROLLED_RELOAD: 51,
  FORCED_HALT: 52,
} as const

export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode]

/** Worker → Supervisor IPC 消息 */
export type WorkerIpcMessage =
  | {
      readonly type: 'worker:ready'
      readonly pid: number
      readonly webuiUrl: string | null
      readonly bootMs: number
      readonly degradedServices: readonly string[]
    }
  | {
      readonly type: 'worker:pong'
      readonly ts: number
      readonly eventLoopLagMs: number
      readonly rssBytes: number
    }
  | {
      readonly type: 'worker:request-reload'
      readonly reason: string
      readonly tier: 'L2'
    }
  | {
      readonly type: 'worker:fatal-summary'
      readonly code: string
      readonly message: string
    }

/** Supervisor → Worker IPC 消息 */
export type SupervisorIpcMessage =
  | {
      readonly type: 'supervisor:ping'
      readonly ts: number
    }
  | {
      readonly type: 'supervisor:shutdown'
      readonly signal: 'SIGINT' | 'SIGTERM'
      readonly deadlineMs: number
    }
  | {
      readonly type: 'supervisor:dev-change'
      readonly changedPaths: readonly string[]
      readonly suggestedTier: 'L0' | 'L1' | 'L2'
    }

export interface SupervisorOptions {
  readonly entryScript: string
  readonly configPath: string
  readonly mode: 'production' | 'development'
  readonly safeMode: boolean
  /** 心跳间隔，默认 10_000ms */
  readonly heartbeatIntervalMs?: number
  /** 允许连续丢失心跳次数，默认 3 次（30s 无响应触发假死回收） */
  readonly maxMissedHeartbeats?: number
  /** 优雅关机硬超时保险丝，默认 15_000ms */
  readonly shutdownTimeoutMs?: number
  /** 崩溃熔断窗口，默认 60_000ms 内最多允许 5 次意外崩溃 */
  readonly crashWindowMs?: number
  readonly maxCrashesInWindow?: number
}
```

### 4.2 `elysia doctor`、`readyz` 与 `export-session` 契约

```ts
export const DoctorSeverity = {
  PASS: 'pass',
  WARN: 'warn',
  FAIL: 'fail',
} as const

export type DoctorSeverity = (typeof DoctorSeverity)[keyof typeof DoctorSeverity]

export interface DoctorCheckItem {
  readonly id: string
  readonly title: string
  readonly severity: DoctorSeverity
  readonly detail: string
  readonly suggestion?: string
}

export interface DoctorReport {
  readonly checkedAt: string
  readonly nodeVersion: string
  readonly ok: boolean
  readonly items: readonly DoctorCheckItem[]
}

/** GET /readyz 响应结构（未登录返脱敏摘要，已鉴权 observer+ 返完整健康快照） */
export type ReadyzResponse =
  | {
      readonly status: 'ok' | 'degraded' | 'shutting_down'
      readonly degradedModulesCount: number
    }
  | {
      readonly status: 'ok' | 'degraded' | 'shutting_down'
      readonly serverEpoch: string
      readonly uptimeMs: number
      readonly services: Readonly<Record<string, 'active' | 'loading' | 'unavailable'>>
      readonly fibers: {
        readonly active: number
        readonly pending: number
        readonly failed: number
      }
      readonly degradedModulesCount: number
    }

/** elysia export-session 产出的单行 .jsonl 契约（严格对齐 30-database-schema.md，每行已过 Secret Redactor） */
export type SessionExportLine =
  | {
      readonly _meta: true
      readonly schemaVersion: 1
      readonly sessionId: string
      readonly conversationKey: string
      readonly platform: string
      readonly exportedAt: number
      readonly lastSeq: number
    }
  | {
      readonly seq: number
      readonly turnId: string
      readonly stepId: string | null
      readonly type: string
      readonly surface: 'append' | 'replace' | 'ephemeral'
      readonly payload: Readonly<Record<string, unknown>>
      readonly createdAt: number
    }
```

导出 `.jsonl` 文件示例（与 [数据库表结构 7.3 节](../../30-data/30-database-schema.md#73-agent_events-严格-append-only压缩遮蔽与-jsonl-无损导出) 逐字段一致）：

```jsonl
{"_meta":true,"schemaVersion":1,"sessionId":"0196f8a2-7c10-7000-8000-000000000001","conversationKey":"onebot:bot1:group:123456","platform":"onebot","exportedAt":1765173600000,"lastSeq":42}
{"seq":1,"turnId":"0196f8a2-7c12-7000-8000-000000000002","stepId":null,"type":"user.message","surface":"append","payload":{"text":"帮我看下今天的告警"},"createdAt":1765173500000}
{"seq":2,"turnId":"0196f8a2-7c12-7000-8000-000000000002","stepId":"0196f8a2-7c14-7000-8000-000000000003","type":"tool.call","surface":"append","payload":{"toolCallId":"call_1","toolName":"alerts.list","args":{"limit":10}},"createdAt":1765173500420}
```

---

## 五、数据结构、存储、配置项与标准部署模板

### 5.1 日志与可观测性配置段（挂载在 `elysia.config.json` 的 `runtime` 顶层段下）

> **顶层键约束**：`ObservabilityConfigSchema` 挂载在 `elysia.config.json` 权威 8 顶层键之一的 **`runtime`** 段下（即 `runtime.log` 与 `runtime.otel`，严禁新增未登记的顶层键）。

```ts
import { z } from 'zod'

/** 挂载于 elysia.config.json#runtime 下的可观测性子段（runtime.log / runtime.otel） */
export const ObservabilityConfigSchema = z.object({
  log: z.object({
    level: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info').meta({ reloadTier: 'L0' }),
    ringBufferSize: z.number().int().min(100).max(20_000).default(1000).meta({ reloadTier: 'L2' }),
    file: z.object({
      enabled: z.boolean().default(true).meta({ reloadTier: 'L1' }),
      dir: z.string().min(1).optional().meta({ reloadTier: 'L1' }),
      maxFileSizeMb: z.number().int().min(1).max(1024).default(50).meta({ reloadTier: 'L1' }),
      maxDays: z.number().int().min(1).max(365).default(14).meta({ reloadTier: 'L1' }),
    }).prefault({}),
  }).prefault({}),
  otel: z.object({
    enabled: z.boolean().default(false).meta({ reloadTier: 'L1' }),
    serviceName: z.string().min(1).default('elysia-ai').meta({ reloadTier: 'L1' }),
    otlpEndpoint: z.string().url().optional().meta({ reloadTier: 'L1' }),
    headers: z.record(z.string(), z.string().meta({ secret: true, reloadTier: 'L1' })).optional().meta({ reloadTier: 'L1' }),
  }).prefault({}),
})
```

### 5.2 标准 Docker 生产部署模板（非 root + 持久化挂载）

```dockerfile
# Dockerfile（多阶段构建，非 root 最小运行镜像）
FROM node:24-slim AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable

FROM base AS prod
WORKDIR /app

# 创建独立非 root 用户（UID/GID 固定为 10001，方便宿主机卷权限对齐）
RUN groupadd --gid 10001 elysia \
 && useradd --uid 10001 --gid 10001 --create-home --shell /usr/sbin/nologin elysia

COPY --chown=elysia:elysia package.json pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile

COPY --chown=elysia:elysia skills ./skills
RUN mkdir -p /app/data && chown -R elysia:elysia /app/data

USER elysia:elysia

ENV NODE_ENV=production
EXPOSE 5140

# 仅探测控制平面存活，不因单一业务插件降级误杀容器
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:5140/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

STOPSIGNAL SIGTERM
ENTRYPOINT ["pnpm", "exec", "elysia"]
CMD ["start", "--config", "/app/elysia.config.json"]
```

配套 `docker-compose.yml`（显式挂载 `/app/data` 与 `elysia.config.json`，并注入环境变量密钥）：

```yaml
services:
  elysia-ai:
    image: ghcr.io/elysia-ai/elysia-ai:latest
    container_name: elysia-ai
    restart: unless-stopped
    user: "10001:10001"
    ports:
      # 生产建议仅绑定本机回环，由宿主机 Nginx/Caddy 终结 TLS 反代
      - "127.0.0.1:5140:5140"
    environment:
      NODE_ENV: production
      OPENAI_API_KEY: "${OPENAI_API_KEY}"
      ANTHROPIC_API_KEY: "${ANTHROPIC_API_KEY}"
    volumes:
      - ./elysia.config.json:/app/elysia.config.json:rw
      - ./data:/app/data:rw
      - ./skills:/app/skills:ro
    stop_grace_period: 20s
```

> **容器网络提示**：在 Docker 内运行且经宿主机端口映射访问时，需在 `elysia.config.json` 中设置 `"webui": { "host": "0.0.0.0", "port": 5140, "trustedProxies": ["172.16.0.0/12", "127.0.0.1/32"] }`，并确保宿主机 `./data` 目录属主为 `10001:10001`。

### 5.3 标准 `systemd` 服务单元模板

保存至 `/etc/systemd/system/elysia-ai.service`：

```ini
[Unit]
Description=Elysia-AI Bot & Agent Platform
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=elysia
Group=elysia
WorkingDirectory=/opt/elysia-ai
EnvironmentFile=-/opt/elysia-ai/.env
Environment=NODE_ENV=production
ExecStart=/usr/bin/env elysia start --config /opt/elysia-ai/elysia.config.json

# 仅在非预期异常失败时由 systemd 兜底拉起；退出码 0/1/52 不重启
Restart=on-failure
RestartSec=5s
RestartPreventExitStatus=1 52
TimeoutStopSec=20s
KillSignal=SIGTERM

# 进程安全加固
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/opt/elysia-ai/data /opt/elysia-ai/elysia.config.json

[Install]
WantedBy=multi-user.target
```

### 5.4 标准反向代理模板（Nginx 与 Caddy，含 WebSocket 透传）

#### Nginx（`/etc/nginx/sites-available/elysia-ai.conf`）

```nginx
map $http_upgrade $connection_upgrade {
  default upgrade;
  ''      close;
}

server {
  listen 443 ssl http2;
  server_name bot.example.com;

  ssl_certificate     /etc/letsencrypt/live/bot.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/bot.example.com/privkey.pem;

  client_max_body_size 25m;

  location / {
    proxy_pass http://127.0.0.1:5140;
    proxy_http_version 1.1;

    # WebSocket 升级透传（缺一不可，否则 /api/ws 握手 400）
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;

    # 真实源信息透传（需在 elysia.config.json 将 127.0.0.1/32 列入 webui.trustedProxies）
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;

    # 防止空闲长连接 WS 被 Nginx 默认 60s 超时掐断
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    proxy_buffering off;
  }
}
```

#### Caddy（`Caddyfile`，自动 HTTPS 且原生透传 WebSocket）

```caddyfile
bot.example.com {
  encode zstd gzip
  reverse_proxy 127.0.0.1:5140 {
    flush_interval -1
    header_up X-Forwarded-Proto {scheme}
  }
}
```

> 使用反向代理对外暴露时，务必在 `elysia.config.json` 中同步配置：
> ```jsonc
> "webui": {
>   "host": "127.0.0.1",
>   "port": 5140,
>   "trustedProxies": ["127.0.0.1/32", "::1/128"],
>   "allowedOrigins": ["https://bot.example.com"]
> }
> ```

---

## 六、生命周期与并发/异常边界

### 6.1 优雅关机信号传递与 Cordis `root.fiber.dispose()` 防踩坑

1. **首次 `SIGINT` / `SIGTERM`**：
   - Supervisor 拦截信号，通过 IPC 发送 `supervisor:shutdown`（同时向子进程发送 `SIGTERM`），并启动 `15s` 硬超时保险丝；
   - Worker 立即执行 [13 · 全链路生命周期](../../10-architecture/13-lifecycle.md) 定义的 **6 步 `shutdownKernel`**：置位 `shuttingDown = true` → 停止入站并由 WebUI 广播关机预告 → 排水在途快路径指令与中止在途 Agent Turn → **显式逆序卸载根下全部子 Fiber（绝对禁止调用 `root.fiber.dispose()`，避免触发 Cordis 根重启陷阱！）** → SQLite `wal_checkpoint(TRUNCATE)` & `db.close()` & Pino/OTel 刷盘 → 以退出码 `0`（或 L2 场景下的 `51`）退出。
2. **连续两次 `SIGINT`（开发终端连按两次 Ctrl+C）**：
   - 视为操作员强制中断等待，Supervisor 立刻打印警告并对 Worker 发送 `SIGKILL`，防止调试期卡住终端。
3. **Windows 平台信号兼容**：
   - Windows 控制台不原生支持向子进程可靠派发 POSIX `SIGTERM`；因此 Supervisor 统一通过 **Node IPC 消息 `supervisor:shutdown`** 驱动 Worker 优雅关机，POSIX `SIGTERM` 仅作辅助，保证 Windows 与 Linux/macOS 行为 100% 一致！

### 6.2 心跳假死检测与崩溃风暴熔断

- **事件循环卡死自愈**：若某个有缺陷的插件陷入同步死循环导致 Worker 事件循环冻结，Supervisor 发出 `supervisor:ping` 连续 `3` 次（30 秒）未收到 `worker:pong`，则记录高危 `FATAL` 日志（标注最后已知 `rssBytes` 与 `eventLoopLagMs`），强杀僵死 Worker，并计入崩溃退避窗口后拉起新进程；
- **防无限重启风暴**：如果在 `60s` 窗口内累计发生 `5` 次非预期崩溃，熔断器打开，Supervisor 停止拉起新 Worker 并以退出码 `1` 退出，由外层 `systemd` / 容器编排或运维告警接手排查。只要新 Worker 上报 `worker:ready` 且稳定存活超过 `30s`，窗口计数自动归零。

### 6.3 `elysia export-session` 并发读写一致性

- 当目标 `sessionId` 正在运行 Turn 时执行 `elysia export-session`：
  - 基于 SQLite WAL 快照读（或 PostgreSQL `REPEATABLE READ`），按 `seq ASC` 流式游标读取截至当前已提交的最大 `seq`，不会阻塞线上 `agent_events` 写入，也不会导出半条残缺事件；
  - 所有导出的 JSON 行强制穿过与日志系统同一份 **Secret Redactor**，确保即使工具输出中曾残留敏感字段也不会随 `.jsonl` 流出。

---

## 七、关键测试验收场景

| 编号 | 验收场景 | 测试手段 | 预期通过标准 |
|---|---|---|---|
| **T-451-01** | **退出码 `51` L2 受控重启零退避** | 在双进程守护模式下触发 Worker 优雅退出码 `51` | Supervisor 在 `< 200ms` 内立即拉起新 Worker，崩溃退避计数保持为 `0`；新 Worker 上报 `worker:ready`。 |
| **T-451-02** | **退出码 `1` 与 `52` 拒绝盲目重启** | 分别传入语法损坏的 `elysia.config.json`（退出码 `1`）与模拟安全停机（退出码 `52`） | Supervisor 启动 Worker 次数严格为 `1`，打印精确 `file:line:column` 诊断后以原退出码（`1` / `52`）立刻结束，无死循环刷屏。 |
| **T-451-03** | **崩溃退避与熔断器** | 注入一个就绪后 100ms 触发未捕获异常并以 `ExitCode.RUNTIME_CRASH (2)` 退出的故障 Worker | Supervisor 按 `1s → 2s → 4s → 8s` 退避重试，第 5 次崩溃后触发熔断停止拉起并以码 `1` 退出。 |
| **T-451-04** | **IPC 心跳假死回收** | 测试脚本在 Worker 中执行 `while (true) {}` 阻塞事件循环（缩小心跳间隔至 500ms） | 连续丢失 3 次心跳后 Supervisor 自动判定假死、强杀旧 Worker 并按退避策略拉起健康新 Worker。 |
| **T-451-05** | **优雅关机与 SQLite WAL 检查点** | 在活跃消息与 Agent Turn 状态下向 Supervisor 发 `SIGTERM`（Windows 测 IPC shutdown） | 15s 内完成 6 步关机、SQLite 执行 `wal_checkpoint(TRUNCATE)`、`shutdownKernel` 未调用 `root.fiber.dispose()`，父子进程均退出码 `0`。 |
| **T-451-06** | **`elysia doctor` 五维诊断** | 构造含明文密钥、`0644` 权限 `secrets.json`、端口冲突的测试目录并运行 `elysia doctor --json` | JSON 报告准确输出全部 `fail`/`warn` 条目及可执行修复建议，进程退出码为 `1`；修复后再次运行返回全 `pass` 且退出码 `0`。 |
| **T-451-07** | **`/healthz` 与 `/readyz` 降级准确性** | 模拟数据库断开或某插件配置错误后请求两探针（匿名 vs 携带 `observer` 令牌） | `/healthz` 返回 `200 ok`；匿名 `/readyz` 返回 `200 degraded` 且不泄露详细模块名；鉴权 `/readyz` 准确标出 `db: unavailable`；`/readyz?strict=1` 返回 `503`。 |
| **T-451-08** | **`elysia export-session` 完整性与脱敏** | 导出含 200 条事件与 1 条模拟密钥字符串的会话到 `.jsonl` | 产出 201 行合法 JSONL（1 行 header + 200 行严格 `seq` 递增事件），模拟密钥原文出现次数为 `0`。 |

---

## 八、设计权衡与常见误区

### 8.1 关键设计权衡

1. **为什么内置轻量双进程守护，而不是强制用户自己装 PM2？**
   - **收益**：用户只需 `elysia start` 即可开箱支持 WebUI 点击 L2 受控重载（退出码 `51`）、IPC 心跳防卡死与 `elysia dev` 无缝体验，且无需多维护一套 PM2 配置与额外全局依赖；内存开销不足 PM2 守护栈的 1/4。
   - **代价**：在 Docker/Kubernetes 中多了一个极轻量的父进程层。但由于 Supervisor 透传所有日志到 stdout/stderr、精确转发 `SIGTERM` 并在 `0`/`1`/`52` 时连同自身退出，与容器 PID-1 生命周期 100% 契合；极少数需要外部调试器直连时仍可通过 `--no-supervisor` 关闭。
2. **为什么默认仅开 Pino + 1000 条内存环形缓冲，而将 OpenTelemetry 设为可选关闭？**
   - **收益**：绝大多数中小部署无需额外部署 Collector / Jaeger 即可零配置在 WebUI 排障；`@opentelemetry/api` 在未注册 SDK 时几乎零 CPU/内存开销，企业用户只需在配置里打开 `runtime.otel.enabled: true` 即可接入既有观测平台。
3. **为什么 `/readyz` 在非严格模式下对 `degraded` 返回 `200` 而非 `503`？**
   - **收益**：当某个非核心插件或数据库连接暂时故障时，管理员恰恰需要通过反向代理访问 WebUI 塔台在线修配置；如果反向代理把 `degraded` 当成不可用直接 502 摘流，管理员反而进不去控制台！需要严格摘流的多副本网关场景可显式配置 `/readyz?strict=1`。

### 8.2 常见运维与开发误区（严禁踩坑）

- **误区 1：“关机信号来了，直接 `await rootCtx.fiber.dispose()` 省事。”**
  - **后果**：踩中 Cordis v4 源码级大坑——根 Fiber 的 `dispose()` 实际语义是 `restart()`，会导致进程在关闭瞬间试图重启自身而卡死！**必须调用 `@elysia-ai/kernel` 提供的 `shutdownKernel(ctx)`**。
- **误区 2：“Docker 镜像里直接用默认 `root` 用户跑，省得处理挂载目录权限。”**
  - **后果**：容器内写出的 `data/elysia.db` 与 `data/secrets.json` 在宿主机全部变成 `root:root` 属主，既扩大容器逃逸攻击面，又导致宿主机普通用户备份脚本无权读取。统一使用非 root 用户（如 `10001:10001`）。
- **误区 3：“Nginx 反代只配了 `proxy_pass`，忘了配 `Upgrade` / `Connection` 和 `proxy_read_timeout`。”**
  - **后果**：WebUI 静态页能打开，但 `/api/ws` 握手直接 400 失败，或者每 60 秒被 Nginx 强行掐断一次引发频繁重连。务必对照第 5.4 节补齐 WS 升级头、关闭缓冲并配置 `trustedProxies` 与 `allowedOrigins`。
- **误区 4：“直接 `cp data/elysia.db backup.db` 在线冷拷 SQLite 文件做定时备份。”**
  - **后果**：SQLite 在 WAL 模式下还有 `-wal` / `-shm` 伴生文件，写入中途裸拷贝极易产出损坏的半成品数据库。请使用 SQLite 在线备份命令（`VACUUM INTO` 或内置的 `elysia backup`）安全热备。

---

**关联文档**：
- 控制平面后端：[441 · 常驻控制平面宿主、类型化 RPC 与增量同步协议](../webui/441-control-plane-and-rpc.md)
- 控制平面前端：[442 · React 19 前端架构、轻量 SlotCore、规则编辑器与 MCP Apps 沙箱](../webui/442-frontend-and-extensions.md)
- 全链路生命周期：[13 · 全链路生命周期与崩溃恢复](../../10-architecture/13-lifecycle.md)
- 错误与日志规范：[23 · 统一错误码体系、结构化日志与 TypeScript 编码规范](../../20-conventions/23-errors-logging-and-style.md)
- 存储与迁移：[31 · 四分存储模型、迁移与一致性策略](../../30-data/31-storage-and-migrations.md)
