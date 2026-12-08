# 12 · Monorepo 仓库结构、文件树与依赖规则（Repo & Dependency Boundaries）

> **一句话总结**：Elysia-AI 采用**克制而清晰的 pnpm 10 Monorepo**（8 个核心包 + 首批 4 个官方插件 + 2 个应用），用物理目录划分边界、用 `package.json` `exports` 封死私有路径、用 **6 条 CI 强制依赖红线**确保架构在长期迭代中永不腐化。
>
> **生活化类比**：如果把代码仓库比作一座现代化精装大楼，**目录结构就是承重墙与功能分区图，依赖红线就是建筑消防规范**——水电井（`kernel`）、地下管网（`database`/`protocol`）、业务楼层（`runtime`/`agent`/`bot-agent`）和顶楼独立塔台（`webui`）各归其位；谁也不能私自敲墙打洞接飞线（跨包引用内部文件或反向循环依赖），消防验收脚本（CI 门禁）每天巡检，发现违建当场拒收 PR。

---

## 1. 完整 Monorepo 目录树

整个仓库划分为 `packages/`（8 个核心包）、`plugins/`（官方插件）、`apps/`（2 个用户应用）、`patches/`（底座最小补丁）、`scripts/`（工程与架构门禁）与 `docs/`（设计文档）六大顶层目录。

