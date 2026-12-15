# 数据库表结构全量 DDL（Database Schema）

> **一句话定位**：`ctx.db` 中的 **12 张核心表**（共 25 条核心索引）是 Elysia-AI 结构化业务状态与 Agent 事件溯源的**唯一事实来源（Single Source of Truth）**，通过 Kysely 统一承载，默认运行在零运维的 SQLite（WAL 模式），并原生兼容 PostgreSQL 16+。四维长期记忆表已拆分至官方通用插件仓 `Elysia-Plugins`（`@elysia-ai/plugin-memory`：`memory__entries`、`memory__extraction_cursors`），按插件迁移隔离管理。

## 1. 先用大白话讲明白：为什么拆成这 12 张核心表？

你可以把这 12 张核心表想象成**一栋图书馆里的 12 个核心分类档案柜**：

- **“人”的柜子**（`users`、`identities`、`identity_rebind_failures`）：自然人与各平台账号分开放，一个真人可以同时绑定 QQ、Telegram、Discord 多个马甲，换号或解绑也不会丢掉这个人的权限与记忆；跨平台身份合并后若某插件侧重绑监听器失败，则落入专属故障队列 `identity_rebind_failures` 供定向重试，绝不混入定时任务表。
- **“群和规矩”的柜子**（`channels`、`channel_rules`、`permission_policies`、`config_revisions`）：群的路由模式、插件过滤器规则、两层动态权限、配置变更审计各自独立建账，改一条群规则不需要动整份配置文件，也不会牵连其他群。
- **“闹钟”的柜子**（`scheduled_jobs`）：Cron 周期任务和一次性延迟提醒统一持久化，严格由 `ctx.scheduler` 独占写入，进程重启后不会忘事，也不会重复狂发。
- **“对话剧本与审批”的柜子**（`agent_sessions`、`agent_events`、`agent_approvals`）：会话索引、不可变事件流、跨端人工审批挂起单拆开存放——会话头负责秒级检索，事件流只追加不改写，审批单支持群聊和 WebUI 双端并发抢答且不撞车。
- **“馆藏目录变更册”的柜子**（`schema_migrations`）：记录每一次核心与插件表结构演进的版本号与校验和，防止代码和数据库版本对不上号。
- **插件扩展档案柜（按需启用，双下划线物理隔离）**：例如四维长期记忆表 `memory__entries` / `memory__extraction_cursors`（`Elysia-Plugins/docs/61-plugin-memory.md`）、多通道 TTS `tts__channels`（`Elysia-Plugins/docs/65-plugin-tts.md`）与直播套件 10 张表（`Elysia-Vtuber/docs/60-vtuber-plugins/60-vtuber-suite-overview.md`），零污染核心 12 表。

> **核心拆表原则**：什么数据由谁负责写，就进谁的柜子；高频检索的元数据与高频追加的大流水拆表；绝不把不同生命周期、不同写入频率的数据混塞在同一张“万能大表”里。
>
> 关于哪些数据不该进数据库（例如 `elysia.config.json` 静态启动骨架、`data/secrets.json` 敏感密钥、独立存放 WebUI 鉴权凭据的 `data/webui-auth.json`、`data/spills/` 超大工具输出），请见 [四分存储模型、迁移与一致性策略](./31-storage-and-migrations.md)。

---

## 2. 表归属与写权限矩阵（严禁跨模块越权写表）

在 Elysia-AI 中，**每张核心表有且仅有一个逻辑写入属主（Single Writer Owner）**。其他模块哪怕同在一个进程里、能拿到 `ctx.db`，也**严禁绕过属主服务直接 `INSERT / UPDATE / DELETE` 他人名下的表**。

| # | 表名 | 核心职责 | 唯一写入属主（包 / 服务） | 允许的只读方 | 跨模块协作方式 |
|---|---|---|---|---|---|
| 1 | `schema_migrations` | 迁移版本与校验和记录 | `@elysia-ai/database`（`ctx.db` 迁移引擎） | `ctx.webui`（健康检查）、CLI 诊断 | 仅迁移器写入，业务代码禁写 |
| 2 | `users` | 自然人逻辑主体 | `@elysia-ai/runtime`（`ctx.identity`） | `ctx.permissions`、`ctx.agent`、`ctx.webui` | 经 `ctx.identity` 接口更新或发事件联动 |
| 3 | `identities` | 跨平台账号绑定映射 | `@elysia-ai/runtime`（`ctx.identity`） | `ctx.runtime` 消息管线、`ctx.webui` | 经 `ctx.identity` 绑定/解绑 API |
| 4 | `identity_rebind_failures` | 身份合并重绑失败持久队列 | `@elysia-ai/runtime`（`ctx.identity`） | `ctx.webui`（诊断 RPC）、CLI `identity rebind-failures` | 仅 `ctx.identity` 落盘与按 `listener_name` 定向重试，与 `scheduled_jobs` 严格解耦 |
| 5 | `channels` | 频道/群元信息与路由覆写 | `@elysia-ai/runtime`（`ctx.runtime`） | `ctx.filters`、`ctx.agent`、`ctx.webui` | 经 `ctx.runtime` 频道管理接口更新路由与标签 |
| 6 | `channel_rules` | 动态过滤器与插件开关规则 | `@elysia-ai/runtime`（`ctx.filters`） | `ctx.runtime` 消息管线、`ctx.webui` | 经 `ctx.filters` 写入并自动刷新 AST 缓存 |
| 7 | `permission_policies` | 统一能力权限策略表 | `@elysia-ai/runtime`（`ctx.permissions`） | `ctx.commands`、`ctx.agent`、`ctx.webui` | 经 `ctx.permissions` 增删策略或调用 `rebindUserPolicies()` 并失效缓存 |
| 8 | `scheduled_jobs` | Cron 与一次性延迟任务 | `@elysia-ai/runtime`（`ctx.scheduler`，严格独占） | 注册任务的插件、`ctx.webui` | 经 `ctx.scheduler` 注册/取消/触发，严禁他模块借表存非调度状态 |
| 9 | `agent_sessions` | Agent 会话元数据与路由索引 | `@elysia-ai/agent`（`ctx.agent`） | `ctx.fusion`（`@elysia-ai/bot-agent`）、`ctx.webui` | 经 `ctx.agent` 会话服务创建/归档/更新 |
| 10 | `agent_events` | Agent 事件溯源核心流水 | `@elysia-ai/agent`（`ctx.agent` 事件追加器） | `ctx.fusion`（回放/投影）、`ctx.webui` | 严格 append-only，仅由 Turn 执行器追加 |
| 11 | `agent_approvals` | 跨端异步人工审批挂起表 | `@elysia-ai/agent`（`ctx.agent` 审批协调器） | `ctx.fusion`（群聊审批卡片）、`ctx.webui` | 群聊/WebUI 均调用 `ctx.agent.resolveApproval()` |
| 12 | `config_revisions` | 配置变更审计与回滚历史 | `@elysia-ai/database` 审计桥接器（监听配置协调事件） | `ctx.webui`（DB 在线时读历史，离线自动降级） | 监听 `config/reconciled` 异步落账，不反向阻塞 WebUI |

> **长期记忆表归属**：四维长期记忆表 `memory__entries` 与提炼游标表 `memory__extraction_cursors` 由 `Elysia-Plugins` 中的 `@elysia-ai/plugin-memory`（`ctx.memory`）通过 `plugin:memory` 迁移独立拥有（详见 `Elysia-Plugins/docs/61-plugin-memory.md`），核心库不保留闲置空表。

### 为什么死守“单一写入属主”？以 `removeUser` 为例

当管理员删除或注销一个自然人用户时：
- **错误做法**：`ctx.identity.removeUser(userId)` 在函数里顺手执行 `DELETE FROM agent_sessions WHERE owner_user_id = ?`、`DELETE FROM permission_policies WHERE subject_id = ?`。一旦未来 `agent_sessions` 增加内存态锁、活跃流或溢存文件清理逻辑，这种跨表偷删会瞬间留下僵尸流与孤儿文件。
- **正确做法**：`ctx.identity` 仅在自己的事务中完成 `users` 软删与 `identities` 物理删，提交后发出标准事件（或显式调用 `ctx.agent` / `ctx.permissions` 提供的服务接口），由各属主按自己的生命周期规范归档会话、吊销策略、刷新缓存。

