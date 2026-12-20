# 431 · Agent 主循环、10 态 `TurnPhase` 状态机与模型中立 LlmAdapter

> **模块定位**：`@elysia-ai/agent` 的推理心脏与模型接入底座，负责把一次“用户提问 → 模型流式思考 → 工具编排 → 审批挂起 → 结果收敛”的完整对话轮次变成可中断、可持久化恢复、可观测、跨模型厂商的确定性状态机。

---

## 一、一句话职责与通俗类比

**一句话职责**：`ctx.agent` 的 Turn 执行引擎驱动 **10 态 `TurnPhase` 确定性状态机（TurnMachine，7 个运行相位 + 3 个终态）** 与 **持久化收件箱（Durable Inbox）**，并经由模型中立的 `ctx.llm` 适配层对接任意大模型厂商，实现流式思考、提前工具准入、自动续写、超窗自愈与精确 Token 计量。

**通俗类比**：
可以把一套 Agent 推理内核想象成**一家米其林餐厅的后厨出餐系统**：
- **10 态 `TurnPhase` TurnMachine** 就是标准出餐流水线：接单核验 → 下锅烹制 → 边出菜边摆盘 → 发现缺配菜时去冷库拿料（调工具）→ 遇到昂贵食材先找主厨签字（等审批）→ 装盘验收 → 上菜收尾（`completed` / `aborted` / `error` 三终态收敛）。任何一步停电或客人退单（`AbortSignal`），系统都知道停在哪一格、怎么安全收口。
- **Durable Inbox（双队列收件箱）** 就像后厨的**防丢点菜单夹**：普通加菜（`followup`）夹在下一桌顺序做；点单客人或店长喊“别放香菜了”（`steer`）可以插队到下一道工序提醒厨师转向。因为先写进账本（`agent_events`）再干活，后厨重启也不会把客人的单子弄丢。
- **`ctx.llm`（模型中立适配层）** 就像**万能灶具标准接口**：不管是燃气灶（Anthropic Messages 协议）、电磁炉（OpenAI Responses/Chat 协议）还是本地柴火灶（Ollama），接上统一插头、实现一个 `stream()` 方法就能开火，上层菜谱（TurnMachine）完全不用改一行代码。

---

## 二、包归属、服务键与依赖边界

| 维度 | 权威约定 |
|---|---|
| **所属核心包** | `@elysia-ai/agent`（L3 层） |
| **统一多协议模型插件** | `@elysia-ai/plugin-llm`（位于 `Elysia-AI/plugins/plugin-llm`，由 6 个零 Cordis 独立协议基础包 `@elysia-ai/maheshvara` 与 `@elysia-ai/protocol-{openai,responses,anthropic,gemini,custom}` 驱动，全面取代原独立 OpenAI / Anthropic 插件） |
| **暴露服务键** | `ctx.llm`（`LlmService`）、`ctx.agent`（`AgentService`） |
| **允许强依赖（`inject`）** | `ctx.llm`：`['config']`；`ctx.agent`：`['config', 'db', 'llm']` |
| **可选能力探测** | 无（纯内核，不探查上层 Bot 或 WebUI 服务） |
| **绝对依赖红线（红线 4）** | **严禁**直接或间接依赖 `@elysia-ai/protocol`、`@elysia-ai/runtime`、`@elysia-ai/bot-agent` 或 `@elysia-ai/webui` 等平台层包（含 `import type`），严禁耦合具体聊天平台协议实现；记忆系统与会话路由允许使用平台中立的四维作用域标识（`global` / `guild` / `channel` / `user`，对应 [432-session-log-and-memory.md](./432-session-log-and-memory.md)）与不透明路由标签。 |
| **可独立运行场景** | CLI 无头脚本、单元测试、自动化 Eval 基准、第三方 Node.js SDK 嵌入——无需启动任何聊天机器人适配器即可跑通完整多轮推理与工具调用闭环。 |
| **写入属主表** | 独占写入 `agent_sessions`、`agent_events`（见 [数据库表结构 DDL](../../30-data/30-database-schema.md)） |

> **关键解耦设计**：`agent_sessions` 表中存在 `platform`、`bot_id`、`channel_id` 等字段，但在 `@elysia-ai/agent` 内部它们被视为**纯不透明路由标签（Opaque Metadata）**。在 Bot 场景下由 `@elysia-ai/bot-agent` 填入实际平台信息；在 CLI 或 Headless 测试场景下调用方只需传入 `'cli'` / `'local'` / `'default'` 即可。

---

## 三、核心概念与工作机制

### 3.1 10 态 `TurnPhase` 状态机（7 运行相位 + 3 终态）

一次 Turn（轮次）代表“从接收一条或多条用户输入（含 Inbox 出队），经历 1~N 个模型推理 Step，直至产出最终答复或确定性终结”的完整生命周期。TurnMachine 融合了确定性相位切分与流内并发优化，严格包含 **10 个 snake_case `TurnPhase` 状态**（7 个运行相位 + 3 个终态，与 [13-lifecycle.md](../../10-architecture/13-lifecycle.md) 完全对齐）：

