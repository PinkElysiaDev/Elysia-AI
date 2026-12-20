# 12 · 三仓架构、文件树与依赖规则（Multi-Repo Topology & Dependency Boundaries）

> **一句话总结**：Elysia-AI 采用**三仓解耦的 pnpm 10 多仓协作体系**——**`Elysia-AI`（本仓，22 个工作区包：8 个 L0–L5 核心包 + 6 个零 Cordis 独立协议基础包 `@elysia-ai/maheshvara` 与 `@elysia-ai/protocol-{openai,responses,anthropic,gemini,custom}` + 私有夹具 `_test-utils` + 5 个系统能力插件 `@elysia-ai/plugin-{webui,database,runtime,agent,bot-agent}` + 统一协议中心模型插件 `@elysia-ai/plugin-llm` + CLI，12 张核心表）**、**`Elysia-Plugins`（9 个通用能力/IM 适配器官方插件 `@elysia-ai/plugin-*` + `apps/starter`，3 张插件表）**、**`Elysia-Vtuber`（5 个 B 站直播官方插件 + 1 个可选 C++20 原生音频执行器 `native/audio-executor`，10 张插件表）**。用物理仓库与目录划分边界、用 `package.json` `exports` 封死私有路径、用默认 `link:../...` 实时软链接 + `ensure-built` 新鲜度守卫实现本地零漂移联调，并用 **6 条 CI 强制依赖红线**确保架构永不腐化。
>
> **生活化类比**：如果把代码仓库比作一座现代化精装大楼，**目录结构就是承重墙与功能分区图，依赖红线就是建筑消防规范**——水电井（`kernel`）、地下管网（`database`/`protocol`）、业务楼层（`runtime`/`agent`/`bot-agent`）和顶楼独立塔台（`webui`）各归其位；谁也不能私自敲墙打洞接飞线（跨包引用内部文件或反向循环依赖），消防验收脚本（CI 门禁）每天巡检，发现违建当场拒收 PR。

---

## 1. 三仓同级布局与 `Elysia-AI` 核心目录树

三个官方仓库置于同一父目录下协同开发（本地默认 `link:../...` 实时软链接；发布前通过 `pnpm run switch:semver` 切至 npm semver 范围，CI 通过 `sibling-refs.json` 锁定兄弟仓版本）：

```text
<workspace-parent>/
├── Elysia-AI/                            # L0–L5 核心底座 + 6 个零 Cordis 协议包 + 6 个内置插件 + CLI（22 个包，12 张核心表）
├── Elysia-Plugins/                       # L6 通用能力 + IM 适配器 + starter（10 个包，3 张插件表）
└── Elysia-Vtuber/                        # L6 B 站直播套件 + C++20 音频执行器（5 个 TS 包 + 1 个 Native，10 张插件表）
```

本仓（`Elysia-AI`）划分为 `packages/`（15 个基础包，含 8 个 L0–L5 核心包、6 个零 Cordis 独立可发布协议基础包与 1 个私有测试夹具包 `_test-utils`）、`plugins/`（5 个系统核心插件与 1 个统一协议中心模型插件 `@elysia-ai/plugin-llm`）、`apps/`（`cli` 唯一可执行入口）、`tests/`（集成 / Playwright E2E / L4 混沌脚本）、`patches/`（底座最小补丁）、`scripts/`（工程与架构门禁）、`.github/workflows/`（CI 与 Nightly 流水线）与 `docs/`（设计文档）八大顶层目录。

