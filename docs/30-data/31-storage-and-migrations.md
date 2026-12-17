# 四分存储模型、迁移引擎与一致性策略（Storage, Migrations & Consistency）

> **一句话定位**：不是所有字节都该挤进数据库，也不是所有状态都适合散落在零碎文件里。Elysia-AI 采用**四分存储模型**按读写特征与故障隔离边界物理分区，配合**显式校验迁移引擎**、**SQLite WAL 黄金参数**、**CAS 原子并发控制**与**分层失效缓存**，既能单机零运维开箱即用，也能平滑演进至多实例 PostgreSQL。

## 1. 先用大白话讲明白：为什么必须“四分存储”？

想象一间运行良好的工作室，不会把所有东西都扔进同一个抽屉，而是按用途分成四个区：

1. **门口的电路图与开关面板（`elysia.config.json`）**：开机怎么接线、装了哪些插件、全局默认开关是什么，一眼能看懂，机器也能安全改写。
2. **带独立机械锁的小保险箱（`data/secrets.json`、`data/webui-auth.json`）**：放 API Key、Bot Token 和管理员登录凭证，和主数据库完全分开——**哪怕数据库锁死、损坏或还没配好，管理员依然能拧开保险箱登录 WebUI 救场**。
3. **带防潮索引的业务档案柜（`ctx.db` 12 张核心表 + 插件独立表）**：放高频查询、需要事务保护和并发修改的人、群、规则、权限、定时任务、对话事件流与审批单；长期记忆等扩展领域表以 `<plugin>__<table>` 物理隔离挂载。
4. **隔壁的大件储藏室（`data/spills/`、`data/exports/`、`data/logs/`）**：一次工具执行抓回来 2 MB 网页源码、几年前导出的历史会话归档、每天滚动的运行日志，统统扔进储藏室，数据库里只留一张“货架小票（定位符 + 摘要）”，不把数据库撑爆。

---

## 2. 四分存储模型总览

### 2.1 四层职责与边界对照表

| 层级 | 存储载体与路径 | 存放内容 | 写入与安全保障 | 故障隔离特性 |
|---|---|---|---|---|
| **第一层：静态启动骨架** | `elysia.config.json`（支持 JSONC 注释与尾逗号） | 插件拓扑、插件静态配置、权限等级表、核心运行参数、路由全局默认值 | **原子写**（临时文件 → `fsync` → `rename`）+ 变更前保留滚动备份（`data/backups/config/`） | 不依赖数据库即可启动核心框架与控制面；JSON 格式对 LLM/Agent 读写友好（根治 Koishi 痛点 4） |
| **第二层：敏感密钥与控制面鉴权** | `data/secrets.json`<br>`data/webui-auth.json` | LLM API Key、各平台 Bot Token、Webhook Secret、WebUI 管理员口令哈希与会话签名密钥 | Unix 强制 `0600` 权限（Windows 限当前用户 ACL）；`.gitignore` 强制排除；**永不落库、永不写入 `config_revisions`** | **与 `ctx.db` 完全物理隔离，确保 `ctx.webui` 常驻控制面零依赖 DB**——DB 崩溃/升级时 WebUI 照常登录运维 |
| **第三层：结构化业务与事件溯源主存** | `ctx.db`（默认 `data/elysia.db` SQLite WAL；可选 PostgreSQL 16+） | 全部 12 张核心表（用户、身份、身份重绑失败队列、频道、动态规则、权限策略、定时任务、Agent 会话/事件/审批、配置审计、迁移登记）+ 按需插件表 | Kysely 强类型查询 + 显式事务 + 唯一约束/CAS 原子更新 + 迁移前自动 `.bak` 快照 | 仅存放结构化行数据与轻量摘要，杜绝大 Blob 污染数据库页缓存 |
| **第四层：大对象溢存与归档日志** | `data/spills/`<br>`data/exports/`<br>`data/logs/` | 超大工具原始输出（Spill）、按会话导出的 `.jsonl` / `.jsonl.gz` 归档、滚动 NDJSON 运行日志 | 内容寻址/UUID 命名、写完即不可变（immutable）、后台 TTL 自动清理 | 彻底避免数 MB 工具输出撑大 SQLite WAL 或拖垮内存分页 |

