# 11 · 技术选型与深度论证（Tech Stack & ADRs）

> **一句话总结**：Elysia-AI 的技术选型坚持“**拥抱原生标准、复用成熟重器、拒绝自造低价值轮子、把底座风险锁进单点隔离壳**”四条原则——在保证 Node 24 原生直跑与高工程确定性的同时，让一份 Zod Schema 同时驱动配置校验、WebUI 表单和 LLM 工具定义。
>
> **生活化类比**：造一辆能上高速也能越野的现代混动车，**不该自己炼钢、自己搓轮胎、自己手写 ABS 芯片**。你应当直接采购经过赛场验证的底盘核心（Cordis v4，锁定精确版本加装关键加固补丁），用一套通用螺栓规格（Zod v4 + Standard Schema）连接全车零件，选最稳妥的变速箱（Kysely + SQLite/PG）与车机交互座舱（Hono + React 19），把全部研发精力花在真正独一无二的混动动力总成（Bot × Agent 原生融合）上。

---

## 0. 全局选型速查总表

| 领域 | 最终选型 | 一句话理由 |
|---|---|---|
| 运行时与语言 | Node.js ≥ 24.9 + TypeScript 5.9 + 纯 ESM + `erasableSyntaxOnly: true` | 零转译原生直跑 `.ts`、单一模块制式、彻底告别装饰器与 `enum` 打包黑盒 |
| 插件底座 | 精确锁定 `cordis@4.0.0-rc.12` + 最小 `pnpm patch` + `@elysia-ai/kernel` 隔离外观 | 避免盲目 vendor 9 个包的维护泥潭，又用最小补丁封死 Fiber 并发竞态 |
| 配置与 Schema | JSONC（`jsonc-parser`）+ **Zod v4** | 彻底告别 YAML 坑；一份 Schema 同时满足配置校验 / 前端表单 / LLM 工具三合一 |
| 数据库与查询 | Kysely + `better-sqlite3`（默认）+ 可选 `pg` | 类型安全、显式迁移、零代码生成黑盒、开箱即用单文件且可平滑升级 PG |
| Web 宿主与通信 | Hono + `@hono/node-server` + `ws` | 现代轻快、原生 Web Standard API，绝不手写 `node:http` 路由与静态托管轮子 |
| 日志与可观测性 | Pino（薄封装挂接 Cordis `LoggerService` exporter）+ 1000 条环形缓冲 + 可选 OTel | 兼得插件级来源归因、WebUI 实时回放、极致吞吐与标准企业级观测出口 |
| WebUI 前端 | React 19 + Vite 7 + TanStack Query + Zustand + Tailwind CSS v4 + Radix/Base UI + `motion/react` + `@tanstack/react-virtual` + 自研轻量 `SlotCore` + MCP Apps 沙箱 iframe | 高性能局部刷新、物理克制动效、万级日志/弹幕虚拟滚动、无障碍开箱即用、插件 UI 可控扩展且安全隔离 |
| 工程工具链 | pnpm 10 workspace + `tsdown` + `vitest` + Biome + TS AST 架构门禁 | 严格依赖隔离、极速打包、同构 TS 测试与自动化风格/6 条依赖红线门禁 |
| 可选原生音频执行器（`native/`） | C++20 + CMake + `miniaudio.h` / `stb_vorbis.c` + OS 原生解码（Windows Media Foundation / macOS AudioToolbox）+ 可选 `ffmpegPath` CLI 兜底 + 本地 WS JSON-RPC 2.0（Live2D 统一使用跨平台 WebGL2 渲染，零 C++ 图形执行器） | 仅实时音视频 / Live2D 垂直套件按需使用；纯无状态进程隔离，普通 IM Bot 用户零编译零安装负担 |

---

## 1. 运行时与语言：Node ≥ 24.9 + TypeScript 5.9 + 纯 ESM + `erasableSyntaxOnly`

### 1.1 要解决什么问题
1. 消灭 Koishi v3 时代 CJS/ESM 双格式打包带来的双重 `instanceof` 故障、幽灵模块与 `require.cache` 清理陷阱；
2. 开发期与脚本期能够直接运行 `.ts` 源码（无需每次改一行代码都等待全仓编译）；
3. 避免语法糖（如 `enum`、实验性装饰器）在不同构建器（tsc / esbuild / tsdown / Node 原生执行）下产出不一致的运行时行为。

### 1.2 候选方案对比

| 候选方案 | 原生跑 `.ts` | ESM 纯净度 | 生态兼容 | 维护与心智成本 |
|---|---|---|---|---|
| Node 20/22 + CJS/ESM 双构建 | 需 `tsx`/`ts-node` 外部加载器 | 差（双份产物易互操作爆雷） | 高 | 高（配置繁琐、导出映射复杂） |
| Bun / Deno 运行时 | 原生支持 | 好 | 中（原生 addon 如 `better-sqlite3` 与社区适配器偶发边界差异） | 中（增加部署端解释成本） |
| **Node ≥ 24.9 + TS 5.9 + 纯 ESM + `erasableSyntaxOnly: true`** | **原生内置 type-stripping，默认开启** | **纯 ESM，零双格式包袱** | **极高（Node 生态标准基线）** | **低（源码即运行时语义）** |

