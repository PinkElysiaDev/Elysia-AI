# 434 · SKILL.md 与 428 技能门、MCP 两阶段原子交换与子代理系统

> **模块定位**：`@elysia-ai/agent` 的三大能力倍增器——用标准化 `SKILL.md` + 428 技能门教会模型按章办事，用两阶段原子交换安全接入外部 MCP 工具生态，用受控子代理体系实现复杂任务并行拆解与上下文隔离。

---

## 一、一句话职责与通俗类比

**一句话职责**：提供行业兼容的 `SKILL.md` 按需知识加载与强制前置 428 技能门、具备代际原子交换与连接复用的 MCP 客户端管理、以及受并发与递归深度护栏约束的进程内 `spawn` / `fork` 子代理与外部 ACP 扩展接缝。

**通俗类比**：
可以把这三大能力想象成**一家现代化工程总包公司的三件法宝**：
- **`SKILL.md` 与 428 技能门** 就像**特种作业操作手册 + 岗前打卡机**：公司书架上有 50 本专业手册，平时只给员工一张 1 页纸的目录（省脑容量）；一旦员工想操作高危数控机床（复杂 DSL/高危工具），岗前打卡机（`resolveInput` 428 门）会检查“你今天把《机床安全手册》读进脑子了吗？”没读过直接亮 428 红灯让你先去读书；如果忙活太久把手册忘了（上下文压缩把手册挤出去了），打卡机自动重新落锁！
- **MCP 两阶段原子交换** 就像**外包工具箱换代验收**：新外包团队送来一箱 20 件新工具，仓库主管绝不会边拆箱边塞给一线工人（万一第 18 件是次品或重名，一线直接乱套），而是先在验收区整箱核对完毕（Staging），100% 合格才一瞬间整体换装（Atomic Swap），有任何一件不合格整箱原路退回，旧工具丝毫不受影响。
- **子代理系统（`spawn` / `fork`）** 就像**项目经理派专职实习生**：有的调研任务不需要知道整栋楼的历史八卦，派一个白纸实习生（`spawn`）只带只读工具去查完交报告；有的专项排查需要知道刚才讨论的背景，就复印一份截至上一轮的会议纪要（`fork`）派他单线跟进；实习生遇到要花钱签字的活（人工审批），自动弹回给主项目经理和老板拍板，干完活把结果写回总部的防丢收件箱（Durable Inbox）。

---

## 二、包归属、服务键与依赖边界

| 维度 | 权威约定 |
|---|---|
| **所属核心包** | `@elysia-ai/agent`（L3 层），位于 `packages/agent/src/prompt/`、`packages/agent/src/mcp/`、`packages/agent/src/subagents/` |
| **所属服务键** | 核心技能与子代理集成于 `ctx.agent`（通过 `spawnSubagent`、`forkSubagent`、`cancelSubagent`、`listSubagents` 及 `attachMcpProvider` / `ctx.agent.mcp` 暴露）；MCP 传输与服务端管理器由官方 L6 插件 `@elysia-ai/plugin-mcp`（`ctx.mcp`）提供并挂载 |
| **强依赖** | `ctx.config`、`ctx.db`（子代理创建独立 `agent_sessions` 行并设置 `parent_session_id`）、`ctx.llm` |
| **禁止依赖（红线 4）** | **严禁**依赖 `@elysia-ai/protocol`、`@elysia-ai/runtime`、`@elysia-ai/bot-agent`。子代理的审批镜像复用核心 `ApprovalBroker` 与 `agent/approval-requested` 事件，融合层天然可见，无需任何反向耦合。 |
| **外部协议与目录边界** | 扫描项目根下 `skills`、`.elysia/skills` 与 `.agents/skills`（兼容行业生态）；MCP 支持 `stdio` 与 Streamable HTTP；预留进程外 ACP（Agent Client Protocol）后端适配器接口。 |

---

## 三、核心概念与工作机制

### 3.1 技能系统（`SKILL.md`）与 428 技能门