```mermaid
stateDiagram-v2
    [*] --> processing_input : submitTurn / Inbox 出队
    processing_input --> awaiting_model : 输入落盘 + pre-step 完成
    awaiting_model --> streaming : 首帧 chunk 到达
    awaiting_model --> error : 不可恢复上游错误 / 超窗自愈耗尽
    awaiting_model --> aborted : AbortSignal 触发

    streaming --> scheduling_tools : 模型产出 tool_use 块
    streaming --> awaiting_model : finishReason='length' 自动续写
    streaming --> completed : 纯文本完成且 turn-stopping 放行
    streaming --> processing_input : turn-stopping 注入修正反馈
    streaming --> aborted : AbortSignal 触发
    streaming --> error : 流异常中断且重试耗尽

    scheduling_tools --> awaiting_permission : 命中 G3 人工审批
    scheduling_tools --> executing_tools : 全部直接准入或流内已提前启动
    scheduling_tools --> aggregating_results : 全部工具被 G1/G2 拒绝

    awaiting_permission --> executing_tools : CAS 审批通过
    awaiting_permission --> aggregating_results : 审批拒绝 / 超时 Fail-Closed
    awaiting_permission --> aborted : AbortSignal 触发

    executing_tools --> aggregating_results : 批内全部工具结算完成
    executing_tools --> aborted : AbortSignal 触发

    aggregating_results --> completed : stopTurnOnSuccess 工具命中
    aggregating_results --> processing_input : 检查 steer 队列并进入下一 Step
    aggregating_results --> error : 超过 maxStepsPerTurn

    completed --> [*]
    aborted --> [*]
    error --> [*]
```

**各相位职责一目了然**：
1. **`processing_input`**：校验并落盘本步用户输入（或出队 `steer` / `turn-stopping` 反馈），执行 `agent/pre-step` 瀑布（记忆召回、三级压缩、Skill 提示组装），投影出模型可读消息列表。
2. **`awaiting_model`**：调用 `llm/stream` 瀑布向 `ctx.llm` 发起流式请求，等待首个响应帧；若命中上下文超窗错误（`context_length_exceeded`），自动触发 **Reactive Compact** 自愈后重新发起（受 `rapid-refill` 断路器约束）。
3. **`streaming`**：消费 `AsyncIterable<LlmStreamChunk>`，增量组装文本、思考链（`thinking`）与工具调用块；开启 `streamingToolCoordinator` 时，对已完成 JSON 闭合的**只读并发安全工具**提前启动入闸校验与执行，同时记录流式增量事件。
4. **`scheduling_tools`**：对本 Step 产出的全部 `tool_use` 执行五闸管道的前置准入（G1 校验、`resolveInput` 归一化深冻结、G2 策略守卫），区分“可立即执行 / 流内已执行 / 需人工审批 / 直接拒绝”。
5. **`awaiting_permission`**：存在高危工具命中 G3 审批时，写入 `agent_approvals` 挂起单，派发 `agent/approval-requested`，并将 `agent_sessions.status` 置为 `'waiting_approval'` 等待跨端 CAS 裁决或超时 Fail-Closed。
6. **`executing_tools`**：按并发调度契约执行工具（只读安全批并行、其余独占串行），回收流内提前启动的句柄，严格透传 `AbortSignal`。
7. **`aggregating_results`**：**严格按模型原始 `tool_use` 声明顺序**将每个 `tool.result` 写入 `agent_events`（确保日志确定性）；若某工具声明 `stopTurnOnSuccess: true` 且执行成功，直接收敛至 `completed`；否则检查步数预算与 `steer` 队列，进入下一 Step。
8. **`completed`（终态）** / 9. **`aborted`（终态）** / 10. **`error`（终态）**：记录对应终态事件、刷新 `agent_sessions.token_usage_json` 与 `status`、派发 `agent/turn-end`（`parallel`），若存在待处理 `followup` 队列则自动拉起下一 Turn。

### 3.2 Durable Inbox 双队列（`followup` vs `steer`）

当某个会话正在执行 Turn 时，新消息并不会被粗暴丢弃，也不会直接并发破坏当前状态机，而是先持久化写入 `agent_events`（事件类型 `inbox.enqueued`），进入 **Durable Inbox**：

| 队列模式 | 生效时机 | 权限门槛 | 典型场景 | 崩溃恢复保障 |
|---|---|---|---|---|
| **`followup`** | **`next-turn`**：当前 Turn 完整结束后自动作为下一轮输入出队 | 具备该会话发言权限的任意成员 | 群友在 Agent 还没答完时又追问了一个新问题 | 进程重启后，恢复器扫描所有未配对 `inbox.dequeued` 的 `inbox.enqueued`，按 `seq` 顺序重新投递 |
| **`steer`** | **`next-step`**：当前 Step 工具结算后、下一次调模型前插队注入 | **仅限当前 Turn 发起人或管理员**（防止旁观群友恶意劫持执行中的任务方向） | 任务跑到一半，发起人发现方向偏了，喊一句“别改线上库，只看日志” | 同样先写 `inbox.enqueued`（`mode: 'steer'`），出队时写 `inbox.dequeued` 核销；无内存裸队列丢失风险 |

> **关键防重与确定性原则**：Inbox 的“入队”和“出队”全部表达为 `agent_events` 中的 Append-Only 记录（`inbox.enqueued` / `inbox.dequeued`），不另建易失内存队列也不改写旧行。重放引擎通过“已入队集合 − 已出队集合”即可 100% 精准重建待处理队列。