```text
Elysia-AI/
├── package.json                          # 根工作区配置 (private, type: module, pnpm@10, node>=24.9)
├── pnpm-workspace.yaml                   # workspaces: packages/*, plugins/*, apps/* + patchedDependencies
├── tsconfig.base.json                    # 共享 TS 5.9 基线 (NodeNext, erasableSyntaxOnly: true)
├── biome.json                            # 格式化与基础静态规范
├── eslint.config.mjs                     # 跨包依赖红线与禁用语法规则
├── patches/
│   └── cordis@4.0.0-rc.12.patch          # 最小化 V6 Fiber 并发加固与只读诊断导出补丁
├── scripts/
│   ├── check-arch.mjs                    # 6 条依赖红线 + 无环图 + 禁 enum/装饰器静态门禁
│   └── docs-check.mjs                    # 全仓文档相对链接与术语契约巡检
├── docs/                                 # 完整架构、契约、数据与模块设计文档
│
├── packages/                             # ═══ 8 个核心包 (严格 L0 → L5 分层) ═══
│   ├── kernel/                           # L0 · @elysia-ai/kernel（全仓唯一 import 'cordis' 的包）
│   │   ├── package.json
│   │   └── src/
│   │       ├── index.ts                  # 公开出口：Context / Service / definePlugin / Fiber 工具
│   │       ├── cordis-facade.ts          # Cordis v4 隔离外观、shuttingDown 门闩、有序 effect 助手
│   │       ├── scope.ts                  # 四层业务作用域树 (Deployment/Bot/Channel/Session)
│   │       ├── config/
│   │       │   ├── service.ts            # ctx.config：JSONC 解析、行列定位、L0/L1/L2 热更新分流
│   │       │   ├── secrets.ts            # 密钥引用 (${secret:...}) 解析与日志脱敏器
│   │       │   └── writer.ts             # jsonc-parser 无损局部编辑 + 原子写 (.tmp + rename)
│   │       ├── loader/
│   │       │   ├── service.ts            # ctx.loader：配置 entries ↔ Fiber 树双向协调
│   │       │   └── diagnostics.ts        # Fiber 状态快照、缺失依赖审计与诊断报告
│   │       └── logging/
│   │           ├── pino-exporter.ts      # Pino 薄封装挂接 Cordis LoggerService + 脱敏
│   │           └── otel-bridge.ts        # 可选 OpenTelemetry Trace/Span 导出桥
│   │
│   ├── database/                         # L1 · @elysia-ai/database
│   │   ├── package.json
│   │   └── src/
│   │       ├── index.ts                  # 公开出口：DatabaseService / Kysely Schema 类型 / 迁移 API
│   │       ├── service.ts                # ctx.db：连接池管理、事务助手、config_revisions 监听落盘
│   │       ├── schema.ts                 # 12 张核心表的 Kysely 强类型定义 (DatabaseSchema)
│   │       ├── dialects/
│   │       │   ├── sqlite.ts             # better-sqlite3 驱动 (WAL / busy_timeout / foreign_keys)
│   │       │   └── postgres.ts           # pg 驱动适配 (可选生产级驱动)
│   │       └── migrations/
│   │           ├── runner.ts             # 显式版本迁移引擎 (schema_migrations 表读写与校验)
│   │           └── 0001_init_core.ts     # 12 张核心表初始 DDL 迁移脚本
│   │
│   ├── protocol/                         # L1 · @elysia-ai/protocol
│   │   ├── package.json                  # 含 "./satori" 独立子入口导出
│   │   └── src/
│   │       ├── index.ts                  # 公开出口：ProtocolService / Adapter / Bot / Element / Target
│   │       ├── service.ts                # ctx.protocol：Bot 注册表、Adapter 托管、统一 send()
│   │       ├── elements.ts               # 标准消息元素 AST (Text/At/Image/File/Quote/Card/Button...)
│   │       ├── events.ts                 # 标准入站事件 (InboundMessageEvent / InteractionEvent / Notice...)
│   │       ├── target.ts                 # 持久可序列化 ChannelTarget 与平台能力画像 (BotCapabilities)
│   │       ├── adapter.ts                # Adapter / Bot 抽象基类、断线重连与限流器
│   │       └── satori/                   # Satori 联邦协议内置可开关子入口 (Client + Server)
│   │           ├── index.ts
│   │           ├── client.ts             # Satori 客户端适配器 (接入外部 Satori 端点)
│   │           └── server.ts             # Satori 服务端暴露 (将本地 Bot 联邦对外提供)
│   │
│   ├── runtime/                          # L2 · @elysia-ai/runtime（零 Agent/LLM 依赖）
│   │   ├── package.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── runtime/
│   │       │   ├── service.ts            # ctx.runtime：入站总线、author.isSelf 策略、频道路由、中间件队列
│   │       │   └── session.ts            # 瞬时 InboundSession 构造与生命周期释放
│   │       ├── commands/
│   │       │   ├── service.ts            # ctx.commands：Zod 参数解析、指令树、帮助生成、exposeAsTool 元数据
│   │       │   └── tokenizer.ts          # 命令行词法解析器 (引号/标志/残余参数)
│   │       ├── permissions/
│   │       │   └── service.ts            # ctx.permissions：可扩展角色/规则权限图 (读写 permission_policies)
│   │       ├── filters/
│   │       │   ├── service.ts            # ctx.filters：强校验 AST 过滤器 (读写 channel_rules，拒绝静默失效)
│   │       │   └── ast.ts                # 过滤器 AST Schema、编译求值与双向 JSON 投影
│   │       ├── identity/
│   │       │   └── service.ts            # ctx.identity：跨平台用户归并 (读写 users / identities)
│   │       ├── i18n/
│   │       │   └── service.ts            # ctx.i18n：多语言模板与 MessageElement 同层插值
│   │       └── scheduler/
│   │           └── service.ts            # ctx.scheduler：持久化 cron/一次性任务调度 (读写 scheduled_jobs)
│   │
│   ├── agent/                            # L3 · @elysia-ai/agent（纯 Agent 内核，零平台/协议依赖）
│   │   ├── package.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── llm/
│   │       │   ├── service.ts            # ctx.llm：模型提供商注册表、流式拦截瀑布、Token 计量
│   │       │   └── types.ts              # 统一 ContentBlock 消息词汇与流帧协议
│   │       ├── session/
│   │       │   ├── store.ts              # Event-Sourced 存储 (读写 agent_sessions / agent_events)
│   │       │   ├── projection.ts         # 日志 → 模型请求投影 (Model-visible means logged)
│   │       │   └── recovery.ts           # 崩溃恢复 (悬空 tool.call 补 TOOL_OUTCOME_UNKNOWN)
│   │       ├── loop/
│   │       │   ├── service.ts            # ctx.agent：会话工厂、Durable Inbox 写入与并发控制
│   │       │   └── turn-machine.ts       # 8 相位 Turn 状态机 + 流内提前工具准入
│   │       ├── tools/
│   │       │   ├── registry.ts           # Zod 工具注册表、JSON Schema 投影与作用域裁剪
│   │       │   ├── pipeline.ts           # 工具五闸管道 (pre-execute/guard/execute/render/post-execute)
│   │       │   └── approvals.ts          # 异步人工审批与 fail-closed 超时 (读写 agent_approvals)
│   │       ├── memory/
│   │       │   ├── service.ts            # 长期记忆抽取/检索 (读写 agent_memories)
│   │       │   └── compaction.ts         # 上下文多级压缩与大输出落盘 spill (data/spills/)
│   │       └── prompt/
│   │           └── composer.ts           # 分段有序系统提示词组装器 + Skill 目录加载
│   │
│   ├── bot-agent/                        # L4 · @elysia-ai/bot-agent（原生融合层）
│   │   ├── package.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── service.ts                # ctx.fusion：融合中枢、四层作用域策略汇总与唤醒路由
│   │       ├── ambient-buffer.ts         # 群聊内存环形旁听缓冲 + 防抖合批窗口
│   │       ├── turn-queue.ts             # Per-ChannelTarget 单向排队秩状态机
│   │       ├── bridge.ts                 # Command ↔ Tool 双向投影与用户身份权限透传
│   │       ├── stream-hub.ts             # 单源多端 StreamHub 扇出 (WebUI / 高能力 IM / 传统 IM 分片)
│   │       └── approval-router.ts        # 跨端审批分发、交互卡片渲染与 CAS 同步撤回
│   │
│   ├── webui/                            # L5 · @elysia-ai/webui（常驻控制平面，严禁硬依赖 db）
│   │   ├── package.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── service.ts                # ctx.webui：Hono HTTP 宿主、静态托管、Slot 注册表
│   │       ├── auth.ts                   # 本地独立鉴权 (读写 data/webui-auth.json)
│   │       ├── ws-gateway.ts             # ws 双向通道、lastSeq 补洞、日志环形缓冲与 StreamHub 转发
│   │       └── routes/
│   │           ├── diagnostics.ts        # 健康检查、Fiber 树状态、启动错误与日志 API
│   │           ├── config.ts             # Zod JSON Schema 导出、JSONC 校验预演与热更新提交
│   │           ├── approvals.ts          # 跨端审批操作端点
│   │           └── data-explorer.ts      # 可选只读数据视图 (经 ctx.get('db', true) 降级访问)
│   │
│   └── webui-client/                     # L5 · @elysia-ai/webui-client（纯前端 SPA）
│       ├── package.json
│       ├── vite.config.ts
│       └── src/
│           ├── main.tsx                  # React 19 入口
│           ├── lib/                      # TanStack Query、Zustand Store、WS 断线续传客户端
│           ├── slots/                    # 轻量自研 SlotCore 注册表与渲染锚点
│           ├── components/               # Radix/Base UI 封装、Zod 动态表单、可视化过滤器编辑器、MCP 沙箱 iframe
│           └── pages/                    # Dashboard / Chat & Stream / Plugins & Config / Filters / Approvals / Logs
│
├── plugins/                              # ═══ L6 · 官方插件 ═══
│   ├── adapter-onebot/                   # @elysia-ai/adapter-onebot（首批：OneBot v11/v12 协议适配）
│   ├── llm-anthropic/                    # @elysia-ai/llm-anthropic（首批：Anthropic Messages 协议）
│   ├── llm-openai/                       # @elysia-ai/llm-openai（首批：OpenAI Responses / Chat 兼容网关）
│   ├── tools-core/                       # @elysia-ai/tools-core（首批：基础安全工具集：时间/网页/记忆/定时等）
│   ├── adapter-bililive/                 # @elysia-ai/adapter-bililive（B 站直播三模适配器 + 场次/流水）
│   ├── plugin-audio/                     # @elysia-ai/plugin-audio（双总线音频混音器 + 30Hz 电平）
│   ├── plugin-live2d/                    # @elysia-ai/plugin-live2d（Live2D 模型渲染、表情动作与口型同步）
│   ├── plugin-jukebox/                   # @elysia-ai/plugin-jukebox（6 音源点歌台、歌单、历史与黑名单）
│   ├── plugin-tts/                       # @elysia-ai/plugin-tts（多通道 HTTP/流式语音合成）
│   ├── plugin-live-studio/               # @elysia-ai/plugin-live-studio（即时规则、攒批认知、OBS 叠加层与导播台）
│   └── (后续扩展规划)                     # adapter-telegram / adapter-discord / adapter-lark / adapter-satori 轻量包装
│
├── native/                               # ═══ 可选 C++20 跨平台原生执行器（仅直播音频/Live2D 插件使用） ═══
│   ├── common/                           # 共享 WS JSON-RPC 2.0、NativeWindow、miniaudio 与文本渲染抽象
│   ├── audio-executor/                   # elysia-audio-executor（无窗口双总线播放器，默认 :19277）
│   └── live2d-executor/                  # elysia-live2d-executor（Cubism SDK 透明渲染窗口，默认 :19276）
│
└── apps/                                 # ═══ L6 · 用户应用 ═══
    ├── cli/                              # @elysia-ai/cli（唯一 CLI 入口 + 双进程轻量守护，处理退出码 51）
    │   ├── package.json
    │   └── src/
    │       ├── bin.ts                    # elysia start / init / doctor / migrate / config validate
    │       ├── supervisor.ts             # 轻量双进程守护 (监控子进程、处理 L2 重启码 51 与崩溃退避)
    │       └── bootstrap.ts              # Worker 进程五阶段冷启动编排 (P0 → P4) 与优雅关机
    └── starter/                          # @elysia-ai/starter（开箱即用零代码模板项目）
        ├── package.json
        ├── elysia.config.json            # 带详细中文注释的开箱 JSONC 配置模板
        └── skills/                       # 示例 Agent Skill 目录 (SKILL.md)
```

