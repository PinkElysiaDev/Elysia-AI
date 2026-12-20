# 441 · 常驻控制平面宿主、类型化 RPC 与增量同步协议（Control Plane & RPC）

> **所属层**：L5 · 独立控制平面（Control Plane）｜**核心包**：`@elysia-ai/webui`（服务键 `ctx.webui`）｜**关联前端**：[442 · 前端架构、SlotCore 与 MCP Apps 沙箱](./442-frontend-and-extensions.md)

---

## 一、一句话职责与通俗类比

**一句话职责**：`@elysia-ai/webui`（`ctx.webui`）是 Elysia-AI 在冷启动 **P2 阶段**就率先拉起的**常驻控制平面宿主**——单端口整合 Hono HTTP API、强类型 RPC、静态 SPA 托管、MCP Apps 资源分发与单条复用 WebSocket 增量同步通道，**彻底独立于数据库与业务插件存活**。

**通俗类比**：把 Elysia-AI 整套系统想象成一座现代化机场：
- 业务插件、聊天平台适配器和数据库是**航站楼、登机口与行李传送带（数据平面）**——随时可能检修、换零件或临时停电；
- `ctx.webui` 则是**自带独立发电机与独立门禁的机场塔台（控制平面）**——门禁名册锁在塔台自己的保险箱（`data/webui-auth.json`）里，不靠航站楼供电（**绝不硬依赖 `ctx.db`**）。哪怕地下数据库正在切换驱动、或者某个插件配置写崩了，塔台大屏照样亮着，雷达链路（WebSocket）一根不断，运维人员可以直接在浏览器里看报错、改配置、点热重载并亲眼看着航班恢复起飞。

> 本模块与 [442 · 前端架构](./442-frontend-and-extensions.md) 联手，从根部兑现 [02 · Koishi 六大痛点复盘](../../00-overview/02-koishi-pain-points.md) 中**痛点 5（改配置频繁导致前端白屏重启）**的架构级根治承诺。

---

## 二、包归属、服务键与依赖边界

### 2.1 包与子入口归属

| 项目 | 规范定义 |
|---|---|
| **npm 包名** | `@elysia-ai/webui`（仓库路径：`packages/webui/`） |
| **对外服务键** | `ctx.webui`（由 `WebuiService` 注册，权威登记见 [20 · 插件与服务 API](../../20-conventions/20-plugin-and-service-api.md)） |
| **纯类型契约子入口** | `@elysia-ai/webui/contracts`（纯浏览器安全类型与常量，**严禁任何 Node 内置模块、Zod 运行时或服务端包导入**；RPC Schema 位置采用零 Zod 依赖的结构化接口 `RpcSchemaLike<T>`，供 `@elysia-ai/webui-client` 通过 `import type` 安全引用） |
| **底层技术底座** | `hono` + `@hono/node-server` + `ws`（严格拒绝手写 `node:http` 路由解析、Body 解析与静态文件托管轮子，见 [11 · 技术选型](../../10-architecture/11-tech-stack.md)） |

### 2.2 依赖红线与二值化注入边界

根据 [12 · Monorepo 仓库结构与 6 条红线](../../10-architecture/12-repo-and-file-structure.md) 的**红线 3（控制平面禁硬绑数据库）**与 [20 · 依赖注入二值化规范](../../20-conventions/20-plugin-and-service-api.md)：

| 依赖类别 | 目标服务 / 包 | 接入方式 | 架构铁律与降级行为 |
|---|---|---|---|
| **唯一强依赖（`inject`）** | `ctx.config`、`ctx.loader`（以及内核内置 `events` / `logger` / `reflect` / `registry`） | `static readonly inject = ['config', 'loader'] as const` | 仅依赖 L0 `@elysia-ai/kernel`，确保在冷启动 **P2 阶段**（早于 P3 数据库与 P4 业务插件）即可完成挂载并监听端口。 |
| **严禁硬依赖** | **`ctx.db`（`@elysia-ai/database`）** | **禁止写入 `package.json` `dependencies` / `peerDependencies`，禁止写入 `inject`** | **核心红线！**鉴权会话与令牌存放在本地 `data/webui-auth.json` + 内存缓存；仅在响应“数据库浏览 / 历史会话 / 用户查询”RPC 时调用 `ctx.get('db', true)` 探测。DB 离线或 L1 切换 `database.url` 期间，WebUI 端口与全部 WS 连接**零重启、零掉线**，仅受影响的数据浏览接口返回结构化降级状态。 |
| **可选业务观测源** | `ctx.protocol`、`ctx.runtime`、`ctx.filters`、`ctx.permissions`、`ctx.agent`、`ctx.fusion` | 运行时按需调用 `ctx.get(key, true)` | 通过 `RpcManifest` 向前端如实宣告各命名空间在线状态；某个业务服务未启用或正在 L1 重载时，前端对应面板自动展示轻量“模块离线/重载中”提示，不影响其余工作台。 |
| **静态前端构建产物** | `@elysia-ai/webui-client` | 构建期静态资源目录嵌入，由 `@hono/node-server/serve-static` 托管 | 不在运行时执行任何前端编译或 Vite Dev Server（开发态热更新由 `@elysia-ai/cli` 代理）。 |

### 2.3 权威事件订阅白名单（严禁通配符！）

根据 [21 · 权威事件登记表](../../20-conventions/21-events-and-pipeline.md)，Cordis v4 事件总线为精确字符串哈希表，**全仓严禁 `ctx.on('config/*')`、`ctx.on('agent/*')` 等任何星号通配符写法**。`@elysia-ai/webui` 只能订阅以下**7 个精确权威事件白名单**（6 个进环形补洞缓冲的可靠控制面事件 + 1 个走易失通道的 `agent/turn-delta` 逐 token 流；另通过 `@elysia-ai/kernel` 暴露的日志环形缓冲订阅器接收实时日志流）：

| 精确事件名 | 来源包 | 转换为 WS 主题（通道） | 说明 |
|---|---|---|---|
| `config/reconciled` | `@elysia-ai/kernel` | `config.patch`（可靠 `seq`） | 推送配置快照版本号、RFC 6902 JSON Patch 增量与校验结果（所有密钥字段已脱敏） |
| `plugin/status-changed` | `@elysia-ai/kernel` | `plugin.delta`（可靠 `seq`） | 推送单个 Fiber 状态迁移（`PENDING`/`LOADING`/`ACTIVE`/`FAILED`/`UNLOADING`/`DISPOSED`）与精确报错 |
| `protocol/bot-status` | `@elysia-ai/protocol` | `bot.status`（可靠 `seq`） | 推送各平台 Bot 在线状态、延迟与断线原因 |
| `agent/turn-delta` | `@elysia-ai/agent` | `agent.turnDelta`（易失 `volatile`，零 `seq`） | 经 `broadcastVolatile` 推送逐 token 流式文本与思维链草稿，不占用 2000 帧补洞环 |
| `agent/event-appended` | `@elysia-ai/agent` | `agent.stream`（可靠 `seq`） | 转发已落盘拿 `seq` 的 Agent 消息、工具调用与 Turn 终态帧 |
| `agent/approval-requested` | `@elysia-ai/agent` | `approval.update`（可靠 `seq`） | 实时弹出待审批工具卡片与倒计时 |
| `agent/approval-resolved` | `@elysia-ai/agent` | `approval.update`（可靠 `seq`） | 广播跨端审批结果（无论在群聊还是另一浏览器标签页点过批准，所有 WebUI 卡片瞬间同步收起） |

---

## 三、核心概念与工作机制

### 3.1 控制平面单端口多路复用与物理隔离全景

`@elysia-ai/webui` 在单个监听端口（默认 `127.0.0.1:5140`）上，通过 Hono 路由层与 HTTP `upgrade` 钩子将全部控制平面流量 cleanly 分流，并通过可选探测与数据平面解耦：

