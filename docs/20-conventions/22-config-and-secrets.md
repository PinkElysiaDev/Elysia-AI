# JSONC 配置契约、热更分级与密钥管理

> 本文档规定 Elysia-AI 的主配置文件 `elysia.config.json` 的权威顶层结构、JSONC 保注释原子写回策略、密钥隔离与脱敏红线、**L0 / L1 / L2 三级热更新分级**，以及配置错误精确定位标准。

---

## 一、一句话看懂本文档

大白话概括 Elysia-AI 的配置哲学：

> **配置文件改用能写注释的 JSONC（告别 YAML 缩进踩雷和把 QQ 号算成浮点数的噩梦）；所有密钥统统抽离进 `data/secrets.json` 或环境变量，主配置里绝不躺明文密码；改配置按影响范围分 L0 / L1 / L2 三级——小改动直接热读、插件和数据库改动精确子树重载且 WebUI 永远不掉线、仅端口或底包升级才做受控重启。**

---

## 二、为什么选择 JSONC + 严格 JSON Schema？

在 Koishi 时代，YAML 配置文件带来了大量高频排障事故。Elysia-AI 彻底抛弃 YAML，采用 **JSONC（JSON with Comments and Trailing Commas）+ 严格 JSON Schema**：

| 维度 | 传统 YAML 痛点 | Elysia-AI 的 JSONC 方案 |
|---|---|---|
| **缩进与语法陷阱** | 少敲两个空格就无声挂载到错误层级；`NO`、`on`、`off` 被偷偷转成布尔值；超长群号/消息 ID 被解析成精度丢失的浮点数。 | 标准 JSON 括号边界清晰，字符串、数字、布尔类型 100% 明确；仍允许写 `//`、`/* */` 注释与尾逗号，手写同样顺手。 |
| **插件实例与停用表达** | 用 `~plugin-name:abc123` 这类把“禁用状态 + 插件名 + 实例 ID”硬塞进对象键名的魔法语法，极难重构和静态校验。 | 顶层统一为标准数组 `entries: [...]`，每项拥有显式的 `id`、`plugin`、`enabled`、`group?`、`when?`、`filter?`、`config` 字段，一目了然。 |
| **编辑器体验** | 补全与类型提示高度依赖专用插件。 | 首行声明 `"$schema"`，VS Code / JetBrains / Neovim 开箱即享字段自动补全、中文悬浮文档与实时红线校验。 |
| **机器写回保护** | 常见做法是解析再整文件序列化，用户辛苦写的注释和空行一夜蒸发；Windows 上杀毒软件扫描还容易把文件写坏成 0 字节。 | 基于 `jsonc-parser` 的 `modify()` + `applyEdits()` 做**局部保注释增量编辑**，再配合**原子临时文件 + `rename` + Windows 锁重试**写盘。 |

### 机器安全写回四步闭环（`@elysia-ai/kernel` 强制实现）

当 WebUI 或 CLI 修改配置时，严禁使用 `JSON.stringify` 整文件覆写，必须走以下 4 步：

1. **保注释增量打补丁**：调用 `jsonc-parser` 的 `modify(rawText, jsonPath, newValue, formattingOptions)` 生成最小字符级编辑集，再用 `applyEdits(rawText, edits)` 产出新文本，原文件所有注释、空行、键顺序完整保留。
2. **预校验闸门**：对新文本先做完整 Schema 与密钥规范校验；任何错误立即中止，绝不落盘脏配置。
3. **滚动备份 + 同目录临时文件**：将旧文件备份到 `data/backups/config/elysia.config.<ts>.json`（默认保留最近 20 份），再把新内容写入同目录下的 `elysia.config.json.<pid>.<rand>.tmp` 并调用 `fileHandle.sync()` 刷盘。
4. **原子 `rename` 与 Windows 杀毒锁重试**：执行 `fs.rename(tmpPath, configPath)` 原子替换。针对 Windows 常见的 `EPERM` / `EBUSY` / `EACCES`（杀毒软件或搜索索引器短暂占用句柄），执行 **10 次线性退避重试**（第 `k` 次等待 `25 * k` ms，总退避窗口约 1.375 秒）；若仍失败则清理 `.tmp` 并抛出 `CONFIG_WRITE_LOCKED`。

---

## 三、`elysia.config.json` 权威顶层结构与完整示例

