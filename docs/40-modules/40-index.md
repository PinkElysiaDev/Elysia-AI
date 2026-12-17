# 40 · 子模块设计总索引（Module Specifications Index）

> **一句话定位**：本页是 Elysia-AI **6 大业务域、19 份子模块详细设计规范**的总导航地图，同时作为全仓「核心包 × 19 个服务键 × 12 张核心表 × 所属设计页」以及「跨模块核心类型唯一归属」的单一真相索引。

---

## 一、全仓 6 大域与 19 份子模块规范导航

每份子模块规范统一采用工程化 **8 段式结构**（① 职责与类比 ② 包归属与依赖边界 ③ 核心概念与工作机制 ④ 核心 API 与契约 ⑤ 数据结构与配置 ⑥ 生命周期与并发异常边界 ⑦ 关键测试验收场景 ⑧ 设计权衡与常见误区），可直接指导编码与代码审查。

```mermaid
flowchart TB
  subgraph D1["1. Kernel 内核域 (L0)"]
    M401["401 内核与 Cordis 外观"]
    M402["402 JSONC 配置协调器"]
    M403["403 插件装载与开发态 HMR"]
  end

  subgraph D2["2. Protocol 协议域 (L1)"]
    M411["411 协议契约与消息元素"]
    M412["412 适配器基类与编码器"]
    M413["413 OneBot 与官方适配器"]
  end

  subgraph D3["3. Runtime 运行时域 (L2)"]
    M421["421 入站管线与瞬时会话"]
    M422["422 统一指令与国际化"]
    M423["423 动态权限与频道路由"]
    M424["424 独立 Filter AST 引擎"]
    M425["425 跨平台身份与定时调度"]
  end

  subgraph D4["4. Agent 与融合域 (L3-L4)"]
    M431["431 Agent 循环与 LLM 网关"]
    M432["432 事件溯源日志与四维记忆"]
    M433["433 五闸工具、安全与沙箱"]
    M434["434 Skills、MCP 与子代理"]
    M435["435 Bot x Agent 原生融合"]
  end

  subgraph D5["5. WebUI 控制面域 (L5)"]
    M441["441 常驻控制面与 RPC/WS"]
    M442["442 前端工作台与双轨扩展"]
  end

  subgraph D6["6. Ops 运维与工程域 (L6)"]
    M451["451 CLI、双进程守护与可观测性"]
  end

  D6 --> D5
  D6 --> D4
  D5 --> D1
  D4 --> D3
  D4 --> D2
  D3 --> D2
  D3 --> D1
  D2 --> D1
```

### 1.1 `kernel/` — L0 内核底座、配置协调与装载域（3 份）

| 编号 | 模块规范文档 | 对应源码包 | 一句话职责 |
|---|---|---|---|
| **401** | [内核外观、Cordis v4 补丁治理与启动编排](./kernel/401-kernel-and-cordis.md) | `@elysia-ai/kernel` | 全仓唯一 Cordis 出口、V6 三项并发补丁治理、Pino + 1000 条环形缓冲日志与脱敏、P0→P4 冷启动与安全关机门闩 |
| **402** | [JSONC 配置引擎、三方合并、原子写与 L0/L1 热协调](./kernel/402-config-reconciler.md) | `@elysia-ai/kernel` | `ctx.config`：`jsonc-parser` 保注释读写、Zod v4 同步校验与行列定位、双源密钥、L0/L1/L2 分级与三方并发写回 |
| **403** | [插件装载器、条目树托管与开发态 HMR 边界](./kernel/403-loader-and-dev-hmr.md) | `@elysia-ai/kernel` | `ctx.loader`：`entries` 最小化对账、安全 `when` 求值、故障隔离、`plugin/status-changed` 聚合及纯 ESM 开发态 HMR 边界 |

### 1.2 `protocol/` — L1 跨平台协议交换域（3 份）

