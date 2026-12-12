# 50 · 分层测试策略、质量门禁与工程交付规范（Testing, Quality Gates & Delivery）

> **一句话定位**：Elysia-AI 不靠“上线碰运气”和“肉眼点一点”兜底，而是用**四层测试金字塔**验证从纯函数逻辑到真机崩溃恢复的每一环，再用 **6 道自动化 CI 质量门禁（G1~G6）**锁死类型安全、架构边界与文档一致性，让每一次合入都可验证、可回溯、可放心交付。
>
> **生活化类比**：造一架靠谱的飞机，不能等全机拼完直接拉上跑道试飞——**单元测试**是在实验室里把每颗阀门和传感器单独测透；**契约与集成测试**是把发动机、油路和航电接上模拟台架通电联调；**Playwright E2E** 是坐进真实驾驶舱按一遍所有开关与仪表盘；**压力与混沌测试**是在暴雨、强风和模拟断电下做极限耐久演练；而 **G1~G6 CI 门禁**则是每道工序的自动质检闸机，任何一颗不合格的螺丝都进不了总装车间。

---

## 一、四层测试金字塔全景

Elysia-AI 的测试体系按“**执行速度从毫秒到分钟、隔离度从纯函数到多进程混沌、运行频率从每次保存代码到发布前压测**”严格划分为四层：

```text
                       ▲
                      / \
                     / L4 \        压力与混沌测试（Soak & Chaos）
                    / 混沌  \       高并发多群突发 · AbortSignal 熔断 · SIGKILL 重启恢复
                   /─────────\      工具：Node 脚本 + 真实 Worker 子进程 ｜ 频率：Nightly / Release
                  /    L3     \
                 /  前端 & E2E  \   WebUI 交互与断连续传验证
                /───────────────\   工具：Playwright + 真实 Hono/WS 后端 ｜ 频率：PR / Merge
               /       L2        \
              /   契约与集成测试    \ 真实 SQLite 内存迁移 · CAS 竞争 · Mock Adapter+LLM 闭环 · L1 零断连
             /─────────────────────\ 工具：Vitest + better-sqlite3(:memory:) ｜ 频率：每次 PR
            /          L1           \
           /        单元测试          \ Filter AST · 权限环路 · Tokenizer/Zod · TurnMachine · 恢复 · 投影
          /───────────────────────────\ 工具：Vitest 4（全内存，秒级跑完）｜ 频率：本地保存 / 每次提交
```

### 四层职责、耗时预算与触发时机总表

| 层级 | 名称 | 核心工具 | 单次全量耗时预算 | 触发时机 | 核心验证目标 |
|---|---|---|---|---|---|
| **L1** | 单元测试（Unit） | Vitest 4（原生 ESM） | `< 10s` | 本地实时 watch / 每次 PR | 纯算法、状态机、边界条件、安全不变量与性能基准 |
| **L2** | 契约与集成测试（Contract & Integration） | Vitest 4 + SQLite `:memory:` + Mock Adapter / Mock LLM | `< 30s` | 每次 PR / 合并前必过 | 跨包协作、12 表迁移与 CAS 并发、L1 热更不断连 |
| **L3** | 前端与 E2E 测试（Frontend E2E） | Playwright + 真实 `@elysia-ai/webui` | `< 90s` | PR（涉 WebUI/协议）/ 主干合入 | 复杂表单长列表稳定性、Dry-Run 可视化、WS 断连保草稿 |
| **L4** | 压力与混沌测试（Load & Chaos） | Node 24 压测驱动 + `@elysia-ai/cli` Worker | `5 ~ 15 min` | 每日 Nightly / 版本发布前 | 高并发 WAL 稳定性、强杀恢复、内存与 Fiber 泄漏审计 |

---

## 二、分层测试细则与必测用例矩阵

### 2.1 Layer 1：单元测试（Vitest）

单元测试严禁触碰外网、真实 IM 平台或宿主机文件系统，全部在毫秒内完成。以下 **6 大核心引擎**属于框架安全与正确性命脉，必须配备穷举式边界用例：