全仓 `elysia.config.json` 严格锁定 **8 个权威顶层键**：`$schema`、`schemaVersion`、`runtime`、`database`、`webui`、`agent`、`fusion`、`entries`。禁止在顶层随意追加未登记的私有键（根节点采用 Zod `.strict()` 校验）。

### 3.1 完整带注释 JSONC 示例

```jsonc
{
  // 1. JSON Schema 指针：支持编辑器智能补全与实时校验
  "$schema": "./node_modules/@elysia-ai/kernel/schemas/elysia.config.schema.json",

  // 2. 配置结构主版本号（用于跨大版本自动迁移）
  "schemaVersion": 1,

  // 3. 运行时全局配置（绝大多数为 L0 热读生效）
  "runtime": {
    "prefixes": ["/", "."],
    "nicknames": ["爱莉希雅", "爱莉", "Elysia"],
    "defaultLocale": "zh-CN",
    "selfMessagePolicy": "observe-only",
    "strictSecrets": true,
    // 两层动态权限第一层：用户可自由增删的稀疏权重等级表（L0 生效）
    "permissionLevels": [
      { "id": "blocked", "label": "已封禁", "rank": 0 },
      { "id": "member", "label": "普通成员", "rank": 10, "tierAlias": "member" },
      { "id": "admin", "label": "管理员", "rank": 100, "tierAlias": "admin" }
    ],
    // 多 Bot 频道路由全局默认策略（L0 生效）
    "defaultChannelRouting": {
      "mode": "shared",
      "fallback": "claim",
      "allowMentionOverride": true,
      "failoverGraceMs": 30000
    },
    "log": {
      "level": "info",
      "ringBufferSize": 1000,
      "file": {
        "enabled": true
      }
    }
  },

  // 4. 数据库配置（同方言改 url/pool 触发 L1 子树重载且 WebUI 不断连；跨方言改 dialect 触发 L2 受控重启）
  "database": {
    "dialect": "sqlite",
    "url": "file:./data/elysia.db",
    "pool": {
      "max": 10
    }
  },

  // 5. 常驻控制平面 WebUI 配置（改监听地址/端口/basePath/tls/ws.heartbeatMs/ws.replayBufferSize 触发 L2 受控重启；配置 webui.tls 时真实拉起 Node https.createServer）
  "webui": {
    "enabled": true,
    "host": "127.0.0.1",
    "port": 5140,
    "auth": {
      "mode": "token",
      "adminToken": "${secret:webui.admin_token}"
    }
  },

  // 6. Agent 内核全局默认参数（已清理无效 agent.memory.* / agent.mcp.* 及重复顶层扁平键，统一收敛至 agent.toolsSecurity.* 与 agent.compaction.*）
  "agent": {
    "defaultModel": "anthropic/claude-sonnet-4-5",
    "maxStepsPerTurn": 24,
    "maxConcurrentTurns": 8,
    "defaultTemperature": 0.7,
    "compaction": {
      "autoCompactRatio": 0.75,
      "keepTailTurns": 4,
      "maxReactiveCompactsPerTurn": 2,
      "reactiveCompactMinReclaimRatio": 0.15
    },
    "toolsSecurity": {
      "defaultToolTimeoutMs": 30000,
      "maxParallelToolsPerStep": 6,
      "approvalTimeoutMs": 300000
    }
  },

  // 7. Bot × Agent 融合层配置（大多数运行态参数为真 L0 热读；trigger.nicknames 缺省继承 runtime.nicknames ['爱莉希雅', '爱莉', 'Elysia']，按最长前缀优先匹配）
  "fusion": {
    "mode": "standard",
    "defaultRoutingMode": "channel_shared",
    "busyPolicy": "steer_or_followup",
    "trigger": {
      "directAutoReply": true,
      "mention": true,
      "replyToBot": true
    },
    "streaming": {
      "editThrottleMs": 700,
      "chunkMaxChars": 1800,
      "showToolSummary": true
    }
  },

  // 8. 声明式插件 / 适配器 / Provider 条目数组（统一扁平契约，拒绝 ~name:id 魔法键）
  "entries": [
    {
      "id": "adapter-tg-main",
      "plugin": "@elysia-ai/plugin-adapter-telegram",
      "enabled": true,
      "group": "adapters",
      "config": {
        "token": "${secret:telegram.main_bot_token}",
        "mode": "polling"
      }
    },
    {
      "id": "llm",
      "plugin": "@elysia-ai/plugin-llm",
      "enabled": true,
      "group": "providers",
      "config": {
        "sources": [
          {
            "sourceId": "openai",
            "displayName": "OpenAI",
            "enabled": true,
            "baseUrl": "https://api.openai.com",
            "apiKey": "${env:OPENAI_API_KEY}",
            "protocols": [
              { "protocolId": "openai-responses", "enabled": true }
            ],
            "models": ["gpt-5", "gpt-4.1"]
          }
        ],
        "customProtocols": {}
      }
    },
    {
      "id": "plugin-welcome-dev-group",
      "plugin": "@elysia-ai/plugin-welcome",
      "enabled": true,
      "group": "community",
      // when：控制该条目何时挂载（环境/特性开关条件）
      "when": "env.NODE_ENV !== 'test'",
      // filter：支持独立 Filter AST 对象（FilterNode）或表达式字符串，限制仅在指定平台与群组生效
      "filter": "platform == 'telegram' && guildId in ['g_1001', 'g_1002']",
      "config": {
        "greeting": "欢迎加入研发交流群！",
        "cooldownMs": 5000
      }
    }
  ]
}
```

