# 422 · 统一指令系统、Command↔Tool 桥接与 i18n（Commands & i18n）

> **文档归属**：`docs/40-modules/runtime/422-commands-and-i18n.md`  
> **所属包**：`@elysia-ai/runtime`（L2） ｜ **核心服务键**：`ctx.commands`、`ctx.i18n`  
> **前置契约**：[插件与服务 API](../../20-conventions/20-plugin-and-service-api.md) · [权威事件与管线](../../20-conventions/21-events-and-pipeline.md) · [配置与密钥](../../20-conventions/22-config-and-secrets.md) · [数据库表结构](../../30-data/30-database-schema.md)

---

## 1. 一句话职责与通俗类比

**一句话职责**：`ctx.commands` 提供基于 **Zod 参数契约**的确定性 Bot 指令引擎（词法分词、子指令树、自动帮助、缺参补问、模糊纠错、平台原生斜杠命令同步，以及原生 `exposeAsTool` 元数据桥接）；`ctx.i18n` 提供支持**语言回退树、富消息元素同层插值与 L0 文案热覆盖**的多语言服务。

**通俗类比**：
- 把 **`ctx.commands`** 想象成餐厅的**标准化点菜系统**：同一张菜单（一份 Zod 参数 Schema），既可以直接由顾客按菜单编号点菜（人类敲 `/ban @张三 30m`），也可以在贴上“允许大厨代点（`exposeAsTool: true`）”标签后，直接交给 AI 管家帮顾客下单——不用给人类和大模型维护两套完全不同的菜单和两套权限规则；
- 把 **`ctx.i18n`** 想象成带**活字印刷插槽**的翻译模板机：它不仅能把文字按“顾客偏好 → 门店默认 → 总部默认”翻译成不同语言，还能直接在译文句子里安全嵌入 `<at/>`、图片、链接等富消息积木，而不会把富消息压扁成乱码字符串。

---

## 2. 包归属、服务键与依赖边界

| 维度 | `ctx.commands`（`CommandService`） | `ctx.i18n`（`I18nService`） |
|---|---|---|
| **所属核心包** | `@elysia-ai/runtime`（`packages/runtime/src/commands/`，**L2**） | `@elysia-ai/runtime`（`packages/runtime/src/i18n/`，**L2**） |
| **提供服务键** | `ctx.commands` | `ctx.i18n` |
| **强依赖（`inject`）** | `['config', 'runtime', 'permissions', 'filters', 'i18n', 'protocol'] as const` | `['config'] as const` |
| **与 Agent/融合层的边界** | **L2 零依赖 L3/L4**：`ctx.commands` 不导入 `@elysia-ai/agent`；它仅保存 `exposeAsTool` 契约并暴露 `listExposedTools()` 与 `onRegistryChange()`，由 L4 的 `ctx.fusion`（`@elysia-ai/bot-agent`）订阅并自动同步为 `ctx.agent` 工具 | 纯无状态文本/AST 渲染服务，可被 `runtime`、`agent`、`bot-agent` 与 `webui` 全栈消费 |
| **数据库表所有权** | 无独占数据库表（指令树与帮助元数据均随插件生命周期驻留内存）；权限校验委派 `ctx.permissions` | 无独占数据库表；语言偏好读取 `users.locale` 与 `channels.locale`（经 `session.locale`） |
| **挂接管线槽位** | 自动向 `ctx.runtime.middleware` 注册主解析器（`order: 100`）与模糊纠错兜底（`order: 900`） | 被 `InboundSession.t()` 与 `SessionUserError` 翻译器直接调用 |

---

## 3. 核心概念与工作机制

### 3.1 指令解析、执行与 Command↔Tool 桥接全景图

