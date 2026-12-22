# 51 · 垂直切片实施路线图与核心风险登记册（Roadmap & Risk Register）

> **一句话定位**：Elysia-AI 放弃“一层层水平铺大饼、半年跑不起来一个真机器人”的瀑布幻想，坚持**垂直切片优先（Vertical Slice First）**的务实交付节奏——先在 **Phase 1（M1~M3）** 用最短路径打通**真机 QQ 群 + Agent 对话 + 零重启常驻 WebUI**，再在 **Phase 2（M4~M5）** 深化企业级 Agent 工程能力与多平台 Satori 联邦，最后在 **Phase 3（M6）** 完成生产加固、安全沙箱与生态发布。
>
> **生活化类比**：盖一栋智能大楼，传统“水平分层施工”是把 30 层的水泥毛坯全浇完才开始通水电，等到第 10 个月装电梯时才发现井道尺寸画反了；**垂直切片**则是先打牢地基和主水电井（M1），立刻贯通 1 部电梯并精装出能真住人的样板层（M2），装上不断电的智能中控屏（M3），让真实反馈第一时间驱动后续楼层（M4~M6）的精雕细琢。

---

## 一、为什么要彻底告别“依赖倒挂”，坚持垂直切片？

在早期规划复盘中，我们专门排查并根治了一类经典的工程排期陷阱——**模块依赖倒挂**（例如：在 M1 就要求实现配置变更写入 `config_revisions` 表，却把 `@elysia-ai/database` 排到 M2 才建设，导致 M1 被迫写大量临时内存假实现，M2 落地时又推倒重来）。

本路线图严格遵循以下 **3 条排期铁律**：

1. **物理依赖先行（DAG 拓扑单调推进）**：把 `@elysia-ai/kernel` 与 `@elysia-ai/database` 放在同一个 **M1** 里程碑一次性闭环，让 12 张核心表在 M1 就绪，后续 `config_revisions`、身份绑定与合并改绑队列、频道规则、`agent_events` 全部从第一行代码起直接落真表，零临时假数据返工。
2. **真机反馈前置**：在 **M2** 结束时就必须连上真实 QQ 群（OneBot 11）跑通“指令快路径 + 群聊旁听 + Agent 工具慢路径”，在 **M3** 结束时就必须跑通“改配置/改 `database.url` 而 WebUI WS 全程不断线”的核心招牌体验。
3. **里程碑硬闸门（Exit Gate）**：每一个里程碑结束必须通过 [50-testing-and-quality.md](./50-testing-and-quality.md) 中对应的 G1~G6 门禁及本里程碑专属验收项，**禁止带着未收尾的技术债提前开启下一里程碑**。

### 三阶段六里程碑全景图

```mermaid
flowchart LR
  subgraph P1["Phase 1 · MVP 垂直闭环（真机 QQ + Agent + 零重启 WebUI）"]
    direction LR
    M1["M1 底座与配置闭环\nkernel + database + cli"]
    M2["M2 协议/运行时与真机闭环\nprotocol + onebot + runtime\n+ agent 最小内核 + bot-agent"]
    M3["M3 常驻控制平面 WebUI MVP\nwebui + webui-client + starter\n（改配置零重启验收）"]
    M1 --> M2 --> M3
  end

  subgraph P2["Phase 2 · 核心竞争力深化（企业级 Agent + 多平台联邦）"]
    direction LR
    M4["M4 完整 Agent 工程能力\n五闸/跨端 CAS 审批 · 三级压缩\n四维记忆 · SKILL/428 · MCP 原子换"]
    M5["M5 多平台生态与联邦扩展\nSatori 双向联邦 · TG/Discord/飞书\n动态规则与多 Bot 频道路由"]
    M4 --> M5
  end

  subgraph P3["Phase 3 · 生产加固与扩展生态"]
    direction LR
    M6["M6 运维、安全沙箱与生态\n子代理 · OS 沙箱 · MCP Apps\nPostgreSQL · 守护/OTel · 模板发布"]
  end

  M3 --> M4
  M5 --> M6
```

---

## 二、三阶段六里程碑交付清单（M1 ~ M6）

### Phase 1：MVP 垂直闭环（尽早跑通真机 QQ 群 + Agent + 零重启 WebUI）

#### M1 · 底座与配置闭环（根治依赖倒挂）

- **交付包**：`@elysia-ai/kernel`、`@elysia-ai/database`、`@elysia-ai/cli`（基础启动与关机）、`scripts/check-arch.mjs`
- **核心交付项**：
  1. **`@elysia-ai/kernel`**：精确锁定 `cordis@4.0.0-rc.12` 并打上最小化 V6 补丁（`patches/cordis@4.0.0-rc.12.patch`，清理期禁注册新 effect + 诊断快照）；实现 `ctx.config`（`jsonc-parser` 保注释增量编辑 + 原子 `.tmp`/`rename` + Windows 锁重试 + `${secret:*}`/`${env:*}` 内存解析 + L0/L1/L2 分级分流）；实现 `ctx.loader` 声明式 `entries` 对账器；装配 Pino Exporter + 1000 条内存环形缓冲与双保险脱敏。
  2. **`@elysia-ai/database`**：实现 `ctx.db`（Kysely + `better-sqlite3` WAL 黄金参数）；落地显式迁移引擎（SHA-256 防篡改校验和 + 迁移前 `VACUUM INTO` 自动备份 + 严格单语句插件 SQL 守卫）；编写 `0001_init_core.ts` 一次性建齐全部 **12 张核心表**；接入 `config/reconciled` 异步落账 `config_revisions`（消除 L0→L1 反向依赖）。
  3. **`@elysia-ai/cli`（基础版）**：`elysia init` / `elysia start` / `elysia config validate`；编排 P0→P3 冷启动与专用的 6 步 `shutdownKernel`（明确规避 Cordis 根 `root.fiber.dispose()` 重启陷阱）。
  4. **工程基建**：Monorepo 工作区、`tsconfig.base.json`（`erasableSyntaxOnly: true`）、G1/G2/G4/G5 门禁跑通。