---

## 3. 全局 ER 关系图

下图展示 12 张核心表之间的实体关系。其中**实线（`||--o{`）**代表同一写入域内的强物理外键关联，**虚线（`||..o{`）**代表跨写入域的逻辑引用（有意不加物理外键级联删除，以遵守单一写入属主原则并支持 `users` 软删除与异步归档）。

```mermaid
erDiagram
    schema_migrations {
        text scope PK
        text version PK
        text name
        text checksum
        integer applied_at
        integer execution_ms
    }

    users {
        text id PK
        text display_name
        integer level
        integer flags
        text locale
        integer deleted_at
        integer created_at
        integer updated_at
    }

    identities {
        text platform PK
        text platform_uid PK
        text user_id FK
        text username
        text avatar_url
        integer bound_at
        integer updated_at
    }

    identity_rebind_failures {
        text id PK
        text listener_name
        text from_platform
        text to_platform
        text merged_pairs_json
        text pairs_fingerprint
        text status
        integer retry_count
        text last_error
        integer created_at
        integer updated_at
        integer resolved_at
    }

    channels {
        text platform PK
        text channel_id PK
        text guild_id
        text type
        text name
        text locale
        text routing_mode
        text primary_bot_id
        integer flags
        integer created_at
        integer updated_at
    }

    channel_rules {
        text id PK
        text scope_type
        text scope_id
        text plugin_id
        integer enabled
        text filter_json
        text updated_by
        integer created_at
        integer updated_at
    }

    permission_policies {
        text id PK
        text subject_type
        text subject_id
        text scope_type
        text scope_id
        text capability
        text effect
        integer priority
        text reason
        integer created_at
        integer updated_at
    }

    scheduled_jobs {
        text id PK
        text name
        text plugin_id
        text schedule_type
        text cron_expr
        integer run_at
        text timezone
        text target_json
        text payload_json
        text status
        integer next_run_at
        integer last_run_at
        text last_error
        integer retry_count
        integer created_at
        integer updated_at
    }

    agent_sessions {
        text id PK
        text conversation_key
        text platform
        text bot_id
        text channel_id
        text thread_id
        text owner_user_id
        text parent_session_id FK
        text model_id
        text status
        integer last_seq
        text token_usage_json
        integer created_at
        integer updated_at
    }

    agent_events {
        text session_id PK,FK
        integer seq PK
        text turn_id
        text step_id
        text type
        text surface
        text payload_json
        integer created_at
    }

    agent_approvals {
        text id PK
        text session_id FK
        text turn_id
        text tool_call_id
        text tool_name
        text normalized_args_json
        text risk_level
        text justification
        text requested_by_user_id
        text status
        text resolved_by_user_id
        text resolution_json
        integer expires_at
        integer created_at
        integer resolved_at
    }

    config_revisions {
        integer rev PK
        text actor
        text summary
        text patch_json
        text snapshot_hash
        integer created_at
    }

    users ||--o{ identities : "owns (物理 FK)"
    agent_sessions ||--o{ agent_events : "appends (物理 FK)"
    agent_sessions ||--o{ agent_approvals : "suspends (物理 FK)"
    agent_sessions |o--o{ agent_sessions : "forks subagent (物理 FK)"

    users ||..o{ agent_sessions : "owner_user_id (逻辑引用)"
    users ||..o{ agent_approvals : "requested/resolved_by (逻辑引用)"
    users ||..o{ permission_policies : "subject_id when user (逻辑引用)"
    channels ||..o{ channel_rules : "scope_id when channel (逻辑引用)"
    channels ||..o{ agent_sessions : "platform + channel_id (逻辑引用)"
```

---

## 4. SQLite 与 PostgreSQL 方言映射约定

Elysia-AI 的业务查询全部通过 **Kysely** 构建。为了让一套查询逻辑在 SQLite 与 PostgreSQL 上表现完全一致，不留“本地测试好好的、上线切 PG 就炸”的方言暗坑，全库强制执行以下 5 条映射铁律：

| 逻辑数据类型 | SQLite 物理类型 | PostgreSQL 物理类型 | TS / Kysely 约定与工程理由 |
|---|---|---|---|
| **时间戳（`*_at`）** | `INTEGER` | `BIGINT` | 一律存 **UTC 毫秒级 Unix 时间戳**（如 `Date.now()`）。彻底消灭时区偏移、夏令时、SQLite 文本日期比较不一致问题；PG 需配置 `pg` 驱动将 `INT8` 安全解析为 `number`（毫秒时间戳在 `Number.MAX_SAFE_INTEGER` 范围内可用至公元 287,396 年）。 |
| **布尔值** | `INTEGER` (`0 \| 1`) | `SMALLINT` (`0 \| 1`) | 一律存 `0`（false）与 `1`（true）并加 `CHECK (col IN (0, 1))`。避免 SQLite 无原生布尔类型导致的双端 SQL 条件写法分裂。 |
| **JSON 载荷（`*_json`）** | `TEXT` | `JSONB` | 统一以 `*_json` 命名。SQLite 端存 UTF-8 紧凑 JSON 文本（可选 `CHECK (json_valid(...))`）；PostgreSQL 端存 `JSONB` 以便需要时建 GIN 索引。写入前必须通过 Zod 校验，读取后经 Kysely codec 或工具函数反序列化。 |
| **主键 ID** | `TEXT` | `TEXT` | 单列业务主键一律使用 **UUIDv7**（标准 36 字符小写文本，由应用层生成）。原因：自带毫秒单调序，对 B-Tree 索引极其友好（几乎无页分裂），无需自增锁即可分布式生成，且在 SQLite/PG 间无缝迁移。 |
| **自然复合主键** | `PRIMARY KEY (a, b)` | `PRIMARY KEY (a, b)` | `identities(platform, platform_uid)`、`channels(platform, channel_id)`、`agent_events(session_id, seq)` 直接使用自然复合主键，零多余代理键、天然去重、范围扫描极快。 |
| **位标志（`flags`）** | `INTEGER` | `BIGINT` | 仅使用低 31 位安全整数位（`0` ~ `30` 位），防止 JS 位运算符号位溢出，**强制使用 SQL 原子位运算更新**（见第 7.2 节）。 |
| **浮点置信度** | `REAL` | `DOUBLE PRECISION` | 供插件扩展表（如 `memory__entries.confidence`，`0.0` ~ `1.0`）附 `CHECK` 约束使用。 |

> **统一跨方言类型助手**：`@elysia-ai/database` 对外导出 `getDialectColumnTypes(dialect)`（底层映射表 `DIALECT_COLUMN_TYPES`，包含 `bigInt`、`intBool`、`json`、`float64`、`identityPrimaryKey`、`jsonDefaultSuffix`）与 `formatJsonColumnDefault(dialect, jsonLiteral)`，由核心迁移 `0001_init_core.ts` 与全部官方/第三方插件迁移共同复用，确保 SQLite 与 PostgreSQL 16+ 建表类型零漂移。

### Kysely 数据库类型定义规范（严格遵循 Node 24 + `erasableSyntaxOnly: true`）

> 编码红线提醒：严禁使用 TypeScript `enum`、`const enum`、装饰器或构造函数参数属性。所有枚举域一律使用 `as const` 对象 + 联合类型定义（详见 [错误、日志与编码规范](../20-conventions/23-errors-logging-and-style.md)）。

