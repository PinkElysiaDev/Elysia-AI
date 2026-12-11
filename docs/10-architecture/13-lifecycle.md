# 13 · 全链路生命周期（End-to-End Lifecycles）

> **一句话总结**：Elysia-AI 用 **6 条清晰可观测的状态机**管住系统从通电启动、插件装卸、消息流转、Agent 推理、在线热更新到断电崩溃恢复的每一秒——绝不靠“碰运气”和“重启大法”维持稳定。
>
> **生活化类比**：把整个系统想象成**一架严格遵守飞行检查单的民航客机**：
> - **冷启动（P0→P4）**像航前自检：先通航电与塔台通信（WebUI），再检油路引擎（数据库与业务插件），任何一步有故障塔台立刻亮灯指明哪颗螺丝松了；
> - **Fiber 生命周期**像模块化机舱设备：带电拔插前先安全断载，按依赖倒序拆卸，绝不允许“总闸先关、设备带弧烧毁”；
> - **消息流与 Turn 状态机**像塔台放行与巡航：短途快件（指令）当场签收，长途航班（Agent）领到持久航线坐标（`ChannelTarget`）后独立巡航并实时回传黑匣子日志；
> - **配置热更（L0/L1/L2）**像不停机调参、单舱更换与计划性返场换装；
> - **优雅关机与崩溃恢复**像标准关车程序与黑匣子断电复盘：宁可如实标注“状态未知，先核查再操作”，绝不瞎猜重放。

---

## 1. 进程启动与五阶段冷启动序列（P0 → P4）

为了保证**“即使数据库连不上或业务插件写挂，管理员依然能在浏览器看到精准诊断界面”**，Elysia-AI 将冷启动严格划分为 **P0 → P4 五个有序阶段**，由 `@elysia-ai/cli` 的双进程守护与 Worker 引导器协同完成：

```mermaid
sequenceDiagram
  autonumber
  participant SUP as CLI 守护进程 (@elysia-ai/cli)
  participant W as Worker 进程 (bootstrap.ts)
  participant K as L0 内核 (ctx.config / ctx.loader)
  participant UI as L5 塔台 (ctx.webui)
  participant DB as L1 数据库 (ctx.db)
  participant BIZ as L1~L6 业务与插件树

  SUP->>W: fork() 拉起 Worker 子进程
  Note over W,K: ── P0: 内核与观测就绪 ──
  W->>K: 创建 Root Context + shuttingDown 门闩<br/>挂接 1000 条环形缓冲 + Pino Exporter (脱敏)

  Note over W,K: ── P1: 配置与密钥解析 ──
  W->>K: 解析 elysia.config.json (JSONC) + data/secrets.json<br/>执行 Zod v4 校验 (出错则精准输出 file:line:column)
  alt 顶层 JSONC 语法致命损坏 (且未开启 --safe-mode)
    K-->>SUP: 输出精准行列号诊断并退出 (非 51，守护进程不盲目死循环重启)
  end

  Note over W,UI: ── P2: 先起常驻控制平面 (塔台优先) ──
  W->>UI: 挂载 @elysia-ai/webui (读 data/webui-auth.json)<br/>启动 Hono + ws 监听，开放诊断与日志流
  Note over UI: 此刻起浏览器已可连接！哪怕后续 P3/P4 失败也能在线排障

  Note over W,DB: ── P3: 数据库连接、显式迁移与崩溃恢复 ──
  W->>DB: 连接 SQLite (WAL) 或 PostgreSQL<br/>执行显式 schema_migrations 校验与迁移<br/>订阅 config/reconciled 落盘 config_revisions
  W->>DB: 执行崩溃恢复扫描 (回收异常会话、补 TOOL_OUTCOME_UNKNOWN、过期审批置 expired)

  Note over W,BIZ: ── P4: 装载业务内核与插件树 + 启动审计 ──
  W->>BIZ: 依次挂载 protocol → runtime → agent → bot-agent
  W->>BIZ: ctx.loader 按 entries 并发加载官方与用户插件 Fiber
  W->>K: 必需服务启动审计 (检查超时 PENDING 的 Fiber 并输出缺失依赖清单)
  W-->>SUP: IPC 上报 READY (重置守护退避计数)
```