---

## 2. 核心包、官方插件与应用职责速查表

全仓初始包含 **8 个核心包 + 4 个首批官方插件（合计 12 个可发布核心/插件包）+ 2 个应用**，命名与职责单一真相如下：

| 分类 | 目录 | npm 包名 | 层级 | 核心职责与对外服务 |
|---|---|---|---|---|
| **核心包 (1/8)** | `packages/kernel` | `@elysia-ai/kernel` | L0 | Cordis v4 隔离外观、JSONC/Zod 配置管线（`ctx.config`）、声明式插件树加载器（`ctx.loader`）、Pino 日志桥与四层作用域原语 |
| **核心包 (2/8)** | `packages/database` | `@elysia-ai/database` | L1 | Kysely 类型安全数据库连接（`ctx.db`）、SQLite 默认 / PG 可选驱动、12 张表显式迁移引擎与 `config_revisions` 历史留档 |
| **核心包 (3/8)** | `packages/protocol` | `@elysia-ai/protocol` | L1 | 跨平台消息元素/入站事件/持久 `ChannelTarget` 标准、Bot 托管（`ctx.protocol`）及内置可开关 Satori 联邦子入口 |
| **核心包 (4/8)** | `packages/runtime` | `@elysia-ai/runtime` | L2 | 传统 Bot 确定性运行时：`ctx.runtime`、`ctx.commands`、`ctx.permissions`、`ctx.filters`、`ctx.identity`、`ctx.i18n`、`ctx.scheduler` |
| **核心包 (5/8)** | `packages/agent` | `@elysia-ai/agent` | L3 | 无平台依赖的纯 Agent 内核：`ctx.llm`、`ctx.agent`（Event-Sourced 日志、8 相位 Turn 状态机、五闸工具管道、审批、记忆与压缩） |
| **核心包 (6/8)** | `packages/bot-agent` | `@elysia-ai/bot-agent` | L4 | Bot × Agent 原生融合层（`ctx.fusion`）：旁听缓冲、防抖合批、单向排队秩、Command↔Tool 双向桥、StreamHub 扇出、跨端审批 |
| **核心包 (7/8)** | `packages/webui` | `@elysia-ai/webui` | L5 | 独立常驻控制平面后端（`ctx.webui`）：Hono + `ws` 网关、本地 `webui-auth.json` 鉴权、诊断与配置写回、可选只读数据视图 |
| **核心包 (8/8)** | `packages/webui-client` | `@elysia-ai/webui-client` | L5 | React 19 + Vite 7 现代工作台 SPA：动态配置表单、可视化过滤器、实时流式聊天/审批视图、轻量 `SlotCore` 与 MCP 沙箱 iframe |
| **首批插件 (9/12)** | `plugins/adapter-onebot` | `@elysia-ai/adapter-onebot` | L6 | OneBot v11/v12 协议适配器（反向 WS / 正向 WS / HTTP），面向国内 QQ 生态第一时间开箱可用 |
| **首批插件 (10/12)** | `plugins/llm-anthropic` | `@elysia-ai/llm-anthropic` | L6 | Anthropic Messages 协议模型适配器（支持 Claude 原生及兼容 Anthropic 协议的 DeepSeek 等端点） |
| **首批插件 (11/12)** | `plugins/llm-openai` | `@elysia-ai/llm-openai` | L6 | OpenAI Responses / Chat Completions 协议适配器（覆盖 OpenAI 及广泛 OpenAI-compatible 推理网关） |
| **首批插件 (12/12)** | `plugins/tools-core` | `@elysia-ai/tools-core` | L6 | 首批精选只读/受控基础工具集（时间/计算/Web 抓取/记忆检索/提醒定时等，严格走工具五闸管道） |
| **应用 (1/2)** | `apps/cli` | `@elysia-ai/cli` | L6 | 全仓唯一可执行入口（`elysia` 命令）与双进程轻量守护进程，编排 P0→P4 冷启动、退出码 51 重启与优雅关机 |
| **应用 (2/2)** | `apps/starter` | `@elysia-ai/starter` | L6 | 开箱即用零代码模板工程，内置带注释 `elysia.config.json` 与示例 `skills/`，3 分钟启动完整 Bot+Agent |

