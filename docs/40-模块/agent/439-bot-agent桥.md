# 439 · bot↔agent 桥

> **一句话**：桥是前台转接员——把群聊里的一句话翻译成 agent 的一次输入，把 agent 边想边吐的字流翻译回一条条聊天消息，并在群里处理"谁批准""怎么打断""多人同时说"这些只有聊天才有的麻烦。
> **大白话**：像公司的前台：访客说话（聊天消息）由她记成工单递给里屋的工程师（agent），工程师边干边报进度，她负责把话整理成客户能看懂的版本发回去；工程师要动保险柜得客户点头，她负责把签字单递过去、把"不行"带回来。

---

## 1. 一句话职责

在 **runtime 的聊天会话**与 **agent 的 agent 会话**之间做双向映射，并承担流式回传、审批交互、取消与多用户并发策略。**它是一个插件，不是管线的一部分**。

| 它做 | 它不做 |
|---|---|
| 聊天会话 ↔ agent 会话的绑定与隔离 | 不修改消息管线（[420](../runtime/420-消息管线.md)） |
| 消息 → `followup` / `steer` 的映射 | 不做模型调用（[431](431-模型适配.md)） |
| 流式增量 → 分段发送 + 节流 | 不做工具执行（[433](433-工具管道.md)） |
| 审批的聊天化（回复 yes/no 或按钮） | 不做平台协议（[411](../protocol/411-适配器契约.md)） |
| `/stop` 取消、`/new` 重置 | 不做持久化（[432](432-会话日志.md)） |
| 附件 → `attachment` 的转译 | 不做记忆（[437](437-记忆与压缩.md)） |

**"桥是插件"这条边界为什么重要**：如果桥写进管线，任何"我不想让 agent 参与"的部署都得改框架；做成插件，`disabled: true` 就是一个纯聊天机器人。这也让"agent 能不能进群"变成一个配置问题，而不是代码问题。

---

## 2. 架构位置与依赖

```
L3 runtime                     L4 agent
┌──────────────────┐          ┌──────────────────┐
│ 420 消息管线      │          │ 430 循环          │
│ 421 会话          │          │ 432 日志          │
│ 423 指令          │          │ 433 工具          │
└────────┬─────────┘          └────────▲─────────┘
         │  middleware 监听                │ followup/steer
         │  session 对象                   │ agent/assistant-stream
         ▼                                │ agent/turn-stopping
    ┌────────────────────────────────────┴──┐
    │ 439 bot↔agent 桥（ctx.bridge，插件）    │
    │  ├── BindingStore（chatKey → agentId） │
    │  ├── InputMapper（消息 → AgentInput）  │
    │  ├── OutputPump（流 → 分段消息）        │
    │  ├── ApprovalRelay（审批 ↔ 聊天回复）   │
    │  └── CommandGate（/stop /new /resume） │
    └───────────────────────────────────────┘
                 │ session.send()
                 ▼
          421 会话（Encoder → 平台）
```

- 包：`plugins/bot-agent-bridge`（`@elysia-ai/plugin-bot-agent-bridge`）。
- 依赖：`@elysia-ai/elysia`（peer，公开 API）。**不 import `packages/agent` 内部**，只用 `ctx.agents` 等公开服务。
- `runtime` 与 `agent` 互不 import；桥是唯一同时看见两边的代码，且它只依赖两边的**公开服务**。

---

## 3. 对外 API

### 3.1 服务