### 2.2 数据目录物理布局全景

```text
<project-root>/
├── elysia.config.json                # [层 1] 静态启动骨架（JSONC，原子写）
└── data/                             # 运行期数据根目录（建议整体纳入备份计划）
    ├── secrets.json                  # [层 2] 密钥保险箱（权限 0600，绝不提交 Git）
    ├── webui-auth.json               # [层 2] WebUI 鉴权凭据（权限 0600，独立于 DB）
    ├── elysia.db                     # [层 3] 默认 SQLite 主库（WAL 模式）
    ├── elysia.db-wal                 # [层 3] SQLite WAL 日志文件
    ├── elysia.db-shm                 # [层 3] SQLite 共享内存索引
    ├── backups/
    │   ├── config/                   # elysia.config.json 变更前本地滚动备份
    │   └── db/                       # 每次数据库迁移前自动生成的 .db.bak 快照
    ├── spills/                       # [层 4] 超大工具输出溢存文件（按日期分目录）
    │   └── 2026-12/
    │       └── <spill_id>.txt
    ├── exports/                      # [层 4] 会话无损归档导出（.jsonl / .jsonl.gz）
    │   └── 2026-12/
    │       └── <session_id>.jsonl.gz
    ├── logs/                         # [层 4] 结构化 NDJSON 滚动日志
    │   └── elysia-2026-12-08.ndjson
    ├── cache/                        # [层 4·可选插件] 官方媒体/直播插件缓存根目录
    │   └── tts/                      # @elysia-ai/plugin-tts 句级合成音频磁盘 LRU 缓存
    ├── models/                       # [层 4·可选插件] @elysia-ai/plugin-live2d 模型白名单目录（防路径逃逸）
    ├── jukebox/                      # [层 4·可选插件] @elysia-ai/plugin-jukebox 原子导出（now-playing.txt/.json）
    └── music/                        # [层 4·可选插件] @elysia-ai/plugin-jukebox 本地曲库白名单目录
```

> **按需创建说明**：上述 `data/cache/tts/`、`data/models/`、`data/jukebox/`、`data/music/` 属于官方媒体/直播 L6 插件标准子目录，仅在启用对应插件时按需初始化，普通 IM Bot 部署不会产生冗余空目录。

### 2.3 关键设计细则

1. **JSONC 原子写协议（层 1）**：
   - 任何通过 WebUI、CLI 或 Agent 修改 `elysia.config.json` 的操作，严禁直接 `fs.writeFile('elysia.config.json', ...)`（中途断电或进程被杀会留下半截损坏 JSON）。
   - 必须严格执行 4 步：**先备份当前有效配置到 `data/backups/config/` → 写入同目录临时文件 `elysia.config.json.<pid>.<rand>.tmp` → 调用 `fileHandle.sync()` 刷盘 → `fs.rename()` 原子替换目标文件（Windows 遇杀毒/索引锁 `EACCES`/`EBUSY`/`EPERM` 时执行最多 10 次线性退避重试）**。
2. **WebUI 零依赖 DB 铁律（层 2）**：
   - `@elysia-ai/webui` 启动时只读 `elysia.config.json` 与 `data/webui-auth.json`，不把 `ctx.db` 声明为必选依赖（仅作为可选只读/展示增强）。
   - 当 `ctx.db` 因迁移失败、磁盘满或 PG 网络中断不可用时，WebUI 依然可正常登录，展示数据库诊断告警、在线修改连接配置、浏览 `data/logs/` 与恢复 `data/backups/db/` 快照。
3. **大对象 Spill 阈值与定位符契约（层 4）**：
   - 当单次工具输出（如网页抓取、大文件读取、长终端日志）超过阈值（默认 **16 KiB UTF-8 字节**，可配置）时，Agent 工具管道自动将原文落盘至 `data/spills/<yyyy-mm>/<spill_id>.txt`。
   - `agent_events.payload_json` 中**只存紧凑定位符与截断预览**（绝不把几 MB 原文塞进数据库行）：

