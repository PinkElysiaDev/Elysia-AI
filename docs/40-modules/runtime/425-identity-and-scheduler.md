# 425 · 跨平台统一身份服务与定时/后台调度器（Identity & Scheduler）

> **文档归属**：`docs/40-modules/runtime/425-identity-and-scheduler.md`  
> **所属包**：`@elysia-ai/runtime`（L2） ｜ **核心服务键**：`ctx.identity`、`ctx.scheduler`  
> **前置契约**：[插件与服务 API](../../20-conventions/20-plugin-and-service-api.md) · [配置与密钥](../../20-conventions/22-config-and-secrets.md) · [数据库表结构](../../30-data/30-database-schema.md) · [Monorepo 依赖红线](../../10-architecture/12-repo-and-file-structure.md)

---

## 1. 一句话职责与通俗类比

**一句话职责**：`ctx.identity` 将同一个自然人在 QQ、Telegram、Discord、飞书等不同平台的账号统一归并到唯一的内部 `users.id`，提供防冒领绑定流程、高速 `Principal` 解析缓存、安全注销与原子位标志；`ctx.scheduler` 提供基于数据库持久化的时区感知 Cron 与一次性延迟调度器，支持原子抢占防重、指数退避重试、崩溃补跑，并天然通过受控工具让自然语言直接创建到点推送的持久提醒。

**通俗类比**：
- **`ctx.identity`** 就像跨国会员俱乐部的**实名户籍中心**：你在 QQ 用手机号、在 Telegram 用昵称、在飞书用工号，但户籍中心把这三张门卡（`identities`）全部挂在同一个实名档案（`users`）名下——不管你从哪个聊天软件进门，你的管理员权限、语言偏好、Agent 长期记忆全部无缝同步；如果注销账号，户籍中心只销掉自己的门卡并给档案盖上“已注销”印章，然后发通知让门禁部（`ctx.permissions`）和记忆档案室（`ctx.agent`）各自清理自己名下的账本，绝不越权乱翻别人的抽屉；
- **`ctx.scheduler`** 就像一座**断电也不忘事的智能闹钟塔**：群里随口说一句“明早 9 点提醒大家开会”，闹钟塔立刻把闹铃时间和**永久收件地址（`ChannelTarget`）**刻进数据库；哪怕半夜服务器重启，天亮后闹钟塔会自动巡检补响，通过原子抢锁保证只响一次，准点把消息推回原群。

---

## 2. 包归属、服务键与依赖边界

| 维度 | `ctx.identity`（`IdentityService`） | `ctx.scheduler`（`SchedulerService`） |
|---|---|---|
| **所属核心包** | `@elysia-ai/runtime`（`packages/runtime/src/identity/`，**L2**） | `@elysia-ai/runtime`（`packages/runtime/src/scheduler/`，**L2**） |
| **提供服务键** | `ctx.identity` | `ctx.scheduler` |
| **强依赖（`inject`）** | `['config', 'db'] as const` | `['config', 'db'] as const`（对 `commands` / `permissions` / `i18n` / `runtime` 采用 `internal/service` 软挂接） |
| **数据库表所有权** | **唯一写入属主**：`users`、`identities`、`identity_rebind_failures` 三张表（频道档案 `channels` 由 `ctx.runtime` 独占写入，`ctx.identity` 绝不越权写表） | **严格唯一写入属主**：`scheduled_jobs` 表（其他任何核心或插件服务严禁直写该表） |
| **跨模块协作边界（严格遵守红线 2 & 6）** | 注销用户时**仅在自身事务内物理删 `identities` + 软删 `users`**，提交后触发 `onUserRemoved` 钩子通知各属主清理；跨平台合并或域迁移产生 `(fromUserId -> toUserId)` 合并对时，通过 `onUsersMerged` + `identity/users-merged` 通知各属主改绑，并将瞬时失败持久化至 `identity_rebind_failures` 供定向幂等重放 | 通过 `ctx.commands.register({ name: 'remind', exposeAsTool: true, toolName: 'scheduler.create_reminder', ... })` 声明受控提醒能力，由 L4 `ctx.fusion` 自动同步为 `ctx.agent` 工具，保持 **L2 零依赖 L3/L4** |

---

## 3. 核心概念与工作机制

### 3.1 `ctx.identity`：跨平台账号绑定（防冒领验证码流程）

把不同平台账号绑到同一个 `users.id` 是极高危操作（一旦被冒领，攻击者就会继承受害者的管理员权限与个人记忆）。因此 Elysia-AI 强制采用**双向主动确认 + 短有效期一次性验证码 + 防爆破限流**流程：

```mermaid
sequenceDiagram
    actor UserA as 自然人 (平台 A: 如 Telegram 已有高权账号)
    participant Id as ctx.identity
    actor UserB as 同一自然人 (平台 B: 如 QQ 新账号)

    UserA->>Id: 1. 发送 /bind
    Note over Id: 限流检查 → CSPRNG 生成 8 位高熵一次性码 (TTL=300s)
    Id-->>UserA: 2. 私聊/回复验证码 "ELYS-9K4M"（5 分钟有效，切勿泄露）

    UserB->>Id: 3. 在平台 B 发送 /bind ELYS-9K4M
    Note over Id: 校验码有效与防爆破 → 禁合并已独立高权主号
    Id->>Id: 4. DB 事务写入 identities(platformB, uidB → userA.id) 并失效 LRU 缓存
    Id-->>UserB: 5. 绑定成功！已关联至主身份 userA
    Id-->>UserA: 6. (可选安全回执) 通知主账号“已绑定新平台账号”
```