### 五阶段关键检查点说明

| 阶段 | 核心动作 | 失败处置策略（Fail Loud） |
|---|---|---|
| **P0 内核与日志** | 创建 Cordis Root Context，初始化 `shuttingDown = false` 门闩，挂载 Pino + 1000 条环形缓冲 + 可选 OTel。 | 任何框架自举异常立即打完整调用栈并终止，退出码 `1`。 |
| **P1 配置与密钥** | 用 `jsonc-parser` 解析 `elysia.config.json` 与 `data/secrets.json`，对顶层结构执行 Zod v4 校验；错误自动换算为 `file:line:column`。 | 语法损坏时大声打印带源码上下文的行列错误；若指定 `--safe-mode` 或仅单个业务插件配置有误，标记该条目为 `FAILED` 并继续进入 P2 供 WebUI 在线修复。 |
| **P2 常驻塔台** | 在独立根子树启动 `ctx.webui`（不声明 `db` 依赖），加载 `data/webui-auth.json`，绑定 HTTP/WS 端口。 | 端口被占用立即大声报错退出；启动成功后即作为**全进程最高可用诊断平面**，后续阶段失败不会导致 WebUI 崩溃退出（进入降级诊断模式）。 |
| **P3 数据库与恢复** | 初始化 `ctx.db`，检查并运行未应用的显式迁移脚本，执行冷启动崩溃恢复（详见第 6.2 节）。 | 连接或迁移失败时，向日志与 P2 塔台广播结构化诊断错误；业务层因缺少 `db` 服务停留在 `PENDING`，管理员可在 WebUI 修正数据库配置后触发重载。 |
| **P4 业务装载与审计** | 挂载 `protocol`、`runtime`、`agent`、`bot-agent` 与用户 `entries` 插件树；等待启动宽限期（默认 5 秒）后执行**必需服务启动审计**。 | 审计发现仍有 Fiber 停在 `PENDING` 时，明确输出“插件 X 正在等待服务 Y（当前未提供）”，彻底消除“插件装了但没反应却不知原因”的静默黑洞。 |

---

## 2. Cordis Fiber 六态生命周期与有序拆卸规则

Elysia-AI 通过 `@elysia-ai/kernel` 暴露 Cordis v4 的反应式 `Fiber` 模型（全仓统一用 `as const` 对象表达状态常量，严禁 `enum` / `const enum`）：

```mermaid
stateDiagram-v2
  [*] --> PENDING: ctx.plugin() 创建 Fiber
  PENDING --> LOADING: 依赖服务全部就绪 (epoch 有效)
  PENDING --> DISPOSED: dispose()

  LOADING --> ACTIVE: 插件体执行成功，effect 全部登记
  LOADING --> FAILED: 插件抛错或 Zod 配置校验失败
  LOADING --> UNLOADING: 加载途中 epoch 变更 (惯性锁收敛)

  ACTIVE --> UNLOADING: 依赖变更 / fiber.update() / restart() / dispose()

  FAILED --> LOADING: 仅 fiber.update() 清除错误后可复活
  FAILED --> DISPOSED: dispose()

  UNLOADING --> LOADING: 卸载完成且新 epoch 有效 (重载)
  UNLOADING --> PENDING: 卸载完成但依赖不再满足
  UNLOADING --> DISPOSED: 卸载完成且收到 dispose()

  DISPOSED --> [*]: uid 置 null，永久终止
```

### 2.1 四条源码实核级工程铁律（必读）

基于对 `cordis@4.0.0-rc.12` 核心源码的逐行核验，以及我们在 `patches/cordis@4.0.0-rc.12.patch` 中补齐的 V6 加固，全仓所有插件与核心模块必须严格遵守以下 4 条纪律：

