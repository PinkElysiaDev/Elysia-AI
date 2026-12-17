# Koishi 六大痛点源码级复盘与根治方案

> **阅读导引**：Elysia-AI 立项的直接推力之一，是在 Koishi 真实生产运维中反复踩坑总结出的**六大核心痛点**。本文不做情绪化吐槽，而是拿着 Koishi 4.18.11、minato 3.7、`@koishijs/client`、`@koishijs/console` 与 `@koishijs/plugin-config` 的**一线真实源码**，逐条刨出深层根因，给出 Elysia-AI 的架构级根治方案与可量化验收标准。

## 全景速查表

| # | 原痛点摘要 | Koishi 真实源码根因（核心落点） | Elysia-AI 根治核心 | 权威落地文档 |
|---|---|---|---|---|
| **1** | 机器人自发消息被直接丢弃，无开关可控 | `@koishijs/core/src/middleware.ts:235` 硬编码 `if (session.selfId === session.userId) return` | 严格基于 `author.isSelf` + `selfMessagePolicy` 三态策略 + 中间件 `includeSelf` + 防回声跳数保护 | [21-事件与管线](../20-conventions/21-events-and-pipeline.md) |
| **2** | 权限等级写死五级，无法按需扩展 | `@koishijs/core/src/permission.ts:48-53` 硬编码 `Array(5)` + 生态遍地 `authority: 3` 魔法数字 | **可变动态等级表**（2 级起步自由增删）+ **语义化能力策略表**（`permission_policies`），检环严格 Fail-Closed | [30-数据库表结构](../30-data/30-database-schema.md) |
| **3** | `assignee` 认领简单粗暴，与过滤器重复 | `@koishijs/core/src/session.ts:240` 自动抢占 + `middleware.ts:212` 强制拦截 | 彻底移除强制认领拦截，升级为“全局默认 + 单群覆盖”四模式 `channelRouting`，主动群发另走发送路由 | [21-事件与管线](../20-conventions/21-events-and-pipeline.md) |
| **4** | `koishi.yml` 在 Agent 时代过于脆弱 | `@koishijs/loader` 绑死 YAML：缩进敏感、无引号群号强转 `number`、`~name:id` 与 `$` 元属性混排 | 原生 `elysia.config.json`（JSONC 注释/尾逗号兼容 + `$schema` 校验 + 原子写 + 结构化 `entries` + 密钥物理分离） | [22-配置与密钥](../20-conventions/22-config-and-secrets.md) |
| **5** | 众多修改频繁触发前端重启，体验极差 | **四层雪崩**：WS 断线强刷 & `_id` 变化强刷 + 改全局走 `fullReload()` 杀进程 + 随机 `Entry.id` 拉全屏遮罩 + `DataService` 无 Diff 覆盖 | **五招斩断雪崩**：控制面/数据面解耦、`ctx.webui` 禁依 `ctx.db`、增量补洞废除强刷、L0/L1/L2 热更分级、确定性前端 Entry ID | [10-总体系统架构](../10-architecture/10-system-architecture.md) |
| **6** | 过滤器交互不直观 + 30 条左右静默失效 | **三项实证源码 Bug + UX 缺失**：`k-filter.vue` 写 `{}` 污染 minato `$or` 为 `'json'` 返回 `undefined`；`comparator` 对空值返回 `true` 致私聊穿透；索引 `:key` 叠加 `watch` 错乱 | 独立 Filter AST 引擎（空值严格 `false`、`Set` O(1) 编译、Zod 拒空节点、禁危险回溯正则）+ 分组卡片/Tag Chips/Dry-Run 测试器 | [40-子模块分页总索引](../40-modules/40-index.md) |

---

## 痛点 1：机器人自发消息被直接丢弃，无开关可控

### 1.1 用户原痛点

> Koishi 直接在中间件入口把机器人自己发的消息一刀切丢弃，既不进中间件也不给插件感知机会；实际业务里常需要做消息审计、跨平台镜像同步、群聊旁听上下文补全或自身指令自测，至少应该提供可控开关。

### 1.2 Koishi 源码级真实根因

在 `koishi/packages/core/src/middleware.ts` 第 233~236 行，`_handleMessage` 的第一行逻辑就是硬编码短路：

```ts
// Koishi 历史源码摘录：packages/core/src/middleware.ts:233-235
// private async _handleMessage(session: Session) {
//   // ignore self messages
//   if (session.selfId === session.userId) return
```

这里有两层结构性缺陷：

1. **无条件早退，没有旁听与观测通道**：丢弃发生在构造中间件队列之前，连只读审计插件、日志插件或群聊上下文缓存插件都完全看不到“机器人自己刚说了什么”，导致 Agent 在群聊里经常“失忆”（只看到群友问了什么，看不到自己发出的其他插件回复）；
2. **仅靠 `selfId === userId` 隐式判断，容易被后人误写成过滤所有机器人**：如果把“过滤自发消息”和“过滤其他机器人的消息（`isBot`）”混为一谈，一旦群里有两个合作 Bot 或桥接机器人，就会把友军机器人误杀。

### 1.3 Elysia-AI 根治方案

Elysia-AI 在协议层（`@elysia-ai/protocol`）与运行时层（`@elysia-ai/runtime`）把“身份识别”与“处理策略”彻底拆开：

