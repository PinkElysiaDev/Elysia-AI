# 432 · 事件溯源会话日志、崩溃保守恢复、三级压缩与四维分层记忆

> **模块定位**：`@elysia-ai/agent` 的记忆与持久化引擎，守住 **`Model-visible means logged`** 硬不变量，提供不丢记录的 Append-Only 关系表日志、教学式崩溃恢复、三级渐进式上下文压缩（含大输出 Spill）以及跨平台共享且严格防串台的四维长期记忆。

---

## 一、一句话职责与通俗类比

**一句话职责**：以关系表 `agent_events` 为唯一事件源（支持无损 `.jsonl` 归档导出），通过纯函数 `deriveMessages(events)` 严格投影模型上下文；在进程异常重启时执行保守教学式恢复；在上下文膨胀时运行三级压缩 + 大对象 Spill；并通过 `AgentMemoryStore` SPI 对接 `Elysia-Plugins` 中的 `@elysia-ai/plugin-memory`（`memory__entries` / `memory__extraction_cursors`），实现四维命名空间严格隔离的长期记忆（Recall / Extraction / Dream）。

**通俗类比**：
可以把这一整套机制想象成**一位严谨律所合伙人的工作档案体系**：
- **`agent_events` + `Model-visible means logged`** 就是**只增不改的法庭速记簿**：律所规定“律师上庭说的每一份证据，都必须先编号登在速记簿里；没登簿的私下小纸条绝不能带上法庭”。这样出了任何争议，按页码重放速记簿就能 100% 复现当时脑子里的全部信息。
- **保守教学式崩溃恢复** 就像**停电后交班留字条**：昨晚发函发到一半停电，不知道快递到底寄没寄出去。第二天交班系统不会自作主张替你重寄（怕寄两份惹大祸），而是留一张明确纸条 `TOOL_OUTCOME_UNKNOWN`：“昨晚这步中断了，结果未知，请你先打电话核实对方收没收到，再决定要不要重发。”
- **三级压缩 + Spill** 就像**桌案整理三板斧**：先顺手把占地方的 500 页厚附件塞进隔壁储藏室（`data/spills/`）桌上只留索引号，再把旧案卷折成一页精华摘要（`surface = 'replace'`）盖在旧页上——旧页绝不撕毁，要查随时翻；万一桌案突然爆满，立刻紧急整理腾地方。
- **四维长期记忆** 就像**四本分开上锁的笔记本**：公司常识本（`global`）、某项目群规本（`guild`）、某频道备忘本（`channel`）、客户私人档案本（`user`）。同一个客户在微信和邮件里找你，私人档案互通；但你在私聊里记下的客户隐私，**绝对禁止**翻开念给大群里的人听！

---

## 二、包归属、服务键与依赖边界

| 维度 | 权威约定 |
|---|---|
| **所属核心包** | `@elysia-ai/agent`（L3 层） |
| **所属服务键** | 挂载在 `ctx.agent` 内部子模块（`session/store.ts`、`session/projection.ts`、`session/recovery.ts`、`memory/compaction.ts`、`memory/service.ts`） |
| **强依赖** | `ctx.db`（读写 `agent_sessions`、`agent_events`）、`ctx.config`、`ctx.llm`（仅 `autoCompact` / `reactiveCompact` 摘要阶段按需调用）；长期记忆插件 `@elysia-ai/plugin-memory` 可选经 `attachMemoryProvider()` 挂载 |
| **禁止依赖（红线 4）** | 严禁依赖 `@elysia-ai/protocol`、`@elysia-ai/runtime`、`@elysia-ai/bot-agent`。四维记忆中的 `guild` / `channel` / `user` 命名空间 ID 均由调用方以标准规范字符串传入，内核只执行强校验与严格隔离策略。 |
| **写入属主表与目录** | 独占写入 `agent_sessions`、`agent_events` 表与 `data/spills/`、`data/exports/` 归档文件（见 [四分存储模型](../../30-data/31-storage-and-migrations.md)）；长期记忆表 `memory__entries` / `memory__extraction_cursors` 由 `Elysia-Plugins/@elysia-ai/plugin-memory`（`ctx.memory`）独占写入（见 `Elysia-Plugins/docs/61-plugin-memory.md`） |