### 3.2 权威 TypeScript 类型契约

```ts
export interface ConfigEntry {
  /** 全配置唯一稳定 ID（用于 WebUI 编辑、日志追踪与子树精确重载） */
  readonly id: string
  /** 插件包名或本地相对路径（纯 ESM 入口） */
  readonly plugin: string
  /** 显式开关，彻底取代 ~plugin 魔法前缀 */
  readonly enabled: boolean
  /** 可选逻辑分组名，用于 WebUI 折叠展示与批量启停 */
  readonly group?: string
  /** 可选挂载条件表达式（按启动环境或特征位决定是否加载） */
  readonly when?: string
  /** 可选 Filter AST 对象（FilterNode）或表达式字符串，自动编译并绑定到该插件的 Context 作用域 */
  readonly filter?: FilterNode | string
  /** 插件自身配置对象，交由插件导出的同步 Zod Config Schema 校验 */
  readonly config: Record<string, unknown>
}

export interface ElysiaRootConfig {
  readonly $schema?: string
  readonly schemaVersion: 1
  readonly runtime: RuntimeConfig
  readonly database: DatabaseConfig
  readonly webui: WebuiConfig
  readonly agent: AgentGlobalConfig
  readonly fusion?: FusionConfig
  readonly entries: readonly ConfigEntry[]
}
```

> **核心配置瘦身与单一真相约定**：
> 1. 长期记忆与 MCP 已解耦为官方 L6 插件（`@elysia-ai/plugin-memory`、`@elysia-ai/plugin-mcp`），核心 `agent` 根节点不再包含 `agent.memory.*` 或 `agent.mcp.*`，其配置统一写在对应 `entries[i].config` 中。
> 2. 工具安全、审批与 OS 沙箱参数统一收敛于 `agent.toolsSecurity.*`（含 `agent.toolsSecurity.sandbox.{mode,workspaceRoot,allowNetwork,allowEscalationApproval,deniedPaths,envAllowlist,strictKernelIsolation}`），响应式压缩参数收敛于 `agent.compaction.{maxReactiveCompactsPerTurn,reactiveCompactMinReclaimRatio}`，已移除历史上重复的顶层扁平键（如顶层 `agent.approvalTimeoutMs`、`agent.sandbox`、`agent.maxReactiveCompactsPerTurn`）。
> 3. `fusion.trigger.nicknames` 可选：省略时动态继承 `runtime.nicknames`（默认 `['爱莉希雅', '爱莉', 'Elysia']`），唤醒匹配按候选昵称**长度降序（最长优先）**匹配，避免短昵称（如 `"爱莉"`）抢先截断长昵称（如 `"爱莉希雅"`）。

---

## 四、密钥分离、引用语法与安全红线

Bot 与 Agent 应用往往集中了最危险的一批凭证：聊天平台 Bot Token、大模型 API Key、数据库密码、GitHub/MCP 授权令牌。Elysia-AI 在架构层把“**结构配置**”和“**敏感密钥**”彻底分家。

### 4.1 两种受信任的密钥引用语法

在 `elysia.config.json` 中，凡是敏感字段都应使用以下两种引用占位符之一：

| 引用语法 | 数据来源 | 适用场景 | 是否受信任 |
|---|---|---|---|
| **`${secret:key}`** | 本地 `data/secrets.json`（POSIX 强制 `0600` 权限，支持主密钥加密或系统 Keychain 托管） | 个人部署、桌面端、WebUI 面板录入管理 | **是** |
| **`${env:VAR_NAME}`** | 进程环境变量（`process.env[VAR_NAME]`） | Docker / Kubernetes / CI / 云平台 Secret 注入 | **是** |

