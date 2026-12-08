# 424 · 独立 Filter AST 引擎、O(1) 编译与动态规则（Filter Engine）

> **文档归属**：`docs/40-modules/runtime/424-filter-engine.md`  
> **所属包**：`@elysia-ai/runtime`（L2） ｜ **核心服务键**：`ctx.filters`  
> **前置契约**：[Koishi 六大痛点复盘](../../00-overview/02-koishi-pain-points.md) · [权威事件与管线](../../20-conventions/21-events-and-pipeline.md) · [配置与密钥](../../20-conventions/22-config-and-secrets.md) · [数据库表结构](../../30-data/30-database-schema.md)

---

## 1. 一句话职责与通俗类比

**一句话职责**：`ctx.filters` 是一个彻底脱离数据库 ORM 的轻量纯函数 Filter AST 引擎（核心求值与编译内核 `< 200` 行），负责把插件的**静态 `entry.filter`** 与数据库的**动态 `channel_rules`** 编译为 O(1) 极速内存判定函数，焊接到 `InboundSession.prototype[Context.filter]` 上，并为 WebUI Dry-Run 沙箱提供逐节点可解释求值树。

**通俗类比**：
- 旧版过滤器相当于把**高速公路收费站的 ETC 识别器**寄生在**仓库进销存数据库（ORM）**里——结果因为表单多点出一个空白格 `{}`，整条 30 个群的白名单静默全瞎，私聊还能直接绕过栏杆闯进群白名单；
- Elysia-AI 的 `ctx.filters` 是一套**完全独立的航空安检门**：
  - 安装前先用 Zod 扫描图纸，任何残缺空节点 `{}`、写错类型的群号、可能卡死主线程的危险回溯正则，当场拒收；
  - 把 10,000 个群号白名单直接编译成哈希集合（`Set`），来车只需 O(1) 刷卡，毫秒无感；
  - 没带群号证件的私聊车辆遇到“群白名单”条件时，严格一律判为**不通过（`false`）**，绝不漏放；
  - 右侧自带**模拟验算面板（`explain()`）**，能把每一扇子安检门是绿勾还是红叉、实际读到了什么值，清清楚楚高亮给管理员看。

---

## 2. 包归属、服务键与依赖边界

| 维度 | 规范定义 |
|---|---|
| **所属核心包** | `@elysia-ai/runtime`（`packages/runtime/src/filters/`，架构层级 **L2**） |
| **提供服务键** | `ctx.filters`（`FilterService`） |
| **强依赖（`inject`）** | `['config', 'db'] as const` |
| **纯内核无依赖模块** | `packages/runtime/src/filters/ast.ts`（纯 TS + Zod，零数据库、零 Node I/O 依赖，可直接被单元测试与 WebUI 共享类型/验算契约） |
| **数据库表所有权** | **唯一写入属主**：`channel_rules` 表（动态作用域插件开关与附加 AST 规则） |
| **关键协作关系** | 1）`ctx.loader` 在加载带 `entry.filter` 的插件时调用 `ctx.filters.scope(pluginCtx, entry.filter)` 绑定静态过滤作用域；2）`InboundSession.prototype[Context.filter]` 在消息派发时调用 `ctx.filters.matchesContext(targetCtx, session)`；3）`ctx.webui` 调用 `explain()` 驱动 Dry-Run 沙箱并经 `ctx.filters` 读写 `channel_rules` |

---

## 3. 核心概念与工作机制

### 3.1 静态 + 动态双层过滤与预编译流水线