> **后续官方插件规划**（复用完全相同的 L6 插件契约，不改动 L0~L5 任何核心包）：
> - **多平台 IM 适配器**：`@elysia-ai/adapter-telegram`、`@elysia-ai/adapter-discord`、`@elysia-ai/adapter-lark`；Satori 联邦客户端+服务端核心实现内置于 `@elysia-ai/protocol/satori` 子入口，同时按需提供轻量官方包装插件 `@elysia-ai/adapter-satori` 以便用户在配置条目中按插件方式独立启停。
> - **B 站直播 Vtuber 官方插件套件（6 个可按需拼装的 L6 插件 + `native/` C++ 执行器）**：`@elysia-ai/adapter-bililive`、`@elysia-ai/plugin-audio`、`@elysia-ai/plugin-live2d`、`@elysia-ai/plugin-jukebox`、`@elysia-ai/plugin-tts`、`@elysia-ai/plugin-live-studio`，全部通过 `<plugin>__<table>` 独立迁移与 `ctx.webui` 扩展挂载，详见 [60-vtuber-suite-overview.md](../60-vtuber-plugins/60-vtuber-suite-overview.md)。

---

## 3. 包间依赖矩阵与 6 条硬依赖红线

### 3.1 核心包依赖矩阵（行依赖列）

