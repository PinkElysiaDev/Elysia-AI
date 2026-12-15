# 统一错误码体系、结构化日志与 TypeScript 编码规范

> 本文档统一规范 Elysia-AI 的错误处理模型、全仓 9 域错误码表、结构化日志与自动脱敏规则，以及面向 Node ≥ 24.9 原生 type-stripping 的 TypeScript 编码红线。

---

## 一、一句话看懂本文档

大白话记住三条工程纪律：

> **1）错误分两类**：系统故障抛带标准错误码的 `ElysiaError`（记日志、可重试判断、映射 HTTP 状态），用户操作不当抛 `SessionUserError`（翻译成友善聊天提示，不把后台告警刷红）；
> **2）日志带标签且绝不漏密码**：基于 Cordis `LoggerService` + Pino + 1000 条内存环形缓冲，必带链路上下文并做字段名+密文值双保险擦除；
> **3）TS 代码 100% 纯净可擦除**：彻底杜绝 TypeScript 枚举关键字、装饰器与 CJS 遗留写法，让代码在 Node 24.9 原生裸跑零摩擦。

---

## 二、统一错误体系：`ElysiaError` 与 `SessionUserError`

### 2.1 为什么要把“系统错误”与“面向用户的预期错误”拆开？

在真实 Bot 生产环境里，最烦人的噪音之一就是：用户输错了一个指令参数、权限不够或者触发了冷却，结果控制台刷出一整屏带 30 行堆栈的 `ERROR` 报警，把真正的数据库宕机淹没了。

因此 Elysia-AI 明确划定两级异常基类：
- **`ElysiaError`**：所有框架与插件的统一根错误类。携带机器可读的稳定 `code`、所属 `domain`、对应的 `httpStatus`、`retryable` 标记、可选的 i18n 文案键 `userMessageKey`、结构化 `details` 与原生 `cause`。
- **`SessionUserError`**：继承自 `ElysiaError`，专用于**向聊天用户友好回复的预期业务错误**（如参数缺失、权限不足、触发频率限制、目标频道未绑定）。Runtime 管线捕获它后，**不打印 `ERROR` 级堆栈告警**（仅以 `debug` 级别留痕），直接通过 `ctx.i18n` 将 `userMessageKey` 翻译为用户当前语言并回复到聊天会话。

### 2.2 标准 TypeScript 实现契约

```ts
export const ErrorDomain = {
  KERNEL: 'kernel',
  CONFIG: 'config',
  PROTOCOL: 'protocol',
  RUNTIME: 'runtime',
  PERM: 'perm',
  FILTER: 'filter',
  AGENT: 'agent',
  TOOL: 'tool',
  WEBUI: 'webui',
} as const

export type ErrorDomain = (typeof ErrorDomain)[keyof typeof ErrorDomain]

export interface ElysiaErrorOptions {
  readonly code: string
  readonly domain: ErrorDomain
  readonly message: string
  readonly httpStatus?: number
  readonly retryable?: boolean
  readonly userMessageKey?: string
  readonly userMessageParams?: Readonly<Record<string, unknown>>
  readonly details?: Readonly<Record<string, unknown>>
  readonly cause?: unknown
}

export class ElysiaError extends Error {
  readonly code: string
  readonly domain: ErrorDomain
  readonly httpStatus: number
  readonly retryable: boolean
  readonly userMessageKey: string | undefined
  readonly userMessageParams: Readonly<Record<string, unknown>> | undefined
  readonly details: Readonly<Record<string, unknown>> | undefined
  readonly isUserFacing: boolean = false

  constructor(options: ElysiaErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'ElysiaError'
    this.code = options.code
    this.domain = options.domain
    this.httpStatus = options.httpStatus ?? 500
    this.retryable = options.retryable ?? false
    this.userMessageKey = options.userMessageKey
    this.userMessageParams = options.userMessageParams
    this.details = options.details
  }

  static is(value: unknown): value is ElysiaError {
    return value instanceof ElysiaError
  }
}

export interface SessionUserErrorOptions
  extends Omit<ElysiaErrorOptions, 'httpStatus' | 'retryable'> {
  readonly userMessageKey: string
  readonly httpStatus?: number
}

export class SessionUserError extends ElysiaError {
  override readonly isUserFacing = true

  constructor(options: SessionUserErrorOptions) {
    super({
      ...options,
      httpStatus: options.httpStatus ?? 400,
      retryable: false,
    })
    this.name = 'SessionUserError'
  }
}
```