```mermaid
flowchart TD
    subgraph Static["静态层：elysia.config.json (entry.filter)"]
        S1["JSON AST 或 DSL 表达式\n(L1 条目加载时解析)"] --> S2["Zod 强校验\n• 拒绝空对象 {} 与空数组\n• 校验字段白名单与类型\n• 校验深度/节点上限与正则线性安全"]
        S2 --> S3["compile(ast)\n• in/nin 预编译为 Set 哈希集合 (O(1))\n• glob 预编译为线性匹配器\n• 生成零反射纯判定闭包"]
    end

    subgraph Dynamic["动态层：channel_rules 表 (L0 毫秒热生效，零 Fiber 重启)"]
        D1["群内指令 / WebUI 开关插件\n写入 channel_rules"] --> D2["Zod 校验 + compile(ast)\n原子刷新内存 CompiledRuleCache"]
    end

    IN["InboundSession 到达\nsession[Context.filter](targetCtx)"] --> E1{"1. 执行静态编译函数\nstaticFn(input)"}
    S3 --> E1

    E1 -- "false" --> BLOCK1["拦截 (false)\n静态边界不可被动态规则突破"]
    E1 -- "true" --> E2["2. 查找动态规则 (按最具体作用域命中)\nchannel > guild > platform > global"]
    D2 --> E2

    E2 -- "无动态规则" --> PASS["放行 (true)"]
    E2 -- "命中规则且 enabled = 0" --> BLOCK2["拦截 (false)\n该群已动态关闭此插件"]
    E2 -- "命中规则且 enabled = 1" --> E3{"3. 执行规则附加 AST\ndynamicFn(input)"}
    E3 -- "true" --> PASS
    E3 -- "false" --> BLOCK3["拦截 (false)"]
```

### 3.2 三大硬不变量（彻底根治 Koishi 痛点 6）

#### 不变量 1：严格空值语义（封死私聊穿透群白名单）

在求值器读取 `actualValue = readField(input, node.field)` 时，若 `actualValue === null || actualValue === undefined`：
- **所有比较、集合、字符串匹配算子一律严格返回 `false`**：包括 `eq`、`neq`、`in`、`nin`、`gt`、`gte`、`lt`、`lte`、`starts_with`、`contains`、`glob`、`regex`；
- **为什么连 `neq` 和 `nin` 对缺失字段也返回 `false`？** 举个真实事故：如果管理员写“排除测试群 `guildId != 'g_test'`”，希望在除测试群以外的其他群生效，若 `neq` 对 `undefined` 返回 `true`，所有私聊消息都会意外穿透进去！需要匹配空字段或私聊时，必须显式使用 `is_null(guildId)` 或 `eq(isDirect, true)`；
- 唯一对 `null` / `undefined` 返回 `true` 的算子只有 `is_null`；对非空值返回 `true` 的判空算子为 `not_null`。

#### 不变量 2：编译期强校验与 O(1) 预处理（零静默失效、万群无感）

1. **拒绝空对象 `{}` 与残缺节点**：
   - Zod Tagged Union 对每个 AST 节点做严格鉴别（`z.discriminatedUnion('op', [...])`）；
   - `and` / `or` 的 `children` 强制 `.min(1)`，不允许出现空数组或混入 `{}`；任何未填完的草稿只留在前端编辑态，绝不落盘。
2. **字段白名单与类型强校验**：
   - 合法字段目录显式枚举并绑定值类型（如 `platform`、`botId`、`guildId`、`channelId`、`userId`、`platformUid`、`text`、`locale` 为 `string`；`isDirect`、`isSelf`、`isBot`、`isMentionedSelf` 为 `boolean`；`principal.level`、`timestamp` 为 `number`）；
   - 一旦有人把 QQ 群号写成数字 `123456789` 而不是字符串 `'123456789'`，编译期直接报错 `FILTER_TYPE_MISMATCH` 并给出修复建议，杜绝线上静默全拦截。
3. **`Set` O(1) 预编译**：
   - 凡是 `in` / `nin` 节点，在 `compile()` 阶段将其 `values` 数组一次性构造成 `Set<string>`（或 `Set<number>`）；
   - 即使某运营插件配置了 **10,000 个群号**，每条消息匹配仅执行一次哈希表查找 `set.has(val)`，复杂度恒定 **O(1)**，实测耗时 `< 0.01ms`。