```ts
// packages/database/src/schema.ts（片段示例，严格符合 erasableSyntaxOnly: true）
import type { ColumnType, Generated } from 'kysely';

// 注：ChannelRoutingMode 权威值由 @elysia-ai/runtime 导出；@elysia-ai/database 仅定义等价字符串列类型约束，不产生反向依赖
export const ChannelRoutingMode = {
  INHERIT: 'inherit',
  SHARED: 'shared',
  MENTION_ONLY: 'mention-only',
  PRIMARY_BOT: 'primary-bot',
  EXCLUSIVE_AUTO: 'exclusive-auto',
  DISABLED: 'disabled',
} as const;
export type ChannelRoutingMode =
  (typeof ChannelRoutingMode)[keyof typeof ChannelRoutingMode];

export const IdentityRebindFailureStatus = {
  PENDING: 'pending',
  RESOLVED: 'resolved',
} as const;
export type IdentityRebindFailureStatus =
  (typeof IdentityRebindFailureStatus)[keyof typeof IdentityRebindFailureStatus];

export const ApprovalStatus = {
  PENDING: 'pending',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  EXPIRED: 'expired',
  CANCELLED: 'cancelled',
} as const;
export type ApprovalStatus =
  (typeof ApprovalStatus)[keyof typeof ApprovalStatus];

export const MemoryNamespaceType = {
  GLOBAL: 'global',
  GUILD: 'guild',
  CHANNEL: 'channel',
  USER: 'user',
} as const;
export type MemoryNamespaceType =
  (typeof MemoryNamespaceType)[keyof typeof MemoryNamespaceType];

export const EventSurface = {
  APPEND: 'append',
  REPLACE: 'replace',
  EPHEMERAL: 'ephemeral',
} as const;
export type EventSurface = (typeof EventSurface)[keyof typeof EventSurface];

export type IntBool = 0 | 1;
export type TimestampMs = number;

export interface AgentApprovalsTable {
  id: string;
  session_id: string;
  turn_id: string;
  tool_call_id: string;
  tool_name: string;
  normalized_args_json: string;
  risk_level: 'low' | 'medium' | 'high' | 'critical';
  justification: string | null;
  requested_by_user_id: string | null;
  status: Generated<ApprovalStatus>;
  resolved_by_user_id: string | null;
  resolution_json: string | null;
  expires_at: TimestampMs;
  created_at: TimestampMs;
  resolved_at: TimestampMs | null;
}

export interface ConfigRevisionsTable {
  rev: Generated<number>;
  actor: string;
  summary: Generated<string>;
  patch_json: string;
  snapshot_hash: string;
  created_at: ColumnType<TimestampMs, TimestampMs, never>;
}
```

---

## 5. 全部 12 张核心表全量 DDL 与字段语义

以下所有 DDL 均以 **SQLite 3.45+ 可直接执行语句**为基准，每张表紧跟 **PostgreSQL 16+ 方言差异注解**、字段业务语义说明及针对真实查询路径设计的索引。

---

### 5.1 `schema_migrations` — 迁移版本与校验和记录

**职责与属主**：记录核心库与第三方插件每一次已执行的数据库迁移及其 SHA-256 校验和，供启动时做防篡改校验。唯一写入属主：`@elysia-ai/database`（`ctx.db` 迁移引擎）。

```sql
CREATE TABLE schema_migrations (
  scope        TEXT    NOT NULL DEFAULT 'core', -- 'core' 或 'plugin:<plugin_short_name>'
  version      TEXT    NOT NULL,                -- 如 '0001_init_core'
  name         TEXT    NOT NULL,                -- 人类可读描述
  checksum     TEXT    NOT NULL,                -- 迁移脚本规范化内容的 SHA-256 hex
  applied_at   INTEGER NOT NULL,                -- UTC 毫秒时间戳
  execution_ms INTEGER NOT NULL DEFAULT 0,      -- 执行耗时（毫秒）
  PRIMARY KEY (scope, version)
);

CREATE INDEX idx_schema_migrations_applied
  ON schema_migrations (scope, applied_at DESC);
```

> **PostgreSQL 差异**：`applied_at` 使用 `BIGINT`，`execution_ms` 使用 `INTEGER`。

| 字段 | 语义与约束 |
|---|---|
| `scope` | 迁移命名空间。核心 12 张表固定为 `'core'`；官方及第三方插件建表迁移固定为 `'plugin:<plugin_short_name>'`，彼此完全隔离。 |
| `version` | 严格递增的迁移编号前缀，如 `'0001_init_core'`。 |
| `checksum` | 64 位小写 SHA-256 摘要。若启动时发现已跑脚本被事后篡改，迁移引擎直接拒绝启动。 |
| `applied_at` / `execution_ms` | 迁移完成时刻与耗时，用于排错与审计。 |

---

### 5.2 `users` — 自然人逻辑主体

**职责与属主**：代表“屏幕背后的一个真实自然人”，承载跨平台共享的权限等级、语言偏好与位标志。唯一写入属主：`@elysia-ai/runtime`（`ctx.identity`）。

```sql
CREATE TABLE users (
  id           TEXT    NOT NULL PRIMARY KEY,    -- UUIDv7
  display_name TEXT    NOT NULL DEFAULT '',
  level        INTEGER NOT NULL DEFAULT 10 CHECK (level >= 0), -- 默认 10 (member)，对齐稀疏权重体系（member=10, admin=100）
  flags        INTEGER NOT NULL DEFAULT 0,      -- 位掩码，强制 SQL 原子位运算更新
  locale       TEXT,                            -- BCP-47，如 'zh-CN' / 'en-US'；NULL 表示继承默认
  deleted_at   INTEGER,                         -- NULL=正常；非 NULL=软删除时间（UTC ms）
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

-- 快速过滤活跃用户与按权限等级检索（WebUI 用户管理页、权限统计）
CREATE INDEX idx_users_active_level
  ON users (level DESC, updated_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX idx_users_deleted_at
  ON users (deleted_at)
  WHERE deleted_at IS NOT NULL;
```

> **PostgreSQL 差异**：`flags`、`deleted_at`、`created_at`、`updated_at` 改为 `BIGINT`；部分索引（Partial Index `WHERE ...`）SQLite 3.8+ 与 PostgreSQL 均原生支持。

| 字段 | 语义与约束 |
|---|---|
| `id` | 自然人全局唯一 UUIDv7。 |
| `display_name` | 统一展示昵称（默认取首次绑定平台账号昵称，可人工覆写）。 |
| `level` | 动态权限粗粒度等级值（`>= 0`）。具体等级数量、名称与上限由用户在配置中自由扩展（根治 Koishi 痛点 2：固定 5 级不可扩展）。 |
| `flags` | 用户级状态位掩码（如 `1 << 0` 封禁、`1 << 1` 免审核、`1 << 2` 测试白名单）。禁止读改写覆盖，必须原子位运算更新。 |
| `locale` | 用户个人语言偏好，优先级高于频道默认与全局默认。 |
| `deleted_at` | 软删时间戳。保留 `users` 行的目的是让历史 `agent_sessions` / `agent_approvals` / 审计记录中的 `user_id` 不悬空。 |

---

### 5.3 `identities` — 跨平台账号绑定映射

**职责与属主**：将某个具体聊天平台的账号 `(platform, platform_uid)` 映射到 `users.id`。唯一写入属主：`@elysia-ai/runtime`（`ctx.identity`）。

```sql
CREATE TABLE identities (
  platform     TEXT    NOT NULL,                -- 如 'onebot' / 'telegram' / 'discord' / 'feishu' / 'satori'
  platform_uid TEXT    NOT NULL,                -- 该平台内的用户唯一 ID
  user_id      TEXT    NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  username     TEXT    NOT NULL DEFAULT '',     -- 平台侧最近同步的用户名/昵称快照
  avatar_url   TEXT,                            -- 平台侧头像 URL 快照
  bound_at     INTEGER NOT NULL,                -- 绑定时间戳（UTC ms）
  updated_at   INTEGER NOT NULL DEFAULT 0,      -- 最近更新/改绑时间戳（UTC ms）
  PRIMARY KEY (platform, platform_uid)
);

-- 按自然人 ID 反查其名下全部已绑定平台账号
CREATE INDEX idx_identities_user_id
  ON identities (user_id, platform);
```

