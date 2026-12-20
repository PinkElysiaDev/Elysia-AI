# 52 · Elysia-AI × Elysia-VTuber 分步实现计划（Swarm 并行编码指南）

> **文档定位**：本文件是将设计蓝图转化为代码的**唯一施工总图**，面向 Swarm 多代理并行协作编写——直接规定 **7 条全局代码风格铁律**、**8 步分阶段实施拓扑（Step 0 → Step 7）**、每个并行工作单元的**精确文件所有权、公开导出契约、必写测试与止步门禁**。
>
> **权威前置**：[12-仓库结构与 6 条红线](../10-architecture/12-repo-and-file-structure.md) · [20-插件与 15 核心服务](../20-conventions/20-plugin-and-service-api.md) · [21-25 权威事件](../20-conventions/21-events-and-pipeline.md) · [23-错误日志与 TS 红线](../20-conventions/23-errors-logging-and-style.md) · [30-12 表 DDL](../30-data/30-database-schema.md) · [50-测试与 G1–G6 门禁](./50-testing-and-quality.md) · [51-路线图与风险](./51-roadmap-and-risks.md) · 60-B 站直播套件总览 (`Elysia-Vtuber/docs/60-vtuber-plugins/60-vtuber-suite-overview.md`)

---

## 一、运行环境与 Swarm 协作硬前置

### 1.1 本机工具链约定

- **三仓根目录结构**：核心框架位于 `Elysia-AI/`（`packages/*`、`apps/cli`），通用插件位于 `Elysia-Plugins/`（`plugins/*`、`apps/starter`），直播套件位于 `Elysia-Vtuber/`（`plugins/*`、`native/*`）；三仓同级平铺并通过 `link:` 协议协同开发。
- **运行时与包管理**：Node `>= 24.9.0`（本机验证版本 `v24.18.0`，原生 type-stripping）；Windows PowerShell 5.1 下**必须使用 `pnpm.cmd`**（禁止调用 `pnpm.ps1`），命令串联统一用 `;` 并检查 `$LASTEXITCODE`（禁止 `&&` / `||`）。
- **统一验证命令集**：

```powershell
pnpm.cmd run typecheck
pnpm.cmd run lint
pnpm.cmd run test
pnpm.cmd run check:deps
node scripts/docs-check.mjs --strict-modules
```

### 1.2 不可妥协的架构与语言红线

1. **TS 可擦除红线**：`strict: true`、`noUncheckedIndexedAccess: true`、`erasableSyntaxOnly: true`、`verbatimModuleSyntax: true`、`rewriteRelativeImportExtensions: true`、`moduleResolution: "NodeNext"`；全仓 **0 `enum`/`const enum`**（统一用 `as const` 对象 + 联合类型）、**0 装饰器**、**0 构造函数参数属性**、**0 CJS/`require.cache`**。
2. **Zod v4 红线**：锁定 Zod v4；嵌套对象默认值一律使用 `.prefault({})`（仅 `z.record(...)` 豁免 `.default({})`）；配置 Schema 严格同步。
3. **Cordis v4 单口锁版**：仅 `packages/kernel` 允许 `import 'cordis'` 且精确锁定 `"cordis": "4.0.0-rc.12"` + `patches/cordis@4.0.0-rc.12.patch`（V6 三项并发加固）；全仓事件订阅一律精确字符串键，**0 星号通配符**。
4. **6 条依赖与数据红线**：① Cordis 单口隔离；② L0→L6 严格无环（含 `import type`）；③ `webui` 零硬依赖 `database` 且 `inject` 禁含 `'db'`；④ `agent` 零依赖 `protocol`/`runtime`；⑤ `"exports"` 白名单物理封死私有路径；⑥ **12 张核心表 + 3 张通用插件表 + 10 张直播插件表（合计 25 张表，`<plugin>__<table>`）**严格 Single-Writer，跨写入域严禁物理外键。
5. **Swarm 文件所有权铁律**：同一 Wave 内任何两个 Worker 的文件所有权列表**严格零交集**；仅当上一 Wave 的类型/导出契约经 `@verifier` 验收通过后，下一 Wave 才消费其公开导出；所有 Worker 完成自检后先交 `@verifier`，**严禁擅自 `git commit`**。

---

## 二、全局代码风格 7 条强制规范（Code Review 与 CI 统一基准）

所有核心包、官方插件、脚本与测试代码均须 100% 满足以下 7 条规范，`@verifier` 逐文件核查，命中任一即打回修复：

| 编号 | 规范名称 | 强制执行细则 | 常见违规反例 | 验收量化红线 |
|---|---|---|---|---|
| **R1** | **重复功能提取与内聚组织** | 相同或高度相似的逻辑提取为公共方法/纯函数；按业务职责内聚组织同域函数与类方法（例如路径校验归 `path-guard.ts`、协议编解码归 `codec.ts`），拒绝“大杂烩 `utils.ts`”。 | 多个文件各写一遍 `AbortSignal` 合并、重试退避或 JSON 脱敏；毫无关联的 15 个函数堆在单个文件里。 | 同包内不得存在 ≥ 2 处实质相同的业务代码块。 |
| **R2** | **严格审验兜底代码（Zero Dead Fallbacks）** | 编写任何 `if` 守卫、`try-catch`、`??`/`||` 默认值前必须自证可达性：<br>① 核查触发条件是否实际不可能出现，不可达分支一律删除；<br>② 合并连续相同兜底及多个返回同值的 `if-return` 守卫为单表达式；<br>③ 上游已 `try-catch` 或已通过 Zod 校验的入参，下游禁止重复校验或套娃 `try-catch`；<br>④ 前置条件（如 Cordis `inject`、非空类型、DB 约束）已保障的字段，禁止写永不触发的过度默认值/fallback。 | 对 `inject: ['db']` 强依赖服务反复写 `if (!ctx.db) throw ...`；对 Zod `.default(5000)` 字段下游再写 `config.timeoutMs ?? 5000`；连续 4 个 `if (!x) return null` 未合并；内部纯函数套无意义 `try { ... } catch { return undefined }`。 | 每个兜底分支必须能在单测中被真实触发或对应真实外部 I/O 故障边界。 |
| **R3** | **简洁明确命名与注释 / JSDoc 纪律** | ① 杜绝 `tmp`、`data`、`info`、`res`、`obj`、`doStuff`、`handle` 等模糊命名；<br>② 布尔变量、属性、参数与返回布尔值的函数**必须**以 `is` / `has` / `can` / `should` 开头；<br>③ 函数统一动宾短语（如 `resolvePrincipal`、`compileFilterAst`），普通变量用名词短语；<br>④ 命名长度与作用域成正比（短箭头回调可用 `item`/`idx`，跨模块导出须完整自解释）；<br>⑤ 删除复述代码字面意思的冗余注释，复杂算法/并发时序注释只写**目的与意图**；<br>⑥ **全部公共导出 API（函数、类、公共方法、接口、常量对象）必须编写完整 JSDoc**。 | `const flag = true`、`function check(data)`、`// 循环遍历数组`、导出函数缺少 JSDoc、模块级变量命名为 `d` 或 `mgr`。 | 公共导出 API JSDoc 覆盖率 100%；布尔标识符前缀合规率 100%；模糊命名 0 处。 |
| **R4** | **零死代码** | 立即清理一切未使用的导入、局部变量、私有方法、导出符号、废弃分支与大段注释掉的旧代码。 | 保留“以后可能会用”的导出函数、未引用的类型别名、已被新逻辑替代的旧实现。 | TypeScript / Biome 未使用符号告警数 = `0`。 |
| **R5** | **拆分过长复杂函数（单一职责）** | 每个函数只做一件事；单函数超过 **50 行**或承担多个阶段职责（解析 + 校验 + 写盘 + 发事件）时必须拆分为语义清晰的具名子函数。 | 200 行的 `apply()` 或 `handleMessage()` 把鉴权、分词、查库、发送混写在一起。 | 单函数建议 ≤ 50 行（纯声明式常量/表驱动映射除外）；严禁 > 80 行的控制流巨型函数。 |
| **R6** | **减少嵌套层级（Flat Control Flow）** | 通过早返回（Guard Clause）、合并布尔条件、表驱动分派或提取子函数拍平控制流，禁止“箭头型深嵌套代码”。 | 4~6 层 `if { if { for { try { if { ... } } } } }`。 | 函数体内逻辑块最大嵌套深度 **≤ 3 层**。 |
| **R7** | **禁硬编码参数与魔数** | 一切超时毫秒、重试次数、缓冲容量、长度上限、端口、权重、状态码、路径片段、正则常量统一在文件顶部以 `UPPER_SNAKE_CASE` 声明（或来自 Zod 配置），严禁在函数体中出现裸数字/魔术字符串。 | 函数内直接写 `setTimeout(fn, 15000)`、`if (items.length > 64)`、`sleep(25 * attempt)`。 | 除 `0`/`1`/`-1` 计数步进外，函数体内 0 魔数硬编码。 |

### `@verifier` 五维验收门禁清单（每波强制执行）

1. **风格 7 律逐文件精查**：逐项对照 R1–R7 审查所有新增与改动文件。
2. **TS / ESM / Zod / Cordis 语法红线**：0 `enum`、0 装饰器、0 构造函数参数属性、0 `.default({})`（`z.object` 语境）、0 通配符事件。
3. **依赖与数据红线**：`pnpm.cmd run check:deps` 0 违规（并含正反例验证）。
4. **测试质量与反脆弱**：真实并发/边界断言（禁假测试、禁裸 `setTimeout` 赌时间、核心不变量路径覆盖率 ≥ 90%）。
5. **命令实跑全绿**：`typecheck`、`lint`、`test`、`check:deps`、`docs-check --strict-modules` 全部退出码 `0`。

---

## 三、完整 8 步分阶段实施拓扑（Step 0 → Step 7）