### 1.3 最终选型与硬编码红线
- **运行时**：`engines.node >= 24.9.0`（对齐 Cordis v4 与现代 Node 原生 type-stripping 稳定线）。
- **模块制式**：全仓 `package.json` 强制 `"type": "module"`，`tsconfig` 强制 `module: "NodeNext"`、`moduleResolution: "NodeNext"`、`verbatimModuleSyntax: true`、`erasableSyntaxOnly: true`。
- **关键决策 1：为什么严禁 `enum` / `const enum` 与 `@Inject` 装饰器？**
  - Node 24 原生 type-stripping 的原理是**原地擦除类型注释、不生成任何新的运行时 JS 代码**。
  - `enum` / `const enum` 和装饰器（含 TC39 Stage-3 装饰器 `@Inject`）都需要编译器**改写 AST 并生成运行时代码**，在 Node 原生直跑时会直接报语法错误，并触发 `erasableSyntaxOnly: true` 编译拦截。
  - 替代写法更清晰、零魔法：
    - 常量枚举统一使用 `export const FiberStatus = { PENDING: 'pending', ACTIVE: 'active', ... } as const; export type FiberStatus = (typeof FiberStatus)[keyof typeof FiberStatus];`；
    - 插件依赖声明统一使用 `definePlugin({ inject: ['db', 'protocol'] as const, Config, apply })` 或服务类的 `static readonly inject = [...] as const`（详见 [20-plugin-and-service-api.md](../20-conventions/20-plugin-and-service-api.md)）。
- **关键决策 2：为什么不强开 `isolatedDeclarations: true`？**
  - `isolatedDeclarations` 要求所有导出函数和导出变量**手动写出完整显式返回类型**，这对重度使用 **Zod v4** 组合推导（如 `export const ConfigSchema = z.object({ ... })`、`z.infer<typeof ConfigSchema>`）的代码是灾难性的折磨——开发者被迫把同一个 Schema 手抄两遍。
  - 本仓包数量克制（8 个核心包 + 官方插件），`tsdown` 结合 `tsc --noEmit` 与项目引用增量类型检查已足够快，因此**明确不开 `isolatedDeclarations`**，换取 Zod 驱动的单一类型真相源体验。

### 1.4 明确代价与应对
- **代价**：不兼容老旧 Node 18/20 运行环境；无法直接无修改运行 CJS 遗留 Koishi 插件。
- **应对**：通过 Docker 官方镜像（预装 Node 24 LTS）与 `@elysia-ai/starter` 降低部署门槛；在 [01-vision-and-positioning.md](../00-overview/01-vision-and-positioning.md) 中明确全新干净契约，不背负 CJS 历史包袱。

---

## 2. 插件底座：Cordis v4 引入策略深度论证（核心 ADR）

### 2.1 要解决什么问题
Elysia-AI 需要一套经过生产级验证的插件生命周期与依赖注入底座（可逆 `effect`、反应式 `Fiber`、依赖序销毁、`isolate`/`intercept` 作用域）。Cordis v4 完美契合需求，但当前处于 RC 阶段（`4.0.0-rc.12`），且社区标杆项目 DeepSeek Harness（`dsh`）采取了全量源码 vendor 7~9 个包并维护 24 条本地修改的激进策略。Elysia-AI 必须做出理性的引入决策。

### 2.2 源码实核结论（为什么不盲目照搬 `dsh` 全量 vendor）

我们对上游 `cordis@4.0.0-rc.12` 与 `dsh`（基于 `rc.7` 的 24 条本地补丁）进行了逐行源码对账，核心实核事实如下：
1. **`rc.12` 已原生吸收近半数 `dsh` 历史补丁**：包括依赖序销毁（`rc.11`）、`FAILED` 单向阀门（`rc.8`）、`epoch` 版本化与并发收敛（`rc.11`）、`internal/config` 解析/持久化拆分（`rc.11`）等，早期 `rc.7` 的大部分痛点已在上游解决。
2. **Elysia-AI 根本不需要 vendor 周边 7 个包**：
   - `dsh` 之所以要 vendor `schemastery`、`cosmokit`、`plugin-include`、`plugin-loader`、`plugin-hmr`、`plugin-group`、`plugin-timer`，是因为它深度绑定了 YAML 补丁叠层（`!!js`）与 `schemastery.volatile()`；
   - Elysia-AI 配置采用 **JSONC + Zod v4**（无需 `schemastery`、无需 YAML `plugin-include`），定时任务走持久化 `ctx.scheduler`（无需 `plugin-timer`），配置热更新走自研 `ctx.config` + `ctx.loader`（L0/L1/L2 三级分流），**真正需要复用的只有 `cordis` 核心包本身（仅 ~1900 行代码）**！
