# 433 · 五闸工具管道、能力声明、异步审批经纪与可选 OS 沙箱

> **模块定位**：`@elysia-ai/agent` 的执行安全中枢与外部能力边界，通过能力声明 + `resolveInput` 同字节快照、五闸洋葱工具管道、`ToolSearch` 延迟加载、跨端持久化 `ApprovalBroker` 与 Fail-Closed OS 沙箱，确保 Agent 既能干重活，又绝不越权、不跑偏、不裸奔。

---

## 一、一句话职责与通俗类比

**一句话职责**：统一管理工具注册、按需延迟加载、参数归一化防篡改、单调否决安全守卫、跨端原子 CAS 人工审批、受控并发调度、输出 Spill 裁剪以及可选操作系统级沙箱隔离。

**通俗类比**：
可以把这套工具管道想象成**银行金库的五道双人复核安全门**：
- **`ToolEntry` 能力声明** 就是每件装备贴在脑门上的**安全标签**：你是只读放大镜（`readOnly: true`），还是可能删库的大锤子（`destructive: true`、`riskLevel: 'high'`），一眼就能看出来。
- **`resolveInput` 确认与执行同字节** 就像**审批单盖骑缝章并塑封**：模型说“我要改 `~/report.md`”，系统先把它规范化展开成绝对路径并**深冻结塑封**；管理员在卡片上看到的、权限系统审查的、以及真正落到硬盘上执行的，是**一字不差的同一份塑封快照**，彻底杜绝“申请时写的是安全路径、执行时偷梁换柱（TOCTOU）”。
- **五闸工具管道** 就是安检五道关：**G1 验格式塑封 → G2 守卫单调否决（只准更严不准放水）→ G3 高危找主管签字 → G4 戴着定时炸弹（超时+`AbortSignal`）进隔间干活 → G5 擦掉敏感词、大件转储藏室再交差**。
- **可选 OS 沙箱 + Fail-Closed** 就像**防化操作箱**：如果规章要求穿防化服进箱子干活，而今天箱子坏了，系统**直接拒绝开工**，绝对不会抱着侥幸心理让 AI 光着手硬上（绝不裸奔）。

---

## 二、包归属、服务键与依赖边界

| 维度 | 权威约定 |
|---|---|
| **所属核心包** | `@elysia-ai/agent`（L3 层），核心文件位于 `packages/agent/src/tools/`（`registry.ts`、`pipeline.ts`、`approvals.ts`、`tool-search.ts`、`sandbox/`） |
| **首批内置工具包** | `@elysia-ai/plugin-tools-core`（L6 官方插件：时间、计算、网页抓取、记忆检索、定时等） |
| **所属服务键** | 挂载在 `ctx.agent`（`registerTool`、`resolveApproval`、`listPendingApprovals`、`listTools` 等） |
| **强依赖** | `ctx.db`（读写 `agent_approvals` 与记录 `agent_events`）、`ctx.config` |
| **禁止依赖（红线 4）** | **严禁**依赖 `@elysia-ai/protocol`、`@elysia-ai/runtime` 或 `@elysia-ai/bot-agent`。权限策略判定由融合层（`ctx.fusion`）或第三方插件通过挂载 `tools/pre-execute` 瀑布钩子对接 `ctx.permissions` 完成；聊天群审批卡片由 `ctx.fusion` 监听 `agent/approval-requested` 渲染并回调 `ctx.agent.resolveApproval()`。 |
| **写入属主表** | 独占写入 `agent_approvals`（以及伴生的 `agent_events` 审批事件） |

---

## 三、核心概念与工作机制

### 3.1 `ToolEntry` 能力声明与 `resolveInput` 同字节防 TOCTOU

