# Elysia-AI 项目设计文档

**以 Agent 为一等公民的新时代通用 Bot 框架**——以 **Cordis v4** 为插件与可逆副作用底座，自研跨平台协议交换层（原生支持 Satori 双向联邦），重构现代化 Bot 插件运行时并从根源消灭 Koishi 六大痛点，将 **Agent 内核与聊天平台深度原生融合**，配合**控制面常驻、全程不重启的 WebUI**。

> 当前仓库阶段：**完整工程设计蓝图**（尚未进入业务编码）。整套文档以“**工程化落地 + 直白通俗**”为最高准则：每篇先用大白话讲清“是什么、为什么”，再给出可直接指导建仓与编码的目录结构、类型契约、DDL、状态机与边界约定。

---

## 一页看懂 Elysia-AI

```text
  聊天平台（OneBot 11 / Telegram / Discord / 飞书 / Satori 联邦 ...）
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
  │  8 相位 TurnMachine · Durable Inbox · 事件溯源日志 · 五闸工具管道     │
  │  三级压缩 · 四维分层记忆 · SKILL.md(428 门) · MCP · 子代理 · 跨端审批 │
  └───────────────────────────┬─────────────────────────────────────────┘
                              │
  ┌───────────────────────────┴──────────────────┐  ┌───────────────────┐
  │ @elysia-ai/database（Kysely · SQLite / PG）  │  │ @elysia-ai/webui  │
  │  12 张核心表 · 显式 SQL 迁移 · 事件溯源存储   │  │ 常驻控制平面(Hono) │
  └──────────────────────────────────────────────┘  │ 不依赖 DB、零重启 │
                                                    └───────────────────┘
  ═══════════════════════════════════════════════════════════════════════
  底座：@elysia-ai/kernel（Cordis v4 精确锁版 + V6 补丁 · JSONC 热协调）
```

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
| **B 站直播套件** | `docs/60-vtuber-plugins/` | 6 个官方 L6 直播插件（B 站三模适配器、双总线音频、Live2D、点歌台、TTS、导播台/OBS）+ 2 个 C++ 原生执行器 | [B 站直播插件套件总览](docs/60-vtuber-plugins/60-vtuber-suite-overview.md) |

---

## 按角色推荐阅读路径

- **评估者 / 架构师**：[01-项目定位与设计理念](docs/00-overview/01-vision-and-positioning.md) → [02-Koishi 六痛点根治](docs/00-overview/02-koishi-pain-points.md) → [10-总体系统架构](docs/10-architecture/10-system-architecture.md) → [11-技术选型](docs/10-architecture/11-tech-stack.md)
- **框架实现工程师**：[12-仓库与文件结构](docs/10-architecture/12-repo-and-file-structure.md) → [13-全链路生命周期](docs/10-architecture/13-lifecycle.md) → [30-数据库表结构](docs/30-data/30-database-schema.md) → [51-路线图与风险](docs/50-engineering/51-roadmap-and-risks.md) → 按需进入 [40-子模块索引](docs/40-modules/40-index.md)
- **插件 / 适配器开发者**：[20-插件契约与核心服务](docs/20-conventions/20-plugin-and-service-api.md) → [21-事件与管线](docs/20-conventions/21-events-and-pipeline.md) → [22-配置与密钥](docs/20-conventions/22-config-and-secrets.md) → [23-错误、日志与编码规范](docs/20-conventions/23-errors-logging-and-style.md)
- **B 站直播 / Vtuber 插件开发者**：[60-B 站直播插件套件总览](docs/60-vtuber-plugins/60-vtuber-suite-overview.md) → [61-B 站三模适配器](docs/60-vtuber-plugins/61-adapter-bililive.md) → [62-双总线音频](docs/60-vtuber-plugins/62-plugin-audio.md) / [63-Live2D](docs/60-vtuber-plugins/63-plugin-live2d.md) / [64-点歌台](docs/60-vtuber-plugins/64-plugin-jukebox.md) / [65-TTS](docs/60-vtuber-plugins/65-plugin-tts.md) / [66-导播台与 OBS](docs/60-vtuber-plugins/66-plugin-live-studio.md)

---

## 文档一致性自检

设计文档配套零依赖自检脚本（Node ≥ 24.9 直接运行），校验相对链接完整性、核心服务键/表名/事件名一致性，以及 `erasableSyntaxOnly` 禁止语法红线（防 `enum` / 装饰器 / `require.cache` / 事件通配符误写）：

```bash
node scripts/docs-check.mjs
# 或
pnpm check
```