1. **身份字段严格区分 `author.isSelf` 与 `author.isBot`**
   - `author.isSelf: boolean`：**仅当发送者就是当前接收事件的 Bot 账号本身**时为 `true`，由适配器在协议归一化阶段精确判定；
   - `author.isBot: boolean`：标识发送者是否为任意机器人账号（包含友军 Bot）。**自发消息策略严禁读取 `isBot`**，绝不误伤他家机器人；是否忽略第三方机器人属于独立过滤器条件。
2. **全局 + 账号级三态 `selfMessagePolicy`**

```ts
export type SelfMessagePolicy = 'ignore' | 'observe-only' | 'passthrough'

export interface RuntimeSelfMessageConfig {
  /** 默认 'observe-only'：不触发指令与普通回复，但可被旁听缓冲与审计中间件观测 */
  selfMessagePolicy: SelfMessagePolicy
  /** 防回声保护：单条消息链路允许的最大自触发跳数，默认 2 */
  maxSelfEchoHops: number
}
```

- `'ignore'`：在入站管线入口直接忽略，仅记调试级指标；
- `'observe-only'`（**推荐默认**）：跳过常规指令解析与普通业务中间件，但仍投递给显式声明 `includeSelf: true` 的只读观测中间件（如审计日志、Agent 群聊旁听缓冲 `AmbientContext`）；
- `'passthrough'`：允许进入完整中间件与指令管线（适用于自测、双号联动或特殊自动化场景）。
3. **中间件显式选择加入 `includeSelf`**：普通业务中间件默认 `includeSelf: false`（免于意外循环），审计/旁听/测试插件通过 `ctx.runtime.middleware(fn, { includeSelf: true })` 显式接收自发消息。
4. **防回声跳数保护（Anti-Echo Guard）**：所有由本框架发出的消息在上下文追踪元数据中携带单调递增的 `echoHop` 计数（以及短窗口消息指纹去重）；在 `'passthrough'` 模式下，一旦 `echoHop > maxSelfEchoHops` 立即强制熔断并输出告警日志，彻底杜绝“自己回复自己”的死循环雪崩。

### 1.4 验证验收标准

- [ ] **策略三态单测**：同一条 `author.isSelf === true` 消息在 `ignore` / `observe-only` / `passthrough` 三种配置下，分别命中预期阶段且互不串台；
- [ ] **不误伤他家 Bot**：构造 `author.isSelf === false && author.isBot === true` 的第三方机器人消息，在 `selfMessagePolicy: 'ignore'` 下依然正常进入消息管线；
- [ ] **防死循环熔断**：在 `passthrough` 模式下注册一个无条件回显中间件，实测在第 `maxSelfEchoHops` 跳被强制熔断并记录审计告警，CPU 与发消息次数严格有界。

---

## 痛点 2：权限等级写死五级，粒度与数量无法由用户扩展

### 2.1 用户原痛点

> 刚起步的 Bot 只需要“普通用户 / 管理员”两级就够了，随着运营复杂化才逐步需要增加“版主 / 协管 / 超级管理员”等更多层级；但 Koishi 把权限写死成 0~4 五级，不同插件作者各自拍脑袋填 `authority: 2` 或 `authority: 3`，很快变成一锅谁也记不清的魔法数字粥。

### 2.2 Koishi 源码级真实根因

查看 `koishi/packages/core/src/permission.ts` 第 48~53 行：

```ts
// Koishi 历史源码摘录：packages/core/src/permission.ts:48-53
// this.define('authority:(value)', {
//   check: ({ value }, { user }: Partial<Session<'authority'>>) => {
//     return !user || user.authority >= +value
//   },
//   list: () => Array(5).fill(0).map((_, i) => `authority:${i}`),
// })
```

这里埋下了三个深层问题：

1. **等级数量硬编码**：`Array(5)` 把等级锁死为 `0..4`，管理员无法按业务阶段自由定义为 2 级、3 级或 8 级；
2. **数字语义漂移（魔法数字灾难）**：插件 A 觉得 `authority: 2` 是“群活跃成员”，插件 B 觉得 `authority: 2` 是“可以执行高危删库指令的协管”，管理员把用户升到 2 级就会发生难以预料的越权；
3. **缺少 Fail-Closed 环检测与能力统一治理**：Koishi 的 `permissions.subgraph()` 用 BFS 遍历 `depends` / `inherits`，但未把“插件注册能力点”与“管理员配置策略”彻底解耦，且在引入 Agent 工具与 WebUI 管理操作后，原数字等级根本无法承载细粒度风险分级与审批流。

### 2.3 Elysia-AI 根治方案

Elysia-AI 采用**“动态可变等级表 + 语义化能力策略表”双层权限模型**，由 `ctx.permissions` 统一治理 **Bot 指令、Agent 工具与 WebUI 控制动作**：

1. **第一层：用户自定义可变等级表（从简到繁自由演进）**
   - 等级列表存放在 `elysia.config.json` 的 `runtime.permissionLevels`（L0 热生效，无需重启）；
   - **默认开箱只需 2 级**（`member: 10`、`admin: 100`，附带 `blocked: 0` 封禁态），采用“稀疏整数权重（`rank`）”设计——后续想在普通用户和管理员之间插一个 `moderator: 50` 或在顶层加一个 `owner: 1000`，**完全不需要批量迁移现有用户的旧数字**！
   - 管理员可随时自由增删改等级名称与权重，没有任何 `5` 级上限。
