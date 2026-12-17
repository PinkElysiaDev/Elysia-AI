# 413 · OneBot 11 一等适配器与多平台适配规范

> 本文档给出面向国内 QQ 生态的 **OneBot 11 一等官方适配器（`@elysia-ai/plugin-adapter-onebot`）** 的完整生产级设计，同时确立 Telegram、Discord、飞书（Lark）、企业微信、B 站直播的**六维能力差异矩阵**（直接服务于 `435-bot-agent-fusion.md` 的平台自适应投影器）与 30 行标准新适配器骨架模板。

---

## 1. 一句话职责与通俗类比

> **一句话职责**：作为首批官方一等适配器，把 NapCat / Lagrange / LLOneBot 等 OneBot 11 实现端稳定、安全地接入 `ctx.protocol`（含 CQ 码/Array 双向翻译、防钓鱼脱敏、媒体保活与群级限速防风控）；同时为后续多平台适配器立下统一能力标尺与开发脚手架。

**通俗类比**：
- **`@elysia-ai/plugin-adapter-onebot`** 就像一位**驻扎在繁忙口岸、精通方言且自带防诈安检仪与红绿灯的资深海关官**：
  - 进关（入站）时：听懂正向 WS / 反向 WS / HTTP 三种联络方式，把 CQ 码与数组段拆解成标准 `Element` 集装箱，给匿名包裹贴上“阅后即焚不入库”封条，把可疑 JSON/XML 钓鱼卡片拆成安全文字摘要；
  - 出关（出站）时：给每个群装一套“每秒 3 条”的交通红绿灯（令牌桶），遇到风控立刻减速避让，绝不把 QQ 账号连夜送进小黑屋。
- **多平台能力矩阵**就像**跨国物流运力手册**：清楚标明 OneBot 11、Telegram、Discord、飞书、企业微信、B 站直播各自能不能原地改单（流式编辑）、能装多重（字数上限）、支不支持按钮卡片，让上层 Agent 投影器一眼看懂怎么发最顺手。

---

## 2. 包归属、服务键与依赖边界

| 维度 | 规范定义 |
|---|---|
| **OneBot 11 包名与路径** | `@elysia-ai/plugin-adapter-onebot`（`Elysia-Plugins/plugins/adapter-onebot/`，架构层级：**L6 官方插件**） |
| **已落地的官方多平台适配器** | `Elysia-Plugins`：`@elysia-ai/plugin-adapter-telegram`、`@elysia-ai/plugin-adapter-discord`、`@elysia-ai/plugin-adapter-lark`、`@elysia-ai/plugin-adapter-satori`（双向联邦）；`Elysia-Vtuber`：`@elysia-ai/plugin-adapter-bililive`（`Elysia-Vtuber/docs/60-vtuber-plugins/61-adapter-bililive.md`）；未来按需扩展企业微信等长尾平台（全部为 L6 插件，零侵入修改 L0~L5 核心包） |
| **强依赖服务键** | `inject: ['protocol'] as const` |
| **可选软探测服务** | 反向 WS 模式支持通过 `ctx.get('webui', true)` 可选挂载到常驻 Hono WebSocket 路由，也支持监听独立端口（**严禁把 `webui` 或 `db` 写进 `inject`**） |
| **严禁边界** | 严禁直接写入业务数据库（红线 6）；严禁定义或构造 `InboundSession`（仅产出标准 `InboundMessageEvent` 等 7 个协议层事件）；严禁在配置中明文存放 `accessToken`。 |

---

## 3. 核心概念与工作机制

### 3.1 OneBot 11 三模接入拓扑

```text
  ┌──────────────────────────┐        模式 A: 正向 WS (mode: 'ws')
  │ NapCat / Lagrange /      │ ◄─────── WsClientAdapter 主动拨号 + 指数退避重连
  │ LLOneBot 实现端          │
  │                          │        模式 B: 反向 WS (mode: 'ws-reverse')
  │                          │ ───────► 独立 WS 端口 或 挂载 WebUI Hono WS 路由
  │                          │          (凭 X-Self-ID 自动孵化多个 OneBotBot)
  │                          │
  │                          │        模式 C: HTTP 回退 (mode: 'http')
  │                          │ ◄══════► POST /{action} 出站 + HMAC-SHA1 验签入站
  └──────────────────────────┘
```

### 3.2 入站防坑归一化流水线

```text
  OneBot 11 原始 JSON 帧
        │
        ▼  1. 身份与自环精算
        │     author.isSelf = (String(event.user_id) === String(event.self_id))
        │     (统一字符串比对，杜绝 64 位整数精度丢失与误用 isBot)
        ▼  2. 匿名消息隔离
        │     若 sub_type === 'anonymous' || event.anonymous != null
        │     → 标记 isAnonymous: true 与 metadata.persistPolicy = 'skip'（严禁落库建档）
        ▼  3. CQ 码 / Array 段双向解析
        │     统一解析为 Element[]；CQ 码反转义严格按顺序最后解码 &amp; 防二次解码
        ▼  4. JSON / XML 卡片防钓鱼脱敏
        │     默认仅抽白名单摘要字段，剥离 javascript:/mqqapi:// 等危险 scheme → 纯文本摘要
        ▼  5. 媒体 URL 防过期按需转存
        │     对需供 Agent 多模态读取或跨平台转发的图片/语音，在直链过期前流式转存至 internal:media/
        ▼
  ctx.emit('protocol/message', inboundEvent)
```

