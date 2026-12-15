# 423 · 两层动态权限模型与多 Bot 频道路由（Permissions & Routing）

> **文档归属**：`docs/40-modules/runtime/423-permissions-and-routing.md`  
> **所属包**：`@elysia-ai/runtime`（L2） ｜ **核心服务键**：`ctx.permissions`、`ctx.runtime`（频道路由模块）  
> **前置契约**：[Koishi 六大痛点复盘](../../00-overview/02-koishi-pain-points.md) · [插件与服务 API](../../20-conventions/20-plugin-and-service-api.md) · [配置与密钥](../../20-conventions/22-config-and-secrets.md) · [数据库表结构](../../30-data/30-database-schema.md)

---

## 1. 一句话职责与通俗类比

**一句话职责**：`ctx.permissions` 用清晰可解释的**两层动态权限引擎（用户可变等级表 + `permission_policies` 策略表）**统一治理 **Bot 指令与 Agent 工具**两大聊天侧入口的鉴权，彻底根治“固定 5 级 + 魔法数字”痛点（注：控制平面 `ctx.webui` 遵循隔离红线，使用独立持久化在 `data/webui-auth.json` 的 `WebuiRole` `'owner' | 'observer'`，不混用聊天侧 `Principal`）；多 Bot 频道路由（`channelRouting`）彻底废除隐式霸占的 `assignee`，以“全局默认 + 单群四模式覆写”明确划分入站分工，并与出站群发解耦。

**通俗类比**：
- **两层动态权限**就像一座写字楼的门禁系统：
  - **第一层（动态等级表）**是员工的**职级胸牌**（刚创业只有“员工 `10` / 老板 `100`”两档，团队扩大后随时在中间插一个“主管 `50`”，不用把老员工胸牌全收回来重印）；
  - **插件只负责给每扇门装锁并起名字（`Capability`）**（比如“财务室门 `finance.read`”、“机房总闸 `ops.restart`”），绝不自己写死“必须 3 级以上”；
  - **第二层（`permission_policies` 策略表）**是保安亭里的**门禁授权总账**：默认按胸牌档位开锁，但只要总账里有一条“禁止张三进机房（显式 `deny`）”，哪怕张三挂着老板胸牌也绝对刷不开；
- **多 Bot 频道路由**就像群里的多岗位客服排班表：默认大家各司其职（`shared`），也可以规定某个大群“点名才开口（`mention-only`）”，或者指定 A 当班长、B 只在被 `@` 时帮忙（`primary-bot`），甚至开启自动值班交接（`exclusive-auto`），但**谁负责主动发公告（`broadcast`）另走通讯录出站路由，绝不和入站抢麦搅在一起**。

---

## 2. 包归属、服务键与依赖边界

| 维度 | `ctx.permissions`（`PermissionService`） | 多 Bot 频道路由（`ChannelRouter`，隶属 `ctx.runtime`） |
|---|---|---|
| **所属核心包** | `@elysia-ai/runtime`（`packages/runtime/src/permissions/`，**L2**） | `@elysia-ai/runtime`（`packages/runtime/src/runtime/`，**L2**） |
| **提供服务键** | `ctx.permissions` | 挂接于 `ctx.runtime`（`ctx.runtime.routing` / 路由判定方法） |
| **强依赖（`inject`）** | `['config', 'db'] as const`（对 `identity` 采用 `internal/service` 软监听绑定注销与合并钩子，避免强循环依赖） | `['config', 'db', 'protocol'] as const` |
| **核心消费者** | `ctx.commands`（Bot 指令鉴权）、`ctx.agent` / `ctx.fusion`（五闸工具管道 G2 鉴权）；`ctx.webui` 使用独立的 `WebuiRole`（`owner` / `observer`）管理控制面鉴权，同时提供只读/管理 RPC 读写 `permission_policies` | `ctx.runtime` 入站管线第 3 阶段、`/claim` 与 `/unclaim` 运营指令、`ctx.protocol` 状态联动 |
| **数据库表所有权** | **唯一写入属主**：`permission_policies` 表；只读消费 `users.level` / `users.flags`（经 `Principal`） | **唯一写入属主**：`channels` 表（`routing_mode`、`primary_bot_id` 字段），由 `ctx.runtime` 统一写入 |
| **关键安全边界** | 检环命中 `visiting` 严格 **Fail-Closed（返回 `false`）**；未知能力默认拒绝；显式 `deny` 永远压过 `allow` | 仅管“入站消息由哪个 Bot 响应”，**不替代 `ctx.filters` 插件作用域过滤**，也**不干扰出站 `broadcast` / `ChannelTarget`** |