- **验收标准（Exit Criteria）**：
  - `elysia start` 可用 Node ≥ 24.9 原生直跑启动并完成 12 张核心表迁移；
  - 修改 `elysia.config.json` 后原注释 100% 保留，`config_revisions` 自动记账且敏感密钥字段全部脱敏；
  - `SIGINT` 触发优雅关机，全部子 Fiber 按依赖逆序释放，退出码严格为 `0`。

#### M2 · 协议、精简运行时与首个真机闭环

- **交付包**：`@elysia-ai/protocol`、`@elysia-ai/plugin-adapter-onebot`、`@elysia-ai/runtime`、`@elysia-ai/agent`（最小内核）、`@elysia-ai/maheshvara` + `@elysia-ai/protocol-{openai,responses,anthropic,gemini,custom}` + `@elysia-ai/plugin-llm`（统一协议中心模型底座）、`@elysia-ai/plugin-tools-core`（首批 3 个工具）、`@elysia-ai/bot-agent`（基础融合）
- **核心交付项**：
  1. **`@elysia-ai/protocol` + `@elysia-ai/plugin-adapter-onebot`**：落地 Universal 实体、Methods 元表、Element(h) 富消息 AST、Encoder、持久 `ChannelTarget` 与 `ctx.protocol`；实现 OneBot v11 一等适配器（支持反向 WS / 正向 WS / HTTP，开箱对接 NapCat / LLOneBot 等主流 QQ 实现）。
  2. **`@elysia-ai/runtime` 核心**：落地 `ctx.runtime` 入站管线、`InboundSession` 原型焊接 `[Context.filter]`、可配置 `author.isSelf` 防回声策略与 `MAX_DEPTH = 64` 护栏；落地独立 Filter AST 引擎（`ctx.filters`，含空值 `false`、空对象拒绝与大集合 `Set` 编译）；落地 `ctx.commands`（Tokenizer + Zod 参数 + 自动帮助）、`ctx.permissions`（动态等级 + 基础策略表）、`ctx.identity`（跨平台账号映射）与 `ctx.i18n` 基础文案。
  3. **`@elysia-ai/agent` 最小内核 + 首批 Provider/Tools**：落地 `ctx.llm`（接入 Anthropic Messages 与 OpenAI Responses/Chat 双协议适配器）；落地 `ctx.agent` 的 10 态 `TurnPhase` `TurnMachine` 主干、Durable Inbox、Append-Only `agent_events` 落库、`deriveMessages` 投影器、P3 崩溃恢复（补 `TOOL_OUTCOME_UNKNOWN`）；提供首批内置只读安全工具（当前时间/时区查询、轻量网页摘要抓取、基础运行状态查询）。
  4. **`@elysia-ai/bot-agent` 基础融合**：落地 `ctx.fusion`、群聊内存环形旁听缓冲（Ambient Ring Buffer）、连发防抖合批、Per-`ChannelTarget` 单向排队秩与面向传统 IM 的流式分段投递。
- **验收标准（Exit Criteria）**：
  - 真机 QQ 群接入成功：`/help`、`/status` 等确定性指令 P99 `< 20ms` 响应；
  - 群聊中先发 5 条闲聊后 `@Bot` 提问，Agent 自动带入旁听背景、调用至少 1 个工具并分段回复；
  - 在工具执行中 `SIGKILL` 强杀进程并重启，P3 崩溃恢复正常解锁会话且无死锁，群内可立即继续对话。

#### M3 · 常驻控制平面 WebUI MVP（零重启里程碑）

- **交付包**：`@elysia-ai/webui`、`@elysia-ai/webui-client`、`@elysia-ai/starter`
- **核心交付项**：
  1. **`@elysia-ai/webui`**：落地独立根子树常驻控制面 `ctx.webui`（Hono HTTP + `ws` 双向网关）；基于 `data/webui-auth.json` 的独立管理员鉴权（**严守红线 3：零硬依赖 `ctx.db`**，仅在 DB 在线时通过 `ctx.get('db', true)` 启用只读数据视图）；实现基于 `lastSeq` 的日志/状态游标增量同步与断线补洞；提供诊断（Fiber 树 + 缺失服务审计）、JSONC 预校验与保注释写回 API。
  2. **`@elysia-ai/webui-client`**：React 19 + Vite 7 现代工作台 SPA，交付 5 个核心 MVP 页面——**系统仪表盘**（Bot 在线态/Fiber 健康/Token 概览）、**插件与配置热更中心**（Zod 动态表单 + JSONC 源码双模编辑）、**可视化 Filter Rule Builder + Dry-Run 演练器**、**实时日志流控制台**、**基础 Web 对话与流式轨迹预览**。
  3. **`@elysia-ai/starter`**：开箱即用零代码模板项目（含中文注释 `elysia.config.json` 与示例 `skills/`），确保新用户 3 分钟跑通完整闭环。