3. **`rc.12` 源码实核仍缺失的关键点集中在 V6 并发加固与少量导出**：
   - 经对账，`rc.12` 的 `fiber.ts` 在极端并发重入场景下仍值得补齐 `dsh` V6 的 3 项防重入加固：
     1. **清理期拒绝新副作用**：当 owner Fiber 已处于 `UNLOADING` 状态时，拒绝创建新的 `effect`，防止清理钩子中意外注册的副作用逃逸出本次卸载快照；
     2. **setup 失败与包装器注册时序**：在 `effect` setup 体运行前先登记 owner 列表包装器，确保同步/异步 setup 中途抛错时已收集的清理函数立即完整回滚；
     3. **子 Fiber 注册与观察者隔离**：子 Fiber 在插件发布前先领取父级 disposer，并在 teardown 通知链路中逐观察者捕获异常，避免单个回调报错饿死同级清理。
   - 此外补齐必要的类型与内部状态诊断只读导出，供 `@elysia-ai/kernel` 构建无闪烁诊断视图。

### 2.3 候选方案对比

| 维度 | 方案 A：直接 npm 浮动版（`^4.0.0-rc.12`） | 方案 B：`dsh` 式全量源码 vendor（7~9 个包 + rescope 脚本） | **方案 C（最终选型）：精确锁版本 `cordis@4.0.0-rc.12` + 最小 `pnpm patch` + `@elysia-ai/kernel` 隔离外观** |
|---|---|---|---|
| **底座稳定性** | 差（RC 阶段小版本含破坏性变更，随时翻车） | 极高（完全可控） | **极高（版本号精确锁死，补丁版本受 Git 审计算术级管控）** |
| **并发安全** | 缺 V6 极端重入加固 | 完备 | **完备（通过最小 `patches/cordis@4.0.0-rc.12.patch` 精确打入）** |
| **上游同步成本** | 低 | 高（需维护 rescope 工具与近万行同步冲突） | **极低（上游合入 V6 后直接删减对应 patch 片段即可升级）** |
| **包体积与心智** | 轻 | 重（被迫背负 `schemastery`/`cosmokit` 等无关包） | **极轻（仅引入 `cordis` 核心单包，所有业务代码只见 `@elysia-ai/kernel`）** |
| **可逆退出成本** | 高（业务代码满地 `import 'cordis'`） | 中 | **极低（单口封装在 `kernel`，必要时可无感切换为源码 vendor）** |

### 2.4 最终选型与未来升级源码 Vendor 的 3 条量化触发条件
- **最终选型**：采用 **方案 C**——在 `packages/kernel/package.json` 中精确锁定 `"cordis": "4.0.0-rc.12"`（无 `^`、`~`），在仓库根目录 `patches/cordis@4.0.0-rc.12.patch` 中维护最小化 V6 并发加固补丁，并立下架构红线：**除 `@elysia-ai/kernel` 外，全仓禁止直接 `import 'cordis'`**。
- **架构逃生阀——何时触发升级为局部源码 vendor（满足以下任一条量化指标即立项切换）**：
  1. **补丁膨胀阈值**：`patches/cordis@*.patch` 累计净变更超过 **250 行** 或触及超过 **3 个核心源码文件**，说明补丁维护成本已超过源码内嵌；
  2. **上游滞后或分叉阈值**：我们向上游提交的 P0/P1 级稳定性修复或关键能力 PR 超过 **60 天** 未合入，或上游正式版路线与 Elysia-AI 的纯 ESM / 调度模型产生不可调和的架构分歧；
  3. **供应链停更阈值**：上游仓库连续 **180 天** 无维护提交且仍停留在 RC 阶段，导致安全漏洞或新版本 Node 兼容性无人兜底。

> 由于所有业务包均只依赖 `@elysia-ai/kernel` 导出的受控外观 API，即便未来触发上述条件将 `cordis` 迁入 `vendor/cordis`，上层 7 个核心包与所有官方/社区插件也**无需修改一行业务代码**。

### 2.5 明确代价与应对
- **代价**：`cordis` 升级时需要人工复核 `pnpm patch` 是否冲突；不能直接把 `cordis` 私有未导出字段泄露给插件作者。
- **应对**：为 `patches/cordis@4.0.0-rc.12.patch` 配备专项回归单测（放在 `packages/kernel/test/fiber-concurrency.test.ts`），每次升级版本先跑通并发重入测试套件；在 `@elysia-ai/kernel` 中提供完备的公开类型与诊断接口。

---

## 3. 配置与 Schema：JSONC + Zod v4（三合一超级枢纽）

### 3.1 要解决什么问题
解决 Koishi 时代 YAML 配置的五大顽疾（详见 [02-koishi-pain-points.md](../00-overview/02-koishi-pain-points.md)）：
1. 缩进敏感、字符串类型暗转（如群号数字被解析为 Number 导致过滤器静默失效）、写回丢失注释与排版；
2. 配置校验用一套 Schema（Schemastery）、前端自动生成表单用另一套、给 LLM 描述工具参数又手写一遍 JSON Schema，三处漂移维护地狱；
3. 对 AI Agent 自我读取或辅助编辑配置极不友好。