### 3.3 群级令牌桶限速与防风控退避

```text
  出站消息 ──► MessageEncoder 分片 ──► Per-Guild 令牌桶 (默认 3 msg/s, burst 5)
                                              │
                                              ├─► 有令牌：立即发送 OneBot action
                                              ├─► 无令牌：排队等待（支持 AbortSignal 立即取消）
                                              └─► 返回风控/禁言/429：
                                                    触发该群指数冷却窗口 (10s → 30s → 60s)
                                                    抛出 PROTO_RATE_LIMITED (details.retryAfterMs)
```

---

## 4. 核心 API 与契约定义

### 4.1 三种连接模式与 Action `echo` 关联器

OneBot 11 通过 WebSocket 并发发送动作请求时，实现端回包顺序**不保证与请求顺序一致**，必须基于唯一 `echo` 字符串关联请求与响应，并支持 `AbortSignal` 取消和超时回收：

```ts
import { ElysiaError, ErrorDomain, type CancellableOptions } from '@elysia-ai/kernel'

export interface OneBotActionResponse<T = unknown> {
  readonly status: 'ok' | 'async' | 'failed'
  readonly retcode: number
  readonly data: T
  readonly echo?: string
  readonly wording?: string
}

export class OneBotEchoBroker {
  readonly #pending = new Map<
    string,
    {
      resolve: (data: unknown) => void
      reject: (err: unknown) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()

  call<T>(
    sendFrame: (frame: string) => void,
    action: string,
    params: Record<string, unknown>,
    options: CancellableOptions = {},
  ): Promise<T> {
    const echo = crypto.randomUUID()
    const timeoutMs = options.timeoutMs ?? 15_000

    return new Promise<T>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(options.signal.reason)
        return
      }

      const cleanup = () => {
        const entry = this.#pending.get(echo)
        if (!entry) return
        clearTimeout(entry.timer)
        this.#pending.delete(echo)
      }

      const onAbort = () => {
        cleanup()
        reject(options.signal?.reason ?? new DOMException('Aborted', 'AbortError'))
      }

      const timer = setTimeout(() => {
        options.signal?.removeEventListener('abort', onAbort)
        cleanup()
        reject(
          new ElysiaError({
            code: 'PROTO_UPSTREAM_FAILED',
            domain: ErrorDomain.PROTOCOL,
            message: `OneBot action "${action}" timed out after ${timeoutMs}ms`,
            httpStatus: 504,
            retryable: true,
            details: { action, timeoutMs },
          }),
        )
      }, timeoutMs)

      options.signal?.addEventListener('abort', onAbort, { once: true })
      this.#pending.set(echo, {
        resolve: (data) => {
          options.signal?.removeEventListener('abort', onAbort)
          resolve(data as T)
        },
        reject: (err) => {
          options.signal?.removeEventListener('abort', onAbort)
          reject(err)
        },
        timer,
      })

      try {
        sendFrame(JSON.stringify({ action, params, echo }))
      } catch (err) {
        options.signal?.removeEventListener('abort', onAbort)
        cleanup()
        reject(err)
      }
    })
  }

  handleResponse(frame: OneBotActionResponse): boolean {
    if (!frame.echo) return false
    const entry = this.#pending.get(frame.echo)
    if (!entry) return false
    clearTimeout(entry.timer)
    this.#pending.delete(frame.echo)

    if (frame.status === 'failed' || frame.retcode !== 0) {
      entry.reject(
        new ElysiaError({
          code: frame.retcode === 1200 ? 'PROTO_RATE_LIMITED' : 'PROTO_UPSTREAM_FAILED',
          domain: ErrorDomain.PROTOCOL,
          message: frame.wording ?? `OneBot action failed with retcode ${frame.retcode}`,
          httpStatus: frame.retcode === 1200 ? 429 : 502,
          retryable: frame.retcode === 1200,
          details: { retcode: frame.retcode, status: frame.status },
        }),
      )
      return true
    }

    entry.resolve(frame.data)
    return true
  }

  /** 断线或插件卸载时立即清空全部在途请求，防止 Promise 永久悬空 */
  rejectAll(reason: ElysiaError): void {
    for (const [echo, entry] of this.#pending) {
      clearTimeout(entry.timer)
      this.#pending.delete(echo)
      entry.reject(reason)
    }
  }
}
```

### 4.2 CQ 码与 Array 消息段双向映射（含防二次解码铁律）

OneBot 11 既有传统字符串 **CQ 码**格式（`post_type=message` 时 `message` 为字符串），也有现代实现端默认的 **Array 消息段**格式（`[{ type, data }]`）。适配器入站统一兼容两种格式，出站优先发送 Array 消息段以减少转义开销。

#### 完整双向映射对照表