```mermaid
flowchart TB
  subgraph BROWSER["浏览器 / 反向代理客户端"]
    SPA["@elysia-ai/webui-client (React 19 SPA)"]
    IFRAME["MCP Apps 沙箱 iframe\n(opaque origin, 仅静态资源 + postMessage)"]
  end

  subgraph CP["控制平面 · @elysia-ai/webui (P2 阶段即启动，常驻不倒)"]
    direction TB
    PORT["单端口 Node HTTP/HTTPS Server\n默认 127.0.0.1:5140 (支持 webui.tls 直连 HTTPS)"]
    GUARD["安全拦截层\nHost/Origin 校验 · TrustedProxy · RBAC (owner/observer)"]

    subgraph ROUTES["Hono 路由与 WS 分流"]
      R_AUTH["/api/auth/*\n状态探测 / 登录(限速) / 登出 / 首次初始化"]
      R_MANIFEST["GET /api/manifest\n角色作用域能力、槽位与 MCP Apps 清单"]
      R_RPC["POST /api/rpc/:ns/:method\n强类型双向校验 RPC + 密钥脱敏"]
      R_EXT["/api/ext/:pluginId/*\n受管理员保护的插件扩展子路由"]
      R_WS["/api/ws (ws upgrade)\n心跳 + Baseline + lastSeq 增量补洞 + 易失流通道"]
      R_APPS["/apps/:pluginId/*\nMCP Apps 只读静态资源 (独立 CSP, 禁 Cookie)"]
      R_PUB["/overlay/* · /public/:pluginId/*\n受限公开挂载 (剥离管理 Cookie, 插件自带只读令牌/验签)"]
      R_HEALTH["/healthz · /readyz\n存活与模块就绪探针 (实现于 service.ts)"]
      R_SPA["/*\n静态 SPA 产物 + clientBuildHash"]
    end

    AUTH_STORE["独立鉴权文件\ndata/webui-auth.json (0600)\n+ 内存会话 Map"]
    RING["事件序列环形缓冲\nEventSeqRingBuffer (2000 帧)\n+ 内核日志缓冲 (1000 条)"]

    PORT --> GUARD
    GUARD --> ROUTES
    R_AUTH --- AUTH_STORE
    R_RPC --- AUTH_STORE
    R_WS --- AUTH_STORE
    R_WS --- RING
  end

  subgraph KERNEL["L0 内核 (唯一强依赖)"]
    K_CFG["ctx.config (JSONC + Secret Redactor)"]
    K_LDR["ctx.loader (Fiber 树与诊断)"]
    K_EVT["ctx.events (7 个精确白名单事件)"]
  end

  subgraph DP["L1~L4 数据平面 (可随时 L1 热重载，零影响控制面)"]
    DB["ctx.db (可选只读)"]
    BIZ["ctx.protocol / runtime / filters / permissions / agent / fusion"]
  end

  SPA <-->|"Cookie + HTTP RPC / 单条 WS"| PORT
  IFRAME -->|"无 Cookie 拉取静态脚本"| R_APPS
  R_RPC --> K_CFG
  R_RPC --> K_LDR
  K_EVT -->|"精确白名单订阅"| RING
  R_RPC -.->|"按需 ctx.get(..., true)\n离线则优雅降级"| DB
  R_RPC -.->|"按需 ctx.get(..., true)"| BIZ
```

### 3.2 双模式鉴权、角色权限与网络安全边界

Control Plane 管着配置写回、高危工具审批与密钥替换，安全模型必须默认收紧（**Fail-Closed**）：

1. **独立本地鉴权存储（`data/webui-auth.json`）**
   - **零数据库依赖**：所有管理员账号、引导令牌哈希、会话签名主密钥全部存在 `data/webui-auth.json`（POSIX 强制 `0600` 权限，原子 `.tmp + rename` 写盘），启动时加载入内存缓存。
   - **首次启动引导模式（Bootstrap Token）**：如果首次启动时 `data/webui-auth.json` 不存在，框架自动使用 `crypto.randomBytes(24).toString('base64url')` 生成一次性管理员引导令牌，并在终端输出带登录引导提示的本地地址（若 `elysia.config.json` 中显式配置了 `webui.auth.mode = "token"` 与 `${secret:webui.admin_token}`，则直接接受该令牌校验）。管理员首次登录后可设置常规账号密码（使用 Node 原生 `crypto.scrypt` 强哈希 + 随机 16 字节盐存储）。
   - **双模式会话凭据与 `webui.auth.mode`**：
     - `webui.auth.mode` 枚举为 `'token' | 'cookie' | 'both'`，默认 **`'token'`**（L0 热读生效）：`'token'` 模式禁用 `POST /api/auth/login` 的账密登录分支（仅允许令牌登录换取 Cookie 或 `Bearer` 访问）；`'cookie'` 模式忽略 `Authorization: Bearer` 请求头；所有模式下已签发的 `elysia_session` Cookie 均被接受；
     - **浏览器交互模式（Cookie）**：登录成功后下发 HMAC-SHA256 签名会话 Cookie（`elysia_session`，强制 `HttpOnly`、`SameSite=Lax`、在直连配置 `webui.tls` 或经可信反向代理 `X-Forwarded-Proto: https` 时自动开启 `Secure`），彻底防止 XSS 偷取令牌；
     - **自动化/CLI 模式（Bearer Token）**：支持静态管理员令牌 `webui.auth.adminToken`、一次性引导令牌及 `data/webui-auth.json` 中的 `ely_*` API Token（带角色与可选过期时间，仅存储 `sha256$<hex>` 哈希，通过 `Authorization: Bearer <token>` 传递，**绝不接受 URL 查询串传令牌**）。
   - **WS 握手鉴权**：客户端发起 `GET /api/ws` 升级请求时，网关直接在 `upgrade` 阶段校验 **`Authorization: Bearer <token>`** 或 **`Cookie: elysia_session`**（未引入额外 WS Ticket 机制），并要求至少具备 `observer` 角色；**校验失败直接写原始 HTTP `401`/`403` JSON 响应并销毁 socket**，绝不先建立连接再鉴权。

2. **显式双角色 Fail-Closed 拦截（`owner` vs `observer`）**
   - **`owner`（Admin Owner）**：拥有完整读写权限（修改 `elysia.config.json`、写入 `data/secrets.json`、启停/重载插件、批准/拒绝 Agent 高危工具、触发 L2 重启、管理账号与身份重绑重试）。
   - **`observer`（Read-Only Observer）**：仅允许调用显式标注 `access: 'observer'` 的只读查询与实时观测订阅（查看仪表盘、日志流、插件状态、脱敏配置快照、Agent 轨迹、Filter Dry-Run）。
   - **网关统一 Fail-Closed 裁决**：任何 RPC 方法若未显式声明 `access`，默认归类为 `'owner'`；任何非 `'owner'` 角色尝试调用写操作（配置、密钥、审批、插件控制、规则写入），在**路由中间件层直接返回 HTTP `403`（`WEBUI_FORBIDDEN`）**，根本不会进入业务 Handler，也不允许业务层私自放行。

3. **默认回环绑定、直连 HTTPS TLS、Host/Origin 校验与反向代理规范**
   - **默认仅绑本地回环 + 原生 HTTPS TLS**：`webui.host` 默认为 `"127.0.0.1"`、`webui.port` 默认为 `5140`，防止新部署的实例在未配防火墙的云主机上意外暴露公网；当配置了 `webui.tls`（`{ certPath, keyPath, caPath? }`，L2 生效）时，`service.ts` 通过 Node 原生 **`https.createServer`**（经 `@hono/node-server` `createAdaptorServer`）真实拉起直连 HTTPS/WSS 监听并自动为 `elysia_session` 启用 `Secure` 标志。
   - **严格的 `Host` 与 `Origin` 校验**：
     - **`Host` 校验（防 DNS Rebinding）**：覆盖 `/api/auth/*`、`/api/manifest`、`/api/rpc/*`、`/api/ext/*`、`/apps/:pluginId/*` 与 `/api/ws`，仅允许回环地址（`127.0.0.1`/`localhost`/`::1`）、非通配 `bindHost` 或 `webui.allowedOrigins` 中登记的主机名，违规返回 `403 WEBUI_ORIGIN_REJECTED`；
     - **`Origin` 校验（防 CSRF / CSWSH）**：当请求携带了 `Origin` 头，**或者**同时携带 `elysia_session` Cookie 且属于写方法（`POST`/`PUT`/`PATCH`/`DELETE`）或 WebSocket `upgrade` 时，强制要求 `Origin` 匹配同源或 `webui.allowedOrigins` 白名单（不通过返回 `403 WEBUI_ORIGIN_REJECTED`）；纯 `Authorization: Bearer` 且无 Cookie、无 `Origin` 的非浏览器脚本/CLI 请求可正常放行；`/apps/:pluginId/*` 仅校验 `Host`（忽略 Cookie 以兼容沙箱 iframe 的 `Origin: null`）。
   - **反向代理信任链（`trustedProxies`）**：默认为空数组（**绝不盲信任意请求伪造的 `X-Forwarded-For` / `X-Forwarded-Proto`**）；只有当 TCP 对端 IP 落在 `webui.trustedProxies`（如 `["127.0.0.1/32", "::1/128", "172.16.0.0/12"]`）内时，才采信代理头计算真实客户端 IP 与 HTTPS 标志。

### 3.3 通信协议双层设计：强类型 HTTP RPC + 单条复用 WS 增量补洞

为什么不把所有操作都塞进 WebSocket，也不全靠 HTTP 轮询？因为两类通信语义截然不同：
- **请求/响应型控制动作与查询** → 走 **强类型 HTTP RPC（`POST /api/rpc/:namespace/:method`）**，天然享受标准 HTTP 状态码、独立 `AbortSignal` 取消、反向代理审计日志与统一脱敏信封；
- **服务端主动推送的实时状态变化** → 走 **单条复用 WebSocket（`/api/ws`）**，通过单调递增全局序列号 `seq` 实现零丢帧增量同步。

#### 3.3.1 强类型 HTTP RPC 与能力自感知 `RpcManifest`