```mermaid
flowchart LR
    subgraph Human["人类聊天入口 (毫秒级确定性路径)"]
        H1["InboundSession\n(order: 100)"] --> H2["Element-Aware Tokenizer\n• 支持中英文引号\n• 保护 at / image 等富元素不被劈开"]
        H2 --> H3["指令树最长前缀匹配\n(支持别名与子指令如 'group ban')"]
        H3 --> H4["Zod 参数解析与类型转换\n(位置参数 + --option 标志)"]
        H4 -- "缺失必填项且启用 prompt" --> H5["session.prompt()\n交互式补问 (带超时与取消)"]
        H5 --> H4
        H4 -- "校验失败" --> H6["抛 SessionUserError\n自动生成用法提示"]
        H4 -- "校验通过" --> H7["ctx.permissions.check\n(principal, requiredCapabilities, scope)"]
    end

    subgraph Agent["自然语言 Agent 入口 (经 L4 ctx.fusion 桥接)"]
        A1["插件声明 exposeAsTool: true\n(toolDescription / riskLevel / args)"] --> A2["ctx.commands.onRegistryChange\n通知 ctx.fusion"]
        A2 --> A3["自动注册为 ctx.agent Tool\n(Zod Schema 100% 复用)"]
        A3 --> A4["LLM 发起 ToolCall\n穿五闸管道 G1→G2→G3→G4"]
        A4 --> H7
    end

    H7 -- "拒绝" --> DENY["抛 PERM_DENIED / 返回拒绝说明"]
    H7 -- "通过" --> EXEC["统一执行 CommandHandler\n(收到规范化 args + CommandInvocationContext)"]
    EXEC --> RES["人类端：直接返回 Fragment\nAgent 端：序列化为结构化 ToolResult"]
```

### 3.2 Element-Aware Tokenizer（保护富消息元素不被劈开）

传统纯文本 CLI 分词器（如直接对 `session.text.split(' ')`）在聊天机器人里极易翻车：用户昵称带空格、中文全角引号、`@某人` 被当成普通文本拆碎、或图片元素丢失。

Elysia-AI 的分词器直接消费 **`readonly Element[]`**（富消息 AST 数组）：
1. **元素原子保护**：遇到非文本元素（`<at id="u_1" name="Alice Smith"/>`、`<image url="..."/>`、`<quote/>`），**绝不将其序列化为纯文本再按空格切分**，而是作为独立的 `ElementToken` 原子保留，传给参数解析器直接映射为 `mention` / `image` 或用户 ID 字段；
2. **中英文引号无缝支持**：同时识别成对的半角双引号 `"..."`、半角单引号 `'...'`、中文弯双引号 `“...”`、中文弯单引号 `‘...’`，支持反斜杠转义（`\"`、`\\`）；引号内空白字符保持整体；
3. **短/长选项与 `--` 终结符**：识别 `--reason "广告刷屏"`、`--silent`、`--no-notify`、`-t 30m`，遇到独立 `--` 后所有剩余 Token 强制视为位置参数；
4. **未闭合引号保护**：引号未闭合时抛出 `SessionUserError('RUNTIME_COMMAND_INVALID_ARGS')` 并精准标出引号位置，不静默吞字。

### 3.3 Zod 参数域（告别割裂的私有 Domain DSL）

Koishi 时代自定义了一套 `<arg:user> [count:posint]` 字符串 DSL，开发者既要背一套私有语法，又无法复用到 Agent Tool 的 JSON Schema 上。Elysia-AI 统一采用 **Zod v4 Schema + 少量声明式元数据**：

- **同一份 Schema 干四件事**：
  1. **聊天文本解析与安全强转**：自动将字符串 Token 转为 `number`、`boolean`、`Date`/时长或 `Element`（内置轻量辅助 `cmdArgs.user()`、`cmdArgs.duration()`、`cmdArgs.channel()`、`cmdArgs.elements()`，底层仍是标准 Zod Schema 附带 `.meta({ kind: ... })`）；
  2. **自动帮助文档生成**：读取每个字段的 `.describe(...)`、是否 `.optional()`、`.default(...)` 与选项别名，自动拼装本地化 `/help <cmd>`；
  3. **自动交互补问**：若某必填字段标注 `.meta({ promptKey: 'cmd.ban.askReason' })` 且用户遗漏，指令引擎自动调用 `session.prompt()` 逐项追问；
  4. **零拷贝导出 Agent Tool**：因为参数本身就是标准 Zod Object，开启 `exposeAsTool: true` 后可直接转为大模型 Function Calling 的 JSON Schema，彻底消灭“指令一套参数、工具另一套参数”的两张皮维护噩梦！