---

## 三、核心概念与工作机制

### 3.1 硬不变量：`Model-visible means logged` 与纯函数投影

在许多传统 Bot 架构中，开发者习惯在发给 LLM 前临时把几条内存数组 `messages.push(...)` 拼进去，结果一旦出现幻觉或事故，翻遍数据库也复现不了模型当时到底看到了什么。

Elysia-AI 强制执行硬不变量 **`Model-visible means logged`**：
1. **单向投影**：发给 `ctx.llm.stream()` 的全部对话历史（`messages`），**必须且只能**由纯函数 `deriveMessages(events)` 从 `agent_events` 表已提交事件投影生成，严禁任何绕过事件表的隐藏拼接；
2. **写入前单遍校验与深冻结**：每条事件落盘前，执行单遍 Zod 结构校验、JSON 序列化检查（禁止 `undefined` 键、循环引用、`NaN`/`Infinity`、超长裸大对象），并对内存事件对象执行 `deepFreeze` 后再入库与广播 `agent/event-appended`；
3. **`surface` 唯一可见性判定与前向兼容**：`agent_events` 仅通过 `surface`（`'append' | 'replace' | 'ephemeral'`）区分模型可见性与审计事件（已移除冗余 `ignorable` 列）。当新版本引入新的审计/观测事件类型时统一标记 `surface = 'ephemeral'`，旧版本回放器或 `deriveMessages()` 会自动跳过；仅 `surface = 'append'` 与最新 `surface = 'replace'` 锚点进入模型上下文，保证数据前向兼容。
4. **无损流式 `.jsonl` 归档导出**：按 `(session_id, seq)` 游标分批读取（每次 500 条，恒定低内存），流式写出首行 `_meta` 头 + 逐行合法 JSON 到 `data/exports/<yyyy-mm>/<session_id>.jsonl(.gz)`，支持离线 Eval 回放、审计与跨实例迁移。

```mermaid
flowchart TB
    W["TurnMachine / Recovery / Compaction"] -->|"1. Zod 单遍校验 + deepFreeze"| APP["EventAppender\n(Per-Session 串行写锁)"]
    APP -->|"2. 原子事务: INSERT agent_events\n+ UPDATE agent_sessions.last_seq"| DB[("agent_events\n(SQLite WAL / PG)")]
    APP -->|"3. emit agent/event-appended"| BUS["StreamHub / WebUI"]

    DB -->|"4. 定位最新 surface='replace' 锚点\n+ 扫描后续 surface='append' 行"| PROJ["纯函数 deriveMessages(events)"]
    PROJ -->|"唯一合法模型输入"| LLM["ctx.llm.stream()"]

    DB -.->|"按 seq 游标分批流式导出"| JSONL["data/exports/.../*.jsonl.gz"]
```

### 3.2 保守教学式崩溃恢复（Crash Recovery）

如果进程在执行 Turn 中途遭遇 `SIGKILL`、断电或 OOM 崩溃，数据库里可能留下两类半残状态：
- `agent_sessions.status` 仍停留在 `'running'` 或 `'waiting_approval'`；
- 存在某个 `tool.call`（逻辑 `tool/call`）尚未配对对应的 `tool.result`（逻辑 `tool/result`）。

**核心不变量**：在 `deriveMessages(events)` 产出的合法对话序列中，**每一个 `tool.call` 必须紧跟唯一对应的 `tool.result`**（否则 Anthropic / OpenAI 等严格协议会直接报 `400 Invalid Request` 导致该会话永久瘫痪）。