### 3.3 流式增强特性与自愈护栏

1. **流内提前工具准入（`streamingToolCoordinator`）**：
   - 当模型在一次回复中连续输出多个工具调用（例如先调 `search_docs` 再调 `read_file`，后面还在继续输出解释文字）时，只要某个 `tool_use` 块的 `input_json_delta` 接收完毕并触发 `content_block_stop`，`streamingToolCoordinator` 立即检查该工具是否同时满足：`readOnly === true`、`concurrencySafe === true`、`needsApproval !== 'always'` 且通过同步预检。
   - 满足条件则**不等整个 LLM 流结束**，当场启动五闸管道并发执行，结果暂存至 coordinator；待流结束进入 `executing_tools` / `aggregating_results` 时直接兑现结果并仍**严格按模型顺序**落盘提交。实测可将多工具步的端到端延迟降低 30%~60%。
   - 若流中途因网络错误或 `AbortSignal` 失败，coordinator 立即取消全部提前启动的句柄，结果一律丢弃且不污染会话日志。
2. **`finishReason === 'length'` 自动续写**：
   - 模型因单次输出上限截断（`finishReason === 'length'`）且未产生悬空半截 `tool_use` 时，TurnMachine 自动将已生成片段记录为有效助手消息，并在内部追加一条标准续写指令继续请求模型，最多连续自动续写 `maxAutoContinuations` 次（默认 `3` 次），避免长代码或长报告拦腰截断。
   - 若截断发生在 `tool_use` 参数 JSON 拼装中途，属于不完整尝试：记录 `assistant.attempt`（`surface = 'ephemeral'`），向模型注入“上一条工具调用参数因长度截断无效，请缩小单次输出重试”的系统提示。
3. **超窗 Reactive Compact 自愈 + `rapid-refill` 断路器**：
   - 当 `ctx.llm.stream` 抛出标准化超窗错误（`AGENT_LLM_CONTEXT_OVERFLOW`）时，TurnMachine 不直接报错退出，而是调用会话压缩器执行一次紧急 `reactiveCompact`（详见 [432 · 会话日志、崩溃恢复与四维记忆](./432-session-log-and-memory.md)），压缩成功后重走 `awaiting_model`。
   - **为什么必须配 `rapid-refill` 断路器？** 如果单条用户输入本身或某次工具返回的固定上下文就已经超过模型窗口，盲目重试会陷入“压缩 → 又超窗 → 再压缩”的无限烧钱死循环。`rapid-refill` 断路器规则：单个 Turn 内触发 `reactiveCompact` 超过 `agent.compaction.maxReactiveCompactsPerTurn`（默认 `2` 次），或压缩后净释放 Token 比例低于 `agent.compaction.reactiveCompactMinReclaimRatio`（默认 `15%`），立即跳闸并终止于 `error`（`AGENT_CONTEXT_OVERFLOW_UNRECOVERABLE`）。
4. **失败尝试审计留痕（`assistant.attempt`）**：
   - 当 LLM 流输出到一半发生断流、JSON 损坏、空输出或上游 5xx 时，TurnMachine 不会静默丢弃现场，而是将半成品与错误元数据以 `type = 'assistant.attempt'`、`surface = 'ephemeral'` 写入 `agent_events`（逻辑概念对应 `assistant/attempt`）。
   - 如此既能让 WebUI 与排错审计完整看见“模型到底在断流前吐了什么”，又能保证 `deriveMessages(events)` 在下次重试时**100% 跳过所有 `surface = 'ephemeral'` 行，绝不污染模型上下文**。
5. **三大 `waterfall` 扩展点**：
   - `agent/pre-step`：每次模型调用前触发，供记忆召回、三级压缩、Skill 目录注入、动态系统提示改写。
   - `llm/stream`：包装 `ctx.llm.stream`，供模型路由/降级、Prompt 敏感词脱敏、缓存命中代理、流式分片审计。
   - `agent/turn-stopping`：模型产出无工具的最终答复、准备进入 `completed` 前触发；验证钩子（如代码格式自检、合规审核）可返回 `{ action: 'continue', feedback: '...' }` 把状态机拉回 `processing_input` 继续修正。**硬铁律**：若 `signal.aborted === true` 或已达 `maxStopHookRetries`（默认 `2`），`turn-stopping` 不可阻拦收敛。

### 3.4 模型中立适配层（`ctx.llm`）与重放感知 `TokenMeter`

`ctx.llm` 屏蔽各厂商私有 SDK 的结构差异，统一为**基于 Content Block 的消息词汇与块式流协议**：

```mermaid
flowchart LR
    TM["TurnMachine\n(@elysia-ai/agent)"] -->|"LlmStreamRequest\n(ContentBlock[])"| WF["waterfall: llm/stream\n(路由 / 脱敏 / 降级)"]
    WF --> REG["LlmService (ctx.llm)\nProvider 注册表 + TokenMeter"]
    REG --> LLM["@elysia-ai/plugin-llm\n(多协议 ModelSource + 多 Key 调度 + wireOverrides)"]
    LLM --> MAH["@elysia-ai/maheshvara (Core 2 大自在天 v2 IR)\n84-op DSL 3 VM · ConversionPolicy v2 · ContinuationCodec"]
    MAH --> PRESETS["@elysia-ai/protocol-{openai,responses,anthropic,gemini,custom}\n(Chat / Responses / Anthropic / Gemini / 自定义 EAPI v5 包)"]
    REG --> C["第三方自定义 LlmProvider\n仅需实现 stream()"]
```