```ts
export interface BridgeService {
  /** 当前聊天键绑定的 agent（不唤醒） */
  resolve(chatKey: ChatKey): AgentHandle | undefined

  /** 显式绑定：把一个聊天会话接到一个 agent 会话 */
  bind(chatKey: ChatKey, options: BindOptions): Promise<AgentHandle>

  /** 解绑（不销毁 agent；agent 可在别处继续跑） */
  unbind(chatKey: ChatKey): Promise<void>

  /** 向聊天会话回传一条消息（供工具/插件主动推送） */
  push(chatKey: ChatKey, content: OutgoingContent, options?: PushOptions): Promise<void>

  /** 当前绑定的策略快照（调试用） */
  describe(chatKey: ChatKey): BindingDescription | undefined

  /** 列出绑定（WebUI 管理页） */
  list(filter?: { platform?: string; channelId?: string }): BindingDescription[]
}

export interface ChatKey {
  readonly platform: string
  readonly channelId: string     // 逻辑频道 id（channels.id）
  /** 上下文隔离的维度：见 §4.1 */
  readonly scope: string
}

export interface BindOptions {
  readonly profile?: string
  readonly sessionId?: string        // 指定则 resume，不指定则 create
  readonly title?: string
  readonly isolation?: IsolationMode // 'channel' | 'user' | 'thread'
  readonly metadata?: Record<string, JsonValue>
}

export type IsolationMode = 'channel' | 'user' | 'thread'

export interface PushOptions {
  /** 是否作为 agent 可见的上下文（默认 false：只给人看） */
  readonly mirrorToAgent?: boolean
  /** 是否合并到上一条未完成的分段消息 */
  readonly coalesce?: boolean
}

export interface BindingDescription {
  readonly chatKey: ChatKey
  readonly agentId: string
  readonly sessionId: string
  readonly profile: string
  readonly isolation: IsolationMode
  readonly createdAt: number
  readonly lastActivityAt: number
  readonly pendingApprovals: number
}
```

### 3.2 映射类型

```ts
/** 一条聊天消息如何变成 agent 输入 */
export interface MappedInput {
  readonly input: AgentInput
  readonly delivery: 'followup' | 'steer' | 'inject'
  readonly reason: 'addressed' | 'reply-to-bot' | 'in-thread' | 'ambient' | 'command'
}

/** agent 的一段输出如何变成聊天消息 */
export interface OutgoingContent {
  readonly elements: readonly Element[]
  readonly kind: 'stream' | 'final' | 'notice' | 'error'
}

/** 审批在聊天里的呈现 */
export interface ChatApprovalCard {
  readonly approvalId: string
  readonly summary: string
  readonly detail: string
  readonly actions: readonly { id: 'approve' | 'deny'; label: string; style: 'primary' | 'danger' }[]
  /** 纯文本回退（平台不支持按钮时） */
  readonly textFallback: string
}
```

---

## 4. 数据结构

### 4.1 绑定的三维

```
ChatKey = (platform, channelId, scope)

scope 由 isolation 决定：
  'channel' → scope = ''                       整个频道一个 agent
  'user'    → scope = userId                   每人一个 agent（群聊里各自私聊）
  'thread'  → scope = threadId ?? rootMessageId  每个话题一个 agent
```

| isolation | 适用 | 上下文隔离 | 代价 |
|---|---|---|---|
| `channel`（默认） | 客服群、协作群 | 群里所有人共享一段上下文 | 多人会互相干扰，需 @ 规则 |
| `user` | 工具型 bot、私聊为主 | 每个人独立上下文 | 群聊里无法协作，且会话数 = 用户数 |
| `thread` | 论坛式、话题群 | 每话题独立 | 依赖平台提供 thread id，部分平台没有 |

**群聊的默认答案是 `channel` + `@ 规则`**：因为"多个人在同一个群里讨论同一件事"才是群聊的常态，按用户切分会把协作切断。

### 4.2 绑定表（内存 + 持久）

```ts
interface Binding {
  chatKey: ChatKey
  agentId: string
  sessionId: string
  profile: string
  isolation: IsolationMode
  createdAt: number
  lastActivityAt: number
  /** 正在等待的审批：approvalId → callId */
  pendingApprovals: Map<string, string>
  /** 输出泵状态 */
  pump: { buffer: string; lastFlushAt: number; lastMessageId?: string; seq: number }
}
```

**持久化**：绑定关系存在 `agent_sessions.metadata`（`{ bridge: { platform, channelId, scope } }`），进程重启后按 metadata 反查恢复。不新建表——一条 JSON 字段足够，且天然随会话级联删除。

### 4.3 输入映射规则表