1. **统一端点（仅 `POST`）**：所有控制面 RPC 统一通过 **`POST /api/rpc/:namespace/:method`** 调用（**不注册 `GET` RPC 映射**，防止敏感查询参数泄露至 URL/代理日志）；鉴权顺序严格为：先验 `observer+`（防未登录枚举方法名）→ 再查方法（不存在返 `404 WEBUI_RPC_METHOD_NOT_FOUND`）→ 再验 `spec.access`（默认 `owner`）。
2. **全环境双向结构校验**：服务端每个注册的 RPC 方法使用同步的 Zod v4 Schema 实现浏览器安全结构接口 `RpcSchemaLike<T>`（`contracts/` 子入口零 Zod 导入）；**每一次 RPC 调用（不仅限于开发模式）均强制执行 `spec.input.safeParse`（失败返 `400 WEBUI_RPC_INVALID_INPUT`）与 `spec.output.safeParse`（失败返 `500 WEBUI_RPC_INVALID_OUTPUT`）**，从根源杜绝前后端契约漂移。
3. **能力清单自感知（`GET /api/manifest`）**：控制面提供独立受鉴权端点 **`GET /api/manifest`**（`observer+`，不再注册冗余的 `system/manifest` RPC），动态汇总所有已注册 RPC、UI 槽位（`slots`）、沙箱 MCP Apps（`mcpApps`）及可选子系统能力标志（`capabilities: { hasMemory, hasMcp }`）。每条方法在 `RpcManifestEntry` 中携带 `available: boolean` 与 `missingServices: readonly string[]`；例如数据库正在热切换时，`explorer/*` 标注 `available: false, missingServices: ['db']`，前端据此灰显对应入口并提示原因，**绝不会因为后端模块离线而崩溃或报错刷屏**。
4. **静态资源与插件子路由边界（无 `/api/files/*` 端点）**：控制面不设通用 `/api/files/upload` 或 `/api/files/:fileId` 端点；JSON RPC 请求体受 `webui.maxUploadBytes`（默认 20 MiB）限额保护（登录/初始化端点上限收敛为 `min(16 KiB, maxUploadBytes)`）；插件如需托管受鉴权二进制/自定义接口走 `/api/ext/<pluginId>/*`（`registerRoute`），沙箱前端静态资源走 `/apps/<pluginId>/*`（`registerMcpApp`），公开只读页面/流走 `/overlay/*` 或 `/public/<pluginId>/*`（`registerPublicApp`）。
5. **全出口密钥自动掩码**：所有 HTTP RPC 响应与错误详情在序列化输出前，强制通过 `@elysia-ai/kernel` 的 **Secret Redactor** 递归脱敏（最大深度 16）——`config/getMasked` 中凡 Schema 标记 `secret: true` 的配置字段一律返回结构化掩码描述符 **`{ masked: true, source: 'secret' | 'env' | 'plaintext', ref?, value: '***' }`**，且响应体中的任意注册明文密钥指纹均被替换为 `"***"`，**永远不提供“读取密钥明文”RPC**。

#### 3.3.2 单条复用 WebSocket：Baseline + `lastSeq` 游标增量补洞协议

这是彻底消灭 Koishi“WS 一晃就 `location.reload()`”和“改一行配置推全量对象引发前端重渲染雪崩”的核心机制：

```mermaid
sequenceDiagram
  autonumber
  participant C as 浏览器 WS 客户端
  participant GW as @elysia-ai/webui (/api/ws)
  participant RB as EventSeqRingBuffer (2000 帧)
  participant K as 内核/业务事件源

  Note over C,GW: ── 1. 首次建立连接（无游标） ──
  C->>GW: WS Upgrade (携带 HttpOnly Cookie + 校验 Origin)
  GW-->>C: 101 Switching Protocols
  C->>GW: hello { lastSeq: null, topics: ['config.patch','plugin.delta','log.tail','agent.stream','approval.update'], volatileTopics: ['agent.turnDelta'] }
  GW-->>C: baseline { serverEpoch, clientBuildHash, currentSeq: 1050, baseline: { configRevision, fibers, bots, pendingApprovals, recentLogs } }

  Note over C,GW: ── 2. 正常运行期：逐帧增量推送 + 心跳 ──
  K->>RB: 收到 plugin/status-changed → 分配 seq=1051 并入环
  RB-->>GW: 广播 event { seq: 1051, topic: 'plugin.delta', payload: { id: 'adapter-onebot', status: 'ACTIVE' } }
  GW-->>C: event (seq=1051)
  C->>C: 仅更新对应 Fiber 切片，localLastSeq = 1051

  loop 每 20s 心跳保活
    GW-->>C: heartbeat { ts, serverEpoch }
    C->>GW: pong { ts }
  end

  Note over C,GW: ── 3. 网络瞬断或 L2 受控重启 3 秒后重连 ──
  C--xGW: 连接意外中断（前端绝不刷新页面，仅展示顶部非阻塞重连条，表单草稿完好！）
  K->>RB: 断线期间产生 seq=1052, 1053, 1054

  C->>GW: 自动指数退避重连 → hello { lastSeq: 1051, serverEpoch: oldEpoch, topics: [...] }
  alt 同一次 serverEpoch 且 1051 仍在 2000 帧环形窗口内
    GW->>RB: 查询 seq > 1051 的全部增量帧
    RB-->>GW: 返回 [1052, 1053, 1054]
    GW-->>C: event (1052), event (1053), event (1054)
    GW-->>C: replay_end { currentSeq: 1054, clientBuildHash, replayedCount: 3 }
    Note over C: 零丢帧追平！无白屏、无全量覆盖！
  else serverEpoch 变更 (发生过 L2 重启) 或 lastSeq 已滑出窗口
    GW-->>C: baseline_required { reason: 'cursor_expired' | 'epoch_changed', serverEpoch, clientBuildHash, currentSeq, baseline }
    Note over C: 前端静默按域合并新 baseline（不刷新页面、不清空未提交草稿！）
  end
```

### 3.4 公开只读挂载（`registerPublicApp`）与高频易失流（`broadcastVolatile`）

除受管理员会话保护的 `/api/*` 控制面通道外，控制平面宿主额外提供两项面向实时多媒体、直播叠加层与外部平台回调的受控扩展原语，各自附带严苛的安全与背压铁律：

1. **受限公开应用挂载（`registerPublicApp`）**：
   - **定位**：专门用于挂载不需要管理员 Cookie、改由插件自有只读令牌或平台回调验签鉴权的公开前端/渲染/Webhook 端点（典型如 66-plugin-live-studio.md (`Elysia-Vtuber/docs/60-vtuber-plugins/66-plugin-live-studio.md`) 的 OBS Browser Source 叠加层 `/overlay/*`，或第三方平台回调入口 `/public/<pluginId>/*`）。
   - **强制路由白名单（Fail-Closed）**：宿主在注册前对 `basePath` 做严格路径归一化与白名单校验——**仅允许挂载在 `/overlay`（含 `/overlay/*`）或 `/public/<pluginId>` 命名空间下**（其中 `<pluginId>` 必须与调用方插件标识匹配且禁止 `..` 路径穿越）；**严禁劫持 `/api/*`、`/apps/*`、`/healthz`、`/readyz` 与根路径 `/`**，越界注册一律同步拒绝并抛出 `WEBUI_PUBLIC_PATH_FORBIDDEN`。
   - **剥离管理员上下文铁律**：请求进入公开子应用（或其附属只读 WS 升级处理器）之前，网关**强制剥离 `elysia_session` / `Authorization` 管理员会话上下文且永不注入 `RpcRequestContext.principal`**，从结构上杜绝 OBS 链接或公开页面通过浏览器 Cookie 越权触碰管理员能力。
   - **插件自担令牌校验与自动摘除**：插件必须在公开子应用内自行实施独立最小权限校验（如 `live_studio__overlay_tokens` 的 SHA-256 哈希 + `allowedViews` 视图白名单、或平台 HMAC 签名校验）；同时可通过 `options.onUpgrade` 挂载该命名空间专属的只读 WS 升级处理器。HTTP 子路由与附属 WS 处理器统一挂入调用方 `ctx.effect`，插件卸载或 L1 热重载时**原子摘除并主动关闭该公开命名空间下的全部活跃只读 WS 连接**。

2. **高频易失实时流广播（`broadcastVolatile`）**：
   - **定位**：专门面向高帧率、掉帧无害、只关心最新快照的实时遥测流（典型如 62-plugin-audio.md (`Elysia-Vtuber/docs/60-vtuber-plugins/62-plugin-audio.md`) 的 **30Hz 音频 RMS/Peak 电平流**、Live2D 舞台 FPS / 口型遥测）。
   - **零 `seq`、不入 `EventSeqRingBuffer`**：调用 `broadcastVolatile(topic, payload)` **绝不分配全局单调 `seq`，也绝不写入 `EventSeqRingBuffer`**——防止 30Hz 遥测流在 1 分钟内冲刷掉 2000 帧控制面增量缓冲，确保配置补丁、插件状态、Agent 流与审批事件的 `lastSeq` 断线补洞历史始终干净完整。
   - **显式订阅定向推送**：服务端仅将易失帧推送给在 `hello` / `subscribe` 帧中显式声明 `volatileTopics` 包含该 `topic` 的在线客户端，未订阅标签页零额外带宽与 JSON 序列化开销。
   - **单连接 Drop-Oldest 背压保护**：当某个连接的 `socket.bufferedAmount` 超过 `webui.ws.volatileMaxBufferedBytes`（默认 `256 KiB`）或同 `topic` 上一帧尚未刷出时，网关对该连接**直接丢弃旧帧、只保留最新一帧（Drop-Oldest）**，既不阻塞核心控制面增量帧，也不会拖垮控制面 WS 或误触发慢消费端断连。