| 编号 | 模块规范文档 | 对应源码包 | 一句话职责 |
|---|---|---|---|
| **411** | [跨平台协议模型、Universal 实体与 Element(h) 消息 AST](./protocol/411-protocol-and-elements.md) | `@elysia-ai/protocol` | `ctx.protocol`：统一入站事件、持久 `ChannelTarget`、标准消息元素 AST（Text/At/Image/Card/Button）与能力画像 |
| **412** | [Adapter / Bot 基类、分段编码器与 Satori 联邦](./protocol/412-adapter-and-encoder.md) | `@elysia-ai/protocol` / `Elysia-Plugins` | `Adapter` / `Bot` 抽象基类、重连退避、限流器、多段消息编码器以及 `@elysia-ai/plugin-adapter-satori` 双向联邦 |
| **413** | [OneBot v11 与多平台官方适配器规范](./protocol/413-onebot-and-adapters.md) | `@elysia-ai/plugin-adapter-onebot` 等 | 首批 OneBot v11 协议适配实现规范与 Telegram / Discord / 飞书等官方适配器的统一契约测试标准 |

### 1.3 `runtime/` — L2 确定性机器人运行时域（5 份）

| 编号 | 模块规范文档 | 对应源码包 | 一句话职责 |
|---|---|---|---|
| **421** | [入站消息管线、洋葱中间件与瞬时 InboundSession](./runtime/421-pipeline-and-session.md) | `@elysia-ai/runtime` | `ctx.runtime`：`protocol/message` 拆包、`InboundSession` 焊接 `[Context.filter]`、`MAX_DEPTH=64` 防自环洋葱管线 |
| **422** | [统一指令系统与多语言国际化（i18n）](./runtime/422-commands-and-i18n.md) | `@elysia-ai/runtime` | `ctx.commands` & `ctx.i18n`：Zod 参数解析、子指令树、自动帮助生成、与 `MessageElement` 同层渲染的本地化模板 |
| **423** | [两层动态权限引擎与多 Bot 频道路由](./runtime/423-permissions-and-routing.md) | `@elysia-ai/runtime` | `ctx.permissions` & 路由模块：`users.level` + `permission_policies` 细粒度策略、`channelRouting` 替代粗暴 `assignee` |
| **424** | [独立 Filter AST 词法语法与求值引擎](./runtime/424-filter-engine.md) | `@elysia-ai/runtime` | `ctx.filters`：强校验 Filter AST 解析、编译缓存、无数量上限的 `channel_rules` 层叠求值与可视化双向投影 |
| **425** | [跨平台统一身份与持久化定时调度器](./runtime/425-identity-and-scheduler.md) | `@elysia-ai/runtime` | `ctx.identity` & `ctx.scheduler`：自然人 `users` ↔ 多平台 `identities` 归并、时区感知的 Cron/一次性任务防重调度 |

### 1.4 `agent/` — L3 纯智能体内核与 L4 原生融合域（5 份）

| 编号 | 模块规范文档 | 对应源码包 | 一句话职责 |
|---|---|---|---|
| **431** | [10 态 TurnPhase 状态机与统一 LLM 网关](./agent/431-agent-loop-and-llm.md) | `@elysia-ai/agent` | `ctx.agent` & `ctx.llm`：10 态 `TurnPhase` 循环、Durable Inbox、流内提前工具准入与提供商中立的统一模型流式网关 |
| **432** | [Event-Sourced 会话日志、三级压缩与四维记忆](./agent/432-session-log-and-memory.md) | `@elysia-ai/agent` | `ctx.agent` 存储与记忆层：`agent_events` Append-Only 日志、崩溃恢复、`replace` 三级压缩、大输出 Spill 与四维分层记忆 |
| **433** | [五闸工具管道、单调守卫、审批与执行沙箱](./agent/433-tools-security-and-sandbox.md) | `@elysia-ai/agent` | 工具注册表与 G1–G5 五闸管道、`guard` 单调否决不可翻案、CAS 跨端审批工单与受控沙箱执行边界 |
| **434** | [Skill 技能体系、MCP 协议集成与子代理编排](./agent/434-skills-mcp-and-subagents.md) | `@elysia-ai/agent` | `skills/*/SKILL.md` 动态挂载、MCP Server 托管与能力投影、隔离作用域与独立预算的子代理（Subagent）派生 |
| **435** | [Bot × Agent 原生融合中枢](./agent/435-bot-agent-fusion.md) | `@elysia-ai/bot-agent` | `ctx.fusion`：群聊 Ambient Buffer、防抖合批、Per-Channel 单向排队秩、Command↔Tool 双向桥、`StreamHub` 扇出与跨端审批 |

### 1.5 `webui/` — L5 常驻控制平面域（2 份）