| 聊天中的情况 | 映射为 | delivery | 说明 |
|---|---|---|---|
| 私聊里任意消息 | `user-message` | `followup` | 私聊默认都是对 bot 说的 |
| 群里 @bot | `user-message` | `followup` | 去掉 @ 元素，保留其余 |
| 群里回复 bot 的消息 | `user-message` | `followup` | 引用链带上下文摘要 |
| 群里命中指令前缀（`/ask`） | `user-message` | `followup` | 前缀被剥离 |
| 群里未被 @ 但频道是 `dedicated` | `user-message` | `followup` | 专用于 agent 的频道 |
| 群里未被 @ 的普通闲聊 | — | 不投递 | 只记录到 `message_archive`（若启用） |
| agent 正在跑，用户又发一条 | `user-message` | `steer` | 见 §5.2 的判定 |
| 工具/子代理要追加上下文 | `tool-context` | `inject` | 不唤醒 |
| `/stop` | — | 不走 agent | 直接 `abort()` |
| `/new` | — | 不走 agent | 解绑 + 新建绑定 |
| 审批待决时回 `yes` / `no` | — | 不走 agent | 走 `ApprovalRelay` |

### 4.4 附件映射

| 聊天内容 | agent 侧 | 备注 |
|---|---|---|
| 图片 | `{ type:'image', attachmentId, mediaType }` | 先落 `data/attachments/<id>`，再引用 id |
| 文件 | `{ type:'file', attachmentId, name, mediaType }` | 同上；超限大小拒收并回话 |
| 语音 | 有转录服务 → 转文本 + 附原文件引用 | 无转录服务 → 回"暂不支持语音" |
| 表情/贴纸 | 文本占位 `[sticker: xxx]` | 不传二进制 |
| 引用消息 | 前置于文本的 `<quote>` 段落（≤500 字符） | 保留"在回应什么"的信息 |

**为什么附件先落盘再引用**：模型历史里不能塞 base64（日志体积爆炸 + provider 各自限制不同）。落盘后只传 `attachmentId`，由 [431](431-模型适配.md) 在请求时按 provider 能力决定"内联还是走 Files API"。

---

## 5. 生命周期

### 5.1 一条消息进入的完整迁移

```
platform event
 │
 ▼
420 管线：入口判定（ignore / selfMessage / ownership）
 │
 ├─ 过滤器筛选（filter 表达式）
 ├─ 中间件队列
 │    └─ 桥的中间件（order: 500，在指令之后）
 │         ├─ 分类（addressed? reply-to-bot? command?）
 │         ├─ 未命中 → 不处理，交给后续中间件/结束
 │         └─ 命中 → 进入下面
 ▼
InputMapper.map(session)
 ├─ 剥离 @ 与指令前缀
 ├─ 引用消息 → quote 段
 ├─ 附件 → attachmentId
 ├─ 构造 AgentInput
 ▼
BindingStore.resolve(chatKey)
 ├─ 有绑定 → 复用
 └─ 无绑定 → bind()（create 或 resume）
 ▼
delivery 判定（§5.2）
 ├─ followup → agent.followup(input)
 ├─ steer    → agent.steer(input)
 └─ inject   → agent.inject(input)
 ▼
（可选）立即发一条"收到，处理中"的轻提示（typing 指示）
 ▼
返回：管线认为消息已处理（不再有其它回复）
```

**桥的中间件必须"返回值即终结"**：命中后返回非空，阻止其他中间件再回复同一条消息。否则会出现"agent 回一段 + 指令插件回一段"的双回复。

### 5.2 `followup` vs `steer` 的判定

```
agent.phase === 'idle'                       → followup
agent.phase === 'running' 且 当前 step 已发请求 → steer   （塞进下一步）
agent.phase === 'running' 且 当前 step 在等工具  → steer
agent.phase === 'maintenance'                → followup（排队，不唤醒）
队列已满                                     → 回"还在处理上一条"
```

**为什么 running 时用 `steer` 而不是 `followup`**：`followup` 会开一个新 turn，而当前 turn 可能正要给出答案——用户看到的是"答了一半 + 又开一段"。`steer` 把新消息塞进最近的步边界，模型在下一步就能看到，输出连贯。

**例外**：用户明确要"另起一个话题"（如 `/new` 后立刻发消息）→ 新会话，天然是 `followup`。

### 5.3 输出泵（流式回传）