---

## 四、核心 API 与契约定义

全仓代码严格遵循 `erasableSyntaxOnly: true` 与 `verbatimModuleSyntax: true`，**零 `enum`、零装饰器**。

### 4.1 角色、访问级别与服务主契约

`@elysia-ai/webui/contracts` 严格保持**零 Node 内置模块、零 Zod 运行时依赖**（浏览器安全）；服务端 `WebuiService` 实现在 `packages/webui/src/service.ts`：

```ts
// ── packages/webui/src/contracts/{types,rpc,ws}.ts（纯浏览器安全契约）──
export const WebuiRole = {
  OWNER: 'owner',
  OBSERVER: 'observer',
} as const
export type WebuiRole = (typeof WebuiRole)[keyof typeof WebuiRole]

export const WebuiAuthMode = {
  TOKEN: 'token',
  COOKIE: 'cookie',
  BOTH: 'both',
} as const
export type WebuiAuthMode = (typeof WebuiAuthMode)[keyof typeof WebuiAuthMode]

export const RpcAccessLevel = {
  /** 仅 Admin Owner 可调用（所有写操作与默认级别） */
  OWNER: 'owner',
  /** Owner 与 Read-Only Observer 均可调用（仅限无副作用只读接口） */
  OBSERVER: 'observer',
  /** 公开接口（仅限 /api/auth/login、/healthz 等极少数引导端点） */
  PUBLIC: 'public',
} as const
export type RpcAccessLevel = (typeof RpcAccessLevel)[keyof typeof RpcAccessLevel]

export const WsTopic = {
  CONFIG_PATCH: 'config.patch',
  PLUGIN_DELTA: 'plugin.delta',
  BOT_STATUS: 'bot.status',
  LOG_TAIL: 'log.tail',
  AGENT_STREAM: 'agent.stream',
  APPROVAL_UPDATE: 'approval.update',
  SYSTEM_NOTICE: 'system.notice',
} as const
export type WsTopic = (typeof WsTopic)[keyof typeof WsTopic]

/** 零 Zod 依赖的结构化校验接口（服务端由任意 Zod v4 z.ZodType<T> 天然满足） */
export interface RpcSchemaLike<TOutput = unknown> {
  parse(input: unknown): TOutput
  safeParse(input: unknown):
    | { readonly success: true; readonly data: TOutput }
    | { readonly success: false; readonly error: { readonly issues: readonly { readonly path: readonly PropertyKey[]; readonly message: string; readonly code?: string }[] } }
}

export interface RpcRequestContext {
  readonly principal: {
    readonly id: string
    readonly username: string
    readonly role: WebuiRole
    readonly authMode: 'cookie' | 'token'
  }
  readonly requestId: string
  readonly signal: AbortSignal
  readonly remoteIp: string
}

export interface RpcMethodSpec<TInput = unknown, TOutput = unknown> {
  readonly namespace: string
  readonly method: string
  readonly summary: string
  /** 默认 'owner'，遵循 Fail-Closed 原则 */
  readonly access?: RpcAccessLevel
  /** 该方法可选依赖的底层服务键；若对应服务当前未就绪，Manifest 会自动标注离线 */
  readonly requiresServices?: readonly string[]
  readonly input: RpcSchemaLike<TInput>
  readonly output: RpcSchemaLike<TOutput>
  readonly handler: (input: TInput, rpcCtx: RpcRequestContext) => Promise<TOutput> | TOutput
}

export interface RpcManifestEntry {
  readonly namespace: string
  readonly method: string
  readonly summary: string
  readonly access: RpcAccessLevel
  readonly available: boolean
  readonly missingServices: readonly string[]
}

export interface RpcManifestCapabilities {
  readonly hasMemory: boolean
  readonly hasMcp: boolean
}

export interface WebuiNavPageRegistration {
  readonly id: string
  readonly pluginId: string
  readonly title: string
  readonly icon: string
  readonly order?: number
  readonly section?: 'workspace' | 'system'
  /** 目标内置视图（仅用于系统内置页）；插件自有工作台统一使用 targetPlugin */
  readonly targetView?: string
  /** 指向插件自身独立工作台路由 /plugin/<encodeURIComponent(targetPlugin)> */
  readonly targetPlugin?: string
  readonly targetMcpAppId?: string
}

export interface RpcManifest {
  readonly apiVersion: 1
  readonly serverEpoch: string
  readonly clientBuildHash: string
  readonly principalRole: WebuiRole
  readonly methods: readonly RpcManifestEntry[]
  readonly slots: readonly WebuiSlotRegistration[]
  readonly mcpApps: readonly McpAppManifestEntry[]
  readonly navPages?: readonly WebuiNavPageRegistration[]
  readonly capabilities?: RpcManifestCapabilities
}

export type McpAppBundleMode = 'singlefile' | 'esm'

export interface McpAppCspWhitelist {
  readonly scriptSrc?: readonly string[]
  readonly styleSrc?: readonly string[]
  readonly imgSrc?: readonly string[]
  readonly fontSrc?: readonly string[]
}

export interface McpAppRegistration {
  readonly pluginId: string
  readonly appId: string
  readonly title: string
  /** 插件本地静态目录绝对路径（经防路径穿越与 realpath 校验），映射至 /apps/<pluginId>/* */
  readonly assetDir: string
  /** 入口 HTML 相对路径，默认 'index.html' */
  readonly entryHtml?: string
  /** 允许该 iframe 通过 postMessage JSON-RPC 调用的白名单 RPC 方法 */
  readonly allowedRpcs: readonly string[]
  /** 静态资源内容哈希（用于确定性缓存失效） */
  readonly assetHash: string
  /** 资源交付模式：'singlefile'（单文件内联）或 'esm'（严格多文件模块，禁 unsafe-inline） */
  readonly bundleMode?: McpAppBundleMode
  /** Mode B 可选额外源白名单（严格禁止 'unsafe-inline'） */
  readonly cspWhitelist?: McpAppCspWhitelist
}

export interface McpAppManifestEntry {
  readonly pluginId: string
  readonly appId: string
  readonly title: string
  readonly entryUrl: string
  readonly allowedRpcs: readonly string[]
  readonly assetHash: string
}

export interface WebuiSlotRegistration {
  readonly pluginId: string
  readonly slotId: string
  readonly targetSlot: string
  readonly title: string
  readonly order?: number
  readonly assetHash: string
  readonly kind: 'schema-widget' | 'mcp-app'
  readonly mcpAppId?: string
}

/** 浏览器安全的结构化升级上下文（服务端由 Node IncomingMessage / Duplex / Buffer 满足） */
export interface PublicAppUpgradeRequestLike {
  readonly url?: string
  readonly method?: string
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>
}

export interface PublicAppUpgradeSocketLike {
  readonly remoteAddress?: string
  write(chunk: string | Uint8Array): boolean
  end(chunk?: string | Uint8Array): unknown
  destroy(error?: Error): unknown
}

export interface PublicAppWsUpgradeContext {
  readonly request: PublicAppUpgradeRequestLike
  readonly socket: PublicAppUpgradeSocketLike
  readonly head: Uint8Array
  readonly pathname: string
  /** 对端 TCP/TLS IP（供公开只读 WS 按客户端限流） */
  readonly remoteAddress?: string
}

export interface PublicAppOptions {
  /** 调用方插件 ID（用于强制约束 /public/<pluginId> 命名空间归属） */
  readonly pluginId: string
  /** 可选：挂载在同一公开命名空间下的只读 WS 升级处理器，随 ctx.effect 自动摘除并关闭活跃连接 */
  readonly onUpgrade?: (upgradeCtx: PublicAppWsUpgradeContext) => void | Promise<void>
  /** 可选：响应头 CSP frame-ancestors 白名单（宿主始终剥离 elysia_session 管理员上下文） */
  readonly frameAncestors?: readonly string[]
}

// ── packages/webui/src/service.ts（服务端主服务契约）──
import type { Disposable } from '@elysia-ai/kernel'
import type { Hono } from 'hono'

export interface WebuiService {
  /** 注册受管理员鉴权保护的 Hono 子路由（限 /api/ext/<pluginId>/*，自动挂接调用方 ctx.effect） */
  registerRoute(basePath: string, subApp: Hono): Disposable
  /** 注册受白名单约束的公开子应用（仅允许 /overlay 或 /public/<pluginId>，强制剥离管理员凭证） */
  registerPublicApp(basePath: string, subApp: Hono, options?: PublicAppOptions): Disposable
  /** 注册强类型 HTTP RPC 方法（自动挂接调用方 ctx.effect） */
  registerRpc<TInput, TOutput>(spec: RpcMethodSpec<TInput, TOutput>): Disposable
  /** 注册轻量控制面板 Slot 元数据（使用确定性 pluginId:slotId:assetHash） */
  registerSlot(slot: WebuiSlotRegistration): Disposable
  /** 注册侧栏导航项（支持 targetPlugin 直达插件专属工作台路由，自动随 ctx.effect 卸载） */
  registerNavPage(page: WebuiNavPageRegistration): Disposable
  /** 注册 MCP Apps 沙箱静态资源与白名单桥接能力 */
  registerMcpApp(app: McpAppRegistration): Disposable
  /** 向指定权威主题写入增量帧（自动分配单调 seq 并写入 EventSeqRingBuffer） */
  broadcast(topic: WsTopic, payload: unknown): number
  /** 广播高频易失实时流（不分配 seq、不入回放环、仅推显式订阅者、Drop-Oldest 背压） */
  broadcastVolatile(topic: string, payload: unknown): void
  /** 在关机或 L2 重启前向所有 WS 连接广播高优先级 system.notice 并短暂等待 TCP 刷出 */
  notifyShutdown(
    kind: 'shutting_down' | 'restarting',
    reason: string,
    options?: { readonly exitCode?: number; readonly flushWaitMs?: number },
  ): Promise<void>
  /** 请求宿主进程（如 CLI Worker）执行受控 L2 重启 */
  requestL2Restart(reason: string): Promise<boolean>
  /** 允许插件将自身拥有的 <plugin>__* 表以只读方式接入 WebUI Data Explorer 白名单 */
  registerExplorerTable(spec: {
    readonly table: string
    readonly pluginId: string
    readonly defaultOrderBy: string
  }): Disposable
  /** 生成面向当前登录角色的能力清单快照（由 GET /api/manifest 返回） */
  getManifest(role: WebuiRole): RpcManifest
  /** 获取实时健康快照（供 /readyz 与 system/health 复用） */
  getHealthSnapshot(): ControlPlaneHealthSnapshot
}

export interface ControlPlaneHealthSnapshot {
  readonly status: 'ok' | 'degraded' | 'shutting_down'
  readonly serverEpoch: string
  readonly uptimeMs: number
  readonly services: Readonly<Record<string, 'active' | 'loading' | 'unavailable'>>
  readonly fibers: {
    readonly active: number
    readonly pending: number
    readonly failed: number
  }
}

declare module '@elysia-ai/kernel' {
  interface Context {
    webui: WebuiService
  }
}
```