| 被测模块 | 所属包 / 服务 | 强制覆盖的必测场景与断言标准 |
|---|---|---|
| **1. Filter AST 引擎** | `@elysia-ai/runtime` (`ctx.filters`) | ① **空值语义**：待测属性为 `undefined` / `null` 时，所有正向运算符（`eq`/`in`/`regex`/`gt` 等）一律返回 `false`，绝不静默放行；<br>② **空对象拒绝**：传入 `{}` 或无有效操作符的节点时，校验阶段直接抛出 `FILTER_SYNTAX_ERROR`（Fail-Loud），彻底杜绝 Koishi 式“配置漏写却静默全匹配”；<br>③ **复杂度护栏**：超过最大嵌套深度或节点数时抛出 `FILTER_COMPLEXITY_EXCEEDED`；<br>④ **千项集合性能**：构造包含 `1,000+` 个频道/用户 ID 的 `in` / `nin` 规则，验证预编译自动转换为 `Set<string>`，单次 `evaluate` P99 `< 0.1ms`。 |
| **2. 两层动态权限引擎** | `@elysia-ai/runtime` (`ctx.permissions`) | ① **显式拒绝一票否决**：`permission_policies` 命中任意显式 `deny` 时**一票否决（无视 `priority` 大小）**；无显式 `deny` 时由命中且最高 `priority` 的 `allow` 放行；无显式策略命中时平滑回落至 `users.level` 门槛；<br>② **作用域层叠**：`channel > guild > platform > global` 精确覆盖；<br>③ **环路 Fail-Closed**：当角色/策略继承图被误配置出环路（如 `roleA → roleB → roleA`）时，检测器立即终止遍历并**严格返回拒绝（`PERM_DENIED`）+ 记告警日志**，绝不栈溢出，也绝不降级放行。 |
| **3. Tokenizer 与 Zod 参数解析** | `@elysia-ai/runtime` (`ctx.commands`) | ① 引号包裹含空格参数、转义引号、负数值（不被误判为短标志 `-1`）、`--` 终止标志扫描、残余文本捕获；<br>② Zod 参数校验失败统一抛出 `SessionUserError`（`RUNTIME_COMMAND_INVALID_ARGS`），携带可读参数路径与自动生成的帮助文本，不触发 `ERROR` 级别系统堆栈。 |
| **4. 10 态 TurnMachine 状态机** | `@elysia-ai/agent` (`ctx.agent`) | ① 正常纯文本路径（`processing_input → awaiting_model → streaming → completed`）；<br>② 多步工具闭环（`scheduling_tools → executing_tools → aggregating_results → processing_input`，含并发安全只读工具并行、独占写工具串行、流内提前工具准入 `In-Stream Pre-Admission`）；<br>③ 审批挂起（`scheduling_tools → awaiting_permission → executing_tools / aggregating_results`）及超时 Fail-Closed；<br>④ **`guard` 单调否决**：验证外层 `tools/pre-execute` 拦截器企图将 `deny` 翻案为 `allow` 时立即抛出 `TOOL_GUARD_MONOTONICITY_VIOLATION`；<br>⑤ **`AbortSignal` 熔断**：在任意相位触发中止信号，断言状态机确定性收敛到 `aborted` / `error` 终态且为在途工具补全合成结果。 |
| **5. 崩溃恢复扫描器** | `@elysia-ai/agent` (`recovery.ts`) | ① 构造末尾含悬空 `tool.call`（无配对 `tool.result`）的事件流，运行恢复后断言自动追加 `TOOL_OUTCOME_UNKNOWN` 合成结果及 `turn.aborted`（`reason: 'crash_recovered'`）；<br>② 验证连续执行 2 次恢复扫描完全**幂等**（不会重复插入第二条合成结果）；<br>③ 验证滞留的 `status = 'running'` 会话被安全重置，过期 `agent_approvals` 统一收敛为 `expired`。 |
| **6. `deriveMessages` 投影器** | `@elysia-ai/agent` (`projection.ts`) | ① 严格验证 *Model-visible means logged*（投影输出完全由 `agent_events` 决定，不依赖任何未落盘内存态）；<br>② 存在 `surface = 'replace'` 压缩锚点时，自动从最新锚点向后拼接，忽略被替代的旧消息；<br>③ 严格跳过 `ignorable = 1` 与 `surface = 'ephemeral'` 事件；<br>④ 含 `spill` 定位符的大工具输出正确渲染紧凑预览与句柄提示，绝不把整份原始大文件塞回上下文。 |

#### 单元测试标准写法示例（100% 兼容 `erasableSyntaxOnly: true`）

```ts
import { describe, expect, it } from 'vitest'
import { compileFilterAst, evaluateFilter } from '@elysia-ai/runtime'

describe('Filter AST Engine (ctx.filters)', () => {
  it('evaluates null/undefined target fields as false instead of silent pass', () => {
    const compiled = compileFilterAst({
      op: 'eq',
      field: 'guildId',
      value: '10001',
    })

    // 私聊会话 guildId 为 undefined，必须严格返回 false
    expect(evaluateFilter(compiled, { platform: 'onebot', channelId: 'dm:42' })).toBe(false)
    expect(evaluateFilter(compiled, { platform: 'onebot', channelId: 'g:1', guildId: undefined })).toBe(false)
  })

  it('rejects empty filter object with FILTER_SYNTAX_ERROR (Fail-Loud)', () => {
    expect(() => compileFilterAst({} as never)).toThrowError(/FILTER_SYNTAX_ERROR/)
  })

  it('compiles 1,000+ item `in` clauses into Set for sub-millisecond evaluation', () => {
    const allowList = Array.from({ length: 1500 }, (_, i) => `group:${100000 + i}`)
    const compiled = compileFilterAst({
      op: 'in',
      field: 'channelId',
      values: allowList,
    })

    const start = performance.now()
    let hits = 0
    for (let i = 0; i < 1000; i += 1) {
      if (evaluateFilter(compiled, { platform: 'onebot', channelId: 'group:101499' })) {
        hits += 1
      }
    }
    const avgMs = (performance.now() - start) / 1000

    expect(hits).toBe(1000)
    expect(avgMs).toBeLessThan(0.1)
  })
})
```