---

## 3. 核心概念与工作机制

### 3.1 两层动态权限判定流水线（Bot / Agent 统一鉴权）

```mermaid
flowchart TD
    REQ["统一鉴权请求\ncheck(principal, capability, scope)\n来源：Bot 指令 / Agent 工具"] --> S0{"0. 前置硬防线"}

    S0 -- "用户已封禁 (UserFlag.BANNED)\n或 level <= 0" --> D_BAN["DENY\n(USER_BLOCKED)"]
    S0 -- "能力点未登记且无通配策略" --> D_UNK["DENY\n(UNKNOWN_CAPABILITY · Fail-Closed)"]
    S0 -- "能力继承图 DFS 检环\n命中 visiting 集合" --> D_CYC["DENY + 高危 ERROR 日志\n(CYCLE_DETECTED · Fail-Closed!)"]

    S0 -- "通过前置校验" --> S1["1. 收集第二层策略 (permission_policies)\n• 展开能力继承闭包 (含自身与父能力组)\n• 匹配主体：user / level / role / everyone\n• 匹配作用域：channel / guild / platform / global"]

    S1 --> S2{"2. 显式策略裁决\n(显式 deny 永远优先于 allow!)"}
    S2 -- "命中任意一条 effect = 'deny'" --> D_EXP["DENY\n(EXPLICIT_DENY · 记录命中策略 ID)"]
    S2 -- "无 deny，命中至少一条 effect = 'allow'" --> A_EXP["ALLOW\n(EXPLICIT_ALLOW · 记录最高优先级策略 ID)"]

    S2 -- "无任何显式策略命中" --> S3["3. 回退第一层动态等级映射\n比对 principal.level >= defaultRank(capability.defaultTier)\n(读取 L0 热更配置 runtime.permissionLevels)"]

    S3 -- "capability.defaultTier === 'deny'" --> D_DEF["DENY\n(DEFAULT_TIER_DENY · Fail-Closed)"]
    S3 -- "principal.level >= 门槛 rank" --> A_LVL["ALLOW\n(LEVEL_DEFAULT_ALLOW)"]
    S3 -- "principal.level < 门槛 rank" --> D_LVL["DENY\n(LEVEL_INSUFFICIENT)"]
```

### 3.2 第一层：用户自定义可变等级表（`runtime.permissionLevels`，L0 热更）

彻底抛弃 Koishi 写死的 `Array(5)`（`0..4`）：
- **开箱极简 2 个活跃档位（+ 封禁档 `0`）**：
  - `blocked`（`rank: 0`，封禁态，禁止一切能力）
  - `member`（`rank: 10`，普通成员，新用户默认等级）
  - `admin`（`rank: 100`，管理员）
- **稀疏整数权重设计**：
  - 随着业务发展，管理员随时可以在 WebUI 或 `elysia.config.json` 中插入 `guest: 5`、`vip: 20`、`moderator: 50`、`super_admin: 200`、`owner: 1000`，**完全不需要给数据库里已有的存量用户跑等级重编号迁移**；
  - 删除某个中间等级时，系统自动给出影响人数提示并允许一键平滑迁移到相邻等级；
  - 修改 `runtime.permissionLevels` 属于 **L0 热读生效**，零重启、毫秒生效。
- **插件零魔法数字铁律**：
  - 插件调用 `ctx.permissions.registerCapability({ id, description, defaultTier, inherits? })` 时，只能填写语义化默认角色标签 `defaultTier`（`'guest' | 'member' | 'moderator' | 'admin' | 'owner' | 'deny'`）；
  - 当管理员尚未创建 `moderator` 等级时，引擎自动将 `defaultTier: 'moderator'` 向上对齐到比 `member` 更高的最近等级（即 `admin`），绝不向下越权放宽（**Fail-Closed 向上取整**）。

### 3.3 第二层：统一策略表 `permission_policies` 与能力组检环红线