```json
{
  "toolCallId": "call_9f2a",
  "toolName": "web.fetch",
  "ok": true,
  "preview": "<!doctype html><html>...（前 2000 字符摘要）",
  "spill": {
    "id": "0196f8b1-3a00-7000-8000-000000000042",
    "relPath": "2026-12/0196f8b1-3a00-7000-8000-000000000042.txt",
    "byteSize": 482910,
    "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
  }
}
```

---

## 3. 显式 SQL / Kysely 迁移引擎设计

Elysia-AI **明确拒绝** ORM 式的隐式 `auto-sync`（根据代码模型自动猜着改表）。生产数据库的结构变更必须像代码发布一样**显式、确定、可审计、可复现**。

### 3.1 迁移命名规范与防篡改校验和

- **核心迁移目录**：`packages/database/src/migrations/`
- **命名约定**：4 位零填充递增序号 + 下划线 + 简短蛇形描述，如：
  - `0001_init_core.ts`（初始化全部 12 张核心表及 25 条核心索引；复用 `@elysia-ai/database` 导出的 `getDialectColumnTypes()` 跨方言类型表）
  - `0002_add_session_tags_column.ts`
  - `0003_add_memory_embedding_ref.ts`
- **SHA-256 防篡改校验**：
  - 每个迁移模块导出确定性的 `version`、`name`、`checksumSource`（规范化 SQL/描述文本，或打包构建期注入的内容指纹）与 `up(db, dialect)`。
  - 启动时迁移引擎先读取 `schema_migrations` 中 `scope = 'core'` 的全部已执行记录，逐一比对本地迁移的 `SHA-256`：
    - 若已执行版本的校验和与当前代码不一致，说明有人篡改了历史迁移文件，迁移引擎**立即 Fail-Fast 报错中止启动**，绝不带着不一致的 Schema 勉强运行。
    - 仅当所有历史版本校验通过后，才按 `version` 字典序顺序执行尚未运行的新迁移，每条迁移运行在独立事务中，完成后原子写入 `schema_migrations`。

### 3.2 SQLite 迁移前自动快照备份（防升级事故）

在检测到**存在至少 1 条待执行迁移**且当前驱动为 SQLite 时，迁移引擎在动手改表之前自动执行在线一致性快照：

1. 优先执行 SQLite 原生 `VACUUM INTO 'data/backups/db/elysia-pre-<targetVersion>-<timestamp>.db.bak'`：
   - 相比直接 `fs.copyFile('elysia.db', ...)`，`VACUUM INTO` 会把 WAL 文件中的最新已提交事务完整合并进单个干净备份文件，彻底避免拷贝出残缺或不一致的数据库副本。
2. 校验备份文件非空且可读后，再开始执行迁移事务。
3. 备份目录默认滚动保留最近 **10 份**迁移前快照（可通过配置调整），超出的最旧备份自动清理。

### 3.3 第三方插件自建表隔离规范

> **黄金原则**：90% 的插件完全不需要自建表——群规则走 `ctx.filters`（`channel_rules`）、定时任务走 `ctx.scheduler`（`scheduled_jobs`）、记忆走 `ctx.memory`（`@elysia-ai/plugin-memory`）、静态配置走插件 `config`。

确实需要专属关系表的中大型插件（例如 RSS 订阅、工单系统、积分账本），必须通过 `ctx.db.registerPluginMigrations(pluginShortName, migrations)` 注册，并接受迁移引擎的**强边界护栏**：