启动恢复器（`SessionRecovery`）在服务启动阶段扫描所有处于 `'running'` / `'waiting_approval'` 的会话，执行**保守教学式恢复**：
1. **悬空审批单检查**：若关联 `agent_approvals` 仍为 `pending` 且未过期，保持等待并重新挂回审批监听；若已超时则原子标为 `'expired'` 并追加拒绝结果。
2. **悬空 `tool.call` 补全**：若工具已开始执行但进程中途崩溃（无法确认外部副作用是否发生，例如“发送邮件”或“执行转账/删文件”），**绝不自动重试**！而是合成一条状态为错误的 `tool.result`：
   - 错误码固定为 **`TOOL_OUTCOME_UNKNOWN`**；
   - 教学式正文模板明确告知模型：
     > `[SYSTEM RECOVERY: TOOL_OUTCOME_UNKNOWN] 进程在执行工具 <toolName>（callId=<id>）期间发生意外中断。该外部操作可能已经成功、部分执行或尚未执行。请不要盲目重试具有副作用的操作；请先使用只读工具核实外部真实状态，或向用户说明情况后再决定下一步。`
3. **中断 Turn 收口**：追加一条 `turn.aborted`（`reason: 'process_crash_recovery'`）并将 `agent_sessions.status` 复位为 `'idle'`，随后检查是否存在未核销的 `inbox.enqueued` 按需重新调度。

### 3.3 三级上下文压缩 + 大对象 Spill

上下文管理遵循**“先零成本裁剪 → 再温和摘要遮蔽 → 最后超窗自愈兜底”**的三级防线：

| 级别 | 名称 | 触发时机 | 是否调 LLM | 具体动作与数据留存 |
|---|---|---|---|---|
| **L0（前置防爆）** | **输出预算与 Spill** | G5 `tools/post-execute` 落盘前 | 否 | 单次工具输出超过 `spillThresholdBytes`（默认 **16 KiB**）时，原文不可变落盘至 `data/spills/<yyyy-mm>/<spill_id>.txt`，`agent_events.payload_json` 仅存截断预览 + `{ id, relPath, byteSize, sha256 }` 定位符，模型可按需用分段读取工具按偏移量查阅。 |
| **L1（微压缩）** | **`microcompact`** | 每次 `agent/pre-step` 投影前（无条件轻量运行） | **否（零 Token 开销）** | 仅在本次内存投影视图中，把早于最近 `keepRecentToolResults`（默认 `4`）步的大体积历史工具结果替换为紧凑占位符（`[已折叠历史工具输出：read_file, 12.4 KiB, spillId=...]`），**不改写数据库也不发新事件**。 |
| **L2（自动摘要）** | **`autoCompact`** | `TokenMeter` 预测水位超过 `contextWindow * autoCompactRatio`（默认 `75%`） | 是 | 选取保留窗口之前的旧事件段（切分边界严格避开拆散 `tool.call` 与 `tool.result` 配对），调用摘要模型生成结构化工作状态摘要（目标、已确认事实、未完成事项、关键文件/ID），以 **`type = 'compaction.applied'`、`surface = 'replace'`** 追加落盘。原始历史行 **100% 保留**，下次 `deriveMessages` 从最新 `surface = 'replace'` 锚点起读。 |
| **L3（事后自愈）** | **`reactiveCompact`** | 意外命中 `AGENT_LLM_CONTEXT_OVERFLOW` 错误 | 是 | 缩小保留尾部窗口（更激进折叠），强制执行一次压缩并重放；受 **`rapid-refill` 断路器**保护（单 Turn 最多 `2` 次，净释放比例低于 `15%` 立即停机报错）。 |

> **切分边界铁律**：无论是 `autoCompact` 还是 `reactiveCompact`，计算 `replacesThroughSeq` 时必须向前或向后对齐到**完整的 Turn/Step 边界**，绝对禁止把一条 `tool.call` 留在压缩区而把它的 `tool.result` 留在活跃区（或反之）。