1. **四维精准策略模型**：
   - `subject_type` / `subject_id`：`user:<userId>`、`level:<levelId>`、`role:<roleName>`、`everyone:*`；
   - `scope_type` / `scope_id`：`global:*`、`platform:<platform>`、`guild:<platform>:<guildId>`、`channel:<platform>:<channelId>`；
   - `capability`：统一采用**冒号命名空间约定（`<domain>:<action>` / `tool:<name>` / `cmd:<name>`）**，覆盖核心业务与工具场景：
     - 运行时与调度能力：`runtime:identity.bind`、`runtime:identity.unbind`、`runtime:channel.claim`、`runtime:plugin.manage`、`scheduler:reminder.create`、`scheduler:reminder.manage`；
     - Bot 媒体/指令能力：`bot:media.send`、`bot:file.send`、`bot:reaction.add`、`bot:history.read`、`cmd:agent.stop`（或自定义指令 `cmd:<name>`）；
     - Agent 与工具能力：`agent:approval.resolve`、`tool:<name>`（如 `tool:shell.exec`、`tool:skill.read`、`tool:subagent.spawn`）；
     - 控制平面隔离说明：`ctx.webui` 的控制面端点权限由独立的 `WebuiRole`（`'owner' | 'observer'`）与 `data/webui-auth.json` 裁决，不参与 `permission_policies` 判定；
   - `effect`：`'allow' | 'deny'`；`priority`：整数排序权重（默认 `100`，用于同效果策略排序与审计展示）；
   - **安全裁决铁律**：
     1. **显式 `deny` 永远优先于 `allow`**（只要在当前主体 × 作用域 × 能力闭包内命中任意一条 `effect = 'deny'`，无论同时命中了多少条 `allow`，结果必为拒绝）；
     2. 无显式策略命中时，回退第一层动态等级门槛比对；
     3. 遇到未注册能力、缺失等级定义、配置损坏或数据异常，一律 **Fail-Closed（返回 `false`）**。
2. **与 Agent 五闸管道 G2/G3 审批的清晰分工**：
   - `ctx.permissions` 专注回答“**有没有权做**（`allow` / `deny`）”；
   - 当 `ctx.permissions.check(...)` 返回 `false` 时，G2 守卫直接拒绝工具执行（`TOOL_GUARD_DENIED`），甚至不发起审批；
   - 当 `ctx.permissions.check(...)` 返回 `true` 且工具 `riskLevel` 达到审批门槛时，才进入 G3 挂起人工审批单（`agent_approvals`）——权限裁决与高危审批正交清晰，与 `30-database-schema.md` 中 `permission_policies.effect IN ('allow', 'deny')` 100% 一致。
3. **能力继承环路检测红线（三色 DFS，命中 `visiting` 必须返回 `false`！）**：
   - 支持声明能力组（如 `group.ops.all` 继承 `['cmd:group.ban', 'cmd:group.mute']`）；
   - 在注册期与运行时展开闭包时，使用 `visiting`（正在访问栈）与 `visited`（已完成）集合做环检测：
   - **绝对红线**：一旦递归展开命中 `visiting.has(node)`，**必须立刻判定成环并 Fail-Closed 返回 `false`**，同时记录 `ERROR` 级安全告警，**绝对禁止返回 `true` 或静默跳过继续放行！**

```ts
/**
 * 能力图环路安全检测与受控求值片段（Fail-Closed 红线实现）
 */
export function expandCapabilitiesSafely(
  rootCapability: string,
  getParents: (cap: string) => readonly string[],
): { readonly ok: true; readonly closure: ReadonlySet<string> } | { readonly ok: false; readonly cycleAt: string } {
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const closure = new Set<string>()

  const dfs = (cap: string): string | null => {
    // 铁律：命中正在访问中的节点 => 成环 => 立即向上回报失败，调用方必须返回 false (Fail-Closed)！
    if (visiting.has(cap)) {
      return cap
    }
    if (visited.has(cap)) {
      return null
    }
    visiting.add(cap)
    closure.add(cap)
    for (const parent of getParents(cap)) {
      const cycle = dfs(parent)
      if (cycle !== null) {
        return cycle
      }
    }
    visiting.delete(cap)
    visited.add(cap)
    return null
  }

  const cycleAt = dfs(rootCapability)
  if (cycleAt !== null) {
    return { ok: false, cycleAt }
  }
  return { ok: true, closure }
}
```

### 3.4 多 Bot 频道路由（彻底根治 Koishi `assignee` 痛点 3）

入站消息通过自发消息闸门后，进入 `ChannelRouter.evaluate(event, channelRecord)`，解析顺序为：**单群覆写（`channels.routing_mode` 非 `'inherit'`）→ 全局默认（`runtime.defaultChannelRouting`）**。私聊（`type === 'direct'`）始终放行当前接收 Bot，不受群路由限制。

#### 四大核心路由模式 + 静默态详表