### 3.4 原生 Command ↔ Tool 双向桥接机制

为了严格守住 **红线 2（L2 不反向依赖 L3/L4）**，桥接采用**元数据声明 + 融合层自动同步**设计：

1. **指令端声明（在任意插件中）**：
   - 仅需在 `ctx.commands.register({ ... })` 中开启 `exposeAsTool: true`，并补充可选自定义 `toolName?`（缺省时按规范自动生成 `cmd__<normalized_name>`，如 `'group ban'` → `'cmd__group_ban'`）、`toolDescription`、`riskLevel`（`'low' | 'medium' | 'high' | 'critical'`）与 `requiredCapabilities`；
   - 默认值永远为 `exposeAsTool: false`（**安全显式选择加入**，避免把未评估风险的旧指令意外暴露给大模型）。
2. **融合层自动同步（`@elysia-ai/bot-agent` 的 `ctx.fusion`）**：
   - `ctx.fusion` 监听 `ctx.commands.onRegistryChange(...)`，每当某插件注册或卸载 `exposeAsTool: true` 的指令时，自动在 `ctx.agent` 中按 `ExposedCommandToolDescriptor.toolName`（自定义名或默认 `cmd__<normalized_name>`）注册/注销对应工具；
   - 当 LLM 调用该工具时，经过 Agent 五闸管道（G1 Zod 校验 → G2 权限与守卫，复用同一 `requiredCapabilities` 与触发用户的 `Principal` → G3 高危审批 → G4 受控执行），底层调用 `ctx.commands.invokeProgrammatic(...)` 执行同一个 `handler`；
   - `handler` 通过 `invocation.source`（`'command' | 'tool' | 'slash'`）可感知调用来源：聊天端可返回富文本卡片，工具端自动将结果归一化为纯文本/结构化 JSON 回传模型。

### 3.5 交互式缺参补问、模糊纠错与平台原生斜杠同步

- **缺参补问（Interactive Prompt）**：
  - 当命令行缺少带 `promptKey` 元数据的必填参数，且 `invocation.source === 'command'` 时，引擎按字段顺序向用户发出提示并 `await session.prompt({ timeoutMs })`；
  - 用户回复 `'取消'` / `'cancel'` 或超时（默认 `60s`）时，优雅回复取消提示并中止指令执行，不抛出系统异常；
  - 当通过 `tool`（Agent）调用时，**严禁阻塞等待人类 `prompt()`**，直接返回 G1 校验错误让 LLM 自行补齐参数。
- **Levenshtein 模糊纠错建议**：
  - 在 `MiddlewareOrder.FALLBACK`（`order: 900`）挂载轻量纠错中间件；
  - 当消息携带明确指令前缀（如 `/hlep`）但未命中任何指令时，对**当前 `session` 有权限且 Filter 作用域命中**的可见指令名计算 Damerau-Levenshtein 编辑距离（最大距离 `<= 2` 且相似度 `>= 0.6`），返回最多 3 个候选建议（例如：“未找到指令 `/hlep`，你是不是想输入 `/help`？”）；
  - **安全细节**：纠错候选集**绝不泄露**当前用户无权访问或当前群已禁用的隐藏管理指令。
- **平台原生斜杠命令同步（Native Slash Sync）**：
  - `ctx.commands.syncNativeCommands(options?)` 收集所有声明 `nativeSlash: true` 且符合平台过滤作用域的顶层指令，将其 Zod 参数投影为平台中立的 `NativeSlashDescriptor[]`（名称、本地化描述、参数列表与选项类型）；
  - 交由 `ctx.protocol` 下发给支持原生斜杠菜单的适配器（Telegram `setMyCommands`、Discord Application Commands、飞书指令菜单）；
  - 适配器收到的原生交互事件（`protocol/interaction`）由 `ctx.commands` 统一接管并走相同的 Zod 校验与权限检查。

### 3.6 `ctx.i18n`：回退树、富消息同层插值与 L0 文案热覆盖

1. **三层 Locale 解析顺序**：
   - `user.locale`（来自 `Principal.locale`，用户个人设置）
   - `→ channel.locale`（来自 `channels.locale`，群/频道默认语言）
   - `→ runtime.defaultLocale`（来自 `elysia.config.json`，全局默认，如 `'zh-CN'`）
