# 430 · Agent 循环

> **一句话**：agent 循环是"一轮活怎么干完"的调度器——收件箱收活、开回合计账、每步问模型、有工具就去执行、没工具就收工。
> **大白话**：像一个后厨的传菜口：单子（输入）先插到票夹（inbox）上，厨师（模型）做一道菜报一次（step），需要配菜就喊一嗓子（tool-call），配菜回来接着做，直到这道工序没有下料动作了才把整桌（turn）端出去。

---

## 1. 一句话职责

把"一个 agent 从被唤醒到停下来"这件事拆成可观察、可中断、可恢复的 **turn → step** 两层级，并保证每一步的输入都来自会话日志、每一步的输出都先落日志再对外可见。

| 它做 | 它不做 |
|---|---|
| 维护 `idle / running / maintenance` 三相位状态机 | 不做模型调用（那是 [431-模型适配](431-模型适配.md)） |
| 管理双队列 inbox（`next-turn` / `next-step`） | 不做日志存储与投影（那是 [432-会话日志](432-会话日志.md)） |
| 决定每一步用哪些工具、何时执行 | 不做工具的闸门判定（那是 [433-工具管道](433-工具管道.md)） |
| 组装请求并驱动 `ctx.llm.stream()` | 不做压缩与记忆（那是 [437-记忆与压缩](437-记忆与压缩.md)） |
| 在终止时给出确定的 `TurnEndReason` | 不直接发消息到平台（那是 [439-bot-agent桥](439-bot-agent桥.md)） |
| 提供中止、超时、崩溃恢复后的闭合语义 | 不负责进程/守护（那是 [452-守护进程](../ops/452-守护进程.md)） |

**核心不变量**：一个 turn 内，`turn/start` 与 `turn/end` 必须成对；一个 step 内，`step/start` 与 `step/end` 必须成对；一个 `tool/call` 必须有配对的 `tool/result`。这三条由本模块保证，违反就是 bug 而不是"容错场景"。

---

## 2. 架构位置与依赖

### 2.1 位置

```
L4 能力层
┌──────────────────────────────────────────────────────┐
│ 439 bot↔agent 桥（把聊天消息变成 followup/steer）      │
│        │                                              │
│        ▼                                              │
│ 430 agent 循环（本页）  ctx.agents / ctx.agentLoop     │
│   ├── 432 ctx.sessions   日志（唯一真相源）            │
│   ├── 431 ctx.llm        流式模型调用                  │
│   ├── 433 ctx.tools      工具解析与执行                │
│   ├── 437 ctx.compaction 压缩                          │
│   └── 434 ctx.subagents  子代理（派生新 agent）        │
└──────────────────────────────────────────────────────┘
```

依赖方向严格向下：循环 import 日志/模型/工具，日志不 import 循环。循环是"编排者"，其余是被编排者。

### 2.2 包与文件

```
packages/agent/
├── src/
│   ├── index.ts            # 导出 apply、AgentService 契约、类型
│   ├── config.ts           # agent 段 schema
│   ├── service.ts          # ctx.agents（登记表 + 工厂门面）
│   ├── internal/
│   │   ├── loop.ts         # AgentLoopService 实现（ctx.agentLoop）
│   │   ├── driver.ts       # wakeDriver / kick 循环
│   │   ├── inbox.ts        # 双队列 + inbox 投影定义
│   │   ├── phase.ts        # 相位状态机
│   │   ├── turn.ts         # 一次 turn 的主函数
│   │   ├── step.ts         # 一次 step 的主函数
│   │   └── repair.ts       # 崩溃/中止时的合成闭合事件
└── tests/
```

### 2.3 inject

```ts
export class AgentLoop extends Service {
  static inject = ['agents', 'sessions', 'llm', 'tools', 'compaction'] as const
  static Config = AgentConfig
}
```