### 3.4 四维分层长期记忆（`AgentMemoryStore` SPI + `memory__entries` Recall / Extraction / Dream）

长期记忆独立于单次会话的 `agent_events`，由官方插件 `@elysia-ai/plugin-memory`（`Elysia-Plugins/docs/61-plugin-memory.md`）存储在 `memory__entries` 与 `memory__extraction_cursors` 表中，并通过 `ctx.agent.attachMemoryProvider()` 注入核心 Agent 回合，围绕**四维严格隔离的命名空间**运转：

```mermaid
flowchart LR
    subgraph NS["四维命名空间 (严格单向可读边界)"]
        G["global:*\n系统级常识/机器人设定"]
        GU["guild:{platform}:{guildId}\n群组/服务器级规矩与黑话"]
        CH["channel:{platform}:{channelId}\n具体频道/子话题上下文"]
        U["user:{internalUserId}\n跨平台统一自然人记忆"]
    end

    subgraph CTX["不同对话场景允许召回的集合"]
        DM["私聊会话 (DM)\n✅ global + user"]
        GRP["群聊会话 (Group)\n✅ global + guild + channel\n⚠️ user 仅限显式公开偏好\n❌ 严禁注入私聊产生/标记私密的 user 记忆"]
    end

    G --> DM
    U --> DM
    G --> GRP
    GU --> GRP
    CH --> GRP
```

**跨平台互通与隐私防泄露铁律**：
- **跨平台共享个人记忆**：`namespace_type = 'user'` 时，`namespace_id` 一律使用 `ctx.identity` 归并后的**跨平台内部 `users.id`**（而非某个平台的 QQ 号或 Telegram UID）。因此同一自然人在 Telegram 与飞书私聊 Bot 时，无缝共享同一份个人记忆！
- **群聊零隐私泄露铁律**：
  1. 记忆提取器（Extraction）在私聊会话中写入 `user:<uid>` 记忆时，`memory__entries` 直接通过一等结构化列 `visibility`（`'private' | 'public'`，默认 Fail-Closed `'private'`；已彻底移除早期正文前缀编解码 Hack）标识私密级别，任何 `visibility = 'private'` 的个人记忆**绝不允许在群聊会话中被 Recall 召回**；
  2. 默认配置下，群聊场景的 Recall 策略仅组合读取 `global`（`GLOBAL_NAMESPACE_ID = '*'`）+ `guild` + `channel`（并可选仅读取明确标记 `visibility = 'public'` 的用户公开称呼/语言习惯），彻底杜绝“把用户在私聊吐露的秘密当众说给 500 人大群听”的灾难性事故！

**记忆运转三件套（Recall → Extraction → Dream）**：
1. **`Recall`（每轮检索注入）**：挂载于 `agent/pre-step` 瀑布。按当前会话作用域解析允许的命名空间集合，按 `confidence`、近度（`updated_at` / `last_recalled_at`）与关键词/标签相关性检索 Top-K 记忆（受 `recallTokenBudget` 预算约束，默认 1500 Token），格式化为受信任边界清晰标注的 `<memory-context>` 块注入系统提示，并异步刷新命中条目的 `last_recalled_at`。
2. **`Extraction`（回合后合并异步提取）**：监听 `agent/turn-end`。不阻塞用户收到回复！对同一会话在短窗口内连续完成的多个 Turn 做**合并去抖（Coalescing）**，维护每个会话的**提取游标（`lastExtractedSeq`）**防止重复提炼同一段对话。仅抽取高价值的稳定事实、偏好与规则（过滤寒暄与一次性噪音），按来源场景严格路由到对应 `namespace_type` 落库。
3. **`Dream`（周期整理与精炼）**：注册在定时维护周期（每日低峰期或单命名空间条目数超过 `dreamTriggerCount`，默认 `100` 条）。异步执行三项保养：
   - **合并去重与冲突消解**：将同一主题多条碎片记忆合为一条高置信度陈述，用新事实覆写过时旧事实；
   - **相对日期绝对化**：把“明天上午开会”“下周五发版”结合 `created_at` 规范化为绝对 ISO 日期（如 `2026-12-09`），防止半年后读到“明天”闹笑话；
   - **控制索引体积与冷淘汰**：对长期未被召回且低置信度（`confidence < 0.3`）的临时 `episode` 记忆降权归档，保持每个命名空间记忆紧凑高效。