| 编号 | 模块规范文档 | 对应源码包 | 一句话职责 |
|---|---|---|---|
| **441** | [常驻控制平面、Hono/WS 网关与本地鉴权 RPC](./webui/441-control-plane-and-rpc.md) | `@elysia-ai/webui` | `ctx.webui`：零硬依赖 DB 的常驻塔台、`data/webui-auth.json` 鉴权、`lastSeq` 断线补洞、配置写回与只读降级数据视图 |
| **442** | [React 19 工作台前端、SlotCore 与 MCP Apps 沙箱](./webui/442-frontend-and-extensions.md) | `@elysia-ai/webui-client` | React 19 + Vite 7 工作台、Zod 动态表单、可视化 Filter 编辑器、轻量 `SlotCore` 与受限 `iframe` MCP Apps 承载 |

### 1.6 `ops/` — L6 命令行、守护进程与可观测性域（1 份）

| 编号 | 模块规范文档 | 对应源码包 | 一句话职责 |
|---|---|---|---|
| **451** | [CLI 入口、双进程轻量守护与企业级可观测性](./ops/451-cli-daemon-and-observability.md) | `@elysia-ai/cli` | `elysia` 唯一 CLI、Supervisor 守护进程（退出码 `51` 无缝重启与崩溃熔断）、诊断包导出与 OpenTelemetry 链路追踪 |

> **说明**：L1 数据库存储引擎 `@elysia-ai/database`（`ctx.db`）的完整表结构与迁移引擎规范已独立沉淀于数据层专章，请直接查阅 [数据库表结构全量 DDL](../30-data/30-database-schema.md) 与 [四分存储模型、迁移与一致性策略](../30-data/31-storage-and-migrations.md)。

---

## 二、全景映射矩阵（核心包 × 服务键 × 写入表 × 所属模块页）

本表完整覆盖全仓 **4 个 Cordis 底座服务 + 15 个核心业务服务 = 19 个服务键**，以及 **全部 12 张核心数据库表的唯一写入属主（Single-Writer Ownership）**，确保零遗漏、零越权。

### 2.1 Cordis 内置底座服务（4 个，均由 `@elysia-ai/kernel` 统一重导出）

| 服务键 | 所属包 | 写入表 / 文件载体 | 核心职责 | 所属模块页 |
|---|---|---|---|---|
| `ctx.events` | `@elysia-ai/kernel`（封装 `cordis`） | 无（纯内存事件总线） | 精确字符串事件总线与五种派发模式（`emit` / `parallel` / `serial` / `bail` / `waterfall`），严禁通配符 | [401](./kernel/401-kernel-and-cordis.md)、[21-events](../20-conventions/21-events-and-pipeline.md) |
| `ctx.logger` | `@elysia-ai/kernel`（封装 `cordis` + Pino） | 内存 1000 条环形缓冲 + `data/logs/*.ndjson` | 分域结构化日志、Fiber 来源归因、字段名 + 明文值双保险密钥脱敏 | [401](./kernel/401-kernel-and-cordis.md)、[23-errors](../20-conventions/23-errors-logging-and-style.md) |
| `ctx.reflect` | `@elysia-ai/kernel`（封装 `cordis`） | 无（纯内存服务表） | 服务注册、严格/宽松探测 `ctx.get(k, true)`、`isolate` 隔离域与调用方追踪器 | [401](./kernel/401-kernel-and-cordis.md)、[20-plugin-api](../20-conventions/20-plugin-and-service-api.md) |
| `ctx.registry` | `@elysia-ai/kernel`（封装 `cordis`） | 无（纯内存 Fiber 树） | 插件 Fiber 树拓扑调度、依赖序销毁、`epoch` 版本化与 `inertia` 并发收敛 | [401](./kernel/401-kernel-and-cordis.md)、[13-lifecycle](../10-architecture/13-lifecycle.md) |

### 2.2 Elysia-AI 核心业务服务（15 个）与 12 张核心表归属总表