```
agent/assistant-stream{frame}
 │
 ▼
OutputPump.consume(frame)
 ├─ 只取 text-delta（reasoning 不发给聊天）
 ├─ 累积到 buffer
 ├─ 触发发送的三种条件（满足任一）：
 │    ① 遇到段落边界（\n\n）
 │    ② 距上次发送 ≥ flushIntervalMs（默认 1200ms）
 │    ③ buffer ≥ maxChunkChars（默认 800）
 ├─ 发送策略：
 │    ① 首条：新建消息
 │    ② 后续：若平台支持编辑 → 编辑同一条；否则发新消息
 └─ 结束（finish）→ 用 final 内容替换/补齐，末尾附 token 用量（可配）
```

| 平台能力 | 策略 |
|---|---|
| 支持编辑消息 | 一条消息反复编辑（体验最好，聊天记录干净） |
| 不支持编辑 | 分条发送，按段落切（避免碎片化） |
| 有打字指示 | 每 5s 续一次 typing |
| 有长度上限 | 超过则分条，且**在句子边界切**（不切断代码块） |

**节流的取舍**：太小（<500ms）会触发平台限流；太大（>3s）用户觉得卡。1200ms 是经验值，可按平台配置。

### 5.4 审批在聊天里完成

```
433 工具管道 pre-execute 返回 ask
 ▼
438 审批经纪创建 approval（写 approvals 表）
 ├─ 无审批客户端 → 直接 deny（fail-closed）
 └─ 桥注册的 ApprovalChannel（name='chat'）被调用
      ├─ 找到 chatKey（从 session.metadata 反查）
      ├─ 渲染卡片：
      │    有按钮 → [批准] [拒绝]
      │    无按钮 → "回复 yes 批准 / no 拒绝（60s 内有效）"
      ├─ 发到聊天
      └─ 挂起 Promise（带超时，默认 approvalTimeoutMs）
 ▼
用户回复
 ├─ "yes"/"y"/"同意"/"批准"（或点按钮）→ resolve('approved')
 ├─ "no"/"n"/"不行"/"拒绝"          → resolve('denied')
 ├─ 其他消息                          → **不消耗审批**，照常走 agent
 └─ 超时                              → resolve('expired') → 视为拒绝
```

**"其他消息不消耗审批"是关键**：群里有人问"这是啥"不应该被当成"拒绝"。审批只认明确的 yes/no 或按钮点击。

**多人场景**：谁能批准？按权限判定——`authority >= approvalMinAuthority`（默认 3）或在 `permissions` 里有 `approval:grant` 的用户。其他人的 yes/no 回复被忽略并回一句"你没有审批权限"。

桥注册的通道实现（对齐 [438](438-审批与沙箱.md) §3.2 的 `ApprovalChannel`）：

```ts
const chatChannel: ApprovalChannel = {
  name: 'chat',
  priority: 20,
  available: () => bridge.hasBoundChannels(),
  async present(record) {
    const chatKey = resolveChatKey(record.sessionId)      // 从 agent_sessions.metadata 反查
    if (!chatKey) return
    await bridge.push(chatKey, renderApprovalCard(record), { mirrorToAgent: false })
  },
  dismiss(id) {
    // 编辑原消息，去掉按钮；失败则忽略（用户可能已删除）
    void bridge.editApprovalCard(id, { dismissed: true }).catch(() => {})
  },
}
```

**审批的裁决入口只有一处**：`ctx.approval.resolve(id, decision, by, note)`。桥不直接操作 `approvals` 表，也不直接放开工具——它只负责"把卡片送出去"和"把人的答复翻译成一次 `resolve` 调用"。

### 5.5 取消（`/stop`）

```
/stop
 ├─ 解析目标：当前 chatKey 绑定的 agent
 ├─ 无绑定 → 回"当前没有正在进行的任务"
 ├─ agent.abort({kind:'user-cancel', by: userId})
 ├─ 等待 turn 结束（最多 cancelGraceMs = 5000）
 ├─ 回一条"已停止"（附已完成的工具数量，便于用户判断）
 └─ 若 5s 内没停 → 回"正在停止（有工具在执行，不会强行中断）"
```

**不硬杀**：进程内的工具只能等它安静。桥能做的是"不再往下走 + 告诉用户实情"，而不是假装立刻停了。

### 5.6 多用户并发策略

以 `isolation: 'channel'` 为例：