| Elysia-AI `Element` | OneBot 11 Array 段（入站 / 出站） | CQ 码对应形式 | 备注与边界行为 |
|---|---|---|---|
| `text` | `{ type: 'text', data: { text } }` | 普通转义文本 | 纯文本双向无损映射 |
| `at` | `{ type: 'at', data: { qq: id \| 'all' } }` | `[CQ:at,qq=10086]` | `type: 'all'` 映射为 `qq: 'all'` |
| `quote` | `{ type: 'reply', data: { id } }` | `[CQ:reply,id=12345]` | 出站时必须置于该条消息段数组最首位 |
| `image` | `{ type: 'image', data: { file, url? } }` | `[CQ:image,file=...]` | 出站遇 `internal:media/` 自动转为 Base64 (`base64://...`) 或签名 HTTP URL |
| `audio` | `{ type: 'record', data: { file, url? } }` | `[CQ:record,file=...]` | QQ 语音需独占单条消息，编码器遇 `audio` 自动先 `flush()` 前置文本 |
| `video` | `{ type: 'video', data: { file, url? } }` | `[CQ:video,file=...]` | 独占单条消息发送 |
| `file` | 扩展动作 `upload_group_file` / `upload_private_file` | 无原生 CQ 码 | 编码器独立调用文件上传扩展动作，不支持时降级为下载链接文本 |
| `markdown` | 降级为 `text` | 降级为文本 | `BotCapabilities.nativeMarkdown = false`，由 `MessageEncoder` 自动降级 |
| `button` | 降级为编号指令文本 | 降级为文本 | `BotCapabilities.nativeButtons = false`，自动降级为 `[1] 选项（回复 /act 1）` |
| `card` | 降级为标题+正文+页脚文本块 | 降级为文本 | 入站 `json`/`xml` 卡片强制走防钓鱼脱敏摘要（见 4.3） |
| `sharp` | 降级为 `#频道名` 文本 | 文本 | QQ 频道除外，普通 QQ 群无原生频道提及 |
| `raw` | `platform === 'onebot'` 时透传 `{ type, data }` | 对应 CQ 码 | 覆盖 `face`（QQ 表情）、`poke`、`forward` 等 OneBot 私有段 |

#### CQ 码反转义铁律：最后解码 `&amp;`（严防二次解码）

这是 OneBot 生态最经典的解析 Bug 之一：**如果先替换 `&amp;` 再替换 `&#91;`，字面字符串 `&amp;#91;` 会先变成 `&#91;`，再被二次解码成 `[`**，攻击者只要在群里发特定编码文本就可能伪造 CQ 码注入！

```ts
/** CQ 码文本正文转义：必须最先转义 & */
export function escapeCQText(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('[', '&#91;')
    .replaceAll(']', '&#93;')
}

/** CQ 码参数值转义：额外转义逗号 */
export function escapeCQParam(input: string): string {
  return escapeCQText(input).replaceAll(',', '&#44;')
}

/**
 * CQ 码安全反转义：
 * 铁律：必须把 &amp; 放在最后解码（或使用单遍正则映射），彻底杜绝二次解码！
 */
export function unescapeCQ(input: string): string {
  return input
    .replaceAll('&#91;', '[')
    .replaceAll('&#93;', ']')
    .replaceAll('&#44;', ',')
    .replaceAll('&amp;', '&') // ← 必须绝对放在最后一步！
}
```

### 4.3 五大 OneBot 11 生产实战防坑契约

1. **精确设置 `author.isSelf`（字符串强相等）**：
   - OneBot 11 的 `user_id` 与 `self_id` 在不同实现端或 JSON 解析配置下可能是 `number` 或 `string`；
   - 归一化必须统一写成：`const isSelf = String(event.user_id) === String(event.self_id)`，同时把 `user.id` 统一规范为字符串，彻底消灭 `123456 === "123456"` 为 `false` 导致的自环刷屏。
2. **匿名消息不落库保护**：
   - 当 OneBot 入站群消息携带 `sub_type === 'anonymous'` 或 `event.anonymous != null` 时，适配器在 `InboundMessageEvent` 上显式标记：
     - `isAnonymous: true`
     - `message.metadata = { anonymous: true, anonymousFlag: event.anonymous?.flag, persistPolicy: 'skip' }`
   - 下游 `ctx.identity` 不会为匿名临时 ID 写入 `users`/`identities` 表，`@elysia-ai/agent` 记忆系统也不会为其沉淀长期个人记忆，避免污染数据库与隐私越界。
3. **JSON/XML 卡片防钓鱼默认脱敏降级**：
   - 群聊中常见恶意构造的 `json`（Ark/小程序卡片）与 `xml` 卡片，内嵌 `mqqapi://`、`javascript:` 协议跳转或数百行隐藏文本做 Prompt 注入；
   - 默认策略（`cardSecurity.mode: 'redact-summary'`）：
     1. 限制原始卡片 JSON/XML 解析体积上限（默认 `32 KiB`），超限直接替换为 `[已拦截超长卡片]`；
     2. 仅从白名单路径提取 `prompt`、`meta.*.title`、`meta.*.desc`、`meta.*.tag`（单字段截断至 200 字），剥离全部非 `https://` 跳转链接与控制字符；
     3. 输出安全只读纯文本 `h.text('[卡片摘要] <title> - <desc>')`；
     4. 仅当管理员显式配置 `cardSecurity.allowRawCards: true` 时才附带原始 `h.raw('onebot', ...)`。
