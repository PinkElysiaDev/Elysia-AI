# 440 · WebUI 宿主

> **一句话**：WebUI 宿主是运行时唯一对外开的"窗口"——一个端口上同时提供 HTTP（静态页面 + 一元 RPC）与 WebSocket（事件推送 + 流式 RPC），并把鉴权、CORS、安全头、插件静态资源、健康检查、优雅关闭全部收在自己身上。
> **大白话**：它是一栋办公楼的一楼大厅：只有一个大门（单端口），进门先查工牌（鉴权），墙上贴着访客须知（安全头），左手边是公告栏（静态页面），右手边是收发室（RPC），楼里各科室有事就往大厅广播（WS 事件），下班时先请客人离开再锁门（优雅关闭）。

---

## 1. 一句话职责

**做**：监听端口；托管前端构建产物与插件静态资源；把 HTTP/WS 上的 RPC 帧交给 RPC 注册表；认证与作用域判定；CORS 与安全响应头；健康检查；优雅关闭与连接排空。

**不做**（划清边界，避免它长成一个"什么都能干"的怪物）：

| 不做 | 归谁 |
|---|---|
| 定义 RPC 方法与参数校验规则 | [441-RPC协议](441-RPC协议.md) |
| 渲染任何界面、管理前端状态 | [442-前端](442-前端.md) |
| 决定插槽与面板长什么样、怎么加载 | [443-ui-slots](443-ui-slots.md) |
| 读写数据库（含 `webui_tokens` 表） | `ctx.database`（表定义见 [31-数据库表结构](../../30-数据/31-数据库表结构.md) §3 末段） |
| 改配置（写 `elysia.json`） | `ctx.config`（见 [402-config](../kernel/402-config.md)） |
| 采集日志与指标 | `ctx.logger` / `ctx.metrics`（见 [450-可观测性](../ops/450-可观测性.md)） |
| 反向代理、TLS 证书签发、多实例负载均衡 | 部署层（见 [451-部署](../ops/451-部署.md)） |

**必须记住的一句话**：宿主是**传输层**。它只负责"把字节安全地送到正确的人手里"，任何业务判断都不在它这里。

## 2. 架构位置与依赖

### 2.1 分层位置

在 [10-总体架构](../../10-架构/10-总体架构.md) 的 L5 界面层，是"运行时 → 浏览器"的唯一出口：

```
浏览器 ──HTTP/WS──► webui 宿主（L5）
                      ├─► RpcRegistry ──► ctx.config / ctx.loader / ctx.agents / ctx.tools …
                      ├─► UISlotService（ctx.ui）──► 插槽与面板清单
                      └─► 静态文件系统（packages/webui/dist/client + 插件 dist/ui）
```

### 2.2 包与依赖

| 项 | 值 |
|---|---|
| 包名 | `@elysia-ai/webui` |
| 目录 | `packages/webui/` |
| 允许依赖 | `@elysia-ai/kernel`、`@elysia-ai/config`、`@elysia-ai/observability`（按 [12-仓库与文件结构](../../10-架构/12-仓库与文件结构.md) §2 的依赖表） |
| 禁止依赖 | `runtime`、`agent`、`database` 的任何具体实现（只允许 RPC 方法注册方在自己包里 import） |
| 运行时依赖（第三方） | 仅 Node 内置 `node:http`、`node:http2`（可选）、`node:fs/promises`、`node:crypto`；不引入 express/koa/fastify |

**为什么不用 express**：我们只需要三类行为——静态文件带缓存头、一个 POST 路由、一次 `upgrade` 事件。用 Node 内置 `http` 约 600 行即可写全，换来零依赖、可精确控制响应头、可精确控制关闭顺序。

### 2.3 内部子模块