| 模式 | 入站判定逻辑 | 未 `@` 普通消息 | 显式 `@当前Bot` / 引用回复当前Bot | 典型适用场景 |
|---|---|---|---|---|
| **`shared`**（默认） | 群内所有已启用 Bot 均参与处理，互不屏蔽 | **全部放行** | **放行** | 职能不同的多 Bot 共存（客服 + 积分 + AI 助手） |
| **`mention-only`** | 仅响应点名或引用回复自己的消息 | **跳过**（旁听中间件仍可观测） | **放行** | 活跃千人大群防误触刷屏 |
| **`primary-bot`** | 仅 `channels.primary_bot_id` 响应常规消息 | **仅主 Bot 放行**，其他跳过 | **全部放行**（非主 Bot 被点名可响应） | 同功能多号主备分工、人工指定值班 Bot |
| **`exclusive-auto`** | 显式开启的单号自动独占模式：有主且主在线→仅主响应；**无主或主离线**时按 `fallback` 策略处理 | 见下方 `fallback` 规则 | 若配置 `allowMentionOverride: true`（默认）则放行 | 从旧版 Koishi 迁移且需要自动单号接管 |
| **`disabled`** | 本群完全静默（仅单群覆写可用） | 全部跳过 | 全部跳过（管理命令除外或需 WebUI 解禁） | 临时全群禁言机器人 |

#### `exclusive-auto` 无主/主离线时的 `fallback` 机制

当 `mode === 'exclusive-auto'` 且 `channels.primary_bot_id` 为 `NULL`（或对应 `primary_bot_id` 在 `ctx.protocol` 中持续离线超过宽限期 `failoverGraceMs`，默认 `30_000ms`）：
- **`fallback: 'claim'`**：通过数据库**原子条件更新（CAS）**抢占成为主 Bot：
  ```sql
  UPDATE channels
  SET primary_bot_id = :botId, updated_at = :now
  WHERE platform = :platform
    AND channel_id = :channelId
    AND (primary_bot_id IS NULL OR primary_bot_id = :staleOfflineBotId)
  ```
  只有返回 `affectedRows === 1` 的那个 Bot 赢得主权并放行本条消息；同时到达的其他 Bot 看到 `affectedRows === 0`，立即静默跳过，彻底杜绝并发抢占导致两个 Bot 同时双倍回复！
- **`fallback: 'silent'`**：不自动抢占，所有 Bot 静默跳过常规消息（记录诊断原因 `ROUTING_UNCLAIMED_SILENT`），等待管理员使用 `/claim` 或 WebUI 显式指定主 Bot。

#### `/claim`、`/unclaim` 运营指令与独立出站 `broadcast` 选路

1. **`/claim [botId]`**（所需能力：`runtime:channel.claim`，`defaultTier: 'admin'`）：
   - 将当前群的 `channels.routing_mode` 设为 `'primary-bot'`（若当前为 `shared` 可保留或显式提示）并把 `channels.primary_bot_id` 设为当前响应 Bot（或指定 `botId`）；
2. **`/unclaim`**（所需能力：`runtime:channel.claim`，`defaultTier: 'admin'`）：
   - 清空当前群的 `channels.primary_bot_id = NULL`，并将 `routing_mode` 复位为 `'inherit'`，立刻解除独占锁死；
3. **出站 `broadcast` 彻底解耦**：
   - `ctx.runtime.routing.broadcast(targets, content, options)` 主动群发公告/定时推送时，**绝不复用入站 `channels.primary_bot_id` 做隐式猜测**：
     - 若目标 `ChannelTarget` 已携带 `botId`，严格经该账号发送；
     - 若按 `channels` 列表群发且未指定 `botId`，调用方必须显式传入 `botSelection: 'explicit' | 'primary-if-set' | 'any-online'`，并校验目标 Bot 在线与平台权限，避免因切换入站路由把定时提醒发丢或发重。

> **与 `30-database-schema.md` 的 DDL 对齐说明**：`channels.routing_mode` 列名与 `channels.primary_bot_id` 列名严格保持与 `30-database-schema.md` 5.4 节一致。迁移脚本 `0001_init_core` 中 `channels.routing_mode` 的 `CHECK` 约束权威定义为 6 态枚举 `('inherit', 'shared', 'mention-only', 'primary-bot', 'exclusive-auto', 'disabled')`，与运行时 `ChannelRoutingMode` 100% 一致。

---

## 4. 核心 API 与契约定义