4. **大图片/语音 URL 过期前按需转存临时媒体**：
   - QQ CDN 链接（`gchat.qpic.cn` / `multimedia.nt.qq.com.cn`）常在数分钟至数小时内失效，若等 Agent 延迟两轮再去下载分析就会拿到 403/404；
   - 配置支持 `mediaCache.policy: 'off' | 'on-demand' | 'eager-small'`（默认 `'on-demand'`）：
     - `'on-demand'`：入站时仅记录原始 `url` 与签名到期线索；当 Agent 多模态视觉模块或跨平台转发请求读取时，由 `OneBotBot.resolveOneBotMedia()` 立即拉取（强制域名白名单 + 最大体积 `16 MiB` + 超时 `10s`）并写入 `ctx.protocol.registerMedia(...)` 获得 `internal:media/<token>`（默认 TTL 10 分钟）；
     - `'eager-small'`：对小于 `2 MiB` 的图片/语音在入站即后台静默转存至 `internal:media/`，大幅提升多模态首帧响应速度。
5. **群级发送限速（默认每群 3 msg/s 令牌桶）与防风控退避**：
   ```ts
   export interface GuildRateLimitConfig {
     /** 单群稳态发送速率，默认 3 msg/s */
     readonly ratePerSec: number
     /** 单群允许短时突发桶容量，默认 5 */
     readonly burst: number
     /** 单群等待队列上限，超限立即快速失败防内存堆积，默认 32 */
     readonly maxQueuePerGuild: number
     /** 触发风控/429 时的基础冷却时长，默认 10_000 ms（指数递增至 60_000 ms） */
     readonly riskBackoffBaseMs: number
   }
   ```
   - 每个 `guildId`（私聊按 `dm:${userId}`）拥有独立令牌桶，不同群之间互不拖累；
   - 排队期间监听 `options.signal`，一旦用户取消 Agent Turn 或插件卸载，立刻将任务从桶队列移除；
   - 一旦 OneBot 返回风控错误码（如 `retcode: 1200` 或已知风控文案），对该群立刻进入冷却退避窗口并向上抛出 `ElysiaError('PROTO_RATE_LIMITED', { retryable: true, details: { retryAfterMs } })`。

---

### 4.4 多平台能力矩阵（直接驱动 `435-bot-agent-fusion.md` 平台自适应投影器）

上层 Bot×Agent 融合层的 `StreamHub`（平台自适应投影器）不硬编码任何平台名 `if (platform === 'telegram')`，而是直接读取每个 `Bot` 暴露的 `bot.capabilities`（见 [412-adapter-and-encoder.md](./412-adapter-and-encoder.md)）。下表确立 6 大主流平台的权威能力基线：

| 平台适配器 | ① 流式消息编辑 | ② 回复引用 (`quote`) | ③ Thread 话题 | ④ 交互按钮与卡片 | ⑤ 单条字数上限（硬限 / 推荐分片） | ⑥ 限流阈值与风控特征 |
|---|---|---|---|---|---|---|
| **OneBot 11** (`@elysia-ai/plugin-adapter-onebot`) | **不支持**（`false`）<br>投影策略：分段节流发送 | **原生支持**（`reply` 段置顶） | **不支持**（普通 QQ 群无 Thread） | **无原生按钮**（自动降级为编号指令文本 + 文本摘要卡片） | 硬限约 4,500 字（长文本极易触发风控吞消息）<br>**推荐分片：1,500 字** | **极严格**：默认单群 **3 msg/s**（burst 5），超频易被静默吞包或临时冻结，必须启用群级令牌桶 + 退避 |
| **Telegram** (`@elysia-ai/plugin-adapter-telegram`) | **原生支持**（`editMessageText`）<br>最小间隔：**800 ~ 1,000 ms** | **原生支持**（`reply_parameters`） | **原生支持**（超级群 Forum `message_thread_id`） | **原生支持**（`InlineKeyboardMarkup` 按钮 + `callback_query` 审批） | 硬限 **4,096 字符**（带图 Caption 1,024）<br>**推荐分片：3,200 字** | 单私聊 1 msg/s；**单群 20 msg/min**；全局 30 msg/s；超限明确返回 HTTP `429` + `retry_after` |
| **Discord** (`@elysia-ai/plugin-adapter-discord`) | **原生支持**（`PATCH /messages/:id`）<br>最小间隔：**500 ~ 800 ms** | **原生支持**（`message_reference`） | **原生一等支持**（频道内可动态创建 `Thread` 承载长对话） | **原生支持**（`ActionRow` 按钮、下拉菜单、`Embed` 卡片、斜杠交互） | 普通消息硬限 **2,000 字符**（Embed 描述 4,096）<br>**推荐分片：1,800 字** | 动态路由桶（`X-RateLimit-Remaining/Reset-After`），常见约 **5 msg / 5s per channel**，全局 50 req/s；Gateway `MESSAGE_CONTENT` 为特权 Intent，需按需在 `intents` 中显式开启（见下方迁移说明） |
| **飞书 Lark** (`@elysia-ai/plugin-adapter-lark`) | **原生支持**（更新交互卡片 `PATCH /im/v1/messages/:id` 或流式卡片）<br>最小间隔：**300 ~ 500 ms** | **原生支持**（`reply` API） | **原生支持**（话题群 / 回复串 `root_id`） | **极强原生支持**（Interactive Card v2 JSON + 按钮表单 + 回调验签） | 文本约 4,000~10,000 字，卡片 JSON 上限约 30 KB<br>**推荐分片：3,500 字** | 企业应用级 QPS 限流（常见 **5 msg/s per chat**，租户总频控约 50~100 QPS），超限返回错误码 `99991400` |
| **企业微信 WeCom** (`@elysia-ai/adapter-wecom`) | **有限/不支持**（传统应用消息不可编辑；智能机器人长连接模式另计）<br>投影策略：分段发送 | **有限支持**（视接入形态：自建应用多数仅文本模拟引用） | **不支持** | **有限原生支持**（模板卡片 `template_card`，需公网回调验证） | 文本上限 **2,048 字节（UTF-8）**，Markdown 4,096 字节<br>**推荐分片：1,600 字节** | 单应用单群/单人频率受严控（典型 **20 msg/min per chat**），且按 UTF-8 字节而非字符数截断 |
| **B 站直播** (`@elysia-ai/plugin-adapter-bililive`，详见 61-adapter-bililive.md (`Elysia-Vtuber/docs/60-vtuber-plugins/61-adapter-bililive.md`)) | **不支持**（`false`）<br>`open` 模式只读不支持发弹幕；`hybrid` / `web` 模式分段短弹幕回发 | **不支持**（`false`）<br>原生无回复串，以 `@昵称` 文本模拟 | **不支持**（`false`） | **不支持**（`false`）<br>直播间仅纯文本弹幕，富交互走 OBS Overlay 或 WebUI | 硬限 **20–40 字**（随账号等级变化）<br>**推荐分片：20–30 字** | **严控**：默认 `sendIntervalMs >= 1200ms`（约 **0.8 msg/s**），含三层防回声守卫与 `7007` / `7008` 开放平台错误熔断 |