```
packages/webui/src/
├── index.ts            # 聚合导出：WebuiHost 插件、UISlotService、类型
├── config.ts           # Config schema（zod）
├── service.ts          # WebuiService + UISlotService
├── http/
│   ├── server.ts       # createServer / listen / close / drain
│   ├── router.ts       # 精确路由表（method + path 模板）
│   ├── static.ts       # 静态资源：哈希、MIME、缓存头、ETag、Range
│   ├── headers.ts      # 安全头 + CSP 生成
│   └── upgrade.ts      # WS 握手与 origin 校验
├── auth/
│   ├── token.ts        # webui_tokens 读写、sha256、scope
│   ├── cookie.ts       # 签名 cookie：签发/校验/轮换
│   └── peer.ts         # RpcPeer 构造与 scope 判定
├── rpc/
│   ├── registry.ts     # 方法/主题注册表（441 的实现落点）
│   ├── dispatch.ts     # 一元、批量、超时、错误包装
│   └── ws.ts           # 帧编解码、心跳、订阅、背压
└── internal/           # 不导出（exports 封死）
```

## 3. 对外 API

### 3.1 服务声明

```ts
import { Service, type Context } from '@elysia-ai/kernel'

declare module '@elysia-ai/kernel' {
  interface Context {
    /** WebUI 宿主：HTTP/WS、静态资源、RPC 注册表 */
    webui: WebuiService
    /** UI 插槽与面板注册表（无 I/O，可独立于 HTTP 使用） */
    ui: UISlotService
  }
}
```

### 3.2 `WebuiService`

```ts
export type WebuiState =
  | 'created'      // 已构造，端口未监听
  | 'listening'    // 正常服务
  | 'draining'     // 停止收新连接，排空在途请求
  | 'closed'       // 已关闭，不可再用
  | 'failed'       // 监听失败（端口占用等），fiber FAILED

export interface WebuiStatus {
  readonly state: WebuiState
  readonly origin: string          // 例：http://127.0.0.1:5140（含 basePath 前缀去掉）
  readonly basePath: string        // 默认 '/'
  readonly port: number
  readonly startedAt: number | null
  readonly connections: number     // 当前 TCP 连接数（含 WS）
  readonly rpcInFlight: number
  readonly peerCount: number
}

export interface ListenOptions {
  /** 覆盖配置里的端口（测试用，0 = 随机端口） */
  port?: number
  host?: string
}

export class WebuiService extends Service {
  static inject = ['config', 'logger', 'metrics', 'database']
  static Config = WebuiConfig
  static [Service.metadata] = { config: WebuiConfig }

  constructor(ctx: Context)

  /** RPC 注册表；方法注册一律走它，不要在宿主上另开入口 */
  get rpc(): RpcRegistry

  get status(): WebuiStatus

  /** 显式开始监听。默认在 apply 末尾自动调用；测试可传 port:0 */
  listen(options?: ListenOptions): Promise<number>

  /** 注册一条精确 HTTP 路由（用于下载、导出、上传等非 RPC 响应） */
  route(def: HttpRoute): Disposable

  /** 挂一个目录到 URL 前缀（插件 CSS/图标/字体、面板 ESM） */
  static(prefix: string, dir: string, options?: StaticOptions): Disposable

  /** 排空并关闭；幂等 */
  close(options?: { drain?: boolean; timeoutMs?: number }): Promise<void>

  /** 生成一次性登录 URL（CLI `elysia start` 打开浏览器时用） */
  createLoginUrl(options?: { userId?: string; scopes?: RpcScope[]; ttlSec?: number }): string

  /** 判定一个入站请求是否可接受（供嵌入模式复用） */
  admit(request: Request): Promise<AdmitResult>
}

export interface AdmitResult {
  ok: boolean
  peer?: RpcPeer
  reason?: 'no-token' | 'bad-token' | 'expired' | 'bad-origin' | 'forbidden-scope'
  status: 200 | 401 | 403 | 404
}
```

### 3.3 `HttpRoute` 与静态目录