4. **复杂度上限**：
   - 最大 AST 嵌套深度 `MAX_FILTER_DEPTH = 16`；最大总节点数 `MAX_FILTER_NODES = 1024`；单个 `in/nin` 集合最大元素数 `MAX_FILTER_SET_SIZE = 50_000`；超出立抛 `FILTER_COMPLEXITY_EXCEEDED`。

#### 不变量 3：ReDoS 治理红线（绝不幻想 JS 主线程同步 `RegExp.test()` 超时！）

> **关键工程纠偏红线**：Node.js / V8 的事件循环是单线程的，同步调用 `RegExp.test(input)` 一旦陷入灾难性回溯（Catastrophic Backtracking，如 `(a+)+$`），整个 JS 主线程会被彻底卡死，**`setTimeout` / `AbortSignal.timeout` / 500 µs 计时器根本无法在主线程中途打断一条正在回溯的同步正则**！因此，**“给同步 `RegExp.test()` 设 500 µs 超时防 ReDoS”是彻头彻尾的伪方案，本系统严禁采用！**

Elysia-AI 的真实可落地防线：
1. **默认安全算子优先**：常规前缀、子串、通配匹配一律默认提供线性时间算子 **`starts_with`**、**`contains`**、**`glob`**（`*` 与 `?` 通配采用无回溯双指针线性算法，最坏时间复杂度严格 `O(n + m)`）；
2. **正则算子（`regex`）编译期线性门禁**：
   - 配置项 `runtime.filters.allowRegex` 默认可开启但**强制过编译期线性安全校验器**（静态解析正则 AST，硬性拒绝：嵌套量词如 `(a+)+`、重叠交替量词如 `(a|aa)+`、反向引用 `\1`、前后查找 lookaround `(?=...)` / `(?<=...)`，或接入 RE2 线性时间引擎）；
   - 同时硬性限制模式最大长度（`<= 256` 字符）与待测输入最大截断长度（`<= 4096` 字符）；
   - 未通过线性安全校验的正则在编译/保存期立刻抛出 `ElysiaError('FILTER_UNSAFE_REGEX')`，直接挡在配置门外。

### 3.3 静态 + 动态双层规则的清晰组合语义

为什么同时需要 `elysia.config.json` 的 `entry.filter` 和数据库的 `channel_rules`？
- **`entry.filter`（静态部署边界）**：写在配置文件里，适合决定“这个插件只跑在 OneBot 平台”或“只给测试环境用”，变动频率低，修改触发该条目的 **L1 子树重载**；
- **`channel_rules`（动态群级开关与细化规则）**：落在数据库里，适合运营人员在群里敲 `/plugin disable welcome` 或在 WebUI 勾选 500 个群开关，修改后只原子刷新内存编译缓存，**L0 毫秒生效，零插件 Fiber 重启**！

**组合规则（严格确定、无二义性）**：
1. **静态优先硬边界**：若条目配了 `entry.filter` 且求值为 `false`，直接返回 `false`（动态群开关不能把一个在静态层被禁止的平台强行打开）；
2. **动态层按作用域最具体匹配胜出**：查询该 `plugin_id`（以及全局入口通配 `plugin_id = '*'`）在以下 4 个作用域键中的最具体一条记录：
   - `channel` (`<platform>:<channelId>`) `>` `guild` (`<platform>:<guildId>`) `>` `platform` (`<platform>`) `>` `global` (`*`)；
3. **单条动态规则求值**：
   - 若命中记录的 `enabled === 0` → 返回 `false`；
   - 若命中记录的 `enabled === 1` → 若 `filter_json` 非空条件，则求值 `compiledDynamicAst(input)`；
4. **最终结果**：`finalMatched = staticMatched && globalDynamicMatched && pluginDynamicMatched`（清晰 `AND` 叠加，任何一步被拦截都在 `explain()` 中精准标出是“静态 `entry.filter`”还是“哪一条 `channel_rules.id`”拦截的）。

---

## 4. 核心 API 与契约定义

### 4.1 完整 Filter AST Zod Schema（100% 纯可擦除 TS）