2. **BCP-47 语言回退树**：
   - 给定解析语言如 `zh-Hans-CN`，自动构建有序回退链：`['zh-Hans-CN', 'zh-CN', 'zh-Hans', 'zh', 'en']`（并支持别名规范化，如 `zh-SG → zh-Hans`、`zh-TW/zh-HK → zh-Hant → zh`）；
   - 按链条自左向右查 key，命中即停；全部未命中时返回 key 本身并记 `debug` 日志，绝不抛崩溃异常。
3. **富消息元素同层插值（Element-Aware Interpolation）**：
   - 文案支持 ICU 轻量变量插槽 `{name}`、`{count}` 以及轻量元素标签 `<at id="{userId}"/>`、`<b>{title}</b>`；
   - 如果传入的 `params.mention` 本身就是一个 `Element`（如 `h.at(userId)`），`ctx.i18n.renderElements(key, params, locale)` 会产出标准 `Element[]`（将文本片段与传入的 `Element` 在同一数组层级无缝拼接），**不会把 `Element` 变成 `[object Object]`**！
   - 同时保留纯文本快捷方法 `ctx.i18n.t(key, params, locale): string`，用于日志、帮助文本与 Agent Tool 输出。
4. **L0 运行时文案热覆盖**：
   - 管理员可在 `elysia.config.json` 的 `runtime.i18nOverrides` 中按 `{ [locale]: { [key]: template } }` 覆写任意插件默认话术（例如把“权限不足”改成二次元口癖）；
   - 监听 `config/reconciled` 后在内存中原子切换覆盖字典，**L0 毫秒生效，零插件重启**；查询优先级：`runtimeOverrides > pluginDict`。

---

## 4. 核心 API 与契约定义