1. **铁律一：`FAILED` 是单向阀门（不会因为依赖抖动而静默重试）**
   - 当 Fiber 在 `LOADING` 阶段抛出异常或配置校验失败时，它会落入 `FAILED` 状态并记录 `_error`。
   - 此后即便上游服务重启或刷新，Fiber **不会**自动重跑，避免陷入无限崩溃重启死循环；**只有显式调用 `fiber.update(newConfig)`**（例如管理员在 WebUI 修改配置并保存，或点击“手动重试”）才会清空 `_error` 并重新进入 `LOADING`。
2. **铁律二：顶层多个 `ctx.effect` 是 `Promise.all` 并发清理的！（防竞态陷阱）**
   - 在 Cordis 源码 `Fiber._unload()` 中，挂载在同一 Fiber 顶层账本（`_disposables`）上的多个独立 `ctx.effect(...)` 是通过 **`await Promise.all(...)` 并发触发清理**的。
   - **错误示范**：在同一个插件里先后写两个独立的顶层 `ctx.effect`——第 1 个注册 `session` 事件通道、第 2 个启动 `agentTurn` 循环。卸载时二者并发执行，很可能第 1 个先关掉了 `session` 发布通道，导致第 2 个正在中止的 `agentTurn` 无法写回最后一条收尾事件！
   - **正确写法（二选一）**：
     - **方式 A（单生成器 effect 折叠，推荐用于同插件内有先后顺序的资源）**：将有顺序依赖的资源折叠进**同一个生成器 `ctx.effect`**，Cordis 保证单个 effect 局部栈严格按 **LIFO 逆序串行** 回滚：
       ```ts
       // 严格遵守 erasableSyntaxOnly：使用 definePlugin 静态声明依赖
       export const AgentSessionPlugin = definePlugin({
         name: 'agent-session-worker',
         inject: ['db', 'agent'] as const,
         apply(ctx) {
           ctx.effect(function* () {
             const hub = openSessionSubscription(ctx)
             yield () => hub.close()              // ② 后卸载：确认 Turn 彻底停止后再关订阅

             const worker = startTurnWorker(ctx, hub)
             yield () => worker.abortAndDrain()   // ① 先卸载：先中止在途 Turn 并落盘收尾事件
           })
         },
       })
       ```
     - **方式 B（父子服务 `inject` 依赖序销毁，推荐用于跨模块资源）**：如果模块 B 依赖模块 A 提供的服务（如 `runtime` 声明 `inject: ['db']`），在卸载时 Cordis 会检查 `impl.dependents.size`，严格等到全部消费者（`runtime`）卸载完毕并触发 `_release` 闹钟后，提供者（`db`）才开始关闭连接池。
3. **铁律三：清理期拒绝新副作用（V6 补丁强保障）**
   - 当 Fiber 进入 `UNLOADING` 状态后，任何企图在清理回调里再调用 `ctx.effect()`、`ctx.on()` 或 `ctx.plugin()` 的代码都会被补丁层立即拒绝，杜绝幽灵监听器和泄漏定时器的产生。
4. **铁律四：`epoch` + `inertia` 并发收敛**
   - 同一 Fiber 同一时刻只允许一条加载/卸载流水线运行（`inertia` 锁）。若在 100ms 内连续触发 3 次配置更新，Fiber 不会并发打架，而是等当前流水线收尾后对比最新 `epoch`，自动跳过作废的中间态并收敛到第 3 次目标状态。

---

## 3. 一条入站消息的完整生命流（快路径 vs 慢路径）

从外部聊天平台发来一条消息，到系统给出最终响应，整个生命周期在 `@elysia-ai/protocol`、`@elysia-ai/runtime` 与 `@elysia-ai/bot-agent` 之间清晰接力：