#### 1. 多根扫描与行业事实标准兼容
Skill 扫描器在启动与配置热更时扫描以下目录（优先级从高到低，同名高优先级覆盖低优先级）：
1. `<workspace>/skills/<skill-dir>/SKILL.md`（项目默认技能目录，与 `elysia init` 脚手架及容器挂载对齐）
2. `<workspace>/.elysia/skills/<skill-dir>/SKILL.md`（Elysia-AI 隐藏原生项目技能）
3. `<workspace>/.agents/skills/<skill-dir>/SKILL.md`（兼容主流 Agent 生态通用技能）
4. 用户全局目录与已安装 `skill-pack` 插件声明的技能目录

解析规则：
- 强制解析 YAML Frontmatter 中的核心字段 **`name`**（唯一标识）与 **`description`**（触发条件与用途）；
- **容错忽略未知扩展字段**：外部社区的 `SKILL.md` 常含 `allowed-tools`、`license`、`metadata` 等自定义键，解析器保留元信息且绝不因未知键报错；
- **`${SKILL_DIR}` 变量替换**：读取正文时自动将 `${SKILL_DIR}` 替换为该技能目录的规范化绝对路径，方便技能引用同目录下的脚本或模板资源（禁止路径穿越 `..` 越出技能目录）。

#### 2. 目录索引与正文按需读入分离
- **常驻目录索引（极低 Token 预算）**：在 `agent/pre-step` 组装系统提示时，仅注入技能目录清单（每条仅 `name + 一句话 description`，受 `skillIndexTokenBudget` 默认 `800` Token 硬控），绝不把全部 `SKILL.md` 正文一次性塞进上下文；
- **按需加载工具 `skill.read`**：模型判断需要某项技能时调用内置只读工具 `skill.read({ name })`，正文以标准 `tool.result` 写入 `agent_events`（同时记录轻量的 `skill.loaded` 标记，100% 遵守 `Model-visible means logged`）。

#### 3. 428 技能门（Precondition Required Gate）
高危或复杂 DSL 工具（如数据库迁移工具、Kubernetes 运维工具、复杂滤镜编排工具）可在注册 `ToolEntry` 时声明 `requiredSkills: ['k8s-safe-ops']`：

```mermaid
flowchart LR
    CALL["模型调用工具 T\n(声明 requiredSkills: ['ops-guide'])"] --> G1["G1 resolveInput\n扫描 deriveMessages 可见窗口"]
    G1 --> CHK{"窗口内是否包含\nops-guide 完整正文?"}
    CHK -->|"是 (门开)"| PASS["正常进入 G2 守卫与执行"]
    CHK -->|"否 (未读 / 已被压缩挤出)"| R428["直接返回 HTTP 428 语义错误\nTOOL_SKILL_REQUIRED\n引导模型先调用 skill.read('ops-guide')"]
```

- **动态自动重关**：428 技能门检查的是**当前 `deriveMessages(events)` 模型可见窗口**（即最新 `surface = 'replace'` 压缩锚点之后的事件），而不是永久性的会话布尔标志！如果漫长对话触发了 `autoCompact` 把早期读过的手册正文压缩挤出了活跃上下文，技能门会**自动重新关闭**，强迫模型重读最新手册后再操作，彻底避免“模型把操作禁忌忘光了还敢乱按按钮”。

### 3.2 MCP 客户端集成：两阶段代际原子交换与连接复用

外部 MCP（Model Context Protocol）服务器为 Agent 提供海量扩展工具，但也是最容易引发命名冲突、半初始化崩溃和内存爆炸的外部边界。

#### 1. 统一命名空间与传输协议
- 所有 MCP 工具强制注册为 **`mcp__<serverId>__<toolName>`**（双下划线分段），从根源上与内置工具和插件指令零冲突，默认标记 `deferred: true` 接入 `ToolSearch` 延迟加载防上下文爆炸；对应动态能力点 `mcp:<serverId>` 默认权限档位为 **`admin`**；
- 同时支持 **`stdio`**（本地子进程，强绑 `ctx.effect` 与进程树清理）和 **`Streamable HTTP`**（远程 MCP 服务，支持标准 Bearer/自定义头与独立的 `GET` SSE 服务端通知通道监听 `notifications/tools/list_changed`，`${secret:...}` / `${env:...}` 凭据一律经 `ctx.config.getSecret()` 动态解析，不落盘明文）。