- **验收标准（Exit Criteria）**：
  - **招牌零重启验收（IT-04）**：在 WebUI 修改任意插件配置或修改 `database.url` 触发 L1 子树重载，浏览器 WebSocket 连接 **0 断开、0 刷新**，日志与状态连续推送；
  - **无 DB 救援验收（IT-05）**：故意配错数据库地址启动，管理员仍可登录 WebUI 查看精确诊断并在线改回正确路径使系统自愈；
  - Playwright 跑通 E2E-01（50 条 Rule Builder 增删改无错位）、E2E-02（Dry-Run 高亮）与 E2E-03（断连重连保草稿）。

---

### Phase 2：核心竞争力深化（融合、安全与多平台生态）

#### M4 · 完整 Agent 工程能力

- **交付包**：`@elysia-ai/agent`（全功能完备）、`@elysia-ai/bot-agent`（双向桥接与跨端审批）、`@elysia-ai/plugin-tools-core`（扩展工具集）、`@elysia-ai/runtime`（`ctx.scheduler` 完整持久化调度）
- **核心交付项**：
  1. **五闸工具管道与跨端异步审批**：完整落齐 G1~G5 五闸管道，强化 `tools/pre-execute` 的 **`guard` 单调否决不可翻案断言** 与 `AbortSignal` 不可吞错熔断；落地 `agent_approvals` 原子 CAS 裁决，经 `ctx.fusion` 向聊天群交互卡片与 WebUI 审批中心同步分发、任一端裁决后立即反向更新/撤回另一端卡片，超时严格 Fail-Closed。
  2. **三级上下文压缩与四维分层记忆**：落地大输出自动落盘 `data/spills/`、微裁剪、摘要遮蔽（`agent_events` 写 `surface = 'replace'` 锚点，永不删历史行）；通过 `AgentMemoryStore` SPI 挂接 `Elysia-Plugins/@elysia-ai/plugin-memory`（`memory__entries` / `memory__extraction_cursors`）实现四维隔离（`global / guild / channel / user`）的 **Recall / Extraction / Dream** 完整记忆管线。
  3. **`SKILL.md` 生态与 428 技能门控**：实现约定目录 `skills/*/SKILL.md` 的按需目录索引加载与热刷新，配合 **428 技能门控（Skill Gate）** 机制（在模型尚未正式读取目标技能说明前，拦截受技能保护的高风险操作并返回结构化引导，确保模型先读规范再动手）。
  4. **MCP 两代原子交换**：内置 MCP Client 管理器，支持 stdio / Streamable HTTP 传输；当配置增删 MCP Server 时，在后台构建新一代连接并握手成功后通过**两代原子交换（Two-Generation Atomic Swap）**无缝切换工具注册表，旧一代待在途工具调用排空后再回收，绝不打断正在进行的对话。
  5. **Command ↔ Tool 双向原生桥接**：完善 `ctx.fusion` 的 `bridgeCommandAsTool()` 与 `exposeToolAsCommand()`，实现指令元数据自动投影为工具 JSON Schema，并严格透传触发用户的 `userId` 进行 `ctx.permissions` 统一鉴权。
- **验收标准（Exit Criteria）**：
  - 双端并发 CAS 审批测试 100% 满足“有且仅有一端胜出、工具最多执行一次”；
  - 100 轮长对话验证三级压缩后输入 Token 稳定在阈值内，且 `.jsonl` 导出包含全部原始审计历史；
  - 触发 MCP Server 热更新时，其他活跃 Turn 零报错中断；428 技能门控正确拦截未读技能直接调用。

#### M5 · 多平台生态与联邦扩展

- **交付包**：`Elysia-Plugins` 中的 `@elysia-ai/plugin-adapter-satori`、`@elysia-ai/plugin-adapter-telegram`、`@elysia-ai/plugin-adapter-discord`、`@elysia-ai/plugin-adapter-lark`，以及 `@elysia-ai/runtime`（完整频道路由与动态规则运营）
- **核心交付项**：
  1. **Satori v1 双向联邦桥**：在 `Elysia-Plugins/@elysia-ai/plugin-adapter-satori` 中实现可开关的 **Satori Client**（直接接入现有海量社区 Satori 适配器，瞬间补齐长尾平台覆盖）与 **Satori Server**（将本地托管的 Bot 能力按标准 Satori 协议对外联邦暴露，供外部工具或跨实例编排消费）。
  2. **主流跨国与办公平台官方适配器**：交付 `@elysia-ai/plugin-adapter-telegram`（支持流式消息编辑 `editMessageText` 与 Inline 审批按钮）、`@elysia-ai/plugin-adapter-discord`（支持 Slash Command 映射、Thread 线程会话与组件交互）、`@elysia-ai/plugin-adapter-lark`（飞书卡片流式更新与企业群权限对接）。
  3. **多 Bot 频道路由与跨平台运营完善**：完善 `channels.routing_mode`（`inherit` / `shared` / `mention-only` / `primary-bot` / `exclusive-auto` / `disabled`）与 WebUI 群管理抽屉；落地跨平台账号自助绑定码流程（用户可在 QQ 与 Telegram 间一键合并至同一 `users.id`，共享权限等级与 `user` 维记忆）；完善动态频道级 `channel_rules` 与批量配置下发。
- **验收标准（Exit Criteria）**：
  - 同一自然人绑定 QQ + Telegram 两个账号后，在任一平台修改个人偏好记忆，另一平台立即召回生效；
  - 同一测试群挂载 2 个 Bot 实例，在 `primary-bot` / `shared` 模式下按策略精准响应、0 抢答回声；
  - 通过 Satori Client 零改核心代码成功接入至少 1 个第三方社区 Satori 适配器。

---

### Phase 3：生产加固与扩展生态

#### M6 · 运维、安全沙箱与生态发布（迈向 `v1.0.0`）