**重放感知的 `TokenMeter`（精准上下文水位测量）**：
很多 Agent 框架靠 `字符数 / 4` 估算上下文占用，结果中英混排、代码块、工具 Schema 偏差高达 50% 以上，导致过早压缩或突然爆窗。Elysia-AI 的 `TokenMeter` 采用**精确锚点 + 增量估算 + 互斥四桶计费**：
1. **精确 API Usage 锚点**：每当 LLM 流结束返回 `usage` 帧时，记录 `(anchorSeq, exactPromptTokens, exactOutputTokens)` 到会话运行态；
2. **重放感知增量计算**：当前上下文水位 = `anchorSeq 处最新精确 inputTokens + exactOutputTokens` + `anchorSeq 之后新增事件（新工具结果/新用户消息）的启发式 Token 估算`；若发生 `surface = 'replace'` 压缩锚点，重置锚点并基于摘要重算；
3. **四桶互斥用量统计**：严格区分以下四个互不重叠的桶（避免 Anthropic 与 OpenAI 口径不一致导致重复计费）：
   - `uncachedInput`：未命中缓存的新输入 Token（**不含** `cacheRead` 与 `cacheWrite`）
   - `cacheRead`：命中 Prompt Cache 读取的 Token
   - `cacheWrite`：写入 Prompt Cache 创建的 Token
   - `output`：常规输出 Token
   - `reasoning`：独立思考/推理链 Token（当厂商单独计费或拆出报告时记录；若厂商已将其计入 `output`，Adapter 负责按厂商语义归一化，保证 `totalTokens` 账实相符）。
4. **凭据零落日志铁律**：Adapter 从 `ctx.config.getSecret(...)` 动态读取 API Key，仅在 HTTP 请求头内存中组装；错误堆栈、诊断快照与 `LlmStreamRequest` 载荷中**严禁携带任何密钥或 `Authorization` 头**。

---

## 四、核心 API 与契约定义

> 以下全部 TypeScript 契约 100% 遵守 Node ≥ 24.9 `erasableSyntaxOnly: true`（零 `enum`、零装饰器、零构造函数参数属性）。

### 4.1 10 态 `TurnPhase` 与 Inbox 契约

```ts
import type { Disposable, PageQuery, PageResult } from '@elysia-ai/kernel'

export const TurnPhase = {
  PROCESSING_INPUT: 'processing_input',
  AWAITING_MODEL: 'awaiting_model',
  STREAMING: 'streaming',
  SCHEDULING_TOOLS: 'scheduling_tools',
  AWAITING_PERMISSION: 'awaiting_permission',
  EXECUTING_TOOLS: 'executing_tools',
  AGGREGATING_RESULTS: 'aggregating_results',
  COMPLETED: 'completed',
  ABORTED: 'aborted',
  ERROR: 'error',
} as const

export type TurnPhase = (typeof TurnPhase)[keyof typeof TurnPhase]

export const InboxMode = {
  FOLLOWUP: 'followup',
  STEER: 'steer',
} as const

export type InboxMode = (typeof InboxMode)[keyof typeof InboxMode]

export interface PrincipalRef {
  readonly userId: string | null
  readonly displayName: string
  readonly role: string
  readonly isAdmin: boolean
}

export interface SubmitTurnInput {
  readonly sessionId: string
  readonly content: readonly ContentBlock[]
  readonly principal: PrincipalRef
  /** 若会话正在运行，默认按 followup 入队；发起人/管理员可显式传 steer */
  readonly inboxMode?: InboxMode
  /** 不透明路由与来源上下文，供上层审计与融合层透传 */
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly signal?: AbortSignal
}

export interface TurnHandle {
  readonly turnId: string
  readonly sessionId: string
  readonly queued: boolean
  readonly inboxMode: InboxMode | null
  /** 等待该 Turn 到达终态（completed / aborted / error） */
  readonly done: Promise<TurnOutcome>
  cancel(reason?: string): Promise<void>
}

export interface TurnOutcome {
  readonly turnId: string
  readonly sessionId: string
  readonly finalPhase: 'completed' | 'aborted' | 'error'
  readonly stepCount: number
  readonly finalText: string
  readonly usage: TokenUsageBreakdown
  readonly errorCode?: string
  readonly errorMessage?: string
}
```

### 4.2 统一 Content Block 与块式流协议（`ctx.llm`）