### 3.2 候选方案对比

| 维度 | YAML + Schemastery | JSON5 / TOML + TypeBox | **JSONC（`jsonc-parser`）+ Zod v4** |
|---|---|---|---|
| **注释保留与无损写回** | 差（常见库写回丢注释或格式崩坏） | TOML 嵌套深时极难读 | **极佳（`jsonc-parser` 提供 `modify`/`applyEdits` 精确局部编辑，100% 保留用户注释与排版）** |
| **类型暗转风险** | 高（`off`/`yes`/长数字暗坑多） | 低 | **零（严格 JSON 值语义）** |
| **Standard Schema V1** | 支持 | 需适配层 | **原生支持（Cordis v4 直接识别）** |
| **JSON Schema 生成** | 需第三方转换 | 原生 | **Zod v4 原生内置 `z.toJSONSchema()`** |
| **TS 开发者心智与生态** | 仅限 Koishi 小圈子 | 偏繁琐 | **TS 社区事实标准，零学习成本** |

### 3.3 最终选型：“一份 Zod v4 Schema，三处复用”
- **配置文件格式**：主配置采用 `elysia.config.json`（实际按 **JSONC** 解析，允许 `//`、`/* */` 注释与尾随逗号），由微软开源的 `jsonc-parser` 负责解析、精准行列定位（`offset → line:column`）以及无损局部写回（详见 [22-config-and-secrets.md](../20-conventions/22-config-and-secrets.md)）。
- **Schema 引擎**：全仓统一采用 **Zod v4**，实现**三合一单一真相源**：
  1. **后端配置与入参校验**：直接满足 Cordis v4 的 Standard Schema V1 规范，校验失败自动把 `issue.path` 映射回 `elysia.config.json` 的准确行列号；
  2. **WebUI 动态表单生成**：通过 Zod v4 原生 `z.toJSONSchema()` + 轻量 UI 元数据注册（`z.meta({ title, description, secret, reloadTier })`）直接驱动前端表单渲染，告别手写配置页；
  3. **LLM 工具与指令参数定义**：同一份 Zod Schema 同时服务于 `ctx.commands` 参数解析、`ctx.agent` 工具参数校验以及向 Anthropic / OpenAI 发送的 Tool JSON Schema。

### 3.4 明确代价与应对
- **代价**：JSONC 不支持类似 YAML 的锚点引用（`&anchor`）与多行裸文本块；Zod v4 的部分复杂 `.transform()` 无法无损转成纯 JSON Schema。
- **应对**：大段系统提示词/模板放独立的 Markdown/文本文件引用，不硬塞进配置字段；配置与工具 Schema 规范约定仅使用可序列化 JSON 原语子集，并由单元测试校验所有官方 Schema 均可无报错通过 `z.toJSONSchema()`。

---

## 4. 数据库与查询构建器：Kysely + `better-sqlite3`（默认）+ 可选 `pg`

### 4.1 要解决什么问题
1. 个人与中小团队需要**零外部服务依赖、开箱即用**的嵌入式持久化存储（12 张核心表，涵盖用户身份与合并改绑失败队列、频道路由、权限策略、定时任务、Agent 事件溯源日志与审批记录；插件表按需隔离扩展）；
2. 中大型团队或多节点/重负载场景需要平滑升级到 **PostgreSQL**；
3. 必须告别动态 ORM 的隐式自动建表和运行时魔法，做到**类型安全、SQL 透明、迁移显式可回滚**。

### 4.2 候选方案对比

| 候选方案 | 零配置 SQLite | PostgreSQL 支持 | 类型安全与 SQL 透明度 | 迁移可控性 | 额外工具/运行时包袱 |
|---|---|---|---|---|---|
| **Minato（Koishi 体系）** | 需额外驱动 | 支持 | 中（自定义查询 DSL，复杂聚合与事务受限） | 弱（隐式 `extend` 自动改表，易产生不可控结构漂移） | 绑定 Koishi 小生态，社区资料少 |
| **Prisma** | 支持 | 支持 | 高 | 高 | **重**：需独立 Rust Query Engine 二进制与 `prisma generate` 代码生成步骤，不利于插件动态扩展 |
| **Drizzle ORM** | 支持 | 支持 | 高 | 中高 | API 迭代偏激进，多方言共用一套静态 Schema 定义时 SQLite/PG 类型适配较繁琐 |
| **Kysely + `better-sqlite3` / `pg`** | **原生一流（WAL 模式极致并发读）** | **原生一流** | **极高（纯 TS 类型安全 SQL 构建器，所写即所发 SQL）** | **极高（标准显式版本迁移 `schema_migrations`）** | **极轻（纯 TS 零二进制引擎、零代码生成）** |