```mermaid
flowchart TD
  RAW["外部平台原始报文<br/>(OneBot / Telegram / Discord / Satori)"] --> AD["Adapter 归一化<br/>构建 InboundMessageEvent"]
  AD --> SES["构造瞬时 InboundSession<br/>绑定不可变 author (含 isSelf) + 持久 ChannelTarget"]
  SES --> SELF{"Step 1: author.isSelf 检查<br/>(默认 observe-only：跳过常规中间件<br/>仅投递 includeSelf=true 观测器)"}
  SELF -->|ignore 策略或超防回声跳数| DROP1["结束并释放 InboundSession<br/>(记 trace/warn 诊断)"]
  SELF -->|observe-only / passthrough / 非自发| ROUTE{"Step 2: channelRouting 频道路由<br/>(多 Bot 协作策略，替代粗暴 assignee)"}
  ROUTE -->|本 Bot 非目标路由| DROP2["结束并释放 InboundSession"]
  ROUTE -->|命中本 Bot| ID["Step 3: ctx.identity 装配统一用户<br/>(users ↔ identities)"]
  ID --> FLT{"Step 4: ctx.filters AST 过滤器<br/>(channel_rules 强校验求值)"}
  FLT -->|规则拦截| DROP3["结束并释放 InboundSession"]
  FLT -->|通过| MW["Step 5: ctx.runtime 中间件队列<br/>(带 MAX_DEPTH=64 与超时保护)"]

  MW --> BRANCH{"Step 6: 路由分流判定"}

  BRANCH -->|"A. 命中确定性指令<br/>(如 /help, /ban, /status)"| FAST["【快路径】ctx.commands<br/>权限图校验 → Zod 参数校验 → 执行"]
  FAST --> SEND_FAST["ctx.protocol.send(session.target, reply)"]
  SEND_FAST --> REL_FAST["✅ 释放 InboundSession<br/>(全链路 P99 < 20ms)"]

  BRANCH -->|"B. 普通群聊未唤醒"| AMBIENT["【旁听路径】<br/>若频道允许旁听 → 写入内存 Ambient Ring Buffer"]
  AMBIENT --> REL_AMB["✅ 释放 InboundSession"]

  BRANCH -->|"C. 唤醒 Agent<br/>(@Bot / 私聊 / 唤醒词 / 引用)"| FUS["【慢路径入口】ctx.fusion<br/>防抖合批 + 截取 Ambient 背景切片"]
  FUS --> INBOX["写入 agent_events Durable Inbox<br/>(仅存持久 ChannelTarget，剥离 InboundSession)"]
  INBOX --> REL_SLOW["✅ InboundSession 在此立即结束并释放！"]
  REL_SLOW -.-> ASYNC["后续数秒~数分钟的 Turn 推演、审批、流式回复<br/>全部经 ChannelTarget + StreamHub 异步回传"]
```

### 关键设计要点（直击 Koishi 历史痛点）

1. **`author.isSelf` 可配置而非硬编码写死丢弃**：默认关闭防死循环，但支持按频道/测试插件显式开启自发消息放行并强制附加最大递归跳数护栏，彻底解决 Koishi 痛点 1（见 [02-koishi-pain-points.md](../00-overview/02-koishi-pain-points.md)）。
2. **`channelRouting` 替代粗暴 `assignee`**：`channels.routing_mode` 支持 `inherit`（继承全局默认）、`shared`（多 Bot 共存独立响应）、`mention-only`（仅被 @ 或引用回复者响应）、`primary-bot`（指定主号响应，非主号仅被 @ 响应）、`exclusive-auto`（自动协商单主号且支持一键解除）与 `disabled`（频道静默禁用）六种显式策略，与 `ctx.filters` 职责泾渭分明，解决 Koishi 痛点 3。
3. **`InboundSession` 严格短命**：慢路径一旦把输入安全写入 `agent_events` 收件箱，`InboundSession` 立即退出舞台、不占内存、不跨异步等待。

---

## 4. 一次 Agent Turn 的 10 态 `TurnPhase` 状态机生命周期

当 `ctx.agent` 从某个 `AgentSession` 的 Durable Inbox 认领到待处理输入后，启动一次标准的 **Turn（回合）**。一次 Turn 可包含多个 **Step**（每次 Step = 一次模型推理 + 它触发的工具批处理），严格按 **10 个 snake_case `TurnPhase` 状态**（7 个运行相位 + 3 个终态）流转：