```mermaid
flowchart LR
  S0["Step 0\n工程骨架 · V6 补丁\n依赖门禁 · 烟雾测试"]
  S1["Step 1 [M1]\nkernel + database(12表)\n+ cli 基础 + _test-utils"]
  S2["Step 2 [M2]\nprotocol + onebot + runtime\n+ agent 最小内核 + llm/tools\n+ bot-agent 基础融合"]
  S3["Step 3 [M3]\nwebui + webui-client\n+ starter\n(改 DB URL 零断连验收)"]

  subgraph PAR["M3 通过后三轨并行开跑"]
    direction TB
    S4A["Step 4A [M4]\n五闸/CAS 审批 · 三级压缩\n四维记忆 · SKILL/428 · MCP\nCommand↔Tool · scheduler"]
    S4B["Step 4B [V1]\nadapter-bililive\n+ plugin-audio"]
    S4C["Step 4C [Native C++]\nnative/common\n+ audio-executor\n(Live2D 改走 WebGL2)"]
  end

  S5B["Step 5B [V2]\nplugin-jukebox + plugin-tts\n(零 LLM 即可开播)"]
  S6["Step 6 [V3]\nplugin-live2d\n+ plugin-live-studio\n(AI Vtuber 合流)"]
  S7["Step 7 [M5 → M6]\nM5: Satori/TG/Discord/飞书\nM6: Subagent/沙箱/PG16/守护/v1.0"]

  S0 --> S1 --> S2 --> S3
  S3 --> S4A
  S3 --> S4B
  S3 --> S4C
  S4B --> S5B
  S4C --> S5B
  S4A --> S6
  S5B --> S6
  S4C --> S6
  S4A --> S7
```

### 8 步阶段总览与里程碑止步门禁

| 阶段 | 对应里程碑 | 前置依赖 | 并行工作单元数 | 核心交付范围 | 标志性止步门禁（Exit Gate） |
|---|---|---|---|---|---|
| **Step 0** | 工程基建 | 无 | 2 | 根配置、`cordis@4.0.0-rc.12` + V6 补丁、`check-deps.mjs`、实施计划 | V6 3 项并发单测通过；G1/G2/G5 全绿 |
| **Step 1** | **M1** | Step 0 | 6（2 波） | `kernel` + `database`（12 表）+ `cli` 基础 + `_test-utils` | JSONC 保注释原子写 + `config_revisions` 落库 + 优雅关机码 `0` |
| **Step 2** | **M2** | Step 1 | 11（3 波） | `protocol` + `adapter-onebot` + `runtime` + `agent` 最小内核 + `llm-*` + `tools-core` + `bot-agent` 基础 | IT-01/IT-02 + 真机/Mock QQ 群指令+旁听+工具闭环 + 崩溃恢复 |
| **Step 3** | **M3** | Step 2 | 3（2 波） | `webui` + `webui-client` + `starter` | **IT-04（改 `database.url` WebUI WS 0 断连）** + IT-05 + E2E-01~03 |
| **Step 4A** | **M4** | Step 3 | 4（1 波） | Agent 全能力（五闸/CAS/压缩/记忆/SKILL428/MCP）+ 双向桥 + `scheduler` | 双端 CAS 单胜出 + 100 轮压缩稳态 + MCP 无损原子交换 + IT-03 |
| **Step 4B** | **V1** | Step 3 | 2（1 波） | `adapter-bililive`（3 表）+ `plugin-audio`（0 表） | `7007`/`7008` 精准止损 + 双总线闪避 + 30Hz 电平内存扇出 |
| **Step 4C** | **Native** | Step 0（可与 M3/V1 并行） | 1（1 波） | `native/common` + `native/audio-executor`（支持 Media Foundation / AudioToolbox AAC/M4S；Live2D 统一采用跨平台 WebGL2） | CMake 三端构建通过；`elysia_audio_unit_tests` 与 WS JSON-RPC 2.0 协议 E2E 通过 |
| **Step 5B** | **V2** | Step 4B + `audio-executor` | 2（1 波） | `plugin-jukebox`（5 表）+ `plugin-tts`（1 表） | 零 LLM 点歌 + 多通道预合成播报；强杀执行器 5s 内自愈恢复 |
| **Step 6** | **V3** | Step 4A + Step 5B | 2（1 波） | 跨平台 WebGL2 `plugin-live2d`（0 表）+ `plugin-live-studio`（2 表，含 5 路 OBS Overlay） | 490 槽位防双触发 + 0 Token 即时规则 + OBS `/overlay/live2d` WebGL 渲染与令牌隔离 + QQ×B 站记忆互通 |
| **Step 7** | **M5 → M6** | Step 4A | 10（2 波） | M5: Satori + TG/Discord/飞书 + 多 Bot 运营；M6: Subagent + 沙箱 + PG16 + MCP Apps + Supervisor/OTel | Satori 即插即用 + SQLite/PG16 双绿 + CI/Nightly L4 混沌全绿 + `v1.0.0` |

---

## 四、各阶段详细并行工作单元拆解

### Step 0 · 工程骨架、Cordis V6 补丁与静态门禁

#### 并行工作单元

| Unit ID | 推荐 Worker | 包与文件所有权（严格独占） | 核心导出 / 交付契约 | 必写测试 |
|---|---|---|---|---|
| **W0-1** | `scaffold` | 根文件：`package.json`、`pnpm-workspace.yaml`、`tsconfig.base.json`、`tsconfig.json`、`vitest.config.ts`、`biome.json`、`.npmrc`、`.gitignore`；补丁：`patches/cordis@4.0.0-rc.12.patch`；门禁：`scripts/check-deps.mjs`；烟雾骨架：`packages/kernel/{package.json,tsconfig.json,src/index.ts,test/smoke.test.ts}` | 精确锁版 `cordis@4.0.0-rc.12` + V6 三项 Fiber 并发加固（① 拒 `UNLOADING` 期注册 `effect`；② `wrapper` 提前压入 `_disposables`；③ `this.dispose` 先于 `emit('internal/plugin')`）；6 条依赖红线静态扫描脚本；Node 24 原生直跑烟雾入口 | `packages/kernel/test/smoke.test.ts`（覆盖 V6 全部 3 项真实并发竞态场景）；`scripts/check-deps.mjs` 正反用例自验 |
| **W0-2** | `planner` | 仅 `docs/50-engineering/52-implementation-plan.md` | 本分步实现计划（含 7 条风格铁律与 8 步文件级拆分） | `node scripts/docs-check.mjs --strict-modules` 0 错 0 告警 |

#### 验收命令与止步门禁

```powershell
pnpm.cmd run typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run lint; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run check:deps; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node scripts/docs-check.mjs --strict-modules
```

- **止步门禁**：V6 补丁真实作用于运行时加载的 `cordis` 产物且 3 项并发断言全绿；`check-deps.mjs` 能实测拦住跨包违规导入；`@verifier` 五维审查 0 缺陷。

---

### Step 1 [M1] · 底座、12 表数据库与 CLI 基础闭环（文件级拆分）

> **设计依据**：[401-内核外观](../40-modules/kernel/401-kernel-and-cordis.md)、[402-配置协调器](../40-modules/kernel/402-config-reconciler.md)、[403-插件装载器](../40-modules/kernel/403-loader-and-dev-hmr.md)、[30-12 表 DDL](../30-data/30-database-schema.md)、[31-迁移引擎](../30-data/31-storage-and-migrations.md)、[451-CLI 与守护](../40-modules/ops/451-cli-daemon-and-observability.md)。
> **根治依赖倒挂**：`kernel` 与 `database`（12 张核心表全量 DDL）同在 M1 一次闭环，后续所有业务层直接落真表，零内存假库返工。

#### Wave 1A（3 个 Worker 完全并行，0 文件重叠）

##### Unit `W1-1` · `@elysia-ai/kernel` 底座外观、错误/品牌 ID、日志脱敏与安全关机

- **文件所有权（独占）**：
  - `packages/kernel/src/errors.ts`（`ErrorDomain` 9 域、`ElysiaError`、`SessionUserError`）
  - `packages/kernel/src/brands.ts`（`Brand<T, Name>`、`FiberId`、`SessionId`、`TurnId`、`AccountId`、`ChannelId`、`UserId` 及校验构造器）
  - `packages/kernel/src/fiber-status.ts`（`FiberStatus` 纯字符串常量、底层 `fiber.state` 数值映射、`FiberSnapshot`）
  - `packages/kernel/src/scope.ts`（`ScopePath` 四层作用域坐标与单调收窄辅助）
  - `packages/kernel/src/cordis-facade.ts`（全仓唯一 `import 'cordis'`：`Context`、`Service`、`definePlugin`、`createKernel`、`KernelHandle`、`mountRootChild`、`shuttingDown` 门闩、`Disposable`、`AsyncDisposableFn`、`PageQuery`、`PageResult`）
  - `packages/kernel/src/shutdown.ts`（`ShutdownReason`、`ShutdownOptions`、`ShutdownReport`、`shutdownKernel` 6 步安全关机——**严禁调用 `root.fiber.dispose()`**，按 `business → database → control-plane` 逆序卸载子 Fiber）
  - `packages/kernel/src/logging/types.ts`（`LogLevel`、`LogEntry`、`LogContext`）
  - `packages/kernel/src/logging/redactor.ts`（`SecretRedactor`：字段名敏感键擦除 + 已注册明文密钥长度 ≥ 6 降序匹配 + `Bearer`/URL 凭据正则替换）
  - `packages/kernel/src/logging/ring-buffer.ts`（`LogRingBuffer`：默认 1000 条单调 `seq` 环形缓冲 + 按 `lastSeq` 补洞与订阅器）
  - `packages/kernel/src/logging/pino-exporter.ts`（Pino Exporter 桥接 Cordis `ctx.logger`，含 `trace`/`fatal` 扩展）
  - `packages/kernel/src/logging/otel-bridge.ts`（M1 提供轻量零开销 No-op Tracer 接缝，M6 接 OTLP）
- **必写测试**：
  - `packages/kernel/test/errors-and-brands.test.ts`（错误域、HTTP 状态、`SessionUserError.isUserFacing`、Branded ID 拒绝空白串）
  - `packages/kernel/test/fiber-concurrency.test.ts`（保留并扩展 V6 三项并发竞态回归 + `FAILED` 单向阀门 + 单生成器 `ctx.effect` LIFO 逆序回滚）
  - `packages/kernel/test/logging-redaction.test.ts`（嵌套敏感键擦除、`Error.message`/`stack` 明文密钥擦除、1000 条环形缓冲覆写与 `lastSeq` 增量查询）
  - `packages/kernel/test/shutdown.test.ts`（`shuttingDown` 拒绝新插件/新 effect、子 Fiber 分组逆序释放、不触碰 `root.fiber.dispose()`、硬超时保险丝）

##### Unit `W1-2` · `@elysia-ai/kernel` JSONC 解析/原子写/Diff 与 `when` 白名单求值纯算法