> **PostgreSQL 差异**：`bound_at`、`updated_at` 改为 `BIGINT`。

| 字段 | 语义与约束 |
|---|---|
| `(platform, platform_uid)` | 复合主键（自带唯一索引）。消息管线每收到一条消息都会以此键查表（热路径走 LRU 缓存 + 主键直查），保证同一平台账号在任意时刻只能归属一个 `users.id`。 |
| `user_id` | 外键指向 `users(id)`，`ON DELETE RESTRICT` 防止绕过业务逻辑直接物理删用户导致孤儿绑定。解绑或注销用户时**物理删除**本表记录（详见第 7.1 节）。 |
| `username` / `avatar_url` | 平台侧展示信息快照，供 WebUI 展示与排错；入站消息发现变化时可低频异步刷新。 |
| `updated_at` | 记录最近一次资料同步或账号归属重绑的 UTC 毫秒时间戳。 |

---

### 5.4 `identity_rebind_failures` — 身份合并重绑失败持久队列

**职责与属主**：当 `ctx.identity` 完成跨平台用户合并并广播 `identity/users-merged` 后，若有某个命名下游监听器（`listener_name`，如 `permissions`、`plugin-memory`、直播插件等）执行失败，错误上下文原子落入本表，供运维经 CLI（`elysia identity rebind-failures --retry`）或 WebUI RPC（`identity/retryRebindFailures`）按目标 `listener_name` 定向重试，同时维持 `scheduled_jobs` 严格由 `ctx.scheduler` 单一写入的边界。唯一写入属主：`@elysia-ai/runtime`（`ctx.identity`）。

```sql
CREATE TABLE identity_rebind_failures (
  id                TEXT    NOT NULL PRIMARY KEY, -- UUIDv7
  listener_name     TEXT    NOT NULL,             -- 失败的具名监听器标识（定向重试匹配键）
  from_platform     TEXT    NOT NULL,             -- 发起绑定的来源平台
  to_platform       TEXT    NOT NULL,             -- 目标平台
  merged_pairs_json TEXT    NOT NULL,             -- [{ fromUserId, toUserId, platformUid }] JSON 数组
  pairs_fingerprint TEXT    NOT NULL,             -- 规范化排序后的 merged_pairs SHA-256 指纹（幂等去重）
  status            TEXT    NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'resolved')),
  retry_count       INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  last_error        TEXT    NOT NULL DEFAULT '',  -- 最近一次失败摘要（含监听器缺失等原因）
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  resolved_at       INTEGER                       -- 重试成功收敛时间（UTC ms）；pending 时为 NULL
);

-- 同一具名监听器针对同一组合并用户对只保留一条 pending 记录（幂等防重）
CREATE UNIQUE INDEX idx_identity_rebind_pending_unique
  ON identity_rebind_failures (listener_name, pairs_fingerprint)
  WHERE status = 'pending';

-- WebUI 诊断面板与 CLI 列表按状态和时间倒序检索
CREATE INDEX idx_identity_rebind_status_updated
  ON identity_rebind_failures (status, updated_at DESC);
```

> **PostgreSQL 差异**：`merged_pairs_json` 改为 `JSONB`；`created_at`、`updated_at`、`resolved_at` 改为 `BIGINT`。

| 字段 | 语义与约束 |
|---|---|
| `listener_name` | 具名监听器标识。重试时**只派发给与该字段精确匹配的监听器**，不会误触其他已成功监听器；若目标监听器当前未注册（例如离线 CLI 环境下插件未加载），采用 Fail-Closed 策略保留 `pending` 并提示通过在线实例 WebUI 重试。 |
| `pairs_fingerprint` | 对 `merged_pairs_json` 归一化排序后计算的稳定指纹，配合部分唯一索引 `idx_identity_rebind_pending_unique` 确保重复失败时原地累加 `retry_count` 而非堆积脏行。 |
| `status` & `resolved_at` | `pending`（待重试）或 `resolved`（目标监听器重试成功后标记解决并写入 `resolved_at`）。 |

---

### 5.5 `channels` — 频道/群元信息与路由策略覆写

**职责与属主**：记录 Bot 见过的群聊、频道、私聊会话元信息，以及群级语言与多 Bot 路由模式覆写（根治 Koishi 痛点 3：`assignee` 粗暴排他）。唯一写入属主：`@elysia-ai/runtime`（`ctx.runtime` / 频道路由服务）。

```sql
CREATE TABLE channels (
  platform       TEXT    NOT NULL,
  channel_id     TEXT    NOT NULL,
  guild_id       TEXT,                          -- 所属群组/服务器 ID；私聊或无群组概念平台为 NULL
  type           TEXT    NOT NULL DEFAULT 'group'
                 CHECK (type IN ('direct', 'group', 'channel', 'thread')),
  name           TEXT    NOT NULL DEFAULT '',
  locale         TEXT,                          -- 频道级默认语言（BCP-47）
  routing_mode   TEXT    NOT NULL DEFAULT 'inherit'
                 CHECK (routing_mode IN ('inherit', 'shared', 'mention-only', 'primary-bot', 'exclusive-auto', 'disabled')),
  primary_bot_id TEXT,                          -- 当 routing_mode IN ('primary-bot', 'exclusive-auto') 时生效的主响应 Bot ID
  flags          INTEGER NOT NULL DEFAULT 0,    -- 频道位掩码（如允许自发消息回环、开启群旁听等）
  created_at     INTEGER NOT NULL DEFAULT 0,    -- 频道首次建档时间（UTC ms）
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (platform, channel_id)
);

-- 按群组/服务器列出下属全部子频道
CREATE INDEX idx_channels_guild
  ON channels (platform, guild_id)
  WHERE guild_id IS NOT NULL;

-- 查询某个 Bot 被指定为主响应 Bot 的所有频道（下线迁移/状态检查）
CREATE INDEX idx_channels_primary_bot
  ON channels (primary_bot_id)
  WHERE primary_bot_id IS NOT NULL;

-- 按路由模式筛选并按更新时间倒序分页（WebUI 频道路由管理视图）
CREATE INDEX idx_channels_routing_updated
  ON channels (routing_mode, updated_at DESC);
```

> **PostgreSQL 差异**：`flags`、`created_at`、`updated_at` 改为 `BIGINT`。

| 字段 | 语义与约束 |
|---|---|
| `(platform, channel_id)` | 复合主键。 |
| `routing_mode` | 多 Bot 协作策略（6 态）：`inherit`（继承全局配置 `runtime.defaultChannelRouting`）、`shared`（多 Bot 共存并行响应）、`mention-only`（仅响应显式 `@` 或引用回复）、`primary-bot`（仅 `primary_bot_id` 响应常规消息，其他 Bot 在显式 `@` 时仍可响应）、`exclusive-auto`（显式开启的单号自动独占模式，无主或主离线时按 `fallback` 抢占或静默）、`disabled`（本群静默）。其中 `primary_bot_id` 在 `primary-bot` 与 `exclusive-auto` 模式下生效。 |
| `flags` | 位掩码（如 `1 << 0` 启用机器人自发消息放行以根治 Koishi 痛点 1、`1 << 1` 启用群聊旁听缓冲、`1 << 2` 静音模式），强制使用 SQL 原子位运算更新。 |

---

### 5.6 `channel_rules` — 动态过滤器与插件开关规则

**职责与属主**：承载独立的 Filter AST 规则与按作用域生效的插件启停配置，彻底打破 Koishi 过滤器超过 30 条失效的限制（痛点 6），支持任意数量规则的数据库持久化与内存编译缓存。唯一写入属主：`@elysia-ai/runtime`（`ctx.filters`）。