```mermaid
stateDiagram-v2
  [*] --> processing_input: 认领 Durable Inbox 输入

  processing_input --> awaiting_model: 落盘 turn.started 与 user.message，组装提示词与工具集

  awaiting_model --> streaming: 收到 LLM 首包响应帧
  awaiting_model --> aborted: AbortSignal 触发
  awaiting_model --> error: 模型鉴权/网络/配额重试耗尽

  streaming --> scheduling_tools: 流结束且包含 tool.call（只读安全工具可流内提前准入）
  streaming --> completed: 流结束且无 tool.call（纯文本达成终态）
  streaming --> aborted: AbortSignal 触发
  streaming --> error: 流中途异常中断且重试耗尽

  scheduling_tools --> awaiting_permission: 存在工具命中 G3 人工审批
  scheduling_tools --> executing_tools: 全部工具获批或免审放行
  scheduling_tools --> aggregating_results: 全部工具被 G1/G2 拒绝

  awaiting_permission --> executing_tools: 审批通过（CAS approved → onApprovalResumed 恢复）
  awaiting_permission --> aggregating_results: 审批拒绝或超时 Fail-Closed
  awaiting_permission --> aborted: AbortSignal 触发

  executing_tools --> aggregating_results: 并发安全工具并行、独占工具串行并完成结果渲染
  executing_tools --> aborted: AbortSignal 触发

  aggregating_results --> processing_input: 落盘全部 tool.result，检查 steer 队列进入下一 Step
  aggregating_results --> completed: 命中 stopTurnOnSuccess 收敛
  aggregating_results --> error: 超过 maxStepsPerTurn

  completed --> [*]: 落盘 turn.completed 并扇出终态帧
  aborted --> [*]: 为在途 tool.call 补合成结果并落盘 turn.aborted
  error --> [*]: 为在途 tool.call 补合成结果并落盘 turn.error
```

### 4.1 10 态 `TurnPhase` 职责与关键机制

| # | 相位名（`TurnPhase`） | 核心动作 | 持久化与并发规则 |
|---|---|---|---|
| 1 | `processing_input` | 认领收件箱输入；检查上下文长度（必要时触发多级压缩）；按四层作用域树计算本轮准入工具集与分段系统提示词。 | 先写 `turn.started`、`user.message` 拿连续 `seq`（**Model-visible means logged**）。 |
| 2 | `awaiting_model` | 将事件日志确定性投影为标准消息列表，经 `llm/stream` 瀑布发往模型适配器（挂接重试、路由、计量）。 | 持有本轮 `AbortController`，随时可被用户 `/stop` 或优雅关机中断。 |
| 3 | `streaming` | 逐块接收 `thinking_delta`、`text_delta`、`tool.call`；先写入缓冲/事件日志再由 `StreamHub` 扇出多端。 | **流内提前工具准入（In-Stream Pre-Admission）**：一旦某个声明为只读且并发安全的 `tool.call` 块 JSON 闭合，可提前启动参数校验与五闸前段准备，降低总延迟；但结果提交仍严格按模型声明序号排队。 |
| 4 | `scheduling_tools` | 对本步全部 `tool.call` 参数深冻结，执行工具五闸前两闸（`tools/pre-execute` 权限判定 + `guard` 单调否决护栏），区分并发批与独占任务。 | 任何 `guard` 否决不可被后续插件翻案。 |
| 5 | `awaiting_permission` | 针对需审批的工具写入 `agent_approvals (status = pending)`，经 `ctx.fusion` 向 WebUI 与聊天端同步派发审批卡片，挂起等待结果或超时。 | **Fail-Closed 铁律**：若系统无审批通道或审批超时未决，默认**拒绝执行**并将原因如实返回给模型。 |
| 6 | `executing_tools` | 并发安全工具并行执行，有副作用/写操作工具严格串行执行；大输出超过阈值自动落盘 `data/spills/` 并在结果中附引用句柄。 | 每个工具调用受独立超时与取消熔断保护，工具异常被转化为结构化错误结果交回模型，不炸毁整轮循环。 |
| 7 | `aggregating_results` | 经 `tools/post-execute` 脱敏/拦截后，按模型原始调用顺序落盘所有 `tool.result`；同时检查 **Durable Inbox** 是否有用户运行中追加的 Steering 消息，若有则一并吸收进日志。 | 严格保证**每一个 `tool.call` 都有唯一配对的 `tool.result`**。 |
| 8–10 | `completed` / `aborted` / `error` | 落盘终态事件（`completed` 写 `turn.completed`、`aborted` 写 `turn.aborted`、`error` 写 `turn.error`，附精确 token usage 与终态原因），经 `StreamHub` / WebUI 广播终态并驱动 IM 端输出收尾段落；随后检查 Inbox 是否还有排队任务以决定回到 `idle` 还是自动续跑。 | 即使被强行中止（`aborted`）或失败（`error`），也必须为在途工具补全合成错误结果，保持事件流结构永远闭合完整。 |