2. **第二层：语义化能力点（Capability）与数据库策略表（`permission_policies`）**
   - **插件作者严禁硬编码魔法等级数字**！插件在注册指令或 Agent 工具时，只需声明**语义化能力名**（如 `group.announcement.publish`、`agent.shell.exec`、`command.ban`）与推荐默认门槛（例如 `defaultScope: 'member' | 'admin' | 'deny'`）；
   - 管理员在 WebUI 或通过命令把“能力点”绑定到任意等级、特定用户、特定群或特定角色，规则落盘至 `permission_policies` 表，`permission_policies.effect` 严格为 `'allow' | 'deny'`（遵循显式 `deny` 一票否决优先；高危审批由工具风险分级与 G3 审批经纪统一管理）。
3. **统一覆盖 + 检环严格 Fail-Closed**
   - 权限图支持能力继承（`inherits`）与前置依赖（`depends`）；
   - **检环硬红线**：在策略写入与运行时求值阶段执行显式环检测（DFS 三色标记），一旦发现继承环或依赖环，**立即返回 `DENY`（Fail-Closed）并记录高危告警**，绝不因静默跳过节点而误放行。

```ts
export interface PermissionLevelDef {
  id: string        // 如 'blocked' | 'member' | 'moderator' | 'admin'
  label: string     // 展示名，如 '普通成员' / '协管' / '管理员'
  rank: number      // 稀疏权重，如 0 / 10 / 50 / 100，支持自由插入中间层级
}

export type PolicyEffect = 'allow' | 'deny'
```

### 2.4 验证验收标准

- [ ] **2 级起步与无痛插级**：默认模板仅含 `blocked(0) / member(10) / admin(100)`；新增 `moderator(50)` 后，存量用户无需跑数据迁移即刻正确生效；
- [ ] **跨三端统一鉴权**：同一条 `permission_policies` 拒绝策略同时生效于 Bot `/cmd`、Agent 工具调用与 WebUI 管理端点；
- [ ] **环路 Fail-Closed**：人为构造 `cap.a -> cap.b -> cap.a` 循环依赖，策略写入 API 返回校验错误，强行灌库时运行时求值稳定返回 `deny` 而非死循环或放行。

---

## 痛点 3：`assignee` 频道认领机制简单粗暴，与过滤器作用重复

### 3.1 用户原痛点

> Koishi 的 `assignee`（频道认领）本意是防多号重复回复，但做法极其粗暴：哪个 Bot 先收到群消息，就把这个群永久写死认领给它，其他 Bot 进同一个群默认彻底哑巴；而且它和过滤器的拦截职责严重重叠，排查“为什么这个号在这个群不说话”时常常抓狂。

### 3.2 Koishi 源码级真实根因

这处痛点由两段源码联手造成：

1. **先到先得永久写库**：`koishi/packages/core/src/session.ts` 第 238~242 行，`observeChannel()` 发现数据库里还没有该频道记录时，若 `autoAssign` 为真，直接把当前收到消息的 `this.selfId` 写入 `channel.assignee` 并永久落库；
2. **中间件最前端硬拦截**：`koishi/packages/core/src/middleware.ts` 第 212 行，`attach` 中间件（排在所有插件过滤器与业务中间件之前！）直接写死：

```ts
// Koishi 历史源码摘录：packages/core/src/middleware.ts:212
// if (channel.assignee !== session.selfId && !session.stripped.atSelf) return
```

结果就是：哪怕运维人员在过滤器里把“Bot B 在群 10086 放行”配得明明白白，只要 Bot A 早 0.1 秒收过群 10086 的一条消息，`channel.assignee` 就锁死成了 Bot A，Bot B 永远在 `attach` 阶段被直接丢弃，连插件的过滤器都没机会执行！

### 3.3 Elysia-AI 根治方案

Elysia-AI 彻底废除 `channel.assignee` 的隐式先到先得强制拦截，将“入站多号协作路由”与“出站主动群发路由”彻底解耦，同时划清与过滤器的职责边界：

1. **职责一刀切清**：
   - **频道路由（`channelRouting`）**：只解决**“同一个群里有多个 Bot 账号时，由谁来响应入站消息”**；
   - **过滤器（`ctx.filters`）**：只解决**“某个插件/能力在哪些平台、群组、用户或时段启用”**；
   - **出站路由（`OutboundRouter`）**：主动通知、定时任务与审批卡片显式指定 `ChannelTarget`（含 `botId`）或使用明确配置的主发账号，绝不复用入站认领字段。
2. **四模式 `channelRouting`（全局默认 + `channels` 表单群可覆盖）**

| 模式 | 行为说明 | 适用场景 |
|---|---|---|
| **`shared`（默认）** | 同群所有已启用 Bot 均正常接收与响应，互不屏蔽 | 多个不同职能 Bot 共存（客服号 + 积分号 + AI 助手） |
| **`mention-only`** | 群聊中仅当消息显式 `@该 Bot` 或引用回复该 Bot 时才响应（旁听缓冲仍可按策略工作） | 活跃大群防刷屏、多助手按需点名 |
| **`primary-bot`** | 在 `channels` 表中显式指定主响应账号（`channels.routing_mode = 'primary-bot'`）；非主号仅在被显式 `@` 时响应 | 同类功能多号热备、明确主从分工 |
| **`exclusive-auto`** | 显式开启的兼容模式：自动协商单一主号响应，支持管理员在 WebUI 一键解除/换绑，绝不暗箱锁死 | 迁移旧 Koishi 单号独占习惯 |