### 2.3 错误码命名规范与 9 域核心错误码总表

**命名规则**：`<DOMAIN>_<CATEGORY>_<DETAIL>`，全部大写字母与下划线；一旦发布不得复用旧错误码表达不同语义。

| 域前缀 | 权威错误码 | HTTP 状态 | 可重试 | 典型触发场景与处理建议 |
|---|---|---|---|---|
| **`KERNEL_*`** | `KERNEL_INACTIVE_EFFECT` | 500 | 否 | 在 `UNLOADING` / `DISPOSED` 阶段注册新 effect 或监听器；检查清理函数 |
| | `KERNEL_SERVICE_UNAVAILABLE` | 503 | 是 | 必需服务尚未进入 `ACTIVE` 或已被卸载；检查 `inject` 声明或 `ctx.get(k, true)` |
| | `KERNEL_DEPENDENCY_CYCLE` | 500 | 否 | 插件或服务声明了循环依赖；按拓扑拆解依赖环 |
| | `KERNEL_RECONCILE_FAILED` | 500 | 否 | `ctx.loader` 对账子树失败，触发局部回滚与故障隔离 |
| **`CONFIG_*`** | `CONFIG_SYNTAX_ERROR` | 400 | 否 | `elysia.config.json` JSONC 语法损坏，附带 `file:line:column` |
| | `CONFIG_VALIDATION_FAILED` | 400 | 否 | Zod Schema 校验未通过，附带 `JSON Pointer` 与修复建议 |
| | `CONFIG_SECRET_NOT_FOUND` | 500 | 否 | `${secret:*}` 或 `${env:*}` 引用的密钥/环境变量不存在 |
| | `CONFIG_SECRET_PLAINTEXT` | 400 | 否 | 生产严格模式下，敏感字段直接填写了明文而非占位符 |
| | `CONFIG_WRITE_LOCKED` | 503 | 是 | Windows 杀毒锁重试耗尽导致配置原子 `rename` 失败 |
| **`PROTO_*`** | `PROTO_BOT_OFFLINE` | 503 | 是 | 目标 Bot 处于断线/重连中，消息无法即时发往外部平台 |
| | `PROTO_UNSUPPORTED_CAPABILITY` | 501 | 否 | 目标平台不支持该协议方法或富消息元素（如不支持交互按钮） |
| | `PROTO_RATE_LIMITED` | 429 | 是 | 触达外部聊天平台 API 限流，配合 `details.retryAfterMs` 退避重试 |
| | `PROTO_UPSTREAM_FAILED` | 502 | 是 | 外部聊天平台网关返回非预期错误或超时 |
| **`RUNTIME_*`** | `RUNTIME_MIDDLEWARE_MAX_DEPTH` | 500 | 否 | 入站中间件调用链超过硬上限 `MAX_DEPTH = 64`（疑似递归死循环） |
| | `RUNTIME_COMMAND_NOT_FOUND` | 404 | 否 | 用户输入了不存在的指令（`SessionUserError`） |
| | `RUNTIME_COMMAND_INVALID_ARGS` | 400 | 否 | 指令参数未通过 Zod 校验，返回自动生成的用法提示（`SessionUserError`） |
| | `RUNTIME_CHANNEL_ROUTING_CONFLICT` | 409 | 否 | 多 Bot 同群路由规则冲突，未确定主响应 Bot |
| **`PERM_*`** | `PERM_DENIED` | 403 | 否 | 主体缺少执行指令或工具所需的权限能力点（`SessionUserError`） |
| | `PERM_CAPABILITY_UNKNOWN` | 400 | 否 | 鉴权请求引用了未登记的权限能力点键名 |
| | `PERM_IDENTITY_UNBOUND` | 401 | 否 | 该操作要求绑定跨平台统一身份，当前会话尚未完成绑定 |
| **`FILTER_*`** | `FILTER_SYNTAX_ERROR` | 400 | 否 | `entries[i].filter` 的 Filter AST 表达式存在词法或语法错误 |
| | `FILTER_UNKNOWN_FIELD` | 400 | 否 | Filter 表达式引用了不支持的会话题字段或操作符 |
| | `FILTER_COMPLEXITY_EXCEEDED` | 400 | 否 | Filter AST 嵌套深度或节点数超过安全上限 |
| **`AGENT_*`** | `AGENT_TURN_CANCELLED` | 499 | 否 | 用户、管理员或系统卸载触发了 `AbortSignal`，Turn 确定性中止 |
| | `AGENT_MAX_STEPS_EXCEEDED` | 422 | 否 | 单轮 Turn 达到 `maxStepsPerTurn` 上限仍未收敛 |
| | `AGENT_CONCURRENCY_LIMIT` | 429 | 是 | 达到 `maxConcurrentTurns` 并发上限，请求进入 Durable Inbox 排队或退避 |
| | `AGENT_LLM_UPSTREAM_ERROR` | 502 | 是 | LLM Provider 返回 5xx / 网络中断 / 流式异常中断 |
| | `AGENT_APPROVAL_TIMEOUT` | 408 | 否 | 高危工具审批卡片在 `approvalTimeoutMs` 内未获批准，自动按拒绝收敛 |
| **`TOOL_*`** | `TOOL_NOT_FOUND` | 404 | 否 | LLM 幻觉调用了未注册的工具名，返回结构化错误供模型自纠 |
| | `TOOL_INVALID_INPUT` | 400 | 否 | 工具入参未通过 G1 Zod 校验，将可读校验错误回传给模型重试 |
| | `TOOL_GUARD_DENIED` | 403 | 否 | 工具调用被 G2 安全策略守卫拒绝 |
| | `TOOL_GUARD_MONOTONICITY_VIOLATION` | 500 | 否 | 严重安全违规：外层拦截器企图将 `deny` 翻案改写为 `allow` |
| | `TOOL_EXECUTION_TIMEOUT` | 504 | 是 | 工具在 G4 执行超时并已被 `AbortSignal` 强杀 |
| **`WEBUI_*`** | `WEBUI_UNAUTHORIZED` | 401 | 否 | 缺少或携带无效的控制台认证凭证（`Authorization: Bearer` 或 `elysia_session` Cookie） |
| | `WEBUI_FORBIDDEN` | 403 | 否 | 当前主体角色不足（例如 `observer` 调用 `owner` 写操作，或在 `auth.mode='token'` 下尝试账密登录） |
| | `WEBUI_RPC_METHOD_NOT_FOUND` | 404 | 否 | 调用了未注册的 WebUI RPC 方法或未匹配的 `/api/ext/*` 路由 |
| | `WEBUI_NOT_FOUND` | 404 | 否 | 查询的目标业务资源不存在（如会话、规则或策略记录不存在） |
| | `WEBUI_RATE_LIMITED` | 429 | 是 | `POST /api/auth/login` 连续登录失败触发 5 分钟 5 次防爆破锁定（锁定期 15 分钟） |