1. **强制双下划线表名前缀**：所有表名与索引名必须以 `<plugin_short_name>__`（如 `rss__feeds`、`rss__items`、`idx_rss__items_pub`）开头；`plugin_short_name` 仅允许匹配 `/^[a-z][a-z0-9_]{1,31}$/`，且不可为 `core`、`agent`、`elysia`、`sqlite` 等保留前缀。
2. **运行时结构化 SQL 词法/语法守卫（`packages/database/src/migrations/sql-guard.ts`）**：传给插件迁移器的 `PluginMigrationContext` 采用零依赖结构化 SQL 词法分析器与 Fail-Closed 语法校验：
   - **严格词法与单语句边界**：支持 SQL 数值字面量、PostgreSQL `E'...'` 转义串、嵌套块注释、美元引号字符串与安全方括号标识符消歧；分号无条件切分语句（仅结构化校验通过的 `CREATE TRIGGER ... ON <owned> ... BEGIN ... END` 允许内部 DML 分号）。
   - **词法作用域 CTE 校验**：子查询括号块仅继承外层不可变 CTE 快照，内部 `WITH` 不向外部或兄弟查询泄漏；非递归 CTE 先校验定义体再将 CTE 名加入作用域，且禁止声明与核心 12 张表同名的 CTE。
   - **Fail-Closed 表源、DDL/DML 与危险语法封禁**：严格校验 `FROM` / `JOIN` / `USING` 表源列表与 `TRUNCATE` 目标表列表，拒绝任何非预期令牌；明确拦截 `CREATE VIRTUAL TABLE`、PostgreSQL `TABLE` 查询简写、`CREATE TABLE ... (LIKE/OF)`、`SELECT ... INTO`、带 Schema 前缀的标识符/函数、高危/元数据内置函数（`pg_*`、`lo_*`、`sqlite_*`、`dblink`、`set_config`、`current_setting`、`load_extension` 等）、`::reg*`/行类型强转及任何越权访问核心 12 张表或其他插件表的 DDL/DML，违规**直接抛错拒绝执行**。
3. **独立迁移命名空间**：插件迁移记录写入 `schema_migrations` 时，自动绑定 `scope = 'plugin:<plugin_short_name>'`，与 `'core'` 互不干扰；插件建表统一复用 `@elysia-ai/database` 导出的 `getDialectColumnTypes(dialect)` 保持 SQLite / PostgreSQL 16+ 双库类型一致。
4. **严禁跨写入域建物理外键**：插件可在**自身 Scope 的多张表内部**使用物理外键（例如 `bililive__event_log.session_id → bililive__sessions.id`），但引用核心 12 张表（如 `users.id`）或其他插件的表（如 `jukebox__play_history.live_session_id → bililive__sessions.id`）时，**严禁声明跨写入域的物理 `REFERENCES` 外键**，统一以逻辑 ID 关联，确保任意单个插件独立启停、重载或卸载时不引发跨表级联破坏。

#### 官方标杆范例：`Elysia-Plugins`（3 表）与 `Elysia-Vtuber` 套件（10 表），合计 13 张插件表

官方通用插件仓（`Elysia-Plugins/docs/README.md`）与 B 站直播 Vtuber 套件（`Elysia-Vtuber/docs/60-vtuber-plugins/60-vtuber-suite-overview.md`）是双下划线物理隔离与“严禁跨写入域建物理外键”的标准落地示范——**0 修改核心 12 表**，全部 13 张官方插件表兼顾 SQLite WAL 与 PostgreSQL 16+ 双库兼容：

| 迁移 Scope | 唯一写入属主插件 | 专属表清单 | 表数 | 跨写入域隔离要点 |
|---|---|---|---|---|
| `plugin:memory` | `Elysia-Plugins` · `@elysia-ai/plugin-memory` | `memory__entries`、`memory__extraction_cursors` | 2 | `source_session_id` / `session_id` 仅逻辑引用核心 `agent_sessions.id`，零跨写入域物理外键 |
| `plugin:tts` | `Elysia-Plugins` · `@elysia-ai/plugin-tts` | `tts__channels` | 1 | 鉴权字段仅存 `${secret:tts.<id>}` 引用，明文密钥永不落库 |
| `plugin:bililive` | `Elysia-Vtuber` · `@elysia-ai/plugin-adapter-bililive` | `bililive__sessions`、`bililive__viewer_stats`、`bililive__event_log` | 3 | `viewer_stats.user_id` 仅逻辑引用核心 `users.id`（严禁建物理外键），身份统一经 `ctx.identity` 写入 |
| `plugin:jukebox` | `Elysia-Vtuber` · `@elysia-ai/plugin-jukebox` | `jukebox__queue`、`jukebox__playlists`、`jukebox__playlist_items`、`jukebox__play_history`、`jukebox__blocks` | 5 | `play_history.live_session_id` 仅逻辑引用 `bililive__sessions.id`（严禁跨 Scope 建物理外键） |
| `plugin:live_studio` | `Elysia-Vtuber` · `@elysia-ai/plugin-live-studio` | `live_studio__instant_rules`、`live_studio__overlay_tokens` | 2 | 会话复用核心 `agent_sessions` / `agent_events`，长期记忆复用 `ctx.memory`（`memory__entries`），零重复建表 |