符号约定：`✅ 允许硬依赖` ｜ `🟡 仅允许可选软查询（不写入 dependencies，通过 ctx.get(name, true) 运行时探测）` ｜ `❌ 严格禁止`

| 依赖方 \ 被依赖方 | `cordis` (npm) | `kernel` | `database` | `protocol` | `runtime` | `agent` | `bot-agent` | `webui` | `webui-client` |
|---|---|---|---|---|---|---|---|---|---|
| **`@elysia-ai/kernel`** | **✅ (唯一允许)** | — | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| **`@elysia-ai/database`** | ❌ | ✅ | — | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| **`@elysia-ai/protocol`** | ❌ | ✅ | ❌ | — | ❌ | ❌ | ❌ | ❌ | ❌ |
| **`@elysia-ai/runtime`** | ❌ | ✅ | ✅ | ✅ | — | ❌ | ❌ | ❌ | ❌ |
| **`@elysia-ai/agent`** | ❌ | ✅ | ✅ | **❌ (红线 4)** | **❌ (红线 4)** | — | ❌ | ❌ | ❌ |
| **`@elysia-ai/bot-agent`** | ❌ | ✅ | 🟡 | ✅ | ✅ | ✅ | — | ❌ | ❌ |
| **`@elysia-ai/webui`** | ❌ | ✅ | **🟡 (红线 3)** | 🟡 | 🟡 | 🟡 | 🟡 | — | ✅ (静态构建产物) |
| **`@elysia-ai/webui-client`** | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ (仅共享纯类型 DTO) | — |
| **`plugins/*`** | ❌ | ✅ | 按需 | 按需 | 按需 | 按需 | 按需 | ❌ | ❌ |
| **`apps/cli`** | ❌ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ (经 webui 托管) |