```ts
import { Service, type Disposable } from '@elysia-ai/kernel'
import type { ChannelTarget, InboundMessageEvent } from '@elysia-ai/protocol'
import type { Principal } from '../identity/service.ts'
import type { Fragment } from '../runtime/service.ts'

export const PolicySubjectType = {
  USER: 'user',
  LEVEL: 'level',
  ROLE: 'role',
  EVERYONE: 'everyone',
} as const

export type PolicySubjectType =
  (typeof PolicySubjectType)[keyof typeof PolicySubjectType]

export const PolicyScopeType = {
  GLOBAL: 'global',
  PLATFORM: 'platform',
  GUILD: 'guild',
  CHANNEL: 'channel',
} as const

export type PolicyScopeType =
  (typeof PolicyScopeType)[keyof typeof PolicyScopeType]

export const PolicyEffect = {
  ALLOW: 'allow',
  DENY: 'deny',
} as const

export type PolicyEffect = (typeof PolicyEffect)[keyof typeof PolicyEffect]

export const DefaultTier = {
  GUEST: 'guest',
  MEMBER: 'member',
  MODERATOR: 'moderator',
  ADMIN: 'admin',
  OWNER: 'owner',
  DENY: 'deny',
} as const

export type DefaultTier = (typeof DefaultTier)[keyof typeof DefaultTier]

export interface PermissionLevelDef {
  readonly id: string
  readonly label: string
  /** 稀疏非负整数权重，如 0 / 10 / 50 / 100 */
  readonly rank: number
  /** 可选对应内置语义档位锚点，供 defaultTier 映射 */
  readonly tierAlias?: Exclude<DefaultTier, 'deny'>
}

export interface CapabilitySpec {
  readonly id: string
  readonly description: string
  readonly defaultTier: DefaultTier
  /** 归属的父能力组 ID（例如授予 'group.ops.*' 自动覆盖子能力） */
  readonly inherits?: readonly string[]
}

export interface PermissionScope {
  readonly platform?: string
  readonly guildId?: string | null
  readonly channelId?: string | null
}

export interface PermissionPolicyRecord {
  readonly id: string
  readonly subjectType: PolicySubjectType
  readonly subjectId: string
  readonly scopeType: PolicyScopeType
  readonly scopeId: string
  readonly capability: string
  readonly effect: PolicyEffect
  readonly priority: number
  readonly reason: string
  readonly createdAt: number
}

export interface PermissionExplainResult {
  readonly allowed: boolean
  readonly code:
    | 'EXPLICIT_DENY'
    | 'EXPLICIT_ALLOW'
    | 'LEVEL_DEFAULT_ALLOW'
    | 'LEVEL_INSUFFICIENT'
    | 'DEFAULT_TIER_DENY'
    | 'USER_BLOCKED'
    | 'UNKNOWN_CAPABILITY'
    | 'CYCLE_DETECTED_FAIL_CLOSED'
  readonly capability: string
  readonly evaluatedClosure: readonly string[]
  readonly principalSummary: {
    readonly userId: string | null
    readonly level: number
    readonly levelId: string
  }
  readonly matchedPolicies: readonly PermissionPolicyRecord[]
  readonly winningPolicy: PermissionPolicyRecord | null
  /** 人类可读裁决说明，供 /perm explain 与 WebUI 诊断直接展示 */
  readonly summary: string
}

export interface PermissionService extends Service {
  /** 插件注册语义化能力点，随插件卸载自动注销 */
  registerCapability(spec: CapabilitySpec): Disposable
  /** 返回当前已登记能力点的只读快照 */
  listCapabilities(): readonly CapabilitySpec[]

  /** 核心鉴权入口（Bot 指令与 Agent 工具统一调用） */
  check(
    principal: Principal,
    capability: string,
    scope?: PermissionScope,
  ): Promise<boolean>

  /** 批量检查（必须全部通过才返回 true） */
  checkAll(
    principal: Principal,
    capabilities: readonly string[],
    scope?: PermissionScope,
  ): Promise<boolean>

  /** 返回完整人类可读裁决链，供排错、/perm explain 与 WebUI 沙箱 */
  explain(
    principal: Principal,
    capability: string,
    scope?: PermissionScope,
  ): Promise<PermissionExplainResult>

  /** 策略增删查（permission_policies 表唯一写入入口，写入后自动失效缓存） */
  grant(input: Omit<PermissionPolicyRecord, 'id' | 'effect' | 'createdAt'>): Promise<PermissionPolicyRecord>
  deny(input: Omit<PermissionPolicyRecord, 'id' | 'effect' | 'createdAt'>): Promise<PermissionPolicyRecord>
  revoke(policyId: string): Promise<boolean>
  revokeAllForUser(userId: string): Promise<number>
  /**
   * 将 `fromUserId` 名下的用户级策略原子改绑至 `toUserId` 并失效缓存；
   * 支持透传外层事务 `trx`，在跨平台身份合并事务内保持原子性与单一写入属主红线。
   */
  rebindUserPolicies(
    fromUserId: string,
    toUserId: string,
    trx?: unknown,
  ): Promise<number>
  listPolicies(query?: {
    readonly subjectType?: PolicySubjectType
    readonly subjectId?: string
    readonly capability?: string
    readonly cursor?: string
    readonly limit?: number
  }): Promise<{ readonly items: readonly PermissionPolicyRecord[]; readonly nextCursor: string | null }>

  /** 查询当前 L0 生效的动态等级表快照（只读） */
  listLevels(): readonly PermissionLevelDef[]
}

// ═══ 多 Bot 频道路由契约 ═══

export const ChannelRoutingMode = {
  INHERIT: 'inherit',
  SHARED: 'shared',
  MENTION_ONLY: 'mention-only',
  PRIMARY_BOT: 'primary-bot',
  EXCLUSIVE_AUTO: 'exclusive-auto',
  DISABLED: 'disabled',
} as const

export type ChannelRoutingMode =
  (typeof ChannelRoutingMode)[keyof typeof ChannelRoutingMode]

export const UnownedChannelFallback = {
  CLAIM: 'claim',
  SILENT: 'silent',
} as const

export type UnownedChannelFallback =
  (typeof UnownedChannelFallback)[keyof typeof UnownedChannelFallback]

export interface ChannelRoutingDecision {
  readonly shouldRespond: boolean
  readonly effectiveMode: Exclude<ChannelRoutingMode, 'inherit'>
  readonly reasonCode:
    | 'DIRECT_MESSAGE'
    | 'SHARED_ALLOW'
    | 'MENTION_ALLOW'
    | 'PRIMARY_BOT_ALLOW'
    | 'EXCLUSIVE_CLAIMED'
    | 'ROUTING_SKIPPED_NOT_MENTIONED'
    | 'ROUTING_SKIPPED_NOT_PRIMARY'
    | 'ROUTING_UNCLAIMED_SILENT'
    | 'ROUTING_CHANNEL_DISABLED'
  readonly primaryBotId: string | null
}

export interface BroadcastOptions {
  readonly botSelection: 'explicit' | 'primary-if-set' | 'any-online'
  readonly concurrency?: number
  readonly signal?: AbortSignal
}

export interface ChannelRoutingApi {
  evaluate(event: InboundMessageEvent): Promise<ChannelRoutingDecision>
  claim(platform: string, channelId: string, botId: string): Promise<void>
  unclaim(platform: string, channelId: string): Promise<void>
  setMode(
    platform: string,
    channelId: string,
    mode: ChannelRoutingMode,
    primaryBotId?: string | null,
  ): Promise<void>
  broadcast(
    targets: readonly ChannelTarget[],
    content: Fragment,
    options: BroadcastOptions,
  ): Promise<{ readonly sent: number; readonly failed: number }>
}
```