> **零表克制示范**：同套件的 `@elysia-ai/plugin-audio` 与 `@elysia-ai/plugin-live2d` 遵循前述黄金原则建 **0 张表**（静态偏好存 `elysia.config.json`，运行态由内存与执行器同步）。

### 3.4 前进优先（Expand & Contract）零破坏演进策略

Elysia-AI **不实现、不依赖**传统迁移工具里脆弱的 `down()` 自动回滚方法。原因很现实：在生产环境里，`down()` 里的 `DROP COLUMN` 或反向数据迁移往往未经充分演练，一旦半途失败反而把本来能抢救的数据彻底毁掉。

全项目统一遵循 **Expand & Contract（先扩后缩，前进优先）**三阶段演进法：

```mermaid
flowchart LR
    A["Phase 1: Expand（兼容扩展）\n新增可空列或新表\n旧代码与新代码双兼容"] --> B["Phase 2: Migrate（平滑回填与切流）\n迁移或后台任务回填数据\n双写校验后切换读路径"]
    B --> C["Phase 3: Contract（后续版本收缩）\n确认稳定且无人依赖旧结构后\n在下一大版本新迁移中移除旧列/旧表"]
```

- **正常迭代**：所有破坏性变更拆分为 Expand → Migrate → Contract 多次向前迁移，每一步都是安全的向前推进。
- **紧急回退**：若新版上线刚跑完迁移就发现严重业务 Bug，标准应急预案是：**停止进程 → 恢复迁移前自动生成的 `.db.bak`（或 PG 升级前 `pg_dump` / PITR 快照）→ 回切旧版本程序包**。

### 3.5 迁移器接口契约示例（遵循 `erasableSyntaxOnly: true`）

```ts
// packages/database/src/migrator/types.ts
import type { Kysely } from 'kysely';

export const DbDialect = {
  Sqlite: 'sqlite',
  Postgres: 'postgres',
} as const;
export type DbDialect = (typeof DbDialect)[keyof typeof DbDialect];

export interface MigrationDefinition {
  readonly version: string;        // 如 '0001_init_core'
  readonly name: string;           // 如 'Initialize 12 core tables'
  readonly checksumSource: string; // 稳定文本，用于计算 SHA-256
  up(db: Kysely<unknown>, dialect: DbDialect): Promise<void>;
}

export interface MigrationRunReport {
  readonly scope: string;
  readonly backupPath: string | null;
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
}
```

---

## 4. 并发控制、SQLite 黄金参数与一致性设计

### 4.1 SQLite 生产级 PRAGMA 黄金组合

SQLite 的默认参数是为几十年前的嵌入式单线程设备设计的，直接拿默认配置跑多群并发 Bot + Agent 几乎必然遇到 `SQLITE_BUSY` 锁死与写入慢。Elysia-AI 在打开每个 SQLite 连接后，**第一时间按顺序执行以下 PRAGMA 黄金组合**：

```sql
PRAGMA busy_timeout = 5000;         -- 必须最先设置！确保紧随其后的 WAL 切换在多连接并发启动时也受 5000ms 重试保护
PRAGMA journal_mode = WAL;          -- 开启预写日志：读不阻塞写，写不阻塞读，并发吞吐质变
PRAGMA synchronous = NORMAL;        -- WAL 模式下官方推荐平衡点：兼顾断电安全与数倍写入性能
PRAGMA foreign_keys = ON;           -- 显式启用外键约束检查（SQLite 每个连接默认关闭！）
PRAGMA cache_size = -32000;         -- 分配约 32 MiB 内存页缓存（负值单位为 KiB），加速热点表扫描
PRAGMA temp_store = MEMORY;         -- 临时排序/索引表驻留内存，减少磁盘 I/O
PRAGMA wal_autocheckpoint = 1000;   -- 每累积约 1000 页（~4 MiB）自动触发轻量 checkpoint，防 WAL 失控
```