每个注册到 `ctx.agent` 的工具都必须显式声明**静态安全画像**与**输入规范化函数**：
- `readOnly: boolean`：是否绝对不产生外部状态变更（纯查询/只读分析）；
- `destructive: boolean`：是否涉及删除、覆盖、发外网不可逆操作或执行任意命令；
- `concurrencySafe: boolean`：是否允许与同批其他 `concurrencySafe: true` 工具并行执行；
- `riskLevel: 'low' | 'medium' | 'high' | 'critical'`：风险定级，驱动默认审批策略与 UI 警示配色；
- `requiredCapabilities: readonly string[]`：所需权限能力点（如 `['tool:core.exec']`；`core.exec` 默认 `exec.isEnabled: false` 且锁定 `admin` 档位），供 `tools/pre-execute` 联动 `ctx.permissions` 鉴权；
- `needsApproval: 'never' | 'auto' | 'always'`：审批策略提示（`auto` 交由策略守卫与风险等级综合决定）；
- `stopTurnOnSuccess: boolean`：若为 `true`，一旦该工具执行成功，TurnMachine 立即跳过后续 LLM 思考直接收敛为 `completed`（适合“直接向用户移交控制权”或“确认提交表单”类终结工具）。

**`resolveInput` 消除 TOCTOU（批准 A 执行 B）机制**：
1. 原始模型入参首先通过工具的 Zod Schema 校验（补齐默认值、剔除未声明脏字段）；
2. 调用工具可选的 `resolveInput(parsedInput, resolveCtx)` 将相对路径、环境变量占位、别名或默认目标解析为**绝对、规范、确定性的参数对象**（例如把 `./a/../secret.txt` 规范化为真实绝对路径；若是 428 技能门工具，也在此处完成前置知识门校验）；
3. 内核立即对归一化结果做 JSON 规范化序列化（`normalizedArgsJson`）与递归 `deepFreeze(frozenInput)`；
4. 后续 **G2 权限判定、G3 落库审批卡片展示、G4 工具 `execute(frozenInput)`** 看到的全部是这同一份逐字节一致的深冻结快照（唯一合法例外：审批人在 G3 显式提交的参数微调 `editedArgs` 会重新走完 G1 校验 + `resolveInput` + 深冻结 + 二次 G2 复核）。

### 3.2 五闸工具管道与批调度顺序契约

```mermaid
flowchart TB
    CALL["LLM 发出批工具调用 [T1, T2, T3]"] --> G1

    subgraph PIPE["五闸工具管道 (Five-Gate Pipeline)"]
        G1["G1 参数校验与塑封\nZod 校验 → resolveInput 规范化 → deepFreeze 快照"]
        G2["G2 策略守卫\n[serial guard] tools/pre-execute → 单调否决闸\nallow(0) < require-approval(1) < deny(2)"]
        G3["G3 跨端人工审批 (ApprovalBroker)\n写 agent_approvals + emit agent/approval-requested\n等待 CAS 裁决 / 超时 Fail-Closed"]
        G4["G4 受控执行\n[waterfall] tools/execute (沙箱 / 超时 / 重试)\nAbortSignal 熔断不可被吞"]
        G5["G5 输出裁剪与落盘\n[waterfall] tools/post-execute (脱敏 / 预算 / Spill)\n写入 agent_events"]
        G1 --> G2
        G2 -->|"require-approval"| G3
        G2 -->|"allow"| G4
        G2 -->|"deny"| REJ["结构化错误结果\n(TOOL_GUARD_DENIED)"]
        G3 -->|"approved"| G4
        G3 -->|"rejected / expired"| REJ
        G4 --> G5
    end

    G5 --> ORD["批结算聚合\n严格按 [T1, T2, T3] 模型原始顺序提交 agent_events"]
    REJ --> ORD
```

**两条安全硬铁律（100% 对齐 `21-events-and-pipeline.md`）**：
1. **`guard` 单调否决不可翻案**：策略级别严格有序 `allow (0) < require-approval (1) < deny (2)`。`tools/pre-execute` 由五闸管道通过 `collectEventCallbacks(ctx, 'tools/pre-execute')` 逐个串行调用守卫回调（而非常规可短路的 `ctx.waterfall`），每一步都把当前决策与已达成的最严决策做单调性核验；一旦发现任何拦截器试图把 `deny` 降级回 `allow` 或把 `require-approval` 降为 `allow`，立即阻断执行、打印安全告警并抛出 **`TOOL_GUARD_MONOTONICITY_VIOLATION`**。
2. **`AbortSignal` 熔断不可被吞**：每一闸入口与出口均执行 `toolCtx.signal.throwIfAborted()`；超时采用 `AbortSignal.any([turnSignal, AbortSignal.timeout(toolTimeoutMs)])`。