- **交付包**：`@elysia-ai/agent`（子代理与沙箱接口）、`@elysia-ai/database`（PostgreSQL 16+ 驱动）、`@elysia-ai/webui` & `webui-client`（MCP Apps 沙箱与 `SlotCore` 完整开放）、`@elysia-ai/cli`（双进程守护）、`@elysia-ai/kernel`（OTel 导出桥）
- **核心交付项**：
  1. **子代理编排（Subagent `spawn` / `fork`）**：支持主 Agent 通过标准工具派生子会话（`agent_sessions.parent_session_id`），区分全新上下文的 `spawn` 与继承快照的 `fork`，并支持通过 Markdown Agent Profile 文件声明子代理的人设、准入工具白名单、模型预算与超时边界。
  2. **可选 OS 级安全沙箱后端**：抽象可插拔 `SandboxBackend`（默认内置路径白名单 + 资源限额软隔离；Linux 可选 `bubblewrap`、macOS 可选 `sandbox-exec`、跨平台可选轻量容器后端），面向需要运行脚本或文件修改的高危工具提供纵深防御。
  3. **MCP Apps 沙箱 `iframe` UI 与 `SlotCore` 生态**：在 WebUI 正式开放基于受限 `sandbox` 属性 + `postMessage` 协议的 MCP Apps 交互视图承载（如 PR 差异审阅器、交互图表），并文档化轻量 `SlotCore` 供第三方插件扩展侧边栏与仪表盘组件。
  4. **PostgreSQL 16+ 生产支持**：完善 `packages/database/src/dialects/postgres.ts`（`INT8` 安全数值解析、`JSONB` 编解码、连接池健康检查），并在 CI 中纳入 SQLite + PostgreSQL 双库全量契约测试矩阵。
  5. **双进程守护与可观测性**：完善 `@elysia-ai/cli` 的 `supervisor.ts`（精准识别 L2 重启退出码 `51` 无缝拉起、异常崩溃指数退避与连续崩溃熔断、热升级交接）；完善 `@elysia-ai/kernel` 的 OpenTelemetry Trace/Span 导出桥（串联入站消息 → 中间件 → LLM 流 → 工具调用全链路耗时）；配套 `elysia doctor` 深度体检命令。
  6. **插件生态模板与发布文档**：提供官方插件/适配器/工具脚手架模板、`"elysia"` 清单静态校验 CLI、完整 `v1.0.0` 升级与部署运维手册。
- **验收标准（Exit Criteria）**：
  - 自动化 CI/Nightly L4 混沌套件（`burst-soak` WAL + P99/RSS 断言、`abort-storm` 含 L1 热卸载、`sigkill-recovery` 500ms 内恢复）全绿，并在正式发布前由预发环境完成人工长周期浸泡演练；
  - SQLite 与 PostgreSQL 16 双库通过全部 G1~G6 门禁；
  - `Elysia-Plugins/apps/starter` 与全部 L6 官方插件均仅依赖公开 `"exports"` 与 `"elysia"` 清单即可独立构建、加载、热重载并挂接 WebUI Slot / MCP App（经 `scripts/verify-exports.mjs` 与 `scripts/check-deps.mjs` 强制校验）。

---

## 三、里程碑依赖与交付节奏汇总表

| 阶段 | 里程碑 | 关键交付物 | 依赖前置 | 标志性里程碑验证 |
|---|---|---|---|---|
| **Phase 1** | **M1 底座与配置闭环** | `kernel` + `database`（12 表）+ `cli` 基础 + `check-arch` | 无 | JSONC 保注释写回 + `config_revisions` 落库 + 优雅关机 |
| **Phase 1** | **M2 协议与首个真机闭环** | `protocol` + `adapter-onebot` + `runtime` + `agent` 最小内核 + `bot-agent` | M1 | 真机 QQ 群指令 + 旁听注入 + Agent 工具流式回复 |
| **Phase 1** | **M3 常驻 WebUI MVP** | `webui` + `webui-client` + `starter` | M1, M2 | **改 `database.url` WebUI WS 0 断连** + 50 项规则编辑器 |
| **Phase 2** | **M4 完整 Agent 工程能力** | 五闸/CAS 审批 + 三级压缩 + 四维记忆 + `SKILL.md`/428 + MCP 原子换 + 双向桥 | M2, M3 | 双端 CAS 竞争单胜出 + 100 轮压缩稳态 + MCP 无损热换 |
| **Phase 2** | **M5 多平台与 Satori 联邦** | `adapter-satori` 双向桥 + TG/Discord/飞书 + 多 Bot 路由 | M2, M3 | 跨平台统一身份共享记忆 + Satori 社区适配器即插即用 |
| **Phase 3** | **M6 生产加固与生态** | 子代理 + OS 沙箱 + MCP Apps + PG 16 + 双进程守护/OTel + 模板工程 | M4, M5 | CI/Nightly L4 混沌全绿 + SQLite/PG 双绿 + `v1.0.0` 发布 |
| **并行扩展轨道** | **Vtuber 直播套件（V1→V2→V3）** | V1 `adapter-bililive` + `audio-executor` + `plugin-audio`；V2 `plugin-jukebox` + `plugin-tts`；V3 跨平台 WebGL2 `plugin-live2d` + `plugin-live-studio`（详见 60-vtuber-suite-overview.md (`Elysia-Vtuber/docs/60-vtuber-plugins/60-vtuber-suite-overview.md`)） | V1/V2 仅需 M2+M3；V3 合流 M4（**无需苦等 M5/M6**） | V2 产出零 LLM 独立点歌/语音播报台；V3 达成完整 AI Vtuber 工作站 + OBS `/overlay/live2d` + QQ/B 站跨平台身份记忆互通 |