```ts
export interface RouteContext {
  readonly peer: RpcPeer
  readonly url: URL
  readonly request: Request
  readonly params: Readonly<Record<string, string>>   // 路径中的 :param
}

export interface HttpRoute {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'HEAD'
  /** 精确路径，支持一段 :param；不支持通配 */
  path: string
  scope?: RpcScope
  /** 显式声明请求体处理方式，宿主据此决定是否缓冲 */
  body?: 'none' | 'buffer' | 'stream'
  handler(ctx: RouteContext): Response | Promise<Response>
}

export interface StaticOptions {
  /** 是否允许列目录（永远 false，只为显式表达） */
  index?: false
  /** 额外允许的扩展名；默认取内置白名单 */
  extensions?: string[]
  /** 是否要求鉴权（默认 true；面板 ESM 需要 false 以便 iframe 内无 cookie 场景） */
  public?: boolean
  /** 单文件大小上限，默认 16 MiB */
  maxBytes?: number
}
```

### 3.4 `UISlotService`（详细语义见 [443](443-ui-slots.md)）

```ts
export class UISlotService extends Service {
  constructor(ctx: Context)          // super(ctx, 'ui')

  register(contribution: SlotContribution): Disposable
  registerPanel(panel: PanelDefinition): Disposable
  get(name: SlotName): SlotDescriptor | undefined
  list(): readonly SlotDescriptor[]
  /** 解析出最终渲染顺序（single/list/keyed/chain 各自规则） */
  resolve(name: SlotName): ResolvedSlot
  /** 单调递增；任何注册/撤销都会 +1，用于前端增量刷新 */
  readonly revision: number
}
```

## 4. 数据结构

### 4.1 URL 布局（单端口上的全部入口）

| 方法 | 路径 | 用途 | 鉴权 | 缓存 |
|---|---|---|---|---|
| `POST` | `/rpc` | 一元 / 批量 RPC | cookie 或 bearer | `no-store` |
| `GET` | `/rpc`（`Upgrade: websocket`） | WS 通道：事件 + 流式 RPC | cookie 或 `?token=` | — |
| `GET` | `/`、`/plugins`、`/sessions/...` | SPA 入口，返回 `index.html` | 无（页面自己再调 RPC） | `no-store` |
| `GET` | `/assets/<hash>.<ext>` | 前端构建产物 | 无 | `immutable, 1y` |
| `GET` | `/plugin-assets/<pluginId>/<file>` | 插件 CSS / 图标 / 字体 | 无 | `immutable, 1y` |
| `GET` | `/panels/<pluginId>/<panelId>.js` | 面板 ESM 入口 | 无 | `max-age=300` |
| `GET` | `/healthz` | 存活探针 | 无 | `no-store` |
| `GET` | `/readyz` | 就绪探针 | 无 | `no-store` |
| `GET` | `/login?token=<t>` | token → cookie 交换，302 到 `basePath`（CLI 打开浏览器用） | token | `no-store` |
| `POST` | `/login?token=<t>` | 同上但返回 `{ ok: true }`，供 SPA 启动时用 XHR 换取（避免整页跳转） | token | `no-store` |

**SPA 回退规则**：只有 `GET` 且 `Accept` 含 `text/html` 且路径不含 `.` 时回退到 `index.html`。避免把 `/assets/foo.js` 的 404 变成一份 HTML（那会让浏览器把 HTML 当 JS 执行，报错极难查）。

### 4.2 鉴权凭据

| 凭据 | 载体 | 生命周期 | 存储 |
|---|---|---|---|
| 登录令牌（token） | URL query `?token=` 或 `Authorization: Bearer` | 由 `expires_at` 决定，可为永久 | `webui_tokens.token_hash = sha256(token)` |
| 会话 cookie | `ely_sid`，值 `v1.<tokenId>.<exp>.<hmac>` | 默认 7 天，滚动续期上限 30 天 | 不落库（无状态），密钥在 `data/credentials.json` |
| 一次性登录 URL | `?token=<临时令牌>` | 默认 120 秒 | 内存 Map，用完即删 |