```sql
CREATE TABLE channel_rules (
  id          TEXT    NOT NULL PRIMARY KEY,     -- UUIDv7
  scope_type  TEXT    NOT NULL
              CHECK (scope_type IN ('global', 'platform', 'guild', 'channel')),
  scope_id    TEXT    NOT NULL,                 -- global 时固定为 '*'；其他为对应 ID（如 'onebot:123456'）
  plugin_id   TEXT    NOT NULL,                 -- 目标插件 ID，或 '*' 表示全局消息入口规则
  enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  filter_json TEXT    NOT NULL DEFAULT '{"op":"and","children":[]}', -- 标准化 FilterNode / FilterAst JSON
  updated_by  TEXT    NOT NULL DEFAULT 'system',-- 操作者（user_id / 'webui:admin' / 'system'）
  created_at  INTEGER NOT NULL DEFAULT 0,       -- 规则首次创建时间（UTC ms）
  updated_at  INTEGER NOT NULL,
  UNIQUE (scope_type, scope_id, plugin_id)
);
```

> **PostgreSQL 差异**：`enabled` 改为 `SMALLINT`，`filter_json` 改为 `JSONB`，`created_at`、`updated_at` 改为 `BIGINT`。

| 字段 | 语义与约束 |
|---|---|
| `(scope_type, scope_id, plugin_id)` | 联合唯一约束，确保同一作用域下对同一插件仅有一份权威规则记录，并直接覆盖 `(scope_type, scope_id)` 前缀查询（已移除冗余二级索引 `idx_channel_rules_scope` 与 `idx_channel_rules_plugin_enabled`）。`ctx.filters` 写入采用原子 `INSERT ... ON CONFLICT (scope_type, scope_id, plugin_id) DO UPDATE ... RETURNING id`，消除竞态覆盖；规则生效按 `channel > guild > platform > global` 明确优先级层叠求值。 |
| `filter_json` | 结构化布尔逻辑树（`and / or / not` 任意嵌套，无 30 条数量上限），写入前由 Zod 校验结构与最大深度，读入内存后预编译为无反射求值器。 |

---

### 5.7 `permission_policies` — 统一能力权限策略表

**职责与属主**：与 `users.level` 共同组成“两层动态权限体系”——粗粒度靠 `users.level` 快速兜底，细粒度（某个用户/等级在某个群对某个指令或 Agent 工具的显式 `allow` / `deny`）全部落在此表。唯一写入属主：`@elysia-ai/runtime`（`ctx.permissions`）。

```sql
CREATE TABLE permission_policies (
  id           TEXT    NOT NULL PRIMARY KEY,    -- UUIDv7
  subject_type TEXT    NOT NULL
               CHECK (subject_type IN ('user', 'level', 'role', 'everyone')),
  subject_id   TEXT    NOT NULL,                -- user_id / 等级数值文本如 '2' / 角色名 / '*'
  scope_type   TEXT    NOT NULL
               CHECK (scope_type IN ('global', 'platform', 'guild', 'channel')),
  scope_id     TEXT    NOT NULL,                -- global 时为 '*'
  capability   TEXT    NOT NULL,                -- 冒号命名空间能力位，如 'runtime:identity.bind' / 'scheduler:reminder.create' / 'agent:turn.cancel' / 'tool:<name>'
  effect       TEXT    NOT NULL CHECK (effect IN ('allow', 'deny')),
  priority     INTEGER NOT NULL DEFAULT 100,    -- 同效果多条命中时高 priority 作为解释与溯源基准（显式 deny 永远一票否决压过 allow）
  reason       TEXT    NOT NULL DEFAULT '',     -- 策略备注，供审计与 WebUI 展示
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL DEFAULT 0       -- 策略更新时间（含身份合并 rebindUserPolicies 改绑时间，UTC ms）
);

-- 权限判定热路径：按主体与作用域加载策略并按优先级排序
CREATE INDEX idx_perm_subject_scope
  ON permission_policies (subject_type, subject_id, scope_type, scope_id, priority DESC);

-- 按能力项反查所有相关授权/拒绝规则（WebUI 能力审计视图）
CREATE INDEX idx_perm_capability_priority
  ON permission_policies (capability, priority DESC);
```

> **PostgreSQL 差异**：`created_at`、`updated_at` 改为 `BIGINT`。

| 字段 | 语义与约束 |
|---|---|
| `capability` | 统一能力标识（使用冒号命名空间 `<domain>:<action>` / `tool:<name>`，如 `runtime:identity.bind`、`scheduler:reminder.create`、`agent:turn.cancel`、`tool:shell.exec`），同时服务于 Bot 指令鉴权与 Agent 五闸工具管道鉴权。 |
| `effect` & `priority` | 策略裁决严格对齐 `423` 安全铁律：**显式 `deny` 永远压过 `allow`（一票否决，无视 `priority` 大小）**；同效果多条策略命中时，按 `priority` 降序取最高优先级作为裁决解释与溯源基准；无任何显式策略命中时，回落到第一层 `users.level` 门槛判定。 |
| `updated_at` | 记录最近一次修改时间（如跨平台用户合并时 `ctx.permissions.rebindUserPolicies()` 将原用户策略原子改绑至目标用户）。 |

---

### 5.8 `scheduled_jobs` — Cron 与一次性延迟定时任务

**职责与属主**：统一承载插件注册的周期性 Cron 任务与用户/Agent 创建的一次性延迟提醒任务，支持时区感知、租约恢复、失败重试与重启恢复。唯一写入属主：**严格仅归属 `@elysia-ai/runtime`（`ctx.scheduler`）**（身份重绑失败记录已独立落盘于 `identity_rebind_failures`，绝不借用本表）。

```sql
CREATE TABLE scheduled_jobs (
  id            TEXT    NOT NULL PRIMARY KEY,   -- UUIDv7
  name          TEXT    NOT NULL,               -- 任务可读名称
  plugin_id     TEXT    NOT NULL,               -- 注册来源插件 ID（核心任务为 'core'）
  schedule_type TEXT    NOT NULL CHECK (schedule_type IN ('cron', 'once')),
  cron_expr     TEXT,                           -- schedule_type='cron' 时必填，标准 5/6 段 Cron
  run_at        INTEGER,                        -- schedule_type='once' 时必填（UTC ms）
  timezone      TEXT    NOT NULL DEFAULT 'UTC', -- IANA 时区，如 'Asia/Shanghai'
  target_json   TEXT    NOT NULL DEFAULT '{}',  -- 投递目标 ChannelTarget / 会话路由 JSON
  payload_json  TEXT    NOT NULL DEFAULT '{}',  -- 任务业务载荷 JSON
  status        TEXT    NOT NULL DEFAULT 'active'
                CHECK (status IN ('active', 'running', 'paused', 'completed', 'failed', 'cancelled')),
  next_run_at   INTEGER,                        -- 下次预计触发时间（UTC ms）；终态为 NULL
  last_run_at   INTEGER,                        -- 上次触发时间（UTC ms）
  last_error    TEXT,                           -- 最近一次失败摘要
  retry_count   INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  CHECK (
    (schedule_type = 'cron' AND cron_expr IS NOT NULL)
    OR
    (schedule_type = 'once' AND run_at IS NOT NULL)
  )
);

-- 调度器心跳扫描核心索引：只扫到期且处于 active 状态的任务
CREATE INDEX idx_scheduled_jobs_due
  ON scheduled_jobs (status, next_run_at ASC)
  WHERE status = 'active' AND next_run_at IS NOT NULL;

-- 插件卸载/热重载时快速定位该插件注册的全部任务
CREATE INDEX idx_scheduled_jobs_plugin
  ON scheduled_jobs (plugin_id, status);

-- 崩溃恢复与僵尸租约回收索引：快速扫描长时间卡在 running 状态的任务
CREATE INDEX idx_scheduled_jobs_running_lease
  ON scheduled_jobs (updated_at ASC)
  WHERE status = 'running';
```

> **PostgreSQL 差异**：`run_at`、`next_run_at`、`last_run_at`、`created_at`、`updated_at` 改为 `BIGINT`；`target_json`、`payload_json` 改为 `JSONB`。

---

### 5.9 `agent_sessions` — Agent 会话元数据与路由索引

**职责与属主**：存储每一个 Agent 对话（包括主群聊/私聊会话、话题线程会话以及派生子代理会话）的路由定位、当前模型、状态、最新事件序号与累计 Token 用量。唯一写入属主：`@elysia-ai/agent`（`ctx.agent`）。