> **关于 WebSocket 断线补洞游标过期**：`WebuiWsGateway` 的有序事件回放环 `EventSeqRingBuffer` 默认容量为 **2000 帧**（配置范围 `200`–`20000`）。当客户端携带的 `lastSeq` 滑出 2000 帧回放窗口或服务端重启导致 `serverEpoch` 变化时，**不返回 HTTP 410**，而是在 `/api/ws` 通道内直接下发 `{ type: 'baseline_required', reason: 'cursor_expired' | 'epoch_changed', serverEpoch, clientBuildHash, currentSeq, baseline }` 控制帧并附带最新基线快照。完整控制面错误码清单见 [441-控制面与 RPC](../40-modules/webui/441-control-plane-and-rpc.md)。

---

## 三、结构化日志规范

### 3.1 日志架构：Cordis `LoggerService` + Pino Exporter + 1000 条环形缓冲

Elysia-AI 不在业务代码里直接 `import pino`，而是统一通过 Cordis 内置的 **`ctx.logger(scope)`** 写日志，底层在 `@elysia-ai/kernel` 中装配两个零依赖数据库的标准 Exporter：

1. **Pino Exporter**：
   - 生产环境输出单行 NDJSON（便于 Loki / ELK / Vector 采集）；
   - 开发环境自动接入紧凑彩色格式化输出，便于终端排障。