> **Discord `MESSAGE_CONTENT` 特权 Intent 迁移说明**：`@elysia-ai/plugin-adapter-discord` 默认不强行请求 Discord 特权 `MESSAGE_CONTENT` Intent（避免未在 Discord Developer Portal 开通该特权的新建应用在 Gateway `IDENTIFY` 握手时直接报 `4014 Disallowed intent(s)` 断连）。若需在服务器频道中读取未 `@Bot` 的普通消息正文（如群聊旁听缓冲或前缀指令），请先在 Discord Developer Portal 勾选 **Message Content Intent**，再在适配器配置中显式配置 `gateway.privilegedIntents.messageContent: true`（或自定义 `gateway.intents` 整数位掩码）。
>
> **如何联动 `435-bot-agent-fusion.md`？**
> - 当 `bot.capabilities.streamingEdit === true`（Telegram / Discord / 飞书）：`StreamHub` 启动“占位消息 + 节流原位编辑”打字机模式，按 `minEditIntervalMs` 合并 Token 增量，超出 `safeChunkLength` 时自动封口当前消息并开启下一条续写；
> - 当 `bot.capabilities.streamingEdit === false`（OneBot 11 / 传统企业微信 / B 站直播）：`StreamHub` 自动切换为“语义段落缓冲 + 节流分段发送”模式，待段落闭合或达到等待窗口时发出一整段干净文本，既避免刷屏风控又保障阅读体验；对于 B 站直播等超高密度短弹幕场景，还可启用 `435` 的 **Delegated Mode** 交由专用直播编排插件（如 66-plugin-live-studio.md (`Elysia-Vtuber/docs/60-vtuber-plugins/66-plugin-live-studio.md`)）接管自适应攒批与三通道输出。

---

### 4.5 30 行标准新适配器骨架代码

以下骨架 100% 匹配 `@elysia-ai/kernel` 与 `@elysia-ai/protocol` 契约，完全符合 `erasableSyntaxOnly: true`（零 `enum`、零装饰器、零构造器参数属性）：