---

## 5. 数据结构、存储与配置项

### 5.1 数据库表：`permission_policies`（`ctx.permissions` 唯一写入属主）

严格对齐 [数据库表结构 DDL](../../30-data/30-database-schema.md#56-permission_policies--统一能力权限策略表)：

| 列名 | 类型（SQLite / PG） | 约束与索引 |
|---|---|---|
| `id` | `TEXT` | `PRIMARY KEY`（UUIDv7） |
| `subject_type` | `TEXT` | `CHECK (subject_type IN ('user', 'level', 'role', 'everyone'))` |
| `subject_id` | `TEXT` | 用户 UUID / 等级 ID / 角色名 / `'*'` |
| `scope_type` | `TEXT` | `CHECK (scope_type IN ('global', 'platform', 'guild', 'channel'))` |
| `scope_id` | `TEXT` | `'*'` 或 `<platform>` / `<platform>:<guildId>` / `<platform>:<channelId>` |
| `capability` | `TEXT` | 语义能力点标识（索引 `idx_perm_capability_priority`） |
| `effect` | `TEXT` | `CHECK (effect IN ('allow', 'deny'))` |
| `priority` | `INTEGER` | 默认 `100`（索引 `idx_perm_subject_scope` 末尾倒序） |
| `reason` | `TEXT` | 操作备注（审计留痕） |
| `created_at` | `INTEGER` / `BIGINT` | UTC 毫秒时间戳 |
| `updated_at` | `INTEGER` / `BIGINT` | UTC 毫秒时间戳（`rebindUserPolicies` 等写操作同步更新） |

### 5.2 配置项（`elysia.config.json` → `runtime` 段，全部 **L0 热读生效**）

```jsonc
{
  "runtime": {
    // 第一层：用户自定义可变等级表（可从 2 个活跃档位起步，随时自由增删改，L0 生效）
    "permissionLevels": [
      { "id": "blocked", "label": "已封禁", "rank": 0 },
      { "id": "member",  "label": "普通成员", "rank": 10,  "tierAlias": "member" },
      { "id": "admin",   "label": "管理员",   "rank": 100, "tierAlias": "admin" }
    ],
    // 多 Bot 频道路由全局默认策略（L0 生效）
    "defaultChannelRouting": {
      "mode": "shared",          // 'shared' | 'mention-only' | 'primary-bot' | 'exclusive-auto'
      "fallback": "claim",       // exclusive-auto 无主时：'claim' | 'silent'
      "allowMentionOverride": true,
      "failoverGraceMs": 30000
    }
  }
}
```

---

## 6. 生命周期与并发/异常边界

### 6.1 缓存与失效策略

- **策略读缓存**：`ctx.permissions` 对高频鉴权路径维护短 TTL 内存缓存（默认 `30s`，按 `(userId, level, scopeKey, capability)` 分片），并通过版本号 `policyVersion` 管控；
- **写即失效**：任何 `grant()` / `deny()` / `revoke()` / `revokeAllForUser()` / `rebindUserPolicies()` 或收到 `config/reconciled`（L0 修改 `permissionLevels`）时，立即递增 `policyVersion` 实现 O(1) 全局缓存失效，确保权限收回**毫秒生效**，不留越权时间窗；
- **用户注销与身份合并联动**：`ctx.permissions` 通过 `internal/service` 软监听 `identity` 服务就绪，自动挂载：
  - `ctx.identity.onUserRemoved(userId)`：在用户被注销时自动调用 `revokeAllForUser(userId)` 清理该用户在 `permission_policies` 中的主体策略；
  - `ctx.identity.onUsersMerged(event, 'permissions')`：在跨平台身份合并后自动调用 `rebindUserPolicies(pair.fromUserId, pair.toUserId)` 将源用户策略改绑至目标主身份（并在域迁移事务内直接支持透传 `trx`，严守单一写入属主红线）。

### 6.2 并发与异常边界

- **多 Bot 同时进新群（`exclusive-auto` + `fallback: 'claim'`）**：通过 SQLite/PG 条件 `UPDATE ... WHERE primary_bot_id IS NULL` 保证仅 1 台 Bot 胜出；如主 Bot 短暂闪断（`< failoverGraceMs`），不触发震荡抢占；
- **能力图循环依赖防护**：
  - 在 `registerCapability()` 注册时立即运行 `expandCapabilitiesSafely()`，发现成环直接抛出 `ElysiaError('PERM_CAPABILITY_CYCLE')`；
  - 在运行期 `check()` / `explain()` 仍保留防御性三色检环，**命中 `visiting` 一律返回 `false`（Fail-Closed）**；
- **权威错误码**：
  - `PERM_DENIED`（`SessionUserError`，403）：鉴权拒绝；
  - `PERM_CAPABILITY_UNKNOWN`（`ElysiaError`，400）：引用未登记能力点；
  - `PERM_CAPABILITY_CYCLE`（`ElysiaError`，500）：能力继承图出现环路；
  - `RUNTIME_CHANNEL_ROUTING_CONFLICT`（`ElysiaError`，409）：`primary-bot` 模式未指定 `primaryBotId` 或目标 Bot 不存在。

---

## 7. 关键测试验收场景

| 编号 | 场景名称 | Given（前置条件） | When（触发操作） | Then（预期验收结果） |
|---|---|---|---|---|
| **T-423-01** | 2 级起步与无痛插级 | 初始仅配置 `blocked(0) / member(10) / admin(100)`，用户 A `level=10`、B `level=100` | L0 热更插入 `moderator(50)` 并将用户 C 设为 `level=50` | A/B 存量用户无需迁库行为完全不变；要求 `defaultTier: 'moderator'` 的能力立刻对 C 放行、对 A 拒绝 |
| **T-423-02** | 显式 `deny` 永远压过 `allow` | 给 `admin` 等级配置全局 `allow(tool:shell.exec, priority: 200)`，同时给用户 B 配置 `deny(tool:shell.exec, priority: 100)` | 以用户 B（`level=100`）调用 `check` 与 `explain` | `check` 返回 `false`；`explain.code === 'EXPLICIT_DENY'` 且清晰列出命中的 `deny` 策略 ID |
| **T-423-03** | Bot / Agent 共享同一 `Principal` 鉴权 | 为用户 A 在群 `g_1` 添加 `deny('group:announcement.publish')` | A 分别通过 Bot `/announce` 与 Agent 自然语言调工具发起请求 | 两端全部返回拒绝且 `explain` 裁决链完全一致；`ctx.webui` 端点则继续独立校验 `WebuiRole` |
| **T-423-04** | 检环严格 Fail-Closed | 人为构造能力继承环 `cap.a → cap.b → cap.a`（绕过注册期直接灌入测试图） | 调用 `check(adminPrincipal, 'cap.a')` | 命中 `visiting` 立即终止递归并**返回 `false`**，`explain.code === 'CYCLE_DETECTED_FAIL_CLOSED'`，记录 `error` 告警，绝不返回 `true` 或爆栈 |
| **T-423-05** | 频道路由四模式切换 | Bot-1 与 Bot-2 同在群 `g_100` | 依次切换 `shared` / `mention-only` / `primary-bot(Bot-1)` / `exclusive-auto` 并发送普通消息与 `@Bot-2` 消息 | `shared` 双响；`mention-only` 仅 `@Bot-2` 时 Bot-2 响；`primary-bot` 普通消息仅 Bot-1 响、`@Bot-2` 时 Bot-2 响 |
| **T-423-06** | `exclusive-auto` 并发防重抢与 `silent` | 群 `g_200` 无 `primary_bot_id` | 1）`fallback='claim'` 下 Bot-1 与 Bot-2 并发收到同一毫秒消息；2）`fallback='silent'` 下发送普通消息 | 1）仅 1 台 Bot CAS 胜出并回复，无双倍回复；2）两台 Bot 均静默，记录 `ROUTING_UNCLAIMED_SILENT` |
| **T-423-07** | `/claim`、`/unclaim` 与出站解耦 | 管理员在群内执行 `/claim` 绑定 Bot-1，另有一条定时任务绑定 `ChannelTarget(Bot-2)` | 触发定时任务与 `broadcast` | 入站普通消息仅 Bot-1 响应；定时任务仍准确通过 Bot-2 发出；执行 `/unclaim` 后立刻恢复全局默认模式 |

---

## 8. 设计权衡与常见误区

### 8.1 关键设计权衡

1. **为什么坚持“显式 `deny` 永远优先于 `allow`”，而不是让高 `priority` 的 `allow` 覆盖 `deny`？**
   - 在复杂的“多等级 + 多群 + 多用户 + Bot/Agent 混合”环境里，管理员写下 `deny` 通常是出于安全止损（例如封禁某人的高危工具、在某个对外客户群禁止执行任何管理指令）。如果允许另一条 `allow` 靠更高的数字 `priority` 悄悄翻盘，极易在半年后配规则时酿成安全事故。采用类似 AWS IAM 的“显式拒绝一票否决”模型，心智最直白、安全边界最铁板一块。
2. **为什么默认 `defaultChannelRouting.mode` 是 `'shared'` 而不是 `'exclusive-auto'`？**
   - 现代群聊里同时拉入多个不同职能的 Bot（例如一个专门跑内部研发告警，一个负责日常群聊 AI 助手）是常态。Koishi 的默认隐式抢占曾让无数新手苦苦排查“为什么第二个号死活不回话”。默认 `'shared'` 符合最小惊讶原则，需要单号独占时再由管理员显式开启 `primary-bot` 或 `exclusive-auto`。

### 8.2 开发者常见误区

- **误区 1：在检环逻辑里把命中 `visiting` 当成“已经查过、安全跳过”**  
  ❌ 如果返回 `true` 或忽略环路边，攻击者或误配置的循环依赖可能绕过权限约束；**命中 `visiting` 必须立刻返回 `false`（Fail-Closed）**。
- **误区 2：用频道路由代替过滤器，或用过滤器代替频道路由**  
  ❌ 记住一句话：**频道路由管“哪个 Bot 账号说话”，过滤器管“哪个插件在这个群生效”**，二者正交、绝不混用。
- **误区 3：给每个普通业务插件自定义一堆私有等级数字**  
  ❌ 插件只需要注册清晰的冒号命名空间能力点名称（如 `music:playlist.clear`）和语义 `defaultTier`，把具体的授权自由交还给部署管理员。

---

**关联文档**：
- 上一篇：[422 · 统一指令系统、Command↔Tool 桥接与 i18n](./422-commands-and-i18n.md)
- 下一篇：[424 · 独立 Filter AST 引擎、O(1) 编译与动态规则](./424-filter-engine.md)
- 数据库契约：[数据库表结构全量 DDL](../../30-data/30-database-schema.md)