### 4.3 最终选型
- **查询构建器**：**Kysely**（纯 TypeScript 类型安全 SQL Query Builder），配合严格定义的 `DatabaseSchema` 类型覆盖 12 张核心表（详见 [30-database-schema.md](../30-data/30-database-schema.md)）。
- **默认驱动**：`better-sqlite3`（同步 C++ 绑定，开启 `WAL`、`busy_timeout = 5000`、`foreign_keys = ON`，单文件 `data/elysia.db` 零配置即可支撑高频 `agent_events` 写入）。
- **可选生产驱动**：`pg`（PostgreSQL 连接池），通过 `elysia.config.json` 的 `database.dialect: "postgres"` 无缝切换。

### 4.4 明确代价与应对
- **代价**：`better-sqlite3` 包含原生 C++ 模块（在冷门平台/新 Node 版本下需预编译二进制或构建工具）；Kysely 不自动生成关系对象嵌套 hydration。
- **应对**：发布与文档明确锁死 Node 24 LTS（`prebuild-install` 覆盖全主流 OS/Arch），同时预留 `node:sqlite`（Node 24 内置稳定后）作为零原生编译降级驱动适配点；12 张核心表的仓储层封装在各自所属模块内部，屏蔽 SQL 方言差异（如 `JSONB` vs `TEXT JSON`、自增 ID 与时间格式，详见 [31-storage-and-migrations.md](../30-data/31-storage-and-migrations.md)）。

---

## 5. Web 宿主与通信：Hono + `@hono/node-server` + `ws`

### 5.1 要解决什么问题
`@elysia-ai/webui`（控制平面）和协议层的 Webhook / Satori Server 端点需要一个高性能、类型友好、支持静态资源托管、REST API、SSE 与双向 WebSocket 的现代 Web 宿主。

### 5.2 候选方案对比

| 候选方案 | 路由与中间件体验 | Web Standard 兼容性 | 包体与性能 | 维护风险 |
|---|---|---|---|---|
| 手写 `node:http` + 自写路由/静态托管 | 极差（边界条件多：路径穿越、ETag、Range、MIME） | 无 | 高 | **极高（典型低价值造轮子）** |
| Koa（Koishi 现用） | 中（老派生态停滞，类型推导弱） | 无 | 中 | 中高 |
| Fastify | 强 | 弱（自有 Request/Reply 体系） | 极高 | 中（插件封装模型与 Cordis 易叠床架屋） |
| **Hono + `@hono/node-server` + `ws`** | **极佳（轻量洋葱中间件、原生 TS 强类型）** | **100% Web Standard `Request`/`Response`** | **极高、零冗余依赖** | **极低（现代 TS 社区头部事实标准）** |

### 5.3 最终选型
- **HTTP 宿主**：**Hono** + **`@hono/node-server`**，统一承载 WebUI REST API、静态构建产物托管、健康检查 `/healthz` 以及插件注册的 Webhook 路由（插件注册路由本身也是 Cordis 可逆 `effect`，卸载即注销）。
- **实时双向通道**：**`ws`**（挂载在同一个 HTTP Server 的 `upgrade` 事件上），统一承载控制平面诊断日志流、Fiber 状态快照、`StreamHub` 实时推理帧与跨端审批交互，支持 `lastSeq` 断线自动补洞。
- **铁律**：**坚决拒绝手写 `node:http` 路由解析、Body 解析与静态文件托管逻辑**。

### 5.4 明确代价与应对
- **代价**：Hono 的静态文件与 WebSocket 在 Node 环境下需分别配合 `@hono/node-server/serve-static` 与 `ws` 挂载，而非完全一体化。
- **应对**：由 `@elysia-ai/webui` 封装统一的 `WebServerHost`，对外提供强类型的 `registerRoute()` 与 `registerWsTopic()`，所有安全基线（CORS、Origin 校验、本地鉴权中间件、防路径穿越）在宿主层统一兜底。

---

## 6. 日志与可观测性：Pino + Cordis 环形缓冲 + 可选 OpenTelemetry

### 6.1 要解决什么问题
1. 每个插件的日志需要自动归因到来源插件（Cordis def-site），不能混成一锅无头浆糊；
2. 管理员打开 WebUI 塔台就能立即回看最近 1000 条结构化日志与错误调用栈，即使没有接任何外部日志平台；
3. 高并发群聊与 Agent 流式推演不能被同步 `console.log` 拖垮主事件循环，同时生产部署需要能对接标准企业级监控（Grafana / Jaeger / Datadog）。

### 6.2 候选方案对比

| 候选方案 | 吞吐性能 | Cordis 插件归因 | WebUI 零配置回放 | 企业级标准追踪 |
|---|---|---|---|---|
| 仅 `console` / Koishi `reggol` | 中 | 支持 | 需额外桥接 | 弱（无标准 Trace 生态） |
| Winston | 偏慢（同步格式化开销高） | 需二次包装 | 需自建缓冲 | 需社区插件 |
| **Pino 薄封装挂接 Cordis `LoggerService` exporter + 1000 条环形缓冲 + 可选 OTel** | **极高（Node 生态最快 JSON 日志引擎）** | **100% 原生继承 Cordis `LoggerService`（带 `WeakRef<Fiber>` 来源）** | **开箱即用（复用内核 1000 条环形缓冲）** | **原生支持 OpenTelemetry OTLP 可选导出** |