---

## 5. 配置热更新生命周期（L0 / L1 / L2 三级分流）

为了根治 Koishi“改任何小配置都把控制台踢下线重启”的顽疾，Elysia-AI 在 `ctx.config` 中为每个 Zod 配置字段标注了 **`reloadTier`（`L0` / `L1` / `L2`）**，任何来自 WebUI 表单、CLI 命令或外部文件编辑的配置变更，都经过同一条单向协调管线精准分流：

```mermaid
flowchart TD
  CHANGE["配置变更提交<br/>(WebUI 表单 / API / 文件监听)"] --> VAL["Step 1: Zod v4 全量预校验 + 冲突检测<br/>失败则拒绝写盘并精准返回 field + line:column"]
  VAL --> WRITE["Step 2: jsonc-parser 局部无损写回<br/>原子落盘 (.tmp + rename, 保留注释)<br/>触发 config/reconciled → 记入 config_revisions"]
  WRITE --> DIFF["Step 3: 计算字段级 Diff 并取最高 reloadTier"]

  DIFF -->|"最高 = L0<br/>(提示词/模型参数/频道开关/过滤器/日志级别)"| L0["【L0 毫秒级热读】<br/>原子更新内存配置快照<br/>发射权威事件 config/reconciled<br/>✅ 0 个 Fiber 重启 · 0 断连"]

  DIFF -->|"最高 = L1<br/>(单插件启停/Adapter Token/新增工具插件)"| L1["【L1 单插件/单子树精确重载】<br/>ctx.loader 按 entry.id Diff 并发射 plugin/status-changed<br/>仅对受影响 Fiber 调 fiber.update()<br/>Cordis 按依赖序卸载再重建该子树<br/>✅ ctx.webui 纹丝不动 · WS 不断线"]

  DIFF -->|"最高 = L2<br/>(WebUI 端口/DB 方言/底层原生依赖变更)"| L2["【L2 受控优雅重启】<br/>经 WebUI WS system.notice 广播重启预告<br/>Worker 优雅关机并以退出码 51 退出<br/>CLI 守护识别 51 立即拉起新 Worker<br/>✅ 前端不刷新页面，WS 自动重连并按 lastSeq 补洞"]
```

### L0 / L1 / L2 典型场景分级对照表