> **至关重要的写事务细节：`BEGIN IMMEDIATE`**
> SQLite 默认的 `BEGIN` 是 `DEFERRED` 事务：如果两个并发事务先各自 `SELECT` 拿了共享读锁，再同时尝试 `UPDATE` 升级为写锁，SQLite 会判定死锁并**立刻无视 `busy_timeout` 直接抛出 `SQLITE_BUSY`**。
> 因此 `@elysia-ai/database` 封装的 SQLite 写事务统一使用 **`BEGIN IMMEDIATE`**（进入事务即声明写意图，有序排队并完整享受 `busy_timeout = 5000` 保护）。

### 4.2 四大高并发战场的乐观锁与原子操作

不靠重锁拖死吞吐，也不靠“先查后改”赌运气——四个核心写冲突场景全部使用确定性的原子机制：

#### 战场 1：`agent_events` 严格顺序写入（单写锁 + 主键约束）
- **风险**：同一会话内如果工具回调、用户插话、流式状态事件同时写库，容易算出相同 `seq` 导致主键冲突或事件乱序。
- **方案**：
  1. 进程内按 `session_id` 维护轻量 **Per-Session 串行写入队列（Write Mutex）**，不同群/不同会话完全并行，仅同一 `session_id` 的追加有序排队；
  2. 写入事务内原子读取/递增 `agent_sessions.last_seq = last_seq + 1` 并写入 `agent_events(session_id, seq)`；
  3. 数据库层复合主键 `PRIMARY KEY (session_id, seq)` 作为最后一道铁闸兜底，杜绝任何情况下出现重复或跳号冲突。

#### 战场 2：`agent_approvals` 群聊与 WebUI 双端并发审批（原子 CAS）
- **风险**：高危工具触发人工审批后，群里管理员 A 回复“同意”，几乎同一毫秒另一名管理员 B 在 WebUI 点了“拒绝”，或者审批刚好超时回收。如果先 `SELECT status` 再 `UPDATE`，极易导致重复执行工具或状态覆盖。
- **方案**：**单条 SQL 原子 CAS（Compare-And-Swap）更新**，检查 `numUpdatedRows` 是否严格等于 `1`：

```ts
// packages/agent/src/approval/store.ts（示意）
export const ResolveApprovalResult = {
  Resolved: 'resolved',
  AlreadyResolvedOrExpired: 'already_resolved_or_expired',
} as const;
export type ResolveApprovalResult =
  (typeof ResolveApprovalResult)[keyof typeof ResolveApprovalResult];

export async function resolveApprovalCas(
  db: Kysely<Database>,
  params: {
    readonly approvalId: string;
    readonly nextStatus: 'approved' | 'rejected' | 'cancelled';
    readonly resolvedByUserId: string;
    readonly resolutionJson: string;
    readonly now: number;
  },
): Promise<ResolveApprovalResult> {
  const result = await db
    .updateTable('agent_approvals')
    .set({
      status: params.nextStatus,
      resolved_by_user_id: params.resolvedByUserId,
      resolution_json: params.resolutionJson,
      resolved_at: params.now,
    })
    .where('id', '=', params.approvalId)
    .where('status', '=', 'pending')
    .where('expires_at', '>', params.now)
    .executeTakeFirst();

  return Number(result.numUpdatedRows) === 1
    ? ResolveApprovalResult.Resolved
    : ResolveApprovalResult.AlreadyResolvedOrExpired;
}
```

只有抢到 `numUpdatedRows === 1` 的唯一胜出方，才允许发出恢复 `TurnMachine` 执行的信号；落败方直接向用户友好提示“该审批单已被他人处理或已过期”。