2. **1000 条内存环形缓冲（Ring Buffer）**：
   - 固定容量（默认 `1000` 条，可通过 `runtime.log.ringBufferSize` 调整），每条日志附带单调递增序号 `seq`；
   - 支撑常驻 `@elysia-ai/webui` 的实时日志控制台与 L2 断线补洞，**零数据库依赖**，数据库宕机时照样看得到完整崩溃现场！

### 3.2 六级日志使用语义

| 级别 | 数值 | 使用场景（大白话） | 生产默认开启 |
|---|---|---|---|
| `trace` | 10 | 逐帧协议包、逐个 LLM Token 分片、AST 求值细节（极高频，仅定向排查开启） | 否 |
| `debug` | 20 | 插件挂载细节、命中哪条中间件、`SessionUserError` 记录、缓存命中情况 | 否 |
| `info` | 30 | 关键业务里程碑：系统启动、Bot 上下线、配置 L0/L1 热更完成、Turn 开始与结束摘要 | **是** |
| `warn` | 40 | 可自愈异常或潜在风险：平台限流退避、开发模式发现明文密钥、L1 插件重载降级 | **是** |
| `error` | 50 | 必须关注的运行故障：未捕获异常、工具执行失败、数据库连接失败、审批系统异常 | **是** |
| `fatal` | 60 | 进程级不可恢复故障：核心配置无法启动、端口被占用导致守护进程即将退出 | **是** |

> Cordis 原生 `LoggerService` 提供 `error` / `warn` / `info` / `debug` 四档，`@elysia-ai/kernel` 在其基础上平滑扩展 `trace` 与 `fatal` 方法并统一映射至 Pino 级别。

### 3.3 必带结构化上下文字段

打日志严禁把一堆 ID 拼在乱七八糟的字符串里（例如 `"user 123 turn 456 failed"`），必须使用**结构化上下文对象**，确保跨服务、跨插件日志可一键串联过滤：

```ts
export interface LogContext {
  /** Cordis Fiber 唯一标识（由 ctx.logger 自动注入） */
  readonly fiberId?: string
  /** 插件名称或模块作用域（由 ctx.logger('scope') 自动注入） */
  readonly plugin?: string
  /** 全链路追踪 ID（贯穿入站消息 → Runtime → Agent → 工具 → 出站回复） */
  readonly traceId?: string
  /** 瞬时入站会话 ID */
  readonly sessionId?: string
  /** Agent 对话轮次 ID */
  readonly turnId?: string
  /** 可选业务补充字段 */
  readonly platform?: string
  readonly selfId?: string
  readonly channelId?: string
  readonly toolCallId?: string
}

// 推荐写法：在入口处派生带固定上下文的子 logger
const turnLogger = ctx.logger('agent').child({
  traceId: turn.traceId,
  sessionId: turn.sessionId,
  turnId: turn.id,
})

turnLogger.info({ step: 1, model: 'openai/gpt-5' }, 'agent step started')
```

### 3.4 双保险自动密钥脱敏规则

所有日志在离开进程（控制台、文件、1000 条环形缓冲、WebUI 推送）前，**强制经过两道脱敏闸门**：

1. **第一道：按字段名结构化擦除（Pino `redact`）**
   - 自动命中任意深度的敏感键名（大小写不敏感）：`*password*`、`*passwd*`、`*secret*`、`*token*`、`*apiKey*`、`*api_key*`、`*authorization*`、`*cookie*`、`*privateKey*`、`*private_key*`、`*credential*`，统一替换为 `"[REDACTED]"` 或 `"***"`。
2. **第二道：按已注册密钥原文 + 高熵特征全文扫描**
   - 即使某个第三方 SDK 把 API Key 拼进了纯文本 `Error.message`（例如 `"Request failed with key sk-proj-xxxxx"`），Secret Redactor 也会比对 `ctx.config` 注册的全部明文密钥值及常见凭证特征（`Bearer <token>`、`Basic <base64>`、`sk-*`、URL 内嵌 `user:pass@host`），在落盘与推送前强制替换为 `"***"`。其中 `Bearer` 扫描严格限定 RFC 6750 ASCII `b68` 字符集（遇到中文字符或标点即止，且保留 `"Bearer token"` / `"Bearer header"` 等普通英文说明词），避免误伤正常日志文案。