```text
Elysia-AI/
├── package.json                          # 根工作区配置 (private, type: module, pnpm@10, node>=24.9)
├── pnpm-workspace.yaml                   # workspaces: packages/*, apps/* + patchedDependencies
├── .gitattributes                        # 跨平台强制 LF 行尾规则（防 Windows core.autocrlf 破坏 Biome）
├── tsconfig.base.json                    # 共享 TS 5.9 基线 (NodeNext, erasableSyntaxOnly: true)
├── tsconfig.json                         # 根项目引用与全仓 typecheck 入口
├── biome.json                            # Biome 格式化与静态规范配置 (pnpm run lint:format)
├── vitest.config.ts                      # Vitest 4 + v8 分级覆盖率阈值门禁配置 (75/75/75/65)
├── playwright.config.ts                  # Playwright 真 Chromium WebUI E2E 配置
├── docker-compose.test.yml               # 本地真实 PostgreSQL 16 契约测试容器编排 (:55432)
├── LICENSE / THIRD_PARTY_NOTICES.md      # Apache-2.0 许可证与第三方组件致谢声明
├── .github/workflows/
│   ├── ci.yml                            # PR / Push 全套 6 门禁 + PG16 + 混沌冒烟 + E2E
│   └── nightly-chaos.yml                 # 每日扩展规模 L4 混沌与浸泡压测流水线
├── patches/
│   └── cordis@4.0.0-rc.12.patch          # 最小化 V6 Fiber 并发加固与只读诊断导出补丁
├── scripts/
│   ├── check-deps.mjs                    # 基于 TS Compiler API AST 的 6 条红线、25 表属主与禁语法门禁
│   ├── check-arch.mjs                    # check-deps.mjs 的 CLI 薄入口包装 (与文档命令保持兼容)
│   ├── check-capabilities.mjs            # 全仓工具/指令能力点声明与默认权限档位一致性门禁（支持跨仓 manifest）
│   ├── ensure-built.mjs                  # pretypecheck / precheck / pretest* 自动构建与兄弟仓产物新鲜度守卫
│   ├── switch-dep-mode.mjs               # 三仓依赖模式切换工具 (--mode=link | file | semver)
│   ├── verify-exports.mjs                # 逐包 exports 产物完整性与 webui-client 零 Node 内置模块校验
│   └── docs-check.mjs                    # 全仓文档相对/跨仓链接、19 模块页与术语红线巡检
├── tests/                                # 跨包集成测试 (integration/)、Playwright E2E (e2e/)、L4 混沌 (chaos/)
├── docs/                                 # 完整架构、契约、数据、19 模块规范与工程门禁文档
│
├── packages/                             # ═══ 15 个基础包 (8 个 L0–L5 核心包 + 6 个零 Cordis 协议包 + _test-utils) ═══
│   ├── kernel/                           # L0 · @elysia-ai/kernel（全仓唯一 import 'cordis' 的包）
│   │   ├── package.json
│   │   └── src/
│   │       ├── index.ts                  # 公开出口：Context / Service / definePlugin / SSRF / Fiber 工具
│   │       ├── cordis-facade.ts          # Cordis v4 隔离外观、shuttingDown 门闩、有序 effect 助手
│   │       ├── bootstrap.ts              # 五阶段启动编排与安全关机协同 (配合 shutdown.ts)
│   │       ├── fiber-status.ts           # 可擦除 FiberStatus 映射与只读诊断工具
│   │       ├── scope.ts                  # 四层业务作用域树 (Deployment/Bot/Channel/Session)
│   │       ├── config/
│   │       │   ├── service.ts            # ctx.config：JSONC 解析、行列定位、L0/L1/L2 热更新分流
│   │       │   ├── schema.ts             # 根配置 Zod v4 Schema 与热更分级定义 (配合 diff-tier.ts)
│   │       │   ├── secrets.ts            # 密钥引用 (${secret:...}) 解析与 0600 SecretStore
│   │       │   └── writer.ts             # jsonc-parser 无损局部编辑 + 原子写 (.tmp + rename)
│   │       ├── loader/
│   │       │   ├── service.ts            # ctx.loader：配置 entries ↔ Fiber 树双向协调
│   │       │   ├── diff.ts               # 配置条目差异计算与最小化重载集合推导
│   │       │   ├── module-resolver.ts    # 纯 ESM 插件模块解析与加载器（含 dev 缓存穿透）
│   │       │   ├── status-aggregator.ts  # Fiber 状态快照、缺失依赖审计与 plugin/status-changed 聚合
│   │       │   └── when-evaluator.ts     # 安全无 eval 的条目 when 条件求值器
│   │       ├── dev/
│   │       │   └── dev-watcher.ts        # elysia dev 源码监听与定向插件 Fiber 热重载
│   │       ├── logging/
│   │       │   ├── pino-exporter.ts      # Pino 薄封装挂接 Cordis LoggerService + NDJSON 轮转落盘
│   │       │   ├── redactor.ts           # 字段名 + 明文指纹双保险密钥脱敏器
│   │       │   ├── ring-buffer.ts        # 1000 条内存环形日志缓冲 (供 WebUI 实时回放)
│   │       │   └── otel-bridge.ts        # 可选 OpenTelemetry Trace/Span 导出桥
│   │       └── security/
│   │           ├── ssrf.ts               # L0 统一 DNS-Pinning SSRF 防护 (fetchWithPinnedSsrfGuard)
│   │           └── timing-safe.ts        # 恒定时间哈希比对原语
│   │
│   ├── database/                         # L1 · @elysia-ai/database
│   │   ├── package.json
│   │   └── src/
│   │       ├── index.ts                  # 公开出口：DatabaseService / Kysely Schema 类型 / 迁移 API
│   │       ├── service.ts                # ctx.db：连接池管理、事务助手、config_revisions 监听落盘
│   │       ├── schema.ts                 # 12 张核心表的 Kysely 强类型定义 (DatabaseSchema)
│   │       ├── invalidation.ts           # 单机/多实例缓存失效总线 (CacheInvalidationBus)
│   │       ├── dialects/
│   │       │   ├── sqlite.ts             # better-sqlite3 驱动 (WAL / busy_timeout / foreign_keys)
│   │       │   └── postgres.ts           # pg 驱动适配 (真实 PostgreSQL 16 连接池与迁移兼容)
│   │       └── migrations/
│   │           ├── runner.ts             # 显式版本迁移引擎 (schema_migrations 表读写与校验和)
│   │           ├── sql-guard.ts          # 零依赖结构化 SQL 词法/语法与词法作用域 CTE 安全守卫
│   │           ├── pg-compat.ts          # getDialectColumnTypes() 等 SQLite / PostgreSQL 方言适配辅助
│   │           └── 0001_init_core.ts     # 12 张核心表（25 条核心索引）初始 DDL 迁移脚本
│   │
│   ├── protocol/                         # L1 · @elysia-ai/protocol
│   │   ├── package.json
│   │   └── src/
│   │       ├── index.ts                  # 公开出口：ProtocolService / Adapter / Bot / Element / Target
│   │       ├── service.ts                # ctx.protocol：Bot 注册表、Adapter 托管、统一 send()
│   │       ├── universal.ts              # 通用协议实体 (Message / User / Channel / Guild / Login)
│   │       ├── methods.ts                # ProtocolMethods 能力元表与子类特性自探测
│   │       ├── elements.ts               # 标准消息元素 AST (Text/At/Image/File/Quote/Card/Button...)
│   │       ├── events.ts                 # 标准入站事件 (InboundMessageEvent / InteractionEvent / Notice...)
│   │       ├── target.ts                 # 持久可序列化 ChannelTarget 与平台能力画像 (BotCapabilities)
│   │       ├── adapter.ts                # Adapter / WsClientAdapter 抽象基类、断线重连与心跳看门狗
│   │       ├── encoder.ts                # MessageEncoder 六阶段出站管线与 JsonForm 自动升级
│   │       └── temp-media.ts             # internal:media/<token> 临时媒体缓存与受控解析（Satori 联邦独立拆至 Elysia-Plugins/@elysia-ai/plugin-adapter-satori）
│   │
│   ├── runtime/                          # L2 · @elysia-ai/runtime（零 Agent/LLM 依赖）
│   │   ├── package.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── runtime/
│   │       │   ├── service.ts            # ctx.runtime：入站总线、author.isSelf 策略、频道路由、中间件队列
│   │       │   ├── session.ts            # 瞬时 InboundSession 构造与生命周期释放
│   │       │   ├── anti-echo.ts          # 防回声跳数与指纹熔断器
│   │       │   └── routing.ts            # 六态多 Bot 频道路由与可观测原因码
│   │       ├── commands/
│   │       │   ├── service.ts            # ctx.commands：Zod 参数解析、指令树、帮助生成、exposeAsTool 元数据
│   │       │   ├── tokenizer.ts          # 命令行词法解析器 (引号/标志/残余参数)
│   │       │   └── admin-ops.ts          # 内置管理运维指令 (/help /bind /whoami 等)
│   │       ├── permissions/
│   │       │   ├── service.ts            # ctx.permissions：可扩展角色/规则权限图 (读写 permission_policies)
│   │       │   └── cycle.ts              # 权限继承三色 DFS 检环 (Fail-Closed)
│   │       ├── filters/
│   │       │   ├── service.ts            # ctx.filters：强校验 AST 过滤器 (读写 channel_rules，拒绝静默失效)
│   │       │   ├── ast.ts                # 过滤器 AST Schema、编译求值与双向 JSON 投影
│   │       │   └── regex-guard.ts        # ReDoS 线性安全正则静态校验器
│   │       ├── identity/
│   │       │   ├── service.ts            # ctx.identity：跨平台用户归并 (读写 users / identities / identity_rebind_failures)
│   │       │   └── bind-code.ts          # 私聊安全绑定验证码状态机
│   │       ├── i18n/
│   │       │   └── service.ts            # ctx.i18n：多语言模板与 MessageElement 同层插值
│   │       └── scheduler/
│   │           ├── service.ts            # ctx.scheduler：持久化 cron/一次性任务调度 (读写 scheduled_jobs)
│   │           └── cron.ts               # 时区感知 Cron 表达式解析器
│   │
│   ├── agent/                            # L3 · @elysia-ai/agent（纯 Agent 内核，零平台层包依赖）
│   │   ├── package.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── llm/
│   │       │   ├── service.ts            # ctx.llm：模型提供商注册表、流式拦截瀑布与路由
│   │       │   ├── token-meter.ts        # 重放感知四桶互斥 Token 计量器
│   │       │   └── types.ts              # 统一 ContentBlock 消息词汇与流帧协议
│   │       ├── session/
│   │       │   ├── store.ts              # Event-Sourced 存储 (读写 agent_sessions / agent_events)
│   │       │   ├── projection.ts         # 日志 → 模型请求投影 (Model-visible means logged)
│   │       │   └── recovery.ts           # 崩溃恢复 (悬空 tool.call 补 TOOL_OUTCOME_UNKNOWN、未过期审批恢复)
│   │       ├── loop/
│   │       │   ├── service.ts            # ctx.agent：会话工厂、Durable Inbox 写入与并发控制
│   │       │   ├── inbox.ts              # 基于 agent_events 的 Durable Inbox (followup / steer)
│   │       │   ├── turn-machine.ts       # 10 态 TurnPhase 状态机 (7 运行相位 + 3 终态)
│   │       │   └── streaming-tools.ts    # 流内提前只读工具准入协调器
│   │       ├── tools/
│   │       │   ├── registry.ts           # Zod 工具注册表、JSON Schema 投影与作用域裁剪
│   │       │   ├── pipeline.ts           # 工具五闸管道 (pre-execute/guard/execute/render/post-execute)
│   │       │   ├── approvals.ts          # 异步人工审批与 fail-closed 超时 (读写 agent_approvals)
│   │       │   └── sandbox/              # 可选受控 OS 沙箱执行器 (bwrap / seatbelts / 受限子进程)
│   │       ├── memory/
│   │       │   ├── types.ts              # AgentMemoryStore SPI 契约（具体四维记忆与表由 Elysia-Plugins/@elysia-ai/plugin-memory 提供）
│   │       │   ├── compaction.ts         # 上下文三级压缩与 rapid-refill 断路器
│   │       │   └── spill.ts              # 大工具输出落盘 spill (data/spills/) 与 TTL GC 清理
│   │       ├── prompt/
│   │       │   ├── composer.ts           # 分段有序系统提示词组装器
│   │       │   └── skills.ts             # SKILL.md 约定目录加载与 428 技能门校验
│   │       ├── mcp/                      # 只读 McpManagerApi SPI（具体 stdio/HTTP 实现由 Elysia-Plugins/@elysia-ai/plugin-mcp 提供）
│   │       └── subagents/                # 隔离作用域与权限只收窄的子代理编排器
│   │
│   ├── bot-agent/                        # L4 · @elysia-ai/bot-agent（原生融合层）
│   │   ├── package.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── service.ts                # ctx.fusion：融合中枢、四层作用域策略汇总、Per-Channel 排队与唤醒路由
│   │       ├── ambient-buffer.ts         # 群聊内存环形旁听缓冲
│   │       ├── debounce.ts               # 同用户短窗连发防抖合批窗口
│   │       ├── conversation-key.ts       # 频道/话题逻辑会话键计算
│   │       ├── envelope.ts               # 反间接提示词注入的随机边界信封封装
│   │       ├── bridge.ts                 # Command ↔ Tool 双向投影与用户身份权限透传 (含 bot-tools.ts)
│   │       ├── stream-hub.ts             # 单源多端 StreamHub 扇出 (配合 im-chunker.ts 语义分片)
│   │       └── approval-router.ts        # 跨端审批分发、脱敏交互卡片渲染与 CAS 同步撤回
│   │
│   ├── webui/                            # L5 · @elysia-ai/webui（常驻控制平面，严禁硬依赖 db）
│   │   ├── package.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── service.ts                # ctx.webui：Hono HTTP/HTTPS(TLS) 宿主、/healthz /readyz /api/manifest、静态托管与扩展注册表
│   │       ├── auth.ts                   # 本地独立鉴权 (读写 data/webui-auth.json、Host/Origin/反代策略)
│   │       ├── ws-gateway.ts             # ws 双向通道、lastSeq 补洞、易失高频推送与 StreamHub 转发
│   │       ├── contracts/                # @elysia-ai/webui/contracts 纯类型零 Zod 前后端通信协议子入口
│   │       └── routes/
│   │           ├── diagnostics.ts        # system/*、diagnostics/* 与 identity/* (重绑失败诊断/重试) RPC
│   │           ├── config.ts             # config/*、secrets/*、plugins/* 与 filters/* (含 channel_rules 管理) RPC
│   │           ├── approvals.ts          # approvals/* 与 agent/* (会话/轨迹/记忆/取消) RPC
│   │           ├── channels.ts           # channels/* (listBots/listChannels/updateRouting/getRoutingDiagnostics) RPC
│   │           ├── permissions.ts        # permissions/* (等级表与 permission_policies 管理) RPC
│   │           ├── mcp-apps.ts           # /apps/:pluginId/* 双模沙箱静态资源 CSP 托管与 mcpApps/* RPC
│   │           └── data-explorer.ts      # explorer/* 可选只读数据视图 (经 ctx.get('db', true) 降级访问)
│   │
│   ├── webui-client/                     # L5 · @elysia-ai/webui-client（纯前端 SPA）
│   │   ├── package.json
│   │   ├── vite.config.ts
│   │   └── src/
│   │       ├── main.tsx                  # React 19 入口
│   │       ├── lib/                      # TanStack Query、Zustand 切片 Store、WS 断线续传与 401 恢复
│   │       ├── slots/                    # 轻量自研 SlotCore 注册表、ErrorBoundary 与渲染锚点
│   │       ├── components/               # Radix/Base UI 封装、ConfirmDialog、Zod 动态表单、可视化过滤器、McpAppSandbox iframe
│   │       └── pages/                    # Dashboard / Chat / Config / Filters / Permissions / Channels / Memory / Logs
│   │
│   ├── maheshvara/                       # L0 独立零 Cordis 包 · @elysia-ai/maheshvara（大自在天 Core 2 协议引擎）
│   │   ├── package.json                  # 零 Cordis / 零 Elysia 运行时依赖，可独立发布至 npm
│   │   └── src/
│   │       ├── value/                    # 零依赖原始 JSON Value 引擎与 RFC 6901 JSON Pointer 操作
│   │       ├── core/                     # Core 2 (大自在天 v2) 语义 IR、ContinuationCodec 续传编解码
│   │       ├── spec/                     # EAPI v5 Spec 结构校验器与规范化诊断
│   │       ├── dsl/                      # 84 操作码 DSL 3 编译器与确定性字节码虚拟机
│   │       ├── conversion/               # ConversionPolicy v2 声明式线级/语义级改写规则引擎
│   │       ├── package/                  # EAPI v5 协议包加载、离线样例验签与编译缓存
│   │       └── transport/                # ProtocolTransport (SSE/JSON 传输) 与去重 discoverSourceModels()
│   │
│   ├── protocol-openai/                  # L1 独立零 Cordis 包 · @elysia-ai/protocol-openai (OpenAI Chat Completions 预设)
│   ├── protocol-responses/               # L1 独立零 Cordis 包 · @elysia-ai/protocol-responses (OpenAI Responses 预设)
│   ├── protocol-anthropic/               # L1 独立零 Cordis 包 · @elysia-ai/protocol-anthropic (Anthropic Messages 预设)
│   ├── protocol-gemini/                  # L1 独立零 Cordis 包 · @elysia-ai/protocol-gemini (Google Gemini GenerateContent 预设)
│   ├── protocol-custom/                  # L2 独立零 Cordis 包 · @elysia-ai/protocol-custom (ProtocolRegistry / 自定义协议包 / WireOverrideSpec)
│   │
│   └── _test-utils/                      # 私有测试夹具包 (@elysia-ai/test-utils，private: true 不发布)
│       ├── package.json
│       └── src/                          # createTestKernel / createMemoryDb / MockAdapter / MockLlm / Workspace
│
├── plugins/                              # ═══ 5 个系统核心插件 + 1 个统一多协议模型插件 ═══
│   ├── plugin-database/                  # L1 系统包装插件 · @elysia-ai/plugin-database
│   ├── plugin-runtime/                   # L2 系统包装插件 · @elysia-ai/plugin-runtime
│   ├── plugin-agent/                     # L3 系统包装插件 · @elysia-ai/plugin-agent
│   ├── plugin-bot-agent/                 # L4 系统包装插件 · @elysia-ai/plugin-bot-agent
│   ├── plugin-webui/                     # L5 系统包装插件 · @elysia-ai/plugin-webui
│   └── plugin-llm/                       # L6 统一多协议模型源插件 · @elysia-ai/plugin-llm（取代原独立 OpenAI/Anthropic 插件）
│       ├── package.json                  # 依赖 @elysia-ai/maheshvara + @elysia-ai/protocol-custom + @elysia-ai/agent
│       └── src/                          # 多协议 ModelSource / 多 Key 调度 / wireOverrides / llmSource/* RPC / 混合 UI
│
└── apps/                                 # ═══ L6 · Core CLI 可执行入口 ═══
    └── cli/                              # @elysia-ai/cli（唯一 CLI 入口 + 双进程轻量守护，处理退出码 51）
        ├── package.json
        └── src/
            ├── bin.ts                    # elysia init/start/dev/web/config/secret/backup/identity/doctor/export-session
            ├── supervisor.ts             # 轻量双进程守护 (监控子进程、启动宽限、退出码 51 与崩溃熔断)
            ├── bootstrap.ts              # Worker 进程五阶段冷启动编排 (P0 → P4) 与优雅关机
            └── commands/                 # 各子命令实现模块
```