---

## 四、核心 API 与契约定义

```ts
import type { EventSurface, MemoryNamespaceType } from '@elysia-ai/database'
import type { ContentBlock, LlmMessage } from '../llm/types.ts'

export const AgentEventType = {
  INBOX_ENQUEUED: 'inbox.enqueued',
  INBOX_DEQUEUED: 'inbox.dequeued',
  TURN_STARTED: 'turn.started',
  USER_MESSAGE: 'user.message',
  ASSISTANT_ATTEMPT: 'assistant.attempt',
  ASSISTANT_MESSAGE: 'assistant.message',
  TOOL_CALL: 'tool.call',
  TOOL_RESULT: 'tool.result',
  TOOL_APPROVAL_REQUESTED: 'tool.approval_requested',
  TOOL_APPROVAL_RESOLVED: 'tool.approval_resolved',
  COMPACTION_APPLIED: 'compaction.applied',
  SKILL_LOADED: 'skill.loaded',
  RECOVERY_APPLIED: 'recovery.applied',
  TURN_COMPLETED: 'turn.completed',
  TURN_ABORTED: 'turn.aborted',
  TURN_ERROR: 'turn.error',
} as const

export type AgentEventType = (typeof AgentEventType)[keyof typeof AgentEventType]

export interface AgentEventRecord {
  readonly sessionId: string
  readonly seq: number
  readonly turnId: string
  readonly stepId: string | null
  readonly type: AgentEventType | string
  readonly surface: EventSurface // 'append' | 'replace' | 'ephemeral'（唯一可见性判定）
  readonly payload: Readonly<Record<string, unknown>>
  readonly createdAt: number
}

export interface CompactionPayload {
  readonly kind: 'auto' | 'reactive' | 'manual'
  readonly replacesThroughSeq: number
  readonly summary: string
  readonly reclaimedEstimatedTokens: number
  readonly compactedEventCount: number
}

export interface SpillLocator {
  readonly id: string
  readonly relPath: string
  readonly byteSize: number
  readonly sha256: string
}

/** 硬不变量核心纯函数：零副作用、无 I/O、100% 确定性 */
export interface DeriveMessagesOptions {
  readonly microcompact?: {
    readonly enabled: boolean
    readonly keepRecentToolResults: number
    readonly inlineCharLimit: number
  }
}

export type DeriveMessagesFn = (
  events: readonly AgentEventRecord[],
  options?: DeriveMessagesOptions,
) => readonly LlmMessage[]

export interface SessionExportOptions {
  readonly sessionId: string
  readonly outputPath: string
  readonly gzip?: boolean
  readonly batchSize?: number
}

export interface MemoryScopeQuery {
  readonly namespaces: ReadonlyArray<{
    readonly type: MemoryNamespaceType
    readonly id: string
    /** 群聊场景下对 user 命名空间必须为 false，严禁召回私密记忆 */
    readonly allowPrivate: boolean
  }>
  readonly queryText: string
  readonly maxItems?: number
  readonly maxTokens?: number
}

export const MemoryCategory = {
  FACT: 'fact',
  PREFERENCE: 'preference',
  RULE: 'rule',
  SUMMARY: 'summary',
  EPISODE: 'episode',
} as const

export type MemoryCategory = (typeof MemoryCategory)[keyof typeof MemoryCategory]

export interface AgentMemoryEntry {
  readonly id: string
  readonly namespaceType: MemoryNamespaceType
  readonly namespaceId: string
  readonly category: MemoryCategory
  readonly title: string
  readonly content: string
  readonly confidence: number
  readonly sourceSessionId: string | null
  readonly lastRecalledAt: number | null
  readonly createdAt: number
  readonly updatedAt: number
}

export interface MemoryServiceApi {
  recall(query: MemoryScopeQuery): Promise<readonly AgentMemoryEntry[]>
  upsert(input: {
    readonly namespaceType: MemoryNamespaceType
    readonly namespaceId: string
    readonly category: MemoryCategory
    readonly title: string
    readonly content: string
    readonly confidence?: number
    readonly sourceSessionId?: string | null
  }): Promise<AgentMemoryEntry>
  forget(memoryId: string): Promise<boolean>
  triggerExtraction(sessionId: string): Promise<void>
  runDream(namespace?: { readonly type: MemoryNamespaceType; readonly id: string }): Promise<{
    readonly mergedCount: number
    readonly prunedCount: number
  }>
}
```