```ts
/** 定义在 441（协议）的 rpc/protocol.ts，此处 import 后再 re-export；全仓只有一处定义 */
import type { RpcPeer, RpcScope } from './rpc/protocol.ts'
export type { RpcPeer, RpcScope }

export interface TokenRecord {
  readonly id: string
  readonly tokenHash: string
  readonly userId: string | null
  readonly label: string | null
  readonly scopes: readonly RpcScope[]
  readonly expiresAt: number | null
  readonly lastUsedAt: number | null
  readonly createdAt: number
}

export interface CookieClaims {
  readonly v: 1
  readonly tokenId: string
  readonly exp: number       // 绝对过期，Unix 毫秒
  readonly iat: number
}
```

**cookie 属性**：`HttpOnly; Path=/; SameSite=Strict; Max-Age=<ttl>`，仅在宿主自身监听 TLS 时加 `Secure`。签名绑定 `host:port`（防跨端口重放），密钥轮换后全部 cookie 立即失效。

### 4.3 安全响应头（每个响应都带）

```
Content-Security-Policy: default-src 'self'; script-src 'self' 'nonce-<per-build>'; style-src 'self' 'unsafe-inline';
  img-src 'self' data: blob:; font-src 'self'; connect-src 'self' ws: wss:;
  frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
X-Frame-Options: DENY
Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Resource-Policy: same-origin
Strict-Transport-Security: max-age=31536000   # 仅 TLS
```

面板 iframe 例外：面板响应自带 `frame-ancestors 'self'`，且只允许被宿主的 `/panel/*` 页面嵌入；`X-Frame-Options` 对面板路由不发送（`DENY` 会与 `frame-ancestors` 互斥）。

`connect-src` 里的 `ws:` 会在 TLS 下自动收窄成 `wss:`——用一个 `buildCsp(status)` 函数按实际协议生成，不要写死字符串。

### 4.4 健康检查响应

```ts
export interface HealthPayload {
  status: 'ok'          // healthz 永远 ok，只要进程能响应
  pid: number
  uptimeMs: number
  version: string
}

export interface ReadyPayload {
  status: 'ok' | 'degraded' | 'starting'
  checks: Array<{ name: string; ok: boolean; detail?: string }>
  // name: 'kernel-settled' | 'config-loaded' | 'database-migrated' | 'rpc-mounted' | 'agents-ready'
}
```

`/readyz` 在不是全 `ok` 时返回 **503**，让编排系统（容器、守护进程）知道"别把流量打进来"。`/healthz` 不检查任何依赖——它只回答"进程还活着吗"，用于区分"卡死"与"依赖挂了"。

## 5. 生命周期

### 5.1 状态迁移

| 触发 | 从 | 到 | 做什么 |
|---|---|---|---|
| fiber 进入 ACTIVE（`apply` 末尾） | `created` | `listening` | 建 `http.Server`；挂 `request`/`upgrade` 监听；`listen(port)`；就绪后 `ctx.emit('webui/listening', status)`；打印一次可点击 URL |
| 端口被占用（`EADDRINUSE`） | `created` | `failed` | 抛出 `WebuiError('ERR_WEBUI_LISTEN')`；fiber FAILED；**不自动换端口**（换端口会让用户找不到面板） |
| 配置 `port`/`host`/`basePath` 变更（L1） | `listening` | `listening` | 先 `close({drain:true})` 旧 server，再按新参数 `listen()`；期间向所有 WS 发 `system/notice(code='rebind')` |
| 收到 `SIGTERM` / `SIGINT` / 守护进程要求重启 | `listening` | `draining` | 停止 accept；向 WS 广播 `notice(code='shutdown')`；拒绝新 RPC（503）；等在途 RPC 与上传完成，超 `shutdownTimeoutMs` 强制断开 |
| 排空完成（或超时） | `draining` | `closed` | 关闭全部 WS（1001）、销毁 server；`ctx.emit('webui/closed')` |
| fiber 卸载（effect 回滚） | 任意 | `closed` | 同上，由 `ctx.effect(() => () => this.close())` 兜底 |
| 任意状态调 `close()` | → | `closed` | 幂等，重复调用返回同一个 promise |