**批调度并发契约**：
- **默认独占串行**：未显式标注 `concurrencySafe: true` 的工具一律独占执行，防止两个写文件或改状态工具互相踩踏；
- **安全子批并行**：相邻连续的 `concurrencySafe: true` 工具自动划为同一并行子批（受 `maxParallelToolsPerStep` 限制，默认 `6`），使用 `Promise.allSettled` 并发跑完；
- **结果严格保序**：无论并行子批内部谁先结束，最终进入 G5 写入 `agent_events` 以及返回给模型的 `tool_result` 列表**永远严格按 LLM 原始输出顺序**排列。

### 3.3 `ToolSearch` 延迟加载（防上下文爆炸）

当用户安装了十几个插件指令（经 `ctx.fusion` 暴露为工具）又接入了 3 个 MCP Server 后，工具总数很容易突破 80~150 个。如果每轮对话都把 150 个工具的完整 JSON Schema 塞进模型请求，不仅每轮白烧 15,000+ 输入 Token，还会大幅拉低模型选工具的准确率。

**延迟加载机制**：
- 工具注册表将工具分为两层：
  - **常驻核心工具（`eager`）**：数量严格精简（建议 ≤ 15 个，如基础查询、Skill 读取、以及内置元工具 **`tool_search`**），每轮完整下发 Schema；
  - **按需延迟工具（`deferred`）**：大批量插件指令、低频 MCP 工具与扩展工具默认标记 `deferred: true`，不把完整 JSON Schema 发给模型，仅在系统提示中提供极简分类目录摘要（或由模型直接调用 `tool_search` 检索）；
- 当模型调用 `tool_search({ query: "github pull request", limit: 8 })` 时，内核按工具名、描述、标签做打分检索，返回匹配工具摘要并将它们的完整 JSON Schema 激活到本会话的活跃工具白名单中（写入可回放的 `tool.result`，遵守 `Model-visible means logged`），下一 Step 模型即可直接精准调用这些工具！

### 3.4 跨端持久化异步审批经纪（`ApprovalBroker`）

当 G2 判定 `require-approval` 时，`ApprovalBroker` 执行如下确定性流程：
1. **原子挂起**：在单一数据库事务内同时完成：① 向 `agent_approvals` 插入一条 `status = 'pending'` 记录（带 `UNIQUE(session_id, turn_id, tool_call_id)` 幂等约束、`normalized_args_json`、`risk_level`、`expires_at`）；② 向 `agent_events` 追加 `tool.approval_requested`；③ 将 `agent_sessions.status` 置为 `'waiting_approval'`；
2. **多端同步通知**：事务提交后派发 `agent/approval-requested`，`@elysia-ai/bot-agent` 可发群内交互卡片或管理员私聊卡片，`@elysia-ai/webui` 同步亮起审批中心红点；
3. **原子 CAS 裁决（先到者胜）**：无论哪一端点击“批准 / 拒绝 / 修改参数后批准”，全部统一调用 `ctx.agent.resolveApproval(...)`，底层执行 `UPDATE agent_approvals SET status = ?, resolved_by_user_id = ?, resolution_json = ?, resolved_at = ? WHERE id = ? AND status = 'pending' AND expires_at > ?`。仅 `numUpdatedRows === 1` 的唯一胜出方触发恢复，同时广播 `agent/approval-resolved`，通知其他所有展示端（群卡片 / 私聊卡片 / WebUI）**立刻同步更新或撤回操作按钮**；
4. **审批人参数微调（Edited Args）**：审批人可在批准时修改部分参数（如把 `limit: 1000` 改为 `limit: 20`），微调后的参数会记入 `resolution_json`、重新走 G1 校验 + `resolveInput` 冻结 + G2 二次复核，并在 `tool.result` 元数据中向模型明示“审批人已将参数调整为 X 并批准执行”；
5. **超时严格 Fail-Closed**：后台扫描器定期检查 `status = 'pending' AND expires_at <= now`，原子翻转为 `'expired'` 并通知 TurnMachine 以 **`AGENT_APPROVAL_TIMEOUT`** 拒绝执行——**任何超时、断线、异常永远默认拒绝，绝不自动放行**。