```ts
import { definePlugin, type Context } from '@elysia-ai/kernel'
import { Adapter, Bot, MessageEncoder, LoginStatus, type BotCapabilities, type ChannelTarget, type Element } from '@elysia-ai/protocol'
import { z } from 'zod'

export const Config = z.object({ botId: z.string().min(1), token: z.string().min(1).meta({ secret: true }) })
const CAPS: BotCapabilities = { streamingEdit: false, minEditIntervalMs: null, nativeQuote: true, nativeThread: false, nativeButtons: false, nativeMarkdown: false, maxTextLength: 4000, safeChunkLength: 3000, recommendedRatePerSec: 3 }

class DemoEncoder extends MessageEncoder {
  #buf: string[] = []
  protected override async visit(el: Element) { if (el.type === 'text') this.#buf.push(el.attrs.content) }
  protected override async flush() {
    if (this.#buf.length === 0) return
    this.results.push(`msg_${Date.now()}`) // 替换为真实平台发消息 API
    this.#buf = []
  }
}
class DemoBot extends Bot {
  readonly platform = 'demo'; readonly botId: string; readonly capabilities = CAPS
  constructor(ctx: Context, botId: string) { super(ctx); this.botId = botId }
  override createEncoder(target: ChannelTarget) { return new DemoEncoder(this, target) }
}
class DemoAdapter extends Adapter {
  readonly platform = 'demo'; readonly #bot: DemoBot
  constructor(ctx: Context, bot: DemoBot) { super(ctx); this.#bot = bot }
  override async start(_signal: AbortSignal) { this.#bot.setStatus(LoginStatus.ONLINE) }
  override async stop() { this.#bot.setStatus(LoginStatus.OFFLINE) }
}
export default definePlugin({
  name: 'adapter-demo', inject: ['protocol'] as const, Config,
  apply(ctx, cfg) { const bot = new DemoBot(ctx, cfg.botId); ctx.protocol.registerBot(bot); ctx.protocol.registerAdapter(new DemoAdapter(ctx, bot)) },
})
```

#### 新适配器准入 6 条强制验收线

1. **精准 `author.isSelf`**：统一字符串化比对 `String(senderId) === String(bot.botId)`，绝不拿 `user.isBot` 代替。
2. **完整 `ChannelTarget`**：私聊严禁填 `guildId`（必须为 `undefined` 且 `isDirect: true`），支持 Thread 的平台务必回填 `threadId`。
3. **如实声明 `BotCapabilities`**：所有字段必须基于平台真实上限填写，绝不虚报 `streamingEdit` 或过大的 `safeChunkLength`。
4. **全量 `ctx.effect` 清理**：通过 `ctx.protocol.registerAdapter/registerBot` 托管，所有自定义定时器/连接全部挂入 `ctx.effect`。
5. **敏感配置统一 `${secret:...}` / `${env:...}` 引用**：所有 Token、AppSecret、SigningKey 等凭证字段一律直接作为字符串字段定义在插件 Zod Schema 中并标注 `.meta({ secret: true })`（例如 `accessToken`、`webhookSecret`），通过 `${secret:<key>}` 或 `${env:<VAR>}` 占位符由内核统一解析注入；**严禁**再额外设计 `*SecretKey` / `*SecretName` 间接键名字段；URL 凭证打日志前走 `redactUrlCredentials`。
6. **透传 `AbortSignal` 与限流退避**：所有 HTTP/WS 出站调用接受 `signal`，触达平台限流统一映射为 `ElysiaError('PROTO_RATE_LIMITED', { retryable: true, details: { retryAfterMs } })`。

---

## 5. 数据结构、存储与配置项

### 5.1 `OneBotConfig` 同步 Zod Schema

```ts
import { z } from 'zod'

export const OneBotMode = {
  WS: 'ws',
  WS_REVERSE: 'ws-reverse',
  HTTP: 'http',
} as const

export type OneBotMode = (typeof OneBotMode)[keyof typeof OneBotMode]

export const OneBotConfigSchema = z.object({
  mode: z.enum(['ws', 'ws-reverse', 'http']).default('ws'),
  /** 正向 WS 或 HTTP 模式下的目标实现端地址（如 NapCat/Lagrange/LLOneBot） */
  endpoint: z.string().url().optional(),
  /** 反向 WS 或 HTTP 回调监听配置 */
  listen: z
    .object({
      host: z.string().default('127.0.0.1'),
      /** 允许 0 表示由操作系统分配临时空闲端口（常用于集成测试与动态容器端口） */
      port: z.number().int().min(0).max(65535).default(8080),
      path: z.string().default('/onebot/v11/ws'),
      /** true 时尝试通过 ctx.get('webui', true) 调用 ctx.webui.registerPublicApp('/public/adapter-onebot', ...) 共端口挂载 */
      mountOnWebui: z.boolean().default(false),
    })
    .optional(),
  /** 鉴权令牌（统一使用 ${secret:...} 或 ${env:...} 引用，严禁明文或另造 *SecretKey 字段） */
  accessToken: z.string().min(1).optional().meta({ secret: true }),
  /** HTTP Post Webhook HMAC-SHA1 验签密钥（统一使用 ${secret:...} / ${env:...} 引用） */
  webhookSecret: z.string().min(1).optional().meta({ secret: true }),
  /**
   * 仅限本地开发回环调试的显式免鉴权开关（默认 false）：
   * 生产环境在 mode='ws-reverse'/'http' 且未配置 accessToken/webhookSecret 时一律拒绝入站；
   * 仅当显式设置 allowInsecureLocalOnly: true 且监听地址为本地回环（127.0.0.1 / ::1 / localhost）时才允许放行。
   */
  allowInsecureLocalOnly: z.boolean().default(false),
  /** 可选固定 selfId；留空时自动从 get_login_info / X-Self-ID 获取 */
  selfId: z.string().optional(),
  rateLimit: z
    .object({
      ratePerSec: z.number().positive().max(20).default(3),
      burst: z.number().int().min(1).max(20).default(5),
      maxQueuePerGuild: z.number().int().min(1).max(200).default(32),
      riskBackoffBaseMs: z.number().int().min(1_000).default(10_000),
    })
    .default({ ratePerSec: 3, burst: 5, maxQueuePerGuild: 32, riskBackoffBaseMs: 10_000 }),
  cardSecurity: z
    .object({
      mode: z.enum(['redact-summary', 'drop']).default('redact-summary'),
      allowRawCards: z.boolean().default(false),
      maxCardBytes: z.number().int().min(1024).default(32 * 1024),
    })
    .default({ mode: 'redact-summary', allowRawCards: false, maxCardBytes: 32 * 1024 }),
  mediaCache: z
    .object({
      policy: z.enum(['off', 'on-demand', 'eager-small']).default('on-demand'),
      maxBytes: z.number().int().min(1024).default(16 * 1024 * 1024),
      ttlMs: z.number().int().min(10_000).default(600_000),
    })
    .default({ policy: 'on-demand', maxBytes: 16 * 1024 * 1024, ttlMs: 600_000 }),
})
```