同级兄弟仓目录速览：

```text
Elysia-Plugins/                           # ═══ 9 个通用官方插件 + 1 个零代码模板（3 张插件表） ═══
├── sibling-refs.json                     # CI 锁定兄弟仓 Elysia-AI 引用版本
├── docs/                                 # README.md / 61-plugin-memory.md / 62-plugin-mcp.md / 65-plugin-tts.md
├── plugins/
│   ├── plugin-memory/                    # @elysia-ai/plugin-memory（ctx.memory，四维记忆与 Dream，memory__* 2 表）
│   ├── plugin-mcp/                       # @elysia-ai/plugin-mcp（ctx.mcp，stdio/HTTP 与两阶段原子替换）
│   ├── plugin-tts/                       # @elysia-ai/plugin-tts（ctx.tts，无头 synthesize() + 可选 voice 播报，tts__channels）
│   ├── tools-core/                       # @elysia-ai/plugin-tools-core（内置安全工具集，按需挂载记忆工具）
│   ├── adapter-onebot/                   # @elysia-ai/plugin-adapter-onebot（OneBot v11 正/反向 WS 与 HTTP）
│   ├── adapter-telegram/                 # @elysia-ai/plugin-adapter-telegram（Telegram Bot API 轮询/Webhook 与流式编辑）
│   ├── adapter-discord/                  # @elysia-ai/plugin-adapter-discord（Discord Gateway v10 与交互组件）
│   ├── adapter-lark/                     # @elysia-ai/plugin-adapter-lark（飞书 OpenAPI 长连接与交互卡片）
│   └── adapter-satori/                   # @elysia-ai/plugin-adapter-satori（Satori v1 适配器与跨进程双向联邦）
└── apps/
    └── starter/                          # @elysia-ai/starter（开箱即用零代码模板项目与 skills/，默认对接核心仓 @elysia-ai/plugin-llm）

Elysia-Vtuber/                            # ═══ 5 个直播插件 + 1 个原生音频执行器（10 张插件表） ═══
├── sibling-refs.json                     # CI 锁定兄弟仓 Elysia-AI & Elysia-Plugins 引用版本
├── docs/60-vtuber-plugins/               # 60 套件总览 + 61/62/63/64/66 直播插件规范
├── plugins/
│   ├── adapter-bililive/                 # @elysia-ai/plugin-adapter-bililive（B 站三模适配器，bililive__* 3 表）
│   ├── plugin-audio/                     # @elysia-ai/plugin-audio（双总线音频混音 + 30Hz 电平 + SSRF 音频桥）
│   ├── plugin-live2d/                    # @elysia-ai/plugin-live2d（跨平台 WebGL2 渲染中心 + WS 入站限流 + 30Hz 口型）
│   ├── plugin-jukebox/                   # @elysia-ai/plugin-jukebox（6 音源点歌台 + 歌单/黑名单，jukebox__* 5 表）
│   └── plugin-live-studio/               # @elysia-ai/plugin-live-studio（即时规则/攒批/5 路 OBS/5 MCP Apps，live_studio__* 2 表）
└── native/                               # 可选 C++20 跨平台原生音频执行器（miniaudio + MF/AudioToolbox + 可选 ffmpegPath）
    ├── CMakeLists.txt
    ├── third_party/
    ├── common/
    └── audio-executor/
```