- **内存即时解析**：占位符仅在 `ctx.config` 加载至内存供插件消费的瞬间替换为真实值，**绝不落盘写回 `elysia.config.json`**；
- **缺失即报错**：如果引用的 `${secret:missing}` 或 `${env:MISSING_VAR}` 不存在，配置加载器立即抛出 `CONFIG_SECRET_NOT_FOUND` 并标明精确位置，不会悄悄塞入空字符串或字面量 `"${secret:missing}"`。

### 4.2 安全红线与明文检测

插件作者在定义 Zod Schema 时，凡涉及密码、Token、API Key、Webhook Secret 的字段，**必须**标记敏感元信息：

```ts
import { z } from 'zod'

export const AdapterConfig = z.object({
  botToken: z.string().min(1).meta({ secret: true }),
  webhookSecret: z.string().optional().meta({ secret: true }),
})
```

当配置加载器发现一个被标记为 `secret: true` 的字段在 `elysia.config.json` 中**直接写了明文字符串**（既不是 `${secret:...}` 也不是 `${env:...}`）：

- **开发模式**（`runtime.strictSecrets: false` 且 `NODE_ENV !== 'production'`）：打印醒目 `WARN` 日志，告知文件路径与行号，并提示执行 `elysia secret migrate` 一键抽离进 `data/secrets.json`；
- **生产严格模式**（`NODE_ENV === 'production'` 默认开启，或显式设 `runtime.strictSecrets: true`）：**直接拒绝加载**，抛出错误码 `CONFIG_SECRET_PLAINTEXT`。

### 4.3 全链路自动掩码（永不回传明文）

所有密钥值一旦经 `ctx.config` 解析进入内存，立即注册进内核的 **Secret Redactor 集合**，触发四重零泄漏防线：

1. **日志系统**：任何日志消息、异常堆栈、结构化字段中若出现已注册的密钥原文或敏感键名，一律替换为 `"***"`；
2. **WebUI 配置接口**：`POST /api/rpc/config/getMasked` 返回的敏感字段永远脱敏为结构化掩码描述符 `{ masked: true, source: 'secret' | 'env' | 'plaintext', ref?, value: '***' }`，前端界面仅支持“填入新值覆盖”，**永远不提供“查看明文”接口**；
3. **诊断包导出**：导出排障报告时自动剥离 `data/secrets.json` 并再次扫描掩码；
4. **Agent 工具与 LLM 上下文**：`tools/post-execute` 闸门自动扫描工具输出，防止 Agent 误读环境变量或配置文件后把密钥发送到群聊里。

---

## 五、配置热更新三级分类（L0 / L1 / L2）

传统 Bot 框架一改配置就整机重启、聊天连接全断、正在思考的 Agent 全部腰斩、连 WebUI 控制台自己都白屏断线。Elysia-AI 把全部配置变更精确划分为 **L0 / L1 / L2 三级**，坚持“**最小扰动原则**”：