#### 2. 两阶段代际原子交换（Two-Phase Generational Atomic Swap）
每当某个 MCP Server 首次连接、断线重连或发来 `notifications/tools/list_changed` 通知时，绝不一边删旧工具一边零散注册新工具，而是执行严格的**两阶段代际交换**：
- **Phase 1（预检暂存 / Staging）**：为本次拉取分配递增代际号 `gen = prevGen + 1`，完整调用 `tools/list` 拉取全部工具定义，在隔离的暂存快照中逐一完成：名称合规检查、跨 Server 重名检查、JSON Schema 合法性校验、风险策略标注绑定。**只要任意 1 个工具校验失败，整代直接丢弃并保留 `prevGen` 原样运行，同时打印结构化 `warn` 日志**；
- **Phase 2（原子提交 / Commit）**：整代校验 100% 通过后，在下一个**回合边界（Turn/Step Boundary）**将 `serverId` 对应的注册表指针原子切换为 `gen`（绝不在正在进行中的 Step 中途突然抽走模型刚选好的工具）。

#### 3. 连接复用隔离策略与指数退避重连
- **按 `workspace` 共享长连接（默认）**：如果 Bot 在 200 个 QQ/Discord 群里同时服务，绝不能为每个群或每个会话各拉起一个 `stdio` MCP 子进程（200 个 Node/Python 子进程会瞬间吃光 16GB 内存！）。Elysia-AI 默认采用 **`workspace` 级共享长连接池**，由所有会话复用同一 MCP Client 连接，单次请求通过 `callMeta` 传递隔离上下文；仅当某 MCP Server 显式配置 `isolation: 'per-session'`（如有强本地状态依赖）时才按会话独立分配并附带严格空闲 TTL 回收；
- **指数退避重连**：`stdio` 意外退出或 HTTP 会话断开后，按带抖动指数退避（1s → 2s → 4s → ... 上限 60s）自动重连，重连成功后走两阶段原子交换恢复工具；超过 `maxReconnectAttempts` 进入 `degraded` 态并上报 WebUI 诊断面板。

### 3.3 子代理系统（`spawn` / `fork`、Profile 与 ACP 接缝）

面对需要多路并行调研或长步骤隔离处理的复杂任务，主 Agent 可通过内置工具派生子代理，由统一的 **`SubagentManager`** 统筹资源与安全边界：

```mermaid
flowchart TB
    P["父会话 Session P\n(depth = 0)"]
    P -->|"spawn (空白上下文 + 工具白名单)"| C1["子代理 C1 (code-researcher)\nparent_session_id = P, depth = 1"]
    P -->|"fork (复制父会话已完成轮次前缀)"| C2["子代理 C2 (deep-debugger)\nparent_session_id = P, depth = 1"]
    C1 -->|"高危工具触发 G3 审批"| AP["ApprovalBroker\n镜像父会话审批卡片\n(parentSessionId = P)"]
    C2 -->|"后台运行完成"| INBOX["写入父会话 Durable Inbox\n(inbox.enqueued, mode='followup')"]
    P -.->|"预留扩展接缝"| ACP["ExternalAgentBackend (ACP)\n进程外外部 Agent 协议适配"]
```

1. **两种派生模式**：
   - **`spawn`（干净空白会话）**：新建 `agent_sessions` 行（`parent_session_id = parent.id`），零历史包袱，强制注入裁剪后的**工具白名单（Tool Allowlist）**与**不高于父会话的权限模式（单调收窄）**，最适合独立检索、总结、代码审查；
   - **`fork`（前缀快照分叉）**：新建 `agent_sessions` 行，并将父会话截至最近已完成 Turn 边界的规范投影前缀写入种子事件（仅复制已完成轮次，绝不复制父会话正在执行中的半残 Step），让子代理天然继承上下文背景而不污染父会话主线。
