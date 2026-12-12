# Elysia-AI

**以 Agent 为一等公民的新时代通用 Bot 框架**——以 **Cordis v4** 为插件与可逆副作用底座，自研跨平台协议交换层（原生支持 Satori v1 双向联邦），重构现代化 Bot 插件运行时并从根源消灭 Koishi 六大痛点，将 **Agent 内核与聊天平台深度原生融合**，配合**控制面常驻、全程不重启的 WebUI**。

> 当前仓库状态：**已落地并经全面代码审计与安全加固的 Monorepo 实现**——包含 **25 个 TypeScript Workspace 包**（9 个 `packages/` 核心包含私有测试夹具 `@elysia-ai/test-utils` + 14 个 `plugins/` 官方 L6 插件 + 2 个 `apps/` 应用 `@elysia-ai/cli` / `@elysia-ai/starter`）与 **1 个可选原生 C++20 音频执行器**（`native/audio-executor`，Live2D 采用跨平台 WebGL2 渲染，零 C++ 图形执行器依赖），配套完整 6 道 CI 门禁、真实 PostgreSQL 16 契约测试、Playwright 浏览器 E2E 与 L4 混沌演练套件。

---

## 一页看懂 Elysia-AI

```text
  聊天平台（OneBot v11 / Telegram / Discord / 飞书 / Satori 联邦 / B 站直播 ...）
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
  │  三级压缩 · 四维分层记忆 · SKILL.md(428 门) · MCP · 子代理 · 跨端审批 │
  └───────────────────────────┬─────────────────────────────────────────┘
                              │
  ┌───────────────────────────┴──────────────────┐  ┌───────────────────┐
  │ @elysia-ai/database（Kysely · SQLite / PG）  │  │ @elysia-ai/webui  │
  │  12 张核心表 + 11 插件表 · 显式 SQL 迁移      │  │ 常驻控制平面(Hono) │
  └──────────────────────────────────────────────┘  │ 不依赖 DB、零重启 │
                                                    └───────────────────┘
  ═══════════════════════════════════════════════════════════════════════
  底座：@elysia-ai/kernel（Cordis v4 精确锁版 + V6 补丁 · JSONC 热协调）
  扩展：14 个 L6 官方插件 + 可选 C++20 原生音频执行器（audio-executor）
```

---

## 快速开始

环境要求：**Node.js ≥ 24.9.0**、**pnpm 10**（原生 C++20 音频执行器仅在按需启用本地音频播放插件 `@elysia-ai/plugin-audio` 时需要 CMake + C++20 编译器；Live2D 使用跨平台 WebGL2 渲染，无需 C++ 编译）。

```bash
# 1. 安装工作区依赖（自动应用 patches/cordis@4.0.0-rc.12.patch）
pnpm install --frozen-lockfile

# 2. 构建全部 25 个 TypeScript Workspace 包（含 WebUI React 19 前端产物）
pnpm run build

# 3. 使用 CLI 初始化或直接体验内置模板工程（apps/starter）
node apps/cli/dist/bin.js doctor --config apps/starter/elysia.config.json
node apps/cli/dist/bin.js config validate apps/starter/elysia.config.json
node apps/cli/dist/bin.js start --config apps/starter/elysia.config.json --no-supervisor
```

> **提示**：CLI 同时提供 `init`、`start`、`dev`、`web`、`config validate|diff|rollback|migrate`、`secret set|migrate`、`backup`、`doctor`、`export-session` 全套运维子命令，详见 [451-cli-daemon-and-observability.md](docs/40-modules/ops/451-cli-daemon-and-observability.md)。

---

## 6 道验证门禁与全量测试命令

仓库配套完整本地与 CI（`.github/workflows/{ci,nightly-chaos}.yml`）质量验证门禁（详见 [50-testing-and-quality.md](docs/50-engineering/50-testing-and-quality.md)）：

```bash
# 构建与 6 道核心质量门禁（G1 ~ G6）
pnpm run build               # G6: 全量构建 25 个 Workspace 包（tsdown + Vite 7）
pnpm run typecheck           # G1: 全仓 TypeScript 5.9 严格类型检查（erasableSyntaxOnly: true）
pnpm run lint:format         # G1: Biome 格式化与静态规范检查（biome check .）
pnpm run lint:arch           # G2: TS AST 扫描 6 条架构红线、23 表写入属主与禁止语法
pnpm run check:docs          # G5: 文档一致性严格自检（node scripts/docs-check.mjs --strict-modules）
pnpm run test:ci             # G3: Vitest 全量单元/集成测试 + v8 分级覆盖率阈值门禁
pnpm run test:db-migrations  # G4: SQLite 迁移、WAL 并发与双库契约门禁
pnpm run test:smoke          # G6: 包 exports 完整性、前端零 Node 泄漏与 Node 24 原生直跑烟雾

# 浏览器 E2E、原生 C++20 与真实 PostgreSQL 16 验证
pnpm run test:e2e            # L3: Playwright 真 Chromium WebUI 与 MCP Apps 沙箱 E2E
pnpm run test:native         # Native: 异地 CMake Release 编译 + CTest + audio-executor WS 协议 E2E
pnpm run test:pg             # G4/PG: 配合 docker-compose.test.yml + ELYSIA_TEST_PG_URL 实跑 23 表 PG 16 契约
```