---

### 2.2 Layer 2：契约与集成测试（真实 SQLite 内存库 + Mock Adapter/LLM）

集成测试将多个核心包装配到同一个真实 `@elysia-ai/kernel` 实例中，用**真实 SQLite 内存库（`:memory:` 或临时文件）**加上确定性的 `MockAdapter` 与 `MockLlmProvider` 验证跨包协作契约：

#### A. 数据库迁移、单写入与并发 CAS 集成测试

1. **全量迁移与防篡改测试**：
   - 在空白 SQLite 库执行 `ctx.db.migrateToLatest()`，断言 12 张核心表（`schema_migrations`、`users`、`identities`、`channels`、`channel_rules`、`permission_policies`、`scheduled_jobs`、`agent_sessions`、`agent_events`、`agent_approvals`、`agent_memories`、`config_revisions`）及其核心索引、CHECK 约束全部生效；
   - 人工修改已执行迁移的 `checksumSource` 后重启迁移器，断言立即 Fail-Fast 报错拒绝启动；
   - 验证 `removeUser` 事务：**`users` 软删保留审计外键引用 + `identities` 物理删立即释放 `(platform, platform_uid)` 槽位**；
   - 并发执行 20 组 `channels.flags` 置位/清位操作，验证 SQL 原子位运算（`flags | mask` / `flags & ~mask`）零更新丢失。
2. **`agent_approvals` 双端并发 CAS 竞争测试**：
   - 构造一张处于 `status = 'pending'` 的高危工具审批单；
   - 使用 `Promise.allSettled` 同时发起两路裁决请求——一路模拟**聊天群内管理员点击“批准”**，另一路模拟**WebUI 审批中心管理员点击“拒绝”**；
   - **必须同时满足 4 条硬断言**：
     1. 两路请求中**有且仅有 1 路成功**（受 SQL `UPDATE agent_approvals SET status = ... WHERE id = ? AND status = 'pending'` 原子受影响行数保护）；
     2. 失败的一路收到明确的“审批单已终结”冲突响应，不会覆盖胜出结果；
     3. 若胜出方为 `approved`，目标工具实际执行次数严格等于 `1`；若胜出方为 `rejected`，工具执行次数严格等于 `0`；
     4. `agent/approval-resolved` 事件恰好发出 1 次，用于驱动另一端即时更新或撤回审批卡片。

#### B. Mock Adapter + Mock LLM 端到端业务闭环测试

全部在单进程内存中 1 秒内跑完，不依赖真实外网与外部 API Key：

| 集成用例编号 | 场景名称 | 测试编排与强制断言 |
|---|---|---|
| **IT-01** | **自发消息防回声与可控放行** | `MockAdapter` 注入 `author.isSelf = true` 的入站事件：① 默认 `selfMessagePolicy = 'observe-only'` 下跳过全部常规中间件与指令，仅向显式声明 `{ includeSelf: true }` 的观测器（如旁听缓冲）投递，且配置 `'ignore'` 时直接丢弃；② 在频道开启 `AllowSelfMessage` / `passthrough` 时允许可控放行并严格受 `maxSelfEchoHops` 保护；③ 构造刻意循环触发场景，断言超过 `MAX_DEPTH = 64` 立刻熔断抛出 `RUNTIME_MIDDLEWARE_MAX_DEPTH`。 |
| **IT-02** | **群聊旁听缓冲 + 防抖合批注入** | `MockAdapter` 在同一群内连续发送 5 条普通群聊消息（未 `@Bot`），随后成员 A 发出 `@Bot 总结一下大家刚才在讨论什么`（紧跟 200ms 内补充一句“重点说结论”）。断言：① 前 5 条进入内存 Ambient Ring Buffer 而未触发 LLM；② 成员 A 的两条连续消息被防抖合批为单次 Turn 输入；③ `MockLlmProvider` 收到的投影请求中完整包含带不可信边界标注的群聊旁听切片。 |
| **IT-03** | **Command → Tool 原生桥接与权限透传** | 通过 `ctx.commands` 注册一个需 `level >= 100`（或 `cmd:deploy` 能力）的指令并经 `ctx.fusion` 暴露为 Agent Tool。分别用普通成员（`level = 10`）和管理员（`level = 100`）唤醒 `MockLlmProvider` 发起对该工具的调用。断言：① 普通成员触发时在五闸管道被 `ctx.permissions` 拒绝（`TOOL_GUARD_DENIED`），**严禁出现以 Bot 自身高权限代为执行的提权漏洞**；② 管理员触发时正常放行并返回结构化结果。 |
| **IT-04** | **修改 `database.url` 不断 WebUI WS 连接（招牌验收用例！）** | 启动完整内核 + 真实 `ctx.webui`（监听随机空闲端口 `0`）+ 真实 `ctx.db`（SQLite 文件 A）+ 真实 `ws` 客户端建立长连接并记录 `connectionId` 与 `lastSeq`。随后通过 `ctx.config.patch` 将 `database.url` 修改为 SQLite 文件 B，触发 L1 子树热重载。严格断言：<br>① `ctx.db`、`ctx.runtime`、`ctx.agent` 按 Cordis 依赖序完成卸载与重建，且后续写入落入文件 B；<br>② **前端 `ws` 客户端的 `close` 事件触发次数严格等于 `0`**，同一条 TCP/WS 连接全程保持 `OPEN`；<br>③ 重载期间产生的日志与 `plugin/status-changed` 事件按单调递增 `seq` 持续送达客户端，零丢帧。 |
| **IT-05** | **无 DB 故障降级启动 WebUI** | 刻意配置损坏的数据库路径并启动内核。断言 `ctx.webui` 依然成功进入 `ACTIVE`，管理员使用 `data/webui-auth.json` 凭据可正常登录，诊断接口准确报告 `db` 服务处于 `FAILED` 及依赖它的业务插件处于 `PENDING`，而非整进程白屏崩溃。 |