| # | 层级 | 核心包 | 服务键 | 唯一写入的数据库表（共 12 张） | 非 DB 专属写入载体 | 所属模块页 |
|---|---|---|---|---|---|---|
| 1 | L0 | `@elysia-ai/kernel` | `ctx.config` | 无（**零 DB 依赖**；发射 `config/reconciled` 交由 `ctx.db` 异步留档） | `elysia.config.json`、`data/secrets.json`、`data/backups/config/*` | [402-config-reconciler.md](./kernel/402-config-reconciler.md) |
| 2 | L0 | `@elysia-ai/kernel` | `ctx.loader` | 无 | 无（托管内存 Fiber 树） | [403-loader-and-dev-hmr.md](./kernel/403-loader-and-dev-hmr.md) |
| 3 | L1 | `@elysia-ai/database` | `ctx.db` | **`schema_migrations`**、**`config_revisions`**（订阅 `config/reconciled` 异步落账） | `data/elysia.db`（WAL）、`data/backups/db/*.db.bak` | [30-database-schema.md](../30-data/30-database-schema.md)、[31-storage-and-migrations.md](../30-data/31-storage-and-migrations.md) |
| 4 | L1 | `@elysia-ai/protocol` | `ctx.protocol` | 无 | 无（托管 Bot 实例与连接） | [411](./protocol/411-protocol-and-elements.md)、[412](./protocol/412-adapter-and-encoder.md)、[413](./protocol/413-onebot-and-adapters.md) |
| 5 | L2 | `@elysia-ai/runtime` | `ctx.runtime` | **`channels`** | 无 | [421](./runtime/421-pipeline-and-session.md)、[423](./runtime/423-permissions-and-routing.md) |
| 6 | L2 | `@elysia-ai/runtime` | `ctx.commands` | 无 | 无（纯内存指令前缀树） | [422-commands-and-i18n.md](./runtime/422-commands-and-i18n.md) |
| 7 | L2 | `@elysia-ai/runtime` | `ctx.permissions` | **`permission_policies`** | 无（带分片 LRU 缓存） | [423-permissions-and-routing.md](./runtime/423-permissions-and-routing.md) |
| 8 | L2 | `@elysia-ai/runtime` | `ctx.filters` | **`channel_rules`** | 无（带编译后 AST 缓存） | [424-filter-engine.md](./runtime/424-filter-engine.md) |
| 9 | L2 | `@elysia-ai/runtime` | `ctx.identity` | **`users`**、**`identities`**、**`identity_rebind_failures`** | 无（带 LRU 映射缓存） | [425-identity-and-scheduler.md](./runtime/425-identity-and-scheduler.md) |
| 10 | L2 | `@elysia-ai/runtime` | `ctx.i18n` | 无 | 无（语言包注册表） | [422-commands-and-i18n.md](./runtime/422-commands-and-i18n.md) |
| 11 | L2 | `@elysia-ai/runtime` | `ctx.scheduler` | **`scheduled_jobs`** | 无 | [425-identity-and-scheduler.md](./runtime/425-identity-and-scheduler.md) |
| 12 | L3 | `@elysia-ai/agent` | `ctx.llm` | 无 | 无（模型 Provider 注册表） | [431-agent-loop-and-llm.md](./agent/431-agent-loop-and-llm.md) |
| 13 | L3 | `@elysia-ai/agent` | `ctx.agent` | **`agent_sessions`**、**`agent_events`**、**`agent_approvals`** | `data/spills/*`、`data/exports/*`（长期记忆表 `memory__*` 由 `Elysia-Plugins` 的 `ctx.memory` 独占管理） | [431](./agent/431-agent-loop-and-llm.md)、[432](./agent/432-session-log-and-memory.md)、[433](./agent/433-tools-security-and-sandbox.md)、[434](./agent/434-skills-mcp-and-subagents.md) |
| 14 | L4 | `@elysia-ai/bot-agent` | `ctx.fusion` | 无（只读或调用 `ctx.agent` / `ctx.runtime` API） | 纯内存 Ambient Buffer 与 StreamHub | [435-bot-agent-fusion.md](./agent/435-bot-agent-fusion.md) |
| 15 | L5 | `@elysia-ai/webui` | `ctx.webui` | 无（**严禁硬依赖 `ctx.db`**；仅经 `ctx.get('db', true)` 可选只读浏览） | `data/webui-auth.json` | [441](./webui/441-control-plane-and-rpc.md)、[442](./webui/442-frontend-and-extensions.md) |