---

## 2. 三仓核心包、官方插件与应用职责速查表

三仓合计包含 **37 个 TypeScript Workspace 包**（`Elysia-AI` 22 包 + `Elysia-Plugins` 10 包 + `Elysia-Vtuber` 5 包）与 1 个可选 C++20 原生音频执行器（`Elysia-Vtuber/native/audio-executor`），命名与职责单一真相如下：

| 仓库与分类 | 目录 | npm 包名 | 层级 | 核心职责与对外服务 |
|---|---|---|---|---|
| **Core (1/22)** | `Elysia-AI/packages/kernel` | `@elysia-ai/kernel` | L0 | Cordis v4 隔离外观、JSONC/Zod 配置管线（`ctx.config`）、声明式插件树加载器（`ctx.loader`）、Pino 日志桥、L0 SSRF 防护与四层作用域原语 |
| **Core (2/22)** | `Elysia-AI/packages/maheshvara` | `@elysia-ai/maheshvara` | L0 (独立) | **零 Cordis 独立协议基础包**：大自在天 Core 2 v2 语义 IR、EAPI v5 `Spec` 校验器、84 操作码 `DSL 3` 编译器与字节码 VM、`ConversionPolicy` v2、`ContinuationCodec`、`ProtocolTransport` 与路径去重 `discoverSourceModels()` |
| **Core (3/22)** | `Elysia-AI/packages/database` | `@elysia-ai/database` | L1 | Kysely 类型安全数据库连接（`ctx.db`）、SQLite 默认 / PostgreSQL 16 可选驱动、**12 张核心表**显式迁移引擎、结构化 SQL 词法/语法插件守卫与 `config_revisions` 历史留档 |
| **Core (4/22)** | `Elysia-AI/packages/protocol` | `@elysia-ai/protocol` | L1 | 跨平台消息元素/入站事件/持久 `ChannelTarget` 标准、Bot 托管（`ctx.protocol`）与 MessageEncoder 六阶段出站管线 |
| **Core (5/22)** | `Elysia-AI/packages/protocol-openai` | `@elysia-ai/protocol-openai` | L1 (独立) | **零 Cordis 独立协议包**：OpenAI Chat Completions (`/v1/chat/completions`) 内置 EAPI v5 协议预设与编解码包 |
| **Core (6/22)** | `Elysia-AI/packages/protocol-responses` | `@elysia-ai/protocol-responses` | L1 (独立) | **零 Cordis 独立协议包**：OpenAI Responses (`/v1/responses`) 内置 EAPI v5 协议预设（含加密推理与状态续传） |
| **Core (7/22)** | `Elysia-AI/packages/protocol-anthropic` | `@elysia-ai/protocol-anthropic` | L1 (独立) | **零 Cordis 独立协议包**：Anthropic Messages (`/v1/messages`) 内置 EAPI v5 协议预设（含 Prompt Caching 断点映射） |
| **Core (8/22)** | `Elysia-AI/packages/protocol-gemini` | `@elysia-ai/protocol-gemini` | L1 (独立) | **零 Cordis 独立协议包**：Google Gemini GenerateContent (`/v1beta/models/{model}:streamGenerateContent`) 内置 EAPI v5 协议预设 |
| **Core (9/22)** | `Elysia-AI/packages/protocol-custom` | `@elysia-ai/protocol-custom` | L2 (独立) | **零 Cordis 独立协议包**：统一 `ProtocolRegistry`（懒加载 4 大内置协议 + 自定义包注册/离线验签）、`SimpleCustomProtocolSpec` 简化规范与 `WireOverrideSpec` 线级改写器 |
| **Core (10/22)** | `Elysia-AI/packages/runtime` | `@elysia-ai/runtime` | L2 | 传统 Bot 确定性运行时：`ctx.runtime`、`ctx.commands`、`ctx.permissions`、`ctx.filters`、`ctx.identity`、`ctx.i18n`、`ctx.scheduler` |
| **Core (11/22)** | `Elysia-AI/packages/agent` | `@elysia-ai/agent` | L3 | 无平台层包依赖的纯 Agent 内核：`ctx.llm`、`ctx.agent`（Event-Sourced 日志、10 态 `TurnPhase` 状态机、五闸工具管道、审批、沙箱、Skill、子代理及 Memory/MCP SPI） |
| **Core (12/22)** | `Elysia-AI/packages/bot-agent` | `@elysia-ai/bot-agent` | L4 | Bot × Agent 原生融合层（`ctx.fusion`）：旁听缓冲、防抖合批、Per-Channel 排队、Command↔Tool 双向桥、StreamHub 扇出、跨端审批 |
| **Core (13/22)** | `Elysia-AI/packages/webui` | `@elysia-ai/webui` | L5 | 独立常驻控制平面后端（`ctx.webui`）：Hono + `ws` 网关、本地 `webui-auth.json` 鉴权、诊断/配置/审批/权限/频道/快速接入端点、MCP Apps 与 `registerPublicApp` 宿主、可选只读数据视图 |
| **Core (14/22)** | `Elysia-AI/packages/webui-client` | `@elysia-ai/webui-client` | L5 | React 19 + Vite 7 现代工作台 SPA：协议优先开屏引导（`SplashOnboardingPage`）、动态配置表单、可视化过滤器、权限/频道管理、实时流式聊天/审批视图、轻量 `SlotCore` 与 MCP 沙箱 iframe |
| **Core (15/22)** | `Elysia-AI/packages/_test-utils` | `@elysia-ai/test-utils` | Private | 私有不发布测试基础设施：`createTestKernel`、`createMemoryDb`、`MockAdapter`、`MockLlmProvider` 与临时工作区夹具 |
| **Core (16/22)** | `Elysia-AI/plugins/plugin-database` | `@elysia-ai/plugin-database` | L1 | `schemaVersion: 2` 全插件化系统数据库包装插件（桥接 `@elysia-ai/database`） |
| **Core (17/22)** | `Elysia-AI/plugins/plugin-runtime` | `@elysia-ai/plugin-runtime` | L2 | `schemaVersion: 2` 全插件化系统运行时包装插件（桥接 `@elysia-ai/runtime`） |
| **Core (18/22)** | `Elysia-AI/plugins/plugin-agent` | `@elysia-ai/plugin-agent` | L3 | `schemaVersion: 2` 全插件化系统 Agent 包装插件（桥接 `@elysia-ai/agent`） |
| **Core (19/22)** | `Elysia-AI/plugins/plugin-bot-agent` | `@elysia-ai/plugin-bot-agent` | L4 | `schemaVersion: 2` 全插件化系统融合层包装插件（桥接 `@elysia-ai/bot-agent`） |
| **Core (20/22)** | `Elysia-AI/plugins/plugin-webui` | `@elysia-ai/plugin-webui` | L5 | `schemaVersion: 2` 全插件化系统控制面包装插件（桥接 `@elysia-ai/webui`） |
| **Core (21/22)** | `Elysia-AI/plugins/plugin-llm` | `@elysia-ai/plugin-llm` | L6 | 统一协议中心多 Key 大模型源插件（取代原独立 OpenAI/Anthropic 插件）：支持多协议 `ModelSource`、任意 `wireOverrides`、`llmSource/previewWire` 与 `llmSource/verifyCustomProtocol` RPC |
| **Core (22/22)** | `Elysia-AI/apps/cli` | `@elysia-ai/cli` | L6 | 全仓唯一可执行入口（`elysia` 命令）与双进程轻量守护进程，编排 P0→P4 冷启动、退出码 51 重启与全套运维子命令 |
| **Plugins (1/10)** | `Elysia-Plugins/plugins/plugin-memory` | `@elysia-ai/plugin-memory` | L6 | 四维长期记忆服务（`ctx.memory`）、回合提炼、Dream 整合与身份合并重绑（`memory__entries`、`memory__extraction_cursors`） |
| **Plugins (2/10)** | `Elysia-Plugins/plugins/plugin-mcp` | `@elysia-ai/plugin-mcp` | L6 | MCP `stdio` / `streamable_http` 客户端服务（`ctx.mcp`）与两阶段代际原子工具替换 |
| **Plugins (3/10)** | `Elysia-Plugins/plugins/plugin-tts` | `@elysia-ai/plugin-tts` | L6 | 多通道语音合成（`ctx.tts`，支持无头 `synthesize()`、出站内容审查与可选 `ctx.audio` 播报，`tts__channels`） |
| **Plugins (4/10)** | `Elysia-Plugins/plugins/tools-core` | `@elysia-ai/plugin-tools-core` | L6 | 官方安全内置工具集（时间/状态/Spill/Web 抓取/受控执行，按需挂载记忆工具） |
| **Plugins (5/10)** | `Elysia-Plugins/plugins/adapter-onebot` | `@elysia-ai/plugin-adapter-onebot` | L6 | **OneBot v11** 协议适配器（正向 WS / 反向 WS / HTTP） |
| **Plugins (6/10)** | `Elysia-Plugins/plugins/adapter-telegram` | `@elysia-ai/plugin-adapter-telegram` | L6 | Telegram Bot API 适配器（长轮询与 Webhook、流式编辑、内联按钮） |
| **Plugins (7/10)** | `Elysia-Plugins/plugins/adapter-discord` | `@elysia-ai/plugin-adapter-discord` | L6 | Discord Gateway v10 适配器（线程、组件交互、分桶限流） |
| **Plugins (8/10)** | `Elysia-Plugins/plugins/adapter-lark` | `@elysia-ai/plugin-adapter-lark` | L6 | 飞书 OpenAPI 适配器（WebSocket 长连接、加密验签 Webhook、交互卡片） |
| **Plugins (9/10)** | `Elysia-Plugins/plugins/adapter-satori` | `@elysia-ai/plugin-adapter-satori` | L6 | Satori v1 适配器与跨进程双向联邦服务端/客户端（`mode: 'client' \| 'server' \| 'both'`） |
| **Plugins (10/10)** | `Elysia-Plugins/apps/starter` | `@elysia-ai/starter` | L6 | 开箱即用零代码模板工程，内置带注释 `elysia.config.json` 与示例 `skills/` |
| **Vtuber (1/5)** | `Elysia-Vtuber/plugins/adapter-bililive` | `@elysia-ai/plugin-adapter-bililive` | L6 | B 站直播 `open` / `hybrid` / `web` 三模适配器（`ctx.bililive`）与 3 张直播场次/流水插件表 |
| **Vtuber (2/5)** | `Elysia-Vtuber/plugins/plugin-audio` | `@elysia-ai/plugin-audio` | L6 | 双总线音频混音服务（`ctx.audio`）、托管 `elysia-audio-executor`、自动闪避、30Hz 电平与 DNS-Pinning SSRF HTTP(S) 音频桥 |
| **Vtuber (3/5)** | `Elysia-Vtuber/plugins/plugin-live2d` | `@elysia-ai/plugin-live2d` | L6 | 跨平台 WebGL2 Live2D 虚拟形象服务（`ctx.live2d`）、`fstat` 限域模型校验、WS 入站令牌桶限流与 30Hz 口型同步 |
| **Vtuber (4/5)** | `Elysia-Vtuber/plugins/plugin-jukebox` | `@elysia-ai/plugin-jukebox` | L6 | 6 音源点歌台（`ctx.jukebox`）、歌单 CRUD 与 `/歌单` 指令、双重黑名单、空闲轮播与 5 张插件表 |
| **Vtuber (5/5)** | `Elysia-Vtuber/plugins/plugin-live-studio` | `@elysia-ai/plugin-live-studio` | L6 | 直播导播台（`ctx.liveStudio`）：零 Token 即时规则、高密度攒批认知、三通道表达、5 路 OBS 叠加层与 5 大 Mode B MCP Apps（2 张插件表） |