#### 战场 3：`config_revisions` 并发配置修改防覆盖
- **风险**：两个浏览器标签页同时编辑配置并点击保存，后提交者若直接覆盖文件会静默丢失前者改动。
- **方案**：
  - WebUI 与 CLI 编辑配置时必须携带当前基准版本号 `expectedRev`（或基于当前文件内容计算的 `expectedHash`）；
  - 配置协调器在进程内通过配置写锁串行化变更，校验 `currentRev === expectedRev` 通过后原子落盘 `elysia.config.json`，并在 `config_revisions` 中插入严格递增的 `rev = currentRev + 1`；若版本不匹配则返回 `409 CONFIG_CONFLICT` 要求刷新合并。

#### 战场 4：`scheduled_jobs` 定时任务防重复触发
- **风险**：调度器多协程或未来多实例部署时，同一个到期任务被两个 worker 同时领走，群里瞬间发两遍早安提醒。
- **方案**：领任务一律走原子抢占更新——SQLite 使用 `UPDATE scheduled_jobs SET status = 'running', last_run_at = :now, updated_at = :now WHERE id = :id AND status = 'active' AND next_run_at <= :now` 并验证 `numUpdatedRows === 1`；PostgreSQL 多实例模式可直接配合 `SELECT ... FOR UPDATE SKIP LOCKED` 批量安全认领。

---

## 5. 分层缓存策略与失效机制

缓存不是为了炫技，而是为了让每秒成百上千条群聊消息（尤其是群旁听与过滤器判定）不用每条都打穿磁盘。原则很简单：**读多写少且容忍毫秒级失效广播的配置/规则进缓存；涉及资金/审批/顺序状态机的强事务状态坚决不缓存。**

### 5.1 缓存分级矩阵

| 数据类别 | 缓存形态 | 淘汰 / 容量策略 | 失效触发源 | 一致性级别 |
|---|---|---|---|---|
| **权限等级表 & 静态全局配置** | 进程内不可变只读快照（Immutable Snapshot） | 随配置全量替换 | `config/reconciled` 事件整体原子切换引用 | 强一致（同进程微秒级切换） |
| **编译后 Filter AST & `channel_rules`** | 按 `plugin_id` 索引的内存预编译树缓存 | 按插件维度全量持有（条目轻量） | `ctx.filters` 写库提交后立刻重建该插件缓存 + 广播失效 | 写后强一致（彻底根治 Koishi 30 条限制，万条规则微秒级求值） |
| **`permission_policies` 策略集** | 按 `(subject_type, subject_id)` 或作用域分片的 LRU 缓存 | 上限如 4,096 项 + TTL 5 分钟兜底 | `ctx.permissions` 增删改提交后精准剔除关联键 | 写后强一致 |
| **`identities` → `users` 热映射 & `channels` 路由** | 有界内存 LRU（如 10,000 条） | LRU + TTL 5 分钟兜底 | `ctx.identity` 更新/软删用户、频道路由变更后精准失效 | 写后强一致 |
| **`agent_approvals` / `scheduled_jobs` / `agent_sessions.last_seq`** | **禁止业务缓存（始终直查 DB）** | — | — | 绝对强一致（防双端审批与重跑） |

### 5.2 单实例 → 多实例 PostgreSQL 缓存失效演进路径

为了避免“单机开发图省事把缓存失效写死成进程内调用，将来上多实例 PG 全部推倒重来”，`@elysia-ai/database` 抽象极简的 `CacheInvalidationBus` 接口：

```ts
// packages/database/src/cache/invalidation-bus.ts
export interface CacheInvalidationMessage {
  readonly entity: 'channel_rules' | 'permission_policies' | 'identity' | 'channel' | 'config';
  readonly key: string;       // 如 plugin_id / user_id / 'platform:channel_id' / '*'
  readonly originId: string;  // 发出节点 ID，本节点可跳过重复回环失效
  readonly timestamp: number;
}

export interface CacheInvalidationBus {
  publish(msg: CacheInvalidationMessage): Promise<void>;
  subscribe(handler: (msg: CacheInvalidationMessage) => void): () => void;
}
```