---

### 2.3 Layer 3：前端与 E2E 测试（Playwright）

基于真实构建的 `@elysia-ai/webui-client` 静态资产与本地启动的 `@elysia-ai/webui` 后端（配 Mock Adapter/LLM）在无头 Chromium 中运行，重点守卫最容易出现状态错乱和回归的前端高复杂度交互：

| E2E 场景编号 | 验收焦点 | 端到端操作与断言标准 |
|---|---|---|
| **E2E-01** | **Filter Rule Builder 长列表（50 项）增删改无错位** | 预置 50 条混合类型（`eq`/`in`/`regex`/`and`/`or`/`not`）规则的频道策略；在 UI 中依次执行：① 删除第 1 项与第 25 项；② 修改第 40 项的字段与值；③ 在尾部新增第 51 项；④ 点击保存并重新拉取后端接口。断言：DOM 中其余 48 项的输入值与顺序无一错位（验证稳定不可变节点 ID 作为 React Key，绝不用数组下标）、提交后的 JSON AST 与表单呈现 100% 一致。 |
| **E2E-02** | **Filter Dry-Run 实时求值高亮** | 在 Rule Builder 右侧 Dry-Run 面板填入测试 `InboundSession` JSON（如指定 `platform: "onebot"`、`channelId: "group:999"`、`userId: "u1"`），点击运行演练。断言：① 命中分支渲染绿色高亮标识；② 未命中分支渲染红色标识；③ 因逻辑短路未求值的兄弟分支渲染中性跳过标识；④ 修改输入后结果实时刷新且无控制台报错。 |
| **E2E-03** | **WS 断连重连保草稿无刷新** | ① 用户打开配置编辑页和对话输入栏，键入未保存的草稿文本（含 JSONC 注释修改）；<br>② 测试脚本向后端发送模拟网络中断（或触发退出码 `51` 的 L2 优雅重启，使 WS 断开 1.5 秒后恢复）；<br>③ 断言：`window.performance.navigation` / 页面加载计数未发生整页刷新（Reload 次数 = 0）、顶部显示非阻塞“正在重连…”状态条、两个输入框里的草稿内容逐字保留；<br>④ 后端恢复后，断言 WS 自动携 `lastSeq` 补洞拉回断线期间缺失的日志与状态帧，状态条自动消失。 |
| **E2E-04** | **WebUI 实时流式对话与审批闭环** | 在 `ChatPage` 发起会触发 G3 人工审批的对话；断言：① 浏览器实时接收 `agent.turnDelta` 易失流式草稿并展示审批卡片；② 管理员点击批准后工具实际执行、`turn.completed` 到达时 `[STREAMING]` 草稿立即收敛；③ 刷新页面后完整会话与工具结果仍从持久化后端恢复。 |
| **E2E-05** | **四维记忆浏览器 CRUD 与二次确认** | 打开 `/memory` 视图（`MemoryPage`），新建、编辑、切换 `isPrivate` 私密标记并按 `global`/`guild`/`channel`/`user` 维度筛选 `agent_memories`，经无障碍 `ConfirmDialog` 确认删除，断言刷新页面后持久化状态 100% 一致。 |
| **E2E-06** | **OBS `/overlay/live2d` WebGL 叠加层与 MCP 沙箱外网阻断** | ① 携带只读令牌打开 `/overlay/live2d`，断言真实 WebGL2 Canvas 渲染成功、接收实时 85% 口型同步与字幕推送且页面零异常；② 在 `mcp-apps-sandbox.spec.ts` 中断言沙箱 `iframe` 发起 `fetch('https://example.com/...')` 被 `connect-src 'none'` CSP 阻断且真实外网请求数严格为 `0`（对齐 T-442-08）。 |

---

### 2.4 Layer 4：压力与混沌测试（Soak & Chaos Testing）

在独立 Nightly / 发版前流水线中执行，使用真实操作系统进程和本地 SQLite 文件验证系统在极端恶劣条件下的韧性：