```ts
import { z } from 'zod'

export const FilterField = {
  PLATFORM: 'platform',
  BOT_ID: 'botId',
  GUILD_ID: 'guildId',
  CHANNEL_ID: 'channelId',
  THREAD_ID: 'threadId',
  USER_ID: 'userId',
  PLATFORM_UID: 'platformUid',
  IS_DIRECT: 'isDirect',
  IS_SELF: 'isSelf',
  IS_BOT: 'isBot',
  IS_MENTIONED_SELF: 'isMentionedSelf',
  LOCALE: 'locale',
  TEXT: 'text',
  USER_LEVEL: 'principal.level',
  USER_LEVEL_ID: 'principal.levelId',
} as const

export type FilterField = (typeof FilterField)[keyof typeof FilterField]

const FilterFieldSchema = z.enum([
  'platform',
  'botId',
  'guildId',
  'channelId',
  'threadId',
  'userId',
  'platformUid',
  'isDirect',
  'isSelf',
  'isBot',
  'isMentionedSelf',
  'locale',
  'text',
  'principal.level',
  'principal.levelId',
])

const PrimitiveValueSchema = z.union([z.string(), z.number(), z.boolean()])

/** 全仓唯一权威 Filter AST 定义（同时导出 FilterNode 供 442 WebUI 与跨包契约直接消费） */
export type FilterAst =
  | { readonly op: 'and'; readonly children: readonly FilterAst[] }
  | { readonly op: 'or'; readonly children: readonly FilterAst[] }
  | { readonly op: 'not'; readonly child: FilterAst }
  | { readonly op: 'eq'; readonly field: FilterField; readonly value: string | number | boolean }
  | { readonly op: 'neq'; readonly field: FilterField; readonly value: string | number | boolean }
  | { readonly op: 'in'; readonly field: FilterField; readonly values: readonly (string | number)[] }
  | { readonly op: 'nin'; readonly field: FilterField; readonly values: readonly (string | number)[] }
  | { readonly op: 'gt'; readonly field: FilterField; readonly value: number }
  | { readonly op: 'gte'; readonly field: FilterField; readonly value: number }
  | { readonly op: 'lt'; readonly field: FilterField; readonly value: number }
  | { readonly op: 'lte'; readonly field: FilterField; readonly value: number }
  | { readonly op: 'starts_with'; readonly field: FilterField; readonly value: string; readonly ignoreCase?: boolean }
  | { readonly op: 'contains'; readonly field: FilterField; readonly value: string; readonly ignoreCase?: boolean }
  | { readonly op: 'glob'; readonly field: FilterField; readonly pattern: string; readonly ignoreCase?: boolean }
  | { readonly op: 'is_null'; readonly field: FilterField }
  | { readonly op: 'not_null'; readonly field: FilterField }
  | { readonly op: 'regex'; readonly field: FilterField; readonly pattern: string; readonly flags?: 'i' | '' }

export type FilterNode = FilterAst

export const FilterAstSchema: z.ZodType<FilterAst> = z.lazy(() =>
  z.discriminatedUnion('op', [
    z.object({ op: z.literal('and'), children: z.array(FilterAstSchema).min(1) }).strict(),
    z.object({ op: z.literal('or'), children: z.array(FilterAstSchema).min(1) }).strict(),
    z.object({ op: z.literal('not'), child: FilterAstSchema }).strict(),
    z.object({ op: z.literal('eq'), field: FilterFieldSchema, value: PrimitiveValueSchema }).strict(),
    z.object({ op: z.literal('neq'), field: FilterFieldSchema, value: PrimitiveValueSchema }).strict(),
    z.object({ op: z.literal('in'), field: FilterFieldSchema, values: z.array(z.union([z.string(), z.number()])).min(1) }).strict(),
    z.object({ op: z.literal('nin'), field: FilterFieldSchema, values: z.array(z.union([z.string(), z.number()])).min(1) }).strict(),
    z.object({ op: z.literal('gt'), field: FilterFieldSchema, value: z.number().finite() }).strict(),
    z.object({ op: z.literal('gte'), field: FilterFieldSchema, value: z.number().finite() }).strict(),
    z.object({ op: z.literal('lt'), field: FilterFieldSchema, value: z.number().finite() }).strict(),
    z.object({ op: z.literal('lte'), field: FilterFieldSchema, value: z.number().finite() }).strict(),
    z.object({ op: z.literal('starts_with'), field: FilterFieldSchema, value: z.string(), ignoreCase: z.boolean().optional() }).strict(),
    z.object({ op: z.literal('contains'), field: FilterFieldSchema, value: z.string(), ignoreCase: z.boolean().optional() }).strict(),
    z.object({ op: z.literal('glob'), field: FilterFieldSchema, pattern: z.string().min(1).max(256), ignoreCase: z.boolean().optional() }).strict(),
    z.object({ op: z.literal('is_null'), field: FilterFieldSchema }).strict(),
    z.object({ op: z.literal('not_null'), field: FilterFieldSchema }).strict(),
    z.object({
      op: z.literal('regex'),
      field: FilterFieldSchema,
      pattern: z.string().min(1).max(256),
      flags: z.enum(['', 'i']).optional(),
    }).strict(),
  ]),
)

export const FilterNodeSchema = FilterAstSchema
```