### 4.2 精确事件白名单订阅实现契约

```ts
import type { Context } from '@elysia-ai/kernel'
import { WsTopic } from './contracts.ts'

export function bindAuthoritativeControlPlaneEvents(
  ctx: Context,
  broadcast: (topic: WsTopic, payload: unknown) => number,
  broadcastVolatile: (topic: string, payload: unknown) => void,
): void {
  // 严禁使用任何星号通配符订阅；必须逐项显式订阅 7 个精确权威事件白名单
  ctx.on('config/reconciled', (event) => {
    broadcast(WsTopic.CONFIG_PATCH, {
      rev: event.rev,
      status: event.status,
      level: event.level,
      restartRequired: event.restartRequired,
      redactedPatch: event.redactedPatch,
      changedPointers: event.changedPointers,
      affectedEntryIds: event.affectedEntryIds,
      issues: event.issues,
      timestamp: event.timestamp,
    })
  })

  ctx.on('plugin/status-changed', (event) => {
    for (const change of event.changes) {
      broadcast(WsTopic.PLUGIN_DELTA, {
        entryId: change.entryId,
        plugin: change.plugin,
        group: change.group,
        previousStatus: change.previousStatus,
        currentStatus: change.currentStatus,
        epoch: change.epoch,
        missingServices: change.missingServices,
        errorMessage: change.errorMessage,
        updatedAt: event.timestamp,
      })
    }
  })

  ctx.on('protocol/bot-status', (event) => {
    broadcast(WsTopic.BOT_STATUS, event)
  })

  ctx.on('agent/turn-delta', (delta) => {
    broadcastVolatile('agent.turnDelta', delta)
  })

  ctx.on('agent/event-appended', (record) => {
    broadcast(WsTopic.AGENT_STREAM, record)
  })

  ctx.on('agent/approval-requested', (event) => {
    broadcast(WsTopic.APPROVAL_UPDATE, { kind: 'requested', event })
  })

  ctx.on('agent/approval-resolved', (event) => {
    broadcast(WsTopic.APPROVAL_UPDATE, { kind: 'resolved', event })
  })
}
```

### 4.3 内置核心 RPC 命名空间一览表（14 个命名空间，共 68 个内置方法）

以下为 `@elysia-ai/webui` 在 `packages/webui/src/routes/*.ts` 中注册的全部 **68 个内置 RPC 方法**（均收录于 `BuiltinRpcContractMap`；早期冗余别名 `system/manifest`、`diagnostics/fibers`、`agent/getEvents`、`explorer/sessions` 已收敛移除，能力清单统一走 `GET /api/manifest`，且 SPA History 路由回退对 `/plugin/%40elysia-ai%2F...` 等含点号包名路径做精确静态扩展名识别，确保深链刷新直出 `index.html`）：

| 命名空间 | 方法（数量） | 访问级别 | 依赖底层服务 | 核心职责 |
|---|---|---|---|---|
| `system` | `health`、`requestL2Restart`（2） | `health`: `observer`；`requestL2Restart`: `owner` | 无（纯控制面） | 完整模块健康快照、触发退出码 `51` 受控 L2 重启（能力清单走 `GET /api/manifest`） |
| `diagnostics` | `logs`、`plugins`、`missingDeps`、`exportBundle`（4） | 前三项 `observer`；`exportBundle`: `owner` | 无（直读内核环形缓冲与 `ctx.loader`） | 内存环形日志增量查询、插件条目生命周期列表与统计、缺失依赖诊断、自动脱敏诊断包导出 |
| `config` | `getMasked`、`getSchemas`、`validate`、`previewPatch`、`patch`、`rollback`、`revisions`（7） | 读/校验/预演为 `observer`，`patch`/`rollback` 为 `owner` | `ctx.config`（`revisions` 可选 `ctx.db`，离线回退 `data/backups/config/`） | 脱敏配置快照、Zod JSON Schema 导出、JSONC 语法与 Schema 校验、Dry-Run L0/L1/L2 影响预演、保注释原子提交与回滚 |
| `secrets` | `listKeys`、`setKey`、`deleteKey`（3） | `listKeys`: `observer`；`setKey`/`deleteKey`: `owner` | `ctx.config` | `listKeys` 仅返回 `{ keys: string[] }`（无更新时间，**永不返回明文**）；支持原子覆盖写入与删除 `data/secrets.json` 键 |
| `plugins` | `toggle`、`reload`、`retryFailed`、`catalog`、`getDetail`、`createEntry`、`updateEntry`、`deleteEntry`、`cloneEntry`、`reorderEntries`、`inspect`、`marketSearch`、`marketDetail`、`install`、`uninstall`（15） | `catalog`/`getDetail`/`inspect`/`marketSearch`/`marketDetail` 为 `observer`；其余写/装卸操作为 `owner` | `ctx.config`、`ctx.loader` | 全插件目录（含 5 个内置系统底座插件合成回退）、实例 CRUD/克隆/重排、单子树 L1 重载、npm Registry 搜索与流式 `pnpm` 安装卸载 |
| `llm` | `listModels`、`discoverModels`、`quickSetup`（3） | `listModels`: `observer`；`discoverModels`/`quickSetup`: `owner` | `ctx.config`（`listModels` 可选软探测 `ctx.llm`） | 已注册模型能力枚举、基于 `@elysia-ai/maheshvara` 去重 `discoverSourceModels()` 的远端模型列表探测（支持 OpenAI `/v1/models`、Anthropic `/v1/models`、Gemini `/v1beta/models` 及尾斜杠原样路径模式）、**协议优先开屏一键直连原子落盘**（自动写入 `data/secrets.json`、创建/更新 `@elysia-ai/plugin-llm` 多协议 `ModelSource` 条目并绑定 `agent.defaultModel` 触发 L1 热生效） |
| `filters` | `listChannelRules`、`saveChannelRule`、`deleteChannelRule`、`dryRunPlugin`、`explain`、`validate`（6） | 查/Dry-Run/校验为 `observer`，保存/删除为 `owner` | `ctx.filters`（可选；`validate` 支持离线） | AST 与线性正则校验、单节点 Explain 高亮、插件静态+动态规则联合 Dry-Run、读写/删除 `channel_rules` |
| `permissions` | `getLevels`、`saveLevels`、`listPolicies`、`upsertPolicy`、`deletePolicy`（5） | 读为 `observer`，写为 `owner` | `ctx.permissions`（可选） | 动态稀疏权重等级表维护、能力策略矩阵增删改（含环路检测） |
| `channels` | `listBots`、`listChannels`、`updateRouting`、`getRoutingDiagnostics`（4） | 读与诊断为 `observer`，`updateRouting` 为 `owner` | `ctx.protocol`、`ctx.runtime`（可选） | 多平台 Bot 状态详情、频道列表、路由模式覆写及路由跳过原因码诊断流 |
| `approvals` | `list`、`resolve`（2） | `list`: `observer`；`resolve`: `owner` | `ctx.agent`（可选） | 按状态/会话查询审批单（含 `justification` 审批理由）与原子 CAS 跨端批准/拒绝 |
| `agent` | `onboardingStatus`、`listTools`、`listSkills`、`listSessions`、`getThread`、`submitMessage`、`cancelTurn`、`cancelSession`、`listMemories`、`updateMemory`（10） | 读与 `onboardingStatus` 为 `observer`，写/取消为 `owner` | `ctx.agent`（可选；`onboardingStatus` 零 DB 硬依赖，记忆读写软探测 `ctx.memory`） | Agent 开屏就绪态探测（模型/密钥/服务自检）、已注册工具与 Skill 目录、会话游标分页、事件回放、WebUI 对话发起、按 Turn/Session 中止、四维长期记忆 CRUD |
| `explorer` | `tables`、`queryTable`（2） | `observer` | **`ctx.db`（可选只读 `ctx.get('db', true)`）** | 只读分页浏览 **12 张核心表**及插件经 `registerExplorerTable()` 动态注册的白名单表（游标/偏移分页 + 严禁执行任意原始 SQL） |
| `identity` | `listRebindFailures`、`retryRebindFailures`（2） | 全部 `owner` | `ctx.identity`（可选） | 查询 `identity_rebind_failures` 中未解决的身份合并重绑失败记录，并在在线实例上按目标 `listenerName` 定向重试 |
| `mcpApps` | `list`、`issueSessionToken`、`verifySessionToken`（3） | 全部 `observer` | 无（控制面内置 `McpAppsRegistry`） | 列出已注册沙箱 MCP Apps（含 `bundleMode`）、签发及原子核销单应用短效一次性桥接令牌 `appSessionToken` |