2. **声明式 Markdown Profile**：支持在 `.elysia/agents/<name>.md` 或 `.agents/agents/<name>.md` 中用 Frontmatter + Markdown 正文声明子代理档案（`name`、`description`、`mode: spawn | fork`、`model`、`allowedTools`、`maxSteps`、系统指令正文），开箱即用、可纳入 Git 版本管理。
3. **硬资源护栏与默认能力档位**：
   - 全局并发子代理上限 `maxConcurrentSubagents`（默认 **`8`**）；
   - 递归派生最大深度 `maxSubagentDepth`（默认 **`1`**，即默认只允许主代理派一层子代理，防止子代理套娃生孙代理耗尽预算与 Token）；
   - 子代理派生工具（`subagent.*`）默认能力档位为 **`member`**，但子代理实际有效工具集与权限始终受父会话触发主体 `Principal` 与白名单的**单调收窄**约束（绝不允许提权）；
   - 取消级联：父会话或父 Turn 触发 `AbortSignal` 时，自动级联中止其名下全部活跃子代理（后台脱离模式按配置决定是否随会话归档中止）。
4. **审批镜像与结果回流**：
   - 子代理命中 G3 审批时，审批单自动携带 `parentSessionId` 元数据，由融合层和 WebUI **无缝镜像回父会话所在频道/界面**展示给原发起人或管理员；
   - 子代理支持前台等待（同步作为父工具调用的 `tool.result` 返回）与后台异步执行；后台子代理完成后，将其结构化结论作为一条来源标记为 `subagent:<id>` 的条目写入父会话 **Durable Inbox**，由父会话有序消化。
5. **进程外 ACP 扩展接缝**：`SubagentManager` 底层抽象统一的 `AgentExecutionBackend` 接口（默认实现为进程内 `InProcessTurnBackend`），为后续接入遵循 ACP（Agent Client Protocol）或其他进程外独立 Agent Runtime 留好即插即用的扩展接缝，不改动任何上层工具与事件契约。

---

## 四、核心 API 与契约定义

```ts
import type { Disposable } from '@elysia-ai/kernel'
import type { PrincipalRef } from '../loop/types.ts'

export interface SkillMetadata {
  readonly name: string
  readonly description: string
  readonly filePath: string
  readonly skillDir: string
  readonly source: 'elysia' | 'agents' | 'plugin'
  readonly extraFrontmatter: Readonly<Record<string, unknown>>
}

export interface SkillRegistryApi {
  listSkills(): readonly SkillMetadata[]
  getSkill(name: string): SkillMetadata | undefined
  /** 读取正文并完成 ${SKILL_DIR} 变量替换 */
  readSkillBody(name: string): Promise<string>
  reload(): Promise<{ readonly loaded: number; readonly skipped: number }>
}

export const McpTransportType = {
  STDIO: 'stdio',
  STREAMABLE_HTTP: 'streamable_http',
} as const

export type McpTransportType = (typeof McpTransportType)[keyof typeof McpTransportType]

export const McpIsolationMode = {
  WORKSPACE: 'workspace',
  PER_SESSION: 'per_session',
} as const

export type McpIsolationMode = (typeof McpIsolationMode)[keyof typeof McpIsolationMode]

export interface McpServerConfig {
  readonly id: string
  readonly transport: McpTransportType
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly isolation: McpIsolationMode
  readonly deferredTools: boolean
  readonly enabled: boolean
}

export interface McpServerStatus {
  readonly id: string
  readonly state: 'connecting' | 'ready' | 'reconnecting' | 'degraded' | 'stopped'
  readonly generation: number
  readonly toolCount: number
  readonly lastError?: string
}

export interface McpManagerApi {
  listServers(): readonly McpServerStatus[]
  reloadServer(serverId: string): Promise<void>
}

export const SubagentMode = {
  SPAWN: 'spawn',
  FORK: 'fork',
} as const

export type SubagentMode = (typeof SubagentMode)[keyof typeof SubagentMode]

export interface SubagentProfile {
  readonly name: string
  readonly description: string
  readonly mode: SubagentMode
  readonly modelId?: string
  readonly allowedTools: readonly string[]
  readonly maxSteps: number
  readonly systemPrompt: string
}

export interface LaunchSubagentInput {
  readonly parentSessionId: string
  readonly parentTurnId: string
  readonly principal: PrincipalRef
  readonly mode: SubagentMode
  readonly profileName?: string
  readonly prompt: string
  readonly allowedTools?: readonly string[]
  readonly background?: boolean
  readonly signal?: AbortSignal
}

export interface SubagentHandle {
  readonly subagentSessionId: string
  readonly parentSessionId: string
  readonly depth: number
  readonly background: boolean
  readonly done: Promise<{
    readonly status: 'completed' | 'aborted' | 'error'
    readonly summary: string
    readonly errorCode?: string
  }>
  cancel(reason?: string): Promise<void>
}

/** 预留进程外 ACP / 外部 Agent 后端扩展接缝 */
export interface AgentExecutionBackend {
  readonly id: string
  launch(input: LaunchSubagentInput): Promise<SubagentHandle>
}

export interface SubagentManagerApi {
  registerProfile(profile: SubagentProfile): Disposable
  registerBackend(backend: AgentExecutionBackend): Disposable
  listProfiles(): readonly SubagentProfile[]
  launch(input: LaunchSubagentInput, backendId?: string): Promise<SubagentHandle>
  listActive(parentSessionId?: string): readonly {
    readonly subagentSessionId: string
    readonly parentSessionId: string
    readonly depth: number
  }[]
}
```