---

## 五、数据结构、存储与配置项

### 5.1 存储映射（100% 对齐 `30-database-schema.md` 与 `31-storage-and-migrations.md`）

1. **`agent_events` 检索优化**：
   - 构建上下文时，先用索引 `idx_agent_events_replace_anchor` 执行 `SELECT * FROM agent_events WHERE session_id = ? AND surface = 'replace' ORDER BY seq DESC LIMIT 1` 找到最新压缩锚点 `anchorSeq`；
   - 再用主键范围扫描 `WHERE session_id = ? AND seq >= :anchorSeq ORDER BY seq ASC` 拉取后续全部事件交由 `deriveMessages` 投影；即使单会话已累积 50,000 条历史，热路径查询只需读最近几十条。
2. **`data/spills/` 文件契约**：
   - 路径：`data/spills/<yyyy-mm>/<uuidv7>.txt`；写完即只读（immutable），严禁原地修改；默认保留 14 天 TTL，清理任务自动跳过仍被活跃 Turn 引用的文件。
3. **`memory__entries` 四维键格式规范**：
   - `global` → `namespace_id = '*'`
   - `guild` → `namespace_id = '<platform>:<guildId>'`
   - `channel` → `namespace_id = '<platform>:<channelId>'`
   - `user` → `namespace_id = '<users.id>'`（UUIDv7，与 `users` 主键对齐）

### 5.2 配置项 Schema（核插件分离边界）

> **重要归属边界**：核心根配置 `elysia.config.json#agent` 仅保留核心运行时直接消费的 Spill、Microcompact 与 Compaction 段（`agent.compaction` 统一收拢 `maxReactiveCompactsPerTurn` 与 `reactiveCompactMinReclaimRatio`）；长期记忆配置已从根 `agent.memory.*` 移除，归属官方 L6 插件 `@elysia-ai/plugin-memory` 的 `entries[i].config` 独立管理。

```ts
import { z } from 'zod'

/** 根配置 elysia.config.json#agent 中的会话日志与压缩段 */
export const AgentSessionCompactionConfigSchema = z.object({
  spillThresholdBytes: z.number().int().min(1024).max(1_048_576).default(16_384), // L2
  spillPreviewChars: z.number().int().min(200).max(8000).default(2000),            // L2
  microcompact: z.object({
    enabled: z.boolean().default(true),                     // L0
    keepRecentToolResults: z.number().int().min(1).max(32).default(4), // L0
    inlineCharLimit: z.number().int().min(256).max(16_384).default(2048), // L0
  }).prefault({}),
  compaction: z.object({
    autoCompactRatio: z.number().min(0.4).max(0.95).default(0.75), // L0
    keepTailTurns: z.number().int().min(0).max(20).default(4),     // L0
    summaryModelId: z.string().optional(),                         // L0
    maxReactiveCompactsPerTurn: z.number().int().min(0).max(5).default(2),       // L2
    reactiveCompactMinReclaimRatio: z.number().min(0.05).max(0.9).default(0.15), // L2
  }).prefault({}),
})

/** L6 插件 @elysia-ai/plugin-memory 的条目配置（位于 entries[i].config，而非根 agent.memory） */
export const MemoryPluginConfigSchema = z.object({
  recallMaxItems: z.number().int().min(1).max(50).default(12),
  recallTokenBudget: z.number().int().min(200).max(8000).default(1500),
  extractionCoalesceMs: z.number().int().min(50).max(60_000).default(5000),
  extractionModelId: z.string().optional(),
  dreamTriggerCount: z.number().int().min(1).max(1000).default(100),
})
```