```
群 A 三个用户同时说话
 ├─ 用户1 的消息 → followup（turn 1 开始）
 ├─ 用户2 的消息（turn 1 进行中）→ steer
 ├─ 用户3 的消息（turn 1 进行中）→ steer
 └─ turn 1 结束 → 队列里的 followup 开 turn 2
```

| 策略 | 行为 | 适用 |
|---|---|---|
| `serial`（默认） | 同一 agent 串行处理；`running` 时的输入转 `steer` | 大多数群 |
| `per-user` | 每个用户一个 agent（等价 `isolation:'user'`） | 工单式客服 |
| `reject-busy` | `running` 时新消息直接回"请稍候" | 防刷屏 |

配置 `bridge.concurrency`。默认 `serial` 是因为"三个人同时说话，模型能看到全部三句"通常比"三个 agent 各答一句"更有用。

---

## 6. 配置项

```jsonc
{
  "bridge": {
    "enabled": true,
    "profiles": {
      "assistant": {
        "profile": "assistant",
        "isolation": "channel",
        "channels": { "allow": [], "deny": [] }
      }
    },
    "trigger": {
      "direct": true,
      "mention": true,
      "replyToBot": true,
      "dedicatedChannels": [],
      "prefix": "/ask",
      "ambient": false
    },
    "output": {
      "stream": true,
      "flushIntervalMs": 1200,
      "maxChunkChars": 800,
      "editMessages": true,
      "showUsage": false,
      "markdown": "auto",
      "typing": true
    },
    "approval": {
      "enabled": true,
      "timeoutMs": 120000,
      "minAuthority": 3,
      "yesWords": ["yes", "y", "同意", "批准", "允许"],
      "noWords": ["no", "n", "不行", "拒绝", "不允许"]
    },
    "concurrency": "serial",
    "commands": { "stop": true, "new": true, "resume": true, "status": true },
    "cancelGraceMs": 5000,
    "maxAttachmentBytes": 20971520,
    "replyQuoteChars": 500,
    "cooldownMs": 0
  }
}
```

| 键 | 默认 | reloadLevel | 说明 |
|---|---|---|---|
| `bridge.enabled` | `true` | L1 | 关掉 = 纯聊天机器人 |
| `profiles.<name>.isolation` | `channel` | L1 | 改了会导致已有绑定失效（需 `/new`） |
| `trigger.mention` | `true` | L0 | 群里必须 @ 才响应 |
| `trigger.prefix` | `/ask` | L0 | 免 @ 的指令前缀 |
| `trigger.ambient` | `false` | L0 | 群里所有消息都投递（谨慎开启） |
| `output.stream` | `true` | L0 | 关掉则只在结束时发一条 |
| `output.segmentIntervalMs` | `1200` | L0 | |
| `output.maxChunkChars` | `800` | L0 | |
| `output.editMessages` | `true` | L0 | 平台不支持时自动降级 |
| `output.markdown` | `auto` | L0 | `auto` \| `plain` \| `html`；按平台能力降级 |
| `approval.timeoutMs` | `120000` | L0 | 超时视为拒绝 |
| `approval.minAuthority` | `3` | L0 | 谁能批准 |
| `concurrency` | `serial` | L0 | `serial` \| `per-user` \| `reject-busy` |
| `cancelGraceMs` | `5000` | L0 | |
| `maxAttachmentBytes` | `20971520` | L0 | 20MB |
| `cooldownMs` | `0` | L0 | 防止刷屏的每用户冷却 |

---

## 7. 事件与扩展点

| 事件 | 模式 | 载荷 | 用途 |
|---|---|---|---|
| `bridge/bound` | `emit` | `BindingDescription` | UI、日志 |
| `bridge/unbound` | `emit` | `{ chatKey, reason }` | |
| `bridge/input-mapped` | `emit` | `{ chatKey, delivery, reason }` | 调试"为什么没反应" |
| `bridge/ignored` | `emit` | `{ chatKey, reason }` | 调试"为什么被忽略" |
| `bridge/output-flushed` | `emit` | `{ chatKey, chars, edited }` | 观测节流效果 |
| `bridge/approval-relayed` | `emit` | `{ approvalId, chatKey, presented }` | |
| `bridge/approval-answered` | `emit` | `{ approvalId, decision, by }` | 审计来源 |

**扩展点**：