### 6.3 最终选型
- **入口统一**：所有业务代码和插件只调用 `ctx.logger('scope')`（Cordis v4 内置 `LoggerService`），不直接 `import pino`；
- **三路 Exporter 挂接**（全部由 `@elysia-ai/kernel` 在 P0 阶段装配）：
  1. **内存环形缓冲 Exporter（默认开启，容量 1000 条）**：供 `ctx.webui` 塔台实时订阅与首次打开回放；
  2. **Pino 落地 Exporter（默认开启）**：开发期走 `pino-pretty` 友好彩色输出，生产期输出高吞吐 NDJSON 到 stdout 及 `data/logs/`（支持按天/大小轮转），并在出口处强制执行**敏感凭据脱敏过滤器**（密钥永不落盘）；
  3. **OpenTelemetry Exporter（默认关闭，配置开启）**：通过 `@opentelemetry/api` 标准埋点，将一条消息从入站 → 过滤器 → Agent Turn → LLM 请求 → 工具执行的完整 `traceId` / `spanId` 导出至任意 OTLP 后端。

### 6.4 明确代价与应对
- **代价**：引入一层 Cordis → Pino 桥接存在微小的对象封装开销。
- **应对**：严格在 `LoggerService` 级别前置日志等级过滤（低于当前 `level` 的日志不构造 Pino payload），并对高频流式 delta 帧采用独立调试级别 `trace`（默认关闭）。

---

## 7. 前端技术栈：React 19 + Vite 7 + 轻量化现代工作台

### 7.1 要解决什么问题
彻底解决 Koishi WebUI 痛点（配置变动频繁触发整页重载、Vue 旧包生态割裂、复杂过滤器表单交互晦涩），同时支持两大新时代需求：
1. **流式 Agent 实时交互**：高帧率 Markdown / 代码块 / 思维链折叠 / 审批卡片无卡顿渲染；
2. **插件 UI 可控扩展与 MCP Apps 交互卡片**：官方或第三方插件可以往侧边栏、仪表盘或聊天区挂接扩展面板，且不能破坏宿主样式或窃取管理员会话。

### 7.2 候选方案对比

| 维度 | Vue 3（Koishi 现用） | 重型组件库全家桶（AntD / MUI） | **React 19 + Vite 7 + TanStack Query + Zustand + Tailwind CSS v4 + Radix/Base UI + `motion/react` + `@tanstack/react-virtual` + 自研轻量 `SlotCore` + MCP Apps 沙箱 iframe** |
|---|---|---|---|
| **AI/Agent 生态与组件** | 中 | 偏重传统后台表格，定制流式对话体验费力 | **极强（AI 交互生态、MCP Apps UI 事实首选）** |
| **包体与首屏性能** | 中 | 差（动辄数 MB，主题覆盖难） | **极佳（Tailwind v4 按需零运行时开销 + Headless 原语树摇干净）** |
| **实时状态管理** | Pinia | 需另配 | **TanStack Query（服务端状态缓存/自动重拉）+ Zustand（高频 WS 流式帧精准切片订阅，零无关重渲染）** |
| **插件 UI 扩展复杂度** | 强耦合联邦构建（易随插件崩） | 无 | **轻量自研 `SlotCore`（声明式插槽注册）+ MCP Apps 沙箱 `iframe`（彻底安全隔离）** |

### 7.3 最终选型与架构亮点
- **基础框架与构建**：**React 19** + **Vite 7**（产物由 `@elysia-ai/webui` 直接静态托管，零运行时前端编译负担）。
- **状态双分治**：
  - **TanStack Query**：管理 REST 类服务端数据（配置树、插件列表、频道规则、历史会话、数据库只读视图），负责缓存失效与后台静默刷新；
  - **Zustand**：管理高频 WebSocket 实时状态（日志流、在线 Bot 心跳、Agent 流式文本缓冲、未决审批队列），通过细粒度 selector 确保“一个频道吐字不会导致侧边栏重渲染”。