`TokenUsage` / `Message` / `ContentBlock` / `ModelSelection` 的定义在 [431-模型适配](431-模型适配.md) §3——本页只消费，不重复定义。`ContentBlock` 与 `Message` 也用于 [432](432-会话日志.md) 的事件载荷，三页共用同一份类型来源。

`systemPrompt` 是可选依赖：没有它时用 `agent.profiles.<name>.systemPrompt.text` 的裸文本，行为退化但可用。这正是 `ctx.get('systemPrompt')` 的唯一合法场景（见 [01-设计理念](../../00-总纲/01-设计理念.md) 原则二）。

---

## 3. 对外 API

### 3.1 基础类型

```ts
/** 品牌化的 agent 标识，与 agent session id 一一对应 */
export type AgentId = string & { readonly __brand: 'AgentId' }

/** 双队列目标；名字同时是日志里的队列名 */
export type InboxTarget = 'next-turn' | 'next-step'

export type AgentPhase = 'idle' | 'running' | 'maintenance'

/** turn 的终止原因；写进 turn/end 事件，也会经 RPC 暴露给 WebUI */
export type TurnEndReason =
  | 'completed'      // 模型不再要工具
  | 'aborted'        // 被 abort（用户 / 父代理 / fiber 卸载）
  | 'blocked'        // agent/pre-step 被插件 reject
  | 'error'          // 不可恢复错误
  | 'max-tokens'     // 输出被截断且粘性
  | 'interrupted'    // 崩溃恢复时补记

export interface TurnOutcome {
  readonly turn: number
  readonly reason: TurnEndReason
  /** 本回合最后一条 assistant 文本，便于桥直接发送 */
  readonly finalText?: string
  readonly usage: TokenUsage
  readonly error?: ElysiaError
}

/** 一条人/系统产生、准备交给模型的用户侧消息（`Message` 的窄化形态） */
export interface UserMessage {
  readonly role: 'user'
  readonly content: readonly ContentBlock[]
  readonly source?: MessageSource
}

/** 四种输入统一成一种载荷；kind 决定它在日志里的来源标记 */
export interface AgentInput {
  readonly kind: 'user-message' | 'injected-context' | 'tool-context' | 'system-notice'
  readonly message: UserMessage
  /** 谁塞的：'bridge' | 'user' | 'subagent:<id>' | 'system' */
  readonly origin?: string
}
```

### 3.2 `ctx.agents`（登记表 + 工厂门面）