### 4.2 `FilterService`（`ctx.filters`）服务契约

```ts
import { Context, Service, type Disposable } from '@elysia-ai/kernel'
import type { InboundSession } from '../runtime/service.ts'

export interface FilterEvalInput {
  readonly platform?: string | null
  readonly botId?: string | null
  readonly guildId?: string | null
  readonly channelId?: string | null
  readonly threadId?: string | null
  readonly userId?: string | null
  readonly platformUid?: string | null
  readonly isDirect?: boolean | null
  readonly isSelf?: boolean | null
  readonly isBot?: boolean | null
  readonly isMentionedSelf?: boolean | null
  readonly locale?: string | null
  readonly text?: string | null
  readonly principal?: {
    readonly level?: number | null
    readonly levelId?: string | null
  } | null
}

export interface CompiledFilter {
  readonly ast: FilterAst
  readonly nodeCount: number
  evaluate(input: FilterEvalInput): boolean
  explain(input: FilterEvalInput): FilterExplainNode
}

/** 逐节点可解释求值树（直供 442 WebUI 前端 Dry-Run 沙箱逐节点红绿高亮消费） */
export interface FilterExplainNode {
  readonly op: FilterNode['op']
  readonly matched: boolean
  /** 叶子谓词节点涉及的字段名；逻辑组合节点（and/or/not）省略 */
  readonly field?: FilterField
  /** 实际从 FilterEvalInput 读取到的字段值（缺失时为 undefined） */
  readonly actualValue?: unknown
  /** 规则期望值、集合或匹配模式快照 */
  readonly expected?: unknown
  /** 人类可读的本节点命中/未命中解释说明 */
  readonly reason: string
  /** 组合节点（and/or/not）的子节点解释列表 */
  readonly children?: readonly FilterExplainNode[]
}

export const RuleScopeType = {
  GLOBAL: 'global',
  PLATFORM: 'platform',
  GUILD: 'guild',
  CHANNEL: 'channel',
} as const

export type RuleScopeType = (typeof RuleScopeType)[keyof typeof RuleScopeType]

export interface ChannelRuleRecord {
  readonly id: string
  readonly scopeType: RuleScopeType
  readonly scopeId: string
  readonly pluginId: string
  readonly enabled: boolean
  /** null 表示仅开关插件、不附带额外过滤条件 */
  readonly filter: FilterAst | null
  readonly updatedBy: string
  readonly updatedAt: number
}

export interface FilterService extends Service {
  /** 解析简写表达式字符串为标准 FilterAst（如 "platform == 'onebot' && guildId in ['1001']"） */
  parse(expr: string): FilterAst

  /** 强校验并预编译 FilterAst（in/nin 转 Set、安全线性正则校验、类型与深度校验） */
  compile(ast: FilterAst): CompiledFilter

  /** 快速求值已编译过滤器 */
  evaluate(compiled: CompiledFilter, input: FilterEvalInput): boolean

  /** 逐节点可解释求值，直供 WebUI Dry-Run 沙箱高亮 */
  explain(astOrCompiled: FilterAst | CompiledFilter, input: FilterEvalInput): FilterExplainNode

  /** 校验静态 AST 合法性并返回结构化错误列表（供 WebUI 实时红线校验） */
  validate(raw: unknown): { readonly valid: true; readonly ast: FilterAst } | {
    readonly valid: false
    readonly issues: readonly { readonly path: string; readonly code: string; readonly message: string }[]
  }

  /** 将静态 Filter 绑定到派生 Context，供 ctx.loader 装载 entry.filter */
  scope(parentCtx: Context, astOrExpr: FilterAst | string, pluginId?: string): Context

  /** 供 InboundSession.prototype[Context.filter] 调用：联合静态作用域与动态 channel_rules 判定 */
  matchesContext(targetCtx: Context, session: InboundSession): boolean

  /** channel_rules 动态规则管理（唯一写入入口，写库后 L0 毫秒刷新内存缓存） */
  setChannelRule(input: {
    readonly scopeType: RuleScopeType
    readonly scopeId: string
    readonly pluginId: string
    readonly enabled: boolean
    readonly filter?: FilterAst | null
    readonly updatedBy: string
  }): Promise<ChannelRuleRecord>

  deleteChannelRule(scopeType: RuleScopeType, scopeId: string, pluginId: string): Promise<boolean>

  listChannelRules(query?: {
    readonly scopeType?: RuleScopeType
    readonly scopeId?: string
    readonly pluginId?: string
  }): Promise<readonly ChannelRuleRecord[]>

  /** 供 WebUI Dry-Run：模拟某一插件在静态 filter + 动态 channel_rules 联合作用下的完整裁决树 */
  dryRunPlugin(pluginId: string, staticAst: FilterAst | null, input: FilterEvalInput): Promise<{
    readonly matched: boolean
    readonly staticExplain: FilterExplainNode | null
    readonly matchedDynamicRule: ChannelRuleRecord | null
    readonly dynamicExplain: FilterExplainNode | null
    readonly reason: string
  }>
}
```