3. **可观测诊断**：任意一条被 `channelRouting` 静默跳过的消息都会在 WebUI“消息诊断追踪”中留下清晰原因码（如 `ROUTING_SKIPPED: mode=primary-bot, primary=bot-a, current=bot-b`），告别“盲猜为什么不回消息”。

### 3.4 验证验收标准

- [ ] **默认多号共存**：两台同平台 Bot 加入同一测试群，在默认 `shared` 配置下发送普通指令，两台 Bot 均正常收到并按各自插件规则处理；
- [ ] **单群覆盖生效**：将测试群的 `channels` 表路由模式覆盖为 `primary-bot(bot-a)` 后，未 `@` 消息仅 `bot-a` 响应，显式 `@bot-b` 时 `bot-b` 正常响应；
- [ ] **出站不耦合**：关闭入站响应或切换路由模式后，绑定 `ChannelTarget(bot-b)` 的定时任务仍能准确经由 `bot-b` 发出消息。

---

## 痛点 4：YAML 单文件配置在 Agent 时代过于脆弱

### 4.1 用户原痛点

> `koishi.yml` 单文件配置理念直观，但 YAML 对空格缩进极度敏感、隐式类型强转防不胜防（例如 QQ 群号漏写引号就会被解析成 `number`，超过 53 位精度甚至直接失真）；再加上 `~plugin:id` 停用前缀与 `$if` / `$filter` 元属性和业务配置混排在一起，不仅人类手改易错，让 AI Agent 协助修改配置文件时更是频频改炸。

### 4.2 Koishi 源码级真实根因

在 `@koishijs/loader`（`packages/loader/src/shared.ts`）中，配置体系深度绑定在 `js-yaml` 与动态对象键名技巧上：

1. **YAML 隐式类型陷阱**：YAML 1.1/1.2 会把未加引号的 `123456789` 解析为数字、`yes/no/on/off`（YAML 1.1）或 `true/false` 强转布尔；实测中用户手写或 Agent 编辑白名单群号漏写引号，到了 `session.guildId`（字符串类型）严格相等 `===` 比较时，**静默全拦截且零报错**；
2. **结构混排对机械编辑极不友好**：停用插件要改键名加波浪号 `~adapter-qq:abc123`，启用又要删波浪号；元属性 `$filter`、`$if`、`$isolate` 与插件自己的业务字段塞在同一层级对象里，JSON Schema 难以严谨校验；
3. **写回丢注释 + 明文密钥**：`js-yaml.dump()` 每次写回都会把用户手写的所有注释和排版冲刷干净；同时所有 API Key、Bot Token 明文躺在主配置里，无法安全提交 Git 或分享排障。

### 4.3 Elysia-AI 根治方案

Elysia-AI 全面转向**结构化 JSONC + 强 Schema + 密钥物理分离 + 动态数据入库**的四位一体配置治理（详见 [22-配置与密钥](../20-conventions/22-config-and-secrets.md)）：

1. **主配置升级为 `elysia.config.json`（原生支持 JSONC）**
   - 原生兼容 JSONC（支持 `//`、`/* */` 注释与尾逗号），读写均采用 AST 级无损修改器（`jsonc-parser` 思路），**每次自动写回完整保留用户注释与排版**；
   - 括号显式界定层级、字符串一律强制双引号，彻底消除缩进漂移与 QQ 群号变数字问题，人眼与 LLM 编辑准确率大幅提升。
2. **清晰收敛的顶层结构，元信息与业务配置物理隔离**
   - 仅保留固定的顶层字段：`$schema`、`schemaVersion`、`runtime`、`database`、`webui`、`agent`、`entries`；
   - 插件条目不再用 `~name:id` 魔改键名，而是规范的对象数组/映射结构，启停只是一个布尔字段 `enabled`，过滤器在独立字段 `filter`，插件业务参数独占 `config` 字段：

```jsonc
{
  "$schema": "./node_modules/@elysia-ai/kernel/schemas/elysia.config.schema.json",
  "schemaVersion": 1,
  "runtime": {
    "selfMessagePolicy": "observe-only",
    "prefixes": ["/", "!"]
  },
  "database": {
    "dialect": "sqlite",
    "url": "file:./data/elysia.db"
  },
  "webui": {
    "host": "127.0.0.1",
    "port": 5140
  },
  "agent": {
    "defaultModel": "openai/gpt-5.2"
  },
  "entries": [
    {
      "id": "adapter-onebot-main",
      "plugin": "@elysia-ai/plugin-adapter-onebot",
      "enabled": true,
      "filter": { "op": "eq", "field": "platform", "value": "onebot" },
      "config": {
        "endpoint": "ws://127.0.0.1:3001",
        "accessToken": "${secret:onebot.mainToken}"
      }
    }
  ]
}
```

3. **密钥物理分离 + 原子写入 + 修订历史回滚**
   - 所有敏感凭据在主配置中只出现 `${secret:xxx}` 或 `${env:XXX}` 引用，真实密文存放在 `data/secrets.json`（文件权限收紧、默认 `.gitignore`）或环境变量，Agent 读取主配置排障时**永远接触不到明文密钥**；
   - 写入前先过 Zod + JSON Schema 双重校验，采用 `.tmp` + `fsync` + 原子 `rename` 落盘，并自动在 `config_revisions` 表中记录变更快照，支持一键回滚到任意历史版本；
   - 百群开关、动态黑/白名单等高频运营数据迁入 `channel_rules` 表，主配置文件始终保持清爽轻量。