| 级别 | 生效耗时 | 影响范围 | 典型配置项举例 | WebUI 与聊天端体验 |
|---|---|---|---|---|
| **L0 内存热读** | `< 5ms` | 仅更新不可变内存快照，不触碰任何 Fiber | Agent 人设与系统提示词、默认温度/MaxTokens、频道旁听开关、防抖窗口、过滤器规则、权限策略、日志等级 | **完全无感**：正在进行的对话不中断，下次 Step 或下条消息立即生效。 |
| **L1 局部 Fiber 重载** | `50ms ~ 1s` | 仅卸载并重建变更条目及其直接依赖子 Fiber | 启用/禁用某个插件、修改某个 QQ Bot 的 OneBot 地址/Token、增删 MCP Server、替换单个 LLM API Key | **塔台常亮不断线**：仅受影响的那个 Bot/插件短暂重连，其他 Bot 与 WebUI 零抖动。 |
| **L2 受控优雅重启** | `1s ~ 3s` | 整进程有序替换（退出码 `51` 交接给 `@elysia-ai/cli` 守护） | 修改 `webui.port` / `webui.host`、切换 `database.dialect`（SQLite ↔ PG）、升级/安装原生 npm 插件 | **平滑续订不白屏**：页面顶部出现轻量“正在重启重连…”状态条，1~2 秒后 WS 自动补齐缺失帧并恢复交互。 |

> **事件订阅规范提醒**：所有热更新通知均使用明确具名事件（如 `config/reconciled`、`plugin/status-changed`），**全仓严禁使用 `ctx.on('xxx/*')` 通配符监听**（详见 [21-events-and-pipeline.md](../20-conventions/21-events-and-pipeline.md)）。

---

## 6. 优雅关机（Graceful Shutdown）与崩溃恢复

### 6.1 优雅关机：专门规避 Cordis `root.fiber.dispose()` 陷阱

> [!CAUTION]
> **源码级踩坑预警**：在 `cordis@4.0.0-rc.12` 中，根 Fiber（`runtime === null`）的 `root.fiber.dispose()` 被定义为 **`() => this.restart()`**！也就是说，调用 `root.fiber.dispose()` 的语义是“清空子插件然后把根 Fiber 自己重启”，**而不是彻底销毁进程**。如果在 `SIGINT`/`SIGTERM` 处理器里天真地直接调用 `root.fiber.dispose()`，在异步关闭窗口期内极易触发重新激活、幽灵注册或进程卡死。

Elysia-AI 在 `@elysia-ai/kernel` 中封装了专用的 **`shutdownKernel(ctx, options)`** 6 步优雅关机协议：

```mermaid
flowchart LR
  SIG["收到 SIGINT / SIGTERM<br/>或 L2 重启指令"] --> S1["① 置位 shuttingDown = true<br/>不可逆门闩，拒绝一切新插件/新 effect"]
  S1 --> S2["② 停止外部入站<br/>Adapter 停收消息 · Scheduler 停触发<br/>WebUI 广播关机/重启预告"]
  S2 --> S3["③ 优雅排水 (Drain, 宽限 5~10s)<br/>等待在途快路径指令完成<br/>给在途 Agent Turn 发 AbortSignal<br/>并等待落盘 turn.aborted (shutdown)"]
  S3 --> S4["④ 显式卸载根下全部子 Fiber<br/>(绝不调 root.fiber.dispose!)<br/>先拆业务子树，最后拆 ctx.webui"]
  S4 --> S5["⑤ 刷盘关闭基础设施<br/>SQLite wal_checkpoint(TRUNCATE)<br/>db.close() · Pino/OTel flush"]
  S5 --> S6["⑥ 干净退出<br/>退出码 0 正常 / 1 启动致命错 / 2 运行期崩溃 / 51 L2 重载 / 52 强制安全停机<br/>(15s 总超时保险丝兜底强退)"]
```

- **双进程信号协同与 5 退出码语义**：在 `@elysia-ai/cli` 守护模式下，守护进程捕获 `SIGINT`/`SIGTERM` 后转发给 Worker 并等待其完成上述 6 步；守护进程严格按 5 个确定性退出码决策：
  - **`0`（`OK` 正常退出）**：Worker 正常关机，守护进程随之正常退出；
  - **`1`（`FATAL_STARTUP` 致命启动错误）**：顶层配置损坏、端口冲突、迁移校验失败等不可自愈启动错误，守护进程**绝不重启**并透传退出码 `1`；
  - **`2`（`RUNTIME_CRASH` 运行期意外崩溃）**：Worker 进入就绪后因未捕获异常/拒绝触发退出，守护进程执行指数退避拉起（1s→2s→4s→8s→16s）并在 60s 内连续崩溃 ≥ 5 次时熔断停止；
  - **`51`（`CONTROLLED_RELOAD` L2 受控重载）**：计划内配置/依赖重启，守护进程零退避立即拉起新 Worker；
  - **`52`（`FORCED_HALT` 强制安全停机）**：触发安全策略熔断或管理员要求强制停机，守护进程**绝不重启**并立即收口退出；
  - 其他非零异常崩溃 / OS 信号（如 `SIGKILL`、OOM、心跳假死强杀）：同退出码 `2` 进入指数退避与熔断器。