```
          ┌─────────┐  listen()   ┌───────────┐
          │ created │────────────►│ listening │◄──┐
          └────┬────┘             └─────┬─────┘   │ rebind(L1)
               │ EADDRINUSE             │ SIGTERM │
               ▼                        ▼         │
          ┌─────────┐             ┌───────────┐  │
          │ failed  │             │ draining  │──┘
          └─────────┘             └─────┬─────┘
                                        │ drain done / timeout
                                        ▼
                                   ┌─────────┐
                                   │ closed  │
                                   └─────────┘
```

### 5.2 启动阶段（与 loader 对齐）

1. **注册路由**：`/healthz`、`/readyz`、`/rpc`、`/login`、静态前缀（`/assets`、`/plugin-assets`、`/panels`）。
2. **装 RPC**：`ctx.webui.rpc` 已可用；此时各插件已在各自 `apply` 里注册完方法（依赖 `ctx.webui` 的插件在宿主 ACTIVE 之后激活，见 [14-生命周期](../../10-架构/14-生命周期.md)）。
3. **构 UI 清单**：向 `ctx.ui` 取 `revision` 与全部插槽/面板，生成 `/api` 静态清单（也可由 `ui.registry` RPC 取，二者同源）。
4. **监听**：`listen(port)`。**监听放在最后**，保证端口一通就能服务，不出现"连上了但 RPC 还没挂"的窗口。
5. **广播**：`webui/listening` → 前端若已连着就重连（热重载场景）。

### 5.3 一次请求的判定顺序（顺序不可换）

```
TCP accept
 → ① Host 头校验（必须等于绑定地址 / publicUrl / trustedHosts 之一）
 → ② Origin 校验（跨站请求直接 403；WS 升级必须过）
 → ③ 路径匹配（静态 / RPC / 精确路由 / 404）
 → ④ 鉴权（需要时）：cookie 或 bearer → RpcPeer
 → ⑤ 作用域判定：peer.can(route.scope)
 → ⑥ 执行 → 响应（带 traceId 与安全头）
```

**为什么 ①② 在鉴权之前**：防 DNS rebinding 与跨站页面借用用户浏览器里的 cookie。先判来源，再判身份，两者都不通过时永远返回 403/401，不要泄露"这个 token 是否存在"。

## 6. 配置项

写在 `elysia.json` 的根 `webui` 段；schema 在 `packages/webui/src/config.ts`，reloadLevel 标在字段注释里。

```jsonc
{
  "webui": {
    "enabled": true,                    // L1：关掉即卸载宿主
    "host": "127.0.0.1",                // L1
    "port": 5140,                       // L1：0 = 随机端口（测试用）
    "publicUrl": null,                  // L1：对外地址，反代场景填 https://bot.example.com
    "basePath": "/",                    // L1：子路径部署，如 "/admin/"

    "auth": {
      "mode": "token",                  // L0：token | none（none 仅允许 host 为 loopback，否则启动报错）
      "sessionTtlSec": 604800,          // L0
      "sessionMaxTtlSec": 2592000,      // L0
      "queryToken": true,               // L0：允许 ?token= 登录
      "trustedHosts": []                // L1：额外允许的 Host 头，如 "bot.example.com"
    },

    "tls": {
      "enabled": false,                 // L1
      "certFile": null,
      "keyFile": null
    },

    "cors": {
      "enabled": false,                 // L1：默认全关，前后端同源
      "allowedOrigins": [],             // 例 ["https://ops.example.com"]，不接受 "*"
      "allowCredentials": true
    },

    "static": {
      "precompressed": true,            // L0：存在 .br/.gz 时优先直发
      "maxAgeSec": 31536000             // L0
    },

    "rpc": {
      "batchLimit": 32,                 // L0
      "maxBodyBytes": 1048576,          // L0
      "requestTimeoutMs": 15000,        // L0
      "ws": {
        "heartbeatSec": 25,             // L0
        "maxSubscriptions": 64,         // L0
        "eventBufferSize": 1000         // L1：断点续订环形缓冲深度
      },
      "expose": {
        "events": ["config/*", "plugin/*", "agent/*", "approval/*", "message/created", "bot/status", "system/*"],
        "methods": ["*"]
      }
    },

    "dev": {
      "enabled": false,                 // L1：允许 Vite dev server 跨源
      "viteOrigin": "http://localhost:5173"
    },

    "ui": {
      "allowModuleSlots": false,        // L1：允许插件用动态 ESM 组件（而非声明式描述符）
      "panelSandbox": "allow-scripts"   // L1
    },

    "shutdownTimeoutMs": 5000           // L0
  }
}
```