```ts
export const ContentBlockType = {
  TEXT: 'text',
  THINKING: 'thinking',
  IMAGE: 'image',
  FILE: 'file',
  TOOL_USE: 'tool_use',
  TOOL_RESULT: 'tool_result',
} as const

export type ContentBlockType = (typeof ContentBlockType)[keyof typeof ContentBlockType]

export type ContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'thinking'; readonly thinking: string; readonly signature?: string }
  | { readonly type: 'image'; readonly mimeType: string; readonly url?: string; readonly dataBase64?: string }
  | { readonly type: 'file'; readonly mimeType: string; readonly name: string; readonly ref: string }
  | { readonly type: 'tool_use'; readonly id: string; readonly name: string; readonly input: Readonly<Record<string, unknown>> }
  | {
      readonly type: 'tool_result'
      readonly toolUseId: string
      readonly content: readonly ContentBlock[]
      readonly isError: boolean
    }

export interface LlmMessage {
  readonly role: 'system' | 'user' | 'assistant'
  readonly content: readonly ContentBlock[]
}

export interface TokenUsageBreakdown {
  readonly uncachedInput: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly output: number
  readonly reasoning: number
}

export const FinishReason = {
  STOP: 'stop',
  TOOL_USE: 'tool_use',
  LENGTH: 'length',
  CONTENT_FILTER: 'content_filter',
  ERROR: 'error',
} as const

export type FinishReason = (typeof FinishReason)[keyof typeof FinishReason]

export type LlmStreamChunk =
  | { readonly type: 'message_start'; readonly model: string; readonly requestId?: string }
  | { readonly type: 'block_start'; readonly index: number; readonly blockType: 'text' | 'thinking' | 'tool_use'; readonly toolUseId?: string; readonly toolName?: string }
  | { readonly type: 'text_delta'; readonly index: number; readonly text: string }
  | { readonly type: 'thinking_delta'; readonly index: number; readonly thinking: string }
  | { readonly type: 'tool_input_delta'; readonly index: number; readonly partialJson: string }
  | { readonly type: 'block_stop'; readonly index: number }
  | { readonly type: 'usage'; readonly usage: TokenUsageBreakdown }
  | { readonly type: 'message_stop'; readonly finishReason: FinishReason }

export interface LlmToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

export interface LlmStreamRequest {
  readonly modelId: string // 如 'anthropic/claude-sonnet-4-5' 或 'openai/gpt-5'
  readonly system: readonly string[]
  readonly messages: readonly LlmMessage[]
  readonly tools?: readonly LlmToolDefinition[]
  readonly maxOutputTokens?: number
  readonly temperature?: number
  readonly reasoningEffort?: 'off' | 'low' | 'medium' | 'high'
  readonly signal: AbortSignal
  readonly metadata?: Readonly<{ sessionId?: string; turnId?: string; stepId?: string }>
}

export interface LlmModelCapabilities {
  readonly contextWindow: number
  readonly maxOutputTokens: number
  readonly supportsVision: boolean
  readonly supportsTools: boolean
  readonly supportsThinking: boolean
  readonly supportsPromptCache: boolean
}

export interface LlmModelInfo {
  readonly id: string // 规范格式 '<providerId>/<modelName>'
  readonly providerId: string
  readonly displayName: string
  readonly capabilities: LlmModelCapabilities
}

/** 接入新模型厂商的最小接口：只需实现 stream() 即可工作 */
export interface LlmProvider {
  readonly id: string
  readonly displayName: string
  listModels(): readonly LlmModelInfo[]
  stream(req: LlmStreamRequest): AsyncIterable<LlmStreamChunk>
}

export interface LlmServiceApi {
  registerProvider(provider: LlmProvider): Disposable
  listModels(): readonly LlmModelInfo[]
  getModelInfo(modelId: string): LlmModelInfo | undefined
  /** 经过 llm/stream waterfall 管线的统一流式调用入口 */
  stream(req: LlmStreamRequest): Promise<AsyncIterable<LlmStreamChunk>>
  /** 基于 stream() 的便捷完整收集包装 */
  complete(req: LlmStreamRequest): Promise<{
    readonly content: readonly ContentBlock[]
    readonly finishReason: FinishReason
    readonly usage: TokenUsageBreakdown
  }>
}
```

### 4.3 `ctx.agent` 完整收敛服务契约（`AgentServiceApi`）

```ts
export interface CreateAgentSessionInput {
  readonly conversationKey: string
  readonly platform: string
  readonly botId: string
  readonly channelId: string
  readonly threadId?: string | null
  readonly ownerUserId?: string | null
  readonly parentSessionId?: string | null
  readonly modelId?: string
}

export interface AgentServiceApi {
  // 会话与 Turn 编排
  createSession(input: CreateAgentSessionInput): Promise<AgentSessionRecord>
  forkSession(sourceSessionId: string, input: CreateAgentSessionInput): Promise<AgentSessionRecord>
  getSession(sessionId: string): Promise<AgentSessionRecord | null>
  findLatestSession(conversationKey: string): Promise<AgentSessionRecord | null>
  archiveSession(sessionId: string): Promise<void>
  submitTurn(input: SubmitTurnInput): Promise<TurnHandle>
  cancelTurn(turnId: string, reason?: string): Promise<boolean>
  cancelSession(sessionId: string, reason?: string): Promise<boolean>
  getActiveTurn(sessionId: string): { readonly turnId: string; readonly phase: TurnPhase; readonly stepCount: number } | null
  listEvents(sessionId: string, query?: PageQuery & { readonly afterSeq?: number }): Promise<PageResult<AgentEventRecord>>
  getThread(sessionId: string, query?: PageQuery & { readonly afterSeq?: number }): Promise<unknown | null>

  // 五闸工具直接执行与跨端审批经纪（完整契约见 433）
  executeTool(call: unknown, options: unknown): Promise<unknown>
  resolveApproval(input: unknown): Promise<unknown>
  listPendingApprovals(filter?: unknown): Promise<readonly unknown[]>
  getApproval(approvalId: string): Promise<unknown | null>
  cancelApproval(approvalId: string, resolvedByUserId: string, reason?: string): Promise<unknown>

  // 子代理编排（完整契约见 434）
  spawnSubagent(input: unknown): Promise<unknown>
  forkSubagent(input: unknown): Promise<unknown>
  cancelSubagent(subagentId: string, reason?: string): Promise<boolean>
  listSubagents(parentSessionId?: string): readonly unknown[]

  // 存储与可插拔扩展挂载点（SpillStore + Memory/MCP SPI）
  readonly spills: unknown
  readonly memory?: unknown | null
  readonly memoryExtractor?: unknown | null
  readonly dream?: unknown | null
  readonly mcp?: unknown | null
  attachMemoryProvider?(provider: unknown): Disposable
  attachMcpProvider?(provider: unknown): Disposable
  registerContextContributor?(contributor: unknown): Disposable
  auditToolCapabilities?(registeredCapabilityIds?: ReadonlySet<string>): readonly unknown[]
}
```