```sql
CREATE TABLE agent_sessions (
  id                TEXT    NOT NULL PRIMARY KEY, -- UUIDv7
  conversation_key  TEXT    NOT NULL,             -- 稳定逻辑会话键，如 'onebot:bot1:group:123456' 或含 thread
  platform          TEXT    NOT NULL,
  bot_id            TEXT    NOT NULL,
  channel_id        TEXT    NOT NULL,
  thread_id         TEXT,                         -- 子话题/线程 ID；普通群聊/私聊为 NULL
  owner_user_id     TEXT,                         -- 逻辑引用 users(id)；群共享会话可为创建者或 NULL
  parent_session_id TEXT    REFERENCES agent_sessions (id) ON DELETE SET NULL, -- 子代理父会话
  model_id          TEXT    NOT NULL,             -- 当前生效模型标识，如 'openai/gpt-4.1'
  status            TEXT    NOT NULL DEFAULT 'idle'
                    CHECK (status IN ('idle', 'running', 'waiting_approval', 'archived', 'error')),
  last_seq          INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0), -- 与 agent_events.seq 原子同步
  token_usage_json  TEXT    NOT NULL DEFAULT '{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}',
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

-- 收到群/私聊消息时，按 conversation_key 快速找到最近活跃会话
CREATE INDEX idx_agent_sessions_conv_updated
  ON agent_sessions (conversation_key, updated_at DESC);

-- 按用户查看自己的全部历史会话（WebUI 与私聊命令）
CREATE INDEX idx_agent_sessions_owner
  ON agent_sessions (owner_user_id, updated_at DESC)
  WHERE owner_user_id IS NOT NULL;

-- 查找某主会话派生的所有子代理会话
CREATE INDEX idx_agent_sessions_parent
  ON agent_sessions (parent_session_id)
  WHERE parent_session_id IS NOT NULL;

-- 启动恢复时扫描异常残留的 running / waiting_approval 会话
CREATE INDEX idx_agent_sessions_status_updated
  ON agent_sessions (status, updated_at DESC);

-- WebUI 按平台过滤并按最近活跃时间倒序分页检索会话
CREATE INDEX idx_agent_sessions_platform_updated
  ON agent_sessions (platform, updated_at DESC);
```

> **PostgreSQL 差异**：`last_seq`、`created_at`、`updated_at` 改为 `BIGINT`；`token_usage_json` 改为 `JSONB`。

| 字段 | 语义与约束 |
|---|---|
| `conversation_key` | 决定“哪些消息落入同一个对话上下文”的路由键（由 `@elysia-ai/bot-agent` 按配置策略拼装，例如按群共享、按群内个人隔离或按 Thread 隔离）。不加唯一约束，因为同一 `conversation_key` 允许用户执行 `/new` 后开启新会话、旧会话置为 `archived`。 |
| `last_seq` | 本会话最新已提交的 `agent_events.seq`，与事件插入在同一个写事务中原子递增，用于快速判断增量与防乱序。 |
| `parent_session_id` | 当主 Agent 派生子代理执行独立子任务时指向父会话，便于树状可视化回放与成本聚合。 |

---

### 5.10 `agent_events` — Agent 事件溯源核心表（Append-Only）

**职责与属主**：Elysia-AI Agent 内核的心脏——以严格追加（Append-Only）的关系表作为主存储，记录每一轮（Turn）与每一步（Step）的用户输入、模型思考/输出、工具调用与结果、上下文压缩锚点、审批事件与错误恢复轨迹。唯一写入属主：`@elysia-ai/agent`（`ctx.agent` 事件追加器）。

```sql
CREATE TABLE agent_events (
  session_id   TEXT    NOT NULL REFERENCES agent_sessions (id) ON DELETE CASCADE,
  seq          INTEGER NOT NULL CHECK (seq >= 1), -- 会话内严格单调递增序号（1, 2, 3...）
  turn_id      TEXT    NOT NULL,                  -- 所属轮次 UUIDv7（一次完整用户输入→最终回复）
  step_id      TEXT,                              -- 所属推理/工具步 UUIDv7；轮次级事件可为 NULL
  type         TEXT    NOT NULL,                  -- 强类型事件名，如 'user.message' / 'assistant.message' / 'tool.call' / 'tool.result' / 'compaction.applied'
  surface      TEXT    NOT NULL DEFAULT 'append'
               CHECK (surface IN ('append', 'replace', 'ephemeral')),
  payload_json TEXT    NOT NULL,                  -- 事件强类型 JSON 载荷（超大输出仅存 spill 定位符）
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (session_id, seq)
);

-- 按轮次精确回溯、重试或渲染某一轮完整调用链
CREATE INDEX idx_agent_events_turn
  ON agent_events (session_id, turn_id, seq ASC);

-- 快速定位最新一条 surface='replace' 压缩遮蔽点，避免全表扫历史构造 LLM 上下文
CREATE INDEX idx_agent_events_replace_anchor
  ON agent_events (session_id, surface, seq DESC)
  WHERE surface = 'replace';

-- 按事件类型快速检索（如扫描 inbox.enqueued/inbox.dequeued、compaction.applied、skill.loaded）
CREATE INDEX idx_agent_events_session_type
  ON agent_events (session_id, type, seq ASC);
```

> **PostgreSQL 差异**：`seq`、`created_at` 改为 `BIGINT`；`payload_json` 改为 `JSONB`。

| 字段 | 语义与约束 |
|---|---|
| `(session_id, seq)` | 复合主键。WebUI 断线重连或 `StreamHub` 增量拉取时，直接执行 `WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`，命中主键范围扫描，零额外回表成本。 |
| `surface` | 投影语义的唯一控制位（已移除早期冗余的 `ignorable` 布尔列）：`append`（标准追加事件，参与模型上下文拼接）、`replace`（上下文压缩遮蔽事件，替代其声明范围之前的旧消息供 LLM 回放，但绝不删除旧行）、`ephemeral`（仅供审计、观测、瞬态重试记录如 `assistant.attempt` / `skill.loaded` / `inbox.*` 使用，投影器 `deriveMessages` 统一跳过）。 |

---

### 5.11 `agent_approvals` — 跨端异步人工审批挂起表

**职责与属主**：当五闸工具管道判定某次工具调用需要人工批准时，在此表落下一张持久化的审批挂起单。用户无论是在**聊天群里点击/回复批准**，还是在 **WebUI 审批中心点击同意/拒绝**，都通过同一张表做原子裁决，进程重启也不会丢失审批状态。唯一写入属主：`@elysia-ai/agent`（`ctx.agent` 审批协调器）。

```sql
CREATE TABLE agent_approvals (
  id                   TEXT    NOT NULL PRIMARY KEY, -- UUIDv7
  session_id           TEXT    NOT NULL REFERENCES agent_sessions (id) ON DELETE CASCADE,
  turn_id              TEXT    NOT NULL,
  tool_call_id         TEXT    NOT NULL,             -- 模型返回的 tool_call_id
  tool_name            TEXT    NOT NULL,             -- 工具唯一名，如 'shell.exec' / 'file.write'
  normalized_args_json TEXT    NOT NULL,             -- 归一化并脱敏后的入参 JSON（同时供审批预览与执行核验）
  risk_level           TEXT    NOT NULL
                       CHECK (risk_level IN ('low', 'medium', 'high', 'critical')),
  justification        TEXT,                         -- 审批理由/风险说明（可空；供审批卡片与 WebUI 展示）
  requested_by_user_id TEXT,                         -- 触发该轮对话的用户 ID（逻辑引用 users.id）
  status               TEXT    NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'cancelled')),
  resolved_by_user_id  TEXT,                         -- 实际执行审批的管理员/用户 ID
  resolution_json      TEXT,                         -- 审批备注、覆写参数或拒绝理由 JSON
  expires_at           INTEGER NOT NULL,             -- 审批超时时间（UTC ms）
  created_at           INTEGER NOT NULL,
  resolved_at          INTEGER,                      -- 终结时间戳（UTC ms）；pending 时为 NULL
  UNIQUE (session_id, turn_id, tool_call_id)         -- 幂等防护：同一工具调用只允许生成一张审批单
);

-- 后台超时回收任务 + WebUI 待审批队列核心索引
CREATE INDEX idx_agent_approvals_status_expires
  ON agent_approvals (status, expires_at ASC);

-- 按会话查询历史审批记录
CREATE INDEX idx_agent_approvals_session
  ON agent_approvals (session_id, created_at DESC);

-- 按会话秒查挂起中的待审批单（聊天内审批卡片与会话恢复热路径）
CREATE INDEX idx_agent_approvals_session_pending
  ON agent_approvals (session_id, created_at DESC)
  WHERE status = 'pending';
```