---

## 五、数据结构、存储与配置项

### 5.1 存储与事件映射
- **Skill 加载事件**：调用 `skill.read` 时产出标准 `tool.call` + `tool.result`（正文作为模型可见事实），同时附加 `skill.loaded`（`surface = 'ephemeral'`，已移除冗余 `ignorable` 列）供审计统计；428 技能门判定严格基于 `deriveMessages(events)` 活跃窗口内是否存在该技能的完整 `tool.result`。
- **子代理表关系**：每个子代理在 `agent_sessions` 写入独立行，填写真实 `parent_session_id`（利用物理外键与 `idx_agent_sessions_parent` 索引，WebUI 可一键展开父子调用树并聚合总 Token 成本）。
- **审批镜像**：子代理触发审批时，`agent_approvals.session_id` 指向子代理自身 `subagentSessionId`，而 `agent/approval-requested` 事件与 `resolution_json` 元数据携带 `rootSessionId` / `parentSessionId`，供上层精准投递卡片到父群聊/私聊。

### 5.2 配置项 Schema（核插件分离边界）

> **重要归属边界**：核心根配置 `elysia.config.json#agent` 保留 **`agent.skills`** 与 **`agent.subagents`** 两段（均标注为 **L2 重启生效**）；MCP 服务端清单与传输配置已从根 `agent.mcp.*` 移除，归属官方 L6 插件 `@elysia-ai/plugin-mcp` 的 `entries[i].config` 独立管理（支持 L1 子树热重载）。