```ts
import { Service, type Awaitable, type Disposable } from '@elysia-ai/kernel'
import type { Element, ChannelTarget } from '@elysia-ai/protocol'
import type { z } from 'zod'
import type { InboundSession, Fragment } from '../runtime/service.ts'
import type { Principal } from '../identity/service.ts'

export const ToolRiskLevel = {
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  CRITICAL: 'critical',
} as const

export type ToolRiskLevel = (typeof ToolRiskLevel)[keyof typeof ToolRiskLevel]

export const InvocationSource = {
  COMMAND: 'command',
  SLASH: 'slash',
  TOOL: 'tool',
} as const

export type InvocationSource =
  (typeof InvocationSource)[keyof typeof InvocationSource]

export interface CommandInvocationContext<TArgs> {
  readonly source: InvocationSource
  readonly commandName: string
  readonly args: TArgs
  readonly target: ChannelTarget
  readonly principal: Principal
  readonly locale: string
  readonly signal: AbortSignal
  /** 仅当 source === 'command' 或 'slash' 时存在；Agent Tool 调用时为 null */
  readonly session: InboundSession | null
  /** 便捷翻译（自动按当前 invocation.locale 渲染） */
  t(key: string, params?: Readonly<Record<string, unknown>>): string
  render(key: string, params?: Readonly<Record<string, unknown>>): readonly Element[]
}

export interface CommandArgMeta {
  /** 位置参数顺序（0 起）；未设置则作为 --option 具名选项 */
  readonly positional?: number
  /** 短选项单字符别名，如 'r' 对应 -r */
  readonly short?: string
  /** 缺失该必填参数时的交互补问 i18n 文案键 */
  readonly promptKey?: string
  /** 剩余全部尾部文本吸收（仅允许最后一个位置参数） */
  readonly rest?: boolean
}

export interface CommandSpec<TSchema extends z.ZodObject = z.ZodObject> {
  /** 指令规范名，支持空格分隔子指令，如 'group ban' */
  readonly name: string
  /** 可选触发别名，如 ['禁言'] */
  readonly aliases?: readonly string[]
  /** 描述文本或 i18n key */
  readonly description: string
  /** 同步 Zod Object Schema，统一驱动聊天解析、帮助生成与 Agent Tool */
  readonly args?: TSchema
  /** 执行所需的语义化权限能力点（零魔法数字！） */
  readonly requiredCapabilities?: readonly string[]
  /** 推荐默认角色标签（写入权限注册表供管理员首次开箱参考） */
  readonly defaultTier?: 'guest' | 'member' | 'moderator' | 'admin' | 'owner'
  /** 是否允许在私聊/群聊触发限制，默认不限 */
  readonly usage?: string
  /** 是否在 /help 和模糊纠错中隐藏 */
  readonly hidden?: boolean
  /** 是否同步注册为平台原生斜杠命令 */
  readonly nativeSlash?: boolean

  // ═══ 原生 Command ↔ Tool 桥接声明 ═══
  /** 显式选择暴露给 Agent 工具集，默认 false */
  readonly exposeAsTool?: boolean
  /** 可选自定义暴露给模型的工具名；缺省时按规范自动生成 `cmd__<normalized_name>`（如 `'group ban'` → `'cmd__group_ban'`） */
  readonly toolName?: string
  /** 面向大模型的工具语义说明（exposeAsTool=true 时必填） */
  readonly toolDescription?: string
  /** 风险分级，供 Agent 五闸管道 G2/G3 审批门使用，默认 'low' */
  readonly riskLevel?: ToolRiskLevel

  readonly handler: (
    ctx: CommandInvocationContext<z.infer<TSchema>>,
  ) => Awaitable<Fragment | Record<string, unknown> | void>
}

export interface ExposedCommandToolDescriptor {
  readonly commandName: string
  readonly toolName: string
  readonly description: string
  readonly argsSchema: z.ZodObject
  readonly requiredCapabilities: readonly string[]
  readonly riskLevel: ToolRiskLevel
  readonly ownerPluginId: string
}

export interface CommandRegistryChangeEvent {
  readonly kind: 'registered' | 'unregistered'
  readonly commandName: string
  readonly exposedTool: ExposedCommandToolDescriptor | null
}

export interface ProgrammaticInvokeInput {
  readonly commandName: string
  readonly rawArgs: Record<string, unknown>
  readonly target: ChannelTarget
  readonly principal: Principal
  readonly locale?: string
  readonly signal?: AbortSignal
  readonly source?: InvocationSource
}

export interface CommandService extends Service {
  /** 注册指令，自动绑定调用方 ctx.effect 与 Filter 作用域 */
  register<TSchema extends z.ZodObject>(spec: CommandSpec<TSchema>): Disposable

  /** 供内部与测试解析一条消息文本/元素流 */
  resolve(elements: readonly Element[], options?: { prefixes?: readonly string[] }): {
    commandName: string
    rawTokens: readonly unknown[]
  } | null

  /** 在入站会话中执行已解析的指令 */
  execute(session: InboundSession, input?: readonly Element[]): Promise<Fragment | null>

  /** 供 ctx.fusion (Agent Tool) / WebUI 以结构化参数直接调用指令，复用同一鉴权链 */
  invokeProgrammatic(input: ProgrammaticInvokeInput): Promise<{
    readonly ok: boolean
    readonly output: Fragment | Record<string, unknown> | null
    readonly text: string
  }>

  /** 列出所有暴露为 Agent 工具的指令契约（返回浅拷贝只读数组） */
  listExposedTools(): readonly ExposedCommandToolDescriptor[]

  /** 订阅指令注册表变动（供 ctx.fusion 自动双向同步） */
  onRegistryChange(listener: (event: CommandRegistryChangeEvent) => void): Disposable

  /** 将标记 nativeSlash=true 的指令同步至支持原生斜杠命令的平台适配器 */
  syncNativeCommands(options?: {
    readonly platform?: string
    readonly botId?: string
    readonly signal?: AbortSignal
  }): Promise<{ readonly syncedBots: number; readonly skippedBots: number }>

  /** 查询指令目录（支持按权限与作用域过滤，供 /help 与 WebUI 使用） */
  list(filter?: { readonly includeHidden?: boolean; readonly session?: InboundSession }): readonly {
    readonly name: string
    readonly aliases: readonly string[]
    readonly description: string
    readonly exposeAsTool: boolean
  }[]
}

export interface I18nService extends Service {
  /** 注册某语言的词典树（支持嵌套对象），自动随插件卸载移除 */
  define(locale: string, dict: Readonly<Record<string, unknown>>): Disposable

  /** 渲染纯文本译文（带语言回退树与 L0 覆写） */
  t(key: string, params?: Readonly<Record<string, unknown>>, locale?: string): string

  /** 渲染富消息元素数组（支持文案内 <at/> 与 params 中传入 Element 同层插值） */
  renderElements(
    key: string,
    params?: Readonly<Record<string, unknown>>,
    locale?: string,
  ): readonly Element[]

  /** 计算三层语言解析结果（user > channel > global） */
  resolveLocale(input: {
    readonly userLocale?: string | null
    readonly channelLocale?: string | null
  }): string

  /** 展开 BCP-47 回退链，如 'zh-Hans-CN' → ['zh-Hans-CN', 'zh-CN', 'zh-Hans', 'zh', 'en'] */
  getFallbackChain(locale: string): readonly string[]
}
```