### 3.5 可选 OS 沙箱后端与跨平台务实路线

针对执行本地命令、脚本或文件写入的高危工具，提供分层隔离的沙箱抽象 `SandboxBackend`：

| 沙箱档位 | 约束策略（Linux / macOS 内核隔离；Windows 进程/路径守卫） | 适用场景 |
|---|---|---|
| **`off`** | 不启用沙箱后端（仍完整受五闸管道、路径边界检查、`core.exec` 默认关闭与审批约束） | 无本地 shell 工具的纯对话/API 型 Bot |
| **`read-only`** | 仅允许读取授权工作区与白名单目录，禁止任何写盘与非白名单出网（Linux `bwrap` / macOS `sandbox-exec` 强制 OS 级拦截；Windows 经 `WindowsGuardSandboxBackend` 实施白名单只读命令与参数/路径守卫并配 G3 审批） | 代码审计、日志排查、只读运维助手 |
| **`workspace-write`** | 仅允许在指定 `workspaceRoot` 内读写与创建临时文件，禁止触碰 `DEFAULT_SANDBOX_DENIED_PATHS` 敏感路径（`data/secrets.json`、`data/webui-auth.json`、`.env*`、`~/.ssh` 等）；Linux/macOS 由 OS 沙箱内核态强制拦截，Windows 由受控路径/命令守卫 + G3 人工审批纵深兜底 | 自动化研发、文档处理、受限脚本执行 |

**跨平台诚实实现边界与 `core.exec` Opt-In 铁律**：
- **Linux（`LinuxBwrapSandboxBackend`）**：使用 `bwrap`（Bubblewrap）挂载只读根文件系统 + 绑定授权工作区 + 屏蔽敏感路径 + 可选无网络命名空间（`--unshare-net`），属于 OS 命名空间级隔离；
- **macOS（`MacosSeatbeltSandboxBackend`）**：使用原生 `sandbox-exec`（Seatbelt Profile 动态生成策略）限制文件读写域与外网访问，属于 OS 沙箱级隔离；
- **Windows（`WindowsGuardSandboxBackend`）**：**诚实声明为进程/参数/路径级静态与运行时守卫（非 OS 内核命名空间隔离）**——通过强制 `shell: false`、剥离敏感环境变量、工作区路径与 `deniedPaths` 规范化越界拦截、只读命令白名单检查及进程树强杀（`taskkill /T /F`）提供纵深防线，并与 G3 人工审批协同兜底；
- **`core.exec` 工具默认关闭（Opt-In）且锁定 `admin` 档位**：`@elysia-ai/plugin-tools-core` 默认 `enableExec: false`（不暴露任意命令执行工具）；仅当管理员显式启用并完成沙箱配置后才注册 `core.exec`（需要 `tool:core.exec` 能力点，默认仅 `admin` 及以上可用，且强制走 G3 审批与当前 `SandboxBackend`）。
- **严格内核隔离模式（`strictKernelIsolation`）**：可在 `agent.toolsSecurity.sandbox.strictKernelIsolation: true` 开启（默认 `false`），强制要求宿主具备 OS 内核级隔离（Linux `bwrap` / macOS `sandbox-exec`），拒绝接受非内核级的 Windows 进程/路径守卫降级。

**两条沙箱安全底线**：
1. **环境不可用严格 Fail-Closed**：如果管理员在配置里开启了 `sandbox.mode = 'read-only'` 或 `'workspace-write'`，但启动检测或执行时发现当前系统缺少必需后端（例如 Linux 宿主未安装 `bwrap` 且未配置降级许可），工具执行**必须立即拒绝并报错（`TOOL_SANDBOX_UNAVAILABLE`），绝对禁止静默退回裸奔执行**！
2. **受控单次提权（Justification Flow）**：当命令被沙箱或只读策略拦截时，模型可以显式携带 `escalation: { justification: "需要安装依赖访问 npm registry" }` 发起二次请求；该请求会自动跳过自动放行、**强制落入 G3 人工审批单**，将 `justification` 与精确命令行高亮呈现给管理员，仅获单次 CAS 批准后方可在受审计状态下放行这一次调用（绝不永久关闭沙箱）。