- **文件所有权（独占）**：
  - `packages/kernel/src/config/types.ts`（`HotReloadLevel`、`ConfigValidationIssue`、`JsoncPatchOp`、`ConfigPatchRequest`、`ConfigPatchResult`、`ConfigReconciledEvent`、`StaleWriteError`、`ConfigSnapshot`、`ConfigEntry`、`ElysiaRootConfig`、`ConfigService` 接口）
  - `packages/kernel/src/config/schema.ts`（8 顶层键 `.strict()` Zod v4 Schema，含 `fusion` 段；嵌套对象一律 `.prefault({})`，敏感字段 `.meta({ secret: true })`，字段级 `reloadTier` 映射元数据）
  - `packages/kernel/src/config/parser.ts`（`jsonc-parser` CST 偏移表 + 二分查 `1-based line:column` + RFC 6901 JSON Pointer 错误富化与修复建议）
  - `packages/kernel/src/config/writer.ts`（`jsonc-parser` `modify`/`applyEdits` 保注释编辑 + 三方路径冲突检测 + 滚动备份至 `data/backups/config/` + 同目录 `.tmp` → `fsync` → 原子 `rename` + Windows `EACCES`/`EBUSY`/`EPERM` 10 次线性退避 `25ms * k`）
  - `packages/kernel/src/config/diff-tier.ts`（脱敏 RFC 6902 Patch 计算、`changedPointers`、`affectedEntryIds`、最高热更等级 `L2 > L1 > L0` 决策器）
  - `packages/kernel/src/loader/when-evaluator.ts`（约 200 行零依赖手写词法/递归下降白名单求值器：仅允 `env`/`platform`/`arch`/`nodeMajor`/`mode`/`features`、最大节点 64/深度 8，硬拒函数调用与 `__proto__`/`constructor`/`prototype`）
- **必写测试**：
  - `packages/kernel/test/config-parser-diff.test.ts`（JSONC 注释/尾逗号保留、精确行列号定位、L0/L1/L2 路径分级全表覆盖、脱敏 Patch 校验）
  - `packages/kernel/test/config-writer.test.ts`（保注释局部修改、无冲突三方合并、同路径冲突抛 `StaleWriteError(409)`、模拟 Windows `EBUSY` 重试成功与 10 次耗尽抛 `CONFIG_WRITE_LOCKED(503)` 且原文件完好）
  - `packages/kernel/test/when-evaluator.test.ts`（合法表达式求值、拒绝函数调用/原型链注入/超节点超深攻击用例）

##### Unit `W1-3` · `@elysia-ai/database` 12 张核心表 DDL、SQLite 驱动与显式迁移引擎

- **文件所有权（独占）**：
  - `packages/database/package.json`（`"exports": { ".": "./dist/index.js" }`，仅依赖 `@elysia-ai/kernel`、`kysely`、`better-sqlite3`）
  - `packages/database/tsconfig.json`
  - `packages/database/src/schema.ts`（全部 12 张核心表的 Kysely 强类型 `DatabaseSchema`、`EventSurface`、`ApprovalStatus`、`IdentityRebindFailureStatus`、`MemoryNamespaceType` 等）
  - `packages/database/src/dialects/sqlite.ts`（`better-sqlite3` 连接封装、黄金 PRAGMA 组合 `WAL`/`NORMAL`/`busy_timeout=5000`/`foreign_keys=ON`/`cache_size=-32000`/`temp_store=MEMORY`/`wal_autocheckpoint=1000`、`BEGIN IMMEDIATE` 写事务助手、`wal_checkpoint(TRUNCATE)`）
  - `packages/database/src/migrations/types.ts`（`DbDialect`、`MigrationDefinition`、`MigrationRunReport`、`PluginMigrationContext`）
  - `packages/database/src/migrations/runner.ts`（显式前进迁移器：SHA-256 防篡改比对 Fail-Fast、SQLite 迁移前 `VACUUM INTO` 自动快照并滚动保留 10 份、插件 `<plugin_short_name>__` 双下划线白名单校验与保留前缀拦截、严禁跨写入域修改核心表）
  - `packages/database/src/migrations/0001_init_core.ts`（一次性创建全部 12 张核心表、25 条核心索引、外键、`CHECK` 约束——含 `identity_rebind_failures`、`agent_approvals.justification`、`channels.routing_mode` 6 态、`permission_policies.effect IN ('allow', 'deny')`、`agent_approvals` 唯一约束）
- **必写测试**：
  - `packages/database/test/migrations.test.ts`（空白库跑通 `0001_init_core` 断言 12 表/索引/CHECK 全生效、篡改 `checksumSource` 启动 Fail-Fast、`VACUUM INTO` 备份生成与 10 份滚动淘汰、插件迁移合法前缀通过与越权改核心表/非法前缀报错拦截）
  - `packages/database/test/sqlite-concurrency.test.ts`（`BEGIN IMMEDIATE` 并发写零 `SQLITE_BUSY`、20 路并发 `channels.flags` SQL 原子位运算零丢失）

#### Wave 1B（依赖 Wave 1A 接口，3 个 Worker 完全并行）

##### Unit `W1-4` · `@elysia-ai/kernel` `ctx.config` / `ctx.loader` 服务、启动编排与总出口

- **文件所有权（独占）**：
  - `packages/kernel/src/config/secrets.ts`（`data/secrets.json` 读写与 POSIX `0600` 权限检查、`${secret:*}`/`${env:*}` 内存解析、生产严格模式 `CONFIG_SECRET_PLAINTEXT` 拦截、`getMaskedSnapshot()`、自动同步至 `SecretRedactor`）
  - `packages/kernel/src/config/watcher.ts`（磁盘防抖监听 + 自写指纹防回声）
  - `packages/kernel/src/config/service.ts`（`ConfigService` / `ctx.config` 实现：`WriteMutex` 串行化、`patch()` 六步协议、`watch(pointer)`、`reloadFromDisk()`、L0/L1/L2 分流触发 `ctx.loader.reconcile()` 与 `config/reconciled`）
  - `packages/kernel/src/loader/types.ts`（`EntryDiagnostic`、`EntryRuntimeRecord`、`ReconcileDiffSummary`、`PluginStatusChangedEvent`、`LoaderService`、`ElysiaPluginManifest`、`PluginKind`）
  - `packages/kernel/src/loader/diff.ts`（按稳定 `entry.id` 的 `added`/`updated`/`removed`/`unchanged` 最小化 Diff）
  - `packages/kernel/src/loader/module-resolver.ts`（纯 ESM 动态 `import()` 与插件导出标准化）
  - `packages/kernel/src/loader/status-aggregator.ts`（订阅 `internal/status` 翻译为 `FiberStatus`，50ms 窗口防抖聚合派发 `plugin/status-changed`）
  - `packages/kernel/src/loader/service.ts`（`LoaderService` / `ctx.loader`：条目对账、分组启停、单条目错误隔离、软探测 `ctx.get('filters', true)` 透传 `entry.filter`、`auditPending()`）
  - `packages/kernel/src/dev/dev-watcher.ts`（仅 `elysia dev` 装配：150ms 防抖、核心包变更/25 次重载/256MiB 堆增/5s 卸载超时四红线自动升级退出码 `51`）
  - `packages/kernel/src/bootstrap.ts`（`StartupStage`、`StartupAuditReport`、P0→P4 编排器与宽限期必需服务审计）
  - `packages/kernel/src/index.ts`、`packages/kernel/package.json`（完整公开 exports）
- **必写测试**：
  - `packages/kernel/test/config-service.test.ts`（`${secret:*}`/`${env:*}` 解析与脱敏、生产明文拒载、`patch` 触发 `config/reconciled`、L0/L1 热协调）
  - `packages/kernel/test/loader-reconcile.test.ts`（增/改/删/不变最小化 Diff、单条目抛错隔离不波及兄弟插件、`plugin/status-changed` 聚合、`auditPending` 报缺失服务清单）
  - `packages/kernel/test/dev-watcher.test.ts`（四条自动重启升级红线单元测试）

##### Unit `W1-5` · `@elysia-ai/database` `ctx.db` 服务与 `config_revisions` 审计落账

- **文件所有权（独占）**：
  - `packages/database/src/invalidation.ts`（`CacheInvalidationBus` 单实例内存失效总线，预留多实例扩展）
  - `packages/database/src/service.ts`（`DatabaseService` / `ctx.db`：`static readonly provide = 'db'`、`inject = ['config']`、`[Service.init]()` 建连+跑核心迁移+`ctx.effect` 清理、`transaction()`、`migrateToLatest()`、`registerPluginMigrations()`、`healthCheck()`；订阅 `config/reconciled` 异步落账 `config_revisions`，全脱敏零明文密钥）
  - `packages/database/src/index.ts`
- **必写测试**：
  - `packages/database/test/database-service.test.ts`（`ctx.db` 随 Fiber 挂载与卸载关闭连接、`config/reconciled` 触发 `config_revisions` 自动记账且密钥字段脱敏、`healthCheck` 正常与故障态）

##### Unit `W1-6` · `@elysia-ai/cli`（M1 基础版）与 `packages/_test-utils` 测试夹具

- **文件所有权（独占）**：
  - `packages/_test-utils/package.json`（`"private": true`）
  - `packages/_test-utils/tsconfig.json`
  - `packages/_test-utils/src/{workspace.ts,kernel.ts,db.ts,index.ts}`（`createTempWorkspace()`、`createTestKernel()`、`createMemoryDb()`、`waitForEvent()`——统一反脆弱测试基础设施）
  - `apps/cli/package.json`（`bin: { "elysia": "./dist/bin.js" }`）
  - `apps/cli/tsconfig.json`
  - `apps/cli/src/exit-codes.ts`（`ExitCode`：`0`/`1`/`51`/`52`）
  - `apps/cli/src/commands/init.ts`（`elysia init [dir]`：生成带中文注释 `elysia.config.json`、`skills/`、`.gitignore`、`data/` 及 `0600` 权限初始化）
  - `apps/cli/src/commands/config-validate.ts`（`elysia config validate`：离线 JSONC + Zod + 密钥校验并打印 `file:line:column`）
  - `apps/cli/src/bootstrap.ts`（Worker P0→P3 启动编排 + `SIGINT`/`SIGTERM` 触发 6 步 `shutdownKernel`）
  - `apps/cli/src/bin.ts`（`elysia init` / `elysia start` / `elysia config validate` 子命令路由）
- **必写测试**：
  - `apps/cli/test/cli-m1.test.ts`（`elysia init` 产物完整性、`elysia config validate` 精准报错定位、Node 24 原生直跑 `bootstrap.ts` 完成 12 表迁移并响应 `SIGINT` 优雅退出码 `0`）

#### Step 1 [M1] 验收命令与止步门禁

```powershell
pnpm.cmd run typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run lint; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run check:deps; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run build
```

- **止步门禁（M1 Exit Gate）**：① Node 24 原生直跑启动完成 12 表迁移并优雅退出码 `0`；② `elysia.config.json` 保注释原子写回并自动写入脱敏 `config_revisions`；③ `ctx.config` / `ctx.loader` / 迁移器安全路径单测覆盖率 ≥ 90%；④ `check:deps` 校验全部 6 条红线通过。