> **插件动态注册的模型协议扩展 RPC（`llmSource/*`）**：当核心仓统一模型插件 `@elysia-ai/plugin-llm`（位于 `Elysia-AI/plugins/plugin-llm`）挂载后，会通过软探测 `ctx.get('webui', true)` 注册两项面向协议调试与自定义包验证的控制面 RPC（`owner` 级别，卸载时随 `ctx.effect` 自动摘除）：
> - **`llmSource/previewWire`**：针对指定 `protocolId`、模型与任意 `wireOverrides`（headers/body/DSL 3 `transformExpr`）执行零网络发包的干跑编码预览，返回解析后的目标 URL、脱敏请求头与 JSON 请求体；
> - **`llmSource/verifyCustomProtocol`**：解析、校验并对自定义 EAPI v5 协议包或 `SimpleCustomProtocolSpec` 执行离线样例回归验签，返回结构化诊断与验证报告。

### 4.4 WebSocket 增量协议帧契约

```ts
export type WsClientFrame =
  | {
      readonly type: 'hello'
      readonly lastSeq: number | null
      readonly serverEpoch?: string
      readonly topics: readonly WsTopic[]
      /** 可选：显式订阅的高频易失实时流主题（如 'audio.levels'、'live2d.telemetry'），默认不订阅 */
      readonly volatileTopics?: readonly string[]
    }
  | {
      readonly type: 'subscribe'
      readonly topics: readonly WsTopic[]
      readonly volatileTopics?: readonly string[]
    }
  | {
      readonly type: 'heartbeat'
      readonly ts: number
    }
  | {
      readonly type: 'pong'
      readonly ts: number
    }

export interface WsBaselinePayload {
  readonly configRevision: number
  readonly fibers: readonly unknown[]
  readonly bots: readonly unknown[]
  readonly pendingApprovals: readonly unknown[]
  readonly recentLogs: readonly unknown[]
}

export type WsServerFrame =
  | {
      readonly type: 'baseline'
      readonly serverEpoch: string
      readonly clientBuildHash: string
      readonly currentSeq: number
      readonly baseline: WsBaselinePayload
    }
  | {
      readonly type: 'baseline_required'
      readonly reason: 'cursor_expired' | 'epoch_changed'
      readonly serverEpoch: string
      readonly clientBuildHash: string
      readonly currentSeq: number
      readonly baseline: WsBaselinePayload
    }
  | {
      readonly type: 'event'
      readonly seq: number
      readonly ts: number
      readonly topic: WsTopic
      readonly payload: unknown
    }
  | {
      readonly type: 'replay_end'
      readonly currentSeq: number
      readonly clientBuildHash: string
      readonly replayedCount: number
    }
  | {
      /** 高频易失帧：无 seq、不入环形缓冲、不参与补洞重放（如 'agent.turnDelta'、'audio.levels'） */
      readonly type: 'volatile'
      readonly ts: number
      readonly topic: string
      readonly payload: unknown
    }
  | {
      readonly type: 'system.notice'
      readonly seq: number
      readonly ts: number
      readonly topic: typeof WsTopic.SYSTEM_NOTICE
      readonly payload: unknown
    }
  | {
      readonly type: 'heartbeat'
      readonly ts: number
      readonly serverEpoch: string
    }
  | {
      readonly type: 'error'
      readonly code: string
      readonly message: string
    }
```

---

## 五、数据结构、存储与配置项

### 5.1 独立本地鉴权文件：`data/webui-auth.json`

该文件与 `data/elysia.db` 完全物理隔离，权限强制 `0600`，默认列入 `.gitignore`，采用与 `elysia.config.json` 同源的 `.tmp + fsync + rename` 原子写盘协议：

```json
{
  "version": 1,
  "cookieSigningKey": "<64-hex-random-bytes>",
  "bootstrapTokenHash": null,
  "users": [
    {
      "id": "usr_owner_01",
      "username": "admin",
      "role": "owner",
      "passwordHash": "scrypt$N=16384,r=8,p=1$<salt_b64>$<derived_b64>",
      "disabled": false,
      "createdAt": 1765174200000,
      "updatedAt": 1765174200000
    },
    {
      "id": "usr_obs_01",
      "username": "viewer",
      "role": "observer",
      "passwordHash": "scrypt$N=16384,r=8,p=1$<salt_b64>$<derived_b64>",
      "disabled": false,
      "createdAt": 1765174300000,
      "updatedAt": 1765174300000
    }
  ],
  "apiTokens": [
    {
      "id": "tok_cli_01",
      "name": "ci-readonly-observer",
      "role": "observer",
      "tokenHash": "sha256$<hex>",
      "expiresAt": null,
      "lastUsedAt": 1765175000000
    }
  ]
}
```

> **为什么会话态放内存 + 签名 Cookie，而不在数据库建 `webui_sessions` 表？**
> 签发 Cookie 使用 `cookieSigningKey` 做 HMAC-SHA256 签名，并绑定内存会话表（支持随时主动吊销与登出）。即使 `data/elysia.db` 正在迁移、损坏或切换到全新 PostgreSQL 实例，管理员登录态依然 100% 有效；发生 L2 进程重启后，由于 `cookieSigningKey` 持久化在 `data/webui-auth.json` 中，未过期的有效会话 Cookie 依然可无缝验签恢复，用户无需重新输入密码！

### 5.2 内存环形序列缓冲（`EventSeqRingBuffer`）

- **结构**：固定容量循环数组（默认 `2000` 条，由 `webui.ws.replayBufferSize` 配置），维护单调递增 `currentSeq` 与最早存活序号 `oldestSeq`。
- **补洞判定**：当客户端重连提交 `{ lastSeq, serverEpoch }`：
  - 若 `serverEpoch === currentEpoch && lastSeq >= oldestSeq - 1 && lastSeq <= currentSeq`：截取 `(lastSeq, currentSeq]` 区间内且匹配客户端订阅 `topics` 的全部帧，顺序下发并附 `replay_end`；
  - 否则（发生过 L2 进程重启，或断线太久导致 `lastSeq < oldestSeq - 1`）：直接下发 `baseline_required` 携带精简 `baseline` 快照，绝不触发 `location.reload()`。

### 5.3 `elysia.config.json` 中 `webui` 配置段（Zod Schema）

```ts
import { z } from 'zod'

export const WebuiConfigSchema = z.object({
  enabled: z.boolean().default(true).meta({ reloadTier: 'L2' }),
  host: z.string().min(1).default('127.0.0.1').meta({ reloadTier: 'L2' }),
  port: z.number().int().min(1).max(65535).default(5140).meta({ reloadTier: 'L2' }),
  basePath: z.string().min(1).default('/').meta({ reloadTier: 'L2' }),
  auth: z.object({
    mode: z.enum(['token', 'cookie', 'both']).default('token').meta({ reloadTier: 'L0' }),
    adminToken: z.string().min(1).optional().meta({ secret: true, reloadTier: 'L0' }),
    sessionTtlMs: z.number().int().min(300_000).default(7 * 24 * 3600_000).meta({ reloadTier: 'L0' }),
    allowObserver: z.boolean().default(true).meta({ reloadTier: 'L0' }),
  }).prefault({}),
  tls: z.object({
    certPath: z.string().min(1).meta({ reloadTier: 'L2' }),
    keyPath: z.string().min(1).meta({ reloadTier: 'L2' }),
    caPath: z.string().min(1).optional().meta({ reloadTier: 'L2' }),
  }).optional(),
  trustedProxies: z.array(z.string()).default([]).meta({ reloadTier: 'L0' }),
  allowedOrigins: z.array(z.string()).default([]).meta({ reloadTier: 'L0' }),
  maxUploadBytes: z.number().int().min(1024).default(20 * 1024 * 1024).meta({ reloadTier: 'L0' }),
  ws: z.object({
    heartbeatMs: z.number().int().min(5_000).default(20_000).meta({ reloadTier: 'L2' }),
    replayBufferSize: z.number().int().min(200).max(20_000).default(2000).meta({ reloadTier: 'L2' }),
    maxBufferedBytes: z.number().int().min(65_536).default(4 * 1024 * 1024).meta({ reloadTier: 'L0' }),
    volatileMaxBufferedBytes: z.number().int().min(16_384).default(256 * 1024).meta({ reloadTier: 'L0' }),
  }).prefault({}),
})

export type WebuiConfig = z.infer<typeof WebuiConfigSchema>
```