### 4.4 验证验收标准

- [ ] **注释保留原子写**：含中文注释与尾逗号的 `elysia.config.json` 经 WebUI 修改某插件 `enabled` 字段后，原注释 100% 保留，且断电模拟（写临时文件中断）不破坏原文件；
- [ ] **强类型拒错**：往字符串群号字段写入数字或非法结构时，校验阶段立刻返回精确到 JSONPath 的错误提示，拒绝落盘；
- [ ] **密钥零泄露**：导出的诊断配置与 `config_revisions` 快照中，所有 `${secret:...}` 与 `${env:...}` 字段均保持占位符或脱敏态，零明文输出。

---

## 痛点 5：众多修改操作频繁触发前端重启，性能差体验也差

### 5.1 用户原痛点

> 在 Koishi 控制台里，改一下全局设置、切个数据库、甚至调几个插件配置，网页前端动不动就整页白屏刷新、弹窗掉线重连或弹出全屏加载遮罩，编辑到一半的状态丢光，性能和体验极差。

### 5.2 Koishi 源码级真实根因：四层雪崩链路

过去社区常把这个问题归咎于“某个插件写得不好”，但我们逐行翻查 `@koishijs/client`、`@koishijs/console`、`@koishijs/plugin-config` 与 `koishi` CLI 源码后，发现这是一条严丝合缝的**四层雪崩链路**：

```text
用户修改全局配置 / 数据库 / 插件配置
  │
  ├─► [Layer 2] @koishijs/plugin-config/src/shared/writer.ts:100-107
  │     reloadApp() 直接调 loader.fullReload() → 触发 worker process.exit(51)
  │     （直接杀进程重启，压根绕过了 app.accept()！）
  │
  ├─► [Layer 3] 业务插件缺少 accept() 级联 dispose 重建
  │     · Console 若与被重载作用域耦合/误依 DB，重建时生成新随机 _id
  │       （@koishijs/console/src/index.ts:50）
  │     · 任意带前端插件重启，Entry 分配新随机 id（console/src/entry.ts:14）
  │       → 前端卸载旧模块、重载 JS/CSS，拉起全屏 <k-status> Loading 遮罩
  │
  ├─► [Layer 1] 前端两处致命整页强刷代码
  │     · @koishijs/client/client/data.ts:77-88：
  │       WS close → 清空整个 store → 1s 后重连成功直接 .then(location.reload)！
  │     · @koishijs/client/client/plugins/loader.ts:72-75：
  │       检测到后端 Console 的 _id 变了 → 直接 window.location.reload()！
  │
  └─► [Layer 4] 广播无 Diff 全量覆盖重渲染
        · @koishijs/console/src/service.ts:27-32：DataService.refresh() 每次整包推全量
        · @koishijs/client/client/data.ts:41-43：store[key] = value 整块替换
        · loader.ts:98：{ deep: true } 深度侦听引爆大面积 Vue 重渲染
```

四层逐一源码佐证：

1. **Layer 1（前端粗暴强刷）**：
   - `@koishijs/client/client/data.ts:77-88`：`reconnect()` 在 WebSocket 断开瞬间把 `store` 里全部键置为 `undefined`，然后 `connect(ctx, callback).then(location.reload)`——只要后端晃动哪怕 50 毫秒，浏览器就被强制 `F5` 整页重刷；
   - `@koishijs/client/client/plugins/loader.ts:70-76`：后端 `Console` 实例的 `private id = Math.random().toString(36).slice(2)`（`@koishijs/console/src/index.ts:50`）作为 `_id` 随 `store.entry` 下发；只要 `this.backendId !== _id`，前端直接 `window.location.reload()`。
2. **Layer 2（改全局配置直接杀进程）**：
   - `@koishijs/plugin-config/src/shared/writer.ts:100-107`：`manager/app-reload` 调用 `reloadApp()` 写完配置后直接执行 `this.loader.fullReload()`，双进程架构下 worker 以退出码 `51` 退出并由守护进程重新拉起（`packages/koishi/src/cli/start.ts`）——改一个前缀等于重启整台服务，直接引爆 Layer 1。
3. **Layer 3（级联销毁 + 随机 Entry ID 全屏遮罩）**：
   - 插件未实现配置热接收时，微小改动即整株作用域销毁重建；如果前端入口的 `Entry` 重建，其 `id = Math.random().toString(36).slice(2)`（`@koishijs/console/src/entry.ts:14`）改变，前端 `LoaderService` 误以为是全新插件，卸载旧资源并置 `done.value = false`，触发 `@koishijs/client/app/status/status.vue` 拉起全屏 `<k-status>` 遮罩打断用户操作。
4. **Layer 4（无 Diff 全量广播）**：
   - `writer.ts:67` 监听到任何配置改动就调 `this.refresh()`，`DataService.refresh()`（`@koishijs/console/src/service.ts:27-32`）不做增量 Diff，直接向全部客户端广播整份大对象，前端 `store[key] = value` 整体替换触发全局重渲染。

### 5.3 Elysia-AI 根治方案：五招彻底斩断四层雪崩