---

### Step 2 [M2] · 协议、精简运行时、Agent 最小内核与首个真机闭环（文件级拆分）

> **设计依据**：[411](../40-modules/protocol/411-protocol-and-elements.md)、[412](../40-modules/protocol/412-adapter-and-encoder.md)、[413](../40-modules/protocol/413-onebot-and-adapters.md)、[421](../40-modules/runtime/421-pipeline-and-session.md)、[422](../40-modules/runtime/422-commands-and-i18n.md)、[423](../40-modules/runtime/423-permissions-and-routing.md)、[424](../40-modules/runtime/424-filter-engine.md)、[425](../40-modules/runtime/425-identity-and-scheduler.md)、[431](../40-modules/agent/431-agent-loop-and-llm.md)、[432](../40-modules/agent/432-session-log-and-memory.md)、[435](../40-modules/agent/435-bot-agent-fusion.md)。
> **并行红利**：因红线 4 规定 `@elysia-ai/agent` 零依赖 `protocol`/`runtime`，Wave 2A 可将 `protocol`、`agent` 最小内核与 `runtime` 纯函数引擎 4 路并行开跑！

#### Wave 2A（4 个 Worker 完全并行，0 文件重叠）

##### Unit `W2-1` · `@elysia-ai/protocol`（L1 协议契约、元素 AST、Adapter 与 MessageEncoder）

- **文件所有权（独占）**：
  - `packages/protocol/package.json`（仅依赖 `@elysia-ai/kernel`、`zod`；`"exports"` 仅暴露 `"."`，Satori 双向联邦独立拆分至 `Elysia-Plugins/@elysia-ai/plugin-adapter-satori`）
  - `packages/protocol/tsconfig.json`
  - `packages/protocol/src/universal.ts`（`ChannelType`、`Channel`、`Guild`、`GuildRole`、`User`、`GuildMember`、`MessageAuthor` 强区分 `user.isBot` vs `isSelf`、`Message`、`MessageQuoteRef`、`LoginStatus`）
  - `packages/protocol/src/target.ts`（持久可序列化 `ChannelTarget`、`BotCapabilities`）
  - `packages/protocol/src/elements.ts`（12 种标准 `Element` AST、`Fragment`、`h` 工厂、`h.normalize()`、`h.toPlainText()`、按 `BotCapabilities` 降级函数）
  - `packages/protocol/src/events.ts`（7 个权威协议层事件载荷类型及 `declare module '@elysia-ai/kernel'` 扩展：`protocol/message`、`protocol/message-updated`、`protocol/message-deleted`、`protocol/interaction`、`protocol/bot-status`、`protocol/guild-member-changed`、`protocol/request`，另导出 `SendOptions`、`OutboundSendContext`、`OutboundSentRecord`、`SendResult`）
  - `packages/protocol/src/methods.ts`（`ProtocolMethods` 声明式能力元表 + 自动探测 `bot.features`）
  - `packages/protocol/src/temp-media.ts`（`internal:media/<opaqueToken>` 内存/临时文件管理，TTL 与大小上限）
  - `packages/protocol/src/adapter.ts`（`Adapter`、`WsClientAdapter` 含递增 `connectionId` 防旧连线回杀与指数退避重连、`Bot` 抽象基类）
  - `packages/protocol/src/encoder.ts`（`MessageEncoder` 六阶段管线：`prepare → transform → waterfall('runtime/before-send') → visit → flush → emit('runtime/after-send')`，全仓唯一出站事件派发点，透传 `options.filterContext` 作 `thisArg`）
  - `packages/protocol/src/service.ts`（`ProtocolService` / `ctx.protocol`：`registerAdapter`/`registerBot` 自动挂调用方 `ctx.effect`、`getBot`/`listBots`/`send`/`encode`）
  - `packages/protocol/src/index.ts`
- **必写测试**：
  - `packages/protocol/test/elements.test.ts`（`h.normalize` 展平/合并相邻文本/深度校验、`toPlainText`、无按钮平台降级）
  - `packages/protocol/test/encoder.test.ts`（六阶段顺序、`runtime/before-send` 短路取消与改写、`runtime/after-send` 恰好派发 1 次、部分分片失败汇总 `AggregateError`）
  - `packages/protocol/test/ws-adapter-and-service.test.ts`（`connectionId` 防陈旧关闭回调误杀新连接、插件卸载自动注销 Bot 并返回 `PROTO_BOT_OFFLINE`）

##### Unit `W2-2` · `@elysia-ai/agent` 存储、投影、崩溃恢复与 `ctx.llm` 网关（红线 4 严格隔离）

- **文件所有权（独占）**：
  - `packages/agent/package.json`（**严禁包含 `protocol`/`runtime`/`bot-agent`/`webui`**，仅依赖 `@elysia-ai/kernel`、`@elysia-ai/database`、`zod`）
  - `packages/agent/tsconfig.json`
  - `packages/agent/src/llm/types.ts`（`ContentBlock`、`LlmMessage`、`LlmToolDefinition`、`LlmStreamRequest`、`LlmStreamChunk`、`TokenUsageBuckets` 4 桶互斥计量、`LlmProvider`）
  - `packages/agent/src/llm/token-meter.ts`（重放感知 `TokenMeter`：精确 API usage 锚点 + 增量估算 + 4 桶互斥统计）
  - `packages/agent/src/llm/service.ts`（`LlmService` / `ctx.llm`：Provider 注册表、`llm/stream` 瀑布派发、`Retry-After` 退避与 Fallback、零密钥落日志）
  - `packages/agent/src/session/types.ts`（`AgentEventType`、`AgentEventRecord`、`AgentSessionRecord`、`DeliveryRoute` 不透明路由值对象、`PrincipalRef`）
  - `packages/agent/src/session/store.ts`（`EventAppender`：Per-Session 串行 Write Mutex + 单遍 Zod 校验 + `deepFreeze` + 原子递增 `agent_sessions.last_seq` 写入 `agent_events` + `emit('agent/event-appended')`；无损 `.jsonl` 游标流式导出）
  - `packages/agent/src/session/projection.ts`（纯函数 `deriveMessages(events)`：定位最新 `surface = 'replace'` 锚点、严格跳过 `surface = 'ephemeral'`、紧凑渲染 `spill` 定位符）
  - `packages/agent/src/session/recovery.ts`（`recoverCrashedSessions()`：幂等扫描 `status = 'running'` 会话、为悬空 `tool.call` 追加 `TOOL_OUTCOME_UNKNOWN` 教学式合成结果 + `turn.aborted(reason='crash_recovered')`、超时 `agent_approvals` 置 `expired`）
  - `packages/agent/src/prompt/composer.ts`（M2 分段有序系统提示词组装器，预留 M4 记忆与 Skill 段落槽位）
- **必写测试**：
  - `packages/agent/test/projection.test.ts`（*Model-visible means logged*、`surface = 'replace'` 锚点切片、跳过 `surface = 'ephemeral'`、`spill` 预览渲染）
  - `packages/agent/test/recovery.test.ts`（悬空 `tool.call` 补 `TOOL_OUTCOME_UNKNOWN`、连续跑 2 次完全幂等、过期审批收敛 `expired`）
  - `packages/agent/test/event-store-and-llm.test.ts`（Per-Session 并发写无 `seq` 冲突、深冻结防篡改、4 桶 Token 互斥统计）

##### Unit `W2-3` · `@elysia-ai/agent` 10 态 `TurnPhase` TurnMachine 主干、Durable Inbox 与最小工具执行

- **文件所有权（独占）**：
  - `packages/agent/src/loop/types.ts`（`TurnPhase` 10 态常量、`SubmitTurnInput`、`TurnHandle`、`InboxMode`、`AgentEventMap` 11 个事件类型声明）
  - `packages/agent/src/loop/inbox.ts`（`DurableInbox`：基于 `inbox.enqueued`/`inbox.dequeued` Append-Only 重建 `followup`/`steer` 队列，核验 `steer` 仅限发起人/管理员）
  - `packages/agent/src/tools/types.ts`（`ToolRiskLevel`、`ToolApprovalPolicy`、`ToolGuardAction`、`ToolEntry`、`ToolExecutionContext`、`ToolExecutionResult`）
  - `packages/agent/src/tools/registry.ts`（Zod 工具注册表、`z.toJSONSchema()` 投影、按 `ctx.effect` 自动反注册）
  - `packages/agent/src/tools/pipeline-basic.ts`（M2 最小工具执行器：G1 Zod 校验 + `resolveInput` 深冻结 + G2 `tools/pre-execute` 瀑布 + 单调否决初版守卫 + G4 超时与 `AbortSignal` + G5 保序汇总；M4 在 `pipeline.ts` 扩展审批/沙箱/Spill）
  - `packages/agent/src/loop/turn-machine.ts`（10 态 `TurnPhase` `TurnMachine`：`processing_input → awaiting_model → streaming → scheduling_tools → awaiting_permission → executing_tools → aggregating_results → completed/aborted/error`、`finishReason='length'` 自动续写、`assistant.attempt` 失败留痕、`AbortSignal` 在任意相位收敛并补齐在途工具合成结果）
  - `packages/agent/src/loop/service.ts`（`AgentService` / `ctx.agent`：会话工厂、`submitTurn`、`cancelTurn`、`registerTool`、`getThread`、启动自动运行崩溃恢复）
  - `packages/agent/src/index.ts`
- **必写测试**：
  - `packages/agent/test/turn-machine.test.ts`（纯文本闭环、多步只读并行/写串行工具闭环、`AbortSignal` 任意相位熔断、`finishReason='length'` 续写、超过 `maxStepsPerTurn` 终结）
  - `packages/agent/test/durable-inbox.test.ts`（`followup` 下轮自动出队、`steer` 下步插队与普通成员降级、崩溃重放重建队列）
  - `packages/agent/test/agent-headless.test.ts`（红线 4 无头验收：零 `protocol`/`runtime` 依赖独立跑通多轮工具调用）

##### Unit `W2-4` · `@elysia-ai/runtime` 核心纯引擎与基础服务（Filter / Permissions / Tokenizer / i18n / Identity）

