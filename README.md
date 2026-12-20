# Elysia-AI

**以 Agent 为一等公民的新时代通用 Bot 框架核心底座**——以 **Cordis v4** 为插件与可逆副作用底座，自研跨平台协议交换层，重构现代化 Bot 插件运行时并从根源消灭 Koishi 六大痛点，将 **Agent 内核与聊天平台深度原生融合**，配合**控制面常驻、全程不重启的 WebUI**。

> 当前架构状态：**三仓解耦协作体系 + 全基础能力插件化、WebUI 3.0 与大自在天多协议模型底座**：
> - **`Elysia-AI`（本仓，L0–L5 核心底座 + 6 个零 Cordis 独立协议基础包 + 6 个内置插件）**：**22 个 TypeScript Workspace 包**（8 个 L0–L5 核心包 + 6 个可独立发布的零 Cordis 协议基础包 `@elysia-ai/maheshvara` 与 `@elysia-ai/protocol-{openai,responses,anthropic,gemini,custom}` + 私有测试夹具 `@elysia-ai/test-utils` + 5 个系统核心插件 `@elysia-ai/plugin-{webui,database,runtime,agent,bot-agent}` + 统一协议中心模型插件 `@elysia-ai/plugin-llm` + `apps/cli`），**12 张核心数据库表**；支持 `schemaVersion: 2` 全插件声明式配置、WebUI 3.0 协议优先开屏引导与插件中心（双轨 `<SchemaForm />` + 作者自定义 `inline-esm` / `iframe-mcp` 前端）与 npm 实时插件市场；
> - **`Elysia-Plugins`（同级兄弟仓，通用能力 + IM 适配器 + 零代码模板）**：**9 个官方通用插件（统一命名 `@elysia-ai/plugin-*`）+ `apps/starter` 零代码起步工程**（`plugin-memory`、`plugin-mcp`、`plugin-tts`、`plugin-tools-core`、5 大 IM 适配器 `plugin-adapter-{onebot,telegram,discord,lark,satori}`；LLM 协议接入已收敛至核心仓 `@elysia-ai/plugin-llm`），归属 **3 张插件表**（`memory__entries`、`memory__extraction_cursors`、`tts__channels`）；
> - **`Elysia-Vtuber`（同级兄弟仓，B 站直播与 VTuber 套件）**：**5 个直播官方插件**（`plugin-adapter-bililive`、`plugin-audio`、`plugin-live2d`、`plugin-jukebox`、`plugin-live-studio`）+ **1 个可选跨平台 C++20 原生音频执行器**（`native/audio-executor`；Live2D 全面采用跨平台 WebGL2 渲染，零 C++ 图形依赖），归属 **10 张插件表**。
> - **统一插件命名约定**：官方/系统插件统一采用 `@elysia-ai/plugin-<name>`，社区插件统一采用 `elysia-ai-plugin-<name>`（或 `@<scope>/elysia-ai-plugin-<name>`），可通过 WebUI 2.0「插件市场」标签或 `elysia plugin search|install|remove` 直接从 npm 检索安装。

---

## 一页看懂 Elysia-AI 三仓全景

```text
  聊天平台（Elysia-Plugins: OneBot v11 / Telegram / Discord / 飞书 / Satori 联邦 · Elysia-Vtuber: B 站直播）
        │
        ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │ @elysia-ai/protocol（跨平台协议交换层）                               │
  │  Universal 实体 · Methods 元表 · Element(h) 富消息 AST · Encoder     │
  └───────────────────────────┬─────────────────────────────────────────┘
                              │ InboundMessageEvent / Outbound ChannelTarget
                              ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │ @elysia-ai/runtime（Bot 运行时）                                     │
  │  消息管线 · 瞬时 Session · 中间件 · 统一指令(Zod) · 两层动态权限       │
  │  独立 Filter AST 引擎 · 多 Bot 频道路由 · 跨平台身份 · i18n · 调度   │
  └───────────────────────────┬─────────────────────────────────────────┘
                              │ 原生双向融合（非硬拼！）
                              ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │ @elysia-ai/bot-agent + @elysia-ai/agent（Agent 内核与融合层）         │
  │  群聊旁听缓冲 · 防抖合批 · Command↔Tool 互转 · StreamHub 扇出投影     │
  │  10 态 TurnPhase · Durable Inbox · 事件溯源日志 · 五闸工具管道        │
  │  三级压缩 · SKILL.md(428 门) · 子代理 · 跨端审批 · 记忆/MCP SPI       │
  └───────────────────────────┬─────────────────────────────────────────┘
                              │
  ┌───────────────────────────┴──────────────────┐  ┌───────────────────┐
  │ @elysia-ai/database（Kysely · SQLite / PG）  │  │ @elysia-ai/webui  │
  │  12 张核心表 · 显式 SQL 迁移与严格安全守卫    │  │ 常驻控制平面(Hono) │
  └──────────────────────────────────────────────┘  │ 不依赖 DB、零重启 │
                                                    └───────────────────┘
  ═══════════════════════════════════════════════════════════════════════
  底座：@elysia-ai/kernel（Cordis v4 精确锁版 + V6 补丁 · JSONC 热协调）
  协议：@elysia-ai/maheshvara + @elysia-ai/protocol-{openai,responses,anthropic,gemini,custom} → @elysia-ai/plugin-llm
  扩展：Elysia-Plugins（9 通用插件 + starter）｜ Elysia-Vtuber（5 直播插件 + C++20 音频执行器）
```