```ts
import { z } from 'zod'

/** 根配置 elysia.config.json#agent 中的 skills 与 subagents 段（均为 L2 重启生效） */
export const CoreSkillsAndSubagentsConfigSchema = z.object({
  skills: z.object({
    roots: z.array(z.string()).default(['skills', '.elysia/skills', '.agents/skills']),
    indexTokenBudget: z.number().int().min(200).max(4000).default(800),
    enforceSkillGate428: z.boolean().default(true),
  }).prefault({}),
  subagents: z.object({
    enabled: z.boolean().default(true),
    profileRoots: z.array(z.string()).default(['.elysia/agents', '.agents/agents']),
    maxConcurrent: z.number().int().min(1).max(64).default(8),
    maxDepth: z.number().int().min(0).max(5).default(1),
    defaultMaxSteps: z.number().int().min(1).max(50).default(12),
  }).prefault({}),
})

/** L6 插件 @elysia-ai/plugin-mcp 的条目配置（位于 entries[i].config，而非根 agent.mcp） */
export const McpPluginConfigSchema = z.object({
  servers: z.array(z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/),
    transport: z.enum(['stdio', 'streamable_http']),
    command: z.string().optional(),
    args: z.array(z.string()).default([]),
    url: z.string().url().optional(),
    isolation: z.enum(['workspace', 'per_session']).default('workspace'),
    deferredTools: z.boolean().default(true),
    enabled: z.boolean().default(true),
  })).default([]),
  callTimeoutMs: z.number().int().min(1000).max(300_000).default(45_000),
  maxReconnectAttempts: z.number().int().min(0).max(20).default(8),
})
```

---

## 六、生命周期与并发/异常边界

### 6.1 有序拆卸（单生成器 `ctx.effect`）

停止顺序必须严格保证：**先中止并排空全部活跃子代理（防止子代理仍在调 MCP 工具）→ 再摘除 MCP 工具注册并优雅关闭 `stdio` 子进程与 HTTP 长连接 → 最后清空 Skill 与 Profile 索引**。

```ts
await this.ctx.effect(async function* () {
  // 1. 加载 Skill 与 Subagent Profile 索引
  const skillRegistry = await createSkillRegistry(config.skills, logger)
  yield () => skillRegistry.clear()

  // 2. 启动 MCP 管理器（含代际交换器与共享连接池）
  const mcpManager = await createMcpManager({ config: config.mcp, toolRegistry, logger })
  yield async () => {
    await mcpManager.shutdownAll({ graceMs: 5000 })
  }

  // 3. 启动子代理管理器
  const subagentManager = createSubagentManager({ config: config.subagents, agentService, logger })
  yield async () => {
    await subagentManager.abortAllAndDrain({ reason: 'service_shutdown', graceMs: 8000 })
  }
}, 'agent:skills-mcp-subagents')
```

### 6.2 并发与异常边界清单

| 边界场景 | 处理策略 |
|---|---|
| **MCP `tools/list_changed` 在 Turn 中途到达** | 立即在后台完成 Phase 1 暂存与校验；Phase 2 原子切换推迟至当前活跃 Step/Turn 边界执行，绝不中途抽走正在使用的工具定义。 |
| **MCP 新代际含重名工具或非法 Schema** | Phase 1 校验失败直接抛弃新代际，**整代回滚**（保留旧代际工具继续可用），防止外部 MCP 服务升级故障把本地正常工具一起拖垮。 |
| **MCP `stdio` 子进程僵尸泄漏** | 关闭时先关闭 `stdin` 给予优雅退出宽限期；宽限期满仍存活时，POSIX 对进程组发 `SIGTERM` 后升级 `SIGKILL`，Windows 直接调用 `taskkill /T /F` 强制清理整棵子进程树；异常崩溃按带抖动指数退避重连。 |
| **子代理超深度递归或并发打满** | `depth >= maxDepth` 时直接向父模型返回结构化错误（`AGENT_SUBAGENT_DEPTH_EXCEEDED`），禁止再派生；并发达 `maxConcurrent` 时返回可重试退避或排队。 |
| **子代理权限越界** | 子代理的有效工具集强制取 `父会话允许工具集 ∩ Profile allowedTools`，绝不允许父会话通过派生子代理实现“权限提权”。 |
| **`SKILL.md` Frontmatter 损坏或路径穿越** | 单个坏技能文件只跳过该条目并记 `warn` 日志，绝不阻断其他正常技能加载；`${SKILL_DIR}` 仅做规范路径拼接且后续文件读取受工作区边界校验。 |

---

## 七、关键测试验收场景