---

## 五、数据结构、存储与配置项

### 5.1 数据库表交互（100% 对齐 `30-database-schema.md`）

- **`agent_sessions`**：Turn 启动时置 `status = 'running'`；进入 `awaiting_permission` 置 `'waiting_approval'`；正常完成/中止回到 `'idle'`；不可恢复故障置 `'error'`。每次追加事件时原子递增 `last_seq`，并在 Turn 终结时合并更新 `token_usage_json`（按 `{ input, output, cacheRead, cacheWrite, reasoning }` 累加，向后兼容 DDL 默认四键结构）。
- **`agent_events`**：TurnMachine 仅执行严格 Append-Only 插入，核心事件类型如下：

| `agent_events.type` | `surface` | 语义说明 |
|---|---|---|
| `inbox.enqueued` | `ephemeral` | Durable Inbox 入队（含 `inboxId`、`mode: 'followup' \| 'steer'`、`principal`、`content`），不入模型上下文 |
| `inbox.dequeued` | `ephemeral` | Durable Inbox 核销出队（指向 `inboxId`），不入模型上下文 |
| `turn.started` | `ephemeral` | Turn 启动，记录初始模型与触发主体 |
| `user.message` | `append` | 正式进入模型视图的用户输入（含正常输入与 `steer` 转向指令） |
| `assistant.attempt` | `ephemeral` | 失败/截断/中断的流式半成品（逻辑 `assistant/attempt`），供审计不入模型上下文 |
| `assistant.message` | `append` | 完整合法的模型文本/思考输出 |
| `tool.call` | `append` | 模型发出的结构化工具调用（逻辑 `tool/call`） |
| `tool.result` | `append` | 按模型声明顺序提交的工具执行结果（逻辑 `tool/result`） |
| `turn.completed` / `turn.aborted` / `turn.error` | `ephemeral` | Turn 终态结算记录（含步数、Token 账单、耗时与错误码） |

> 注：`agent_events` 表以 `surface` 三态（`'append' | 'replace' | 'ephemeral'`）作为唯一可见性判定来源（已移除冗余 `ignorable` 列）：仅 `surface = 'append'` 与最新 `surface = 'replace'` 锚点进入 `deriveMessages()`，所有 `surface = 'ephemeral'` 审计/控制事件自动跳过。

### 5.2 配置项 Schema（同步 Zod v4）

> 根配置 `elysia.config.json#agent` 已收敛消除所有扁平重复键：Reactive Compact 护栏位于 **`agent.compaction.{maxReactiveCompactsPerTurn, reactiveCompactMinReclaimRatio}`**（L2），工具并发与超时位于 **`agent.toolsSecurity.{defaultToolTimeoutMs, maxParallelToolsPerStep}`**（L0），`agent.llmTransientMaxRetries` 标为 L2 重启生效。