> **垂直套件与通用插件文档**：通用能力插件规范见 `Elysia-Plugins/docs/README.md`；B 站直播 Vtuber 官方插件套件规范见 `Elysia-Vtuber/docs/60-vtuber-plugins/60-vtuber-suite-overview.md`。全部插件表按 `<plugin>__<table>` 独立迁移（Core **12 表** + Plugins **3 表** + Vtuber **10 表** = **25 张总表**），零侵入 L0–L5 核心包。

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

以下 6 条架构红线由基于 TypeScript Compiler API AST 的 **`scripts/check-deps.mjs`**（含薄入口 `scripts/check-arch.mjs`，对应 `pnpm run lint:arch` / `pnpm run check:deps`）与 **`biome.json`** 在每次本地 `pnpm run check` 和 `.github/workflows/ci.yml` 流水线中强制执行（覆盖 `packages/`、`plugins/`、`apps/`、`tests/` 与 `scripts/`），违规直接阻断合并：

| 编号 | 红线名称 | 严格约束内容 | 强制门禁手段 |
|---|---|---|---|
| **红线 1** | **Cordis 单口隔离** | 除 `packages/kernel` 外，仓库内任何文件严禁出现 `from 'cordis'`、`from '@cordisjs/*'` 或在 `package.json`（含 `devDependencies`）中声明 `cordis` 依赖。 | `scripts/check-deps.mjs`（`scripts/check-arch.mjs`）扫描全仓 `package.json` 与 TS AST 静态/动态导入 |
| **红线 2** | **严格无环分层** | 包间依赖图必须是有向无环图（DAG），严格遵循 L0 → L1 → L2/L3 → L4 → L5 → L6 方向；**哪怕仅使用 `import type` 亦绝对禁止形成跨包环路**。 | `scripts/check-deps.mjs` 基于源码全部 `import` / `export from`（含 `import type`）构建包级依赖图并执行拓扑环检测 |
| **红线 3** | **控制平面禁硬绑数据库** | `@elysia-ai/webui` 严禁在 `dependencies` / `peerDependencies` 中硬依赖 `@elysia-ai/database`，且其 Cordis `inject` 清单严禁包含 `'db'`；数据浏览只允许通过 `ctx.get('db', true)` 做可选只读降级查询。 | `scripts/check-deps.mjs` 校验 `packages/webui/package.json` 与 `inject` 静态声明；专项单测验证“无 DB 启动 WebUI 100% 可用” |
| **红线 4** | **纯 Agent 内核去平台层依赖** | `@elysia-ai/agent` 严禁依赖 `@elysia-ai/protocol`、`@elysia-ai/runtime`、`@elysia-ai/bot-agent`、`@elysia-ai/webui` 等平台层包（含 `import type`），严禁耦合具体聊天平台协议实现；允许记忆系统与会话路由使用平台中立的四维范围标识（`global` / `guild` / `channel` / `user`，对应 [432-session-log-and-memory.md](../40-modules/agent/432-session-log-and-memory.md)）及不透明路由元数据。 | `scripts/check-deps.mjs` 包依赖黑名单 + 独立无头测试（不装 `protocol`/`runtime` 独立跑通完整 Turn 闭环） |
| **红线 5** | **物理封死私有内部路径** | 严禁任何包通过深层路径（如 `@elysia-ai/runtime/src/internal/...` 或相对路径 `../../agent/src/...`）越界导入他包内部文件。 | 每个核心包与插件 `package.json` 必须显式配置 `"exports"` 白名单（禁通配暴露 `src`），由 `scripts/check-deps.mjs` 与 `scripts/verify-exports.mjs` 双重校验，并配合 Node 24 模块解析物理报错 |
| **红线 6** | **数据库表属主独占写入** | **12 张核心数据库表** + **3 张通用插件表** + **10 张 VTuber 插件表**（合计 **25 张表**）按属主模块实行**单写入者所有权（Single-Writer Ownership）**；跨模块只允许只读查询或调用属主模块暴露的 Service API，严禁绕过服务直接 `INSERT/UPDATE/DELETE` 他模块表。 | 代码审查 + `scripts/check-deps.mjs` 对 Kysely `.insertInto()` / `.updateTable()` / `.deleteFrom()` 与 `sql` 原生写语句的 AST 表名归属校验 |