1. **高并发多群消息突发（`tests/chaos/burst-soak.mjs`）**：
   - **剧本**：启动完整内核与真实本地 SQLite WAL 文件，先执行 WAL 预热，再按可配置参数模拟多群高并发消息洪峰（CI 冒烟默认轻量规模，Nightly 扩展至 `--groups 100 --messages-per-group 50`；包含旁听缓冲、快路径指令与 Mock LLM Agent Turn）。
   - **自动化硬断言**：
     - SQLite WAL 模式下 `SQLITE_BUSY` 未捕获异常数 = `0`；
     - 同一 `ChannelTarget` 内排队 Turn 严格按 FIFO 顺序完成，无交叉串台；
     - 快路径指令 P99 延迟 `< maxP99Ms`（默认 `50ms`）；
     - 压测前后 RSS 内存增长率 `rssDeltaPct <= maxRssDeltaPct`（默认 `50%`，发版前长周期浸泡由人工在预发环境额外执行验证）。
2. **工具执行中止信号（`tests/chaos/abort-storm.mjs`）熔断演练**：
   - **剧本**：并发启动多路包含长耗时工具的 Agent Turn，在运行窗口内随机注入三类真实中断：用户主动取消、工具超时、以及 **L1 Cordis 插件热卸载**（`hotUnloadInjectedCount >= 1`）。
   - **自动化硬断言**：
     - 100% 的 Turn 在 `1s` 内收敛到终态并写入 `turn.aborted` / `turn.completed`；
     - 底层测试句柄/定时器清理率 100%，零僵尸句柄；
     - `agent_events` 中不存在未闭合的孤儿 `tool.call`（所有中止调用均有明确配对结果）。
3. **进程异常 `SIGKILL` 强杀重启恢复**：
   - **剧本**：由 `@elysia-ai/cli` 拉起真实 Worker，触发一个正在执行写工具且同时存在另一条 `pending` 审批单的会话，在 `tool.call` 已落库但 `tool.result` 尚未写入的精确窗口对 Worker 发送 **`SIGKILL`**（绕过所有优雅关机钩子）。
   - **通过标准**：
     - 重新拉起 Worker 后，P3 崩溃恢复扫描在 `500ms` 内完成；
     - 原 `running` 会话恢复为可接新消息状态；
     - 悬空 `tool.call` 自动补齐 `TOOL_OUTCOME_UNKNOWN` 合成结果，过期/失效审批单收敛为 `expired`；
     - 随后在同一群发送新消息，Agent 能读取到 `TOOL_OUTCOME_UNKNOWN` 提示并正常继续对话，不会触发死锁或外键异常。

---

## 三、6 道自动化 CI 质量门禁（G1 ~ G6）与扩展验证流水线

仓库已完整编排 **`.github/workflows/ci.yml`** 与 **`.github/workflows/nightly-chaos.yml`**（推送至 GitHub 远端后将在每次 Pull Request、主干推送及每日 Nightly 定时自动触发），本地开发亦可通过下方相同命令穿过全部 **6 道核心质量门禁（G1 ~ G6）**、**真实 PostgreSQL 16 契约、三端原生音频执行器、L3 Playwright E2E 与 L4 混沌冒烟**。任何一道红灯即禁止合并，严禁跳过校验强推（`--no-verify`）。

```mermaid
flowchart LR
  PR["PR / Push 触发\n(.github/workflows/ci.yml)"] --> BUILD["构建全仓 25 包\npnpm run build"]
  BUILD --> G1["G1 类型与风格\ntypecheck + lint:format"]
  BUILD --> G2["G2 依赖与红线\nlint:arch (TS AST)"]
  BUILD --> G5["G5 文档一致性\ncheck:docs (--strict-modules)"]

  G1 --> G3["G3 单元集成与覆盖率\ntest:ci (Vitest v8)"]
  G2 --> G3
  G3 --> G4["G4 迁移与双库契约\ntest:db-migrations + test:pg"]
  G3 --> G6["G6 导出与烟雾\ntest:smoke (Node 24)"]

  BUILD --> E2E["L3 浏览器 E2E\ntest:e2e (Playwright)"]
  PR --> NATIVE["三端 C++20 原生门禁\ntest:native (CTest + E2E)"]
  BUILD --> CHAOS["L4 混沌冒烟\nburst-soak / abort-storm / sigkill"]

  G4 --> PASS["✅ 允许合并 / 发布"]
  G5 --> PASS
  G6 --> PASS
  E2E --> PASS
  NATIVE --> PASS
  CHAOS --> PASS
```

### G1 ~ G6 门禁与扩展验证脚本明细表（对齐根 `package.json`）

> **全新克隆自动构建保障**：根 `package.json` 在 `pretypecheck`、`precheck`、`pretest`、`pretest:ci`、`pretest:pg`、`pretest:db-migrations`、`pretest:smoke` 统一注册了 `node scripts/ensure-built.mjs`，在运行检查或测试前自动核查 `packages/*`、`plugins/*`、`apps/*` 的 `dist/` 产物是否缺失或过期并按需触发 `pnpm run build`，避免全新克隆直接跑类型检查或测试失败。