```ts
export interface AgentService {
  /** 创建并启动一个新 agent；等价于 create + 自动 wake */
  create(options: CreateAgentOptions): Promise<AgentHandle>

  /** 从磁盘上的会话日志恢复；会先拿写锁，再做崩溃修复 */
  resume(sessionId: string, options?: ResumeAgentOptions): Promise<AgentHandle>

  /** 同步查询活体登记表；找不到返回 undefined */
  get(id: AgentId): AgentHandle | undefined

  /** 列出当前进程内所有活体 agent */
  list(filter?: { kind?: AgentKind; parentId?: AgentId }): AgentHandle[]

  /** 由 AgentLoop 在 [Service.init] 里调用；返回的 Disposable 撤销工厂 */
  setFactory(factory: AgentFactory): Disposable

  /** 发起者归因：在 fn 内创建的 agent 会记下 parentId 与 origin */
  withInitiator<T>(initiator: AgentRef, fn: () => Promise<T>): Promise<T>
}

export interface AgentFactory {
  create(options: CreateAgentOptions): Promise<AgentHandle>
  resume(sessionId: string, options?: ResumeAgentOptions): Promise<AgentHandle>
}

export interface AgentHandle {
  readonly id: AgentId
  readonly sessionId: string
  readonly phase: AgentPhase
  /** 中断信号：abort 时触发，工具与模型调用都必须尊重 */
  readonly signal: AbortSignal

  /** 底层原语：塞消息 + 是否唤醒 */
  send(input: AgentInput, target: InboxTarget, wakeup: boolean): Promise<void>

  /** 排队下一回合并唤醒（人说话用这个） */
  followup(message: UserMessage | AgentInput): Promise<void>

  /** 转向：塞进最近的步边界，不打断正在进行的请求 */
  steer(message: UserMessage | AgentInput): Promise<void>

  /** 只注入上下文，不唤醒；agent 空闲时静默躺在队列里 */
  inject(message: UserMessage | AgentInput): Promise<void>

  /** 中止当前 turn；reason 进 turn/end */
  abort(reason: AbortReason): Promise<void>

  /** 等待当前 turn 结束（没在跑则立即返回） */
  whenIdle(): Promise<TurnOutcome | undefined>
}

export interface CreateAgentOptions {
  readonly profile?: string
  readonly sessionId?: string          // 指定则复用该 id（声明式 agent 用）
  readonly title?: string
  readonly kind?: AgentKind
  readonly parentId?: AgentId
  readonly model?: ModelSelection
  readonly tools?: { allow?: readonly string[]; deny?: readonly string[] }
  readonly metadata?: Readonly<Record<string, JsonValue>>
  /** 创建后是否立即按队列唤醒 */
  readonly wake?: boolean
}

export interface ResumeAgentOptions {
  readonly profile?: string
  /** 只读恢复：不跑 turn、不拿写锁 */
  readonly readOnly?: boolean
  /** 恢复后补跑残留 turn */
  readonly continueInterrupted?: boolean
}

export type AgentKind = 'root' | 'subagent' | 'fork' | 'workflow'

/** 轻量引用：只带身份，不带能力（用于归因与事件载荷） */
export interface AgentRef {
  readonly id: AgentId
  readonly sessionId: string
  readonly kind: AgentKind
}

export type AbortReason =
  | { kind: 'user-cancel'; by?: string }
  | { kind: 'parent'; agentId: AgentId }
  | { kind: 'timeout'; ms: number }
  | { kind: 'unload' }
  | { kind: 'error'; error: ElysiaError }
```

### 3.3 `ctx.agentLoop`（唯一的具体循环）

```ts
export interface AgentLoopService extends AgentFactory {
  /** 跑完一个 turn；由驱动器调用，插件一般不要直接调 */
  run(agent: AgentHandle, options?: RunOptions): Promise<TurnOutcome>

  /** 注册一个"回合前"钩子的语法糖（等价于监听 agent/pre-step） */
  beforeStep(fn: PreStepHook): Disposable

  /** 当前配置下估算一次请求的 token 数（供压缩器与桥共同使用） */
  estimate(sessionId: string): Promise<number>
}

export interface RunOptions {
  /** 只跑指定步数，测试用 */
  maxSteps?: number
  /** 覆盖本次 turn 的模型选择 */
  model?: ModelSelection
}
```

**为什么分两个服务**：`ctx.agents` 是"名册"，任何插件都能查；`ctx.agentLoop` 是"发动机"，可被整体替换（例如换成 PTC 优先的循环）。二者通过 `setFactory` 解耦，卸载循环插件时名册自动失去工厂，创建请求快速失败而不是半死不活。

---

## 4. 数据结构

### 4.1 相位

| 相位 | 含义 | 允许进入的操作 | 谁触发进入 |
|---|---|---|---|
| `idle` | 没有 run 在跑，inbox 可能非空 | `send/followup/steer/inject`、`resume` | 驱动器发现队列空；`abort` 后收尾 |
| `running` | 有 turn 在执行 | 只允许 `steer/inject/abort` | `wakeDriver()` |
| `maintenance` | 不跑模型的维护任务（恢复、迁移、压缩收尾） | 只允许查询；`send` 排队不唤醒 | `resume()`、日志世代迁移 |

相位是**进程内状态**，不落日志——它不是"历史"，是"此刻"。崩溃重启后一律从 `maintenance`（恢复）→ `idle`。