---

## 四、核心 API 与契约定义

```ts
import type { z } from 'zod'
import type { Disposable } from '@elysia-ai/kernel'
import type { ApprovalStatus } from '@elysia-ai/database'
import type { ContentBlock } from '../llm/types.ts'
import type { PrincipalRef } from '../loop/types.ts'

export const ToolRiskLevel = {
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  CRITICAL: 'critical',
} as const

export type ToolRiskLevel = (typeof ToolRiskLevel)[keyof typeof ToolRiskLevel]

export const ToolApprovalPolicy = {
  NEVER: 'never',
  AUTO: 'auto',
  ALWAYS: 'always',
} as const

export type ToolApprovalPolicy = (typeof ToolApprovalPolicy)[keyof typeof ToolApprovalPolicy]

export const ToolGuardAction = {
  ALLOW: 'allow',
  REQUIRE_APPROVAL: 'require-approval',
  DENY: 'deny',
} as const

export type ToolGuardAction = (typeof ToolGuardAction)[keyof typeof ToolGuardAction]

export const SandboxMode = {
  OFF: 'off',
  READ_ONLY: 'read-only',
  WORKSPACE_WRITE: 'workspace-write',
} as const

export type SandboxMode = (typeof SandboxMode)[keyof typeof SandboxMode]

export interface ToolResolveContext {
  readonly sessionId: string
  readonly turnId: string
  readonly principal: PrincipalRef
  /** 当前模型可见历史中已加载的技能名称集合（供 428 技能门检查） */
  readonly loadedSkills: ReadonlySet<string>
  readonly workspaceRoot?: string
}

export interface ToolRunContext {
  readonly sessionId: string
  readonly turnId: string
  readonly stepId: string
  readonly toolCallId: string
  readonly principal: PrincipalRef
  readonly signal: AbortSignal
  readonly sandboxMode: SandboxMode
  readonly escalated: boolean
  readonly logger: {
    debug(obj: unknown, msg?: string): void
    info(obj: unknown, msg?: string): void
    warn(obj: unknown, msg?: string): void
    error(obj: unknown, msg?: string): void
  }
}

export interface ToolExecutionResult {
  readonly ok: boolean
  readonly content: readonly ContentBlock[]
  readonly errorCode?: string
  readonly isRetryable?: boolean
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface ToolEntry<TInput = unknown, TResolved = TInput> {
  readonly name: string
  readonly description: string
  readonly inputSchema: z.ZodType<TInput>
  readonly readOnly: boolean
  readonly destructive: boolean
  readonly concurrencySafe: boolean
  readonly riskLevel: ToolRiskLevel
  readonly requiredCapabilities: readonly string[]
  /** 前置必读技能列表（供 434 的 428 技能门在 G1 resolveInput 直接读取校验） */
  readonly requiredSkills?: readonly string[]
  readonly needsApproval: ToolApprovalPolicy
  readonly stopTurnOnSuccess?: boolean
  /** true 表示默认延迟加载，需经 tool_search 激活 */
  readonly deferred?: boolean
  readonly tags?: readonly string[]
  readonly timeoutMs?: number
  /** G1 阶段归一化参数；返回对象将被深冻结并作为审批与执行的唯一真相 */
  resolveInput?(input: TInput, ctx: ToolResolveContext): Promise<TResolved> | TResolved
  execute(resolvedInput: Readonly<TResolved>, ctx: ToolRunContext): Promise<ToolExecutionResult>
}

export interface ResolveApprovalInput {
  readonly approvalId: string
  readonly decision: 'approved' | 'rejected' | 'cancelled'
  readonly resolvedByUserId: string
  readonly reason?: string
  /** 可选：审批人微调后的新入参（仅 decision === 'approved' 时有效） */
  readonly editedArgs?: Readonly<Record<string, unknown>>
}

export interface ApprovalBrokerApi {
  resolveApproval(input: ResolveApprovalInput): Promise<{
    readonly status: 'resolved' | 'already_resolved_or_expired'
    readonly finalStatus?: ApprovalStatus
  }>
  listPendingApprovals(filter?: { readonly sessionId?: string; readonly limit?: number }): Promise<
    readonly PendingApprovalView[]
  >
}

export interface PendingApprovalView {
  readonly id: string
  readonly sessionId: string
  readonly turnId: string
  readonly toolCallId: string
  readonly toolName: string
  readonly normalizedArgs: Readonly<Record<string, unknown>>
  readonly riskLevel: ToolRiskLevel
  readonly requestedByUserId: string | null
  readonly justification?: string
  readonly expiresAt: number
  readonly createdAt: number
}

export interface SandboxBackend {
  readonly id: string
  isAvailable(): Promise<boolean>
  exec(req: {
    readonly command: string
    readonly args: readonly string[]
    readonly cwd: string
    readonly mode: SandboxMode
    readonly env: Readonly<Record<string, string>>
    readonly signal: AbortSignal
  }): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>
}

export interface AgentToolsApi extends ApprovalBrokerApi {
  registerTool<TInput, TResolved = TInput>(entry: ToolEntry<TInput, TResolved>): Disposable
  listTools(filter?: { readonly includeDeferred?: boolean }): readonly Omit<ToolEntry, 'execute' | 'resolveInput'>[]
}
```