> **核对清单**：
> - **15 个业务服务键**：`config`、`loader`、`db`、`protocol`、`runtime`、`commands`、`permissions`、`filters`、`identity`、`i18n`、`scheduler`、`llm`、`agent`、`fusion`、`webui`（全部到位，无别名分裂）。
> - **12 张核心表**：`schema_migrations`（1）、`config_revisions`（2）、`users`（3）、`identities`（4）、`identity_rebind_failures`（5）、`channels`（6）、`channel_rules`（7）、`permission_policies`（8）、`scheduled_jobs`（9）、`agent_sessions`（10）、`agent_events`（11）、`agent_approvals`（12）（每张表严格对应单一写入属主；长期记忆表 `memory__entries` / `memory__extraction_cursors` 归属 `Elysia-Plugins/@elysia-ai/plugin-memory`）。

---

## 三、核心跨模块类型唯一归属表（Single Type Ownership）

为防止多包各自拷贝定义导致结构漂移、类型不兼容或破坏 DAG 无环红线，全仓所有跨模块共享类型**必须且只能由下表指定的唯一源包导出**；消费方只能按 DAG 方向使用 `import type` 引入，严禁复制定义或反向导入。

| 核心类型 / 常量对象 | 唯一导出包（及子入口） | 语义简介 | 主要消费包 | 详细定义页 |
|---|---|---|---|---|
| `Context`、`Service`、`Fiber`、`FiberStatus`、`definePlugin` | `@elysia-ai/kernel` | Cordis v4 隔离外观、可擦除字符串 Fiber 状态与插件定义入口 | 全仓所有包与插件 | [401](./kernel/401-kernel-and-cordis.md) |
| `ElysiaError`、`SessionUserError`、`ErrorDomain` | `@elysia-ai/kernel` | 统一错误基类、面向聊天用户的预期错误与 9 域错误枚举常量 | 全仓所有包与插件 | [401](./kernel/401-kernel-and-cordis.md)、[23-errors](../20-conventions/23-errors-logging-and-style.md) |
| `Brand<T, Name>`、`FiberId`、`SessionId`、`TurnId`、`AccountId`、`ChannelId`、`UserId` | `@elysia-ai/kernel` | 零运行时开销的 Branded ID 原语，防止跨领域字符串 ID 串参 | 全仓所有包 | [401](./kernel/401-kernel-and-cordis.md)、[23-errors](../20-conventions/23-errors-logging-and-style.md) |
| `ScopePath`、`Disposable`、`AsyncDisposableFn`、`PageQuery`、`PageResult` | `@elysia-ai/kernel` | 四层作用域路径坐标、统一释放函数与游标分页标准契约 | 全仓所有包与插件 | [401](./kernel/401-kernel-and-cordis.md)、[20-plugin-api](../20-conventions/20-plugin-and-service-api.md) |
| `ElysiaRootConfig`、`ConfigEntry`、`HotReloadLevel`、`ConfigValidationIssue`、`StaleWriteError`、`ConfigReconciledEvent` | `@elysia-ai/kernel` | 8 键根配置模型、L0/L1/L2 热更级别、行列错误载体与权威配置协调事件 | `database`、`webui`、`cli` 及各核心服务 | [402](./kernel/402-config-reconciler.md) |
| `PluginStatusChangedEvent`、`EntryRuntimeRecord`、`ElysiaPluginManifest`、`PluginKind` | `@elysia-ai/kernel` | 插件条目运行快照、聚合状态变更事件与 `package.json#elysia` 清单契约 | `webui`、`cli`、插件生态 | [403](./kernel/403-loader-and-dev-hmr.md)、[20-plugin-api](../20-conventions/20-plugin-and-service-api.md) |
| `DatabaseSchema`、`DbDialect`、`MigrationDefinition`、`CacheInvalidationBus`、`getDialectColumnTypes` | `@elysia-ai/database` | 12 张核心表的 Kysely 强类型表定义、迁移接口、方言列类型映射与单/多实例失效总线 | `runtime`、`agent`、`webui`（仅类型/只读） | [30-database-schema.md](../30-data/30-database-schema.md) |
| `InboundMessageEvent`、`InteractionEvent`、`BotStatusEvent`、`RequestEvent` | `@elysia-ai/protocol` | 协议层原始不可变入站 DTO（**不焊 `[Context.filter]`**） | `runtime`、`bot-agent`、适配器插件 | [411](./protocol/411-protocol-and-elements.md) |
| `ChannelTarget`、`BotCapabilities` | `@elysia-ai/protocol` | **持久可序列化**的频道投递地址值对象与平台能力画像（跨 Turn/跨重启安全） | `runtime`、`bot-agent`、适配器插件（注：`agent` 内仅存不透明路由 JSON，不 import `protocol`） | [411](./protocol/411-protocol-and-elements.md) |
| `Element`（`MessageElement`）、`h`、`UniversalUser`、`UniversalChannel`、`Adapter`、`Bot` | `@elysia-ai/protocol` | 跨平台富消息元素 AST 与构造器、通用实体与适配器/Bot 基类 | `runtime`、`bot-agent`、适配器插件 | [411](./protocol/411-protocol-and-elements.md)、[412](./protocol/412-adapter-and-encoder.md) |
| `InboundSession`、`MiddlewareFn`、`MiddlewareOrder`、`HANDLED` | `@elysia-ai/runtime` | 毫秒级**瞬时入站会话**（已焊 `[Context.filter]`）与洋葱中间件契约 | `bot-agent`、业务插件 | [421](./runtime/421-pipeline-and-session.md) |
| `Principal`、`PermissionDecision`、`ChannelRoutingMode` | `@elysia-ai/runtime` | 解析后的统一自然人身份主体（含 `userId`、`level`、`flags`、`identities`）与权限/路由判定（`ChannelRoutingMode` 由 `@elysia-ai/runtime` 权威导出，`@elysia-ai/database` 仅存等价字符串列类型约束，不产生反向依赖） | `bot-agent`、业务插件 | [423](./runtime/423-permissions-and-routing.md)、[425](./runtime/425-identity-and-scheduler.md) |
| `CommandSpec`、`CommandContext`、`I18nDictionary` | `@elysia-ai/runtime` | 统一指令声明（含 `exposeAsTool` 元数据）与国际化词典类型 | `bot-agent`、业务插件 | [422](./runtime/422-commands-and-i18n.md) |
| `FilterNode`（含别名 `FilterAst`）、`CompiledFilter`、`ChannelRuleRecord` | `@elysia-ai/runtime` | 独立 Filter AST 布尔节点联合类型、编译后求值器与频道规则结构 | `bot-agent`、`webui`、业务插件（严守红线 2：L0 `kernel` 禁引 L2，如需软调用仅走 duck-typed 内部接口） | [424](./runtime/424-filter-engine.md) |
| `PersistentJobInput`、`MisfirePolicy`、`ScheduledJobRecord` | `@elysia-ai/runtime` | 持久化定时任务输入/记录定义与错过触发（misfire）收敛策略 | `bot-agent`、业务插件 | [425](./runtime/425-identity-and-scheduler.md) |
| `AgentSession`、`AgentEvent`、`AgentEventRecord`、`EventSurface`、`TurnPhase` | `@elysia-ai/agent` | Event-Sourced 会话头、不可变事件载荷、10 态 `TurnPhase` 状态机与 `append/replace/ephemeral` 投影面 | `bot-agent`、`webui`、`cli` | [431](./agent/431-agent-loop-and-llm.md)、[432](./agent/432-session-log-and-memory.md) |
| `LlmProvider`、`LlmStreamRequest`、`LlmStreamChunk`、`ContentBlock` | `@elysia-ai/agent` | 提供商中立的大模型流式请求、统一内容块词汇与 Token 用量计量 | `llm-openai`、`llm-anthropic`、`bot-agent` | [431](./agent/431-agent-loop-and-llm.md) |
| `ToolEntry`、`ToolExecutionContext`、`ToolGuardAction`、`ToolExecutionResult` | `@elysia-ai/agent` | Agent 工具注册契约、五闸管道上下文与单调守卫动作（`allow`/`require-approval`/`deny`） | `tools-core`、`bot-agent`、业务插件 | [433](./agent/433-tools-security-and-sandbox.md) |
| `ApprovalRequestEvent`、`ApprovalResolvedEvent`、`AgentMemoryEntry`、`SkillManifest`、`SubagentHandle` | `@elysia-ai/agent` | 跨端审批事件、四维长期记忆条目、Skill 清单与子代理控制句柄 | `bot-agent`、`webui`、工具/Skill 插件 | [432](./agent/432-session-log-and-memory.md)、[433](./agent/433-tools-security-and-sandbox.md)、[434](./agent/434-skills-mcp-and-subagents.md) |
| `ChannelFusionProfile`、`AmbientSlice`、`StreamFrame`、`StreamSink` | `@elysia-ai/bot-agent` | 群聊旁听切片、多端流式扇出帧与融合频道策略 | `webui`、`cli`、业务插件 | [435](./agent/435-bot-agent-fusion.md) |
| `RpcMethodSpec`、`UiSlotSpec`、`McpAppSpec`、`WsEnvelope` | `@elysia-ai/webui/contracts` | 控制平面纯类型前后端通信协议（供浏览器安全导入，零 Node 运行时依赖） | `@elysia-ai/webui`、`@elysia-ai/webui-client`、带 UI 扩展插件 | [441](./webui/441-control-plane-and-rpc.md)、[442](./webui/442-frontend-and-extensions.md) |