**每条默认值都能直接启动**：不改任何配置，`elysia start` 就会在 `http://127.0.0.1:5140/?token=<一次性>` 打开面板。

### 6.1 反代场景的三条硬要求

1. `publicUrl` 必须填，否则 WS 的 origin 校验会拒掉反代后的来源。
2. 反代必须传递 `X-Forwarded-Proto`，且宿主只信任来自 `trustedHosts` 的转发头。
3. 反代需为 `/rpc` 开 WS 升级（`proxy_set_header Upgrade $http_upgrade`），并关闭响应缓冲。

## 7. 事件与扩展点

### 7.1 宿主发出的事件

| 事件 | 载荷 | 时机 |
|---|---|---|
| `webui/listening` | `WebuiStatus` | 端口开始接受连接 |
| `webui/closed` | `{ reason: 'dispose' \| 'shutdown' \| 'rebind' \| 'error' }` | server 完全关闭 |
| `webui/peer-connected` | `{ peerId, via, remoteAddress }` | 新 WS 连接完成 hello |
| `webui/peer-disconnected` | `{ peerId, code, reason }` | WS 断开 |
| `webui/request` | `{ method, path, status, durationMs, traceId }` | 每个 HTTP 请求结束（采样由 observability 决定） |

### 7.2 扩展点

| 想做的事 | 用它 |
|---|---|
| 加一个 RPC 方法 | `ctx.webui.rpc.method()`（见 [441](441-RPC协议.md) §3） |
| 加一条文件下载路由 | `ctx.webui.route({ method:'GET', path:'/export/:id', ... })` |
| 让前端访问插件静态文件 | `ctx.webui.static('/plugin-assets/<id>', pluginDir)`，在插件 `apply` 里挂 |
| 加一个 UI 插槽/面板 | `ctx.ui.register()` / `registerPanel()`（见 [443](443-ui-slots.md)） |
| 想换整台传输（比如接到已有 express 应用） | 只实现 `admit()` + `rpc` 分派；`WebuiService` 的 `listen/close` 可不用 |

### 7.3 不放扩展点的地方

- **不允许插件改 CSP**。CSP 由宿主统一生成；面板需要额外能力（如 `unsafeEval`）时走 `ui.panelSandbox` 的受控档位，而不是让插件自己拼头。
- **不允许插件自己 `http.createServer`**。端口是稀缺资源，且第二台服务器不会带鉴权与安全头。

## 8. 错误处理与降级

| 场景 | 行为 |
|---|---|
| 端口占用 `EADDRINUSE` | fiber FAILED，错误信息里给出"被谁占用"的提示与改端口配置的路径；不自动重试、不静默换端口 |
| 证书文件读不到 / 过期 | L1 重绑定失败，恢复旧监听（若旧监听已关则进入 `failed`）；`/healthz` 仍可用（走明文仅本机） |
| 静态文件缺失 | 返回 404 JSON `{ error: 'not-found' }`，不抛异常；不写 error 日志（会刷屏），写 debug |
| RPC 超时 | 返回 `-32000` 语义的应用错误 `ERR_TIMEOUT`；不 cancel 底层业务（由方法自己看 `peer.signal`） |
| WS 消息过大 | 直接 1009 关闭，日志记 `peerId` 与大小 |
| WS 心跳超时 | 服务端主动 1001 关闭；前端按退避重连（见 [441](441-RPC协议.md) §7） |
| 前端产物缺失（`dist/client` 不存在） | `listening` 但 `/` 返回一张内置的纯 HTML 提示页："前端未构建，运行 `pnpm build`"；RPC 与健康检查照常工作 |
| 面板 ESM 加载失败 | 由前端降级（见 [443](443-ui-slots.md) §8），宿主只负责把 404/500 如实返回 |
| 关闭超时 | 强制 `server.closeAllConnections()`，记 warn，进程继续退出流程 |
| 未捕获的 handler 异常 | 500 + `traceId`；同时 `ctx.logger.error` 带栈；**绝不把栈写进响应体** |