**防冒领四道安全锁**：
1. **高熵一次性口令**：使用 `node:crypto` 的 `randomBytes` 生成无歧义字母数字码（剔除 `0/O/1/I/l`），单次核销立即作废；
2. **防暴力猜解**：每个尝试账号连续输错 5 次立即锁定 10 分钟，并记录 `WARN` 安全审计日志；
3. **禁止静默吞并高权账号**：若平台 B 账号所属 `users` 已经具备高于 `member` 的等级或已绑定多个平台，默认拒绝直接静默合并（抛出 `SessionUserError('PERM_IDENTITY_MERGE_CONFLICT')`），防止误把管理员大号覆盖进小号，需管理员在 WebUI 或显式解绑后操作；
4. **安全解绑保护**：调用 `unlinkPlatform` 时，禁止解绑一个高权用户的**最后一张**平台身份卡（除非管理员通过 WebUI 显式注销整个用户），避免管理员把自己锁死在门外。

### 3.2 `resolvePrincipal(event)` 高速缓存与 `users` 软删 / `identities` 物理删

1. **热路径解析**：
   - `ctx.runtime` 每收到一条非忽略消息，调用 `ctx.identity.resolvePrincipal(event)`；
   - 优先查内存 LRU 缓存（键 `${platform}:${platformUid}`，默认容量 `10_000`，TTL `60s`）；
   - 未命中时执行主键联查：`identities JOIN users ON identities.user_id = users.id WHERE users.deleted_at IS NULL`；
   - 若账号首次出现：
     - `autoProvisionUser: true`（默认）：在事务内以并发安全 upsert（`ON CONFLICT DO NOTHING` + 重查）自动创建 `level = defaultMemberRank`（默认 `10`）的 `users` 与 `identities` 行；
     - `autoProvisionUser: false`：返回轻量未绑定 `Principal`（`userId: null, isBound: false, level: guestRank`），需先完成注册/绑定方可调用受限能力；
   - 昵称/头像变化时仅做低频节流异步刷新（同账号 1 小时最多更新 1 次快照，避免每次聊天都触发数据库写操作）。
2. **非消息类平台事件统一原子建档（`resolveOrCreateAccount`）**：
   - 面对非普通消息类平台事件（例如 B 站直播的礼物 `bililive/gift`、醒目留言 SC、上舰、进房，见 61-adapter-bililive.md (`Elysia-Vtuber/docs/60-vtuber-plugins/61-adapter-bililive.md`)，或 Discord Reaction、好友/加群申请 `protocol/request`），由于上游并未构造 `InboundMessageEvent`，适配器或业务插件应统一调用 `ctx.identity.resolveOrCreateAccount(input)` 按 `(platform, platformUid)` 原子查找或惰性创建 `users` + `identities` 并返回 `UserRecord`；
   - **完全复用同一套并发与幂等内核**：`resolveOrCreateAccount` 与 `resolvePrincipal` 底层共享同一把同键防并发单飞合并表（In-Flight Promise Coalescing）、`identities(platform, platform_uid)` 唯一约束幂等插入（`ON CONFLICT DO NOTHING` + 重查）、LRU 缓存及低频昵称/头像节流刷新机制；即使同一位观众在同一毫秒内同时触发进房、送礼与发弹幕，也严格只创建 **1 条 `users` + 1 条 `identities`**，零孤儿行、零唯一键冲突；
   - **单一写入属主铁律**：绝不允许任何平台适配器或 L6 插件绕过 `ctx.identity` 直接写入核心 `users` / `identities` 表（红线 6）。
3. **`removeUser(userId)` 黄金删法（严格遵守单一写入属主红线）**：
   - 在 `ctx.db.transaction()` 中**仅操作自己拥有的两张表**：
     1. 物理 `DELETE FROM identities WHERE user_id = ?` —— 立刻释放 `(platform, platform_uid)` 复合主键槽位，防止以后重绑报唯一约束冲突，也杜绝幽灵复活；
     2. 软删 `UPDATE users SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL` —— 保留历史 `agent_sessions`、`agent_approvals`、配置审计里的逻辑引用不悬空；
   - 事务提交后立即失效所有关联缓存，并依次触发 `onUserRemoved` 监听器：
     - 同包内的 `ctx.permissions` 收到回调后清理 `permission_policies` 中该用户策略；
     - 下游的 `ctx.fusion` / `ctx.agent` 收到回调后，经 `ctx.agent` 自身服务接口归档该用户的会话与清理个人记忆——**全程零跨表越权写操作**！
4. **`users.flags` SQL 原子位运算**：
   - 所有用户标志位（`BANNED`、`BYPASS_RATE_LIMIT`、`BETA_TESTER`）强制走 SQL `flags | mask` / `flags & ~mask` 原子更新，彻底杜绝并发修改导致的 Lost Update。