> 注意上表中 `z.enum(...)` 是 **Zod 运行时的联合字面量校验器**，不是 TypeScript `enum` 关键字，完全符合 `erasableSyntaxOnly: true` 规范。

---

## 六、生命周期与并发/异常边界

### 6.1 启动与关机时序（先起后撤原则）

1. **冷启动 P2 优先拉起**：
   - 在 `bootstrap.ts` 完成 P0（Root Context + 环形日志）与 P1（JSONC 配置解析）后，立即挂载 `WebuiService`，**早于 P3（数据库）与 P4（协议/运行时/Agent/业务插件）**；
   - 一旦监听端口成功，即可响应 `/healthz`、登录与诊断日志流。即使 P3 数据库连接失败或迁移异常，管理员依然可以登录浏览器查看精准报错并在配置页修正 `database.url` 后触发 L1 重载恢复！
2. **L1 数据平面重载期间的绝对稳定**：
   - 修改 `database.url` 或任意业务插件配置时，`ctx.loader` 仅卸载受影响的数据平面子树，`ctx.webui` 的 Fiber **不在重载集合内**；HTTP Server、WS 连接表、内存鉴权缓存与 `EventSeqRingBuffer` 全程不中断。
3. **优雅关机最后撤离**：
   - 在 [13 · 全链路生命周期](../../10-architecture/13-lifecycle.md) 的 6 步关机流程中：
     - 第 2 步先通过 `ctx.webui.broadcast('system.notice', { kind: 'restarting' | 'shutting_down', reason })` 通知所有已连接浏览器；
     - 第 4 步先按依赖逆序拆卸全部业务子树，**最后才卸载 `ctx.webui`**（向存活 WS 发送标准 Close 帧 `1001 Going Away` 后关闭 HTTP Server），让浏览器完整收到停机前的最后几条排水日志。

### 6.2 并发、背压与安全异常边界

| 风险场景 | 防护机制与确定性行为 |
|---|---|
| **慢速浏览器标签页拖垮服务端内存（WS 背压）** | 每次向某客户端发送帧前检查 `socket.bufferedAmount`：超过 `maxBufferedBytes / 2`（默认 2MB）时优先丢弃该连接的低优先级 `log.tail` 帧；若超过 `maxBufferedBytes`（默认 4MB）仍持续积压，服务端以自定义关闭码 `4008 Slow Consumer` 断开该单个连接，客户端重连后自动通过 `baseline_required` 恢复，**绝不导致 Node 进程 OOM**。 |
| **登录暴力破解** | **仅 `POST /api/auth/login` 实现了失败计数限速**：按 `${remoteIp}::${username \| '__token__'}` 分桶，5 分钟滑动窗口内连续失败 5 次锁定 15 分钟（返回 `429 WEBUI_RATE_LIMITED`，`details: { retryAfterMs }`）；密码/令牌比对统一使用 `crypto.timingSafeEqual` 防时序侧信道攻击（常规 RPC 业务接口当前无通用频率限制器）。 |
| **RPC 长耗时取消与超时** | 每个 HTTP RPC 均将 Web Standard `c.req.raw.signal` 与默认 30s 超时信号经 `AbortSignal.any(...)` 合成后传入 `rpcCtx.signal`；浏览器切换页面取消请求时，后端长查询立即中止释放资源。 |
| **DB 热切瞬间并发访问 `explorer.*`** | `explorer` RPC 在执行前通过 `ctx.get('db', true)` 做严格模式探测；若 `ctx.db` 处于 `UNLOADING` / `LOADING` / `FAILED`，立刻返回 HTTP `503` 与 `KERNEL_SERVICE_UNAVAILABLE`（`retryable: true`），绝不触碰半初始化连接池。 |
| **插件动态路由冲突与泄漏** | 插件调用 `ctx.webui.registerRoute('/api/ext/<pluginId>', subApp)` 时，宿主强制校验路径必须落在 `/api/ext/<pluginId>/*` 命名空间下（禁止劫持 `/api/auth/*`、`/api/rpc/*`、`/apps/*`），且挂载在调用方 `ctx.effect` 上，插件卸载自动摘除路由表项。 |
| **公开子应用（`registerPublicApp`）越权或路径劫持** | 宿主强制白名单校验仅允许 `/overlay` 或 `/public/<pluginId>` 命名空间，拒绝任何对 `/api/*`、`/apps/*`、`/healthz`、`/readyz` 的挂载请求（抛 `WEBUI_PUBLIC_PATH_FORBIDDEN`）；进入子应用前强制剥离 `elysia_session` 管理员上下文；插件卸载时原子摘除 HTTP 路由并断开附属只读 WS 连接。 |
| **高频易失流（`broadcastVolatile`）冲刷历史或拖垮 WS** | 易失帧不分配 `seq`、不写入 `EventSeqRingBuffer`；仅向显式订阅该 `volatileTopics` 的客户端推送；当单连接发送缓冲超过 `volatileMaxBufferedBytes`（默认 256 KiB）时直接执行 **Drop-Oldest** 丢弃旧帧只保最新帧，零积压、零冲刷。 |

### 6.3 控制平面核心错误码映射

与 [23 · 统一错误码体系](../../20-conventions/23-errors-logging-and-style.md) 及 `packages/webui/src/contracts/types.ts`（`WebuiErrorCode`）严格对齐：

| 错误码 | HTTP 状态 | 可重试 | 说明与处理 |
|---|---|---|---|
| `WEBUI_RPC_INVALID_INPUT` | 400 | 否 | JSON 请求体非法或入参未通过方法 `spec.input.safeParse` 校验 |
| `WEBUI_UNAUTHORIZED` | 401 | 否 | 未登录、Cookie 过期或 Bearer Token 无效；前端弹出登录对话框（保留当前后台路由，登录后无感续接） |
| `WEBUI_FORBIDDEN` | 403 | 否 | 当前主体角色不足（例如 `observer` 尝试调用 `owner` 写操作，或在 `auth.mode = 'token'` 下尝试账密登录） |
| `WEBUI_ORIGIN_REJECTED` | 403 | 否 | 请求或 WS 握手的 `Host` / `Origin` 未命中同源或 `allowedOrigins` 白名单，拦截 DNS Rebinding / CSRF / CSWSH |
| `WEBUI_PUBLIC_PATH_FORBIDDEN` | 403 | 否 | 插件调用 `registerPublicApp` 越出 `/overlay` 或 `/public/<pluginId>` 白名单，或试图劫持保留路径 |
| `WEBUI_ROUTE_PATH_FORBIDDEN` | 403 | 否 | 插件调用 `registerRoute` 越出 `/api/ext/<pluginId>` 命名空间，或 `webui.basePath` / `pluginId` 非法 |
| `WEBUI_RPC_METHOD_NOT_FOUND` | 404 | 否 | 请求的 `:namespace/:method` 未注册、对应插件已卸载或 `/api/ext/*` 无匹配子路由 |
| `WEBUI_NOT_FOUND` | 404 | 否 | 查询的目标业务资源不存在（如会话 ID、频道规则或策略记录不存在） |
| `CONFIG_CONFLICT` | 409 | 否 | 并发修改配置时 `expectedRev` 落后于服务端当前修订号（乐观锁防静默覆盖） |
| `APPROVAL_CONFLICT` | 409 | 否 | 审批单已被其他管理员/渠道处理、取消或超时（SQL CAS 冲突） |
| `WEBUI_PAYLOAD_TOO_LARGE` | 413 | 否 | JSON RPC 请求体超过 `webui.maxUploadBytes`（或认证请求超过 `min(16 KiB, maxUploadBytes)`） |
| `WEBUI_RATE_LIMITED` | 429 | 是 | `POST /api/auth/login` 触发 5 分钟 5 次失败防爆破锁定（锁定期 15 分钟） |
| `WEBUI_RPC_INVALID_OUTPUT` | 500 | 否 | 服务端 Handler 返回值未通过 `spec.output.safeParse` 契约校验 |
| `WEBUI_INTERNAL_ERROR` | 500 | 否 | 未预期的内部异常（对外仅返回通用脱敏消息，绝不泄漏内部路径或 SQL） |
| `WEBUI_NOT_IMPLEMENTED` | 501 | 否 | 当前运行环境未接入对应可选扩展能力 |
| `KERNEL_SERVICE_UNAVAILABLE` | 503 | 是 | 该 RPC 可选依赖的数据平面服务（如 `db` / `agent` / `filters` / `identity`）正离线或 L1 重载中 |

> **说明**：WS 回放游标超出 2000 帧环形缓冲或 `serverEpoch` 变化时，**不返回 HTTP 410 错误**，而是在 `/api/ws` 连接内下发 `{ type: 'baseline_required', reason: 'cursor_expired' | 'epoch_changed', ... }` 帧静默同步最新基线。