### 4.1 典型写法：一份指令同时服务人类与 Agent

```ts
import { definePlugin, type Context } from '@elysia-ai/kernel'
import { z } from 'zod'

export default definePlugin({
  name: 'plugin-group-ops',
  inject: ['commands', 'i18n'] as const,
  apply(ctx: Context) {
    ctx.i18n.define('zh-CN', {
      groupOps: {
        askReason: '请输入发公告的正文内容（回复“取消”可中止）：',
        published: '已由 {operator} 发布群公告：{content}',
      },
    })

    ctx.commands.register({
      name: 'announce',
      aliases: ['公告'],
      description: '向当前群发布一条置顶公告',
      nativeSlash: true,
      requiredCapabilities: ['group.announcement.publish'],
      defaultTier: 'moderator',
      exposeAsTool: true,
      toolName: 'group_publish_announcement',
      toolDescription: '在当前聊天群发布一条正式群公告，适合管理员明确要求广播通知时调用',
      riskLevel: 'high',
      args: z.object({
        content: z
          .string()
          .min(1)
          .max(500)
          .describe('公告正文')
          .meta({ positional: 0, rest: true, promptKey: 'groupOps.askReason' }),
        pin: z.boolean().default(false).describe('是否同时置顶').meta({ short: 'p' }),
      }),
      handler: async ({ args, principal, render }) => {
        // 省略调用协议发公告逻辑...
        return render('groupOps.published', {
          operator: principal.displayName,
          content: args.content,
        })
      },
    })
  },
})
```

---

## 5. 数据结构、存储与配置项

### 5.1 内存数据结构

- **指令前缀树（Command Trie）**：按空格分词段索引主指令与子指令（如 `group` → `ban`），冲突注册（同名或同别名且作用域重叠）在注册时直接抛出 `ElysiaError('RUNTIME_COMMAND_CONFLICT')` 防止静默覆盖；
- **i18n 分层字典存储**：`Map<normalizedLocale, Map<flatKey, CompiledTemplate>>`，在 `define()` 时把嵌套对象展平并预解析插值槽位 AST，运行时渲染零正则反复编译；
- **L0 覆写层**：独立 `overrideStore` 在收到 `config/reconciled` 时整体原子替换引用，无读写撕裂。

### 5.2 配置项（`elysia.config.json` → `runtime` 段）

| 配置路径 | 类型 | 默认值 | 热更级别 | 说明 |
|---|---|---|---|---|
| `runtime.prefixes` | `string[]` | `['/', '.']` | **L0 热读** | 群聊/私聊触发指令的全局前缀列表 |
| `runtime.directNeedsPrefix` | `boolean` | `false` | **L0 热读** | 私聊场景是否必须带前缀才触发指令 |
| `runtime.fuzzySuggest.enabled` | `boolean` | `true` | **L0 热读** | 是否开启未知指令 Levenshtein 模糊纠错建议 |
| `runtime.fuzzySuggest.maxDistance` | `integer` (`1..3`) | `2` | **L0 热读** | 最大允许编辑距离 |
| `runtime.defaultLocale` | `string` | `'zh-CN'` | **L0 热读** | 全局兜底语言（BCP-47） |
| `runtime.fallbackLocale` | `string` | `'en'` | **L0 热读** | 最终回退根语言 |
| `runtime.i18nOverrides` | `Record<string, Record<string, string>>` | `{}` | **L0 热读** | 管理员自定义文案热覆盖表，保存即刻生效 |