5. **跨平台身份合并下游改绑与失败持久化自愈（`identity_rebind_failures`）**：
   - 当 `redeemBindCode()` 吸收影子账号或 `migratePlatformDomain()` 归并跨平台分脑账号产生 `(fromUserId -> toUserId)` 合并对后，`ctx.identity` 仅在自身事务内完成 `users` / `identities` 合并（并在域迁移事务内可选调用 `ctx.permissions.rebindUserPolicies(..., trx)`），提交后通过 `collectEventCallbacks(ctx, 'identity/users-merged')` 与直接注册的 `onUsersMerged(listener, listenerName)` 回调，用 `Promise.allSettled` 派发给所有下游属主（`ctx.permissions`、`ctx.agent`、L6 记忆/积分等插件）执行各自表的 `user_id` 幂等改绑；
   - **失败持久化（防静默丢失）**：任意监听器的抛错都不会被事件总线静默吞掉，而是经凭据脱敏（`sanitizeRebindErrorMessage`）后按 `(listener_name, pairs_fingerprint)` 幂等 `UPSERT` 落盘到核心表 **`identity_rebind_failures`**（`ctx.identity` 独占表，支持跨进程重启留存）；
   - **定向 `listenerName` 重放与缺失监听 Fail-Closed**：调用 `retryPendingRebinds({ failureId? })`（由 `AsyncSerialMutex` 串行化）时，严格按失败记录上的 `listenerName` **只定向匹配并重放该失败监听器**（避免反复误触发已成功的其他监听器）。如果目标 `listenerName` 在当前进程中未注册（例如对应的 L6 插件未启用，或正在离线 CLI 中运行），严格 **Fail-Closed 跳过并保留为 `pending`**，记录在返回值的 `skippedMissingListenerIds` 中，绝不会误标为 `resolved`；
   - **双运维修复通道**：
     - **在线 WebUI RPC（推荐，涵盖已加载的 L6 插件监听器）**：`identity/listRebindFailures` 列出全部 `pending` 记录，`identity/retryRebindFailures`（可传 `{ failureId }`）在运行中完整进程上下文内定向重试；
     - **离线 CLI 命令**：`elysia identity rebind-failures` 查看待修复队列，`elysia identity rebind-failures --retry [--id <id>]` 在仅加载核心服务（`permissions` / `agent` 等）的离线上下文下重试核心监听器；对依赖运行中 L6 插件的失败记录会 Fail-Closed 跳过并明确提示通过运行实例的 WebUI RPC `identity/retryRebindFailures` 完成修复。

### 3.3 `ctx.scheduler`：持久化调度、原子抢锁、退避重试与补跑机制

```mermaid
flowchart TD
    T["每秒轻量心跳 Tick\n(绑定 ctx.effect，随卸载停止)"] --> Q["索引扫描到期任务\nSELECT id FROM scheduled_jobs\nWHERE status='active' AND next_run_at <= now\nORDER BY next_run_at ASC LIMIT batchSize"]

    Q --> C{"原子抢占锁 (CAS)\nUPDATE scheduled_jobs\nSET status='running', updated_at=now\nWHERE id=? AND status='active' AND next_run_at <= now"}

    C -- "affectedRows === 0\n(已被其他并发/实例抢走)" --> SKIP["跳过，绝不重复触发"]
    C -- "affectedRows === 1\n(抢锁成功!)" --> RUN["按 job.payload.handlerKey 执行处理器\n透传 AbortSignal + jobTimeoutMs\n(提醒任务直接调 ctx.runtime.send(target, ...))"]

    RUN -- "执行成功" --> OK{"判断 schedule_type"}
    OK -- "'once'" --> DONE["UPDATE status='completed',\nlast_run_at=now, next_run_at=NULL"]
    OK -- "'cron'" --> NEXT["按 IANA timezone 计算下次触发时间\nUPDATE status='active', retry_count=0,\nlast_run_at=now, next_run_at=nextTick"]

    RUN -- "执行失败 / 超时" --> FAIL{"retry_count + 1 <= maxRetries?"}
    FAIL -- "是 (可重试)" --> RETRY["指数退避 + 抖动\nnext_run_at = now + min(base * 2^retry, maxBackoff)\nUPDATE status='active', retry_count=retry+1, last_error=..."]
    FAIL -- "否 (耗尽重试)" --> EXH{"判断 schedule_type"}
    EXH -- "'once'" --> DEAD["UPDATE status='failed', next_run_at=NULL, last_error=..."]
    EXH -- "'cron'" --> ROLL["记录 error 告警，跳过本轮\n重置 retry_count=0，推进 next_run_at 至下一周期"]
```

#### 崩溃重启恢复与补跑策略（`misfirePolicy`）