> **PostgreSQL 差异**：`normalized_args_json`、`resolution_json` 改为 `JSONB`；`expires_at`、`created_at`、`resolved_at` 改为 `BIGINT`。

---

### 5.12 `config_revisions` — 配置变更审计日志与一键回滚历史

**职责与属主**：每次通过 WebUI、CLI 或 API 修改 `elysia.config.json` 并热协调成功后，记录一条严格单调递增的脱敏审计日志，支持按版本号比对差异和一键回滚。唯一写入属主：`@elysia-ai/database` 配置审计桥接器。

> **关于长期记忆表**：四维分层长期记忆已演进为官方 L6 插件 `@elysia-ai/plugin-memory`（`Elysia-Plugins`），采用独立迁移 Scope `plugin:memory` 管理 `memory__entries` 与 `memory__extraction_cursors`，完整 DDL 与隔离策略见 `Elysia-Plugins/docs/61-plugin-memory.md`。

```sql
CREATE TABLE config_revisions (
  rev           INTEGER NOT NULL PRIMARY KEY,        -- 严格单调递增版本号（1, 2, 3...，直接覆盖倒序分页）
  actor         TEXT    NOT NULL,                    -- 操作来源，如 'webui:admin' / 'cli:local' / 'agent:ops'
  summary       TEXT    NOT NULL DEFAULT '',         -- 变更摘要，如 '启用 plugin-rss 并更新群 123 路由'
  patch_json    TEXT    NOT NULL,                    -- RFC 6902 JSON Patch 数组（密钥字段一律脱敏，绝不存明文）
  snapshot_hash TEXT    NOT NULL,                    -- 变更后 elysia.config.json 规范化文本的 SHA-256
  created_at    INTEGER NOT NULL
);
```

> **PostgreSQL 差异**：`rev`、`created_at` 改为 `BIGINT`；`patch_json` 改为 `JSONB`。已移除不再需要的 `idx_config_revisions_created` 死索引，配置时间线直接按主键 `rev DESC` 分页。
>
> **安全红线**：`patch_json` 与 `snapshot_hash` 仅覆盖非敏感配置 `elysia.config.json`；任何密钥（存放在 `data/secrets.json`）永远不会进入本表。若数据库短暂离线，配置写入本身仍可正常完成并保留本地备份文件（详见 [四分存储模型、迁移与一致性策略](./31-storage-and-migrations.md)）。

---

## 6. 真实查询场景与复合索引速查表

索引不是越多越好（每个多余索引都会拖慢 SQLite 写入），下表汇总全部 **25 条显式核心索引**（不含各表自带 `PRIMARY KEY` / `UNIQUE` 约束索引）及关键主键热路径：

| 表名 | 索引名 | 索引列 | 服务的真实查询场景 |
|---|---|---|---|
| `schema_migrations` | `idx_schema_migrations_applied` | `(scope, applied_at DESC)` | 启动时按 Scope 检索最近迁移历史与校验 |
| `users` | `idx_users_active_level` | `(level DESC, updated_at DESC) WHERE deleted_at IS NULL` | WebUI 活跃用户列表按等级筛选分页 |
| `users` | `idx_users_deleted_at` | `(deleted_at) WHERE deleted_at IS NOT NULL` | 已软删用户审计与保留期清理 |
| `identities` | `idx_identities_user_id` | `(user_id, platform)` | 查自然人名下全部已绑定平台账号、注销/合并用户时批量处理 |
| `identity_rebind_failures` | `idx_identity_rebind_pending_unique` | `UNIQUE (listener_name, pairs_fingerprint) WHERE status = 'pending'` | 同一监听器相同合并对幂等防重 |
| `identity_rebind_failures` | `idx_identity_rebind_status_updated` | `(status, updated_at DESC)` | WebUI `identity/listRebindFailures` 与 CLI 待重试列表 |
| `channels` | `idx_channels_guild` | `(platform, guild_id) WHERE guild_id IS NOT NULL` | 按群组/服务器列出下属全部子频道 |
| `channels` | `idx_channels_primary_bot` | `(primary_bot_id) WHERE primary_bot_id IS NOT NULL` | 某 Bot 离线/下架时查找其认领的主频道 |
| `channels` | `idx_channels_routing_updated` | `(routing_mode, updated_at DESC)` | 按路由模式筛选并按更新时间倒序分页 |
| `channel_rules` | `UNIQUE`（表级约束） | `(scope_type, scope_id, plugin_id)` | 精确读写某群/某平台对某插件的过滤规则与原子 `ON CONFLICT DO UPDATE` |
| `permission_policies` | `idx_perm_subject_scope` | `(subject_type, subject_id, scope_type, scope_id, priority DESC)` | 指令/工具权限判定加载候选策略 |
| `permission_policies` | `idx_perm_capability_priority` | `(capability, priority DESC)` | 按能力位反查所有关联授权/拒绝策略 |
| `scheduled_jobs` | `idx_scheduled_jobs_due` | `(status, next_run_at ASC) WHERE status = 'active' AND next_run_at IS NOT NULL` | 调度器心跳拉取到期任务 |
| `scheduled_jobs` | `idx_scheduled_jobs_plugin` | `(plugin_id, status)` | 插件卸载/热重载时定位该插件全部任务 |
| `scheduled_jobs` | `idx_scheduled_jobs_running_lease` | `(updated_at ASC) WHERE status = 'running'` | 崩溃恢复与超时僵尸 `running` 任务租约回收 |
| `agent_sessions` | `idx_agent_sessions_conv_updated` | `(conversation_key, updated_at DESC)` | 群聊/私聊新消息进来秒找当前活跃会话 |
| `agent_sessions` | `idx_agent_sessions_owner` | `(owner_user_id, updated_at DESC) WHERE owner_user_id IS NOT NULL` | 按用户查看历史会话 |
| `agent_sessions` | `idx_agent_sessions_parent` | `(parent_session_id) WHERE parent_session_id IS NOT NULL` | 查找主会话派生的子代理会话 |
| `agent_sessions` | `idx_agent_sessions_status_updated` | `(status, updated_at DESC)` | 启动恢复扫描 `running` / `waiting_approval` 会话 |
| `agent_sessions` | `idx_agent_sessions_platform_updated` | `(platform, updated_at DESC)` | WebUI 按平台筛选并倒序分页会话列表 |
| `agent_events` | `idx_agent_events_turn` | `(session_id, turn_id, seq ASC)` | 单轮执行链回放与失败恢复 |
| `agent_events` | `idx_agent_events_replace_anchor` | `(session_id, surface, seq DESC) WHERE surface = 'replace'` | 毫秒级找到最近一次上下文压缩点，无需扫描十万条老事件 |
| `agent_events` | `idx_agent_events_session_type` | `(session_id, type, seq ASC)` | 按事件类型精确扫描（如 `inbox.*`、`skill.loaded`、`compaction.applied`） |
| `agent_approvals` | `idx_agent_approvals_status_expires` | `(status, expires_at ASC)` | 定时扫描超时审批单、WebUI 列出全部 `pending` 审批 |
| `agent_approvals` | `idx_agent_approvals_session` | `(session_id, created_at DESC)` | 按会话查看历史审批记录 |
| `agent_approvals` | `idx_agent_approvals_session_pending` | `(session_id, created_at DESC) WHERE status = 'pending'` | 秒查单会话挂起中的待审批单 |