- **样式与无障碍交互**：**Tailwind CSS v4** + **Radix / Base UI** 无障碍 Headless 原语（键盘导航、Dialog 焦点锁定、Popover/Select 无障碍属性开箱达标），配合全站统一的现代无卡片 Studio 发丝线视觉语言（详见 [442-frontend-and-extensions.md](../40-modules/webui/442-frontend-and-extensions.md)）。
- **物理动效与万级虚拟滚动**：**`motion/react`**（物理弹簧过渡与 `layoutId` 共享布局动效，自动尊重 `prefers-reduced-motion`）+ **`@tanstack/react-virtual`**（支撑万级实时日志台与高密度直播弹幕时间线的 60fps 虚拟滚动，杜绝 DOM 节点膨胀）。
- **双轨插件 UI 扩展**：
  1. **轻量自研 `SlotCore`**：内置模块与信任的一方插件通过极简声明式插槽（如 `nav.sidebar`、`dashboard.cards`、`channel.inspector`、`chat.toolbar`）注册组件，**不再复刻 `dsh` 的 69 个碎包体系**，严控前端构建复杂度；
  2. **MCP Apps 安全沙箱 `iframe`**：第三方工具或 MCP Server 返回的富交互 UI 卡片（如图表、表单、预览器）一律在受限 `sandbox` 属性的 `iframe` 内渲染，通过受控 `postMessage` 协议与宿主通信，**禁止接触控制平面 Cookie/Token 与宿主 DOM**。

### 7.4 明确代价与应对
- **代价**：第三方插件无法在运行时动态注入任意未编译的 React TSX 代码到宿主页面。
- **应对**：90% 插件的配置页由 **Zod v4 → JSON Schema 动态表单引擎**零前端代码自动生成；其余需要富交互面板的插件通过标准 **MCP Apps 沙箱 `iframe`** 或声明式 Schema 卡片提供能力，安全与开发体验兼得。

---

## 8. 构建、测试与 Monorepo 工具链

### 8.1 要解决什么问题
管理 8 个核心包 + 官方插件 + 2 个应用之间的严格分层依赖，确保：依赖无幽灵提升、本地开发免全量构建、发布构建极速产单格式 ESM + `.d.ts`、CI 自动拦截架构红线违规。

### 8.2 候选方案对比

| 维度 | npm / yarn workspaces + tsc + Jest | Turborepo + Rollup + ESLint | **pnpm 10 workspace + `tsdown` + `vitest` + Biome + TS AST 架构门禁** |
|---|---|---|---|
| **幽灵依赖防护** | 弱（默认扁平提升） | 取决于包管理器 | **极强（pnpm 严格符号链接隔离，未声明即报错）** |
| **底层补丁支持** | 需额外 `patch-package` | 需额外工具 | **pnpm 原生内置 `pnpm patch` 与 `patchedDependencies`** |
| **ESM + `.d.ts` 打包速度** | 慢 | 中 | **极快（`tsdown` 基于 Rolldown/Oxc，原生面向纯 ESM 库构建）** |
| **测试体验** | Jest 对纯 ESM + TS 24 折腾度高 | 需单独配置 | **`vitest` 开箱支持纯 ESM、源码级 TS 与并发隔离测试** |
| **代码检查与红线门禁** | 慢 | 规则全但速度慢 | **Biome（`biome.json` 毫秒级格式化 + lint）+ TypeScript Compiler API AST 架构门禁（`scripts/check-deps.mjs` / `scripts/check-arch.mjs`，无 ESLint 依赖）** |

### 8.3 最终选型
- **包管理与工作区**：**pnpm 10**（`packageManager: "pnpm@10.34.9"`），利用 `workspace:*` 协议与原生 `patchedDependencies` 管理 `cordis` 最小补丁。
- **构建器**：**`tsdown`**（统一为 8 个核心包及 14 个官方插件输出纯净 ESM 产物与 `.d.ts` 类型声明；开发期依靠 Node 24 原生 type-stripping 直接指向 `.ts` 源码入口，并由 `scripts/ensure-built.mjs` 保障全新克隆自动构建）。
- **测试框架**：**`vitest`**（支持单元测试、SQLite/PG 契约集成测试、Adapter 契约测试与 WebUI 组件测试，配合 `@vitest/coverage-v8` 与 Playwright E2E，详见 [50-testing-and-quality.md](../50-engineering/50-testing-and-quality.md)）。
- **规范与门禁**：全仓统一采用 **Biome**（`biome.json`，执行 `pnpm run lint:format`）负责格式化与常规静态检查，**不引入 ESLint**；跨包架构边界与语法红线由纯 ESM + TypeScript Compiler API AST 门禁脚本 **`scripts/check-deps.mjs`**（含兼容入口 `scripts/check-arch.mjs`，对应 `pnpm run lint:arch`）统一强校验（6 条依赖红线、三仓 24 张核心/插件表写入属主、禁止 `enum`/装饰器/参数属性/CJS/通配事件/Zod v4 `.default({})`），配合 `scripts/check-capabilities.mjs`、`scripts/verify-exports.mjs` 与 `scripts/docs-check.mjs` 构成完整闭环。

### 8.4 明确代价与应对
- **代价**：`tsdown` 相对 Rollup 较新；Biome 不内置自定义跨包架构边界规则。
- **应对**：`tsdown` 仅负责标准的 ESM 库转译与声明生成，不编写复杂私有打包插件，必要时可在 1 小时内替换为 `esbuild + tsc`；架构红线由独立于 linter 的 TypeScript Compiler API AST 静态门禁脚本（`scripts/check-deps.mjs` / `scripts/check-arch.mjs`）在本地与 CI 流水线强制兜底。