1. **第一招：控制平面常驻，数据平面独立热更**
   - 宿主启动时将架构明确切分为**常驻控制平面**（`ctx.config`、`ctx.loader`、`ctx.webui`、Hono HTTP/WS 服务器）与**可热更数据平面**（`ctx.db`、`ctx.protocol`、`ctx.runtime`、`ctx.agent` 及所有业务插件）；
   - **`ctx.webui` 绝对不硬依赖 `ctx.db`！** WebUI 管理员鉴权独立读写本地 `data/webui-auth.json`（含 Argon2id/scrypt 密码哈希与签名密钥），仅将 `ctx.db` 声明为可选观测源（用于展示数据库健康态与查询业务表）。因此，同方言修改 `database.url` 或数据库驱动重连走 **L1 局部重载**，`ctx.webui` 始终在线、WS 连接零断连、登录态不丢；即便跨方言切换 `database.dialect`（SQLite ↔ PostgreSQL）走 **L2 退出码 `51` 受控重启**，WebUI 也保持登录态与草稿零刷新，待新 Worker 就绪后自动按游标补洞续接。
2. **第二招：废除一切前端强刷，改用游标增量补洞**
   - 前端 React 状态树（按域切片 Store）在 WS 瞬断时**绝不清空页面状态，绝不调用 `location.reload()`**；
   - 断线仅在顶部显示轻量非阻塞重连横幅，用户未提交的表单草稿完好保留；重连成功后客户端携带 `lastEventSeq` 发起增量补洞（Cursor Replay），仅拉取断线期间漏掉的 Delta 事件；仅当进程发生了显式 L2 升级导致游标失效时，静默做单 Store 局部重同步。
3. **第三招：三档热更分级（L0 / L1 / L2），彻底告别动辄 `exit(51)`**
   - **L0（热读值，零卸载）**：改全局指令前缀、自发消息策略、权限等级表、日志级别、Agent 默认参数等——`ConfigReconciler` 原子更新内存配置快照与 `elysia.config.json`，各服务实时读取新值，**零 Fiber 销毁、零连接抖动**；
   - **L1（局部 Fiber 重载）**：启停单个适配器/插件、同方言修改 `database.url`、修改单插件敏感连接参数——仅卸载并重建该插件及其严格下游的 Fiber，控制面与无关插件丝毫不受影响，WebUI WS 全程零断连；
   - **L2（显式进程重启，退出码 `51`）**：仅当跨方言切换 `database.dialect`（SQLite ↔ PostgreSQL）、修改 WebUI 监听端口/TLS 证书或升级原生二进制依赖时，走受控优雅重启（退出码 `51` 交由守护进程无缝拉起），前端零刷新并自动按游标补洞恢复。
4. **第四招：确定性前端插件 Entry ID + 静默热更新**
   - 插件注册的 WebUI 扩展点使用确定性标识 `pluginId + ':' + slotId`（附带资源内容哈希 `assetHash`），替代随机 `Math.random()`；
   - 后端业务插件 L1 重载时，只要前端静态资源的 `assetHash` 没变，客户端完全不卸载、不重载 JS/CSS，更**永远不弹出全屏 Loading 遮罩**。
5. **第五招：JSON Patch / 域切片事件流，取代全量广播**
   - 后端事件流按主题（`config.patch`、`plugin.delta`、`agent.stream`、`log.tail`）推送细粒度增量帧，前端采用订阅式精准重渲染，百个插件同时运行时列表滑动与编辑依然保持 60fps。

### 5.4 验证验收标准

- [ ] **改全局配置零重启**：在 WebUI 修改 `runtime.prefixes` 与 `runtime.selfMessagePolicy` 并保存，验证浏览器 `navigation.reload` 计数为 `0`、WS 断开次数为 `0`、在线 Bot 连接零掉线；
- [ ] **改数据库配置不断页**：同方言修改 `database.url`（如切换至另一 SQLite 文件）走 L1 局部重载，验证 WebUI 页面零刷新、鉴权态不失效、WS 全程不断线并实时呈现数据平面 Fiber 重建日志；跨方言切换 `database.dialect`（SQLite ↔ PostgreSQL）走 L2 退出码 `51` 受控重启，验证 WebUI 页面零刷新、保草稿并在新 Worker 就绪后自动按游标补洞恢复；
- [ ] **网络抖动保表单**：在过滤器或插件表单编辑中途人为断开 WS 3 秒再恢复，验证页面不刷新、已输入未保存内容 100% 保留，恢复后通过 `lastEventSeq` 自动追平状态；
- [ ] **单插件重载无遮罩**：重载某个业务插件 10 次，验证前端无全屏遮罩闪烁，无关页面组件重渲染次数为 `0`。

---

## 痛点 6：过滤器前端交互不直观，且超过 30 个条目时静默失效

### 6.1 用户原痛点

> Koishi 过滤器的“与 / 或 / 非”逻辑模型非常优雅，但存在两个严重问题：① 前端编辑器极不直观，用户根本看不出每个条件之间到底是“且”还是“或”，极易配错；② 当过滤器配置增长到 30 个左右条目时，整条过滤器莫名其妙失效（原本放行的全拦，或者全放行）。

### 6.2 Koishi 源码级真实根因：三项实证源码 Bug + UX 缺失

早先直觉很容易猜“是不是 30 条超过了某个数组上限？”，但通过本地全链路复现（`repro-filter.js` 实测 N=1~1000 写法干净时均正常）并逐行审计 `k-filter.vue`、`k-filter-expr.vue` 与 `minato` 源码，我们挖出了**三个极其隐蔽的真实源码级 Bug**——它们正是长列表（30+ 条）在真实运维中高频引爆静默失效的罪魁祸首！