### 5.2 `elysia.config.json` 完整 `entries` 配置示例

```jsonc
{
  // 严格遵循 elysia.config.json 统一扁平 entries 数组契约
  "entries": [
    {
      "id": "adapter-onebot-napcat-main",
      "plugin": "@elysia-ai/plugin-adapter-onebot",
      "enabled": true,
      "group": "adapters",
      "config": {
        "mode": "ws",
        "endpoint": "ws://127.0.0.1:3001",
        "accessToken": "${secret:onebot.napcat_token}",
        "rateLimit": {
          "ratePerSec": 3,
          "burst": 5,
          "maxQueuePerGuild": 32,
          "riskBackoffBaseMs": 10000
        },
        "cardSecurity": {
          "mode": "redact-summary",
          "allowRawCards": false
        },
        "mediaCache": {
          "policy": "on-demand",
          "maxBytes": 16777216,
          "ttlMs": 600000
        }
      }
    },
    {
      "id": "adapter-onebot-reverse-cluster",
      "plugin": "@elysia-ai/plugin-adapter-onebot",
      "enabled": false,
      "group": "adapters",
      "config": {
        "mode": "ws-reverse",
        "listen": {
          "host": "127.0.0.1",
          "port": 8080,
          "path": "/onebot/v11/ws",
          "mountOnWebui": false
        },
        "accessToken": "${env:ONEBOT_REVERSE_TOKEN}"
      }
    }
  ]
}
```

---

## 6. 生命周期与并发/异常边界

1. **反向 WS 同 `self_id` 顶号防竞态**：
   - 当 NapCat / Lagrange 发生短断网并重新连入反向 WS 时，新连接可能在旧连接的 TCP `FIN` 到达前就完成握手。适配器为每个 `self_id` 维护单调递增 `connectionId`：新连接接管时立刻递增 `connectionId` 并更新活跃 socket 引用；随后旧连接触发 `close` 时因 `connId !== currentConnId` 被忽略，**绝不会误把刚重连成功的在线 Bot 标成 `offline`**。
2. **`echo` 请求表断线速失败**：
   - 底层 WS 断开或插件卸载瞬间，立即调用 `echoBroker.rejectAll(new ElysiaError({ code: 'PROTO_BOT_OFFLINE', ... }))`，防止上层调用者干等 15 秒超时。
3. **群级限速器取消与溢出保护**：
   - 突发群消息风暴导致某群发送队列超过 `maxQueuePerGuild`（默认 32）时，直接拒绝最新低优先级任务并抛出 `PROTO_RATE_LIMITED`，保护主进程内存稳定；等待令牌期间收到 `AbortSignal` 立即出队释放。
4. **L1 局部热重载零波及**：
   - 修改 `adapter-onebot-napcat-main` 的 `rateLimit` 或 `endpoint` 仅触发该单条 Entry 的 L1 重载：旧连接有序断开、新连接拉起，同一实例中的其他适配器、WebUI 控制台、进行中的其他平台 Agent 会话全部零中断。

---

## 7. 关键测试验收场景