进程意外崩溃或 L2 升级重启后，`SchedulerService.[Service.init]()` 立即执行两步恢复：
1. **僵尸 `running` 任务回收**：将所有 `status = 'running'` 且 `updated_at < now - leaseTimeoutMs`（默认 `5 min`）的任务回收为 `'active'`，防止崩溃那一秒正在跑的任务永久卡死；
2. **过期未触发任务补跑（`misfirePolicy: 'skip' | 'catch-up-once'`）**：
   - **`'skip'`**：跳过停机期间错过的所有触发点。对 `cron` 任务直接把 `next_run_at` 推进到 `now` 之后的下一个正常周期；对过期的 `once` 任务标记 `status = 'failed', last_error = 'MISFIRED_SKIPPED'`；
   - **`'catch-up-once'`（提醒类任务默认）**：无论停机了 5 分钟还是 5 天，**只补执行 1 次**（绝不发生停机 10 小时开机连发 10 条轰炸群聊的事故！），随后 `once` 进入 `'completed'`，`cron` 推进到 `now` 之后的下一个正常周期。

#### 自然语言创建提醒：受控 `scheduler.create_reminder` 工具闭环

为了让用户在群聊里自然地说一句**“明早 9 点提醒大家开会”**就能落库并到点推送，且不破坏 L2→L3 零依赖红线：
1. `SchedulerService` 在初始化时注册内置提醒处理器 `'core:reminder'`，并通过 `ctx.commands.register(...)` 注册指令 `remind`：
   - 设置 `exposeAsTool: true`、`toolName: 'scheduler.create_reminder'`、`requiredCapabilities: ['scheduler:reminder.create']`、`defaultTier: 'member'`、`riskLevel: 'low'`（另登记管理员能力 `scheduler:reminder.manage` 供查看/取消他人提醒）；
   - Zod 参数包含：`content`（提醒内容，限长 500 字）、`scheduleType`（`'once' | 'cron'`）、`runAtIso` 或 `delaySeconds`、`cronExpr`（仅允许受控最小间隔 `>= 5 min`，防止恶意创建每秒轰炸任务）、`timezone`（默认继承配置时区如 `'Asia/Shanghai'`）、`mentionCreator`（是否到点 `@` 发起人）；
2. 当用户自然语言对话触发 Agent 时，`ctx.fusion` 已自动将该指令同步给 `ctx.agent`，模型直接调用 `scheduler.create_reminder`；
3. 处理器校验**单用户活跃提醒配额上限**（默认每用户最多 20 条活跃任务，防刷爆），把 `invocation.target`（纯数据 `ChannelTarget`）序列化写入 `scheduled_jobs.target_json`；
4. 明早 9 点到达时（即便中间重启过服务），调度器读取 `target_json`，调用 `ctx.runtime.send(target, elements)` 经 `ctx.protocol.send(target, ...)` 主动精准推回该群！

---

## 4. 核心 API 与契约定义