| 级别 | 名称 | 重启范围 | WebUI 连接 | 精确覆盖配置项（严格对齐 `packages/kernel/src/config/schema.ts`） |
|---|---|---|---|---|
| **L0** | **热读生效** | **0 重启**（仅原子替换内存快照 + 派发 `config/reconciled`） | 完全不断连 | • **`runtime.*`**：`prefixes`、`nicknames`、`defaultLocale`、`fallbackLocale`、`i18nOverrides`、`selfMessagePolicy`、`maxSelfEchoHops`、`echoWindowMs`、`promptDefaultTimeoutMs`、`emitUserErrorFallback`、`strictSessionDisposedGuard`、`directNeedsPrefix`、`fuzzySuggest.*`、`strictSecrets`、`permissionLevels`、`defaultChannelRouting.*`、`filters.*`、`outbound.*`、`identity.autoProvisionUser`、`scheduler.{defaultTimezone,defaultMisfirePolicy,maxRetries,jobTimeoutMs,maxRemindersPerUser}`、`log.level`、`shutdown.*`<br>• **`webui.*`**：`auth.{mode,adminToken,sessionTtlMs,allowObserver}`、`trustedProxies`、`allowedOrigins`、`maxUploadBytes`、`ws.{maxBufferedBytes,volatileMaxBufferedBytes}`<br>• **`agent.*`**：`defaultModel`、`maxStepsPerTurn`、`maxConcurrentTurns`、`defaultTemperature`、`maxAutoContinuations`、`enableStreamingToolPrefetch`、`maxStopHookRetries`、`llmRequestTimeoutMs`、`maxQueuedSessions`、`maxQueuedTurnsPerSession`、`shutdownGraceMs`、`microcompact.*`、`compaction.{autoCompactRatio,keepTailTurns,summaryModelId}`、`toolsSecurity.{defaultToolTimeoutMs,maxParallelToolsPerStep,allowSelfApproval}`<br>• **`fusion.*`（真 L0 热读）**：`mode`、`delegatedPlatforms`、`defaultRoutingMode`、`autoForkOnQuote`、`trigger.*`、`ambient.{enabled,maxMessagesPerChannel}`、`coalesce.*`、`busyPolicy`、`streaming.*` |
| **L1** | **精确子树热重载** | **仅重载受影响的插件 Fiber 及其下游依赖子树** | **完全不断连** | • 任意 `entries[*]` 增删、启停、修改 `config` / `filter` / `when` / `group` / `required`<br>• 文件日志配置 `runtime.log.file.{enabled,dir,maxFileSizeMb,maxDays}` 与 OpenTelemetry 导出配置 `runtime.otel.{enabled,serviceName,otlpEndpoint,headers}`<br>• **同方言修改 `database.url` / `database.pool.{max,min,idleTimeoutMs}`** |
| **L2** | **受控进程重启** | 由守护进程（Supervisor）优雅排水并拉起新主进程（退出码 `51`） | 自动重连 + 事件序号补洞零刷新恢复 | • `schemaVersion`、**跨方言切换 `database.dialect`（SQLite ↔ PostgreSQL）**<br>• `webui.{enabled,host,port,basePath,tls.{certPath,keyPath,caPath},ws.{heartbeatMs,replayBufferSize}}`（注：配置 `webui.tls` 时底层真实挂载 Node `https.createServer`）<br>• 启动期固定容量的内核/运行时参数：`runtime.log.ringBufferSize`、`runtime.identity.{cacheMaxSize,cacheTtlMs,bindCodeTtlMs}`、`runtime.scheduler.{tickIntervalMs,leaseTimeoutMs,batchSize}`<br>• 启动期构造的 Agent/Fusion 参数：`agent.{llmTransientMaxRetries,spillThresholdBytes,spillPreviewChars}`、`agent.compaction.{maxReactiveCompactsPerTurn,reactiveCompactMinReclaimRatio}`、`agent.toolsSecurity.{eagerToolSoftLimit,approvalTimeoutMs,approvalSweepIntervalMs,autoApproveLowRiskReadOnly,sandbox.*}`、`agent.skills.*`、`agent.subagents.*`、`fusion.ambient.{maxAgeMs,maxCharsPerMessage,maxTrackedChannels}`、`fusion.rateLimit.*`、`fusion.approvalRelay.*`<br>• 升级已加载的底层 npm 包版本（ESM 模块图不可卸载）或更换 Node 启动参数 |

### 为什么同方言修改 `database.url` 可走 L1 热重载，而跨方言切换 `database.dialect` 走 L2？

这是 Elysia-AI 最关键的架构隔离与边界取舍之一：

```text
  @elysia-ai/kernel（ctx.config / ctx.loader）
    ├── @elysia-ai/webui（常驻控制平面）  ◄── 不强依赖 ctx.db！
    │     └── 仅通过 ctx.get('db', true) 按需探测数据查询能力
    │
    └── @elysia-ai/database（ctx.db）     ◄── 同方言改 database.url 时仅重载此子树（L1）
          ├── @elysia-ai/runtime（依赖 db 的持久化能力）
          ├── @elysia-ai/agent（依赖 db 的事件溯源日志）
          └── 依赖 db 的业务插件
```

- **同方言修改 `database.url` / `database.pool.*`（L1，WebUI 零断连）**：例如切换 SQLite 数据库文件路径，或将 PostgreSQL 连接串切至新实例/调整连接池参数：
  1. `ctx.config` 识别出 `database.url` 属于 **L1 变更**，仅通知 `ctx.loader` 卸载 `ctx.db` 及其依赖子树；
  2. 正在运行中的业务插件和 Agent 有序进入 `UNLOADING`，释放旧连接；
  3. `ctx.db` 用新连接串重新初始化并执行迁移检查，就绪后依赖子树按拓扑顺序自动恢复 `ACTIVE`；
  4. 全程 `ctx.webui` 的 HTTP Server、WebSocket 通道与实时日志流**纹丝不动**，管理员在浏览器里直接看到数据库重连成功的实时进度条。