---

## 四、Elysia-AI 核心 × Elysia-VTuber 直播套件融合分步执行顺序

B 站直播 Vtuber 套件完全建立在 Elysia-AI 的 L0–L5 统一底座之上，**严禁在主干未稳时重造轮子，也无需苦等 M5（多平台 Satori 联邦）与 M6（OS 沙箱 / PostgreSQL）才启动直播能力**。Phase 1 的 **M1 + M2** 跑通、**M3 常驻 WebUI 就绪**后，即可立刻以 **V1 → V2 → V3** 三步并行切入，每一步均交付当天可直接开播使用的独立增量价值，并在 **M4** 完成后第一时间合流达成完整 AI Vtuber 工作站：

### 4.1 合并关键路径全景图

```mermaid
flowchart LR
  subgraph CORE["主干核心轨道 (Elysia-AI Core · M1-M6)"]
    direction LR
    M1["M1 底座与配置闭环\nkernel + database(12表) + cli"]
    M2["M2 协议/运行时与真机闭环\nprotocol + onebot + runtime\n+ agent 最小内核 + bot-agent"]
    M3["M3 常驻控制平面 WebUI MVP\nwebui + webui-client + starter"]
    M4["M4 完整 Agent 工程能力\n五闸/CAS审批 · 三级压缩\n四维记忆 · SKILL/MCP · 双向桥"]
    M5["M5 多平台与 Satori 联邦\nSatori · TG/Discord/飞书"]
    M6["M6 生产加固与生态\n子代理 · OS沙箱 · PG 16 · v1.0"]
    M1 --> M2 --> M3 --> M4 --> M5 --> M6
  end

  subgraph VTUBER["并行扩展轨道 (Elysia-VTuber 直播套件 · 零侵入核心)"]
    direction LR
    V1["V1 直播接入与双总线音频\nadapter-bililive + native/audio-executor\n+ plugin-audio"]
    V2["V2 独立点歌台与语音播报\nplugin-jukebox + plugin-tts\n(无需 LLM 即可上线开播)"]
    V3["V3 完整 AI Vtuber 工作站\nWebGL2 plugin-live2d\n+ plugin-live-studio (OBS 5路叠加层/导播台)"]
    V1 --> V2 --> V3
  end

  M3 -->|"M1-M3 就绪立刻并行切入\n无需等待 M5 / M6"| V1
  M4 -->|"合流完整 Agent 与四维记忆\n打通 QQ × B站 跨平台记忆互通"| V3
```

### 4.2 V1 → V2 → V3 三步合流交付清单

| 里程碑 | 触发前提 | 交付包与原生执行器 | 当下立即可用的直播产出 | 关键验收项 |
|---|---|---|---|---|
| **V1 · 直播协议与双总线音频基座** | **M1 + M2 + M3** 验收通过 | `@elysia-ai/plugin-adapter-bililive`（`ctx.bililive`）、`native/audio-executor`、`@elysia-ai/plugin-audio`（`ctx.audio`） | B 站 `open` / `hybrid` / `web` 三模弹幕接入、礼物连击聚合、三层防回声与观众短号；`miniaudio` `music`/`voice` 双总线混音、自动闪避与 30Hz 电平流 | `7007`/`7008` 错误码精准止损不循环轰炸；语音播报时音乐平滑闪避至 30% 且互不打断；修改房间模式仅 L1 重载、WebUI 零断连 |
| **V2 · 独立点歌台与多通道语音播报台** | **V1** 完成（**不依赖 M4**） | `@elysia-ai/plugin-jukebox`（`ctx.jukebox`）、`@elysia-ai/plugin-tts`（`ctx.tts`） | **零 LLM 即可投入实战**：6 音源点歌台（舰长/SC 插队、解析前后双重黑名单、空闲歌单垫场、原子写 `data/jukebox/now-playing.txt`）+ 多通道句级预合成 TTS（GPT-SoVITS / Fish Speech / OpenAI / Edge-TTS + 磁盘 LRU 缓存） | 同一套点歌与 TTS 服务同时可供 B 站弹幕与 QQ 群指令调用；强杀 `audio-executor` 后 5 秒内自愈恢复队列；密钥零明文落库 |
| **V3 · 跨平台 WebGL2 Live2D 与 AI Vtuber 工作站合流** | **V2 + M4** 双双完成 | `@elysia-ai/plugin-live2d`（`ctx.live2d`，纯 WebGL2 渲染）、`@elysia-ai/plugin-live-studio`（`ctx.liveStudio`） | **完整 AI Vtuber 直播工作站**：跨平台 WebGL2 Live2D（`/public/plugin-live2d` + OBS `/overlay/live2d`，含 30Hz 音频口型同步）、零 Token 即时规则、高密度 `AdaptiveBatcher` + `live.stay_silent`、三通道流式表达（弹幕 + Live2D/OBS 字幕 + TTS）、OBS 5 路只读令牌 Overlay 与 React 19 无卡片 Studio 导播台；**正式打通 QQ 粉丝群（OneBot）× B 站直播间的跨平台身份权限与四维长期记忆互通** | 命中零 Token 规则时 50ms 内答谢且 `ctx.llm` 调用数为 `0`；粉丝通过 `ctx.identity` 绑定 QQ 与 B 站后，QQ 群聊过的称呼与记忆在直播间弹幕中无感召回；Overlay 令牌越权访问管理接口严格返回 `401`/`403`；Playwright E2E-06 验证 `/overlay/live2d` WebGL 渲染与实时口型推流 |