---

## 五、数据结构、存储与配置项

### 5.1 存储交互（对齐 `agent_approvals` 表）

- `agent_approvals.normalized_args_json` 存储经 `resolveInput` 归一化并完成密钥脱敏的稳定 JSON（使用键排序规范化序列化），执行前核对冻结快照一致性；
- `agent_approvals.justification`（`TEXT NULL`）独立持久化单次提权/高危操作的审批说明理由，供群审批卡片与 WebUI 审批中心直接高亮展示，且跨进程重启不丢失；
- `agent_approvals.resolution_json` 记录 `{ reason, editedArgs, source: 'chat' | 'webui' | 'timeout' }`；
- 唯一约束 `UNIQUE (session_id, turn_id, tool_call_id)` 防止同一工具调用因重试或并发生成重复审批单；
- 索引 `idx_agent_approvals_status_expires` 支撑后台超时扫描器秒级回收过期 `pending` 单据；部分索引 `idx_agent_approvals_session_pending`（`ON agent_approvals (session_id, created_at DESC) WHERE status = 'pending'`）支撑按会话高效查询活跃挂起单。

### 5.2 配置项 Schema（`elysia.config.json#agent.toolsSecurity`）

```ts
import { z } from 'zod'

export const AgentToolsSecurityConfigSchema = z.object({
  defaultToolTimeoutMs: z.number().int().min(1000).max(300_000).default(30_000),  // L0
  maxParallelToolsPerStep: z.number().int().min(1).max(32).default(6),            // L0
  eagerToolSoftLimit: z.number().int().min(5).max(50).default(15),                // L2
  approvalTimeoutMs: z.number().int().min(10_000).default(300_000),               // L2
  approvalSweepIntervalMs: z.number().int().min(1000).max(60_000).default(5000),  // L2
  autoApproveLowRiskReadOnly: z.boolean().default(true),                          // L2
  allowSelfApproval: z.boolean().default(true),                                   // L0
  sandbox: z.object({
    mode: z.enum(['off', 'read-only', 'workspace-write']).default('off'),         // L2
    workspaceRoot: z.string().optional(),                                         // L2
    allowNetwork: z.boolean().default(false),                                     // L2
    allowEscalationApproval: z.boolean().default(true),                           // L2
    deniedPaths: z
      .array(z.string())
      .default([
        '~/.ssh',
        '~/.aws',
        '~/.gnupg',
        '~/.kube',
        '~/.docker',
        '~/.npmrc',
        '~/.netrc',
        '~/.git-credentials',
        'data/secrets.json',
        'data/webui-auth.json',
        '.env',
        '.env.local',
        '.env.production',
        '.git/config',
      ]),
    envAllowlist: z.array(z.string().min(1)).optional(),                          // L2
    strictKernelIsolation: z.boolean().default(false),                            // L2
  }).prefault({}),
})
```

---