| 门禁 / 维度 | 名称 | 根 `package.json` 真实命令 | CI Job / 本地载体 | 强制校验项（红灯条件） |
|---|---|---|---|---|
| **G1** | **类型与风格门禁** | `pnpm run typecheck`<br>（`tsc --noEmit && pnpm -r --if-present run typecheck`）<br>`pnpm run lint:format`<br>（`biome check .`） | `ci.yml` → `gates-ts` | ① 全仓通过 TypeScript 5.9 严格检查（`strict`、`noUncheckedIndexedAccess`、`verbatimModuleSyntax`）；<br>② **`erasableSyntaxOnly: true` 强约束**：任何文件出现 TypeScript `enum`、`const enum`、装饰器、构造函数参数属性立即失败；<br>③ Biome（`biome.json`）格式与静态规则零错误、零告警（全仓不使用 ESLint）。 |
| **G2** | **依赖边界、能力档位与语法红线门禁** | `pnpm run check:deps`（顺序执行 `node scripts/check-deps.mjs && node scripts/check-capabilities.mjs`，等价于 `pnpm run lint:arch`） | `ci.yml` → `gates-ts` & `gates-windows` | 基于 **TypeScript Compiler API AST** 扫描全仓（含 `packages/`、`plugins/`、`apps/`、`tests/`、`scripts/`），100% 强制校验 [12-repo-and-file-structure.md](../10-architecture/12-repo-and-file-structure.md) 的 **6 条硬依赖红线**、能力点静态完备性（Fail-Closed 多值分析）与语法红线：<br>① 除 `packages/kernel` 外严禁引入 `cordis` / `@cordisjs/*`；<br>② 包间依赖图（含 `import type`）严格无环且遵循 L0→L6 方向；<br>③ `@elysia-ai/webui` 严禁硬依赖 `@elysia-ai/database` 且 `inject` 禁含 `'db'`；<br>④ `@elysia-ai/agent` 严禁依赖 `@elysia-ai/protocol` / `@elysia-ai/runtime` 等平台层包；<br>⑤ 严禁越过 `"exports"` 白名单导入他包私有内部路径；<br>⑥ 12 张核心表 + 11 张插件表（共 23 张表）的写操作归属唯一合法属主包；<br>⑦ 禁 `enum` / 装饰器 / 参数属性 / CJS `require` / 通配符事件 / Zod v4 `z.object(...).default({})`；<br>⑧ `check-capabilities.mjs` 静态校验所有工具/指令声明的 `requiredCapabilities` 均实际经 `registerCapability` / `commands.register` 注册且与权限档位矩阵一致（如 `core.exec` / `mcp:*` / `/朗读` 为 `admin`，`subagent.*` / `tts.speak` / `live2d:read` / `live2d:express` 为 `member`），对无法静态求值且未显式标注 `/* check-capabilities: dynamic */` 的表达式 Fail-Closed 拦截。 |
| **G3** | **单元集成测试与分级覆盖率门禁** | `pnpm run test:ci`<br>（`vitest run --coverage`） | `ci.yml` → `gates-ts`（上传 `coverage-v8` 产物） | ① 全部 L1 单元测试与 L2 契约/生产装配集成测试 100% 通过；<br>② `@vitest/coverage-v8` 在 `vitest.config.ts` 中硬性执行**分级覆盖率门禁**：<br>• 全局核心业务底线：lines / statements / functions `≥ 75%`，branches `≥ 65%`；<br>• 全部核心安全与不变量路径（`filters`、`permissions`、`turn-machine`、`agent/tools`、`session/recovery`、`session/projection`、`kernel/config`、`logging/redactor`、`loader/when-evaluator`）：lines / statements / functions **`≥ 90%`**、branches `≥ 80%`；<br>• `packages/_test-utils`、`packages/webui-client` 与纯类型文件排除出覆盖率统计，前端由 Playwright E2E 兜底。 |
| **G4** | **数据库 Schema、迁移与真实 PG16 契约门禁** | `pnpm run test:db-migrations`<br>`pnpm run test:pg` | `ci.yml` → `gates-ts` + `postgres-contract`<br>本地：`docker-compose.test.yml` | ① `test:db-migrations` 跑通 SQLite 全量迁移、SHA-256 防篡改、WAL 并发读写与双库契约；<br>② `test:pg` 在 `ci.yml` 的 `postgres:16-alpine` 服务容器（或本地 `docker compose -f docker-compose.test.yml up -d --wait` 暴露端口 `55432` + `ELYSIA_TEST_PG_URL`）下以 **0 跳过**实跑全套 23 表真实 PostgreSQL 16 迁移与事务契约。 |
| **G5** | **文档一致性自动校验门禁** | `pnpm run check:docs`<br>（`node scripts/docs-check.mjs --strict-modules`） | `ci.yml` → `gates-ts` | ① 全仓 44 份文档所有相对 Markdown 链接零断链；<br>② `docs/40-modules/*/*.md` 全部 19/19 份子模块页深度与核心结构达标；<br>③ 文档内 TS 代码块零 `enum` / `@Inject(` / 构造函数参数属性 / Zod v4 `.default({})` / `require.cache` / `ctx.on('...*')`；<br>④ 15/15 核心业务服务键与 12/12 核心表名完整覆盖、零非法别名；<br>⑤ 零遗留半成品占位词（`TODO`、`TBD`、`FIXME`、`待定`、`待补充`）。 |
| **G6** | **构建、导出完整性与 Node 24 烟雾门禁** | `pnpm run build`<br>`pnpm run test:smoke`<br>（`node scripts/verify-exports.mjs && vitest run packages/kernel/test/smoke.test.ts`） | `ci.yml` → `gates-ts` | ① `pnpm run build` 成功构建全部 25 个 Workspace 包（`tsdown` ESM + `.d.ts` 与 `webui-client` Vite 7 静态资产）；<br>② `scripts/verify-exports.mjs` 逐包核验 `package.json#exports` 目标文件存在，且 `packages/webui-client/dist` 零 Node 内置模块引用泄漏；<br>③ **Node ≥ 24.9 原生直跑烟雾**：直接运行未转译 TS 内核完成健康检查并优雅关机退出码 `0`。 |
| **L3 E2E** | **WebUI 浏览器端到端与 MCP Apps 沙箱门禁** | `pnpm run test:e2e`<br>（`playwright test`） | `ci.yml` → `e2e-webui`（真 Chromium） | 在真实无头 Chromium 中启动构建后前端与真实 `@elysia-ai/webui` 后端，端到端验收 E2E-01~06（50 条规则、Dry-Run 高亮、WS 断连零刷新、实时流式对话与审批闭环、四维记忆 CRUD、OBS `/overlay/live2d` WebGL 渲染）及 MCP Apps `iframe` 沙箱隔离与 `connect-src 'none'` 外网请求阻断。 |
| **Native** | **三端 C++20 原生音频执行器构建与协议 E2E 门禁** | `pnpm run test:native`<br>（`node scripts/test-native.mjs`） | `ci.yml` → `native-cpp`（`ubuntu-latest` / `windows-latest` / `macos-latest`） | 在 `os.tmpdir()` 临时目录执行异地 CMake Release 编译（仓库零构建产物残留），跑通 CTest `elysia_audio_unit_tests`（含 Windows Media Foundation / macOS AudioToolbox 原生 AAC/M4S 解码检测）及 `audio-executor` WS JSON-RPC 2.0 `protocol.e2e.mjs` 实测后自动清理临时目录（Live2D 已转为跨平台 WebGL2 渲染，无 C++ 图形执行器）。 |
| **L4 Chaos** | **压力与混沌韧性演练** | `node tests/chaos/burst-soak.mjs --json`<br>`node tests/chaos/abort-storm.mjs --json`<br>`node tests/chaos/sigkill-recovery.mjs --json` | `ci.yml` → `chaos-smoke`<br>`nightly-chaos.yml` → `extended-chaos-soak` | PR 流水线跑 CI 规模冒烟校验 WAL 并发（含 P99 与 RSS 断言）、并发中止（含 L1 插件热卸载）与真实 OS `SIGKILL` 恢复；Nightly 流水线按扩展参数执行高强度浸泡压测并归档 JSON 指标报告。 |