#### Bug A（致命）：`k-filter.vue` 写入空对象 `{}` → 污染 `minato` 类型推导 → 整条 `$or` 返回 `undefined` 全盘失效！

一步步看真实源码的连锁反应：

1. 在 `@koishijs/components/client/form/k-filter.vue` 第 10 行与第 14 行，只要用户点一下“添加「与」条件”或“添加「或」条件”，组件立刻把一个**空对象 `{}`** 塞进配置数组：
   - 第 10 行：`@click="update({}, extract(layer, '$and').length, outer)"`
   - 第 14 行：`@click="update({}, 0, extract(modelValue, '$or').length)"`
2. 如果用户在长列表（30+ 条）里多点了一次添加忘记填、或者删改导致某一行没填完整，`k-filter-expr.vue:104`（`if (!operators[operator] || !value) return`）不会发出新值，这个 `{}` 就**静静留在了 `$or` 数组里并被写进 `koishi.yml`**！
3. 当消息到达、进入 `minato/src/eval.ts:260-265` 求值 `$or` 时：
   - 第 261 行调用 `Type.fromTerms(args, Type.Boolean)`（定义在 `minato/src/type.ts:74-76`）；
   - 正常的 30 条规则形如 `{ $eq: [{ $: 'guildId' }, '10086'] }`，因为是从 YAML 反序列化出来的普通对象，身上**没有** `minato` 内部的 `[Type.kType]` Symbol，所以 `Type.fromTerm()`（`type.ts:70`）给它们全部返回 `{ type: 'expr' }`；
   - 唯独那个残留下来的 `{}` 没有任何以 `$` 开头的键，`isEvalExpr({})` 为 `false`，于是落入 `Type.fromPrimitive({})`（`type.ts:54`），返回 **`{ type: 'json' }`**！
   - `Type.fromTerms` 的第 75 行 `find((type) => type.type !== 'expr')` 瞬间抓住了这个 `'json'`，于是**整条 `$or` 的推断类型被一颗老鼠屎污染成了 `'json'`**！
   - 回到 `minato/src/eval.ts:262-264`：`operators.$or` 只写了 `if (Field.boolean)`、`else if (Field.number)`、`else if (type === 'bigint')` 三个分支，**根本没有 `'json'` 分支，也没有 `else` 兜底！** 函数直接走到结尾返回 **`undefined`**（falsy）——**哪怕另外 30 条规则全匹配，整条 `$or` 过滤器也彻底静默失效、全盘拦死！**

#### Bug B（高危安全穿透）：`minato` 比较器对 `null/undefined` 返回 `true`，私聊穿透全部群白名单！

看 `minato/src/eval.ts` 第 180~186 行：

```ts
// minato 历史源码摘录：minato/src/eval.ts:180-186
// function comparator(key, callback) {
//   operators[`$${key}`] = (args, data) => {
//     const left = executeEval(data, args[0])
//     const right = executeEval(data, args[1])
//     if (isNullable(left) || isNullable(right)) return true
//     return callback(left.valueOf(), right.valueOf())
//   }
// }
```

`Eval.eq`、`ne`、`gt`、`gte`、`lt`、`lte` 全由 `comparator` 生成！这意味着：当你给插件配了一条白名单 `guildId == '10086'`（只想在群 `10086` 启用），**全网任意陌生人给你发私聊时**，私聊消息没有 `guildId`（`left === undefined`），第 184 行 `isNullable(left)` 直接 **`return true`**——白名单被私聊完全穿透！

#### Bug C（长列表错乱诱因）：`v-for` 索引 `:key` 叠加 `watch(entity)` 重置值

在 `k-filter.vue:4-5` 中，外层和内层列表全部使用数组下标作为 `:key`（`:key="outer"`、`:key="inner"`）；而在 `k-filter-expr.vue:90-95` 中，`watch(entity, () => { value.value = null; ... })` 会在字段变化时把当前 `value` 清空。当用户维护 30 条以上规则、在列表中间删除或调整某条时，Vue 复用下标对应的子组件实例，新旧 `props.modelValue` 切换触发 `entity` 变化进而清空 `value`，极易造成**数据串行或残留空 `{}` 节点**——直接引爆上面的 **Bug A**！

#### UX 交互硬伤

- 缺乏清晰的“分组卡片”与视觉连接线，用户分不清哪几条是同组 `AND`、哪几组之间是 `OR`，更不支持 `NOT` 取反组；
- `$in` / `$nin` 只是单个纯文本输入框，靠 `split(/\s*,\s*/g)`（`k-filter-expr.vue:107`）强拆，**粘贴含中文逗号或换行符的群号列表时全部粘连成一个超长字符串**，导致静默全拦截；
- 没有实时模拟测试（Dry-Run）能力，配完只能去真实群里碰运气试错。

### 6.3 Elysia-AI 根治方案

Elysia-AI 彻底剥离对数据库 ORM 表达式引擎的寄生依赖，在 `@elysia-ai/runtime` 中自建**独立、纯函数、强类型、可编译的 Filter AST 引擎**（服务键 `ctx.filters`），并配套重构 WebUI 过滤器工作台：

1. **强类型 Filter AST + Zod 写入强校验（根绝 Bug A）**
   - 定义封闭的 Tagged Union AST（严格遵循 `erasableSyntaxOnly`，不使用 `enum`）：