### 跨包类型使用三条铁律

1. **红线 4 特别注意（`agent` 绝不导入 `protocol` / `runtime`）**：`AgentSession` 持久化外部投递路由时，在 `@elysia-ai/agent` 内使用结构化中性值对象 `DeliveryRoute`（如 `{ platform: string; botId: string; channelId: string; threadId?: string }`），由上层 `@elysia-ai/bot-agent` 与 `@elysia-ai/protocol` 的 `ChannelTarget` 做零拷贝双向适配，绝不打破纯 Agent 内核去平台化红线。
2. **前后端类型零服务端泄漏**：`@elysia-ai/webui-client` 只能从 `@elysia-ai/webui/contracts` 导入纯类型 DTO（配合 `verbatimModuleSyntax: true` 的 `import type`），严禁导入任何含 Node API 或 Cordis 运行时代码的主入口。
3. **全局统一导出校验**：CI 门禁 `scripts/check-arch.mjs` 静态扫描跨包 `import` / `import type` 拓扑环与深层私有路径导入，确保此归属表与代码仓库 100% 一致。

---

## 四、延伸阅读：L6 官方垂直插件套件

本目录（`docs/40-modules/`）的 **19 份子模块分页**专指 Elysia-AI 的 **L0–L5 核心架构**（及 `451` 标准 CLI 运维入口），旨在保持核心底座规范的边界清晰与低熵。基于 L0–L5 统一底座构建的大型 L6 垂直领域官方插件套件均独立成章沉淀于专属目录，按需查阅、按需启用，绝不反向侵入核心包：