### 4.2 inbox

```ts
interface InboxState {
  nextTurn: AgentInput[]   // 每条 → 新开一个 turn
  nextStep: AgentInput[]   // 每条 → 塞进下一个 step 的请求
}
```

- 两个队列都是**日志事件**（`inbox/spliced`），由 inbox 投影折叠还原。进程崩了队列不丢。
- `claim(target, turn)` 是"出队并记一笔"的原子动作：先 append `inbox/spliced{op:'claim'}`，再返回条目。
- 队列元素带 `turn` 归属：`next-step` 里属于旧 turn 的条目在新 turn 开始时被提升为 `next-turn`（避免"上一轮的催促"打断新一轮的第一句）。

### 4.3 turn / step 编号

- `turn` 从 1 开始单调递增，与 `agent_sessions.turn_count` 同源（turn/end 时 +1）。
- `step` 在每个 turn 内从 1 开始。日志里的 `{turn, step}` 二元组是全局定位键，`agent_tool_calls` 表用它建索引。

---

## 5. 生命周期

### 5.1 相位迁移

```
          create/resume           队列非空（wakeup=true）
  [*] ──────────────► idle ──────────────────────────────► running
                       ▲                                     │
                       │  队列空 & turn 正常结束              │ turn 结束且队列非空
                       └─────────────────────────────────────┤
                                                             │
                       ┌── abort / error ──► running ─────────┘
                       │
  resume / 世代迁移 ──► maintenance ──完成──► idle
```

| 起点 | 触发 | 进入 | 做什么 |
|---|---|---|---|
| `[*]` | `create()` | `idle` | 建 session 头、登记名册、不唤醒 |
| `[*]` | `resume()` | `maintenance` | 拿写锁 → 读日志 → 补闭合事件 → 注册投影 |
| `maintenance` | 修复完成 | `idle` | 发 `agent/status` |
| `idle` | `followup()` 且 `wakeup=true` | `running` | 起 `kick()` 异步循环 |
| `running` | turn 返回且队列非空 | `running` | 换新 `AbortController` 再跑一 turn |
| `running` | turn 返回且队列空 | `idle` | 清 signal，发 `agent/status` |

### 5.2 一次 turn 的完整时序

```
调用方              AgentHandle        SessionLog          ctx.tools    ctx.llm      插件
  │                    │                   │                  │            │           │
  │ followup(msg) ────►│                   │                  │            │           │
  │                    │ append inbox/spliced                  │            │           │
  │                    │ phase=running ───►│                  │            │           │
  │                    │ ═════════ turn N 开始 ═══════════════│            │           │
  │                    │ append turn/start │                  │            │           │
  │                    │                   │                  │            │           │
  │                    │ ── preStep ──────►│                  │            │           │
  │                    │ inbox.claim(next-turn|next-step)      │            │           │
  │                    │ model.resolve ────────────────────────┼───────────►│           │
  │                    │ tools.resolve ───────────────────────►│            │           │
  │                    │ 组装 system 提示词（可选服务）         │            │           │
  │                    │ waterfall agent/pre-step ─────────────┼────────────┼──────────►│
  │                    │   ◄── { action: 'enter'|'reject' }    │            │           │
  │                    │                   │                  │            │           │
  │                    │ append step/start │                  │            │           │
  │                    │ deriveMessages() ◄┤（只读日志）       │            │           │
  │                    │ append request/header（首帧或变化时）  │            │           │
  │                    │ llm.stream(req) ──┼──────────────────┼───────────►│           │
  │                    │  ◄── StreamChunk ─┼──────────────────┼────────────┤           │
  │                    │ 逐块：① 持久流 ② 组装 ③ emit agent/assistant-stream        │
  │                    │ append assistant/message（先落日志再通知 UI）            │           │
  │                    │                   │                  │            │           │
  │                    │ 有 tool-call？──否──► step/end ──► 收工判定            │           │
  │                    │      │是          │                  │            │           │
  │                    │      ▼            │                  │            │           │
  │                    │ tools.execute ────┼─────────────────►│            │           │
  │                    │   （五闸管道；结果先落 tool/result 再返回）           │           │
  │                    │ additionalContexts 回灌 inbox[next-step]            │           │
  │                    │ append step/end   │                  │            │           │
  │                    │                   │                  │            │           │
  │                    │ ── 收工判定 ──────┤                  │            │           │
  │                    │ serial agent/turn-stopping ───────────┼────────────┼──────────►│
  │                    │   ◄── 插件可 steer 续命（队列非空则再来一步）        │           │
  │                    │ append turn/end{reason}               │            │           │
  │                    │ inbox 非空？→ 下一个 turn；否则 idle  │            │           │
```