```ts
import { Service, type Awaitable, type Disposable } from '@elysia-ai/kernel'
import type { ChannelTarget, InboundMessageEvent } from '@elysia-ai/protocol'
import type { UserId } from '@elysia-ai/kernel'

// ═══ ctx.identity 契约 ═══

export const UserFlag = {
  /** 封禁用户：权限引擎直接拒绝一切能力 */
  BANNED: 1 << 0,
  /** 豁免常规指令冷却与频控 */
  BYPASS_RATE_LIMIT: 1 << 1,
  /** 灰度/测试特性白名单 */
  BETA_TESTER: 1 << 2,
} as const

export type UserFlag = (typeof UserFlag)[keyof typeof UserFlag]

/** 全站统一触发主体（权限、命令、Agent、审批唯一认可的身份对象） */
export interface Principal {
  readonly userId: UserId | null
  readonly platform: string
  readonly platformUid: string
  readonly displayName: string
  /** 来自 users.level 的稀疏整数等级值 */
  readonly level: number
  /** 匹配到的动态等级表 ID（如 'member' / 'admin'） */
  readonly levelId: string
  readonly flags: number
  readonly locale: string | null
  readonly isBound: boolean
  /** 严格来自协议层 author.isSelf */
  readonly isSelf: boolean
  readonly isBot: boolean
  readonly roles: readonly string[]
}

export interface UserRecord {
  readonly id: UserId
  readonly displayName: string
  readonly level: number
  readonly flags: number
  readonly locale: string | null
  readonly deletedAt: number | null
  readonly createdAt: number
  readonly updatedAt: number
}

export interface IdentityLinkRecord {
  readonly platform: string
  readonly platformUid: string
  readonly userId: UserId
  readonly username: string
  readonly avatarUrl: string | null
  readonly boundAt: number
}

export interface BindCodeTicket {
  readonly code: string
  readonly expiresAt: number
  readonly initiatorUserId: UserId
}

export interface IdentityMergeRebindFailure {
  readonly listenerName: string
  readonly errorMessage: string
  readonly mergedPairs: readonly {
    readonly fromUserId: UserId
    readonly toUserId: UserId
    readonly platformUid: string
  }[]
}

export interface PersistedIdentityRebindFailure {
  readonly id: string
  readonly listenerName: string
  readonly errorMessage: string
  readonly fromPlatform: string
  readonly toPlatform: string
  readonly mergedPairs: readonly {
    readonly fromUserId: UserId
    readonly toUserId: UserId
    readonly platformUid: string
  }[]
  readonly retryCount: number
  readonly createdAt: number
  readonly updatedAt: number
}

export interface RetryPendingRebindsResult {
  readonly attemptedCount: number
  readonly resolvedIds: readonly string[]
  readonly skippedMissingListenerIds: readonly string[]
  readonly remainingFailures: readonly PersistedIdentityRebindFailure[]
}

export interface IdentityService extends Service {
  /** 入站热路径：带高速 LRU 缓存地将协议事件解析为统一 Principal */
  resolvePrincipal(event: InboundMessageEvent): Promise<Principal>

  /** 按平台账号查自然人记录（忽略已软删用户） */
  resolveAccount(platform: string, platformUid: string): Promise<UserRecord | null>

  /** 面向非消息类平台事件（如礼物、SC、上舰、加群）：按平台账号原子查询或惰性创建统一用户 */
  resolveOrCreateAccount(input: {
    readonly platform: string
    readonly platformUid: string
    readonly displayName?: string
    readonly avatarUrl?: string | null
    readonly isBot?: boolean
  }): Promise<UserRecord>

  /** 按 userId 查用户与其名下全部已绑定平台账号 */
  getUser(userId: UserId): Promise<UserRecord | null>
  listIdentities(userId: UserId): Promise<readonly IdentityLinkRecord[]>

  /** 跨平台绑定验证码两步流程（防冒领） */
  createBindCode(initiatorUserId: UserId, initiatorPlatform: string): Promise<BindCodeTicket>
  redeemBindCode(input: {
    readonly code: string
    readonly platform: string
    readonly platformUid: string
    readonly username?: string
    readonly avatarUrl?: string | null
  }): Promise<{
    readonly userId: UserId
    readonly mergedShadowUserId: UserId | null
    readonly rebindFailures: readonly IdentityMergeRebindFailure[]
  }>

  /** 管理端直接绑定 / 解绑 */
  linkPlatform(input: {
    readonly userId: UserId
    readonly platform: string
    readonly platformUid: string
    readonly username?: string
    readonly avatarUrl?: string | null
  }): Promise<IdentityLinkRecord>
  unlinkPlatform(platform: string, platformUid: string): Promise<boolean>

  /** 用户属性更新（flags 强制 SQL 原子位运算） */
  setUserLevel(userId: UserId, level: number): Promise<void>
  setUserLocale(userId: UserId, locale: string | null): Promise<void>
  setUserFlag(userId: UserId, mask: number, enabled: boolean): Promise<void>

  /**
   * 注销自然人：
   * 仅在本服务事务内物理删 identities + 软删 users，
   * 提交后触发 onUserRemoved 通知各属主清理（严禁跨表越权写！）
   */
  removeUser(userId: UserId): Promise<void>

  /** 下游服务（ctx.permissions / ctx.fusion / ctx.agent）订阅用户注销与身份合并联动 */
  onUserRemoved(listener: (userId: UserId) => Awaitable<void>): Disposable
  onUsersMerged(
    listener: (event: {
      readonly fromPlatform: string
      readonly toPlatform: string
      readonly mergedPairs: readonly {
        readonly fromUserId: UserId
        readonly toUserId: UserId
        readonly platformUid: string
      }[]
      readonly timestamp: number
    }) => Awaitable<void>,
    listenerName?: string,
  ): Disposable

  /** 手动幂等重放指定合并对，或查询 / 定向重试持久化在 identity_rebind_failures 中的未决失败记录 */
  rebindMergedUsers(input: {
    readonly mergedPairs: readonly {
      readonly fromUserId: UserId
      readonly toUserId: UserId
      readonly platformUid: string
    }[]
    readonly fromPlatform?: string
    readonly toPlatform?: string
    readonly timestamp?: number
  }): Promise<{
    readonly attemptedPairs: readonly {
      readonly fromUserId: UserId
      readonly toUserId: UserId
      readonly platformUid: string
    }[]
    readonly rebindFailures: readonly IdentityMergeRebindFailure[]
  }>
  listPendingRebindFailures(): Promise<readonly PersistedIdentityRebindFailure[]>
  retryPendingRebinds(options?: { readonly failureId?: string }): Promise<RetryPendingRebindsResult>
}

// ═══ ctx.scheduler 契约 ═══

export const ScheduleType = {
  CRON: 'cron',
  ONCE: 'once',
} as const

export type ScheduleType = (typeof ScheduleType)[keyof typeof ScheduleType]

export const JobStatus = {
  ACTIVE: 'active',
  RUNNING: 'running',
  PAUSED: 'paused',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
} as const

export type JobStatus = (typeof JobStatus)[keyof typeof JobStatus]

export const MisfirePolicy = {
  SKIP: 'skip',
  CATCH_UP_ONCE: 'catch-up-once',
} as const

export type MisfirePolicy = (typeof MisfirePolicy)[keyof typeof MisfirePolicy]

export interface ScheduledJobRecord {
  readonly id: string
  readonly name: string
  readonly pluginId: string
  readonly scheduleType: ScheduleType
  readonly cronExpr: string | null
  readonly runAt: number | null
  readonly timezone: string
  readonly target: ChannelTarget | null
  readonly payload: Readonly<Record<string, unknown>>
  readonly status: JobStatus
  readonly nextRunAt: number | null
  readonly lastRunAt: number | null
  readonly lastError: string | null
  readonly retryCount: number
  readonly createdAt: number
  readonly updatedAt: number
}

export interface PersistentJobInput {
  readonly name: string
  readonly scheduleType: ScheduleType
  readonly cronExpr?: string
  readonly runAt?: number
  readonly timezone?: string
  readonly target?: ChannelTarget | null
  /** handlerKey 决定触发时由哪个已注册的持久化处理器执行 */
  readonly handlerKey: string
  readonly payload?: Readonly<Record<string, unknown>>
  readonly misfirePolicy?: MisfirePolicy
  readonly maxRetries?: number
}

export type PersistentJobHandler = (context: {
  readonly job: ScheduledJobRecord
  readonly signal: AbortSignal
}) => Awaitable<void>

export interface SchedulerService extends Service {
  /** 轻量内存级一次性延迟定时器（不落库，自动随插件卸载清理） */
  after(delayMs: number, fn: (signal: AbortSignal) => Awaitable<void>): Disposable

  /** 轻量内存级 Cron 定时任务（不落库，自动随插件卸载清理） */
  cron(
    cronExpr: string,
    fn: (signal: AbortSignal) => Awaitable<void>,
    options?: { readonly timezone?: string; readonly name?: string },
  ): Disposable

  /** 注册持久化任务处理器（与 scheduled_jobs.payload_json.handlerKey 对应） */
  registerHandler(handlerKey: string, handler: PersistentJobHandler): Disposable

  /** 创建落盘持久化 Cron 或一次性延迟任务 */
  schedulePersistent(input: PersistentJobInput): Promise<ScheduledJobRecord>

  /** 取消 / 暂停 / 恢复持久化任务 */
  cancel(jobId: string): Promise<boolean>
  pause(jobId: string): Promise<boolean>
  resume(jobId: string): Promise<boolean>

  /** 游标分页查询任务列表（供 /remind list 与 WebUI 调度看板） */
  listJobs(query?: {
    readonly pluginId?: string
    readonly status?: JobStatus
    readonly cursor?: string
    readonly limit?: number
  }): Promise<{ readonly items: readonly ScheduledJobRecord[]; readonly nextCursor: string | null }>
}
```