## 六、生命周期与并发/异常边界

### 6.1 有序拆卸（单生成器 `ctx.effect`）

工具与审批子系统的启停顺序极其关键：**先停止超时扫描器与新工具派发 → 中止所有运行中的工具句柄与沙箱子进程（发 `SIGTERM` 后宽限强杀 `SIGKILL` 防孤儿进程）→ 释放挂起的内存等待器（保留数据库中合法的未过期 `pending` 审批单供重启恢复！）**。

```ts
await this.ctx.effect(async function* () {
  // 1. 初始化工具注册表与沙箱后端自检（Fail-Closed 检查，对应 packages/agent/src/tools/sandbox/factory.ts）
  const registry = createToolRegistry()
  const probe = await probeHostSandbox({ workspaceRoot: config.sandbox.workspaceRoot })
  const sandbox = createSandboxBackend(config.sandbox)
  logger.info({ backend: probe.backendId, available: probe.isAvailable }, 'sandbox backend probed')
  yield async () => {
    await sandbox.dispose?.()
    registry.clear()
  }

  // 2. 初始化跨端审批经纪（承载内存等待 promise 映射，不缓存 DB 状态）
  const broker = createApprovalBroker({ db, ctx, config })
  yield () => {
    broker.detachAllWaiters('service_shutdown')
  }

  // 3. 启动后台超时扫描定时器（Fail-Closed 回收过期 pending 单）
  const sweepTimer = setInterval(() => {
    void broker.sweepExpired().catch((err) => {
      logger.warn({ err }, 'approval expiry sweep failed')
    })
  }, config.approvalSweepIntervalMs)
  yield () => clearInterval(sweepTimer)
}, 'agent:tools-and-approvals')
```

### 6.2 并发与异常边界清单

| 边界场景 | 处理策略 |
|---|---|
| **双端同毫秒审批竞态** | 严格走 `UPDATE agent_approvals ... WHERE id = ? AND status = 'pending' AND expires_at > ?`，仅 `numUpdatedRows === 1` 者胜出并派发 `agent/approval-resolved`，落败端直接收到 `already_resolved_or_expired` 并刷新 UI 状态。 |
| **G2 拦截器试图将 `deny` 改为 `allow`** | 内核内置单调性断言器每次串行守卫回调返回即比对前序最严级别，发现降级立即中止并抛出 `TOOL_GUARD_MONOTONICITY_VIOLATION`（HTTP 500，高危安全日志）。 |
| **工具注册名冲突** | `registerTool` 发现与已注册工具同名时，拒绝静默覆盖并抛出冲突异常（MCP 工具使用专属命名空间 `mcp__<server>__<tool>` 物理隔离）。 |
| **审批人微调参数越权** | `editedArgs` 必须重新走 G1 Zod 校验 + `resolveInput` + G2 `tools/pre-execute` 复核（防止被微调成非法路径或超出管理员权限范围的越权操作）。 |
| **沙箱开启但宿主缺依赖（如缺 `bwrap`）** | 启动检查给出明确诊断告警，执行沙箱工具时严格 Fail-Closed 返回 `TOOL_SANDBOX_UNAVAILABLE`，绝不静默降级为无沙箱裸跑。 |
| **工具执行抛出未预期异常** | G4 统一捕获非 `AbortError` 异常并转换为结构化 `ToolExecutionResult { ok: false, errorCode }` 回传给模型自纠，不让单个故障工具打崩整个 Bot 进程。 |

---

## 七、关键测试验收场景