- 新平台的特殊渲染（Discord 的 embed、飞书的卡片）→ 实现 `OutgoingRenderer` 并注册。
- 新的输入分类规则 → 监听 `bridge/input-mapped` 之前用中间件介入，或实现 `InputClassifier`。
- 新的审批呈现方式（WebUI 弹窗）→ 实现 `ApprovalChannel` 并 `ctx.approval.registerChannel()`（桥只是其中一个通道，`priority: 20`，见 [438](438-审批与沙箱.md) §3.2）。

```ts
export interface OutgoingRenderer {
  readonly platform: string
  render(content: OutgoingContent, ctx: RenderContext): Promise<RenderResult>
}
```

---

## 8. 错误处理与降级

| 场景 | 行为 | 用户可见 |
|---|---|---|
| agent 创建失败（profile 不存在） | 语料化错误 + 日志 | "配置有误，请联系管理员" |
| 模型调用失败（重试耗尽） | 错误消息 | "模型暂时不可用，请稍后再试" |
| 上下文超窗且压缩失败 | 错误消息 | "对话太长了，发送 `/new` 开新会话" |
| 输出超平台长度 | 按句子边界切分 | 多条消息 |
| 平台限流 | 指数退避重发；失败则合并剩余内容一次发 | 可能延迟 |
| 编辑消息失败（消息被删/超时） | 降级为发新消息 | 多一条 |
| 附件过大 | 拒收并回话 | "文件超过 20MB" |
| 审批时无人有权限 | 视为拒绝，附"无人可批准" | 工具返回拒绝原因 |
| 审批超时 | 视为拒绝 | "审批超时" |
| `/stop` 5s 内未停 | 提示"工具仍在执行" | 如实告知 |
| 桥自身异常（渲染/发送） | 捕获并记 `error`，**不影响 agent 继续跑** | 可能静默少一条消息 |
| 机器人被踢出群 | 解绑 + 记日志 | — |

**"桥失败不影响 agent"**：发送失败是传输问题，agent 的工作不该因此中止。桥的所有发送路径都有独立 try/catch。

---

## 9. 与其他模块的边界

| 模块 | 边界 |
|---|---|
| [420 消息管线](../runtime/420-消息管线.md) | 桥注册一个中间件；**不修改管线本身**，不新增管线阶段 |
| [421 会话](../runtime/421-会话.md) | 桥用 `session.send()` 发送；不直接调 Encoder 或平台 API |
| [423 指令](../runtime/423-指令.md) | `/stop` `/new` 是普通指令（`ctx.commands.define`），不是硬编码 |
| [425 过滤器](../runtime/425-过滤器.md) | "哪些频道启用 agent" 用 filter 表达式，不用桥自己的白名单（白名单只是便捷写法） |
| [430 循环](430-agent循环.md) | 桥只调 `followup/steer/inject/abort`；不碰 turn 内部 |
| [432 日志](432-会话日志.md) | 桥把 `chatKey` 写进 `agent_sessions.metadata`；不直接写日志事件 |
| [438 审批与沙箱](438-审批与沙箱.md) | 桥注册一个 `ApprovalChannel`（`chat`）；裁决调用 `ctx.approval.resolve()`，最终裁决权在审批服务 |
| [410 协议模型](../protocol/410-协议模型.md) | 桥产出 `Element[]`，编码由 Encoder 负责 |
| [442 前端](../webui/442-前端.md) | WebUI 也能看到同一批 agent；桥与 WebUI 是两个并列的"客户端" |

---

## 10. 测试要点