---

## 6. 生命周期与并发/异常边界

### 6.1 可逆注册与插件热重载

- 每个通过 `ctx.commands.register()` 注册的指令自动挂载至调用方 `ctx.effect`：
  - 插件 L1 热重载或停用时，自动从指令 Trie 移除该指令，并触发 `onRegistryChange({ kind: 'unregistered', ... })`；
  - `ctx.fusion` 收到事件后同步从 `ctx.agent` 卸载对应工具，防止 LLM 调用到已下线插件的“幽灵工具”；
- 每个通过 `ctx.i18n.define()` 注册的语言包同样自动挂载至调用方 `ctx.effect`，卸载时干净回滚词条（如多插件提供同一 key，按注册栈自动恢复前一个有效定义）。

### 6.2 并发与取消边界

- **Zod Schema 严格同步**：遵循 `20-plugin-and-service-api.md` 红线 2，指令 `args` Schema 严禁包含异步 `.refine(async ...)`，避免阻塞解析器与破坏 JSON Schema 导出；
- **取消信号透传**：`handler` 收到的 `signal` 合并了“入站请求取消 / 超时 / 所属插件卸载信号”；长耗时指令必须向下游 I/O 透传 `signal`；
- **原生斜杠同步幂等防抖**：多插件在冷启动 100ms 内批量注册指令时，`syncNativeCommands()` 通过 `300ms` 防抖合并推送，避免触碰 Telegram/Discord 平台斜杠更新频控。

### 6.3 异常与错误码边界

| 异常场景 | 错误类型与错误码 | 处理方式 |
|---|---|---|
| 未找到指令 | `SessionUserError('RUNTIME_COMMAND_NOT_FOUND')` | 走模糊纠错或返回本地化提示，不打 `ERROR` 日志 |
| 引号未闭合 / 缺少必填参 / Zod 校验失败 | `SessionUserError('RUNTIME_COMMAND_INVALID_ARGS')` | 自动拼装本地化字段错误与简洁用法提示回复用户 |
| `exposeAsTool: true` 但未填 `toolDescription` 或含不支持 JSON Schema 转换的类型 | `ElysiaError('RUNTIME_COMMAND_INVALID_SPEC')` | 在 `register()` 阶段立刻失败（Fail-Fast），不等到上线后模型调用时才炸 |
| 权限校验不通过 | `SessionUserError('PERM_DENIED')` | 回复无权提示；若为 `tool` 路径则返回结构化拒绝结果供 Agent 告知用户 |
| `prompt()` 等待超时或被取消 | 正常返回 `null` | 指令框架发送本地化取消提示并体面结束 |

---

## 7. 关键测试验收场景