```ts
export type FilterNode =
  | { readonly op: 'and'; readonly children: readonly FilterNode[] } // 逻辑与 (AND)，空数组校验拒绝
  | { readonly op: 'or'; readonly children: readonly FilterNode[] }  // 逻辑或 (OR)，空数组校验拒绝
  | { readonly op: 'not'; readonly child: FilterNode }               // 逻辑非 (NOT)
  | { readonly op: 'eq' | 'neq'; readonly field: string; readonly value: string | number | boolean }
  | { readonly op: 'in' | 'nin'; readonly field: string; readonly values: readonly (string | number)[] }
  | { readonly op: 'gt' | 'gte' | 'lt' | 'lte'; readonly field: string; readonly value: number }
  | { readonly op: 'starts_with' | 'contains'; readonly field: string; readonly value: string; readonly ignoreCase?: boolean }
  | { readonly op: 'glob'; readonly field: string; readonly pattern: string; readonly ignoreCase?: boolean }
  | { readonly op: 'is_null' | 'not_null'; readonly field: string }
  | { readonly op: 'regex'; readonly field: string; readonly pattern: string; readonly flags?: 'i' | '' }
```

   - **空节点零容忍**：前端添加草稿行时仅存在于本地编辑态，未填完整的条件**绝不写入配置 AST**；后端 API 与 `ConfigReconciler` 入口均用 Zod 校验整棵 AST，发现任何空节点、未知字段或类型错配立刻拒绝保存并返回精确节点路径。
2. **严格三值/空值语义：缺字段一律返回 `false`（根绝 Bug B）**
   - 当待测消息缺少某个字段（如私聊消息的 `guildId === undefined`）时：
     - `eq` / `in` / `gt` / `gte` / `lt` / `lte` / `contains` / `regex` **一律返回 `false`**；
     - `neq` / `nin` 同样采用保守安全语义（缺失字段不等于任意非空值且不默认穿透，如需匹配私聊必须显式使用 `isDirect == true` 或 `is_null` / `not_null` 谓词），彻底杜绝私聊穿透群白名单。
3. **预编译执行器：`Set` O(1) 查找 + 禁危险回溯正则**
   - 配置生效时将 Filter AST 预编译为纯 JS 判定函数：
     - `in` / `nin` 的值数组预编译为 `Set<string>`，**无论列表有 30 条、300 条还是 5000 条群号，单次消息匹配复杂度恒定 O(1)**；
     - `regex` 操作符在编译期强制经过安全正则检测（拒绝嵌套量词等灾难性回溯模式，限制最大长度与超时保护），防止 ReDoS 拖垮消息管线。
4. **新一代 WebUI 过滤器工作台（根绝 Bug C 与 UX 硬伤）**
   - **稳定 UUID Key**：编辑器内每条规则与分组使用独立 `nodeId`（UUID）作为 React `key`，彻底消灭删改长列表时的状态错位；
   - **可视化分组卡片**：清晰展示 `满足全部条件（AND）` / `满足任一条件（OR）` / `排除以下条件（NOT）` 嵌套卡片，并实时自动生成一句**中文自然语言摘要**（例如：“当平台是 OneBot，且属于 [10086 等 52 个群]，且不是私聊时放行”）；
   - **Tag Chips + 智能批量粘贴**：`in` / `nin` 使用标签芯片组件，粘贴任意由**英文逗号、中文逗号、空格、制表符或换行符**分隔的百条群号，自动切分、去空格、去重并高亮显示重复项；
   - **内置 Dry-Run 模拟测试器**：右侧提供测试沙箱，可一键套用“典型私聊消息 / 指定群消息 / 管理员消息 / 自定义 JSON”模板，即时高亮每条子条件的命中结果（绿勾/红叉）与最终放行结论；
   - **静态骨架 vs 动态群规则分流**：超大规模、高频变动的群组开关推荐直接管理在数据库 `channel_rules` 表中，与静态插件 `filter` 清晰互补。

### 6.4 验证验收标准

- [ ] **空节点拒收**：尝试提交含 `{}` 或未填值的 AST，后端 Zod 校验返回 `400` 并精准指出节点路径，运行时永不出现静默失效；
- [ ] **空值零穿透**：规则 `guildId == '10086'` 面对 `guildId: undefined`（私聊消息）100% 返回 `false`；
- [ ] **长列表规模压测**：构建含 `100`、`500`、`2000` 个群号与复杂嵌套 `AND / OR / NOT` 的过滤器，正确率 100%，且单次求值 P99 延迟 `< 0.05ms`；
- [ ] **前端增删稳定性**：在 50 条规则的编辑器中连续随机删除中间 15 条并修改 10 条，剩余规则字段与值 100% 准确无串行；
- [ ] **批量粘贴与 ReDoS 防护**：粘贴混合中英文逗号与换行的 100 个群号自动解析为 100 个干净字符串标签；输入经典灾难性回溯正则 `(a+)+$` 在编译期被直接拦截并给出友好报错。

---

## 延伸阅读

- [01-项目定位与设计理念](01-vision-and-positioning.md) —— 回到顶层定位、四大项目取材矩阵与六大核心设计理念
- [03-全局统一术语表](03-glossary.md) —— 核对本文中出现的专业术语与易混淆概念辨析
- [21-权威事件与消息管线](../20-conventions/21-events-and-pipeline.md) —— 深入查看 `selfMessagePolicy`、`channelRouting` 与 Filter 执行时序
- [22-配置、热更分级与密钥](../20-conventions/22-config-and-secrets.md) —— 深入查看 JSONC 配置契约、L0/L1/L2 热更机制与密钥隔离设计