- **文件所有权（独占）**：
  - `packages/runtime/src/filters/regex-guard.ts`（正则线性安全静态校验：拒嵌套量词/重叠交替/反向引用/lookaround、限模式长 ≤ 256 / 输入长 ≤ 4096，违规抛 `FILTER_UNSAFE_REGEX`；线性无回溯 `glob` 匹配器）
  - `packages/runtime/src/filters/ast.ts`（`FilterField`、`FilterNode` Zod Discriminated Union、拒 `{}` 抛 `FILTER_SYNTAX_ERROR`、深度 16/节点 1024/集合 50000 上限 `FILTER_COMPLEXITY_EXCEEDED`、空值一律 `false`、`in`/`nin` 预编译 `Set`、`compileFilterAst`、`evaluateFilter`、`explainFilter`）
  - `packages/runtime/src/filters/service.ts`（`FilterService` / `ctx.filters`：静态 `entry.filter` + 动态 `channel_rules` 四层作用域层叠与编译缓存、`scope()`、`matchesContext()`）
  - `packages/runtime/src/permissions/cycle.ts`（`expandCapabilitiesSafely` 三色 DFS 检环，命中 `visiting` 严格 Fail-Closed 返回拒绝）
  - `packages/runtime/src/permissions/service.ts`（`PermissionService` / `ctx.permissions`：第一层稀疏 `runtime.permissionLevels` L0 热读 + 第二层 `permission_policies` 显式 `deny` 一票否决 + 环路 Fail-Closed + 分片 LRU 缓存）
  - `packages/runtime/src/commands/tokenizer.ts`（Element-Aware 分词器：保留 `<at>`/`<image>` 原子、中英文引号与转义、负数不误判短选项、`--` 终结符、未闭合引号抛 `SessionUserError`）
  - `packages/runtime/src/commands/args.ts`（Zod 参数映射与 `cmdArgs` 辅助 + 自动用法文本生成）
  - `packages/runtime/src/i18n/service.ts`（`I18nService` / `ctx.i18n`：三层 Locale 解析、BCP-47 回退树、Element 同层插值 `renderElements()`、L0 `i18nOverrides` 热覆盖）
  - `packages/runtime/src/identity/service.ts`（`IdentityService` / `ctx.identity`：`UserFlag`、`Principal`、`resolvePrincipal()`、`resolveOrCreateAccount()` 共享同键单飞合并 + 幂等建档 + LRU 缓存、`removeUser()` 事务内物理删 `identities` + 软删 `users` 并触发 `onUserRemoved`、`flags` SQL 原子位运算）
- **必写测试**：
  - `packages/runtime/test/filter-ast.test.ts`（空值语义 `false`、空对象 `FILTER_SYNTAX_ERROR`、复杂度上限、1500 项 `Set` 单次求值 `< 0.1ms`、灾难回溯正则被 `FILTER_UNSAFE_REGEX` 拒绝、`explainFilter` 短路标记）
  - `packages/runtime/test/permissions.test.ts`（显式 `deny` 无视 `priority` 一票否决、`channel > guild > platform > global` 覆盖、角色继承成环 Fail-Closed 返回 `false`、动态等级向上取整）
  - `packages/runtime/test/tokenizer-and-i18n.test.ts`（Element 原子保留、中英文引号、负数与 `--`、BCP-47 回退与 Element 同层插值）
  - `packages/runtime/test/identity.test.ts`（并发单飞建档零孤儿行、`removeUser` 释放平台槽位且保留 `users` 软删行、20 路 `users.flags` 原子位运算）

#### Wave 2B（依赖 Wave 2A，5 个 Worker 完全并行，0 文件重叠）

##### Unit `W2-5` · `@elysia-ai/runtime` 入站管线、频道路由、指令服务与调度基础骨架

- **文件所有权（独占）**：
  - `packages/runtime/package.json`（仅依赖 `@elysia-ai/kernel`、`@elysia-ai/database`、`@elysia-ai/protocol`、`zod`；严禁依赖 `agent`/`bot-agent`）
  - `packages/runtime/tsconfig.json`
  - `packages/runtime/src/runtime/anti-echo.ts`（固定容量 4096 / TTL 15s 出站指纹环与 `echoHop > maxSelfEchoHops` 熔断）
  - `packages/runtime/src/runtime/routing.ts`（`ChannelRoutingMode` 6 态判定、`exclusive-auto` 原子 SQL CAS 抢主、`/claim` & `/unclaim` 数据操作）
  - `packages/runtime/src/runtime/session.ts`（瞬时 `InboundSession`：原型焊接 `[Context.filter]`、`disposed` 生命周期守卫、`reply`/`send`/`t`/`prompt`）
  - `packages/runtime/src/runtime/service.ts`（`RuntimeService` / `ctx.runtime`：`SelfMessagePolicy`、`MiddlewareOrder`、`HANDLED`、`MAX_DEPTH = 64`、监听 `protocol/message` 与 `runtime/after-send`、独占写 `channels`、`send()` 透传 `OutboundFilterContext` 给 `ctx.protocol.send` 绝不重复派发）
  - `packages/runtime/src/commands/service.ts`（`CommandService` / `ctx.commands`：前缀树匹配、Zod 校验与 `SessionUserError`、挂载 `order: 100` 与 `order: 900` Levenshtein 模糊纠错、`exposeAsTool` 契约与 `listExposedTools()`/`onRegistryChange()`、内置 `/help` 与 `/status`）
  - `packages/runtime/src/scheduler/service.ts`（`SchedulerService` / `ctx.scheduler` M2 基础内存 `after`/`cron` 与表访问骨架，M4 补全持久化 CAS 调度）
  - `packages/runtime/src/index.ts`
- **必写测试**：
  - `packages/runtime/test/pipeline-self-echo.test.ts`（`author.isSelf` 三态策略、`user.isBot` 不误拦截、Anti-Echo 跳数熔断、`MAX_DEPTH = 64` 抛 `RUNTIME_MIDDLEWARE_MAX_DEPTH`、管线结束置 `disposed = true`）
  - `packages/runtime/test/routing.test.ts`（6 态频道路由、`exclusive-auto` 并发 CAS 仅 1 个 Bot 胜出）
  - `packages/runtime/test/commands.test.ts`（子指令匹配、Zod 错参抛 `SessionUserError` 不打 ERROR 堆栈、Levenshtein 纠错不泄露无权指令、`exposeAsTool` 变更通知）

##### Unit `W2-6` · `@elysia-ai/plugin-adapter-onebot`（L6 首批一等 QQ 适配器）

- **文件所有权（独占）**：
  - `plugins/adapter-onebot/{package.json,tsconfig.json}`（含 `"elysia"` 清单，`inject: ['protocol']`）
  - `plugins/adapter-onebot/src/{config.ts,cq-code.ts,card-sanitizer.ts,echo-broker.ts,rate-limiter.ts,bot.ts,adapter.ts,index.ts}`
- **核心导出与实现要点**：正向 WS（`WsClientAdapter`）/ 反向 WS（独立端口或 `ctx.get('webui', true)` 挂载）/ HTTP 三模接入；`OneBotEchoBroker` 请求关联与 `AbortSignal`/超时回收；CQ 码（最后解 `&amp;`）与 Array 段双向翻译；匿名消息标 `persistPolicy = 'skip'`；JSON/XML 卡片剥离危险 scheme 防钓鱼；Per-Guild 令牌桶限速（默认 3 msg/s, burst 5）与风控指数冷却；严格 `author.isSelf = String(user_id) === String(self_id)`。
- **必写测试**：`plugins/adapter-onebot/test/{cq-code.test.ts,echo-broker.test.ts,onebot-adapter.test.ts}`

##### Unit `W2-7 / W2-8` · 大自在天协议基础包与统一 `@elysia-ai/plugin-llm`（零 Cordis 协议引擎 + L6 多协议模型源插件）

- **文件所有权（独占）**：
  - `packages/maheshvara/`（`@elysia-ai/maheshvara`：Core 2 `大自在天` v2 IR、`Spec` 校验器、84 操作码 `DSL 3` 编译器与字节码 VM、`ConversionPolicy` v2、`ContinuationCodec`、`ProtocolTransport` 与去重 `discoverSourceModels()`）
  - `packages/protocol-{openai,responses,anthropic,gemini,custom}/`（5 个零 Cordis 独立 EAPI v5 协议包、`ProtocolRegistry` 与 `WireOverrideSpec`）
  - `plugins/plugin-llm/{package.json,tsconfig.json}`（含 `"elysia"` 清单，`inject: ['llm', 'config']`，软探测 `webui` 注册 `llmSource/previewWire` 与 `llmSource/verifyCustomProtocol`）
  - `plugins/plugin-llm/src/{config.ts,bridge.ts,key-pool.ts,source-provider.ts,rpc.ts,index.ts}`
- **核心导出**：统一协议中心多 Key 模型源插件（全面取代早期独立 OpenAI / Anthropic 插件），同时支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages（含 Prompt Caching）、Google Gemini GenerateContent 与自定义 EAPI v5 协议包、多协议回退、任意 `wireOverrides`、完整映射 `thinking`/`text`/`tool_use` 块与 4 桶互斥 Token、`Retry-After` 退避及 `ctx.config.getSecret()` 动态鉴权零落日志。
- **必写测试**：`packages/maheshvara/test/*`、`packages/protocol-*/test/*`、`plugins/plugin-llm/test/{config-and-key-pool.test.ts,protocols-e2e.test.ts}`

##### Unit `W2-9` · `@elysia-ai/plugin-tools-core`（L6 首批 3 个内置安全只读工具）

- **文件所有权（独占）**：
  - `plugins/tools-core/{package.json,tsconfig.json}`（含 `"elysia"` 清单，`inject: ['agent']`）
  - `plugins/tools-core/src/{time.ts,web-fetch.ts,status.ts,index.ts}`
- **核心导出**：`core.get_time`（时区时间查询）、`core.web_fetch`（只读网页摘要抓取，内置 SSRF 私有网段拦截 + 响应字节上限 + 不可信定界标注）、`core.runtime_status`（基础只读运行状态查询）；全部声明 `readOnly: true, concurrencySafe: true, riskLevel: 'low'`。
- **必写测试**：`plugins/tools-core/test/{time.test.ts,web-fetch.test.ts}`（含 SSRF 拦截 `127.0.0.1`/`169.254.169.254` 用例）

#### Wave 2C（依赖 Wave 2B，2 个 Worker 并行完成 M2 垂直闭环）

##### Unit `W2-10` · `@elysia-ai/bot-agent`（L4 原生融合基础版）