| 编号 | 场景名称 | Given（前置条件） | When（触发操作） | Then（预期验收结果） |
|---|---|---|---|---|
| **T-422-01** | 中英文引号与富元素保护 | 注册 `/kick <user> <reason>` | 输入 `[text('/kick '), at('u_42', '张 三'), text(' “多次 刷屏”')]` | `user` 精准拿到 `at('u_42')` 原子对象而非被拆成 `'张'` 与 `'三'`，`reason` 为 `'多次 刷屏'` |
| **T-422-02** | Zod 参数强转与自动帮助 | 注册带 `number` / `boolean` / `default` / `describe` 的指令 | 1）传非法数字 `/roll abc`；2）执行 `/help roll` | 1）抛 `RUNTIME_COMMAND_INVALID_ARGS` 返回字段级错误提示；2）自动生成完整中英文帮助文本 |
| **T-422-03** | Command↔Tool 同步与同权复用 | 插件注册 `exposeAsTool: true` 且 `requiredCapabilities: ['ops.restart']` 的指令 | 1）订阅 `onRegistryChange`；2）低权限用户经 `invokeProgrammatic`（`source: 'tool'`）调用 | 1）立即收到工具描述符且 JSON Schema 与 Zod 一致；2）复用 `ctx.permissions` 拒绝并返回 `PERM_DENIED`；插件卸载后收到 `unregistered` |
| **T-422-04** | 交互式缺参补问与取消 | 注册必填字段带 `promptKey` 的指令 | 1）缺参调用后在 2s 内回复正文；2）缺参调用后回复“取消”；3）超时不回复 | 1）自动补全参数并成功执行；2）提示已取消且不执行 `handler`；3）超时优雅退出且清理 waiter |
| **T-422-05** | 模糊纠错不泄密 | 注册公开指令 `help` 与仅管理员可见指令 `halt` | 普通成员发送 `/halp` | 仅建议 `/help`，绝不把无权访问的 `/halt` 泄露到建议列表中 |
| **T-422-06** | i18n 回退树与三层优先级 | 定义 `zh` 与 `en` 词典，未定义 `zh-Hans-CN`；频道设 `en-US`，用户设 `zh-Hans-CN` | 调用 `session.t('greeting')` | `resolveLocale` 命中用户层 `zh-Hans-CN`，沿回退树命中 `zh` 文案 |
| **T-422-07** | 富消息同层插值 | 文案为 `'欢迎 {who} 加入 {group}'` | 调用 `renderElements('welcome', { who: h.at('u_1'), group: '技术群' })` | 返回 `[text('欢迎 '), at('u_1'), text(' 加入 技术群')]`，无 `[object Object]` 污染 |
| **T-422-08** | L0 文案热覆盖 | 系统运行中，插件不重启 | 更新 `runtime.i18nOverrides['zh-CN']['perm.denied']` 并触发 `config/reconciled` | 下一次 `ctx.i18n.t('perm.denied')` 立即返回新文案，Fiber 零重载 |

---

## 8. 设计权衡与常见误区

### 8.1 关键设计权衡

1. **为什么不用自定义字符串语法（如 `cmd <a:int> [b:text]`）而坚持纯 Zod Object？**
   - 字符串语法在传统 Bot 时代看似简短，但在 Agent 时代存在致命硬伤：无法表达嵌套对象、枚举约束、字段级描述（大模型极其依赖 `.describe()` 理解参数含义），更无法直接复用到 MCP / Function Calling 的 JSON Schema 生态。统一用 Zod v4 后，人类命令、Agent 工具、WebUI 表单三端共用同一份单一真相。
2. **为什么默认 `exposeAsTool: false`，而不是把所有 Bot 指令自动喂给 LLM？**
   - 两个原因：一是**上下文窗口成本**（装了 40 个娱乐/管理插件若全部暴露，光 Tool 定义就能吃掉上万 Token 导致模型注意力退化）；二是**最小权限安全**（并非每个指令都适合模型自主触发，例如抽奖、整蛊或未编写清晰 `toolDescription` 的命令）。显式 `exposeAsTool: true` 让暴露面清晰可控。

### 8.2 开发者常见误区

- **误区 1：在指令 `handler` 里强假设 `session` 一定非空**  
  ❌ 当指令开启 `exposeAsTool: true` 并被 Agent 调用时，`invocation.session` 为 `null`！请通过 `invocation.target`、`invocation.principal` 和返回结构化值编写核心逻辑，仅在 `if (invocation.session)` 分支中做交互式 `prompt()`。
- **误区 2：用纯字符串拼接 `<at id="..."/>` 放进普通 `t()` 期望自动变成艾特**  
  ❌ `t()` 始终返回安全纯文本；需要输出含艾特、图片等富消息元素的本地化内容时，请使用 `render()` / `ctx.i18n.renderElements()`。
- **误区 3：在指令参数里用魔法数字控制权限**  
  ❌ 严禁写 `authority: 3`；请始终声明语义化 `requiredCapabilities: ['domain.action']` 与推荐 `defaultTier`。

---

**关联文档**：
- 上一篇：[421 · 消息管线、瞬时会话与自发消息治理](./421-pipeline-and-session.md)
- 下一篇：[423 · 两层动态权限模型与多 Bot 频道路由](./423-permissions-and-routing.md)
- 配置热更规范：[JSONC 配置契约、热更分级与密钥管理](../../20-conventions/22-config-and-secrets.md)