---

## 四、TypeScript 编码红线与工程风格

Elysia-AI 目标运行时为 **Node ≥ 24.9**，全仓坚持 **零运行时语法糖、原生 TypeScript type-stripping 100% 兼容**。

### 4.1 权威 `tsconfig.base.json` 核心配置

```json
{
  "compilerOptions": {
    "target": "ES2024",
    "lib": ["ES2024"],
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": false,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "rewriteRelativeImportExtensions": true,
    "noImplicitOverride": true,
    "noFallthroughCasesInSwitch": true,
    "skipLibCheck": true,
    "declaration": true,
    "declarationMap": true,
    "sourceMap": true
  }
}
```

### 4.2 四项关键取舍（为什么这样定？）

| 规范项 | 裁决 | 大白话原因 |
|---|---|---|
| **TypeScript `enum` / `const enum`** | **严禁使用** | 它们不是“纯类型”，需要编译器生成额外 JS 运行时代码或内联替换，Node 24.9 原生 type-stripping 和 `erasableSyntaxOnly: true` 直接报错拒绝执行；且 `const enum` 跨包发布极易引发版本内联漂移。 |
| **类/属性/参数装饰器语法** | **严禁使用** | 装饰器同样会改写运行时代码、违反 `erasableSyntaxOnly`，还会把依赖注入藏进隐式元编程黑盒里，破坏类型推导和堆栈可读性。 |
| **`isolatedDeclarations`** | **明确不开启** | 它要求给每一个导出函数/变量手写冗长的显式返回类型，和我们大量使用的 Zod 推断类型（`z.infer<typeof Schema>`）、Kysely 链式查询构建器高度冲突，只会制造大量重复样板代码；我们通过公共包入口类型声明 + `tsc --noEmit` 门禁即可兼顾类型安全与开发效率。 |
| **CommonJS 与动态清理模块缓存** | **严禁使用** | 全仓 `"type": "module"` 纯 ESM，依赖 Cordis v4 精确子树热重载和 L2 守护进程更新代码，绝不使用破坏 ESM 模块图语义的 CJS 遗留 hack。 |

### 4.3 合规替代模式与编码规范

#### 1. 用 `as const` 对象 + 联合类型替代枚举

```ts
export const TurnPhase = {
  PROCESSING_INPUT: 'processing_input',
  AWAITING_MODEL: 'awaiting_model',
  STREAMING: 'streaming',
  SCHEDULING_TOOLS: 'scheduling_tools',
  AWAITING_PERMISSION: 'awaiting_permission',
  EXECUTING_TOOLS: 'executing_tools',
  AGGREGATING_RESULTS: 'aggregating_results',
  COMPLETED: 'completed',
  ABORTED: 'aborted',
  ERROR: 'error',
} as const

export type TurnPhase = (typeof TurnPhase)[keyof typeof TurnPhase]
```

#### 2. 用静态只读字段替代装饰器

```ts
export class AuditService extends Service {
  static readonly provide = 'audit' as const
  static readonly inject = ['db', 'runtime'] as const
}
```

#### 3. 纯 ESM 导入与 `verbatimModuleSyntax`

- 所有相对路径导入必须携带明确文件扩展名（在源码中统一写 `.ts`，由 `rewriteRelativeImportExtensions: true` 在构建 `.d.ts`/`.js` 时自动重写为 `.js`，源码本身可直接被 Node ≥ 24.9 裸跑执行）；
- 纯类型导入**必须**使用 `import type`（或内联 `import { Service, type Context }`），由 `verbatimModuleSyntax: true` 强制检查，避免运行时产生无效空导入。

```ts
import { Service, type Context } from '@elysia-ai/kernel'
import { ElysiaError, ErrorDomain } from './errors.ts'
import type { TurnPhase } from './turn-phase.ts'
```

#### 4. `noUncheckedIndexedAccess` 防御性索引