### 6.2 冷启动崩溃恢复（应对 `SIGKILL` / OOM / 宿主机断电）

如果进程在未走优雅关机的情况下突然死亡，下一次冷启动的 **P3 阶段**会自动执行确定性的崩溃恢复扫描（全部在数据库事务内幂等完成）：

| 扫描目标表 | 发现的异常残留形态 | 自动修复动作 | 设计哲学 |
|---|---|---|---|
| **`agent_sessions`** | `status = 'running'` 且无当前活跃进程持有租约 | 将会话状态重置为 `'idle'`，释放频道排队锁并记录恢复审计事件。 | 防止“频道永久卡死在运行中、再也不理人”。 |
| **`agent_events`** | 会话末尾存在已落盘 `tool.call`，但缺少对应 `tool.result`（悬空工具调用） | 为每一个悬空 `tool.call` 追加一条合成 `tool.result` 事件，状态码置为 **`TOOL_OUTCOME_UNKNOWN`**，提示内容明确告知模型：“上一次进程在执行该工具时意外崩溃，无法确认外部副作用是否已完成，请先只读核查现状后再决定下一步”；同时补写 `turn.aborted`（`reason: 'crash_recovered'`）。 | **绝不盲目自动重试有副作用的工具**（避免重复发消息、重复删文件或重复扣费），也绝不假装成功，把核实权交回模型与用户。 |
| **`agent_approvals`** | `status = 'pending'` 的待审批单 | 仅对**已超过 `expires_at`** 的审批单更新为 `status = 'expired'`（`resolved_by_user_id = NULL`）；对**尚未过期**的 `pending` 审批单重新挂载审批监听与超时计时器，等待管理员跨端裁决或到期自动收敛。 | **严格 Fail-Closed 且兼顾恢复连续性**：已过期工单绝不放行，未过期工单重启后仍可由管理员明确批准或拒绝。 |
| **`scheduled_jobs`** | 错过了触发时间的周期任务或半途中断的一次性任务 | 按任务声明的 `MisfirePolicy`（`'skip' | 'catch-up-once'`，默认 `'skip'`）收敛下次触发时间，避免停机一晚重启后一口气补发 50 条重复提醒。 | 防止惊群效应与群聊刷屏事故。 |

---

## 延伸阅读

- 总体六层系统架构与控制平面隔离：[10-system-architecture.md](./10-system-architecture.md)
- Cordis v4 引入论证与 V6 补丁详情：[11-tech-stack.md](./11-tech-stack.md)
- Monorepo 仓库结构与 6 条依赖红线：[12-repo-and-file-structure.md](./12-repo-and-file-structure.md)
- 插件与服务 API 契约（含 `definePlugin` 写法）：[20-plugin-and-service-api.md](../20-conventions/20-plugin-and-service-api.md)
- 事件目录与消息中间件管线：[21-events-and-pipeline.md](../20-conventions/21-events-and-pipeline.md)
- 配置热更新与 JSONC 写回机制：[22-config-and-secrets.md](../20-conventions/22-config-and-secrets.md)
- 数据库表结构与显式迁移机制：[30-database-schema.md](../30-data/30-database-schema.md)、[31-storage-and-migrations.md](../30-data/31-storage-and-migrations.md)
- 质量门禁与演进风险：[50-testing-and-quality.md](../50-engineering/50-testing-and-quality.md)、[51-roadmap-and-risks.md](../50-engineering/51-roadmap-and-risks.md)