---

## 9. 可选原生音频执行器与 Live2D WebGL2 技术栈（仅直播套件使用）

> **零负担前提**：普通 IM Bot / Agent 用户（仅运行 L0–L5 核心与常规协议/LLM 插件）**完全不需要 C++ 编译器、图形 SDK 或原生二进制，零编译、零安装负担**。本节技术栈仅在按需启用 B 站直播 Vtuber 套件 (`Elysia-Vtuber/docs/60-vtuber-plugins/60-vtuber-suite-overview.md`) 中的本地音频播放（62-plugin-audio.md (`Elysia-Vtuber/docs/60-vtuber-plugins/62-plugin-audio.md`)）或跨平台 WebGL2 Live2D 渲染（63-plugin-live2d.md (`Elysia-Vtuber/docs/60-vtuber-plugins/63-plugin-live2d.md`)）插件时介入。

| 维度 | 选型与约束 | 核心职责与隔离边界 |
|---|---|---|
| **跨平台原生音频构建基线** | **C++20 + CMake + CTest**（共享 `native/common/` WS JSON-RPC 2.0、路径防逃逸与恒定时间鉴权基座） | 由 `scripts/test-native.mjs` 在临时目录异地构建 `native/audio-executor` 并跑通 Windows / macOS / Linux 三端 CTest 与 WS 协议 E2E，与主仓 pnpm TypeScript 构建解耦、仓库零构建产物残留。 |
| **双总线音频与 AAC/M4S 解码** | **`miniaudio.h` + `stb_vorbis.c` + OS 原生解码（Windows Media Foundation / macOS AudioToolbox）+ 可选 `ffmpegPath` CLI 兜底** | `native/audio-executor` 实现 `music` / `voice` 隔离双总线混音、WAV/PCM/MP3/FLAC/OGG Vorbis 与 B 站 DASH `.m4a`/`.m4s`/`.mp4`/`.aac` 原生解码（`aac-m4a`）、自动语音闪避、单调 `playbackId` 隔离与 30Hz 电平输出；Linux 与 `.opus` 场景可选配置 `ffmpegPath` 离线转码；`http(s)://` 网络音频流由 Node 侧 `@elysia-ai/plugin-audio` 经 DNS-Pinning SSRF 安全桥下载落盘至受控目录后转白名单 `file://` 投喂。 |
| **跨平台 Live2D 渲染（零 C++ 图形执行器）** | **浏览器 / OBS WebGL2 渲染器（`Live2dWebglHub`）+ 后端自动拉取落盘 `sdkDir/live2dcubismcore.min.js`** | 已彻底退役早期 C++ `live2d-executor`，统一采用跨平台 WebGL2 渲染（支持 Windows / macOS / Linux 浏览器与 OBS Browser Source `/overlay/live2d`）：后端启动时自动校验或拉取缓存 `live2dcubismcore.min.js` 落盘至本地 `data/live2d_sdk/`（自定义 `sdkDir` 收归高级配置）并以 `webgl-cubism` 全网格模式运行，离线无法获取时诚实降级为 `webgl-preview`（WebGL2 贴图预览 + 30Hz 口型仪 + 字幕），**仓库零专有 Cubism SDK 提交**。 |
| **进程与安全 IPC 边界** | **本地 WS JSON-RPC 2.0 + `Authorization: Bearer <token>`（环境变量注入）** | `elysia-audio-executor` 为**无状态独立子进程**（不直连数据库、不持业务规则），仅监听回环地址 **`127.0.0.1`**（默认端口 `19277`，支持 `--port 0` 动态端口）；托管模式通过 `ELYSIA_AUDIO_TOKEN` 环境变量传递令牌（避免命令行暴露）并校验端口防劫持。 |

---

## 延伸阅读

- 总体六层系统架构与 Bot × Agent 融合设计：[10-system-architecture.md](./10-system-architecture.md)
- Monorepo 仓库结构、目录树与 6 条硬依赖红线：[12-repo-and-file-structure.md](./12-repo-and-file-structure.md)
- 全链路生命周期与崩溃恢复：[13-lifecycle.md](./13-lifecycle.md)
- 插件与服务开发契约：[20-plugin-and-service-api.md](../20-conventions/20-plugin-and-service-api.md)
- 配置、JSONC 与密钥管理规范：[22-config-and-secrets.md](../20-conventions/22-config-and-secrets.md)
- 数据库表结构与迁移策略：[30-database-schema.md](../30-data/30-database-schema.md)、[31-storage-and-migrations.md](../30-data/31-storage-and-migrations.md)
- 测试策略与风险路线图：[50-testing-and-quality.md](../50-engineering/50-testing-and-quality.md)、[51-roadmap-and-risks.md](../50-engineering/51-roadmap-and-risks.md)
- B 站直播 Vtuber 官方插件套件总览：60-vtuber-suite-overview.md (`Elysia-Vtuber/docs/60-vtuber-plugins/60-vtuber-suite-overview.md`)