---

## 七、关键测试验收场景

| 编号 | 验收场景 | 测试手段 | 预期通过标准 |
|---|---|---|---|
| **T-441-01** | **无数据库冷启动可用性** | 故意将 `database.url` 设为非法不可达地址启动系统 | P2 阶段 `ctx.webui` 正常监听端口；管理员可登录、调用 `diagnostics/logs` 与 `config/getMasked`；`explorer/tables` 返回 `503 KERNEL_SERVICE_UNAVAILABLE` 而非崩溃。 |
| **T-441-02** | **修改 `database.url` 零断连压测** | 保持 3 个活跃 WS 客户端与登录态，通过 `config/patch` 将 SQLite 路径切换到新库触发 L1 重载 | 全程 3 条 WS 连接 `close` 事件计数为 `0`；鉴权 Cookie 持续有效；WS 实时收到 `plugin.delta` 展示 `db` 卸载→重建→就绪全过程。 |
| **T-441-03** | **Observer 只读角色 Fail-Closed 拦截** | 使用 `observer` 凭据遍历调用 `config/patch`、`secrets/setKey`、`approvals/resolve`、`plugins/reload` | 100% 在网关中间件层被拒（HTTP `403 WEBUI_FORBIDDEN`），业务 Handler 执行计数严格为 `0`；所有 `observer` 只读 RPC 正常返回 `200`。 |
| **T-441-04** | **WS 断线 `lastSeq` 补洞与窗口溢出自愈** | 客户端记录 `seq=100` 后人为断开连接，期间服务端广播 15 帧后重连；再测试断线期间广播 2500 帧（超出 2000 窗口）后重连 | 前者精确补回 `101..115` + `replay_end` 且零重复；后者下发 `baseline_required` 携带新 `baseline`，不触发前端整页刷新。 |
| **T-441-05** | **CSWSH 与 DNS Rebinding 阻断** | 使用合法管理员 Cookie，但伪造 `Origin: https://evil.example` 发起 `/api/ws` 升级与 `POST /api/rpc/config/patch` | 两类请求均被立即拦截返回 `403 WEBUI_ORIGIN_REJECTED`，WS 握手未建立。 |
| **T-441-06** | **全出口密钥自动掩码** | 在 `data/secrets.json` 写入测试密钥 `sk-test-998877`，调用 `config/getMasked` 并故意制造一条含该密钥字符串的错误日志 | RPC 响应仅见 `{ masked: true, source: 'secret', ref: '...', value: '***' }`；日志流与异常详情中 `sk-test-998877` 出现次数为 `0`。 |
| **T-441-07** | **慢消费端 WS 背压隔离** | 构造一个停止读取 socket 缓冲区的恶意客户端，同时向系统灌入高频日志流 | 仅该慢连接在达到 `maxBufferedBytes` 后被以 `4008` 切断，其余正常客户端延迟不受影响，服务端 RSS 内存稳定有界。 |
| **T-441-08** | **依赖红线与无通配符静态门禁** | 运行 `pnpm run check`（`scripts/check-deps.mjs`） | `packages/webui/package.json` 无 `@elysia-ai/database` 依赖，`src/` 内 0 处 `inject` 含 `'db'`、0 处 `ctx.on('...*')`、0 处 `enum`/装饰器。 |
| **T-441-09** | **`registerPublicApp` 路由白名单与 Cookie 剥离** | ① 尝试注册 `/api/rpc`、`/apps/x`、`/healthz`；② 合法注册 `/overlay`（含附属只读 WS）并携带管理员 `elysia_session` Cookie 访问；③ 卸载插件 | ① 非法路径 100% 抛出 `WEBUI_PUBLIC_PATH_FORBIDDEN`；② 子应用内读取不到管理员 `principal` 与 `elysia_session` 上下文，独立只读令牌校验生效；③ 卸载后 `/overlay/*` 返回 `404` 且既有只读 WS 立即被服务端关闭。 |
| **T-441-10** | **`broadcastVolatile` 零 `seq` 污染与 Drop-Oldest 背压** | 连接 2 个 WS 客户端（A 订阅 `audio.levels`、B 未订阅），以 30Hz 连续广播 3000 帧易失电平，期间对 A 模拟写缓冲拥塞 | 全局 `currentSeq` 增量严格为 `0`、`EventSeqRingBuffer` 历史 `delta` 帧零丢失；B 收到 `0` 帧 `volatile`；A 触发 Drop-Oldest 仅收到最新帧且控制面 `delta` 推送无断连、无阻塞。 |

---

## 八、设计权衡与常见误区

### 8.1 关键设计权衡

1. **为什么鉴权信息放在独立 JSON 文件（`data/webui-auth.json`）而不是放进 `ctx.db` 的 `users` 表？**
   - **收益**：彻底斩断 `ctx.webui → ctx.db` 的依赖链。控制平面的首要职责是在“数据平面出故障时救火”——如果消防站的门禁依赖着火大楼的电力系统，救火就会死锁。
   - **代价**：WebUI 控制台操作员账号与聊天平台的 `users` 身份表是两套轻量实体（通常控制台只有 1~5 个运维账号）。需要关联时，可在 `webui-auth.json` 用户记录中可选填 `linkedUserId` 关联跨平台身份，但鉴权本身绝不依赖数据库存活。
2. **为什么采用强类型 HTTP RPC + `RpcManifest`，而不是直接用 GraphQL 或把全部 RPC 塞进 WebSocket？**
   - **收益**：Zod v4 在全仓已作为统一 Schema 引擎，直接复用 Zod 定义 RPC 入参/出参几乎零额外依赖；HTTP 天然支持 `AbortSignal` 取消、文件流上传下载、代理层路径级限流与访问审计；`RpcManifest` 则赋予前端按模块可用性优雅降级的能力。
   - **代价**：相比单连接全 WS RPC，请求/响应多了一层 HTTP 路由封装，但通过 Hono 与复用 HTTP/1.1 Keep-Alive（或反代 HTTP/2），内网延迟低于 2ms，工程清晰度远高于自造 WS 请求-响应匹配器。
3. **为什么默认绑定 `127.0.0.1` 而非 `0.0.0.0`？**
   - **收益**：保护 80% 个人开发者与云主机用户免于“刚跑起来还没改密码就被公网扫描器接管”。
   - **代价**：Docker 容器内需在 `elysia.config.json` 或环境变量显式设为 `0.0.0.0` 并配合反代 TLS 暴露（详见 [451 · CLI、守护与部署](../ops/451-cli-daemon-and-observability.md)）。

### 8.2 常见开发误区（严禁踩坑）

- **误区 1：“我就查一下数据库里的频道列表，顺手把 `'db'` 加进 `WebuiService.inject` 吧。”**
  - **后果**：瞬间击穿控制平面隔离红线！以后只要用户修改 `database.url` 或数据库短暂不可用，`ctx.webui` 就会被 Cordis 级联卸载、浏览器 WS 全断。**务必坚持 `ctx.get('db', true)` 按需探测 + 优雅降级**。
- **误区 2：“图省事写个 `ctx.on('config/*', ...)` 监听所有配置变更。”**
  - **后果**：Cordis v4 事件总线不支持通配符，该监听器会静默失效、永远收不到任何事件。必须显式订阅权威事件白名单。
- **误区 3：“WebSocket 只要检查了 Cookie 就够安全了，不用查 `Origin`。”**
  - **后果**：浏览器跨站发起 WebSocket 连接时默认会携带目标站点的 Cookie（且 WS 不受常规 CORS 预检限制），不校验 `Origin` 会导致严重 **CSWSH** 漏洞——管理员访问任意恶意网页就可能被隔空审批高危工具或篡改配置！
- **误区 4：“在 `config/getMasked` 里加个参数 `revealSecrets: true` 方便用户在界面点‘小眼睛’看明文密码。”**
  - **后果**：违反 [22 · 配置与密钥管理](../../20-conventions/22-config-and-secrets.md) 的密钥单向写入红线。一旦浏览器短时无人看管或出现 XSS，全部 Bot Token 与 LLM API Key 将被一网打尽。前端只允许覆盖写入新值，永不提供明文回显。

---

**关联文档**：
- 下一篇：[442 · React 19 前端架构、轻量 SlotCore、规则编辑器与 MCP Apps 沙箱](./442-frontend-and-extensions.md)
- 运维与部署：[451 · CLI 唯一入口、轻量双进程守护、可观测性与部署](../ops/451-cli-daemon-and-observability.md)
- 痛点溯源：[02 · Koishi 六大痛点源码级复盘与根治方案](../../00-overview/02-koishi-pain-points.md)
- 配置与密钥：[22 · JSONC 配置契约、热更分级与密钥管理](../../20-conventions/22-config-and-secrets.md)
- OBS 叠加层与导播台实践：66 · 直播间认知编排、OBS 叠加层与导播台插件 (`Elysia-Vtuber/docs/60-vtuber-plugins/66-plugin-live-studio.md`)
- 30Hz 易失电平流消费者：62 · 双总线音频播放器插件 (`Elysia-Vtuber/docs/60-vtuber-plugins/62-plugin-audio.md`)