### 3.3 12 张核心数据库表的单一写入属主矩阵（红线 6 落地点）

| # | 表名 | 唯一允许写入的包与服务 | 允许只读查询的消费者 | 说明（完整 DDL 见 [30-database-schema.md](../30-data/30-database-schema.md)） |
|---|---|---|---|---|
| 1 | `schema_migrations` | `@elysia-ai/database` (`ctx.db`) | `webui` (诊断) | 数据库版本迁移账本 |
| 2 | `config_revisions` | `@elysia-ai/database` (`ctx.db` 订阅 `config/reconciled`) | `webui` | 配置变更审计历史（不造成 L0→L1 反向依赖） |
| 3 | `users` | `@elysia-ai/runtime` (`ctx.identity`) | `bot-agent`、`webui` | 跨平台统一用户主表 |
| 4 | `identities` | `@elysia-ai/runtime` (`ctx.identity`) | `bot-agent`、`webui` | 平台账号 `(platform, platform_uid) → user_id` 绑定表 |
| 5 | `identity_rebind_failures` | `@elysia-ai/runtime` (`ctx.identity`) | `webui` (诊断)、CLI | 身份合并跨插件重绑失败持久队列（按 `listener_name` 定向重试，与 `scheduled_jobs` 严格解耦） |
| 6 | `channels` | `@elysia-ai/runtime` (`ctx.runtime`) | `bot-agent`、`webui` | 频道档案、路由模式与元数据 |
| 7 | `channel_rules` | `@elysia-ai/runtime` (`ctx.filters`) | `bot-agent`、`webui` | 频道级过滤器与行为规则 |
| 8 | `permission_policies` | `@elysia-ai/runtime` (`ctx.permissions`) | `bot-agent`、`webui` | 可扩展角色/策略权限图持久化表 |
| 9 | `scheduled_jobs` | `@elysia-ai/runtime` (`ctx.scheduler`，严格独占) | `webui` | 持久化定时任务与下次触发时间 |
| 10 | `agent_sessions` | `@elysia-ai/agent` (`ctx.agent`) | `bot-agent`、`webui` | Agent 会话元数据、绑定 `ChannelTarget` 与运行状态 |
| 11 | `agent_events` | `@elysia-ai/agent` (`ctx.agent`) | `bot-agent`、`webui` | Append-Only 事件溯源日志（只增不改） |
| 12 | `agent_approvals` | `@elysia-ai/agent` (`ctx.agent`) | `bot-agent`、`webui` | 工具人工审批工单（CAS 状态机） |

> 长期记忆表（`memory__entries`、`memory__extraction_cursors`）由 `Elysia-Plugins` 中的 `@elysia-ai/plugin-memory`（`ctx.memory`）通过 `plugin:memory` 迁移独占维护，见 `Elysia-Plugins/docs/61-plugin-memory.md`。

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
| `data/webui-auth.json` | ❌ **严禁入库** | **P1 建议备份** | 仅存盐值哈希与 Session 签名密钥；忘记密码时可通过 `elysia web auth-reset` 本地离线重置。 |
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