---

## 快速开始（三仓同级目录协作）

环境要求：**Node.js ≥ 24.9.0**、**pnpm 10**。推荐将三个仓库克隆至同一父目录下（同级目录名须为 `Elysia-AI`、`Elysia-Plugins`、`Elysia-Vtuber`，以匹配默认 `link:../...` 实时软链接开发模式）：

```bash
# 1. 构建并校验核心底座（Elysia-AI，自动应用 patches/cordis@4.0.0-rc.12.patch）
cd Elysia-AI
pnpm install --frozen-lockfile
pnpm run build
pnpm run build:capabilities-manifest

# 2. 构建通用插件仓（含 IM 适配器、Memory/MCP/TTS/Tools-Core 与零代码模板 starter）
cd ../Elysia-Plugins
pnpm install --frozen-lockfile
pnpm run build
pnpm run build:capabilities-manifest

# 3. 使用核心 CLI 校验并启动内置模板工程（位于 Elysia-Plugins/apps/starter）
cd ../Elysia-AI
node apps/cli/dist/bin.js doctor --config ../Elysia-Plugins/apps/starter/elysia.config.json
node apps/cli/dist/bin.js config validate ../Elysia-Plugins/apps/starter/elysia.config.json
node apps/cli/dist/bin.js start --config ../Elysia-Plugins/apps/starter/elysia.config.json --no-supervisor
```

> **跨仓依赖模式切换**：本地联调默认使用 `link:../...` 实时软链接（任何源码修改经 `pnpm run build` 后对兄弟仓立即可见，且 `scripts/ensure-built.mjs` 会在测试/类型检查前自动检测过期的兄弟仓构建产物）；准备发布到 npm Registry 时可通过 `pnpm run switch:semver` 切换为 semver 范围（`^0.1.0`），回切本地联调执行 `pnpm run switch:link`。

> **提示**：CLI 同时提供 `init`、`start`、`dev`、`web`、`plugin list|search|install|remove`、`config validate|diff|rollback|migrate`、`secret set|migrate`、`backup`、`doctor`、`export-session` 全套运维子命令，详见 [451-cli-daemon-and-observability.md](docs/40-modules/ops/451-cli-daemon-and-observability.md)。

---

## 6 道验证门禁与全量测试命令

本仓配套完整本地与 CI（`.github/workflows/ci.yml`、`.github/workflows/nightly-chaos.yml`）质量验证门禁（详见 [50-testing-and-quality.md](docs/50-engineering/50-testing-and-quality.md)）：

```bash
# Core 仓构建与 6 道核心质量门禁（G1 ~ G6）
pnpm run build                        # G6: 全量构建 22 个核心 Workspace 包（含 6 个独立协议包、6 个内置插件与 Vite 7 WebUI 3.0）
pnpm run build:capabilities-manifest  # G2: 校验并生成 dist/capabilities-manifest.json 供兄弟仓核对
pnpm run typecheck                    # G1: 全仓 TypeScript 5.9 严格类型检查（erasableSyntaxOnly: true）
pnpm run lint:format                  # G1: Biome 格式化与静态规范检查（biome check .）
pnpm run lint:arch                    # G2: TS AST 扫描 6 条架构红线、11 核心表写入属主与能力闭环
pnpm run check:docs                   # G5: 文档一致性严格自检（含跨仓断链检查与 19 份子模块页校验）
pnpm run test:ci                      # G3: Vitest 全量单元/集成测试 + v8 覆盖率阈值门禁（75/75/75/65）
pnpm run test:db-migrations           # G4: SQLite 迁移、单语句 SQL 守卫、WAL 并发与双库契约门禁
pnpm run test:smoke                   # G6: 包 exports 完整性、前端零 Node 泄漏与 Node 24 原生直跑烟雾

# 浏览器 E2E 与真实 PostgreSQL 16 验证
pnpm run test:e2e                     # L3: Playwright 真 Chromium WebUI 与 MCP Apps 沙箱 E2E
pnpm run test:pg                      # G4/PG: 配合 docker-compose.test.yml + ELYSIA_TEST_PG_URL 实跑 11 表 PG 16 契约
```