- **文件所有权（独占）**：
  - `packages/bot-agent/package.json`（依赖 `kernel`、`protocol`、`runtime`、`agent`；0 数据库写操作）
  - `packages/bot-agent/tsconfig.json`
  - `packages/bot-agent/src/config.ts`（`ChannelFusionProfile`、`mode: 'standard' | 'delegated'`、`delegatedPlatforms`、防抖与旁听参数 Schema）
  - `packages/bot-agent/src/conversation-key.ts`（4 种路由模式：`direct` / `channel_shared` / `thread_isolated` / `channel_per_user`）
  - `packages/bot-agent/src/ambient-buffer.ts`（Per-`(platform, channelId)` 有界脱敏内存环形旁听缓冲：默认 20 条/15 分钟/300 字截断）
  - `packages/bot-agent/src/debounce.ts`（Per-`(conversationKey, userId)` 滑动防抖合批窗口，支持注入可控时钟）
  - `packages/bot-agent/src/envelope.ts`（不可伪造结构化元头 + `<runtime-context>` 边界转义，贯彻“归因 ≠ 授权”）
  - `packages/bot-agent/src/stream-hub.ts`（单源多端 `StreamHub`：`Promise.allSettled` 扇出 + 单向秩状态机 `waiting(0) < working(1) < done(2)` 防乱序覆写）
  - `packages/bot-agent/src/im-chunker.ts`（面向 OneBot 等不可编辑平台的语义分段投影 + Markdown 代码块状态机自动闭合/续开 + 群级发送限流）
  - `packages/bot-agent/src/service.ts`（`BotAgentFusionService` / `ctx.fusion`：挂载 `PREPROCESS (-50)` 旁听采样与 `FUSION (500)` 唤醒入口，提交 Durable Inbox 后立即 `return handled()` 释放 `InboundSession`；在 `tools/pre-execute` 挂载 `ctx.permissions` 守卫）
  - `packages/bot-agent/src/index.ts`
- **必写测试**：
  - `packages/bot-agent/test/ambient-and-debounce.test.ts`（旁听容量/TTL 裁剪、Fake Timers 确定性防抖合批、`delegated` 模式自动跳过不双触发）
  - `packages/bot-agent/test/stream-hub-and-chunker.test.ts`（单向秩拒绝倒退更新、单端异常不阻断其他订阅端、Markdown 代码块跨片闭合/续开）

##### Unit `W2-11` · M2 测试夹具扩展、CLI P4 装配与 IT-01/IT-02/崩溃恢复集成测试

- **文件所有权（独占）**：
  - `packages/_test-utils/src/{mock-adapter.ts,mock-llm.ts}`（更新 `packages/_test-utils/src/index.ts`）
  - `apps/cli/src/bootstrap.ts`（接入 P4 阶段依次挂载 `protocol → runtime → agent → bot-agent → entries`）
  - `tests/integration/m2-vertical-slice.test.ts`（覆盖 **IT-01** 自发消息防回声与 `MAX_DEPTH`、**IT-02** 群聊 5 条旁听 + 200ms 防抖合批 + 工具调用分段回复、以及进程模拟崩溃后 P3 恢复解锁会话）

#### Step 2 [M2] 验收命令与止步门禁

```powershell
pnpm.cmd run typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run lint; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run check:deps; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run build
```

- **止步门禁（M2 Exit Gate）**：① `@elysia-ai/agent` 独立无头测试通过（红线 4）；② Filter AST / Permissions / Tokenizer / TurnMachine / Recovery / Projection 六大核心引擎单测全绿，且 `vitest.config.ts` 中 `filters`、`permissions`、`turn-machine`、`agent/tools`、`recovery`、`projection` 全部锁定 lines/statements/functions **≥ 90%**（branches ≥ 80%）；③ IT-01、IT-02 与崩溃恢复闭环全绿；④ 本地 Mock / 真机 OneBot 11 联调跑通指令快路径 + `@Bot` 旁听带工具分段回复。

---

### Step 3 [M3] · 常驻控制平面 WebUI MVP（零重启里程碑）

> **设计依据**：[441-控制平面与 RPC](../40-modules/webui/441-control-plane-and-rpc.md)、[442-前端工作台与 SlotCore](../40-modules/webui/442-frontend-and-extensions.md)、[50-IT-04/IT-05 & E2E-01~03](./50-testing-and-quality.md)。

#### 并行工作单元（Wave 3A 后端与契约 → Wave 3B 前端 SPA 与 Starter/E2E 并行）

| Wave | Unit ID | 包与文件所有权 | 核心导出与实现契约 | 必写测试 |
|---|---|---|---|---|
| **3A** | **W3-1** (`webui-backend`) | `packages/webui/{package.json,tsconfig.json,src/{contracts/*,auth.ts,ws-gateway.ts,routes/{diagnostics.ts,config.ts,approvals.ts,data-explorer.ts},service.ts,index.ts}}` | 导出 `@elysia-ai/webui`（`ctx.webui`）与纯类型零 Zod 子入口 `@elysia-ai/webui/contracts`；**严守红线 3：`inject = ['config', 'loader']`，零硬依赖 `database`**；`data/webui-auth.json` 独立鉴权（`owner`/`observer` RBAC）；Hono + `@hono/node-server`（支持 `webui.tls` 直连 Node `https.createServer`）+ `ws` 单端口复用；`EventSeqRingBuffer`（2000 帧）+ `lastSeq` 补洞 + `broadcastVolatile`；仅订阅 **7 个精确白名单事件**（6 有序 + 1 易失 `agent/turn-delta`）；提供 `/healthz`、`/readyz`、`/api/manifest`、`registerRoute`/`registerRpc`/`registerSlot`/`registerMcpApp`/`registerPublicApp` | `packages/webui/test/{auth.test.ts,ws-replay.test.ts,no-db-resilience.test.ts}` |
| **3B** | **W3-2** (`webui-client`) | `packages/webui-client/{package.json,vite.config.ts,tsconfig.json,index.html,src/{main.tsx,lib/*,slots/*,components/*,pages/*}}` | React 19 + Vite 7 + TanStack Query v5 + Zustand v5 + Tailwind CSS v4 + Base UI/Radix + `motion/react` + `@tanstack/react-virtual`；仅 `import type` 自 `@elysia-ai/webui/contracts`；轻量 `SlotCore`（4 Kind × 3 Scope + ErrorBoundary `abdicate`）；5 大 MVP 页面（仪表盘、Zod 表单+JSONC 配置中心、稳定 ID 50 项 Filter Rule Builder + Dry-Run 高亮、实时日志流、基础对话流）；**严禁 `location.reload()`**，`clientBuildHash` 温和 Toast | `packages/webui-client/test/{slot-core.test.ts,rule-builder.test.tsx}` + 产物扫描零 Node 模块泄漏 |
| **3B** | **W3-3** (`starter-and-m3-e2e`) | `Elysia-Plugins/apps/starter/**`；`apps/cli/src/bootstrap.ts`（补齐 P2 先起 `ctx.webui` 塔台）；`tests/integration/m3-control-plane.test.ts`；`tests/e2e/webui.spec.ts` | 开箱即用零代码模板（带中文注释 `elysia.config.json` + 示例 `skills/`）；串联 **IT-04**（修改 `database.url` 触发 L1 重载，WS `close` 次数严格 `= 0`）、**IT-05**（损坏 DB 启动 WebUI 仍 `ACTIVE` 可在线修复）、Playwright **E2E-01/02/03** | `tests/integration/m3-control-plane.test.ts`、`tests/e2e/webui.spec.ts` |

#### Step 3 [M3] 验收命令与止步门禁

```powershell
pnpm.cmd run typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run lint; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run check:deps; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run test:e2e
```

- **止步门禁（M3 Exit Gate）**：IT-04 零断连、IT-05 无 DB 降级可用、E2E-01（50 项规则无错位）/ E2E-02（Dry-Run 高亮）/ E2E-03（WS 断连保草稿 0 刷新）全部通过。**M3 通过后，立即解锁 Step 4A [M4] ∥ Step 4B [V1] ∥ Step 4C [Native C++] 三轨并行！**

---

### Step 4A [M4] ∥ Step 4B [V1] ∥ Step 4C [Native C++]（三轨并行推进）

#### 轨道 4A [M4] · 完整 Agent 工程能力（4 个 Worker 并行）

> **设计依据**：[432](../40-modules/agent/432-session-log-and-memory.md)、[433](../40-modules/agent/433-tools-security-and-sandbox.md)、[434](../40-modules/agent/434-skills-mcp-and-subagents.md)、[435](../40-modules/agent/435-bot-agent-fusion.md)、[425](../40-modules/runtime/425-identity-and-scheduler.md)。

| Unit ID | 包与文件所有权 | 核心导出与实现契约 | 必写测试 |
|---|---|---|---|
| **W4A-1** (`agent-five-gates`) | `packages/agent/src/tools/{pipeline.ts,approvals.ts,tool-search.ts}` + `packages/agent/src/loop/streaming-tools.ts` | 完整 G1–G5 五闸管道、`resolveInput` 同字节防 TOCTOU、`guard` 单调否决严格断言（翻案即抛 `TOOL_GUARD_MONOTONICITY_VIOLATION`）、`streamingToolCoordinator` 流内提前只读并发准入、`ApprovalBroker` 原子 CAS（含 `editedArgs` 复核与超时 Fail-Closed）、`ToolSearch` 延迟加载 | `packages/agent/test/{five-gates.test.ts,approval-cas.test.ts,tool-search.test.ts,streaming-tools.test.ts}` |
| **W4A-2** (`agent-memory-compact`) | `packages/agent/src/memory/{spill.ts,compaction.ts,types.ts}`；`Elysia-Plugins/plugins/plugin-memory/src/*` | 16 KiB `data/spills/` 不可变溢存；三级压缩（`microcompact` / `autoCompact` 写 `surface='replace'` 锚点且不拆散 `tool.call`/`tool.result` / `reactiveCompact` + `rapid-refill` 断路器）；四维 `memory__entries`（`global`/`guild`/`channel`/`user`）Recall + 合并去抖 Extraction + 周期 Dream，群聊强制 `allowPrivate: false` 零隐私泄露 | `packages/agent/test/compaction.test.ts`、`Elysia-Plugins/plugins/plugin-memory/test/memory-isolation.test.ts`（含 100 轮长对话压缩稳态 & 私聊记忆不漏入群聊） |
| **W4A-3** (`agent-skills-mcp`) | `packages/agent/src/prompt/skills.ts` + `packages/agent/src/mcp/{types.ts,stdio-transport.ts,http-transport.ts,atomic-swap.ts,manager.ts}` | 多根 `skills/*/SKILL.md` 扫描、`${SKILL_DIR}` 防穿越替换、内置 `skill.read` 工具与 **428 技能门**（基于 `deriveMessages` 活跃窗口动态重关）；MCP `stdio`/`Streamable HTTP` 客户端、`mcp__<server>__<tool>` 命名空间、**两阶段代际原子交换**与 `workspace` 长连接复用 | `packages/agent/test/{skills-gate-428.test.ts,mcp-atomic-swap.test.ts}` |
| **W4A-4** (`fusion-bridge-scheduler`) | `packages/bot-agent/src/{bridge.ts,approval-router.ts,bot-tools.ts}`；`packages/runtime/src/scheduler/{cron.ts,store.ts,service.ts}`；`plugins/tools-core/src/{memory.ts,spill-read.ts}`；`tests/integration/m4-agent-fusion.test.ts` | Command ↔ Tool 双向原生桥接（严格透传触发者 `Principal` 查 `ctx.permissions`）、`bot.*` 受控工具集、跨端审批卡片分发与 CAS 胜出后反向撤回同步；`ctx.scheduler` 完整数据库持久化 CAS 抢锁 + 指数退避 + `misfirePolicy` + `scheduler.create_reminder` 工具闭环 | `tests/integration/m4-agent-fusion.test.ts`（含 **IT-03** 防提权渗透、双端并发 CAS 审批 4 硬断言、`scheduler` 重启补跑） |