---

## 六、生命周期与并发/异常边界

### 6.1 启动恢复与有序拆卸（单生成器 `ctx.effect`）

记忆后台任务（Extraction 合并队列与 Dream 定时整理）必须在插件卸载时**先停止新任务入队、再取消正在进行的后台 LLM 提炼请求、最后清理内存游标**，避免卸载后后台任务向已关闭的 DB 写入：

```ts
await this.ctx.effect(async function* () {
  // 1. 启动时立即执行保守崩溃恢复（阻塞到恢复完成再放开外部请求）
  await recoverInterruptedSessions(db, logger)

  // 2. 启动 Extraction 合并调度器
  const extractionWorker = createExtractionWorker({ db, llm, config })
  yield async () => {
    await extractionWorker.abortAndDrain(5000)
  }

  // 3. 挂载 agent/turn-end 与 agent/pre-step 钩子
  const offTurnEnd = ctx.on('agent/turn-end', (ev) => {
    extractionWorker.schedule(ev.sessionId)
  })
  const offPreStep = ctx.on('agent/pre-step', async (stepCtx, next) => {
    await runMemoryRecallAndCompaction(stepCtx)
    return await next()
  })
  yield () => {
    offPreStep()
    offTurnEnd()
  }
}, 'agent:session-memory-lifecycle')
```

### 6.2 并发与异常边界清单

| 边界场景 | 处理策略 |
|---|---|
| **同会话并发追加 `agent_events`** | 进程内 Per-Session 串行写入队列 + SQLite `BEGIN IMMEDIATE` 事务内原子递增 `last_seq` + 复合主键 `(session_id, seq)` 兜底，绝对无跳号、无乱序。 |
| **`autoCompact` 摘要 LLM 调用失败** | 记录 `warn` 日志，回退到仅靠 `microcompact` 的轻量投影尝试继续本轮；若仍触发上游超窗则交由 `reactiveCompact` + 断路器兜底，不因摘要模型抖动直接阻断用户。 |
| **`Extraction` 后台失败或进程提前退出** | Extraction 严格在成功写库后才推进持久化游标 `lastExtractedSeq`；若中途失败或进程被杀，下次启动或下一轮结束后自动从旧游标补提炼，幂等无损。 |
| **Spill 磁盘空间不足或写入失败** | 捕获 `ENOSPC` / I/O 异常后降级为直接截断预览并附带 `[SPILL_WRITE_FAILED]` 标注，保证主 Turn 不因储藏室故障崩溃，同时上报 `error` 级告警。 |
| **私聊记忆越界注入群聊** | Recall 接口强制要求调用方显式传递每个命名空间的 `allowPrivate` 标志，且在融合层（`ctx.fusion`）与测试门禁中强制校验：非私聊会话永远不传入 `allowPrivate: true` 的 `user` 空间。 |

---

## 七、关键测试验收场景