> **本地便捷组合命令**：`pnpm run check` 一键顺序执行 `typecheck && lint && test && check:deps && check:capabilities && check:docs`；本地验证真实 PostgreSQL 16 契约时可执行 `docker compose -f docker-compose.test.yml up -d --wait`，设置 `ELYSIA_TEST_PG_URL="postgres://elysia:elysia_test@127.0.0.1:55432/elysia_test"` 后运行 `pnpm run test:pg`。

---

## 四、测试夹具与反脆弱（Anti-Flaky）工程约定

为了避免“测试难写导致没人写”或“CI 动不动随机红灯导致大家失去信任”，全仓统一遵守以下 4 条测试工程纪律：

1. **统一测试夹具包（`packages/_test-utils`，私有不发布）**：
   - 提供 `createTestKernel(overrides?)`、`createMemoryDb()`、`createMockAdapter()`、`createMockLlmProvider(scriptedTurns)` 与 `createTempWorkspace()`；
   - 新写集成测试只需 10 行即可拉起完整闭环，禁止每个测试文件重复手写大段初始化样板。
2. **禁止裸 `setTimeout` 赌时间（Anti-Flaky 铁律）**：
   - 单元测试的超时、防抖、冷却、调度器推进一律使用 Vitest Fake Timers 或注入式可控时钟 `Clock` 接口；
   - 集成测试等待异步事件必须使用事件同步原语（如 `waitForEvent(ctx, 'agent/turn-end', { timeoutMs: 2000 })`），禁止在用例里写 `await sleep(500)` 盲等。
3. **测试隔离与零污染**：
   - 每个用例使用独立 `:memory:` 数据库或基于 `fs.mkdtemp` 的独立临时目录，测试结束在 `afterEach` 自动调用 `shutdownKernel` 并清理临时目录；
   - 任何测试严禁读写仓库根目录的 `elysia.config.json` 或 `data/`。
4. **先写回归测试再修 Bug**：
   - 凡线上或内测发现的缺陷（尤其是过滤器误放行、并发审批撞车、热重载资源泄漏），修复 PR 必须附带一条“修改前必红、修改后必绿”的针对性回归用例。

---

## 五、版本化与 SemVer 演进规范（仅面向 Elysia-AI 自家公开 API）

本节仅规范 **Elysia-AI 自家发布包（`@elysia-ai/*`）与官方配置契约** 的版本演进纪律，不额外背负第三方框架历史包袱。