### 5.3 终止条件（顺序敏感）

按判定顺序，先命中先用：

| # | 条件 | 结果 reason | 备注 |
|---|---|---|---|
| 1 | `signal.aborted`（任何 tick 检查点） | `aborted` | 用 `AbortReason` 细分 |
| 2 | 模型回复无 `tool-call` 块 | `completed` | 最常见 |
| 3 | 某工具结果带 `concludesTurn: true` | `completed` | 例如 `submit_result` |
| 4 | 流以 `max-tokens` 结束 | `max-tokens`，**粘性** | 本 turn 内后续即使看似 completed 也不降级；触发一次"续写"请求也仍记 `max-tokens` |
| 5 | `agent/pre-step` 返回 `reject` | `blocked` | 附 `reason` 文本，模型看不到 |
| 6 | 未捕获异常 / 适配器不可重试错误 | `error` | 先补 `tool/result` 再落 `step/end` |
| 7 | 超时（`stepTimeoutMs` / `turnTimeoutMs`） | `aborted{timeout}` | 先 `abort` 再走 1 的路径 |
| 8 | 步数超 `maxStepsPerTurn` | `error{code:'TURN_STEP_LIMIT'}` | 防死循环，不是 `aborted` |

**粘性 max-tokens 的理由**：截断意味着"这一轮上下文已经满了"，后续步骤大概率继续被截断；如果第一次记 `max-tokens`、第二次记 `completed`，上层（桥、统计、压缩器）会误判这一轮完整，进而把半截话当成结论。

### 5.4 中止

```
abort(reason)
 ├─ 若 phase !== 'running' → 只记 kv 里的"下次创建即中止"，立即返回
 └─ 若 running
      ├─ controller.abort(reason)
      ├─ 等当前 step 到达安静点（模型流关闭 / 工具体 quiescence）
      ├─ 未派发的 tool-call 补合成 tool/result{code:'TOOL_ABORTED_BEFORE_DISPATCH'}
      ├─ 已派发的补 tool/result{code:'TOOL_ABORTED'}（不假装成功）
      ├─ append step/end + turn/end{aborted}
      └─ phase = idle（队列保持，供下次唤醒）
```

**取消不能杀进程内的代码**：工具体的 Promise 只能等它自然结束，所以 `abort` 是"不再往下走"，不是"立刻停手"。这一条决定了工具必须有超时（见 [433-工具管道](433-工具管道.md) §8）。

### 5.5 声明式 agent（配置驱动）

`agent.instances` 里每一项在 `AgentLoop` 的 `[Service.init]` 阶段被启动或恢复：

```
读取 agent.profiles[name] → 合并 agent.instances[i] 的覆盖项
  → session: "new"      → create()
  → session: "fixed:<id>" → 存在则 resume()，不存在则 create(指定 id)
```

声明式 agent 的身份（id）在配置里**钉死**，这样配置 overlay 换模型时不会丢会话——否则每次启动都变成一个新会话，记忆与日志全断。

---

## 6. 配置项