- **跨方言切换 `database.dialect`（SQLite ↔ PostgreSQL，L2 受控重启）**：
  - 跨方言切换涉及底层数据库驱动、连接池语义与冷启动恢复流程变更，因此 `ctx.config` 将其判定为 **L2 变更**：新配置原子落盘后，控制面发出重启预告并由内核以退出码 **`51`** 优雅退出，守护进程在 1–2 秒内拉起新 Worker，WebUI 依靠事件序号自动重连补洞、**零刷新无感恢复**。

### 变更分级声明约定

每个配置 Schema 字段都可在元信息中显式标注热更等级（未标注时，插件 `entries[i].config` 默认为 `L1`，支持热读监听的字段可标注 `L0`）：

```ts
export const HotReloadLevel = {
  L0_HOT_READ: 'L0',
  L1_SUBTREE_RELOAD: 'L1',
  L2_PROCESS_RESTART: 'L2',
} as const

export type HotReloadLevel = (typeof HotReloadLevel)[keyof typeof HotReloadLevel]
```

---

## 六、配置校验与友好错误定位

配置写错最让人崩溃的不是“报错”，而是只给你甩一句 `ValidationError: Expected number, received string` 却不告诉你在哪一行。

### 6.1 统一错误输出格式

Elysia-AI 结合 `jsonc-parser` 的 AST 偏移量与 Zod v4 的 Issue 路径，**强制**将每条配置校验错误格式化为：**`file:line:column` + `JSON Pointer` + 具体原因 + 可执行修复建议**：

```text
[CONFIG_VALIDATION_FAILED] 配置校验未通过（共 2 处错误，已保留上一份有效配置继续运行）

  1) elysia.config.json:48:19  (pointer: /entries/0/config/token)
     原因：敏感字段 "token" 不允许在生产模式下直接填写明文。
     修复：改为 "${secret:telegram.main_bot_token}" 或 "${env:TG_BOT_TOKEN}"，
           或执行 `elysia secret set telegram.main_bot_token` 导入密钥库。

  2) elysia.config.json:63:21  (pointer: /entries/2/config/cooldownMs)
     原因：期望为 >= 0 的整数，实际收到字符串 "5000"。
     修复：去掉引号，改为数字 5000。
```

### 6.2 结构化错误载荷（供 WebUI 高亮定位）

```ts
export interface ConfigValidationIssue {
  readonly code: string
  readonly filePath: string
  readonly line: number
  readonly column: number
  readonly jsonPointer: string
  readonly message: string
  readonly suggestion?: string
}
```

### 6.3 失败安全回滚铁律

在系统运行期间触发热重载（无论是手动编辑文件还是 WebUI 提交）：
- 若新配置存在 JSONC 语法错误、Schema 校验失败、密钥引用缺失或明文违规，`ctx.config` **拒绝提交新快照**，立即维持上一份有效配置继续服务，并通过 `config/reconciled`（`status: 'rejected'`）与 WebUI 通知告警；
- **绝不允许一次手误的拼写错误把线上正在运行的 Bot 整机打挂。**

---

## 七、配置与密钥开发自查清单

- [ ] 新增或修改核心配置项未破坏 `elysia.config.json` 8 个权威顶层键的单一真相结构。
- [ ] 插件敏感字段均已在 Zod Schema 中标注 `.meta({ secret: true })`。
- [ ] 配置文件写回路径全部走 `ctx.config.patch()`（`jsonc-parser` 保注释 + 原子 `rename` + Windows 锁重试），不存在手写 `fs.writeFile(JSON.stringify(...))`。
- [ ] 明确标识了配置项的热更级别（L0 / L1 / L2），L0 配置通过 `ctx.config.getSnapshot()` 动态读取而不缓存死值。
- [ ] 日志、报错详情、WebUI 响应、Agent 工具输出中均不会出现任何明文密钥。

---

**关联文档**：
- 上一篇：[权威事件登记表与洋葱管线约定](./21-events-and-pipeline.md)
- 下一篇：[统一错误码体系、结构化日志与 TypeScript 编码规范](./23-errors-logging-and-style.md)
- 架构全景：[总体系统架构](../10-architecture/10-system-architecture.md)