> **一键本地常规巡检**：`pnpm run check` 依次执行 `typecheck`、`lint`、`test`、`check:deps`、`check:capabilities` 与 `check:docs`（并由 `pretypecheck` / `precheck` / `pretest*` 统一挂载 `scripts/ensure-built.mjs` 保障全新克隆自动构建）。原生 C++20 音频执行器测试（`pnpm run test:native`）位于 `Elysia-Vtuber` 仓库。

---

## 文档总地图

| 篇章 | 目录 / 仓库 | 内容概览 | 入口 |
|---|---|---|---|
| **总纲** | `docs/00-overview/` | 项目定位与六大设计理念、Koishi 六痛点源码复盘与根治方案、全局术语表 | [项目定位与设计理念](docs/00-overview/01-vision-and-positioning.md) |
| **架构** | `docs/10-architecture/` | 总体分层与 Bot×Agent 融合全景、技术选型与 Cordis 策略、三仓目录拓扑、全链路生命周期 | [总体系统架构](docs/10-architecture/10-system-architecture.md) |
| **约定** | `docs/20-conventions/` | 插件契约与 15 个核心服务登记表、权威事件与管线、JSONC 配置与热更分级、错误/日志/编码红线 | [插件契约与核心服务 API](docs/20-conventions/20-plugin-and-service-api.md) |
| **数据** | `docs/30-data/` | **11 张核心数据库表**全量 DDL（SQLite/PG）、四分存储模型、显式 SQL 迁移与插件表隔离策略 | [数据库表结构 DDL](docs/30-data/30-database-schema.md) |
| **子模块分页** | `docs/40-modules/` | **19 份独立子模块规范**，覆盖 `kernel / protocol / runtime / agent / webui / ops` 六大域 | [子模块分页总索引](docs/40-modules/40-index.md) |
| **工程与路线** | `docs/50-engineering/` | 分层测试策略、质量门禁、三仓验证矩阵、垂直切片路线图与核心风险登记 | [测试策略与质量门禁](docs/50-engineering/50-testing-and-quality.md) |
| **通用插件仓** | `Elysia-Plugins/docs/` | 9 个官方通用插件规范（含四维长期记忆 `plugin-memory`、MCP 客户端 `plugin-mcp`、多通道 TTS `plugin-tts`） | `Elysia-Plugins/docs/README.md` |
| **B 站直播套件** | `Elysia-Vtuber/docs/60-vtuber-plugins/` | 5 个官方 L6 直播插件（B 站三模适配器、双总线音频、跨平台 WebGL2 Live2D、点歌台、导播台/OBS）+ C++20 原生音频执行器 | `Elysia-Vtuber/docs/60-vtuber-plugins/60-vtuber-suite-overview.md` |

---

## 按角色推荐阅读路径

- **评估者 / 架构师**：[01-项目定位与设计理念](docs/00-overview/01-vision-and-positioning.md) → [02-Koishi 六痛点根治](docs/00-overview/02-koishi-pain-points.md) → [10-总体系统架构](docs/10-architecture/10-system-architecture.md) → [11-技术选型](docs/10-architecture/11-tech-stack.md)
- **框架实现工程师**：[12-仓库与文件结构](docs/10-architecture/12-repo-and-file-structure.md) → [13-全链路生命周期](docs/10-architecture/13-lifecycle.md) → [30-数据库表结构](docs/30-data/30-database-schema.md) → [51-路线图与风险](docs/50-engineering/51-roadmap-and-risks.md) → 按需进入 [40-子模块索引](docs/40-modules/40-index.md)
- **插件 / 适配器开发者**：[20-插件契约与核心服务](docs/20-conventions/20-plugin-and-service-api.md) → [21-事件与管线](docs/20-conventions/21-events-and-pipeline.md) → [22-配置与密钥](docs/20-conventions/22-config-and-secrets.md) → [23-错误、日志与编码规范](docs/20-conventions/23-errors-logging-and-style.md) → `Elysia-Plugins/docs/README.md`
- **B 站直播 / Vtuber 插件开发者**：`Elysia-Vtuber/docs/60-vtuber-plugins/60-vtuber-suite-overview.md` → `Elysia-Vtuber/docs/60-vtuber-plugins/61-adapter-bililive.md` / `62-plugin-audio.md` / `63-plugin-live2d.md` / `64-plugin-jukebox.md` / `66-plugin-live-studio.md` + `Elysia-Plugins/docs/65-plugin-tts.md`

---

## 文档一致性自检

仓库配套零依赖文档自检脚本（Node ≥ 24.9 直接运行），校验相对/跨仓链接完整性、19 份核心子模块页深度、15 核心业务服务键与 11 核心表名覆盖，以及 `erasableSyntaxOnly` / Zod v4 禁止语法红线（防 `enum` / 装饰器 / 参数属性 / `.default({})` / `require.cache` / 事件通配符误写）：

```bash
node scripts/docs-check.mjs --strict-modules
# 或
pnpm run check:docs
```

## 开源许可与第三方声明

本仓库采用 [Apache License 2.0](LICENSE) 开源许可；第三方集成组件与致谢详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