```ts
import { z } from 'zod'

export const AgentLoopConfigSchema = z.object({
  defaultModel: z.string().min(1).default('anthropic/claude-sonnet-4-5'),
  defaultTemperature: z.number().min(0).max(2).optional(),
  maxStepsPerTurn: z.number().int().min(1).max(100).default(24),
  maxConcurrentTurns: z.number().int().min(1).max(256).default(8),
  maxAutoContinuations: z.number().int().min(0).max(10).default(3),
  enableStreamingToolPrefetch: z.boolean().default(true),
  maxStopHookRetries: z.number().int().min(0).max(5).default(2),
  llmRequestTimeoutMs: z.number().int().min(5_000).max(600_000).default(120_000),
  llmTransientMaxRetries: z.number().int().min(0).max(5).default(2), // L2
  maxQueuedSessions: z.number().int().min(1).max(1024).default(128),
  maxQueuedTurnsPerSession: z.number().int().min(1).max(256).default(16),
  shutdownGraceMs: z.number().int().min(500).max(60_000).default(10_000),
})

export const WireOverrideSchema = z.object({
  setHeaders: z.record(z.string(), z.string()).optional(),
  removeHeaders: z.array(z.string()).optional(),
  setBody: z.record(z.string(), z.unknown()).optional(),
  removeBody: z.array(z.string()).optional(),
  transformExpr: z.record(z.string(), z.unknown()).optional(),
})

export const LlmSourceItemConfigSchema = z.object({
  sourceId: z.string().min(1).default('openai'),
  displayName: z.string().min(1).default('OpenAI / 兼容模型源'),
  enabled: z.boolean().default(true),
  baseUrl: z.string().url().default('https://api.openai.com'),
  apiKey: z.string().min(1).meta({ secret: true }).optional(),
  protocols: z
    .array(
      z.object({
        protocolId: z.string().min(1),
        enabled: z.boolean().default(true),
        baseUrl: z.string().url().optional(),
        wireOverrides: WireOverrideSchema.optional(),
      }),
    )
    .prefault([{ protocolId: 'openai-chat-completions', enabled: true }]),
  models: z
    .array(z.union([z.string().min(1), z.record(z.string(), z.unknown())]))
    .prefault(['gpt-4.1']),
})

export const LlmGatewayConfigSchema = z.object({
  sources: z.array(LlmSourceItemConfigSchema).prefault([]),
  customProtocols: z.record(z.string(), z.record(z.string(), z.unknown())).prefault({}),
})
```

> 注：**统一大模型网关架构（`@elysia-ai/plugin-llm`）**：
> - 6 个零 Cordis 独立基础包位于 `Elysia-AI/packages/`：`@elysia-ai/maheshvara`（语义 IR、协议校验器、字节码编译器与 VM、`ContinuationCodec`、`ProtocolTransport` 与路径去重 `discoverSourceModels()`）与 5 个协议包 `@elysia-ai/protocol-{openai,responses,anthropic,gemini,custom}`。
> - 统一模型网关插件 `@elysia-ai/plugin-llm`（位于 `Elysia-AI/plugins/plugin-llm`，`reusable: false`）作为单实例管理多条模型源（`sources[]`）与共享自定义协议库（`customProtocols`），同时向后兼容旧版单源对象配置自动归一化；支持内置 4 大协议及 `custom:*` 自定义协议、多 Key 轮询与故障切换、声明式 `wireOverrides`，并通过软探测 `ctx.webui` 注册 `llmSource/previewWire`、`llmSource/verifyCustomProtocol`、`llmSource/listBuiltinProtocols` 与 `llmSource/getBuiltinProtocolPackage` 控制面 RPC。

---

## 六、生命周期与并发/异常边界

### 6.1 有序拆卸（单生成器 `ctx.effect`）

`AgentService` 内部必须保证严格的关闭先后顺序：**先停止接收新 Turn → 中止所有活跃 TurnMachine 并等待它们写入终态事件 → 最后关闭会话事件写入锁与订阅**。若顺序颠倒（先关 DB 写入器再停 Turn），正在收尾的 Turn 将无法落盘 `turn.aborted`。因此强制使用单个生成器 `ctx.effect`：

```ts
await this.ctx.effect(async function* () {
  // 1. 最先初始化：会话写入队列与事件投影器
  const sessionStore = createSessionStore(db)
  yield async () => {
    await sessionStore.flushAndClose()
  }

  // 2. 其次初始化：Durable Inbox 调度器与活跃 Turn 注册表
  const turnRegistry = createTurnRegistry(sessionStore)
  yield async () => {
    await turnRegistry.abortAllAndDrain({ reason: 'service_shutdown', graceMs: 10_000 })
  }

  // 3. 最后开放：接收外部 submitTurn 的入口闸门
  const gate = createIngressGate()
  yield () => {
    gate.close()
  }
}, 'agent:loop-lifecycle')
```

由于 Cordis v4 按 **LIFO（后进先出）** 执行 `yield` 注册的清理函数，停机或 L1 热重载时必然按 **`3) 关闭入口闸门 → 2) 中止并排空全部活跃 Turn → 1) 刷盘并关闭 SessionStore`** 确定性拆卸，零半状态残留。

### 6.2 并发与异常边界清单

| 边界场景 | 处理策略 |
|---|---|
| **单会话并发提交** | 每个 `sessionId` 同一时刻严格至多 **1 个**活跃 Turn。并发到达的 `submitTurn` 自动落入 Durable Inbox，按 `followup` 或有权限校验的 `steer` 语义处理，杜绝状态机竞态。 |
| **全局并发超限** | 活跃 Turn 数达到 `maxConcurrentTurns` 时，新会话请求仍先写入 `inbox.enqueued`（不丢消息），进入全局有界等待队列；等待队列满时返回 `AGENT_CONCURRENCY_LIMIT`（429，可重试）。 |
| **`steer` 越权尝试** | 非当前 Turn 发起人且非管理员提交 `inboxMode: 'steer'` 时，内核拒绝插队（降级为 `followup` 或抛出 `PERM_DENIED`，按配置策略裁决），并记录安全审计日志。 |
| **LLM 瞬态错误（429 / 502 / 503 / 断流）** | 在进入任何不可逆工具执行前发生流式断流，记录 `assistant.attempt`（`surface = 'ephemeral'`），按指数退避（带抖动与 `Retry-After` 头感知）重试最多 `llmTransientMaxRetries` 次；若 `signal.aborted` 立即中止不重试。 |
| **Provider 热更/下线** | 某 L6 Provider 插件卸载时，`ctx.llm` 从注册表移除对应模型；正在运行的流收到卸载派生信号优雅收敛为 `aborted`，新请求抛出 `AGENT_LLM_UPSTREAM_ERROR`。 |
| **`AbortSignal` 不可被吞** | 在 `agent/pre-step`、`llm/stream`、`agent/turn-stopping` 每个 `waterfall` 的入口与出口强制执行 `signal.throwIfAborted()`，任何中间件均不得吞掉取消异常。 |