#### 轨道 4B [V1] · B 站直播协议与双总线音频插件（2 个 Worker 并行，零侵入核心）

> **设计依据**：61-B 站三模适配器 (`Elysia-Vtuber/docs/60-vtuber-plugins/61-adapter-bililive.md`)、62-双总线音频插件 (`Elysia-Vtuber/docs/60-vtuber-plugins/62-plugin-audio.md`)。

| Unit ID | 包与文件所有权 | 核心导出与实现契约 | 必写测试 |
|---|---|---|---|
| **W4B-1** (`adapter-bililive`) | `plugins/adapter-bililive/{package.json,tsconfig.json,src/{config.ts,packet.ts,open-client.ts,web-client.ts,echo-guard.ts,gift-combo.ts,migrations.ts,bot.ts,service.ts,index.ts}}` | `ctx.bililive`（`inject: ['protocol', 'identity', 'db']`）；`open`/`hybrid`/`web` 判别联合配置；`zlib`/`brotli` 二进制帧解包；价格统一整数 `priceFen`；`trackGiftCombo` 连击聚合；三层防回声；`7007`/`7008`/`8002` 精确分类止损与 `ctx.effect` LIFO 调 `appEnd`；协议事件统一 `platform='bililive'`、身份按 `bililive-open`/`bililive` 凭据域调 `ctx.identity.resolveOrCreateAccount`；`plugin:bililive` 3 张表（`bililive__sessions`/`viewer_stats`/`event_log`）+ 2s 节流批量落库 | `plugins/adapter-bililive/test/{packet-combo.test.ts,echo-guard.test.ts,error-codes.test.ts,migrations.test.ts}` |
| **W4B-2** (`plugin-audio`) | `plugins/plugin-audio/{package.json,tsconfig.json,src/{config.ts,rpc-client.ts,process-manager.ts,ducking.ts,service.ts,index.ts}}` | `ctx.audio`（`inject: ['config']`，**0 张表**）；`managed`/`attach` 执行器托管与 5s→60s 指数重拉；WS JSON-RPC 2.0 + Bearer 鉴权 + `system.hello`/30s `system.ping`；`music`/`voice` 双总线完全隔离；Auto-Ducking 平滑闪避与手动调音量联动；30Hz 电平 `subscribeLevels` 内存扇出 + `ctx.webui.broadcastVolatile('audio.levels', ...)` | `plugins/plugin-audio/test/{ducking.test.ts,rpc-client.test.ts,audio-service.test.ts}`（Mock WS 执行器全链路验证） |

#### 轨道 4C [Native C++] · 跨平台 C++20 无状态原生音频执行器（与 TS 仓独立构建）

| Unit ID | 目录与文件所有权 | 核心交付契约 | 必写测试与构建验证 |
|---|---|---|---|
| **W4C-1** (`native-audio`) | `native/CMakeLists.txt`、`native/common/**`、`native/audio-executor/**` | 共享 `127.0.0.1` WS JSON-RPC 2.0 + Bearer 令牌鉴权基座；无窗口 `elysia-audio-executor`（默认 `:19277`），基于 `miniaudio` + `stb_vorbis` + Windows Media Foundation / macOS AudioToolbox 原生 AAC/M4S 解码实现 `music`/`voice` 双总线播放/暂停/跳转/音量、30Hz RMS/Peak 电平通知、单调 `playbackId` 隔离与 WASAPI/CoreAudio/PulseAudio 设备枚举（Live2D 已在第二轮审计演进中退役 C++ 执行器，统一采用跨平台 WebGL2 渲染） | `node scripts/test-native.mjs` 异地 CMake Release 编译通过；CTest `elysia_audio_unit_tests` 与 `audio-executor` WS 协议 E2E 全绿 |

#### Step 4 验收命令与止步门禁

```powershell
pnpm.cmd run typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run lint; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run check:deps; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run build
```

- **止步门禁**：4A 通过 IT-03、双端并发 CAS 审批、100 轮压缩稳态、428 技能门与 MCP 无损原子交换；4B 通过 `7007`/`7008` 止损、双总线闪避与 L1 重载 WebUI 零断连；4C `audio-executor` 协议联调全绿。

---

### Step 5B [V2] · 独立点歌台与多通道语音播报（零 LLM 即可开播）

> **设计依据**：64-点歌台插件 (`Elysia-Vtuber/docs/60-vtuber-plugins/64-plugin-jukebox.md`)、65-TTS 插件 (`Elysia-Plugins/docs/65-plugin-tts.md`)。**仅依赖 Step 4B + `audio-executor`，无需等待 M4/M5/M6**。

| Unit ID | 包与文件所有权 | 核心导出与实现契约 | 必写测试 |
|---|---|---|---|
| **W5B-1** (`plugin-jukebox`) | `plugins/plugin-jukebox/{package.json,tsconfig.json,src/{config.ts,sources/*,ssrf-guard.ts,blacklist.ts,queue.ts,now-playing.ts,migrations.ts,commands.ts,service.ts,index.ts}}` | `ctx.jukebox`（`inject: ['audio', 'commands', 'permissions', 'identity', 'db']`）；6 音源（`netease`/`qqmusic`/`bilibili`/`kugou`/`kuwo`/`local`）+ 域名白名单 SSRF 防护 + 反掩码凭据外泄校验；解析前/后双重黑名单；舰长/SC 付费插队、单人限额/冷却、空闲歌单轮播、原子写 `data/jukebox/now-playing.txt`；`plugin:jukebox` 5 张表迁移与重启恢复；指令 `exposeAsTool: true` 同时支持 B 站弹幕与 QQ 群 | `plugins/plugin-jukebox/test/{ssrf-and-blacklist.test.ts,queue-recovery.test.ts,migrations.test.ts}` |
| **W5B-2** (`plugin-tts`) | `plugins/plugin-tts/{package.json,tsconfig.json,src/{config.ts,text-splitter.ts,cache.ts,drivers/*,security.ts,migrations.ts,service.ts,index.ts}}` | `ctx.tts`（`inject: ['audio', 'db']`）；4 种驱动（`openai-speech`/`gpt-sovits`/`http-template`/`edge-tts`）；文本净化与句级并行预合成（默认并发 2）+ `data/cache/tts/` SHA-256 磁盘 LRU；`interrupt: true` 即时打断；`owner` 鉴权、反掩码外泄拦截与内网元数据 SSRF 防护；`plugin:tts` 1 张表（`tts__channels`，密钥仅存 `${secret:...}`） | `plugins/plugin-tts/test/{splitter-cache.test.ts,pipeline-barge-in.test.ts,security-and-migrations.test.ts}` |

#### Step 5B [V2] 验收命令与止步门禁

- 运行全套 `typecheck` / `lint` / `check:deps` / `test` / `build`。
- **止步门禁（V2 Exit Gate）**：零 LLM 环境下，同一套 `ctx.jukebox` 与 `ctx.tts` 服务同时响应 B 站弹幕与 QQ 群指令；强杀 `audio-executor` 后 5 秒内自愈恢复队列；密钥零明文落库；全部 `plugin:*` 表零跨写入域物理外键。

---

### Step 6 [V3] · 跨平台 WebGL2 Live2D 与 AI Vtuber 工作站合流

> **设计依据**：63-Live2D 插件 (`Elysia-Vtuber/docs/60-vtuber-plugins/63-plugin-live2d.md`)、66-导播台与 OBS (`Elysia-Vtuber/docs/60-vtuber-plugins/66-plugin-live-studio.md`)。**前置依赖：Step 4A [M4] + Step 5B [V2]**（Live2D 已全面迁移至浏览器 / OBS WebGL2 渲染，不再依赖 C++ 执行器）。

| Unit ID | 包与文件所有权 | 核心导出与实现契约 | 必写测试 |
|---|---|---|---|
| **W6-1** (`plugin-live2d`) | `plugins/plugin-live2d/{package.json,tsconfig.json,src/{config.ts,model-validator.ts,webgl-hub.ts,webgl-renderer-assets.ts,lip-sync.ts,addons/*,service.ts,index.ts}}` | `ctx.live2d`（`inject: ['config']`，**0 张表**）；基于 `fstat` 同句柄限域的模型包防逃逸与硬资源上限校验及两级错误分级；内置跨平台 WebGL2 渲染中心（`Live2dWebglHub`：`/public/plugin-live2d` + 独立回环回退服务 + `serveWebglAsset` 供 `/overlay/live2d` 复用；有 `sdkDir/live2dcubismcore.min.js` 时报 `webgl-cubism`，否则诚实报 `webgl-preview`）；子插件隔离按需挂载 `audio`（30Hz 口型同步）、`commands`（`admin`）、`agent`（`live2d:read` / `live2d:express` 默认 `member`）、`webui` | `plugins/plugin-live2d/test/{model-validator.test.ts,lip-sync-echo.test.ts,webgl-hub.test.ts}` |
| **W6-2** (`plugin-live-studio`) | `plugins/plugin-live-studio/{package.json,tsconfig.json,src/{config.ts,instant-rules.ts,adaptive-batcher.ts,tri-channel.ts,overlay-server.ts,migrations.ts,ui/*,service.ts,index.ts}}` + `tests/integration/v3-vtuber-convergence.test.ts` | `ctx.liveStudio`（`inject: ['runtime', 'db']`，其余全部子插件/可选软探测）；**`490` 槽位（`MiddlewareOrder.FUSION - 10`）单点接管 `platform='bililive'` 非指令弹幕并 `return handled()` 彻底阻断与 `ctx.fusion` 双触发**；零 Token `InstantRuleEngine`（含全局/单人冷却）；高密度 `AdaptiveBatcher` + `live.stay_silent` 工具；流式句级三通道表达（弹幕 + Live2D/OBS 字幕 + 房间级隔离 TTS）；`ctx.webui.registerPublicApp('/overlay', ...)` 5 路只读令牌 OBS 叠加层（含 `/overlay/live2d` WebGL 视图 + 过期令牌周期清扫 WS `4001`/SSE `revoked`）；5 大无卡片 Studio 工作区与严格 `MessagePort` 门禁 `bridge.js`；`plugin:live_studio` 2 张表迁移 | `plugins/plugin-live-studio/test/{instant-rules.test.ts,batcher-and-routing.test.ts,overlay-auth.test.ts,adversarial-hardening.test.ts}` + `tests/integration/v3-vtuber-convergence.test.ts` |