**fail-closed 在鉴权上的体现**：`auth.mode: 'none'` 且 `host` 不是 loopback → 启动直接失败，而不是"先跑起来再警告"。配置错误必须在启动期暴露（与 [02-六痛点对策](../../00-总纲/02-六痛点对策.md) 的"错误不再静默"一致）。

## 9. 与其他模块的边界

| 相邻模块 | 边界 |
|---|---|
| [441-RPC协议](441-RPC协议.md) | 宿主只搬帧：解析 HTTP 请求体 → 交给注册表 → 序列化结果。**方法语义、错误码、事件主题全在 441** |
| [442-前端](442-前端.md) | 宿主只提供"文件 + 缓存头 + URL 布局"。前端不 import 宿主任何运行时代码，只共享 `.d.ts` 类型 |
| [443-ui-slots](443-ui-slots.md) | `ctx.ui` 持有清单；宿主负责把面板 ESM 与插件静态资源以正确 MIME/缓存头送出去，不解释内容 |
| [402-config](../kernel/402-config.md) | 配置读写一律经 `ctx.config`；宿主的 `config.apply` RPC 只是转发 + 鉴权 |
| [401-loader](../kernel/401-loader.md) | `plugin.*` 系列 RPC 转发给 `ctx.loader`；宿主不自己算入口树 diff |
| [450-可观测性](../ops/450-可观测性.md) | 日志/指标由 `ctx.logger`、`ctx.metrics` 提供；宿主只额外产生 `webui/request` 事件 |
| [451-部署](../ops/451-部署.md) | TLS、反代、备份都在部署层；宿主只认 `publicUrl` 与 `trustedHosts` |
| [452-守护进程](../ops/452-守护进程.md) | 守护进程用 `/readyz` 判活；L2 重启时宿主负责广播 `shutdown` 通知，前端靠重连恢复 |

**一条容易被违反的边界**：宿主不得 import `@elysia-ai/agent` 或 `@elysia-ai/runtime`。`agent.prompt` 这类方法由 agent 包自己注册到 `ctx.webui.rpc`，宿主对"agent"这个词一无所知。

## 10. 测试要点

### 10.1 单元

| 用例 | 断言 |
|---|---|
| 路径匹配 | `/rpc` 不走 SPA 回退；`/assets/a.js` 404 返回 JSON 而非 HTML |
| MIME 白名单 | `.mjs` → `text/javascript`；`.svg` → `image/svg+xml`；未知扩展名 → 404 而不是 `application/octet-stream` |
| CSP 生成 | TLS 下 `connect-src` 含 `wss:`；dev 模式下含 `viteOrigin` |
| cookie 签名 | 改一位签名 → 校验失败；换端口 → 失效；过期 → 失效 |
| scope 判定 | `admin` 蕴含 `write` 蕴含 `read`；`agent` 不蕴含 `write` |
| Host/Origin 校验 | `Host: evil.com` → 403；`Origin: https://evil.com` → 403；`sec-fetch-site: cross-site` → 403 |
| 优雅关闭 | 有在途 RPC 时 `close()` 等它完成；超时后强制断开且 promise 只 resolve 一次 |

### 10.2 集成（真实端口 + 真实 WS）