1. **多根扫描与容错兼容测试**：同时在 `skills`、`.elysia/skills` 与 `.agents/skills` 放置同名和不同名技能（附带外部自定义 frontmatter 扩展字段与 `${SKILL_DIR}` 占位）；验证优先级覆盖正确、未知字段容错不报错、`${SKILL_DIR}` 替换准确。
2. **428 技能门动态开合测试**：注册一个要求 `requiredSkills: ['release-ops']` 的工具；① 未读手册直接调用 → 返回 `428 / TOOL_SKILL_REQUIRED`；② 调用 `skill.read('release-ops')` 后再调用 → 放行成功；③ 触发 `autoCompact` 将手册正文折叠到 `surface = 'replace'` 之前 → 再次调用工具，验证技能门**自动重关**再次返回 `428`。
3. **MCP 两阶段原子交换回滚测试**：Mock MCP Server 初始暴露 3 个合法工具（`gen=1`）；触发 `tools/list_changed` 下发 4 个工具其中第 4 个 Schema 非法；断言整个 `gen=2` 被丢弃回滚，系统仍完整保留 `gen=1` 的 3 个可用工具。
4. **MCP 连接复用压测**：在 `isolation = 'workspace'` 默认配置下，模拟 50 个不同会话并发调用同一 `stdio` MCP 工具；断言仅启动 **1 个** MCP 子进程且全部请求正常响应，卸载后子进程 0 残留。
5. **子代理 `spawn` / `fork` 与深度/权限收窄测试**：① `depth=1` 子代理试图再派生子代理 → 返回 `AGENT_SUBAGENT_DEPTH_EXCEEDED`；② 父会话无权限调用的工具即使写在子代理 Profile 中也不可见（单调收窄）；③ `fork` 子代理仅继承父会话已完成轮次，不包含未完成 Step；④ 后台子代理完成后自动向父会话写入 `inbox.enqueued`。
6. **子代理审批镜像测试**：子代理调用高危工具触发 G3 审批，验证 `agent/approval-requested` 携带 `parentSessionId`，父端 CAS 批准后子代理顺利恢复执行并收敛。

---

## 八、设计权衡与常见误区

### 设计权衡
- **为什么 428 技能门放在 `resolveInput` 而不是只靠 System Prompt 口头嘱咐模型“记得先读手册”？**
  经验表明，当对话超过 10 轮或模型急于完成任务时，口头 Prompt 约束的遵守率会骤降到 60% 以下。把技能检查做成代码级的硬性 428 前置门，等于把“靠模型自觉”升级为“靠协议强约束”，可靠性直接拉满到 100%。
- **为什么默认 `maxSubagentDepth = 1`？**
  多层递归子代理（代理派代理再派代理）极易造成指数级 Token 消耗、上下文语义失真与难以排查的死锁。默认 1 层（主协调者 + 一批专职工作者）已能覆盖 95% 复杂场景，特殊编排需求可显式调高配置。

### 常见误区
- **误区 1：把所有 `SKILL.md` 正文全拼进全局 System Prompt** → 装 20 个技能每轮对话凭空多烧 30,000 Token，还会引发注意力稀释。必须坚持“目录常驻 + 正文按需 `skill.read`”。
- **误区 2：按群或按会话无节制启动 `stdio` MCP 子进程** → 群聊一多直接 OOM。必须默认 `workspace` 级共享长连接。
- **误区 3：给 `fork` 子代理拷贝包含父会话当前正在跑的悬空 `tool.call`** → 子代理拿到的是一份缺 `tool.result` 的非法历史，调 LLM 第一秒就会报 400。`fork` 必须严格截取到父会话**最近已完整闭合的边界**。

---

**关联文档**：
- 上一篇：[433 · 五闸工具管道、异步审批经纪与可选 OS 沙箱](./433-tools-security-and-sandbox.md)
- 下一篇：[435 · Bot × Agent 原生融合引擎](./435-bot-agent-fusion.md)
- 插件契约与核心服务：[20-plugin-and-service-api.md](../../20-conventions/20-plugin-and-service-api.md)
- 仓库与依赖红线：[12-repo-and-file-structure.md](../../10-architecture/12-repo-and-file-structure.md)