```jsonc
{
  "agent": {
    "maxStepsPerTurn": 64,          // 单回合最大步数，防死循环
    "maxConcurrentTurns": 4,        // 进程内同时跑的 turn 数上限
    "turnTimeoutMs": 600000,        // 10 分钟
    "stepTimeoutMs": 180000,        // 3 分钟，单次模型请求
    "maxTokensPerTurn": 200000,     // 单回合累计 token 预算（含工具结果）
    "toolResultBudget": 8000,       // 单个工具结果进模型的 token 上限
    "streamIdleTimeoutMs": 60000,   // 流式响应空闲看门狗
    "queueDepth": 8,                // 每个队列最大长度，超出拒绝
    "profiles": {
      "assistant": {
        "model": "anthropic/claude-sonnet",
        "systemPrompt": { "text": "你是一个乐于助人的助手。", "sections": [] },
        "tools": { "allow": ["*"], "deny": [] },
        "sandbox": "workspace-write",
        "skills": { "enabled": true },
        "memory": { "recall": true, "extraction": true }
      }
    },
    "instances": [
      {
        "id": "assistant",
        "profile": "assistant",
        "session": "fixed:assistant",
        "enabled": true
      }
    ]
  }
}
```

| 键 | 默认 | reloadLevel | 说明 |
|---|---|---|---|
| `maxStepsPerTurn` | `64` | L0 | 改大只影响下一个 turn |
| `maxConcurrentTurns` | `4` | L1 | 信号量在服务构造时建立 |
| `turnTimeoutMs` | `600000` | L0 | |
| `stepTimeoutMs` | `180000` | L0 | 传进 `AbortSignal.timeout` |
| `maxTokensPerTurn` | `200000` | L0 | 与 [437](437-记忆与压缩.md) 的压缩阈值联动 |
| `toolResultBudget` | `8000` | L0 | 透传给 [433](433-工具管道.md) |
| `streamIdleTimeoutMs` | `60000` | L0 | 适配器层看门狗 |
| `queueDepth` | `8` | L0 | 超出 `INBOX_FULL` |
| `profiles.*.model` | 无（必填） | L1 | 换模型要重建 agent |
| `instances` | `[]` | L1 | 增删实例 = fiber 级 plugin/unplugin |

**配置纪律**：`profiles` 里不许出现密钥。API key 走 `data/credentials.json`（见 [431-模型适配](431-模型适配.md) §6.4）。

---

## 7. 事件与扩展点

| 事件 | 派发方式 | 载荷 | 用途 |
|---|---|---|---|
| `agent/created` | `emit` | `{ agentId, sessionId, kind, parentId? }` | WebUI 建卡片、日志归因 |
| `agent/status` | `emit` | `{ agentId, phase }` | 状态灯 |
| `agent/disposed` | `emit` | `{ agentId, reason }` | 资源回收观测 |
| `agent/pre-step` | `waterfall` | `{ agent, turn, step, messages, toolSet }` → `PreStepDecision` | 插件可 `enter` / 改写消息 / `reject` |
| `agent/turn-stopping` | `serial` | `{ agent, turn, inbox }` | 唯一能在收工前"续命"的钩子 |
| `agent/assistant-stream` | `emit` | `{ agent, turn, step, frame }` | UI 直播（瞬态，不落日志） |
| `agent/request-error` | `waterfall` | `{ agent, error }` → `{ kind:'retry' } \| { kind:'fail' }` | 同一步重发 |
| `llm/stream` | `waterfall` | 冻结的 `LlmRequest` | 重试/路由/回放（见 [431](431-模型适配.md)） |

```ts
export type PreStepDecision =
  | { action: 'enter'; messages?: UserMessage[] }
  | { action: 'reject'; reason: string }

export interface PreStepHook {
  (context: {
    agent: AgentRef
    turn: number
    step: number
    messages: readonly Message[]
    toolSet: ResolvedToolSet
  }): PreStepDecision | void | Promise<PreStepDecision | void>
}
```