- **B 站直播 Vtuber 官方插件套件（`docs/60-vtuber-plugins/`）**：详见总览 60-vtuber-suite-overview.md (`Elysia-Vtuber/docs/60-vtuber-plugins/60-vtuber-suite-overview.md`)——包含 `adapter-bililive`、`plugin-audio`、`plugin-live2d`、`plugin-jukebox`、`plugin-tts`、`plugin-live-studio` 6 个零侵入 L6 官方插件、11 张双下划线物理隔离插件表，以及 1 个无状态 C++20 原生音频执行器（`native/audio-executor`，Live2D 采用跨平台 WebGL2 渲染）。

---

## 关联文档

- 架构全景与六层边界：[10-system-architecture.md](../10-architecture/10-system-architecture.md)、[12-repo-and-file-structure.md](../10-architecture/12-repo-and-file-structure.md)
- 全链路生命周期：[13-lifecycle.md](../10-architecture/13-lifecycle.md)
- 强制工程契约：[20-plugin-and-service-api.md](../20-conventions/20-plugin-and-service-api.md)、[21-events-and-pipeline.md](../20-conventions/21-events-and-pipeline.md)、[22-config-and-secrets.md](../20-conventions/22-config-and-secrets.md)、[23-errors-logging-and-style.md](../20-conventions/23-errors-logging-and-style.md)
- 数据库与存储：[30-database-schema.md](../30-data/30-database-schema.md)、[31-storage-and-migrations.md](../30-data/31-storage-and-migrations.md)
- L6 官方垂直插件套件（B 站直播 Vtuber）：60-vtuber-suite-overview.md (`Elysia-Vtuber/docs/60-vtuber-plugins/60-vtuber-suite-overview.md`)