> **说明**：`webui` 依赖 `webui-client` 仅用于打包静态 SPA 资产；前后端通信 DTO 类型可通过 `@elysia-ai/webui/contracts` 独立纯类型子入口共享，严禁前端把任何 Node 服务端模块打进浏览器 bundle。

### 3.2 六条硬依赖红线（CI 自动化门禁强制拦截）

以下 6 条架构红线由 `eslint.config.mjs` 与 `scripts/check-arch.mjs` 在每次本地 `pnpm check` 和 CI PR 流水线中强制执行，违规直接阻断合并：

| 编号 | 红线名称 | 严格约束内容 | 强制门禁手段 |
|---|---|---|---|
| **红线 1** | **Cordis 单口隔离** | 除 `packages/kernel` 外，仓库内任何文件严禁出现 `from 'cordis'`、`from '@cordisjs/*'` 或在 `package.json` 中声明 `cordis` 依赖。 | ESLint `no-restricted-imports` + `check-arch.mjs` 扫描全仓 `package.json` 与 AST import |
| **红线 2** | **严格无环分层** | 包间依赖图必须是有向无环图（DAG），严格遵循 L0 → L1 → L2/L3 → L4 → L5 → L6 方向；**哪怕仅使用 `import type` 亦绝对禁止形成跨包环路**。 | `check-arch.mjs` 基于源码全部 `import` / `export from`（含 `import type`）构建包级依赖图并执行拓扑环检测 |
| **红线 3** | **控制平面禁硬绑数据库** | `@elysia-ai/webui` 严禁在 `dependencies` / `peerDependencies` 中硬依赖 `@elysia-ai/database`，且其 Cordis `inject` 清单严禁包含 `'db'`；数据浏览只允许通过 `ctx.get('db', true)` 做可选只读降级查询。 | `check-arch.mjs` 校验 `packages/webui/package.json` 与 `inject` 静态声明；专项单测验证“无 DB 启动 WebUI 100% 可用” |
| **红线 4** | **纯 Agent 内核去平台化** | `@elysia-ai/agent` 严禁依赖 `@elysia-ai/protocol` 与 `@elysia-ai/runtime`（含类型导入），严禁在 `packages/agent` 内出现 QQ/OneBot/Guild/Group 等聊天平台概念。 | `check-arch.mjs` 包依赖白名单 + 独立无头测试（不装 `protocol`/`runtime` 独立跑通完整 Turn 闭环） |
| **红线 5** | **物理封死私有内部路径** | 严禁任何包通过深层路径（如 `@elysia-ai/runtime/src/internal/...` 或相对路径 `../../agent/src/...`）越界导入他包内部文件。 | 每个核心包 `package.json` 必须显式配置 `"exports"` 白名单（无通配符 `./*` 暴露 `src`），配合 Node 24 模块解析物理报错 |
| **红线 6** | **数据库表属主独占写入** | 12 张核心数据库表按属主模块实行**单写入者所有权（Single-Writer Ownership）**；跨模块只允许只读查询或调用属主模块暴露的 Service API，严禁绕过服务直接 `INSERT/UPDATE/DELETE` 他模块表。 | 代码审查 + `check-arch.mjs` 对 Kysely `.insertInto()` / `.updateTable()` / `.deleteFrom()` 的表名归属静态校验 |