- **单实例 SQLite 默认实现（`InProcessInvalidationBus`）**：事务提交后直接同步派发内存回调，零网络开销、零额外中间件依赖。
- **多实例 PostgreSQL 演进实现（`PgNotifyInvalidationBus`）**：复用 PostgreSQL 原生 `LISTEN elysia_cache_invalidate` / `NOTIFY elysia_cache_invalidate, '<compact-json>'`，仅广播不足 200 字节的 `entity + key` 定位信令（绝不塞大载荷）。其余实例在数毫秒内收到通知并精准失效本地对应缓存键，**无需引入 Redis 即可完成平滑横向扩展**。

---

## 6. 数据保留、归档与自动清理策略（Retention & Housekeeping）

长期 7×24 小时运行的 Bot 若没有自动清理机制，迟早会把磁盘写满。Elysia-AI 内置系统级 Housekeeping 定时任务（注册在 `scheduled_jobs`，`plugin_id = 'core'`），按默认安全策略温和运转，全部参数均可在 `elysia.config.json` 中调整或关闭：

| 数据对象 | 默认保留策略 | 自动清理与归档动作 | 安全护栏 |
|---|---|---|---|
| **`agent_events`**（热事件流） | 活跃会话保留全部原文；已归档（`status = 'archived'`）会话默认保留 **90 天** | 1. 活跃会话靠三级压缩追加 `surface = 'replace'` 控制模型上下文大小，不删历史行；<br>2. 超期已归档会话先**无损流式导出**到 `data/exports/<yyyy-mm>/<session_id>.jsonl.gz` 并校验落盘，再按配置删除热表冷事件 | 未开启导出前绝不静默删冷事件；处于 `running` / `waiting_approval` 的会话永不清理 |
| **`data/spills/`**（大对象溢存） | 默认 **14 天** TTL | 扫描超过 TTL 的溢存文件并删除 | 跳过仍被活跃未完成 `turn` 引用的文件；删除文件后保留数据库内摘要文本，回放界面友好标注“原文已过期清理” |
| **`agent_approvals`**（审批单） | 超时秒级/分钟级回收；已终结记录默认保留 **30 天** | 1. 高频任务扫描 `WHERE status = 'pending' AND expires_at <= :now` 原子更新为 `'expired'` 并通知挂起会话优雅收尾；<br>2. 超期终态审批单定期清理 | 仅清理终态记录（`approved / rejected / expired / cancelled`） |
| **`config_revisions`**（配置审计） | 默认保留最近 **200 个版本**（且至少保留近 **180 天**，取较大集合） | 滚动清理超出范围的最旧版本，同步清理 `data/backups/config/` 对应旧备份 | 永远保留最新有效版本与最近回滚窗口 |
| **`data/logs/`**（运行日志） | 默认按天切割，保留 **14 天**或总容量上限 **500 MiB** | 自动 gzip 压缩历史日日志，超限按最旧优先删除 | 绝不删除当日正在写入的活动日志文件 |
| **SQLite 空间与统计维护** | 每日低峰期维护一次 | 执行轻量 `PRAGMA optimize;` 与 `PRAGMA wal_checkpoint(PASSIVE);`；仅在显式维护窗口或手动 CLI 命令时执行全库 `VACUUM` 回收空闲页 | 避免业务高峰期执行阻塞型 `VACUUM` 影响群聊响应 |

---

## 7. 延伸阅读

- **上一篇**：[数据库表结构全量 DDL](./30-database-schema.md)（12 张核心表完整建表语句、ER 图、属主矩阵与 25 条索引清单）
- **相关架构与约定文档**：
  - [总体系统架构](../10-architecture/10-system-architecture.md)
  - [全链路生命周期](../10-architecture/13-lifecycle.md)
  - [配置与密钥规范](../20-conventions/22-config-and-secrets.md)
  - [错误、日志与编码规范](../20-conventions/23-errors-logging-and-style.md)
  - [子模块分页总索引](../40-modules/40-index.md)
  - [测试策略与质量门禁](../50-engineering/50-testing-and-quality.md)
  - B 站直播 Vtuber 官方插件套件总览 (`Elysia-Vtuber/docs/60-vtuber-plugins/60-vtuber-suite-overview.md`)