### 5.1 什么是“受保护的公开 API 表面”？

以下 5 类接口属于受 SemVer 保护的公开契约，其余未在 `"exports"` 暴露的内部文件均视为私有实现（可随时在 Patch/Minor 中调整）：

1. 各 `@elysia-ai/*` 包 `package.json` `"exports"` 中声明的公开函数、类、类型与子入口（如 `@elysia-ai/protocol/satori`）；
2. [20-plugin-and-service-api.md](../20-conventions/20-plugin-and-service-api.md) 登记的 **15 个核心业务服务**的方法签名与语义；
3. [21-events-and-pipeline.md](../20-conventions/21-events-and-pipeline.md) 登记的 **24 个权威核心事件**的名称、派发模式与载荷结构；
4. `elysia.config.json` 的 7 个权威顶层键与官方字段语义（受 `schemaVersion` 保护）；
5. `package.json` 中的 `"elysia"` 插件清单契约（`manifestVersion: 1`）。

### 5.2 版本号演进策略

| 演进阶段 | 版本范围 | 变更约束说明 |
|---|---|---|
| **孵化与垂直闭环期（Phase 1 ~ Phase 2）** | `0.1.0` ~ `0.x.y` | 允许在次版本（`0.y.0`）进行必要的结构打磨，但**凡破坏公开契约的变更必须在 CHANGELOG 顶部单列 `Breaking Changes` 并提供明确迁移步骤**；补丁版（`0.y.z`）只允许 Bug 修复与无破坏补充。 |
| **正式稳定期（Phase 3 及以后）** | `>= 1.0.0` | 严格遵循 **SemVer 2.0.0**：<br>• **Patch (`x.y.Z`)**：仅缺陷修复、安全补丁、性能优化，100% 向前/向后兼容；<br>• **Minor (`x.Y.0`)**：向后兼容的新功能、新可选配置项、新服务方法或新事件；<br>• **Major (`X.0.0`)**：允许移除已度过弃用周期的旧 API、升级 `schemaVersion` 或调整底层 Node/数据库最低基线。 |

> **Monorepo 核心包版本策略**：L0~L5 的 8 个核心包（`kernel`、`database`、`protocol`、`runtime`、`agent`、`bot-agent`、`webui`、`webui-client`）采用**统一锁定步进发布（Fixed / Lockstep Versioning）**，避免用户组合出“核心包 A 是 `1.2`、核心包 B 是 `1.0`”的隐蔽兼容黑洞；L6 官方插件（适配器、LLM Provider、工具集）按独立 SemVer 演进并通过 `peerDependencies` 声明兼容的核心范围。

### 5.3 公开 API 弃用周期与迁移指引

自 `1.0.0` 起，移除任何公开 API 或配置字段必须完整走完 **三步弃用周期**（总过渡期不少于 **1 个完整 Minor 版本且 ≥ 90 天**）：

1. **阶段 1 · 宣布弃用（Minor `X.Y.0`）**：
   - 在 TypeScript 类型与文档上标注 `@deprecated` 及明确替代方案；
   - 在运行时入口发出**每进程仅触发一次（warn-once）**的 `WARN` 级结构化日志（含 `deprecatedApi`、`replacement` 与迁移文档锚点），绝不刷屏；
   - 保持旧行为 100% 可用，并通过专门的兼容性单测持续护航。
2. **阶段 2 · 提供迁移工具（Minor `X.Y+1.0` 或同版附带）**：
   - 涉及 `elysia.config.json` 字段重命名或结构升级时，在 `@elysia-ai/cli` 中提供 `elysia config migrate --dry-run / --apply` 自动保注释迁移命令；
   - 涉及数据库结构变更时，严格遵守 [31-storage-and-migrations.md](../30-data/31-storage-and-migrations.md) 的 **Expand & Contract（先扩后缩）**前进迁移策略，禁止破坏性原地改列。
3. **阶段 3 · 正式移除（下一 Major `X+1.0.0`）**：
   - 删除已过期兼容适配层并更新 `minEngineVersion` 要求；
   - 若旧配置或旧插件被加载，启动阶段 Fail-Loud 给出带明确修复指引的升级错误码，而非悄无声息失效。

---

## 延伸阅读

- 垂直切片实施路线图与核心风险登记册：[51-roadmap-and-risks.md](./51-roadmap-and-risks.md)
- Monorepo 仓库结构与 6 条硬依赖红线：[12-repo-and-file-structure.md](../10-architecture/12-repo-and-file-structure.md)
- 全链路生命周期与崩溃恢复细节：[13-lifecycle.md](../10-architecture/13-lifecycle.md)
- 插件契约与 15 个核心业务服务：[20-plugin-and-service-api.md](../20-conventions/20-plugin-and-service-api.md)
- 权威 24 事件与五闸工具管道：[21-events-and-pipeline.md](../20-conventions/21-events-and-pipeline.md)
- 12 张核心数据库表与显式迁移引擎：[30-database-schema.md](../30-data/30-database-schema.md)、[31-storage-and-migrations.md](../30-data/31-storage-and-migrations.md)