> **一键本地常规巡检**：`pnpm run check` 依次执行 `typecheck`、`lint`、`test`、`check:deps`、`check:capabilities` 与 `check:docs`（并由 `pretypecheck` / `precheck` / `pretest*` 统一挂载 `scripts/ensure-built.mjs` 保障全新克隆自动构建）。

---

## 文档总地图

| 篇章 | 目录 | 内容概览 | 入口 |
|---|---|---|---|
| **总纲** | `docs/00-overview/` | 项目定位与六大设计理念、Koishi 六痛点源码复盘与根治方案、全局术语表 | [项目定位与设计理念](docs/00-overview/01-vision-and-positioning.md) |
| **架构** | `docs/10-architecture/` | 总体分层与 Bot×Agent 融合全景、技术选型与 Cordis 策略、Monorepo 目录树、全链路生命周期 | [总体系统架构](docs/10-architecture/10-system-architecture.md) |
| **约定** | `docs/20-conventions/` | 插件契约与 15 个核心服务登记表、权威事件与管线、JSONC 配置与热更分级、错误/日志/编码红线 | [插件契约与核心服务 API](docs/20-conventions/20-plugin-and-service-api.md) |
| **数据** | `docs/30-data/` | 12 张核心数据库表全量 DDL（SQLite/PG）、四分存储模型、迁移与一致性策略 | [数据库表结构 DDL](docs/30-data/30-database-schema.md) |
| **子模块分页** | `docs/40-modules/` | **19 份独立子模块规范**，覆盖 `kernel / protocol / runtime / agent / webui / ops` 六大域 | [子模块分页总索引](docs/40-modules/40-index.md) |
| **工程与路线** | `docs/50-engineering/` | 分层测试策略、质量门禁、垂直切片路线图（Phase 1→3）与核心风险登记 | [测试策略与质量门禁](docs/50-engineering/50-testing-and-quality.md) |
| **B 站直播套件** | `docs/60-vtuber-plugins/` | 6 个官方 L6 直播插件（B 站三模适配器、双总线音频、跨平台 WebGL2 Live2D、点歌台、TTS、导播台/OBS）+ 1 个 C++20 原生音频执行器 | B 站直播插件套件总览 (`Elysia-Vtuber/docs/60-vtuber-plugins/60-vtuber-suite-overview.md`) |

---

## 按角色推荐阅读路径

- **评估者 / 架构师**：[01-项目定位与设计理念](docs/00-overview/01-vision-and-positioning.md) → [02-Koishi 六痛点根治](docs/00-overview/02-koishi-pain-points.md) → [10-总体系统架构](docs/10-architecture/10-system-architecture.md) → [11-技术选型](docs/10-architecture/11-tech-stack.md)
- **框架实现工程师**：[12-仓库与文件结构](docs/10-architecture/12-repo-and-file-structure.md) → [13-全链路生命周期](docs/10-architecture/13-lifecycle.md) → [30-数据库表结构](docs/30-data/30-database-schema.md) → [51-路线图与风险](docs/50-engineering/51-roadmap-and-risks.md) → 按需进入 [40-子模块索引](docs/40-modules/40-index.md)
- **插件 / 适配器开发者**：[20-插件契约与核心服务](docs/20-conventions/20-plugin-and-service-api.md) → [21-事件与管线](docs/20-conventions/21-events-and-pipeline.md) → [22-配置与密钥](docs/20-conventions/22-config-and-secrets.md) → [23-错误、日志与编码规范](docs/20-conventions/23-errors-logging-and-style.md)
- **B 站直播 / Vtuber 插件开发者**：60-B 站直播插件套件总览 (`Elysia-Vtuber/docs/60-vtuber-plugins/60-vtuber-suite-overview.md`) → 61-B 站三模适配器 (`Elysia-Vtuber/docs/60-vtuber-plugins/61-adapter-bililive.md`) → 62-双总线音频 (`Elysia-Vtuber/docs/60-vtuber-plugins/62-plugin-audio.md`) / 63-Live2D (`Elysia-Vtuber/docs/60-vtuber-plugins/63-plugin-live2d.md`) / 64-点歌台 (`Elysia-Vtuber/docs/60-vtuber-plugins/64-plugin-jukebox.md`) / 65-TTS (`Elysia-Vtuber/docs/60-vtuber-plugins/65-plugin-tts.md`) / 66-导播台与 OBS (`Elysia-Vtuber/docs/60-vtuber-plugins/66-plugin-live-studio.md`)

---

## 文档一致性自检

仓库配套零依赖文档自检脚本（Node ≥ 24.9 直接运行），校验相对链接完整性、19 份子模块页深度、15 核心业务服务键与 12 核心表名覆盖，以及 `erasableSyntaxOnly` / Zod v4 禁止语法红线（防 `enum` / 装饰器 / 参数属性 / `.default({})` / `require.cache` / 事件通配符误写）：

```bash
node scripts/docs-check.mjs --strict-modules
# 或
pnpm run check:docs
```