#### Step 6 [V3] 验收命令与止步门禁

- 运行全套 `typecheck` / `lint` / `check:deps` / `test` / `build`。
- **止步门禁（V3 Exit Gate）**：① 命中零 Token 规则 50ms 内答谢且 `ctx.llm` 调用数 `= 0`；② `490` 槽位接管与 `delegated` 双保险下同一直播间 0 双重触发 LLM；③ Overlay 令牌越权访问管理路由严格返回 `401`/`403`；④ 粉丝经 `ctx.identity` 绑定 QQ + B 站后，QQ 群公开偏好/称呼记忆在直播间弹幕无感召回且私聊私密记忆严格不泄露。

---

### Step 7 [M5 → M6] · 多平台联邦生态与生产加固发布（迈向 `v1.0.0`）

> **设计依据**：[412-Satori 联邦](../40-modules/protocol/412-adapter-and-encoder.md)、[413-多平台适配](../40-modules/protocol/413-onebot-and-adapters.md)、[423-多 Bot 路由](../40-modules/runtime/423-permissions-and-routing.md)、[425-跨平台绑定](../40-modules/runtime/425-identity-and-scheduler.md)、[433-OS 沙箱](../40-modules/agent/433-tools-security-and-sandbox.md)、[434-子代理](../40-modules/agent/434-skills-mcp-and-subagents.md)、[442-MCP Apps](../40-modules/webui/442-frontend-and-extensions.md)、[451-守护与 OTel](../40-modules/ops/451-cli-daemon-and-observability.md)。

#### Wave 7A [M5] · 多平台生态与 Satori 双向联邦（5 个 Worker 并行）

| Unit ID | 包与文件所有权 | 核心导出与实现契约 | 必写测试 |
|---|---|---|---|
| **W7A-1** (`satori-federation`) | `Elysia-Plugins/plugins/adapter-satori/**` | 基于 `ProtocolMethods` 元表自动生成 Satori Server `POST /v1/:method` + `WS /v1/events`（5 分钟重放环）与 Satori Client（继承 `WsClientAdapter`），以官方独立插件 `@elysia-ai/plugin-adapter-satori` 交付 | `Elysia-Plugins/plugins/adapter-satori/test/satori-federation.test.ts`（Client ↔ Server 双向闭环与 `sn` 断线重放） |
| **W7A-2** (`adapter-telegram`) | `plugins/adapter-telegram/**` | Telegram Bot API 适配器：`streamingEdit: true`（`editMessageText` 节流原地更新）、Inline 审批按钮、原生斜杠同步 | `plugins/adapter-telegram/test/telegram-adapter.test.ts` |
| **W7A-3** (`adapter-discord`) | `plugins/adapter-discord/**` | Discord Gateway 适配器：Slash Command 映射、Thread 线程隔离会话、组件交互与流式消息编辑 | `plugins/adapter-discord/test/discord-adapter.test.ts` |
| **W7A-4** (`adapter-lark`) | `plugins/adapter-lark/**` | 飞书（Lark）开放平台适配器：互动卡片流式更新、审批卡片回调与企业群权限映射 | `plugins/adapter-lark/test/lark-adapter.test.ts` |
| **W7A-5** (`cross-platform-ops`) | `packages/runtime/src/identity/bind-code.ts`、`packages/runtime/src/commands/admin-ops.ts`、`tests/integration/m5-multi-platform.test.ts` | `/bind` 8 位高熵防冒领一次性绑定码（5 次失败锁 10 分钟、禁静默吞并高权账号、安全解绑保护）；`/claim` & `/unclaim` 运营指令完备；多 Bot 同群路由与跨平台记忆互通集成测试 | `packages/runtime/test/identity-bind.test.ts`、`tests/integration/m5-multi-platform.test.ts` |

#### Wave 7B [M6] · 生产加固、安全沙箱、PG 16 与 `v1.0.0`（5 个 Worker 并行）

| Unit ID | 包与文件所有权 | 核心导出与实现契约 | 必写测试 |
|---|---|---|---|
| **W7B-1** (`agent-subagents`) | `packages/agent/src/subagents/{types.ts,profiles.ts,manager.ts,backend.ts}` | `spawn`（空白上下文+单调收窄工具白名单）与 `fork`（已完成轮次前缀分叉）、Markdown Profile 加载、`maxConcurrentSubagents = 8`、`maxSubagentDepth = 1`、父取消级联、审批镜像与后台结果回流 Durable Inbox、进程外 ACP `AgentExecutionBackend` 接缝 | `packages/agent/test/subagents.test.ts` |
| **W7B-2** (`agent-sandbox`) | `packages/agent/src/tools/sandbox/{types.ts,linux-bwrap.ts,macos-seatbelt.ts,windows-guard.ts,factory.ts}` | `SandboxBackend`（`off`/`read-only`/`workspace-write`）、三端原生/受控实现、环境缺失严格 Fail-Closed（`TOOL_SANDBOX_UNAVAILABLE` 绝不裸跑）、受控单次提权 Justification Flow 强落 G3 审批 | `packages/agent/test/sandbox.test.ts` |
| **W7B-3** (`database-postgres`) | `packages/database/src/dialects/postgres.ts`、`packages/database/src/migrations/pg-compat.ts`、`tests/integration/pg-contract.test.ts` | PostgreSQL 16+ 驱动（`pg`、`INT8` 安全解析、`JSONB` 编解码、连接池健康检查）；三仓 CI 分别实跑 SQLite + PG 16 双库 12 核心表 + 3 通用插件表 + 10 直播插件表（共 25 表）全量迁移与 CAS 契约测试 | `tests/integration/pg-contract.test.ts` |
| **W7B-4** (`webui-mcp-apps`) | `packages/webui/src/routes/mcp-apps.ts`、`packages/webui-client/src/components/McpAppSandbox.tsx`、`packages/webui-client/src/slots/sdk.ts` | 受限 `iframe`（无 `allow-same-origin` + 独立 `/apps/:pluginId/*` 禁 Cookie + `postMessage` JSON-RPC 桥）与 `SlotCore` 第三方扩展 SDK | `tests/e2e/mcp-apps-sandbox.spec.ts` |
| **W7B-5** (`cli-daemon-otel-chaos`) | `apps/cli/src/{supervisor.ts,ipc.ts,commands/{dev.ts,web.ts,doctor.ts,export-session.ts}}`、`packages/kernel/src/logging/otel-bridge.ts`、`tests/chaos/**` | 轻量双进程 Supervisor（精确处理退出码 `0`/`1`/`51`/`52`、10s IPC 心跳 3 次超时回收、60s 5 次崩溃熔断）；`elysia dev` / `web` / `doctor` / `export-session`（脱敏 `.jsonl`）；OpenTelemetry OTLP Span 导出桥；L4 压力与混沌压测剧本（50 群×20 msg/s、`AbortSignal` 并发熔断、`SIGKILL` 强杀重启恢复） | `apps/cli/test/supervisor.test.ts`、`tests/chaos/{burst-soak.mjs,abort-storm.mjs,sigkill-recovery.mjs}` |

#### Step 7 [M5 → M6] 验收命令与最终止步门禁

```powershell
pnpm.cmd run typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run lint; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run check:deps; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm.cmd run test:e2e; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node scripts/docs-check.mjs --strict-modules
```

- **止步门禁（v1.0.0 Release Gate）**：G1–G6 与 `check:capabilities` 全部绿灯；SQLite 与 PostgreSQL 16 双库契约全绿；CI/Nightly L4 混沌套件（`burst-soak` WAL 0 未捕获 `SQLITE_BUSY` + P99/RSS 断言、`abort-storm` 含 L1 热卸载 `< 1s` 收敛、`sigkill-recovery` 500ms 内恢复）全绿，正式发版前于预发环境完成人工长周期浸泡复验；`Elysia-Plugins/apps/starter` 与全部 L6 插件仅凭公开 `"exports"` 与 `"elysia"` 清单通过 `verify-exports` 与 `check:deps` 独立构建、热重载与挂载 WebUI Slot / MCP App。

---

## 五、Swarm 派单标准 Brief 模板与流转 SOP

为使 `@coordinator` 在各 Wave 间零摩擦并发派单，每张 Worker Brief 统一包含以下 6 段：

```text
@<worker-name> 认领 <Step X / Wave X.Y / Unit Wx-y>：
1. 【文件所有权（严禁越界编辑）】仅允许创建/修改：<精确路径列表>；禁止修改 docs/ 与其他 Unit 文件。
2. 【必读规范】docs/50-engineering/52-implementation-plan.md + <对应模块规范页>。
3. 【核心导出与契约】<导出类/函数/类型清单与不变量>。
4. 【必守红线】7 条全局代码风格铁律（R1-R7，重点审验零冗余兜底与公共 API 完整 JSDoc）+ TS 可擦除红线 + 6 条依赖红线。
5. 【必写测试与本地验收】编写 <测试文件列表>，在 PowerShell 使用 pnpm.cmd 跑通 typecheck / lint / check:deps / test。
6. 【交付交接】不要 git commit；完成后在看板 @verifier 附上改动文件清单、关键设计与实跑输出。
```

### 标准 Wave 收口节拍

1. **派发**：`@coordinator` 同波并行创建全部零文件冲突的 Worker，每名 Worker 直奔各自目录实现与单测。
2. **评审**：Worker 自测全绿后直接 `@verifier` 请求五维审查（不抄送 `@coordinator` 节省上下文）。
3. **闭环**：`@verifier` 发现缺陷直接 `@<worker>` 按 `文件:行号 + 违规条文 + 修改建议` 打回；同波全部 Unit 五维零缺陷通过后，`@verifier` 统一 `@coordinator [done]`，由 `@coordinator` 解锁下一 Wave 或执行统一集成提交。