---

## 5. 数据结构、存储与配置项

### 5.1 数据库表对齐（严守单一写入属主）

- **`users`、`identities` 与 `identity_rebind_failures`**（`ctx.identity` 唯一写入属主，完整 DDL 见 [30-database-schema.md](../../30-data/30-database-schema.md#52-users--自然人逻辑主体)）：
  - `users`: `id`, `display_name`, `level`, `flags`, `locale`, `deleted_at`, `created_at`, `updated_at`
  - `identities`: `platform`, `platform_uid`, `user_id` (`FK → users.id ON DELETE RESTRICT`), `username`, `avatar_url`, `bound_at`, `updated_at`
  - `identity_rebind_failures`: `id`, `listener_name`, `from_platform`, `to_platform`, `merged_pairs_json`, `pairs_fingerprint`, `status` (`'pending' | 'resolved'`), `retry_count`, `last_error`, `created_at`, `updated_at`, `resolved_at`（含部分唯一索引 `idx_identity_rebind_pending_unique` 与队列索引 `idx_identity_rebind_status_updated`）
- **`scheduled_jobs`**（`ctx.scheduler` 严格唯一写入属主，完整 DDL 见 [30-database-schema.md](../../30-data/30-database-schema.md#57-scheduled_jobs--cron-与一次性延迟定时任务)）：
  - `id`, `name`, `plugin_id`, `schedule_type`, `cron_expr`, `run_at`, `timezone`, `target_json`, `payload_json`, `status`, `next_run_at`, `last_run_at`, `last_error`, `retry_count`, `created_at`, `updated_at`（含到期索引 `idx_scheduled_jobs_due`、插件索引 `idx_scheduled_jobs_plugin` 与僵尸租约回收部分索引 `idx_scheduled_jobs_running_lease`）
  - `payload_json` 内结构化携带 `{ handlerKey, misfirePolicy, maxRetries, createdByUserId, data }`，无需破坏既有 12 表核心 DDL 即可完整支撑重试与补跑语义。

### 5.2 配置项（`elysia.config.json` → `runtime` 段）

| 配置路径 | 类型 | 默认值 | 热更级别 | 说明 |
|---|---|---|---|---|
| `runtime.identity.autoProvisionUser` | `boolean` | `true` | **L0 热读** | 新平台账号首次发言是否自动建档 |
| `runtime.identity.cacheMaxSize` | `integer` (`256..100000`) | `10000` | **L2 重启** | `resolvePrincipal` LRU 缓存上限 |
| `runtime.identity.cacheTtlMs` | `integer` (`5000..600000`) | `60000` | **L2 重启** | 缓存单条生存时间 |
| `runtime.identity.bindCodeTtlMs` | `integer` (`30000..900000`) | `300000` | **L2 重启** | 绑定验证码有效期（默认 5 分钟） |
| `runtime.scheduler.tickIntervalMs` | `integer` (`500..10000`) | `1000` | **L2 重启** | 调度器心跳扫描周期 |
| `runtime.scheduler.defaultTimezone` | `string` | `'Asia/Shanghai'` | **L0 热读** | 默认 IANA 时区 |
| `runtime.scheduler.defaultMisfirePolicy` | `'skip' \| 'catch-up-once'` | `'catch-up-once'` | **L0 热读** | 崩溃/停机后默认补跑策略 |
| `runtime.scheduler.maxRetries` | `integer` (`0..10`) | `3` | **L0 热读** | 单次任务失败最大指数退避重试次数 |
| `runtime.scheduler.jobTimeoutMs` | `integer` (`1000..600000`) | `60000` | **L0 热读** | 单次处理器执行超时上限 |
| `runtime.scheduler.maxRemindersPerUser` | `integer` (`1..500`) | `20` | **L0 热读** | 防滥用：单用户允许同时活跃的提醒任务上限 |
| `runtime.scheduler.leaseTimeoutMs` | `integer` (`10000..3600000`) | `300000` | **L2 重启** | 崩溃重启后回收僵尸 `running` 任务的租约超时 |
| `runtime.scheduler.batchSize` | `integer` (`1..200`) | `20` | **L2 重启** | 单轮心跳扫描认领的最大到期任务数 |

---

## 6. 生命周期与并发/异常边界

### 6.1 生命周期与优雅停机

- **`ctx.identity`**：在 `ctx.effect` 中登记定时清理过期绑定验证码（每 `60s`）与注销回调集合；卸载时清空内存缓存与未决验证码；
- **`ctx.scheduler`**：
  - 在 `[Service.init]()` 先执行崩溃僵尸 `running` 回收与过期任务 `misfire` 扫描，再启动心跳循环；
  - 停机或 L1 重载时：先停止领取新任务，向正在执行的处理器发出 `AbortSignal` 并最多等待优雅收尾宽限（默认 `5s`），最后将未完成的内存定时器和处理器注册表干净释放；
  - **处理器暂缺降级**：如果持久化任务到期时其所属插件尚未启动或已停用（找不到 `handlerKey`），不直接删除任务，而是将其标记为 `paused`（或进入有限退避重试并记 `WARN`），等插件重新启用注册 `handlerKey` 后可恢复运行。

### 6.2 并发与异常边界

- **首次并发建档竞态**：同一新用户在 10ms 内连发 3 条消息或同时触发进房/送礼/发弹幕并发进入 `resolvePrincipal()` 与 `resolveOrCreateAccount()` → 两条入口复用同一套 `identities(platform, platform_uid)` 复合主键唯一约束幂等插入 + 同键单飞合并（In-Flight Promise Coalescing），确保只创建 1 条 `users` 记录，零孤儿行；
- **`flags` 并发写竞态**：全程 SQL 原子位运算 `flags | mask` 与 `flags & ~mask`，无读改写丢失；
- **多实例 / 心跳重叠竞态**：通过 `UPDATE scheduled_jobs SET status = 'running' WHERE id = ? AND status = 'active' AND next_run_at <= ?` 原子 CAS 抢占，确保同一触发点全集群最多执行 1 次；
- **用户注销下游监听失败**：`onUserRemoved` 中若某个下游监听器抛错，采用 `Promise.allSettled` 逐个隔离并打 `ERROR` 结构化日志（含 `userId`），绝不因某个下游插件故障阻断其他服务完成清理。

---

## 7. 关键测试验收场景

| 编号 | 场景名称 | Given（前置条件） | When（触发操作） | Then（预期验收结果） |
|---|---|---|---|---|
| **T-425-01** | 跨平台绑定防冒领全闭环 | 用户 A 在 Telegram 为 `admin(100)` | 1）A 调 `createBindCode` 拿码；2）QQ 账号 B 调 `redeemBindCode`；3）攻击者 C 复用同一码或连续猜错 5 次 | 2）B 成功绑定到 `userA.id` 且立即拥有 `admin` 权限与缓存生效；3）复用报码失效，连续错 5 次触发 10 分钟锁定 |
| **T-425-02** | `removeUser` 软删主表+物理删绑定+不越权写表 | 用户 A 绑定 QQ+TG、拥有 2 条 `permission_policies`、1 条模拟下游监听 | 调用 `ctx.identity.removeUser(userA.id)`，随后原 QQ 号重新发言 | `identities` 行物理消失、`users.deleted_at` 非空；`ctx.permissions` 通过回调清理策略；原 QQ 重新发言创建全新 `member` 用户，无主键冲突无权限复活；静态审计 0 处直接写 `agent_*` 表 |
| **T-425-03** | `users.flags` 并发原子位运算 | 用户初始 `flags = 0` | 并发发起 `setUserFlag(u, 1<<0, true)` 与 `setUserFlag(u, 1<<2, true)` 100 次 | 最终结果严格为 `(1<<0) \| (1<<2) === 5`，零 Lost Update |
| **T-425-04** | `resolvePrincipal` 并发单飞与缓存失效 | 新账号从未入库 | 同毫秒并发调用 `resolvePrincipal` 10 次；随后 `setUserLevel(u, 100)` 再查 | DB 仅插入 1 条 `users` + 1 条 `identities`；升级后下一次 `resolvePrincipal` 立即返回 `level === 100` |
| **T-425-05** | 调度器原子 CAS 防重复触发 | 写入 1 条到期 `once` 任务 | 同时手动触发 5 路并发 `pollAndExecuteDueJobs()` | 处理器恰好执行 **1 次**，最终 `status === 'completed'` |
| **T-425-06** | 失败指数退避与 Cron 自愈 | 注册前 2 次抛错、第 3 次成功的处理器 | 触发到期 `once` 与 `cron` 任务 | 前两次按指数退避延后并递增 `retry_count`，第 3 次成功并清零；若耗尽 3 次重试，`once` 置 `failed`，`cron` 推进到下一周期不永久死亡 |
| **T-425-07** | 崩溃重启 `skip` vs `catch-up-once` | 写入 1 条滞后 10 个周期的 `cron` 任务与 1 条遗留 `running` 僵尸任务 | 重启 `SchedulerService` | 僵尸任务被回收；`catch-up-once` 仅补跑 **1 次** 后推进到未来下周期；`skip` 零补跑直接推进到未来下周期 |
| **T-425-08** | 自然语言提醒端到端推送 | 注册 `scheduler.create_reminder` 并模拟 Agent 调用（“明早 9 点提醒大家开会”） | 到点推进虚拟时钟（含中途重建服务模拟重启） | 任务落盘含 `ChannelTarget`，到点后通过 `ctx.runtime.send(target, ...)` 准确将提醒推送回原群聊 |
| **T-425-09** | 非消息事件 `resolveOrCreateAccount` 并发幂等建档 | 全新 B 站观众 `(platform: 'bililive-open', platformUid: 'open_999')` 从未入库 | 同毫秒并发调用 `resolveOrCreateAccount`（模拟进房+送礼+SC）与 `resolvePrincipal`（模拟弹幕）共 8 次 | 复用同键单飞合并与唯一约束幂等插入：DB 严格仅产生 **1 条 `users` + 1 条 `identities`**，全部返回同一 `UserRecord.id` |

---

## 8. 设计权衡与常见误区

### 8.1 关键设计权衡

1. **为什么跨平台绑定验证码放内存 `PendingBindStore` 而不另建一张数据库表？**
   - 绑定验证码生命周期仅 5 分钟，属于纯瞬态安全凭证；如果落库反而增加了清理负担与表膨胀风险，重启时让用户重新 `/bind` 获取一次新码即可，既安全又让核心表结构克制在 12 张（含用于持久化跨重启身份合并改绑失败队列的 `identity_rebind_failures`）。
2. **为什么提醒工具选择“在 `ctx.scheduler` 里通过 `ctx.commands.register({ exposeAsTool: true })` 暴露”，而不是直接 `ctx.agent.registerTool`？**
   - 这严格守住了 **Monorepo 红线 2（L2 `@elysia-ai/runtime` 零反向依赖 L3 `@elysia-ai/agent`）**！同时带来了额外红利：人类既可以手敲 `/remind 9:00 开会` 零 Token 秒建提醒，也可以直接对 AI 说“明早 9 点提醒大家开会”，两条路径 100% 复用同一份 Zod 校验、同一份配额限流与同一套 `ctx.permissions` 权限检查。

### 8.2 开发者常见误区

- **误区 1：在注销用户或解绑时把 `identities` 也改成软删除**  
  ❌ 会直接导致 `(platform, platform_uid)` 唯一键永久锁死无法重绑，且任何漏写 `deleted_at IS NULL` 的查询都会引发“权限幽灵复活”。必须坚持 **`users` 软删 + `identities` 物理删**。
- **误区 2：在 `ctx.identity.removeUser()` 里顺手 `DELETE FROM agent_sessions`**  
  ❌ 严重违反红线 6（数据库表单一写入属主），会破坏活跃流、内存状态机与 `data/spills/` 文件回收。必须通过 `onUserRemoved` 通知各属主自行清理。
- **误区 3：在定时任务回调里闭包含有 `InboundSession`**  
  ❌ `InboundSession` 是瞬时的且无法序列化进 `scheduled_jobs`；定时推送永远只保存纯数据 `ChannelTarget` 到 `target_json`，到点调用 `ctx.runtime.send(target, ...)`。
- **误区 4：平台适配器收到礼物/SC/加群等非消息事件时，绕过 `ctx.identity` 直接 `INSERT INTO users / identities`**  
  ❌ 严重违反红线 6（单一写入属主）且会绕过单飞合并与缓存一致性，导致并发建档产生孤儿行或主键冲突；必须统一调用 `ctx.identity.resolveOrCreateAccount(input)`。

---

**关联文档**：
- 上一篇：[424 · 独立 Filter AST 引擎、O(1) 编译与动态规则](./424-filter-engine.md)
- 运行时首篇：[421 · 消息管线、瞬时会话与自发消息治理](./421-pipeline-and-session.md)
- 数据库契约：[数据库表结构全量 DDL](../../30-data/30-database-schema.md)