---

## 5. 数据结构、存储与配置项

### 5.1 数据库表：`channel_rules`（`ctx.filters` 唯一写入属主）

严格对齐 [数据库表结构 DDL](../../30-data/30-database-schema.md#55-channel_rules--动态过滤器与插件开关规则)：

| 列名 | 类型（SQLite / PG） | 约束与语义 |
|---|---|---|
| `id` | `TEXT` | `PRIMARY KEY`（UUIDv7） |
| `scope_type` | `TEXT` | `CHECK (scope_type IN ('global', 'platform', 'guild', 'channel'))` |
| `scope_id` | `TEXT` | `global` 固定 `'*'`；其他如 `'onebot'` / `'onebot:g_1001'` / `'onebot:c_99'` |
| `plugin_id` | `TEXT` | 目标插件配置条目 `entry.id` 或包名；`'*'` 表示全局入口规则 |
| `enabled` | `INTEGER` / `SMALLINT` | `0`（禁用）或 `1`（启用） |
| `filter_json` | `TEXT` / `JSONB` | 标准化 `FilterAst` JSON；无附加条件时存哨兵 `'{"op":"all","children":[]}'`（仅此库表默认值表示“无额外动态条件”，人工提交空 `and/or` 或 `{}` 仍被 Zod 严格拒收） |
| `updated_by` | `TEXT` | 操作者标识（`user_id` / `'webui:admin'` / `'system'`） |
| `updated_at` | `INTEGER` / `BIGINT` | UTC 毫秒时间戳 |

> **内存缓存结构**：`FilterService` 在启动时通过 `idx_channel_rules_plugin_enabled` 一次性拉取全量 `channel_rules` 构建双层 `Map<pluginId, Map<scopeKey, CompiledDynamicRule>>`。每次 `setChannelRule` / `deleteChannelRule` 先写库成功，再原地原子更新内存 Map，**热路径 `matchesContext()` 100% 同步零数据库 I/O**！

### 5.2 配置项（`elysia.config.json` → `runtime.filters` 段）

| 配置路径 | 类型 | 默认值 | 热更级别 | 说明 |
|---|---|---|---|---|
| `runtime.filters.allowRegex` | `boolean` | `true` | **L0 热读** | 是否允许 `regex` 算子（开启时仍强制通过编译期线性安全检查；设为 `false` 则彻底禁用正则） |
| `runtime.filters.maxDepth` | `integer` (`4..32`) | `16` | **L0 热读** | Filter AST 最大嵌套深度 |
| `runtime.filters.maxNodes` | `integer` (`64..4096`) | `1024` | **L0 热读** | 单条 Filter AST 最大节点数 |
| `runtime.filters.maxRegexInputLength` | `integer` (`256..16384`) | `4096` | **L0 热读** | `regex` / `glob` 匹配时对超长文本的安全截断上限 |

---

## 6. 生命周期与并发/异常边界

- **冷启动预热**：`FilterService.[Service.init]()` 加载全部 `channel_rules` 并预编译；若库中某条历史脏数据无法通过 Zod 校验，打印 `ERROR` 日志并将该条规则降级为 **Fail-Closed（禁用该作用域，不影响其他健康规则加载）**；
- **零重入热路径**：`matchesContext(targetCtx, session)` 是纯同步函数（无 `async`/`await`），直接契合 Cordis v4 的同步 `[Context.filter](ctx): boolean` 协议，单次调用微秒级完成；
- **异常与权威错误码**：
  - `FILTER_SYNTAX_ERROR`（400）：字符串表达式词法/语法错误，携带行列偏移；
  - `FILTER_UNKNOWN_FIELD`（400）：引用未登记字段名，提示最相近的合法字段；
  - `FILTER_TYPE_MISMATCH`（400）：如 `guildId` 传入数字 `10086` 而非字符串 `'10086'`；
  - `FILTER_COMPLEXITY_EXCEEDED`（400）：超出最大深度、最大节点数或最大集合大小；
  - `FILTER_UNSAFE_REGEX`（400）：正则未通过编译期线性时间安全校验（含嵌套量词、反向引用、lookaround 或超长）。

---

## 7. 关键测试验收场景

| 编号 | 场景名称 | Given（前置条件） | When（触发操作） | Then（预期验收结果） |
|---|---|---|---|---|
| **T-424-01** | 严格空值防私聊穿透 | 编译 `eq(guildId, 'g_10086')` 与 `neq(guildId, 'g_test')` 与 `nin(guildId, ['g_bad'])` | 输入私聊消息 `{ isDirect: true, guildId: undefined }`（及防御性 `guildId: null`） | 三条过滤器 **100% 返回 `false`**；仅 `is_null(guildId)` 或 `eq(isDirect, true)` 返回 `true` |
| **T-424-02** | 拒收空对象 `{}` 与残缺 AST | 构造 `{ op: 'or', children: [{ op: 'eq', field: 'guildId', value: '1' }, {}] }` 或 `{ op: 'and', children: [] }` | 调用 `validate()` / `compile()` | 全部拒绝并返回精确路径错误，绝不出现静默返回 `undefined` |
| **T-424-03** | ID 类型防错（数字群号拦截） | 构造 `{ op: 'eq', field: 'guildId', value: 123456789 }` | 调用 `compile()` | 抛出 `FILTER_TYPE_MISMATCH`，明确提示 `guildId` 必须为字符串 |
| **T-424-04** | 万群 O(1) 性能压测 | 构造含 `10,000` 个群号的 `in(guildId, [...])` 叠加 4 层 `and/or/not` | 连续求值 `10,000` 次消息 | 正确率 100%，单次求值 P99 耗时 `< 0.05ms` |
| **T-424-05** | 编译期 ReDoS 拦截（非运行时超时） | 尝试编译 `regex(text, '(a+)+$')`、`regex(text, '([a-z]+)*b')`、`regex(text, '(a)\\1+')` | 调用 `compile()` | 编译期即刻抛出 `FILTER_UNSAFE_REGEX`；线性 `glob(text, '*告警*prod*')` 与安全正则 `^order-[0-9]{4}$` 编译通过并准确匹配 |
| **T-424-06** | `explain()` 逐节点高亮 | 构造 `and([eq(platform, 'onebot'), or([eq(guildId, 'g_1'), eq(guildId, 'g_2')])])` | 输入 `{ platform: 'onebot', guildId: 'g_9' }` 调用 `explain()` | 根节点 `matched: false`；`platform` 子节点 `matched: true, actualValue: 'onebot'`；`or` 与两个 `guildId` 子节点均为 `matched: false, actualValue: 'g_9'` |
| **T-424-07** | 静态 + 动态 L0 组合生效 | 插件静态配置 `platform == 'onebot'`，运行期调用 `setChannelRule({ scopeType: 'channel', scopeId: 'onebot:c_1', pluginId: 'p1', enabled: false })` | 分别发送 `onebot:c_1`、`onebot:c_2`、`telegram:c_1` 消息 | `onebot:c_1` 被动态规则毫秒拦截（零 Fiber 重启）；`onebot:c_2` 放行；`telegram:c_1` 被静态规则拦截（即使动态启用也无法突破） |

---

## 8. 设计权衡与常见误区

### 8.1 关键设计权衡

1. **为什么自己写 `< 200` 行 Filter AST 引擎，而不是复用数据库 ORM（或 Kysely / JSONLogic）？**
   - ORM 表达式引擎的职责是把条件翻译成 SQL，往往为兼容 SQL 三值逻辑或弱类型表单引入隐蔽陷阱（正是 Koishi 痛点 6 中 `minato` 返 `undefined` 与空值返 `true` 的元凶）。独立纯函数内核代码量不到 200 行，语义 100% 透明、零外部包袱、单测跑满 100% 分支覆盖率轻而易举。
2. **为什么默认提供 `glob` / `starts_with` / `contains`，而把 `regex` 严格限制在编译期线性子集？**
   - 95% 的 Bot 过滤场景只需要精确匹配、集合匹配、前缀或简单通配符；真正需要正则的场景几乎从不需要回溯或反向引用。用编译期静态线性校验代替不可能实现的“同步 JS 正则超时”，是从根源消灭 ReDoS 停服的唯一工程正解。

### 8.2 开发者常见误区

- **误区 1：试图用 `Promise.race([execRegex(), timeout(0.5)])` 防同步正则 ReDoS**  
  ❌ JS 是单线程事件循环，`RegExp.test()` 是同步阻塞调用，卡住时连 `timeout` 回调都进不了队列！必须在编译期拦死非线性回溯正则。
- **误区 2：为了在群里屏蔽一个插件去改 `elysia.config.json` 的 `entries[i].filter`**  
  ❌ 改 `entries[i].filter` 会触发该插件的 L1 重载；群级动态开关请写入 `channel_rules`（通过群命令或 WebUI 群配置面板），享受 L0 零重启生效。
- **误区 3：用 `not(eq(guildId, 'g_test'))` 期望同时放行其他群和私聊**  
  ❌ `eq(guildId, 'g_test')` 对私聊返回 `false`，再套一层 `not(...)` 就会把私聊反转为 `true`！如果你只想要“其他群但不含私聊”，请显式组合 `and([eq(isDirect, false), neq(guildId, 'g_test')])`。

---

**关联文档**：
- 上一篇：[423 · 两层动态权限模型与多 Bot 频道路由](./423-permissions-and-routing.md)
- 下一篇：[425 · 跨平台统一身份服务与定时/后台调度器](./425-identity-and-scheduler.md)
- 痛点复盘：[Koishi 六大痛点源码级复盘（痛点 6）](../../00-overview/02-koishi-pain-points.md#痛点-6过滤器前端交互不直观且超过-30-个条目时静默失效)