1. **`Model-visible means logged` 确定性回放测试**：执行一个包含 3 轮对话、2 次工具调用、1 次流中断（`assistant.attempt`）与 1 次 `autoCompact` 的完整会话；将 `agent_events` 导出为 `.jsonl` 后导入全新空库，校验重新投影出的 `deriveMessages()` 与原运行态最后一次送入 LLM 的 `messages` **逐字节完全一致**。
2. **教学式崩溃恢复测试**：手动向 `agent_events` 写入一条 `tool.call` 且不写 `tool.result`，把 `agent_sessions.status` 设为 `'running'`；重新初始化 `AgentService`，验证恢复器自动追加 `TOOL_OUTCOME_UNKNOWN` 的 `tool.result` 与 `turn.aborted`，且后续新一轮提问可顺利通过严格模型协议校验。
3. **压缩不拆散工具配对测试**：构造长对话并在边界处故意放置 `tool.call` + `tool.result` 对；触发 `autoCompact` 后断言 `replacesThroughSeq` 绝不落在两者之间，且旧行在 `agent_events` 表中完整保留。
4. **Spill 阈值与定位符测试**：让工具返回 64 KiB 大文本；验证 `data/spills/` 生成不可变文件且 SHA-256 匹配，`agent_events.payload_json` 体积小于 4 KiB 且包含标准 `spill` 定位符。
5. **跨平台记忆共享 + 群聊防泄露安全测试**：用户 A 绑定 Telegram 与飞书同一 `users.id`；在 Telegram 私聊写入一条个人私密偏好后：① 在飞书私聊 Recall 能命中该记忆；② 在共同群聊 Recall **绝对不返回**该私密记忆，仅返回 `global` + `guild` + `channel` 记忆。
6. **Dream 整理相对日期转换测试**：写入两条相似事实及一条含“明天下午三点开会”（`created_at = 2026-12-08`）的记忆；运行 `runDream()` 后验证重复项已合并且相对日期已归一化为 `2026-12-09`。

---

## 八、设计权衡与常见误区

### 设计权衡
- **为什么主存储选关系表 `agent_events` 而不是纯 `.jsonl` 文件？**
  单机 CLI 工具同一时间只跑 1 个对话，用 `.jsonl` 文件简单直接；但 Elysia-AI 是多群高并发 Bot + 实时 WebUI 平台，几十个群同时写、WebUI 随时按 `seq > lastSeq` 增量补洞、审批挂起需要与 `agent_approvals` 同事务原子提交——关系表（SQLite WAL / PostgreSQL）把这些问题一次根治，同时用按需流式 `.jsonl` 导出保留了离线分析与可移植优势。
- **为什么记忆召回首批不强绑定向量数据库？**
  绝大多数 Bot 部署在低配 VPS 或个人电脑上，强引 Milvus/Qdrant/本地 Embedding 模型会带来沉重运维负担。先以结构化四维命名空间 + 分类 + 置信度/热度 + 关键词打分做到零运维高精准，同时为后续以 Expand 迁移可选扩展 FTS5 / pgvector 留好清晰边界。

### 常见误区
- **误区 1：压缩上下文时直接 `DELETE` 旧的 `agent_events` 行** → 彻底破坏事件溯源与 WebUI 历史翻阅，还会导致离线排错死无对证。必须使用 `surface = 'replace'` 追加遮蔽。
- **误区 2：崩溃恢复时自动重跑悬空的工具调用** → 如果悬空工具是“发群公告”或“扣款/改文件”，自动重跑会引发灾难性重复副作用。必须合成 `TOOL_OUTCOME_UNKNOWN` 让模型和用户确认后再行动。
- **误区 3：用平台原生 `platform_uid` 当 `user` 记忆的 `namespace_id`** → 一旦用户换平台或在 QQ/Telegram 同时使用，个人记忆立刻分裂成孤岛。必须一律使用 `ctx.identity` 归并后的全局 `users.id`。

---

**关联文档**：
- 上一篇：[431 · Agent 主循环、10 态 `TurnPhase` 状态机与模型中立 LlmAdapter](./431-agent-loop-and-llm.md)
- 下一篇：[433 · 五闸工具管道、异步审批经纪与可选 OS 沙箱](./433-tools-security-and-sandbox.md)
- 数据库表结构：[30-database-schema.md](../../30-data/30-database-schema.md)
- 四分存储与 Spill：[31-storage-and-migrations.md](../../30-data/31-storage-and-migrations.md)