- 起 `port: 0`，用 `undici` 与 `ws` 客户端跑通：登录 → cookie → `POST /rpc` → `GET /rpc` 订阅 → 收事件 → 关闭。
- 配置热改 `port`：旧连接收到 `rebind` 通知，新端口在 200ms 内可用。
- 前端产物缺失时 `/` 返回提示页且 `/healthz` 200。
- 并发 200 个 WS 连接 + 1000 次 unary，无句柄泄漏（`process.getActiveResourcesInfo()` 前后对比）。

### 10.3 安全回归（必须进 CI）

1. 未带凭据访问 `POST /rpc` → 401，且响应体不含方法名。
2. `auth.mode:'none'` + `host:'0.0.0.0'` → 启动失败。
3. 路径穿越：`/assets/../../etc/passwd`、`/plugin-assets/x/%2e%2e%2f` → 400/404，绝不返回文件。
4. 面板 iframe 的 `sandbox` 属性与实际下发一致；`frame-ancestors` 不出现 `*`。
5. 大请求体：> `maxBodyBytes` → 413，且连接不进入半开状态。

### 10.4 性能

- 静态资源 304 命中率：二次访问应全部 304（`ETag`/`If-None-Match`）。
- 空载内存：驻留增量 < 30 MB（相对未装 webui）。
- 冷启动到 `listening` < 150ms（本地 SSD，不含前端构建）。

## 11. 反模式 / 禁止事项

1. ❌ **在宿主里写业务逻辑**。哪怕只是"顺手查一下插件列表"——那也是 `ctx.loader` 的事。
2. ❌ **给插件开"自己注册 express 路由"的口子**。要加路由用 `webui.route()`，这样 scope 与安全头统一生效。
3. ❌ **用 `Access-Control-Allow-Origin: *` 配 `Allow-Credentials: true`**。浏览器会直接拒绝，且这是配置错误而不是"能跑就行"。
4. ❌ **把 token 写进日志或 URL 的 referer 可见处**。登录后必须 302 到干净 URL，且 `Referrer-Policy: no-referrer`。
5. ❌ **在 `listen()` 成功后立刻广播"就绪"**。就绪 = RPC 已挂 + DB 已迁移，那是 `/readyz` 的语义。
6. ❌ **用 `server.close()` 当"优雅关闭"**。它不等 WS，也不等在途请求；必须自己排空。
7. ❌ **给 `index.html` 加长缓存**。前端发版后用户会永远看不到新版（这是最经典的自伤）。
8. ❌ **让 `/healthz` 检查数据库**。依赖抖动会让编排系统误杀健康进程，形成雪崩。
9. ❌ **在多处生成 CSP 字符串**。只有一个 `buildCsp()`。
10. ❌ **把文件系统路径直接拼进 URL 而不做规范化**。所有静态路径必须 `path.resolve` 后校验前缀。

## 12. 未决事项

### 12.1 HTTP/2 与 HTTP/3 支持

- **方案 A（倾向）**：只做 HTTP/1.1 + WS。理由：单机自用场景 90%，反代（Caddy/Nginx）会替我们做 h2/h3；代码量少一半。
- **方案 B**：TLS 开启时用 `node:http2` 并支持 `allowHTTP1`。代价：`upgrade` 语义在 h2 下不同（需 RFC 8441 的 extended CONNECT），WS 库要换。
- 触发条件：出现"必须直连且必须 h2"的部署需求时再评估。

### 12.2 是否需要内置多用户登录（账号密码 / OAuth）

- **方案 A（倾向）**：只做 token + cookie。用户量是个位数，token 够用，且没有密码就不用处理哈希、找回、锁定。
- **方案 B**：接 OAuth（GitHub / 飞书），把 `users` 表当主体。代价：多一套回调路由与会话绑定，且引入外部依赖可用性问题。
- 现状：`webui_tokens.user_id` 已预留，方案 B 可以在不改表的前提下后加。

### 12.3 `auth.mode: 'none'` 是否保留

- **方案 A**：保留，仅限 loopback + 显式配置。开发体验好。
- **方案 B**：彻底删除，永远要求 token。安全但首次启动多一步。
- 暂定 A，并在启动日志里打一条显眼的 warn。