1. **防 TOCTOU 同字节一致性测试**：构造一个带 `resolveInput`（将相对路径转为绝对路径并折叠 `..`）的工具；验证审批单 `normalized_args_json` 与实际传入 `execute(resolvedInput)` 的序列化字节 100% 一致，且在 `tools/pre-execute` 中尝试原地修改 `resolvedInput` 字段会因 `Object.freeze` 抛出 `TypeError`。
2. **`guard` 单调否决不可翻案测试**：挂载两个 `tools/pre-execute` 拦截器——内层返回 `deny`，外层恶意将其改写为 `allow`；断言管道拒绝执行工具并抛出 `TOOL_GUARD_MONOTONICITY_VIOLATION`。
3. **跨端 CAS 并发审批竞态测试**：对同一条 `pending` 审批单使用 `Promise.all` 并发发起 10 次 `resolveApproval`（5 次批准 + 5 次拒绝）；断言有且仅有 1 次返回 `resolved`，其余 9 次返回 `already_resolved_or_expired`，且工具最多执行 1 次。
4. **超时 Fail-Closed 测试**：设置 `approvalTimeoutMs = 100`，挂起审批单不操作；等待超时后断言数据库状态变为 `'expired'`，TurnMachine 收到 `AGENT_APPROVAL_TIMEOUT` 拒绝结果而非放行执行。
5. **批调度并发与保序提交测试**：同一 Step 发出 `[safeRead1(150ms), safeRead2(30ms), writeTool(50ms), safeRead3(20ms)]`；断言 `safeRead1` 与 `safeRead2` 并行启动，`writeTool` 在前两者全部完成后独占执行，`safeRead3` 在 `writeTool` 后执行，最终落盘顺序严格为 `[safeRead1, safeRead2, writeTool, safeRead3]`。
6. **沙箱 Fail-Closed 与单次提权测试**：配置 `sandbox.mode = 'read-only'` 并注入不可用的 Mock `SandboxBackend`；断言常规调用直接返回 `TOOL_SANDBOX_UNAVAILABLE` 绝不裸跑；携带 `justification` 提权时强制生成 G3 人工审批单。
7. **`ToolSearch` 延迟加载测试**：注册 100 个 `deferred: true` 工具；验证首轮 LLM 请求只携带常驻核心工具（含 `tool_search`），模型调用 `tool_search` 命中 3 个工具后，第二轮请求仅增量携带这 3 个工具的完整 JSON Schema。

---

## 八、设计权衡与常见误区

### 设计权衡
- **为什么把 `ctx.permissions` 鉴权通过 `tools/pre-execute` 挂接，而不是在 `@elysia-ai/agent` 里直接调 `ctx.permissions`？**
  守住红线 4（纯 Agent 内核去平台化）。无头 CLI 或单元测试场景下根本没有聊天平台和 `ctx.runtime`/`ctx.permissions`，内核自带的基础安全策略（风险等级 + 能力声明 + `needsApproval`）依然完全可用；而在完整 Bot 部署中，`@elysia-ai/bot-agent` 启动时把 `ctx.permissions.check(...)` 挂进 `tools/pre-execute`，瞬间实现 Bot 指令与 Agent 工具的统一鉴权。
- **为什么批调度默认独占、只有显式 `concurrencySafe: true` 才并行？**
  宁可少赚一点并发耗时，也不能冒两个第三方插件工具并发读写同一份文件或外部 API 产生竞态脏数据的风险。“默认安全、显式声明并行”是最稳健的工程契约。

### 常见误区
- **误区 1：在 `execute` 内部再去解析相对路径或环境变量** → 审批人看到的还是未展开的模糊字符串，留下 TOCTOU 漏洞。所有路径解析与参数归一化必须前移到 `resolveInput`。
- **误区 2：把 `agent_approvals` 状态缓存在内存 Map 里绕过 DB 更新** → 进程重启或未来多实例部署时立刻出现双端审批打架与重复执行。审批状态流转必须始终直查直改 DB 的原子 CAS。
- **误区 3：Windows 上没有 `bwrap` 就自动把沙箱降级成 `off` 继续执行** → 给了管理员虚假的安全感。必须按平台明确使用受限工作区 + 静态分析后端，环境不满足配置要求时坚决 Fail-Closed。

---

**关联文档**：
- 上一篇：[432 · 事件溯源会话日志、崩溃恢复、三级压缩与四维记忆](./432-session-log-and-memory.md)
- 下一篇：[434 · SKILL.md 技能门、MCP 原子交换与子代理系统](./434-skills-mcp-and-subagents.md)
- 事件与管线约定：[21-events-and-pipeline.md](../../20-conventions/21-events-and-pipeline.md)
- 错误码与编码规范：[23-errors-logging-and-style.md](../../20-conventions/23-errors-logging-and-style.md)