开启 `noUncheckedIndexedAccess: true` 后，读取 `arr[0]` 或 `record[key]` 的类型会自动包含 `undefined`，强迫开发者显式处理空值，消灭一大半线上 `Cannot read properties of undefined` 崩溃：

```ts
const first = items[0]
if (!first) return null
```

#### 5. 轻量 Branded ID 规范（零运行时开销防串参）

聊天平台与 Agent 领域到处都是字符串 ID（`userId`、`channelId`、`guildId`、`sessionId`、`turnId`、`fiberId`），不小心把 `channelId` 传到 `userId` 参数里，普通 `string` 类型根本抓不出来。全仓统一使用轻量 Branded Type：

```ts
declare const kBrand: unique symbol

export type Brand<T, Name extends string> = T & { readonly [kBrand]: Name }

export type FiberId = Brand<string, 'FiberId'>
export type SessionId = Brand<string, 'SessionId'>
export type TurnId = Brand<string, 'TurnId'>
export type AccountId = Brand<string, 'AccountId'>
export type ChannelId = Brand<string, 'ChannelId'>
export type UserId = Brand<string, 'UserId'>

export function asTurnId(raw: string): TurnId {
  if (!raw.trim()) {
    throw new ElysiaError({
      code: 'AGENT_INVALID_TURN_ID',
      domain: ErrorDomain.AGENT,
      message: 'TurnId must be a non-empty string',
      httpStatus: 400,
    })
  }
  return raw as TurnId
}
```

#### 6. 异步资源释放与 `AbortSignal` 传递规范

- 禁止裸写无人看管的异步调用（Floating Promise）：所有后台异步任务必须 `await`、或显式挂载到带错误捕获的 `ctx.effect` 任务组中；
- 所有可取消操作必须合并上层取消信号、超时信号与插件生命周期信号：

```ts
export async function fetchWithBudget(
  url: string,
  options: { signal?: AbortSignal; timeoutMs?: number },
): Promise<Response> {
  const signals: AbortSignal[] = []
  if (options.signal) signals.push(options.signal)
  if (options.timeoutMs !== undefined) {
    signals.push(AbortSignal.timeout(options.timeoutMs))
  }
  const combined = signals.length > 0 ? AbortSignal.any(signals) : undefined
  return fetch(url, { signal: combined })
}
```

- 局部短生命周期资源优先使用标准 `Symbol.dispose` / `Symbol.asyncDispose`（`using` / `await using`），长生命周期插件资源统一挂接 `ctx.effect`。

---

## 五、PR 提交与质量门禁自查清单

在提交任何代码 PR 前，请确认全部通过以下检查：

- [ ] 所有抛出的框架/业务异常均继承自 `ElysiaError` 或 `SessionUserError`，错误码符合 9 域命名规范并在错误码表中登记。
- [ ] 向聊天用户展示的预期错误均使用 `SessionUserError` + `userMessageKey`，未在正常用户交互路径中打印无意义的 `ERROR` 堆栈。
- [ ] 所有日志均通过 `ctx.logger(scope)` 输出并携带结构化上下文（`traceId` / `sessionId` / `turnId`），严禁 `console.log` 进入生产包。
- [ ] 未出现任何明文密钥打印风险，敏感字段均走统一脱敏路径。
- [ ] `tsc --noEmit` 在 `strict` + `noUncheckedIndexedAccess` + `erasableSyntaxOnly` + `verbatimModuleSyntax` 下 0 报错。
- [ ] 代码中 0 处 TypeScript `enum` / `const enum`、0 处装饰器语法、0 处 CJS 模块缓存 hack、0 处星号通配符事件监听。
- [ ] 所有长耗时异步操作均已正确透传 `AbortSignal`，无未捕获的悬空 Promise。

---

**关联文档**：
- 插件与服务 API：[插件契约、核心服务登记表与 API 规范](./20-plugin-and-service-api.md)
- 事件与管线：[权威事件登记表与洋葱管线约定](./21-events-and-pipeline.md)
- 配置与密钥：[JSONC 配置契约、热更分级与密钥管理](./22-config-and-secrets.md)
- 测试与质量门禁：[测试策略与质量门禁](../50-engineering/50-testing-and-quality.md)