**扩展点的取舍**：

- 想在请求里塞内容 → 只能 `inject()` 或 `agent/pre-step` 改写；两条路都会落日志，符合"模型可见即记录"。
- 想阻止某次执行 → `agent/pre-step` 的 `reject`（整回合）或工具 guard（单次调用）。不要用 `throw`，`throw` 会变成 `error` 并污染统计。
- 想在收工时追问 → `agent/turn-stopping` 里 `steer()`。这是唯一被允许的"续命"手段。

---

## 8. 错误处理与降级

| 场景 | 行为 | 用户可见性 |
|---|---|---|
| 模型适配器 5xx / 429 | 交给 [431](431-模型适配.md) 重试；耗尽后 `agent/request-error` 可再给一次机会 | 桥可发"模型繁忙，重试中" |
| 模型上下文超窗 | 触发 reactive 压缩后**重开当前 step**；断路器跳闸则 `error{CONTEXT_EXHAUSTED}` | 发一条"上下文过长"提示 |
| 工具抛错 / 被 guard 拒绝 | 转成 `tool/result{isError:true}`，**回合继续**，让模型自己决定重试还是换路 | 不打扰用户 |
| step 内未捕获异常 | `repair` 补未落结果 → `step/end` → `turn/end{error}` | 桥发降级文案 |
| 崩溃后恢复 | 合成 `tool/result{code:'TOOL_OUTCOME_UNKNOWN'}` + `turn/end{interrupted}` | 无感知，模型下次会先验证再重试 |
| inbox 溢出 | `send` 抛 `INBOX_FULL`，不静默丢弃 | 桥回"上一条还在处理" |
| 配置的 profile 不存在 | 启动期 `elysia doctor` 报错；运行期创建失败并 `error` | 启动失败 |

**降级原则**：可恢复的（工具错误、超窗）降级成"模型能看到的信息"；不可恢复的（配置错、日志写不进去）立刻大声失败。绝不允许"静默跳过"。

---

## 9. 与其他模块的边界

| 模块 | 边界 | 越界的样子（禁止） |
|---|---|---|
| [432 会话日志](432-会话日志.md) | 循环只调 `append()` 与 `deriveMessages()`；不知道 JSONL 与数据库 | 循环自己拼 `messages[]` 发请求 |
| [431 模型适配](431-模型适配.md) | 循环给 `LlmRequest`，收回 `StreamChunk`；不做 provider 分支 | 循环里写 `if (provider === 'anthropic')` |
| [433 工具管道](433-工具管道.md) | 循环只做 `resolve` + `execute`；不做权限判定 | 循环里判 `capabilities.needsApproval` |
| [437 记忆与压缩](437-记忆与压缩.md) | 压缩是 step 前的独立阶段，循环只调 `maybeCompact()` | 循环里做摘要、删消息 |
| [434 子代理](434-子代理.md) | 子代理是另一个 agent；父代理通过工具调用它 | 循环里 `new` 一个 agent 内部跑 |
| [439 桥](439-bot-agent桥.md) | 桥把聊天变成 `followup/steer`，把 `assistant-stream` 变成分段消息 | 循环直接调 `session.send()` |
| [420 消息管线](../runtime/420-消息管线.md) | 完全不知道对方存在；桥是唯一的连接点 | `runtime` import `agent` |

---

## 10. 测试要点