| 用例 | 做法 | 断言 |
|---|---|---|
| 私聊直通 | 私聊发一句 | `followup` 一次，`turn/start` 一条 |
| 群里未 @ | 群里发一句 | 不投递，`bridge/ignored{reason:'not-addressed'}` |
| 群里 @ | @bot 说一句 | 投递，且消息里不含 @ 元素 |
| 回复 bot | 引用 bot 消息回复 | 投递，quote 段存在 |
| running 时输入 | 第一条触发 turn，第二条在流中到达 | 第二条为 `steer`，出现在下一步请求 |
| 流式分段 | 假模型吐 3000 字符 | 发送次数 ≥ 2，每条 ≤ `maxChunkChars` |
| 编辑降级 | 平台不支持编辑 | 发新消息，不报错 |
| 审批 yes | 卡片发出后回 "yes" | `approval/decided{approved}`，工具执行 |
| 审批闲聊 | 卡片发出后回 "这是啥" | 审批仍 pending；消息照常走 agent |
| 审批他人 | 低权限用户回 yes | 被忽略，回"无权限" |
| 审批超时 | 不回复 | `expired`，工具返回拒绝 |
| `/stop` | turn 进行中点 | `abort` 被调用，`turn/end{aborted}` |
| `/new` | 绑定存在时 | 旧解绑、新 agent 创建、`turn` 从 1 开始 |
| 附件 | 发 5MB 图 | 落盘 + `image` 块 + 模型能"看到" |
| 超大附件 | 发 30MB 文件 | 拒收，回话，不投递 |
| 重启恢复 | 重启后同群再发消息 | 复用原 sessionId（从 metadata 反查） |
| 多人并发 | 三人 100ms 内各发一句 | 一个 turn 内全部可见（`serial` 策略） |
| markdown 降级 | 平台不支持 markdown | 代码块转为缩进/纯文本，链接保留 |

---

## 11. 反模式 / 禁止事项

1. ❌ **把桥写进管线**。必须是插件，可 `disabled`。
2. ❌ **桥直接调平台 API 发消息**。必须经 `session.send()`，否则绕过 Encoder 与统一错误处理。
3. ❌ **`running` 时用 `followup`**。会让 agent 在两个 turn 里各答一半。
4. ❌ **把 reasoning/思考过程发给聊天**。用户只需要结果；且可能泄露内部提示词。
5. ❌ **无节流地逐 token 发消息**。会触发限流并被用户视为刷屏。
6. ❌ **把任何回复都当审批答复**。只认显式 yes/no 与按钮。
7. ❌ **`/stop` 直接 kill 进程内工具**。只能 `abort` 并等安静。
8. ❌ **在群里默认 `ambient: true`**。会让 bot 对每句闲聊都插话。
9. ❌ **把 base64 附件塞进模型历史**。必须落盘 + 引用 id。
10. ❌ **桥自己维护一套"哪些频道启用"**。用 filter 表达式，那是唯一的放行名单。
11. ❌ **让桥承担权限判定**。审批人资格由权限系统判，桥只做呈现。
12. ❌ **一个 chatKey 绑多个 agent**。需要多 agent 请用不同 isolation scope 或多频道。

---

## 12. 未决事项

1. **群聊里"多个 agent 共存"**。两个候选：
   - A. **一个 chatKey 一个 agent**（当前设计，简单）；
   - B. **同一群内按 @ 的对象路由到不同 agent**（体验好，但需要桥维护"agent 名 → 绑定"的映射，且消息归属判定复杂）。
   倾向 A 先行；B 作为"多 bot 同群"场景的后续扩展（那时其实是多个 bot 实例，各自一个 chatKey）。

2. **流式输出的"回滚"**。模型偶尔会输出一段废话再自我纠正。两个候选：
   - A. **已经发出去的就发了**（简单，但用户会看到自我纠正的尴尬）；
   - B. **延迟一个段落再发**（多 1 段延迟，但能丢掉明显废弃的内容）。
   倾向 B 作为可配项（`output.commitDelayParagraphs: 1`），默认 0（即时）。

3. **审批的"部分批准"**。当前是二元 yes/no。两个候选：
   - A. **保持二元**（简单、可审计）；
   - B. **允许用户修改参数后批准**（"把路径改成 /tmp 再执行"，体验好但引入"批准的和执行的不一致"风险）。
   倾向 A。B 需要"批准即生成新调用"的严密设计，风险大于收益。

4. **`resume` 的语义**。`/resume` 是恢复上一次会话还是列出历史会话供选择？两个候选：
   - A. **`/resume` 恢复最近一个，`/resume <id>` 指定**（简单）；
   - B. **`/resume` 弹列表**（需要平台支持交互组件，多数不支持）。
   倾向 A + WebUI 里做列表。

5. **跨平台同一用户的会话合并**。当前 `chatKey` 含 platform，Telegram 与 Discord 的同一个人是两个会话。要不要按 `users.id` 合并？倾向不合并——聊天上下文强依赖"在哪说的"，跨平台合并会让模型混淆。