| # | 验收场景 | 验证要点 |
|---|---|---|
| 1 | CQ 码反转义防二次解码 | 输入字面消息 `&amp;#91;CQ:at,qq=10086&amp;#93;`，解析结果必须为纯文本 `[CQ:at,qq=10086]`，绝不能被解析为 `at` 元素。 |
| 2 | CQ 码与 Array 段双向等价 | 含 `reply`、`at`、`text`、`image` 的同一语义分别以 CQ 字符串与 Array 格式入站，产出的 `Element[]` 深度相等。 |
| 3 | `author.isSelf` 跨类型精确比对 | `self_id: 10001`（number）与 `user_id: "10001"`（string）入站时，`author.isSelf === true`；其他机器人 `user_id: 20002` 时 `author.isSelf === false`。 |
| 4 | 匿名消息不落库标记 | 注入 `sub_type: 'anonymous'` 群消息，断言事件 `isAnonymous === true` 且 `metadata.persistPolicy === 'skip'`。 |
| 5 | JSON/XML 钓鱼卡片脱敏 | 注入含 `javascript:alert(1)` 与 `mqqapi://` 跳转的 OneBot `json` 卡片，断言默认降级为干净 `[卡片摘要]` 纯文本，不含危险 URL 与 `raw` 段。 |
| 6 | 群级 3 msg/s 令牌桶与隔离性 | 向群 A 并发发送 10 条消息，验证前 5 条（burst）即时放行，后 5 条按 ≥ 333ms/条匀速发送；同时向群 B 发送 1 条消息不受群 A 队列阻塞。 |
| 7 | 风控 `retcode: 1200` 自动退避 | Mock 实现端返回 `retcode: 1200`，断言抛出 `PROTO_RATE_LIMITED` 且携带 `details.retryAfterMs >= 10000`，冷却期内同群后续发包快速退避。 |
| 8 | 反向 WS 顶号不闪断 | 同一 `X-Self-ID` 建立连接 #2 后再关闭连接 #1，断言 `Bot` 全程保持 `online`，未误发 `offline` 状态事件。 |
| 9 | 媒体 URL 防过期转存 | Mock `gchat.qpic.cn` 图片在 `eager-small` 下自动转存为 `internal:media/<token>`，原地址随后返回 404 时本地仍可无损解析字节。 |
| 10 | 30 行标准骨架适配器闭环 | 直接挂载 4.5 节骨架插件，调用 `ctx.protocol.send(target, 'hi')` 成功返回 `messageIds`，卸载插件后 `getBot` 返回 `undefined`。 |

---

## 8. 设计权衡与常见误区

### 关键设计权衡

1. **为什么首批把 OneBot 11 作为一等适配器，而不是只支持 OneBot 12？**
   - **取舍**：当前国内 QQ 社区 95% 以上的高活跃实现端（NapCat、Lagrange.Core、LLOneBot）都以 OneBot 11 为主力稳定协议。优先把 OneBot 11 做到生产级“开箱即用 + 全面防坑”，同时依靠内置 Satori 联邦桥（[412-adapter-and-encoder.md](./412-adapter-and-encoder.md)）无缝对接其他协议与后续 OneBot 12 生态，是投入产出比最高的务实路线。
2. **为什么默认脱敏降级 JSON/XML 卡片，而不直接把完整 JSON 喂给 Agent？**
   - **取舍**：QQ 群里的转发卡片和小程序 JSON 动辄十几 KB，不仅浪费大量 LLM Token，更是间接 Prompt 注入和钓鱼链接的重灾区。默认只提炼干净摘要文本，把安全风险堵在协议入口，同时通过 `cardSecurity.allowRawCards` 给有审计需求的管理员留出显式开关。
3. **为什么反向 WS 同时支持“独立端口”和“可选挂载 WebUI Hono 路由”？**
   - **取舍**：内网部署时独立端口零耦合最简单；公网单端口反代（如 Nginx/Cloudflare Tunnel 只暴露一个 HTTPS 端口）时，通过 `ctx.get('webui', true)` 复用 WebUI 端口能省去额外防火墙开孔——且因采用可选软探测，完全不违反控制平面隔离红线。

### 常见误区避坑

- **误区 1：在 `elysia.config.json` 中写 `"adapters": { "onebot": { ... } }` 并填明文 `accessToken`**
  - 正解：全仓所有插件与适配器一律配置在 `entries: [...]` 数组中，所有 `accessToken` / `webhookSecret` 必须写成 `${secret:...}` 或 `${env:...}`。
- **误区 2：把 OneBot 群消息里的 `audio`（语音）和 `text` 拼进同一个 Array 一次性发出**
  - 正解：QQ 协议禁止语音段与文本段混发；`OneBotMessageEncoder` 遇到 `audio` / `video` 节点前必须自动先 `flush()` 之前的文本段，再单独发出媒体段。
- **误区 3：给 QQ 群开 Agent 流式打字机或把 4000 字整篇论文一口气发出去**
  - 正解：OneBot 11 不支持编辑消息且单条超长极易被静默风控吞包；务必依赖 `BotCapabilities`（`streamingEdit: false, safeChunkLength: 1500`）交由上层 `StreamHub` 自动分段、再由群级 3 msg/s 令牌桶平稳送出。
- **误区 4：在适配器里写死群白名单逻辑**
  - 正解：适配器只负责忠实翻译协议与防风控，所有“仅在某几个群启用”的规则统一写在 `entries[i].filter` 或交由 `@elysia-ai/runtime` 的 `ctx.filters` 处理。

---

**关联文档**：
- 上一篇：[412 · Adapter/Bot 契约、MessageEncoder 发送管线与 Satori 双向联邦桥](./412-adapter-and-encoder.md)
- 协议模型基础：[411 · Universal 协议模型、Methods 元表与 Element/h 富消息 AST](./411-protocol-and-elements.md)
- B 站直播适配器：61 · B 站直播三模适配器插件 (`Elysia-Vtuber/docs/60-vtuber-plugins/61-adapter-bililive.md`)
- 配置与密钥红线：[22-config-and-secrets.md](../../20-conventions/22-config-and-secrets.md)
- 错误与编码规范：[23-errors-logging-and-style.md](../../20-conventions/23-errors-logging-and-style.md)