### 3.3 12 张核心数据库表的单一写入属主矩阵（红线 6 落地点）

| # | 表名 | 唯一允许写入的包与服务 | 允许只读查询的消费者 | 说明（完整 DDL 见 [30-database-schema.md](../30-data/30-database-schema.md)） |
|---|---|---|---|---|
| 1 | `schema_migrations` | `@elysia-ai/database` (`ctx.db`) | `webui` (诊断) | 数据库版本迁移账本 |
| 2 | `config_revisions` | `@elysia-ai/database` (`ctx.db` 订阅 `config/reconciled`) | `webui` | 配置变更审计历史（不造成 L0→L1 反向依赖） |
| 3 | `users` | `@elysia-ai/runtime` (`ctx.identity`) | `bot-agent`、`webui` | 跨平台统一用户主表 |
| 4 | `identities` | `@elysia-ai/runtime` (`ctx.identity`) | `bot-agent`、`webui` | 平台账号 `(platform, platform_uid) → user_id` 绑定表 |
| 5 | `channels` | `@elysia-ai/runtime` (`ctx.runtime`) | `bot-agent`、`webui` | 频道档案、路由模式与元数据 |
| 6 | `channel_rules` | `@elysia-ai/runtime` (`ctx.filters`) | `bot-agent`、`webui` | 频道级过滤器与行为规则 |
| 7 | `permission_policies` | `@elysia-ai/runtime` (`ctx.permissions`) | `bot-agent`、`webui` | 可扩展角色/策略权限图持久化表 |
| 8 | `scheduled_jobs` | `@elysia-ai/runtime` (`ctx.scheduler`) | `webui` | 持久化定时任务与下次触发时间 |
| 9 | `agent_sessions` | `@elysia-ai/agent` (`ctx.agent`) | `bot-agent`、`webui` | Agent 会话元数据、绑定 `ChannelTarget` 与运行状态 |
| 10 | `agent_events` | `@elysia-ai/agent` (`ctx.agent`) | `bot-agent`、`webui` | Append-Only 事件溯源日志（只增不改） |
| 11 | `agent_approvals` | `@elysia-ai/agent` (`ctx.agent`) | `bot-agent`、`webui` | 工具人工审批工单（CAS 状态机） |
| 12 | `agent_memories` | `@elysia-ai/agent` (`ctx.agent`) | `webui` | 长期记忆条目与作用域索引 |

---

## 4. 运行时工作目录布局与备份边界