| 用例 | 断言 |
|---|---|
| 单 turn 无工具 | 日志序列恰为 `turn/start, step/start, ..., assistant/message, step/end, turn/end{completed}` |
| 单 turn 一次工具 | `tool/call` 与 `tool/result` 成对，`seq` 连续，结果按模型顺序提交 |
| 两 turn 连跑 | `followup` 两次 → `turn` 从 1 递增到 2，inbox 清空后 `phase === 'idle'` |
| `steer` 在流中途 | 当前 step 不受影响；下一 step 的请求里含该消息 |
| `inject` 在空闲时 | 不唤醒；下次 `followup` 时消息出现在同一请求 |
| 中止 | `turn/end{aborted}`；每个已发 `tool/call` 都有配对的失败 `tool/result` |
| 崩溃恢复 | 人为截断 JSONL 尾部，`resume()` 后日志平衡，`turn/end{interrupted}` 一条 |
| `max-tokens` 粘性 | 第一步 max-tokens、第二步 completed → 最终 `max-tokens` |
| 并发上限 | 第 `maxConcurrentTurns+1` 个 agent 的 `run` 排队而非并行 |
| 声明式实例 | 重启后 `session: fixed:<id>` 复用同一 session id |
| 队列溢出 | 第 `queueDepth+1` 次 `send` 抛 `INBOX_FULL` |

**测试工具**：使用录制回放适配器（[431](431-模型适配.md) §7），断言基于日志序列而不是"最终文本"，因为文本会随模型漂移。

---

## 11. 反模式 / 禁止事项

1. ❌ **在内存里拼 `messages[]` 发请求**。请求必须 `deriveMessages(log)`，否则日志失去审计价值。
2. ❌ **绕过 `inbox` 直接调 `run()`**。会破坏"输入也是一条日志"的恢复保证。
3. ❌ **在 `agent/turn-stopping` 里同步阻塞**（做网络请求、等用户回话）。它只该 `steer` 一条消息。
4. ❌ **在循环里判权限、判沙箱、判审批**。这些属于工具管道，放这里会导致"命令行能跑、聊天不能跑"的两套语义。
5. ❌ **`abort` 时直接丢弃未完成的工具调用不落日志**。悬空的 `tool/call` 会让下一次请求被 provider 拒绝。
6. ❌ **把 `phase` 写进日志**。相位是易失状态，写进去会制造无意义的事件噪音。
7. ❌ **一个进程内跑两个 `AgentLoop` 服务实例**。工厂是单例，重复注册会让 `setFactory` 互相覆盖。
8. ❌ **用 `setInterval` 驱动 turn**。必须由输入唤起（`wakeDriver`），轮询会让空闲 agent 也烧 token。
9. ❌ **在 `apply` 里 await 一个长期 turn**。会让 fiber 卡在 LOADING，阻塞依赖者。

---

## 12. 未决事项

1. **`maxConcurrentTurns` 的公平性**：当前是简单信号量（先到先得）。两个候选：
   - A. **按 agent 的优先级 + 老化**（等得越久权重越高），实现约 80 行，能防"一个高频群饿死其他群"；
   - B. **按 CPU/token 预算配额**，更精确但需要 [428 调度](../runtime/428-调度.md) 提供统一计量。
   倾向 A，等真实多群压测数据再定。

2. **`agent/pre-step` 的改写权限边界**：当前允许改写本轮新增消息。两个候选：
   - A. **只允许追加，不允许改写历史**（安全，但"纠正上一句"的插件要自己 inject）；
   - B. **允许改写最近一个 turn 内的消息**（灵活，但会让日志与请求出现分叉，需要"改写也落日志"的额外事件）。
   倾向 A，因为 B 破坏"请求是日志的纯函数"。

3. **跨进程 `resume` 的语义**：当前同一 session 只允许一个写者（写锁）。两个候选：
   - A. **第二个写者直接失败**（简单、安全）；
   - B. **只读跟随 + 提示"该会话在别处运行中"**（体验好，需要日志的增量订阅）。
   倾向 A，B 留给 WebUI 只读查看场景单独实现。

4. **`maxTokensPerTurn` 与压缩的职责划分**：是循环在超预算时中止，还是压缩器在超阈值时介入？当前设计为"压缩器先介入，循环仅做最终兜底"。若实测发现压缩来不及，再考虑把预算检查前移到每步之前作为硬门。