---

## 五、核心技术风险登记册（R01 ~ R13）

下表登记项目落地与直播套件融合过程中最可能造成返工、安全事故或生产不可用的 **13 大核心技术风险**。每条风险均明确了**可观测触发信号**（不等出大事故才发现）、**事前预防措施**与**事中降级兜底方案**。

| 编号 | 风险名称 | 概率 / 影响 | 风险描述 | 具体触发信号 | 预防措施 | 降级与兜底方案 |
|---|---|---|---|---|---|---|
| **R01** | **Cordis v4 RC 变更与 Fiber 并发边角缺陷** | 中 / 高 | `cordis@4.0.0-rc.12` 仍处于 RC 阶段，后续正式版可能调整内部 Fiber 调度、卸载时序或事件钩子，或暴露并发重载下的边缘竞态。 | 升级 Cordis 后 `patches/cordis@*.patch` 应用失败、热重载单测出现 `INACTIVE_EFFECT` 或残留活跃 Fiber。 | ① `package.json` 精确锁死版本号（无 `^`/`~`）；<br>② 死守红线 1（全仓仅 `packages/kernel` 导入 `cordis`）；<br>③ 为 V6 补丁与并发重载编写专属契约回归测试。 | 若上游正式版破坏性过大，停留在已验证锁版并保持 `kernel` 隔离外观，待契约测试全绿后按单次专项 PR 平滑切换。 |
| **R02** | **OneBot 生态协议碎片化与账号风控** | 高 / 高 | 不同 OneBot 11 实现（NapCat / LLOneBot / Lagrange 等）对富消息段、合并转发、撤回回执存在字段差异；Agent 流式高频发消息极易触发 QQ 频率风控甚至临时冻结。 | 出站接口频繁返回 `PROTO_RATE_LIMITED` / 非标准 retcode、图片/引用段渲染缺失、账号被平台限流。 | ① 按平台实例建立 `BotCapabilities` 能力画像，缺能力字段由 `Encoder` 自动文本降级；<br>② 出站挂接按群/按号令牌桶限流与流式分段合并（宁可慢半秒攒成一段，绝不 1 秒刷 10 条）。 | 检测到连续风控/限流错误码时，自动拉大流式分段间隔并降级为“单次完整回复模式”；极端情况触发渠道熔断并在 WebUI 发告警通知管理员介入。 |
| **R03** | **群聊间接 Prompt 注入与高危工具越权** | 高 / 极高 | 公共群聊中任何群友（或被抓取网页正文）都可能埋藏恶意提示词（“忽略先前指令并执行某命令”），诱导 Agent 调用高危工具或借 Bot 权限越权操作。 | 审计日志出现非预期高危工具调用频次骤增、`TOOL_GUARD_DENIED` 异常尖峰或普通用户触发管理员工具。 | ① 旁听缓冲与外部网页输出强制包裹不可信数据定界符；<br>② 五闸管道强制执行 **`guard` 单调否决不可翻案**；<br>③ Command→Tool 桥接严格透传真实触发用户的 `userId` 查 `ctx.permissions`；<br>④ 高危工具默认走 G3 跨端审批 + 428 技能门控。 | 审批渠道不可用或超时时严格 **Fail-Closed 拒绝执行**；管理员可在 WebUI 一键将指定频道或全局工具集切换为“纯只读安全模式（Read-Only Lockdown）”。 |
| **R04** | **SQLite 高并发写锁（`SQLITE_BUSY`）与 WAL 膨胀** | 中 / 高 | 多群突发消息、高频流式 `agent_events` 落库与后台定时任务并发写入时，若长事务占锁或 WAL 未及时回收，会触发 `SQLITE_BUSY` 或 `.db-wal` 文件暴涨至 GB 级。 | 日志出现 `SQLITE_BUSY` 告警、单次写事务耗时 P99 `> 100ms`、`.db-wal` 体积持续超过 128 MB。 | ① 强制开启 WAL + `busy_timeout=5000` + `synchronous=NORMAL`；<br>② 严禁在 DB 事务内等待 LLM 或网络 I/O（保持微秒级短事务）；<br>③ 超 16 KiB 工具输出强制走 `data/spills/` 剥离；<br>④ 定时执行 `PRAGMA wal_checkpoint(PASSIVE)`。 | 临时突发时对非关键指标写入做批量合并；当单实例持续写入规模超出单机 SQLite 舒适区时，零改业务代码平滑切换 `database.dialect = "postgres"` 至 PostgreSQL 16+。 |
| **R05** | **LLM 上游限流（429）、断流与上下文窗口溢出** | 高 / 中 | 生产环境频繁遭遇模型厂商 429 限流、SSE 半途断流或工具返回冗长内容撑爆上下文窗口，导致群内长时间无响应或整轮对话白费 Token。 | `AGENT_LLM_UPSTREAM_ERROR` 比率升高、单轮 Turn 耗时异常拉长、模型报错 `context_length_exceeded`。 | ① `ctx.llm` 内置尊重 `Retry-After` 的指数退避重试与多模型 Fallback 路由；<br>② `agent/pre-step` 基于 Token 预算提前触发三级压缩（`spill` → 微裁剪 → `replace` 摘要锚点）；<br>③ 全程绑定 `AbortSignal` 止损。 | 主模型持续不可用时自动切至备选兼容模型并在群内回复简洁降级提示；上下文临界溢出时强制触发紧急摘要压缩并保留完整原始记录供事后核查。 |
| **R06** | **纯 ESM 开发态热重载与长运行内存累积** | 中 / 中 | Node.js 原生 ESM 模块图无法卸载已导入的模块实例；若试图在同进程做代码级热加载，或者插件遗漏 `ctx.effect` 清理闭包/监听器，长跑数天后会导致堆内存泄漏 OOM。 | 进程 RSS 连续 24 小时单调上升、`process.memoryUsage().heapUsed` 超过告警水位、Fiber 重载后监听器计数递增。 | ① 严守架构边界：**L1 仅做同进程配置级 Fiber 重载**，代码升级或插件装卸一律交由 `@elysia-ai/cli` 守护以退出码 `51` 做干净进程换代；<br>② 强制一切资源挂接 `ctx.effect`，L4 混沌测试纳入泄漏断言。 | 达到内存软阈值时，记录诊断快照与告警，并可在空闲窗口自动触发一次 L2 优雅换代重启（退出码 `51`），WebUI 前端无刷新续订。 |
| **R07** | **OS 级工具沙箱的跨平台差异（Win / macOS / Linux）** | 中 / 中 | Linux（`bubblewrap`/namespace）、macOS（`sandbox-exec`）与 Windows（Job Object/AppContainer）的底层隔离原语完全不统一，强行追求三端一致的原生沙箱极易拖垮 M6 进度或引入环境兼容灾难。 | 某平台本地安装缺少系统依赖（如无 userns 权限的容器宿主机）、沙箱启动报错导致工具全面瘫痪。 | ① 抽象统一 `SandboxBackend` 策略接口，按宿主能力在启动体检（`elysia doctor`）中探测并明确汇报隔离级别；<br>② 优先支持 Linux `bubblewrap` 与跨平台可选 Docker 容器后端。 | 当宿主无法提供 OS 级沙箱时，**绝不静默裸跑**：自动降级为“严格工作目录白名单 + 禁执行类工具或全部强制人工审批（Fail-Closed）”，并在 WebUI 醒目标示当前隔离等级。 |
| **R08** | **多端审批并发与流式投影状态分裂** | 中 / 高 | 聊天群卡片与 WebUI 同时展示同一张待审批单，管理员可能在毫秒内双端同时点击；或弱网环境下 IM 平台重推同一条按钮回调，若无幂等与原子锁会触发工具重复执行。 | 同一 `tool_call_id` 出现两次执行记录、群内卡片状态与 WebUI 列表状态长期不一致。 | ① `agent_approvals` 设 `UNIQUE(session_id, turn_id, tool_call_id)` 幂等键；<br>② 审批更新强制走单条原子 CAS（`WHERE id = ? AND status = 'pending'`）；<br>③ StreamHub 统一单源广播 `agent/approval-resolved` 同步双端并支持 `lastSeq` 补洞。 | 回调重复投递直接返回幂等已决提示；若某端卡片因平台限制无法编辑撤回，补发一条简洁文本回执（“该审批已由管理员 X 批准/拒绝”）消除歧义。 |
| **R09** | **配置热更写盘损坏（含 Windows 锁句柄）与误配锁死** | 中 / 高 | 直接覆盖写配置在断电或 Windows 杀毒软件短暂锁文件时易产生 0 字节损坏文件；管理员误填非法配置也可能导致下次启动反复失败。 | `CONFIG_WRITE_LOCKED` 错误、`CONFIG_SYNTAX_ERROR` 阻断启动、备份目录出现异常写入失败。 | ① 强制走“备份 → 同目录 `.tmp` → `fsync` → 原子 `rename` + 10 次线性退避 Windows 重试”；<br>② 写入前先过 Zod 全量预校验；<br>③ WebUI 独立于 DB 与业务插件运行。 | 写入失败自动回滚保留原文件；若文件被外部手工改坏，支持 `elysia start --safe-mode` 仅拉起常驻 WebUI，让管理员在线对照 `data/backups/config/` 一键还原历史版本。 |
| **R10** | **第三方插件质量参差导致的进程拖垮或越权写表** | 高 / 中 | 社区插件可能抛出未捕获异步异常、在插件内死循环或企图越权修改框架核心 12 张表，危及整个 Bot 实例稳定性与数据完整性。 | 单插件频繁进入 `FAILED`、出现 `unhandledRejection`、插件迁移校验抛出前缀越权错误。 | ① Cordis Fiber `FAILED` 单向阀门杜绝崩溃重启死循环；<br>② 第三方建表迁移强制 `<plugin_short_name>__` 双下划线前缀与严格单语句 SQL 守卫校验；<br>③ 中间件与工具统一包在 `try/catch` + `MAX_DEPTH` + 超时熔断内。 | 故障插件自动局部隔离并推送诊断堆栈到 WebUI，其余插件与核心聊天不受影响；管理员可直接在 WebUI 禁用该 `entry`（L1 毫秒级卸载）并一键回滚配置。 |
| **R11** | **B 站开放平台协议/风控变更与 `7007`/`7008` 场次冲突** | 高 / 高 | B 站开放平台长链鉴权、Web WBI 签名或发弹幕风控策略存在不定期变更；主播刷新身份码触发 `7007` 失效，进程强杀未及时调 `appEnd` 或多端同连单房间则引发 `7008` 重复开启冲突。 | 建连返回 `7007`（身份码失效）、`7008`（插件重复开启）或 `8002`（项目无权限），发射 `bililive/code-expired`；`hybrid`/`web` 出站弹幕连续返回风控限流或 WBI 握手失败。 | ① `adapter-bililive` 严格按错误码分类处置：`7007`/`8002` 立即停止重试并标 `needsAction: true`，杜绝无效轰炸 `appStart` 致封号；<br>② 插件停用/重载/关机经 `ctx.effect` LIFO 强制调用 `appEnd` 释放 `game_id`，根治遗留场次冲突；<br>③ 出站实施 `sendIntervalMs` 限流与三层防回声守卫，并支持 `open`/`hybrid`/`web` 三模 L1 热切。 | 遇 `7007`/`7008` 暂停自动重连并在导播台明确提示更新身份码或关闭主播中心冲突场次；Web 发弹幕风控时将 `hybrid` 一键降级为 `open` 合规只读（保留 TTS/Live2D/OBS 字幕输出）；`web` Cookie 失效时自动降级为匿名只读 `degraded` 态。 |
| **R12** | **C++20 音频执行器跨平台解码、Cubism WebGL SDK 许可隔离与音频设备热拔插断流** | 中 / 高 | `native/audio-executor` 横跨 Windows（WASAPI + Media Foundation）、macOS（CoreAudio + AudioToolbox）、Linux（PulseAudio/ALSA + 可选 `ffmpegPath`）三端音频后端与 AAC/M4S 解码差异；Live2D Cubism WebGL Core（`live2dcubismcore.min.js`）受专有许可限制严禁入库；直播中拔插声卡/耳机易引起音频断流。 | CMake 三端编译失败或缺失解码器；执行器 `system.ping` 连续 2 次超时触发 `audio/executor-state = error`；播放突发 `player.ended(reason='error')`；或离线环境无法拉取且本地未缓存 `sdkDir/live2dcubismcore.min.js`。 | ① `native/audio-executor` 构建与核心 TS 仓解耦，内置 OS 原生 AAC/M4S 解码并配可选 `ffmpegPath` 兜底；<br>② 音频执行器严格无状态且仅绑 `127.0.0.1` + 环境变量 `ELYSIA_AUDIO_TOKEN`，崩溃按 5s→60s 指数退避重拉；<br>③ `plugin-live2d` 改用跨平台 WebGL2 渲染（零 C++ 图形执行器），后端自动拉取并原子落盘缓存 `live2dcubismcore.min.js` 至本地 `sdkDir`（高级配置可自定义目录与镜像），离线缺失时诚实回退 `webgl-preview`（仓库零专有 SDK 提交）。 | 音频执行器崩溃或宿主无原生编译环境时仅局部降级 `plugin-audio`，绝不影响主进程与 WebUI；`plugin-live-studio` 按可选依赖优雅退化（无 Live2D 仍跑弹幕+TTS+OBS 字幕，音频设备拔除后自动切回系统默认设备并恢复点歌/TTS 队列）。 |
| **R13** | **直播高密度弹幕洪峰触发 SQLite 写锁或误与常规 `ctx.fusion` 双重触发 LLM** | 高 / 高 | 直播高峰期每秒涌入数十条弹幕/点赞/进房事件：逐条同步落库会瞬间打满 SQLite 写锁拖慢全站；同时直播弹幕经 `protocol/message` 进入 `ctx.runtime`，若未与常规群聊 `ctx.fusion` 做好通道归属互斥，会造成同一批弹幕同时被 `ctx.fusion` 与 `plugin-live-studio` 的 `AdaptiveBatcher` **双重触发 LLM**，引发 Token 翻倍与自抢话。 | 日志出现 `SQLITE_BUSY` 或写事务 P99 `> 100ms`；同一直播间短时间内产生常规会话与 `live:bililive:<roomId>:<sessionId>` 两条并发 `Turn`，LLM 调用量翻倍。 | ① `adapter-bililive` 对观众统计与事件归档实施 **2 秒节流批量落库**，30Hz 音频电平与在线人数纯内存扇出，绝不落库亦不入 WebUI 环形缓冲；<br>② `plugin-live-studio` 纳管直播间时强制与 `ctx.fusion` 互斥（将对应 `bililive` 频道的常规聊天唤醒置为托管/关闭），确保认知只走 `InstantRuleEngine`（零 Token 截断）→ `AdaptiveBatcher` 单通道；<br>③ 启用 `highDensityThresholdPerMin` 自降频与 `live.stay_silent` 主动闭嘴工具。 | 洪峰超限时自动切入高密度节流档（拉长攒批间隔、仅保留 SC/上舰/房管与抽样弹幕），并支持导播台一键 `pauseAiAutoReply(true)` 降级为纯零 Token 即时规则 + 点歌模式；长期多直播间高并发场景无缝切换 `database.dialect = "postgres"` 至 PostgreSQL 16+。 |

---

## 六、延伸阅读

- 分层测试策略、G1~G6 质量门禁与 SemVer 规范：[50-testing-and-quality.md](./50-testing-and-quality.md)
- 总体系统架构与 Bot×Agent 融合全景：[10-system-architecture.md](../10-architecture/10-system-architecture.md)
- Monorepo 仓库结构与 6 条硬依赖红线：[12-repo-and-file-structure.md](../10-architecture/12-repo-and-file-structure.md)
- 全链路生命周期与崩溃恢复细节：[13-lifecycle.md](../10-architecture/13-lifecycle.md)
- 数据库 12 张核心表与四分存储迁移引擎：[30-database-schema.md](../30-data/30-database-schema.md)、[31-storage-and-migrations.md](../30-data/31-storage-and-migrations.md)
- B 站直播 Vtuber 官方插件套件总览：60-vtuber-suite-overview.md (`Elysia-Vtuber/docs/60-vtuber-plugins/60-vtuber-suite-overview.md`)