当用户通过 `@elysia-ai/starter` 或 `elysia init` 初始化一个部署实例时，运行目录清晰划分为**可入 Git 的声明区**、**含敏感凭据的隔离区**和**可重建的运行缓存区**：

```text
my-elysia-bot/                            # 用户部署根目录 (CWD)
├── package.json                          # 依赖 @elysia-ai/cli 与用户选装的插件包
├── elysia.config.json                    # 【核心配置】JSONC 格式，支持注释，不含明文密钥！
├── skills/                               # 【Agent 技能】按约定目录存放 SKILL.md，可纳入 Git
│   └── my-team-workflow/
│       └── SKILL.md
└── data/                                 # 【运行时数据根目录】(默认 .gitignore 忽略)
    ├── elysia.db                         # SQLite 主数据库 (含 -wal / -shm 伴生文件)
    ├── secrets.json                      # 托管密钥保险箱 (0600 权限，仅存 ${secret:...} 真实值)
    ├── webui-auth.json                   # 控制平面独立管理员凭据 (0600 权限，与 DB 物理隔离)
    ├── spills/                           # Agent 超大工具输出/附件溢出落盘文件 (按 TTL 自动清理)
    └── logs/                             # Pino 结构化 NDJSON 轮转日志文件
        ├── elysia-2026-12-08.ndjson
        └── crash-dumps/
```

### 数据分类、备份与安全边界表

| 路径 | 是否可提交 Git | 备份优先级 | 权限与安全规则 |
|---|---|---|---|
| `elysia.config.json` | **强烈建议入库** | **P0 必备份** | 严禁明文写入 API Key / Bot Token，一律使用 `${secret:KEY}` 或 `${env:KEY}` 引用（详见 [22-config-and-secrets.md](../20-conventions/22-config-and-secrets.md)）。 |
| `skills/**` | **强烈建议入库** | **P0 必备份** | 纯文本 Markdown + 元数据，作为团队知识资产版本化管理。 |
| `data/elysia.db` | ❌ 禁止入库 | **P0 必备份** | 备份时使用 SQLite 在线备份 API（`VACUUM INTO` 或 `elysia backup`），禁止在 WAL 写入中直接裸拷破坏一致性。 |
| `data/secrets.json` | ❌ **严禁入库** | **P0 加密备份** | POSIX 文件权限强制 `0600`；加载器在出口与日志脱敏器自动注册全部明文值指纹。 |
| `data/webui-auth.json` | ❌ **严禁入库** | **P1 建议备份** | 仅存盐值哈希与 JWT/Session 签名密钥；忘记密码时可通过 `elysia auth reset` 本地离线重置。 |
| `data/spills/` | ❌ 禁止入库 | **P2 可选** | 存放超过上下文阈值的工具大返回（如万行日志/网页原文），支持按天数自动 GC 清理。 |
| `data/logs/` | ❌ 禁止入库 | **P3 无需备份** | 仅作运行排障与审计留痕，按大小与保留天数自动滚动淘汰。 |

---

## 延伸阅读

- 总体六层架构与控制平面隔离：[10-system-architecture.md](./10-system-architecture.md)
- 技术选型与 Cordis 引入深度论证：[11-tech-stack.md](./11-tech-stack.md)
- 全链路生命周期与崩溃恢复：[13-lifecycle.md](./13-lifecycle.md)
- 配置、密钥与无损写回规范：[22-config-and-secrets.md](../20-conventions/22-config-and-secrets.md)
- 错误处理、日志与代码风格：[23-errors-logging-and-style.md](../20-conventions/23-errors-logging-and-style.md)
- 数据库 12 张核心表设计：[30-database-schema.md](../30-data/30-database-schema.md)、[31-storage-and-migrations.md](../30-data/31-storage-and-migrations.md)
- 自动化门禁与测试基线：[50-testing-and-quality.md](../50-engineering/50-testing-and-quality.md)