---

## 7. 三大实战数据设计细节

### 7.1 `users` 软删 + `identities` 物理删（防锁死重绑与幽灵复活）

用户注销或解绑时，如果把 `users` 和 `identities` **全部物理删**，会导致历史会话、审批单与配置审计里的 `user_id` 全部变成无法溯源的悬空孤儿；但如果把 `identities` 也**软删**，又会引发两个经典线上 Bug：
1. **无法重绑**：`(platform, platform_uid)` 唯一键仍被“软删行”占着，用户换个账号或重新加入时直接报唯一约束冲突。
2. **幽灵复活**：用户再次在群里说一句话，如果某处查询漏写了 `AND deleted_at IS NULL`，旧身份就会瞬间复活并带着旧权限回来。

因此 Elysia-AI 采用**“主体软删 + 绑定物理删”**的黄金组合：

```ts
// packages/runtime/src/identity/service.ts（示意）
export async function removeUser(
  db: Kysely<Database>,
  userId: string,
  now: number,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    // 1. 物理删除该自然人名下全部平台绑定，立刻释放 (platform, platform_uid) 槽位
    await trx
      .deleteFrom('identities')
      .where('user_id', '=', userId)
      .execute();

    // 2. 软删除 users 主体，保留历史审计与逻辑引用完整性
    await trx
      .updateTable('users')
      .set({ deleted_at: now, updated_at: now })
      .where('id', '=', userId)
      .where('deleted_at', 'is', null)
      .execute();
  });

  // 3. 事务提交后发事件或调接口，由 ctx.agent / ctx.permissions 各自清理名下状态
  // 严禁在此直接 DELETE FROM agent_sessions！
}
```

### 7.2 `users.flags` / `channels.flags` 使用 SQL 原子位运算更新

如果两个插件或两个并发请求同时修改同一用户或同一频道的标志位，使用传统的“先 `SELECT flags` → 在 JS 里 `flags | mask` → 再 `UPDATE SET flags = ?`”一定会发生**更新丢失（Lost Update）**：后写入的请求把先写入的标志位抹掉了。

Elysia-AI 强制要求所有 `flags` 修改走 **SQL 层原子位运算**（SQLite 与 PostgreSQL 均原生支持按位或 `|`、按位与 `&` 与按位取反 `~`）：

```ts
// 位标志定义：统一使用 as const 常量对象 + 联合类型（遵循 erasableSyntaxOnly: true）
export const ChannelFlag = {
  ALLOW_SELF_MESSAGE: 1 << 0, // 允许处理机器人自发消息（根治 Koishi 痛点 1）
  AMBIENT_BUFFER: 1 << 1,     // 开启群聊旁听缓冲
  MUTED: 1 << 2,              // 频道静音
} as const;
export type ChannelFlag = (typeof ChannelFlag)[keyof typeof ChannelFlag];
```

```ts
import { sql, type Kysely } from 'kysely';

// 原子置位（开启某标志）
export async function enableChannelFlag(
  db: Kysely<Database>,
  platform: string,
  channelId: string,
  mask: number,
  now: number,
): Promise<void> {
  await db
    .updateTable('channels')
    .set({
      flags: sql<number>`flags | ${mask}`,
      updated_at: now,
    })
    .where('platform', '=', platform)
    .where('channel_id', '=', channelId)
    .execute();
}

// 原子清位（关闭某标志）
export async function disableChannelFlag(
  db: Kysely<Database>,
  platform: string,
  channelId: string,
  mask: number,
  now: number,
): Promise<void> {
  await db
    .updateTable('channels')
    .set({
      flags: sql<number>`flags & ~${mask}`,
      updated_at: now,
    })
    .where('platform', '=', platform)
    .where('channel_id', '=', channelId)
    .execute();
}
```

### 7.3 `agent_events` 严格 Append-Only、压缩遮蔽与 `.jsonl` 无损导出

为什么 Elysia-AI 选择**关系表 `agent_events` 作为主存储，同时支持按会话无损导出为 `.jsonl` 归档**，而不是像单机 CLI 工具那样直接拿 `.jsonl` 当主库？

1. **多群高并发友好**：Bot 同时服务几十个群与 WebUI 客户端，关系表（SQLite WAL / PG）原生支持多会话并发追加与事务一致性，不存在多路 `appendFile` 写坏 JSON 行或跨文件检索慢的问题。
2. **毫秒级分页与断点续订**：WebUI 切回某个群、或前端 WebSocket 断线重连，只需携带 `last_seq` 执行 `WHERE session_id = ? AND seq > ? ORDER BY seq ASC`，无需把几十 MB 的 JSONL 从头读到尾再切分。
3. **跨表事务一致性**：追加 `tool.approval_requested` 事件、递增 `agent_sessions.last_seq` 与写入 `agent_approvals` 挂起单可以在**同一个 ACID 事务**里原子提交，进程在任意毫秒崩掉都不会出现“事件写了但审批单没落库”的半残状态。

#### 压缩遮蔽机制（永不改写历史行）

`agent_events` 奉行**绝对 Append-Only**：正常运行期**只有 `INSERT`，没有 `UPDATE` 和 `DELETE`**。
当会话上下文触发三级压缩时：
- 内核将压缩后的摘要作为一条新事件追加写入 `agent_events`，设置 `type = 'compaction.applied'`、`surface = 'replace'`，并在 `payload_json` 中注明 `replacesThroughSeq`（被摘要替代的历史事件截止序号）与摘要内容。
- 下一次构建模型请求上下文时，投影器先利用 `idx_agent_events_replace_anchor` 找到该会话最大 `seq` 的 `surface = 'replace'` 记录，从该记录起向后拼接 `surface = 'append'` 的事件（自动跳过 `surface = 'ephemeral'` 观测/重试事件）即可——**O(新事件数) 极速回放，同时 100% 保留压缩前的全部原始对话供审计与人工排查**。

#### 按会话无损导出 `.jsonl` 归档格式

任意会话都可以通过 CLI 或 WebUI 一键无损流式导出为 `data/exports/<yyyy-mm>/<session_id>.jsonl`（可选 gzip 压缩），每行一条独立合法 JSON：

```jsonl
{"_meta":true,"schemaVersion":1,"sessionId":"0196f8a2-7c10-7000-8000-000000000001","conversationKey":"onebot:bot1:group:123456","platform":"onebot","exportedAt":1765173600000,"lastSeq":42}
{"seq":1,"turnId":"0196f8a2-7c12-7000-8000-000000000002","stepId":null,"type":"user.message","surface":"append","payload":{"text":"帮我看下今天的告警"},"createdAt":1765173500000}
{"seq":2,"turnId":"0196f8a2-7c12-7000-8000-000000000002","stepId":"0196f8a2-7c14-7000-8000-000000000003","type":"tool.call","surface":"append","payload":{"toolCallId":"call_1","toolName":"alerts.list","args":{"limit":10}},"createdAt":1765173500420}
```

- 导出过程按 `seq` 分批游标读取（例如每次 500 条），内存占用恒定，导完一个万级事件长会话也不涨堆内存。
- `.jsonl` 文件可直接用于离线 Eval 回放、跨实例迁移或作为冷归档长期保存。

---

## 8. 延伸阅读

- **下一篇**：[四分存储模型、迁移与一致性策略](./31-storage-and-migrations.md)（静态配置、密钥隔离、迁移引擎、SQLite WAL 黄金参数、CAS 并发控制与缓存失效）
- **相关架构文档**：
  - [总体系统架构](../10-architecture/10-system-architecture.md)
  - [插件契约与核心服务 API](../20-conventions/20-plugin-and-service-api.md)
  - [配置与密钥规范](../20-conventions/22-config-and-secrets.md)
  - [错误、日志与编码规范](../20-conventions/23-errors-logging-and-style.md)
  - [子模块分页总索引](../40-modules/40-index.md)