---

## 七、关键测试验收场景

1. **10 态 `TurnPhase` 完整闭环单测（无平台 Headless）**：仅加载 `kernel` + `database`（SQLite 内存库）+ `agent` + Mock `LlmProvider`，不安装 `protocol` 与 `runtime`，完整跑通 `processing_input → awaiting_model → streaming → scheduling_tools → executing_tools → aggregating_results → completed` 及 `aborted` / `error` 收敛路径，校验事件序列 `seq` 连续无空洞。
2. **Durable Inbox 重启不丢消息**：在 Turn 运行于 `executing_tools` 阶段时入队 1 条 `steer`（发起人）与 1 条 `followup`，随后模拟进程崩溃重启；验证恢复后未核销的 Inbox 条目被准确重放，且普通非发起人用户的 `steer` 被安全拦截。
3. **流内提前工具准入与顺序提交**：Mock LLM 依次流式输出只读工具 A（耗时 200ms）、只读工具 B（耗时 50ms）、写工具 C；验证 A/B 在流未结束时即并发启动，写工具 C 等流结束后独占执行，且最终写入 `agent_events` 的 `tool.result` 严格为 `A → B → C` 顺序。
4. **流断流 `assistant.attempt` 隔离验证**：Mock LLM 输出半截文本后抛出网络重置，第二次重试成功；验证 `agent_events` 中保留了 `assistant.attempt`（`surface = 'ephemeral'`），而 `deriveMessages()` 投影给模型的消息中完全不含半成品残片。
5. **超窗 Reactive Compact + `rapid-refill` 断路器**：构造持续返回 `AGENT_LLM_CONTEXT_OVERFLOW` 的 Mock Provider；验证首次超窗触发压缩并重试成功；当压缩释放率 < 15% 或超次时，断路器精准跳闸收敛至 `error`，不发生死循环。
6. **自动续写（`finishReason === 'length'`）**：Mock Provider 第一次返回 `length` 截断文本、第二次返回 `stop` 剩余文本；验证自动无缝衔接并受 `maxAutoContinuations` 限制。
7. **`TokenMeter` 重放感知精度与四桶互斥**：模拟 Anthropic（含 `cacheRead`/`cacheWrite`）与 OpenAI（含 `reasoning`）两类 usage 帧，验证四桶数值互不重复叠加，且发生 `surface = 'replace'` 压缩后估算锚点正确重置。

---

## 八、设计权衡与常见误区

### 设计权衡
- **为什么选择 10 态 `TurnPhase` 显式状态机，而不是 `while (true)` 递归函数？**
  简单的 `while (true)` 循环在面对流内提前执行、异步跨端审批挂起（可能挂起几分钟甚至跨越进程重启）、中途 `steer` 插队与 WebUI 实时状态展示时会迅速变成一团布尔标志地狱。显式 10 态 `TurnPhase`（7 运行相位 + 3 终态）把每个可暂停/可观测的边界具象化，WebUI 只需读当前相位就能准确渲染“思考中 / 等你批准 / 执行工具中 / 已完成 / 已中止 / 异常”。
- **为什么 `LlmProvider` 只要求实现 `stream()` 而不拆分 `complete()`？**
  避免每个模型适配器写两套重复的请求组装、鉴权、错误映射和用量解析代码；`ctx.llm.complete()` 直接消费 `stream()` 聚合成块即可，同时所有中间件只需拦截 `llm/stream` 一个瀑布点。

### 常见误区
- **误区 1：把 `followup` / `steer` 存在内存数组里图省事** → 只要触发 L1 重载或 L2 重启，用户刚发的消息就凭空蒸发。必须严格先落 `agent_events` 再驱动调度。
- **误区 2：把流内提前工具的结果“谁先完谁先写 `agent_events`”** → 会导致日志里工具调用顺序与模型声明顺序错位，触发部分严格模型协议（如 Anthropic）报错。必须按模型顺序集中提交。
- **误区 3：在 `agent/turn-stopping` 里捕获 `AbortError` 并返回 `continue`** → 违反取消铁律，会导致用户点“停止生成”后 Agent 死活停不下来。

---

**关联文档**：
- 下一篇：[432 · 事件溯源会话日志、崩溃恢复、三级压缩与四维记忆](./432-session-log-and-memory.md)
- 工具管道：[433 · 五闸工具管道、异步审批经纪与可选 OS 沙箱](./433-tools-security-and-sandbox.md)
- 事件与管线约定：[21-events-and-pipeline.md](../../20-conventions/21-events-and-pipeline.md)
- 数据库表结构：[30-database-schema.md](../../30-data/30-database-schema.md)
