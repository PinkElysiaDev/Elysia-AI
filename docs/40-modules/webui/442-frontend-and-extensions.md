# 442 · React 19 前端架构、轻量 SlotCore、规则编辑器与 MCP Apps 沙箱（Frontend & Extensions）

> **所属层**：L5 · 独立控制平面（Control Plane）｜**核心包**：`@elysia-ai/webui-client`｜**后端宿主**：[441 · 常驻控制平面宿主、类型化 RPC 与增量同步协议](./441-control-plane-and-rpc.md)

---

## 一、一句话职责与通俗类比

**一句话职责**：`@elysia-ai/webui-client` 是基于 **React 19 + Vite 7** 构建的现代化控制平面单页工作台（SPA），通过**状态双分治（TanStack Query + Zustand）、轻量自研 `SlotCore`、可视化过滤器规则编辑器与可真正在浏览器跑通的 MCP Apps 沙箱 iframe**，让管理员在高频热更、百群规则编排与多端 Agent 直播场景下始终享有 60fps、零白屏重刷、零表单丢失的丝滑体验。

**通俗类比**：把 `@elysia-ai/webui-client` 想象成**现代民航客机的玻璃化驾驶舱（Glass Cockpit）**：
- **状态双分治**：气象图与航路档案（TanStack Query 服务端状态）和空速表/高度表实时跳动指针（Zustand 高频 WS 实时状态）各自独立总线驱动，绝不互相拷来拷去制造双份假数据；
- **断连不重刷**：无线电短暂杂音（WS 断线）只在风挡顶部亮一条小黄灯提示“正在重连”，飞行员正在填的航线草稿纹丝不动，电台一通自动按 `lastSeq` 补齐漏听的指令；
- **`SlotCore` 与 `abdicate` 退位**：仪表板上有标准尺寸的模块化卡槽（`single`/`list`/`keyed`/`chain`），哪怕某块第三方扩展仪表内部短路，熔断器（ErrorBoundary）立刻把它安全弹开退位，绝不连累主飞行仪表黑屏；
- **MCP Apps 沙箱 iframe**：需要展示高度定制化富交互页面的第三方插件，被装进一只**全透明隔离手套箱**（无 `allow-same-origin` 的受限 `iframe`）——看得见、能交互，但手绝对伸不到驾驶舱钥匙串（Cookie / DOM / localStorage），只能通过标准传声筒（`postMessage` JSON-RPC）向机长提交受权请求。

> 本规范全面落地 [02 · Koishi 六大痛点复盘](../../00-overview/02-koishi-pain-points.md) 中**痛点 5（前端频繁强刷与全屏遮罩）**与**痛点 6（过滤器交互晦涩、索引错位与 30 条静默失效）**的前端终极工程方案。

---

## 二、包归属、服务键与依赖边界

### 2.1 包与技术栈选型边界

| 项目 | 规范定义 |
|---|---|
| **npm 包名** | `@elysia-ai/webui-client`（仓库路径：`packages/webui-client/`） |
| **运行环境** | 纯浏览器 ESM SPA（构建产物由 `@elysia-ai/webui` 通过 `@hono/node-server/serve-static` 静态托管） |
| **跨包导入铁律** | **零 Node / 服务端包运行时导入！** 仅允许通过 `import type` 从 `@elysia-ai/webui/contracts` 导入前后端共享 DTO、RPC 契约与 WS 帧类型（符合 `verbatimModuleSyntax: true`）。 |
| **前端核心技术栈** | **React 19** + **Vite 7** + **TanStack Query v5**（服务端状态）+ **Zustand v5**（客户端 UI 与高频 WS 实时切片）+ **Tailwind CSS v4** + **Radix / Base UI** 无障碍原语 + **`motion/react`**（物理弹簧与布局动效）+ **`@tanstack/react-virtual`**（万级日志/弹幕虚拟滚动） |
| **前端路由** | 轻量类型安全路由（TanStack Router 或 React Router 声明式路由），支持 `basePath` 子路径部署 |

### 2.2 严格杜绝“双份真相”的状态边界

前端最容易长成屎山的根源，是把接口查回来的配置、列表往全局 Zustand Store 里再抄一份，改完还得手动同步两边。`@elysia-ai/webui-client` 强制执行**状态单一归属红线**：

| 状态类别 | 唯一归属工具 | 典型数据 | 严禁越界行为 |
|---|---|---|---|
| **服务端持久化/查询态** | **TanStack Query** | 配置快照、Zod Schema、插件条目详情、`config_revisions`、频道与权限策略表、Agent 历史会话与记忆分页、DB 只读表浏览 | **严禁复制到 Zustand！** 收到 WS `config.patch` 或 `plugin.delta` 时，直接通过 `queryClient.setQueryData()` 精准打补丁或按精确 `queryKey` 标记失效。 |
| **高频 WS 实时流与纯客户端 UI 态** | **Zustand**（按域细粒度切片） | WS 连接状态、`localLastSeq`、`clientBuildHash` 更新提示、实时日志环形缓冲（1000 行）、在线 Bot 瞬时心跳、Agent 活跃 Turn 文本/思维链流式缓冲、未决审批提醒队列、侧边栏折叠/主题 | 仅保存瞬时实时帧与轻量 UI 偏好，组件一律使用原子 selector（如 `useLiveStore((s) => s.bots[botId])`）防止全页级联重渲染。 |
| **未提交的表单编辑草稿** | **局部受控状态 / React Hook Form** | 正在编辑的配置表单、过滤器规则草稿树、聊天输入框未发文本 | **绝不随 WS 断线重连或后台 `baseline_required` 自动清空！** 仅在用户显式点击“保存”或“放弃更改”时提交/重置。 |

---

## 三、核心概念与工作机制

### 3.1 彻底终结痛点 5 的四项前端工程机制

针对 Koishi `@koishijs/client` 导致整页白屏与全屏遮罩的四大源码根因（详见 [02 · 痛点 5 源码复盘](../../00-overview/02-koishi-pain-points.md)），前端执行四条铁律：

1. **废除一切 `window.location.reload()` 自动强刷**：
   - 严格禁止在 WS 回调或数据同步钩子中调用 `location.reload()`（由前端代码审查与 Playwright E2E-03 零刷新断言持续守护）；
   - WS 断开时，仅在页面顶部滑出一条**高度 32px 的非阻塞重连提示条**（“与控制平面断开，2 秒后重连…”），**当前路由、滚动条位置、配置编辑器光标、过滤器草稿与聊天输入框文字 100% 原地保留**；
   - 重连成功后自动携带 `lastSeq` 与 `serverEpoch` 完成增量补洞（或静默局部合并 `baseline`），顶部横幅自动收回。
2. **基于 `clientBuildHash` 的显式温和版本更新提示**：
   - 仅当服务端在 WS `baseline` / `replay_end` / `baseline_required` 帧中返回的 `clientBuildHash` 与当前浏览器运行的前端静态资源构建哈希（`__ELYSIA_CLIENT_BUILD_HASH__`）不一致时（意味着用户升级了 `@elysia-ai/webui-client` 新版本），才在角落弹出非阻塞 Toast：**“检测到控制台新版本，点击刷新应用更新”**，由用户自主决定刷新时机，绝不抢夺用户正在编辑的表单。
3. **确定性前端扩展槽位 ID（`pluginId:slotId:versionHash`）**：
   - 彻底告别 Koishi `Entry` 每次重载随机生成 `Math.random().toString(36).slice(2)` 的设计；
   - 每个插件扩展槽位的唯一标识由 **`pluginId:slotId:versionHash`**（其中 `versionHash` 为前端资产内容哈希）确定性生成；
   - 当后端插件发生 **L1 热重载**（例如修改了某个适配器 Token 或插件参数）但前端资源 `versionHash` 未变时，前端比对键完全一致——**UI 零卸载、零重新请求静态脚本、永远不拉起全屏 `<k-status>` Loading 遮罩**！
4. **增量补丁精准渲染**：
   - WS 推送的是按 `topic` 切分的细粒度增量（RFC 6902 JSON Patch、单 Fiber Delta、单条日志、单块 Token Delta），结合 `requestAnimationFrame` 批量刷入，百个插件在线 + 多个 Agent 同时吐字仍稳守 60fps。

### 3.2 前端数据流与轻量 `SlotCore` 架构全景

```mermaid
flowchart TB
  WS["WebSocket 客户端 (/api/ws)\n指数退避重连 · 维护 localLastSeq"]

  subgraph STATE["状态双分治（零双份真相）"]
    direction LR
    TQ["TanStack Query Cache\n配置 / 插件 / 规则 / 权限 / 历史会话"]
    ZS["Zustand 实时切片 Store\n连接态 / 日志环 / Bot 心跳 / StreamHub 帧 / 审批队列"]
  end

  WS -->|"config.patch / plugin.delta\n精准 setQueryData 或 invalidate"| TQ
  WS -->|"log.tail / bot.status / agent.stream / approval.update\nrAF 合批切片更新"| ZS
  WS -.->|"clientBuildHash 变化"| TOAST["非阻塞 Toast：发现新版本，点击刷新"]

  subgraph SLOTCORE["轻量自研 SlotCore (4 Kind × 3 Scope + ErrorBoundary abdicate)"]
    REG["SlotRegistry\n确定性 ID: pluginId:slotId:versionHash"]
    EB["独立 ErrorBoundary\n异常捕获 → abdicate(entryId) 优雅退位"]
    KINDS["4 种 SlotKind: single / list / keyed / chain(overlay:true)"]
    SCOPES["3 种 Bot-Aware Scope: root / channel / session"]
    REG --> KINDS --> SCOPES --> EB
  end

  subgraph VIEWS["五大核心工作台视图"]
    V1["1. 仪表盘与诊断台\n(无 DB 仍可用)"]
    V2["2. 配置与插件管理台\n(Schema表单 + JSONC + L0/L1/L2预览 + 回滚)"]
    V3["3. 可视化过滤器编辑器\n(AND/OR/NOT + Tag Chips + Dry-Run)"]
    V4["4. Agent 观测与审批中心\n(轨迹 + 工具卡 + 成本 + 跨端审批)"]
    V5["5. 通道与动态权限矩阵\n(稀疏等级 + 频道路由 + 记忆浏览)"]
  end

  subgraph EXT["双层安全 UI 扩展"]
    T1["90% 声明式 Zod → JSON Schema + UI Hints"]
    T2["10% MCP Apps 沙箱 iframe\n(/apps/:pluginId/* + postMessage JSON-RPC)"]
  end

  TQ --> VIEWS
  ZS --> VIEWS
  SLOTCORE --> VIEWS
  VIEWS --> EXT
```

### 3.3 轻量化 `SlotCore` 插槽体系（师法 `dsh`，戒其 69 包碎片化）

`dsh` 的插槽组合与崩溃退位思想极其优雅，但把它拆散成 69 个微小 npm 包会给插件生态与构建链路带来沉重负担。Elysia-AI 将整套 `SlotCore` 收敛为 `packages/webui-client/src/slots/` 下的**单目录核心引擎（约 400 行纯 TS）**：

#### 四种 `SlotKind`

| `SlotKind` | 渲染语义 | 典型业务场景 |
|---|---|---|
| **`single`** | 按 `priority` 从高到低只渲染**首个健康候选者**；若顶部组件崩溃 `abdicate`，自动无缝降级到下一个候选者。 | 自定义聊天消息渲染器、自定义登录页品牌头 |
| **`list`** | 按 `order` 排序渲染**全部健康注册项**；单项崩溃仅原地显示可折叠错误胶囊，不影响同级其他卡片。 | 仪表盘卡片（`dashboard.widgets`）、侧边栏导航项（`nav.sidebar`）、聊天工具栏按钮（`chat.toolbar`） |
| **`keyed`** | 按显式业务键（如 `platform: 'onebot'` 或 `toolName: 'web_fetch'`）精确匹配渲染器，找不到时回退到 `default` 键。 | 不同聊天平台专属状态徽章、特定 Agent 工具结果可视化卡片 |
| **`chain`** | 责任链叠层渲染；**关键特性：支持 `overlay: true`**——当高优先级项声明 `overlay: true` 时，**下层组件保持挂载（不卸载、仅视觉覆盖/隐藏）**，覆盖层撤离后下层瞬时恢复！ | **审批接管输入框**：当当前会话触发高危工具审批时，审批确认条以 `chain + overlay: true` 浮盖在聊天输入框上方；审批一点完，用户刚才在输入框里打了一半的草稿文字原封不动回来！ |

#### 三种 Bot-Aware `SlotScope`

为了契合 Elysia-AI 的四层业务作用域树（[10 · 总体系统架构](../../10-architecture/10-system-architecture.md)），每个插槽注册项都可以限定生效作用域：
- **`root`**：全局部署级（仪表盘、全局导航、诊断栏）；
- **`channel`**：频道上下文级（可按 `platform` / `guildId` / `channelId` 过滤，例如只在 OneBot 群聊抽屉里展示 QQ 群专属配置卡）；
- **`session`**：Agent 会话/Thread 上下文级（例如会话侧边栏、工具审批覆层、特定 Skill 的 MCP App 面板）。

#### 独立 `ErrorBoundary` + `abdicate` 崩溃退位

每个被 `SlotCore` 挂载的扩展组件外层均自动包裹一层轻量 `SlotErrorBoundary`：
1. 一旦某扩展组件在 `render` 期抛出未捕获异常，Boundary 立即拦截并上报结构化诊断日志；
2. Boundary 调用注册表的 **`abdicate(deterministicId, error)`**，将该项标记为当前 `versionHash` 下的退位态；
3. 对 `single` / `chain` 插槽自动无缝切换至下一顺位降级组件（确保审批、输入等核心交互永不卡死）；对 `list` / `keyed` 插槽渲染轻量内联错误提示卡并提供“重试渲染”按钮；
4. 只有当该插件更新前端资产产生新 `versionHash` 或管理员手动点击“重试”时，才解除退位，彻底防止无限报错渲染死循环。

### 3.4 统一视觉与交互语言：现代无卡片 Studio 美学

`@elysia-ai/webui-client` 以及全部官方插件工作区（含 B 站直播套件 (`Elysia-Vtuber/docs/60-vtuber-plugins/66-plugin-live-studio.md`)）统一采用**摒弃传统堆叠卡片（Non-Card / Borderless Studio）**的现代精致交互语言：

- **全视口发丝线画布（Zero Card Nesting）**：废除粗重阴影与层层套娃的圆角卡片网格，改用通透的单一画布配合 `1px` 低对比度发丝线（Hairline Divider）与留白层级划分功能区，在高信息密度（实时日志、群规则、直播弹幕流）下依旧轻盈克制；
- **有物理克制感的动效（`motion/react`）**：标签切换共享 `layoutId` 滑块、列表增删与侧滑 Inspector 抽屉使用阻尼弹簧过渡，尊重系统 `prefers-reduced-motion`；
- **自然高效的交互原型**：全站常驻 `⌘K / Ctrl+K` 全局命令面板（直达页面/插件/直播快捷操作）、右侧非阻塞滑出式 **Inspector 抽屉**承载详情与表单编辑（不打断主列表上下文），以及默认支持浅色/深色双主题（Semantic CSS Tokens）。

### 3.5 五大核心工作台视图设计

#### 视图 1：仪表盘与诊断台（Dashboard & Diagnostics）
- **无 DB 仍可排障**：完全依赖控制平面接口（`system.health`、`diagnostics.*`）与 WS `log.tail`；哪怕 P3 数据库连不上或迁移失败，打开首页即可一眼看到顶栏红灯提示、精确到 `file:line:column` 的错误卡片与一键跳转配置修复按钮；
- **Fiber 拓扑与依赖审计面板**：按 `ACTIVE` / `PENDING` / `FAILED` / `LOADING` 实时展示所有插件 Fiber，针对 `PENDING` 插件高亮标明“正在等待缺失服务 `xxx`”，针对 `FAILED` 插件提供展开堆栈与“修改配置后重试（`fiber.update`）”按钮；
- **虚拟滚动实时日志台**：承载内核 1000 条环形缓冲 + WS 增量追平，支持按 `traceId` / `plugin` / `level` / 关键字瞬时过滤，所有密钥位置已被后端擦除为 `"***"`。

#### 视图 2：配置与插件管理台（Config & Plugins Studio）
- **双视图实时联动**：
  - **表单视图**：由后端导出的 **Zod v4 → JSON Schema + `x-elysia-ui` Hints** 自动生成，密钥字段渲染为单向密码覆盖框（显示“已配置 `${secret:xxx}`”，只允许填新值替换，绝不提供查看明文）；
  - **JSONC 源码视图**：保留全部用户注释与尾逗号，实时校验调用 `config/validate` 标出精确到 `line:column` 的校验红线与修复建议；Dry-Run 预览调用只读 **`config/previewPatch`**（`observer` 即可预演 L0/L1/L2 影响级别与受影响条目），确认提交再调用 `config/patch`（`owner`）；
- **提交前 L0 / L1 / L2 热更影响预览**：点击“保存”前，预览条明确告知本次改动级别——
  - 绿色 **`L0 热读`**（零重启、立即生效）；
  - 蓝色 **`L1 局部重载`**（列出将重载的精确条目清单，如 `仅重载 [adapter-onebot-main]`，WebUI 与其他 Bot 零影响）；
  - 琥珀色 **`L2 受控重启`**（如修改了 `webui.port`，需二次确认后由守护进程通过退出码 `51` 优雅替换进程）；
- **`config_revisions` 一键回滚**：支持查看历史修订版本与结构化 Diff，一键回滚（当 `ctx.db` 离线时自动降级读取控制面本地滚动备份 `data/backups/config/`）。

#### 视图 3：可视化过滤器规则编辑器（Filter Rule Studio —— 痛点 6 终极方案）

为彻底终结 Koishi `k-filter.vue` 的交互晦涩、空对象 `{}` 污染、索引错位与私聊穿透四大顽疾，规则编辑器在工程上做出 5 项硬设计：

1. **嵌套可视化分组卡片**：
   - 每个组合节点以清晰的带色左侧竖线卡片展示，顶部显式切换 **`全部满足（AND）`** / **`任一满足（OR）`**，并自带独立 **`取反（NOT）`** 开关按钮；
   - 编辑器顶部实时生成**自然语言中文摘要**（例如：“当 **平台 = OneBot**，且 **群号属于 [10086 等 52 个群]**，且 **排除（私聊消息）** 时放行”），一眼就能看出逻辑有没有配反。
2. **群号 / 用户 ID 专用 Tag Chips 批量粘贴组件**：
   - 当操作符为 `in` / `nin` 时，渲染无障碍标签芯片列表，彻底抛弃 Koishi 的裸逗号文本框；
   - 在输入框内粘贴任意混合了**英文逗号 `,`、中文逗号 `，`、分号 `;`、空格、制表符或换行符**的几十上百个群号，组件自动切分、去首尾空白、去重（并弹出温和提示“已自动过滤 3 个重复项”），且**强制以 `string` 存储**，杜绝超长群号精度丢失。
3. **稳定 `_uid` 作为 React `key` + 草稿隔离（彻底消灭空 `{}` 污染与索引错位）**：
   - 编辑器在加载 `FilterNode` AST 时，为每一个分组与谓词节点生成不可变的客户端 UUID 字段 **`_uid`**，所有列表渲染强制 `key={node._uid}`，严禁使用数组下标 `index`；
   - 点击“+ 添加条件”时，新行带有 `isDraft: true` 标记，**仅存在于组件局部编辑态**；序列化提交给后端时剥离 `_uid` 并强制校验所有行均已填写完整（任何未填完的行直接在行内标红阻止提交，**绝不向后端发送空对象 `{}`**）。
4. **内置即时 Dry-Run 沙箱测试器（调用 `ctx.filters.explain`）**：
   - 编辑器右侧常驻模拟测试面板，内置一键场景模板（“典型群聊消息”、“陌生人私聊消息 `guildId: undefined`”、“指定平台管理员”、“自定义 JSON”）；
   - 点击测试或实时输入时，调用 `filters.explain` RPC，后端返回整棵 AST **每一个节点**的求值结果（`matched: boolean` + `reason`），前端直接在左侧规则树上把每个分支与叶子节点**实时红绿高亮**（例如演示 `guildId == '10086'` 面对私聊 `guildId: undefined` 时清晰亮红并标注 `缺失字段 guildId，严格返回 false（零私聊穿透）`！）。
5. **静态 `filter` 与动态 `channel_rules` 清晰引导**：
   - 当单个静态规则中的群号 Chips 超过 100 个时，顶部给出友好建议卡：“高频变动的大规模群开关建议转入数据库 `channel_rules` 频道规则矩阵管理”，两者均可共用同一套可视化编辑器。

#### 视图 4：Agent 实时观测与审批中心（Agent Live Observer & Approval Center）
- **实时对话轨迹流**：同时订阅可靠主题 `agent.stream`（持久事件）与易失主题 `agent.turnDelta`（逐 token 实时流，零 `seq` 占用），流畅渲染实时打字机草稿、Markdown、代码高亮、可折叠思维链与结构化工具调用卡片（在 `turn.completed` / `turn.aborted` / `turn.error` 到达时立即收敛清空 `[STREAMING]` 草稿态）；
- **Token 与成本实时仪表**：按 Turn / Session 展示输入、输出、缓存命中 Token 数与估算费用，以及上下文多级压缩标记；
- **跨端同步审批中心**：集中列示所有 `pending` 审批单（显示触发用户、目标频道、工具名、冻结入参 JSON 与 Fail-Closed 剩余倒计时）；管理员可在 WebUI 点击“批准/拒绝”，或通过 `SlotCore` `chain + overlay: true` 在会话页直接审批；若聊天群里已先有人批准，WS `approval.update (resolved)` 瞬间将卡片同步更新为“已由 @xxx 在 Telegram 批准”。

#### 视图 5：多平台通道、动态权限矩阵与四维记忆浏览器（Channels, Permissions & Memory）
- **动态稀疏权重等级编辑器**：默认清晰展示 `blocked(0)` / `member(10)` / `admin(100)`，管理员可自由插入中间等级（如 `moderator(50)`）或更高层级（如 `owner(1000)`），保存即走 **L0 热生效**，零数据迁移；
- **语义化能力策略矩阵**：左侧列出所有插件注册的冒号命名空间能力位（如 `tool:shell.exec`、`runtime:channel.claim`、`cmd:agent.stop`），`permission_policies` 矩阵单元格严格配置 `allow` / `deny`（高危工具人工审批由 Agent 工具策略与五闸管道独立治理，不混入权限策略表），后端若检测到权限继承环路，前端立即标红拒绝保存（Fail-Closed）；
- **多 Bot 频道路由覆写**：按频道配置 `inherit` / `shared` / `mention-only` / `primary-bot` / `exclusive-auto` / `disabled` 六态模式（彻底告别 Koishi `assignee` 暗箱锁死）；
- **四维记忆浏览器（`MemoryPage.tsx`）**：独立 `/memory` 工作台视图，按 `global` / `guild` / `channel` / `user` 四维过滤浏览、检索、新建、编辑、切换 `isPrivate` 私密标记及经无障碍 `ConfirmDialog` 二次确认删除 `memory__entries`（由 `Elysia-Plugins/@elysia-ai/plugin-memory` 提供，支持游标分页，DB 或记忆插件离线时自动降级提示）。

### 3.5 双层安全 UI 扩展：90% 声明式 Schema + 10% 可真正运行的 MCP Apps 沙箱 iframe

> [!CAUTION]
> **明确拒绝前作中无法在浏览器运行的死锁设计！**
> 许多方案纸上谈兵地写着：“给第三方插件 iframe 设 `sandbox="allow-scripts"`（不给 `allow-same-origin`），然后在 iframe 里去 `import('/api/plugins/foo/panel.js')` 同源受 Cookie 保护的 ESM，再通过 `postMessage` 把宿主的 React 实例或回调函数传进 iframe。”
> **这在真实浏览器里 100% 死锁崩溃**：
> 1. 去掉 `allow-same-origin` 后，iframe 的 `origin` 变成不透明源 **`null`**，去 `import()` 一个未放开 CORS 且要求主站 Cookie 的脚本会立刻被浏览器以 **CORS / 401** 拦死；
> 2. 浏览器的 Structured Clone 算法**绝对无法**通过 `postMessage` 传递函数、类实例或 React Context，强行传递只会直接抛出 `DataCloneError`！

Elysia-AI 采用**经过浏览器安全模型 100% 验证的双层扩展架构**：

#### 第一层（覆盖 90% 插件）：纯声明式 Zod → JSON Schema + UI Hints
- 插件只需在 `Config` 或面板数据契约中写标准 Zod v4 Schema，并用 `.meta({ title, description, widget, group, order, secret, reloadTier })` 附加 UI Hints；
- 后端 `z.toJSONSchema()` 自动生成携带 `x-elysia-ui` 扩展字段的标准 JSON Schema；
- 前端内置统一表单与统计卡渲染器消费该 Schema，**零第三方前端 JS 执行、零安全风险、零构建成本**。

#### 第二层（覆盖 10% 富交互自定义面板 / MCP Apps）：真·浏览器可跑通的沙箱 `iframe`

当插件或 MCP Tool 确实需要高度自定义交互（如 PR Diff 审阅器、交互式拓扑图、音频波形编辑）时，遵循以下四步可运行规范：

1. **沙箱属性锁死不透明源**：
   - 宿主渲染沙箱 `iframe` 时严格配置 `src="/apps/<pluginId>/<entryHtml>"`、`sandbox="allow-scripts"`、`referrerPolicy="no-referrer"`（**严格禁止同时出现 `allow-same-origin`**！）。
   - 由此 iframe 拥有不透明源 `origin: "null"`，在浏览器进程级物理隔离：`document.cookie` 不可读写、`localStorage`/`sessionStorage` 报错不可访问、`window.parent.document` 不可触碰，且绝不会自动携带主站 `elysia_session` Cookie。
2. **专用无 Cookie 公开只读静态资源路由 `/apps/<pluginId>/*`**：
   - 支持两种在 `origin: "null"` 下 100% 可正常加载的交付方式（均由 Playwright 真机浏览器 E2E 覆盖验证）：
     - **方式 A（强烈推荐，单文件自包含 HTML Bundle）**：插件构建期用 Vite (`vite-plugin-singlefile`) 将自身所需的全部 JS/CSS 内联进单个 `index.html`，加载时零二次子资源请求，最简单、最稳定；对应 CSP **允许 `script-src 'unsafe-inline'` 与 `style-src 'unsafe-inline'`**，同时锁死 `default-src 'none'; connect-src 'none'; frame-ancestors 'self'; form-action 'none'; base-uri 'none'`；
     - **方式 B（多文件 ESM 静态模块）**：若面板包含拆分的 ES 模块、CSS 或图片，静态模块统一使用构建产物绝对路径 `/apps/<pluginId>/...`（避免不透明源下相对路径解析偏差），`/apps/<pluginId>/*` 路由**专门针对公开只读静态资产**返回：
       - `Access-Control-Allow-Origin: *`（仅限 `GET`/`HEAD` 且仅限 `/apps/<pluginId>/*` 静态只读文件，绝不附带 `Access-Control-Allow-Credentials: true`）；
       - `Cross-Origin-Resource-Policy: same-origin`（与 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Cache-Control: no-store` 共同组成基础安全头）；
       - **网关禁止该路径读取或信任任何 Cookie，且永不下发 `Set-Cookie`**（确保不暴露任何私有动态数据）；
       - 严苛响应头 **CSP（Mode B `esm` 同时严格禁止 `script-src` 与 `style-src` 中的 `'unsafe-inline'`）**：`default-src 'none'; script-src 'self' <host-origin>/apps/<pluginId>/ [...extra]; style-src 'self' <host-origin>/apps/<pluginId>/ [...extra]; img-src 'self' data: blob: <host-origin>/apps/<pluginId>/ [...extra]; font-src 'self' data: <host-origin>/apps/<pluginId>/ [...extra]; object-src 'none'; connect-src 'none'; frame-ancestors 'self'; form-action 'none'; base-uri 'none'`——即使页面被注入内联脚本或内联样式也无法执行，且无法 `fetch` 外泄数据到公网（`connect-src 'none'`），并由 Playwright 覆盖验证无 CORS/CSP 误拦！
3. **`MessageChannel` + 标准 `postMessage` JSON-RPC 2.0 通信桥**：
   - 宿主与 iframe 之间**只传递纯 JSON（Structured-Cloneable）**，绝不传递函数、DOM 节点或 React 实例；
   - iframe 加载完成后，向 `window.parent` 发送初始化就绪信号，宿主校验 `event.source === iframe.contentWindow` 后，创建一对 `MessageChannel`，将 `port2` 连同初始主题（浅色/深色 CSS 变量值）和上下文摘要一起 `postMessage(..., '*', [channel.port2])` 移交给 iframe；
   - 此后所有双向通信都在该专属加密隔离的 `MessagePort` 上按 **JSON-RPC 2.0** 协议进行。
4. **宿主代理受权 RPC（Host-Mediated Capability Bridge）**：
   - iframe 内部想读数据或调工具时，不直接调 `fetch('/api/rpc/...')`（因为既被 `connect-src 'none'` 拦截也没有 Cookie），而是通过 `MessagePort` 发送 JSON-RPC 请求：`{ jsonrpc: '2.0', id: 1, method: 'rpc/call', params: { target: 'github/listPrs', input: {...} } }`；
   - 宿主前端收到后先核验 `target` 是否在该 MCP App 声明的 `allowedRpcs` 白名单内，再由宿主以当前登录用户的身份发起受权 HTTP RPC（后端照常执行 `owner`/`observer` RBAC 检查），最后把纯 JSON 结果原路回传给 iframe。

```mermaid
sequenceDiagram
  autonumber
  participant HOST as 宿主前端 (@elysia-ai/webui-client)
  participant GW as 控制平面 (@elysia-ai/webui)
  participant IF as MCP App 沙箱 iframe (sandbox=allow-scripts, origin=null)

  HOST->>IF: 创建沙箱 iframe (sandbox=allow-scripts, src=/apps/plugin-gh/pr-diff.html)
  IF->>GW: GET /apps/plugin-gh/pr-diff.html (无 Cookie)
  GW-->>IF: 200 OK (单文件 HTML 或 ACAO:* 静态只读模块 + 严苛 CSP connect-src 'none')
  IF->>HOST: window.parent.postMessage({ type: 'elysia:mcp-app:ready', appId }, '*')
  HOST->>HOST: 校验 event.source === iframe.contentWindow
  HOST->>IF: postMessage({ type: 'elysia:mcp-app:init', theme, scope }, '*', [port2])

  Note over HOST,IF: ── 后续通信全部在专属 MessageChannel 上走标准 JSON-RPC 2.0 ──
  IF->>HOST: port2.postMessage({ jsonrpc: '2.0', id: 1, method: 'rpc/call', params: { target: 'github/getPrDiff', input: { pr: 42 } } })
  HOST->>HOST: 校验 'github/getPrDiff' ∈ app.allowedRpcs 白名单
  HOST->>GW: POST /api/rpc/github/getPrDiff (携带宿主 Cookie + Origin + RBAC 校验)
  GW-->>HOST: 200 OK { diffText: '...' } (已自动脱敏密钥)
  HOST-->>IF: port1.postMessage({ jsonrpc: '2.0', id: 1, result: { diffText: '...' } })
```

---

## 四、核心 API 与契约定义

### 4.1 轻量 `SlotCore` 契约（`packages/webui-client/src/slots/types.ts`）

```ts
import type { ComponentType } from 'react'

export const SlotKind = {
  SINGLE: 'single',
  LIST: 'list',
  KEYED: 'keyed',
  CHAIN: 'chain',
} as const

export type SlotKind = (typeof SlotKind)[keyof typeof SlotKind]

export const SlotScope = {
  ROOT: 'root',
  CHANNEL: 'channel',
  SESSION: 'session',
} as const

export type SlotScope = (typeof SlotScope)[keyof typeof SlotScope]

export interface SlotContext {
  readonly scope: SlotScope
  readonly platform?: string
  readonly guildId?: string
  readonly channelId?: string
  readonly sessionId?: string
}

export interface SlotRenderProps<TData = unknown> {
  readonly context: SlotContext
  readonly data: TData
  /** 允许组件主动退位，交回控制权给下层候选者 */
  readonly abdicate: (reason?: string) => void
}

export interface SlotEntry<TData = unknown> {
  /** 确定性稳定 ID：`${pluginId}:${slotId}:${versionHash}` */
  readonly id: string
  readonly pluginId: string
  readonly slotId: string
  readonly versionHash: string
  readonly targetSlot: string
  readonly kind: SlotKind
  readonly scope: SlotScope
  /** 用于 keyed 插槽的精确匹配键 */
  readonly matchKey?: string
  /** 仅 chain 插槽生效：true 时浮盖渲染且不卸载下层组件（保留下层输入框草稿） */
  readonly overlay?: boolean
  readonly order?: number
  readonly priority?: number
  /** 可选作用域匹配谓词（如仅对特定平台生效） */
  readonly when?: (ctx: SlotContext) => boolean
  readonly component: ComponentType<SlotRenderProps<TData>>
}

export interface SlotCoreRegistry {
  register<TData = unknown>(entry: SlotEntry<TData>): () => void
  abdicate(entryId: string, error: unknown): void
  resetAbdication(entryId: string): void
  resolve(targetSlot: string, kind: SlotKind, ctx: SlotContext, matchKey?: string): readonly SlotEntry[]
}
```

### 4.2 过滤器可视化编辑器与 Dry-Run Explain 契约

```ts
import type { FilterAst, FilterField } from '@elysia-ai/webui/contracts'

/** 与 424-filter-engine.md 权威 FilterAst 100% 同构的前端共享类型别名 */
export type FilterNode = FilterAst

/** 前端编辑态专用包装节点：带稳定 _uid 作为 React key，绝不直接落盘 */
export type FilterEditorNode =
  | {
      readonly _uid: string
      readonly op: 'and' | 'or'
      readonly negated: boolean
      readonly children: readonly FilterEditorNode[]
    }
  | {
      readonly _uid: string
      readonly op: 'eq' | 'neq'
      readonly field: FilterField | ''
      readonly value: string | number | boolean
      /** true 表示用户刚点击“添加条件”尚未填完，禁止序列化为 {} 发送给后端 */
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'in' | 'nin'
      readonly field: FilterField | ''
      readonly values: readonly (string | number)[]
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'gt' | 'gte' | 'lt' | 'lte'
      readonly field: FilterField | ''
      readonly value: number
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'starts_with' | 'contains'
      readonly field: FilterField | ''
      readonly value: string
      readonly ignoreCase?: boolean
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'glob'
      readonly field: FilterField | ''
      readonly pattern: string
      readonly ignoreCase?: boolean
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'regex'
      readonly field: FilterField | ''
      readonly pattern: string
      readonly flags?: '' | 'i'
      readonly isDraft?: boolean
    }
  | {
      readonly _uid: string
      readonly op: 'is_null' | 'not_null'
      readonly field: FilterField | ''
      readonly isDraft?: boolean
    }

/** 批量粘贴群号/用户 ID 解析结果 */
export interface BulkChipParseResult {
  readonly added: readonly string[]
  readonly duplicates: readonly string[]
  readonly total: number
}

/** 后端 ctx.filters.explain 返回的逐节点解释树（严格对齐 424-filter-engine.md） */
export interface FilterExplainNode {
  readonly op: FilterNode['op']
  readonly field?: FilterField
  readonly matched: boolean
  readonly actualValue?: unknown
  readonly expected?: unknown
  /** 因外层 and/or 逻辑短路而被跳过求值时为 true */
  readonly isShortCircuited?: boolean
  readonly reason: string
  readonly children?: readonly FilterExplainNode[]
}

export interface FilterExplainResponse {
  readonly matched: boolean
  readonly elapsedUs: number
  readonly tree: FilterExplainNode
}

/** 将编辑器树转换为纯净 FilterNode AST：剥离 _uid 并拒绝任何草稿/空节点 */
export function serializeEditorTreeToAst(
  root: FilterEditorNode,
): { readonly ok: true; readonly ast: FilterNode } | { readonly ok: false; readonly invalidUids: readonly string[] } {
  const invalidUids: string[] = []

  function convert(node: FilterEditorNode): FilterNode | null {
    if (node.op === 'and' || node.op === 'or') {
      if (node.children.length === 0) {
        invalidUids.push(node._uid)
        return null
      }
      const convertedChildren: FilterNode[] = []
      for (const child of node.children) {
        const next = convert(child)
        if (next) convertedChildren.push(next)
      }
      if (convertedChildren.length === 0) {
        invalidUids.push(node._uid)
        return null
      }
      const groupNode: FilterNode = { op: node.op, children: convertedChildren }
      return node.negated ? { op: 'not', child: groupNode } : groupNode
    }

    if (node.isDraft || !node.field) {
      invalidUids.push(node._uid)
      return null
    }

    switch (node.op) {
      case 'in':
      case 'nin':
        if (node.values.length === 0) {
          invalidUids.push(node._uid)
          return null
        }
        return { op: node.op, field: node.field, values: [...node.values] }
      case 'eq':
      case 'neq':
        if (typeof node.value === 'string' && node.value.trim() === '') {
          invalidUids.push(node._uid)
          return null
        }
        return { op: node.op, field: node.field, value: node.value }
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte':
        if (!Number.isFinite(node.value)) {
          invalidUids.push(node._uid)
          return null
        }
        return { op: node.op, field: node.field, value: node.value }
      case 'starts_with':
      case 'contains':
        if (node.value.trim() === '') {
          invalidUids.push(node._uid)
          return null
        }
        return {
          op: node.op,
          field: node.field,
          value: node.value,
          ...(node.ignoreCase !== undefined ? { ignoreCase: node.ignoreCase } : {}),
        }
      case 'glob':
        if (node.pattern.trim() === '') {
          invalidUids.push(node._uid)
          return null
        }
        return {
          op: 'glob',
          field: node.field,
          pattern: node.pattern,
          ...(node.ignoreCase !== undefined ? { ignoreCase: node.ignoreCase } : {}),
        }
      case 'regex':
        if (node.pattern.trim() === '') {
          invalidUids.push(node._uid)
          return null
        }
        return {
          op: 'regex',
          field: node.field,
          pattern: node.pattern,
          ...(node.flags !== undefined ? { flags: node.flags } : {}),
        }
      case 'is_null':
      case 'not_null':
        return { op: node.op, field: node.field }
    }
  }

  const ast = convert(root)
  if (invalidUids.length > 0 || !ast) {
    return { ok: false, invalidUids }
  }
  return { ok: true, ast }
}
```

### 4.3 MCP Apps `postMessage` JSON-RPC 2.0 协议契约

```ts
export interface McpAppInitHandshake {
  readonly type: 'elysia:mcp-app:init'
  readonly protocolVersion: '1.0'
  readonly appId: string
  readonly pluginId: string
  readonly theme: {
    readonly mode: 'light' | 'dark'
    readonly tokens: Readonly<Record<string, string>>
  }
  readonly scope: {
    readonly sessionId?: string
    readonly channelId?: string
    readonly platform?: string
  }
  readonly allowedRpcs: readonly string[]
  /** 可选：经 mcpApps/issueSessionToken 签发的单应用短效一次性桥接令牌（绝非管理员会话凭证） */
  readonly appSessionToken?: string
}

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0'
  readonly id: string | number
  readonly method: 'rpc/call' | 'ui/resize' | 'ui/toast' | 'ui/open-route'
  readonly params?: Readonly<Record<string, unknown>>
}

export type JsonRpcResponse =
  | {
      readonly jsonrpc: '2.0'
      readonly id: string | number
      readonly result: unknown
    }
  | {
      readonly jsonrpc: '2.0'
      readonly id: string | number
      readonly error: {
        readonly code: number
        readonly message: string
        readonly data?: unknown
      }
    }
```

---

## 五、数据结构、存储与配置项

### 5.1 浏览器本地存储边界（`localStorage` 仅限非敏感偏好）

| 存储位置 | 允许存放的数据 | 严格禁止存放的数据 |
|---|---|---|
| `localStorage`（前缀 `elysia:ui:`） | `theme`（`system` / `light` / `dark`）、`sidebarCollapsed`、`logLevelFilter`、`filterDryRunPresets` | **严禁存放任何鉴权 Token、Session ID、密码、API Key 或敏感配置草稿！**（鉴权凭据由 `HttpOnly` Cookie 承载，JS 不可见） |
| `sessionStorage`（前缀 `elysia:draft:`） | 可选的当前标签页非敏感表单草稿恢复键（仅排除 `secret: true` 字段） | 同样严禁写入任何标记为 `secret: true` 的明文输入值 |
| 内存态（TanStack Query / Zustand） | 全部运行时业务数据、WS 游标 `localLastSeq`、脱敏配置快照、活跃 Turn 流缓冲区 | 无明文密钥 |

### 5.2 前端构建产物清单（`client-manifest.json`）

Vite 7 构建 `@elysia-ai/webui-client` 时，自动生成 `dist/client-manifest.json` 供 `@elysia-ai/webui` 在启动时读取：

```json
{
  "clientBuildHash": "sha256-9c3f8a12b4e7",
  "builtAt": "2026-12-08T06:00:00.000Z",
  "entryHtml": "index.html",
  "schemaVersion": 1
}
```

- 前端打包时通过 Vite `define` 注入同值常量 `__ELYSIA_CLIENT_BUILD_HASH__`；
- 只有升级静态资源导致服务端 `clientBuildHash !== __ELYSIA_CLIENT_BUILD_HASH__` 时，前端才展示温和更新提示条。

### 5.3 声明式 Zod UI Hints 元数据约定（`x-elysia-ui`）

插件在 Zod v4 Schema 中附加的 `.meta(...)` 映射规则：

| `.meta(...)` 键 | JSON Schema 输出 | 前端动态表单行为 |
|---|---|---|
| `title` / `description` | `title` / `description` | 渲染字段中文标签与下方辅助说明文字 |
| `secret: true` | `x-elysia-ui.secret: true` | 渲染单向密钥替换控件，展示来源徽章（`${secret:*}` / `${env:*}`），永不回显明文 |
| `reloadTier: 'L0' \| 'L1' \| 'L2'` | `x-elysia-ui.reloadTier` | 字段旁显示热更等级小徽章，并在保存预览弹窗中汇总最高影响级别 |
| `widget` | `x-elysia-ui.widget` | 可选 `'textarea' \| 'code-jsonc' \| 'tag-chips' \| 'model-select' \| 'filter-editor' \| 'cron-picker'` |
| `group` / `order` | `x-elysia-ui.group` / `order` | 自动折叠分组卡片并按序排列 |

---

## 六、生命周期与并发/异常边界

### 6.1 WS 断线重连状态机与表单保护

1. **连接状态机**：`CONNECTING` → `CONNECTED` →（网络抖动或 L2 重启）→ `RECONNECTING`（指数退避 `500ms → 1s → 2s → 4s → 最大 10s` + 随机抖动）→ `CATCHING_UP`（`lastSeq` 补洞）→ `CONNECTED`。
2. **后台静默重同步不破坏编辑草稿**：即便因 L2 重启触发 `baseline_required`，客户端只更新 TanStack Query 服务端基线缓存与 Zustand 实时切片，**处于编辑态的表单保留用户本地修改**；若检测到服务端 `configRevision` 已被他人改动，弹出清晰的行内提示条“远端配置已更新至修订版 #42，点击对比合并或继续覆盖”，绝不默默把用户输入清空。

### 6.2 高频 Agent 流式输出渲染节流

当多个群聊同时唤醒 Agent、每个模型以 80~120 token/s 吐字时，如果每收到一条 WS `agent.stream` 帧就立刻触发 React `setState`，主线程会迅速卡顿掉帧。前端在 Zustand 流切片前设立 **16ms `requestAnimationFrame` 合批队列**：
- WS `onmessage` 将到达的 `text_delta` / `thinking_delta` 仅追加进轻量内存字符串队列；
- 每个动画帧（约 60Hz）一次性 flush 合并并触发**仅订阅该 `sessionId` 的消息气泡组件**更新；
- 侧边栏、顶部导航、未打开的其他会话完全零重渲染。

### 6.3 多标签页并发编辑乐观锁防覆盖

若管理员在两个浏览器标签页同时修改同一份配置或同一条 `channel_rules`：
- 提交 RPC 时强制携带当前基线版本号 `expectedRev`；
- 后端发现版本已前进时返回 HTTP `409 CONFIG_CONFLICT` 附最新远端快照；
- 前端打开侧边 Diff 对比弹窗，防止后提交的标签页无声覆盖先提交的改动。

### 6.4 MCP Apps iframe 生命周期与安全边界

- **加载超时保护**：iframe 挂载后若 8 秒内未发出 `elysia:mcp-app:ready` 握手帧，宿主卸载该 iframe 并显示友好错误提示（含静态路径诊断），不阻塞主工作台；
- **高度受控**：iframe 通过 `ui/resize` JSON-RPC 申报高度时，宿主强制钳位在 `[120px, 2400px]` 区间内，防止恶意组件撑爆页面布局；
- **卸载自动清场**：切换页面或后端插件卸载（WS 收到 `plugin.delta`）时，宿主立刻调用 `port1.close()` 并卸载 iframe DOM，彻底释放所有监听与定时器。

---

## 七、关键测试验收场景

| 编号 | 验收场景 | 测试手段（Vitest + Testing Library / Playwright E2E） | 预期通过标准 |
|---|---|---|---|
| **T-442-01** | **痛点 5：WS 断线保表单零刷新** | 在配置页和过滤器页输入未保存草稿，人为切断 WS 3 秒后再恢复 | `window.performance.navigation` / reload 计数为 `0`；顶部出现非阻塞重连条；草稿文字与滚动位置 100% 保留；重连后 `lastSeq` 自动追平新日志。 |
| **T-442-02** | **痛点 5：插件 L1 重载零卸载无遮罩** | 打开带自定义插槽的插件视图，在后端连续触发该插件 L1 重载 10 次（前端资源哈希不变） | 插槽组件 React unmount 计数为 `0`，页面全程无全屏 Loading 遮罩，无关页面组件重渲染计数为 `0`。 |
| **T-442-03** | **痛点 5：`clientBuildHash` 温和提示** | 模拟服务端返回不同的 `clientBuildHash` | 页面不自动刷新，右上角弹出非阻塞 Toast“发现新版本，点击刷新”，点击后才执行整页刷新。 |
| **T-442-04** | **痛点 6：50 条过滤器增删零串行** | 在可视化过滤器编辑器中创建 50 条不同群号/字段规则，随机删除中间 15 条并修改 10 条 | 剩余 35 条规则的字段、操作符与值 100% 与预期一致，无任何值被清空或错位。 |
| **T-442-05** | **痛点 6：Tag Chips 批量粘贴与拒空节点** | 粘贴含中英文逗号、换行、空格与 5 个重复项的 105 个超长 QQ 群号；另新增一行未填完条件点击保存 | Tag Chips 精准生成 100 个无精度丢失字符串芯片并提示去重 5 项；未填完行被本地标红拦截，发出请求数 `0`，绝不写入 `{}`。 |
| **T-442-06** | **痛点 6：Dry-Run 私聊零穿透高亮** | 配置 `guildId == '10086'`，在 Dry-Run 面板选择“陌生人私聊消息（`guildId: undefined`）” | 后端 `ctx.filters.explain` 返回 `matched: false`，规则树对应节点实时高亮为红色并提示“字段 `guildId` 缺失，严格返回 false”。 |
| **T-442-07** | **`SlotCore` `overlay: true` 与 `abdicate` 退位** | 在聊天输入框输入 50 字草稿后触发高危工具审批（`chain + overlay: true`）；另注入一个 `render` 必抛错的测试插槽组件 | 审批完成后输入框 50 字草稿完好无损；抛错插槽被 ErrorBoundary 捕获并自动 `abdicate` 退位，页面其余功能完全正常。 |
| **T-442-08** | **MCP Apps 沙箱浏览器真机可运行与隔离** | 在真实 Playwright Chromium 中加载单文件与多文件两种 MCP App 面板，测试其内部脚本尝试访问 `document.cookie`、`window.parent.document`、`fetch('https://example.com')` 与通过 `MessageChannel` 调用白名单/非白名单 RPC | 面板正常渲染且控制台 0 CORS 错误；`document.cookie` / `window.parent` / 外网 `fetch` 全部被浏览器安全策略拦截；白名单 RPC 成功返回脱敏数据，非白名单 RPC 被宿主拒绝。 |

---

## 八、设计权衡与常见误区

### 8.1 关键设计权衡

1. **为什么把 `SlotCore` 收敛在 `@elysia-ai/webui-client` 单目录内，而不是像 `dsh` 拆成几十个独立扩展包？**
   - **收益**：核心团队与贡献者只需维护一个前端包与一套 Vite 构建，启动热更极快、版本零撕裂、调试堆栈清晰直观；同时完整保留了 `single`/`list`/`keyed`/`chain(overlay)` 与 `abdicate` 退位这些真正产生价值的内核能力。
   - **代价**：内置视图之间通过内部模块契约协作而非独立 npm 发包，但这与 Elysia-AI“8 核心包克制架构”（[12 · 仓库结构](../../10-architecture/12-repo-and-file-structure.md)）完全一致。
2. **为什么 90% 插件走声明式 Schema、仅 10% 走 MCP Apps iframe，而彻底放弃运行时动态加载第三方未经隔离的 React Bundle（Module Federation / Koishi Vite 动态打包）？**
   - **收益**：彻底消除 Koishi 时代“装一个社区插件还要在服务器跑 Vite 编译、一个插件前端报错把整个控制台拖白屏、或者顺手窃取管理员 Cookie”的运维噩梦；静态前端产物一次构建到处稳定运行。
   - **代价**：第三方插件不能直接共享宿主的内存 React Context，但通过宿主注入的主题 CSS 变量与 `MessageChannel` JSON-RPC 桥，视觉一致性与交互流畅度已完全满足生产需求。
3. **为什么采用 TanStack Query + Zustand 双分治而非 Redux Toolkit 或纯 Zustand 一把梭？**
   - **收益**：TanStack Query 天生擅长处理缓存失效、并发请求去重、游标分页与乐观更新；Zustand 天生擅长零样板高频 WS 切片订阅。各司其职可把前端状态代码量缩减一半以上。

### 8.2 常见开发误区（严禁踩坑）

- **误区 1：“我用 `useEffect` 把 `useQuery` 返回的插件列表 `setPlugins` 存进 Zustand，方便其他组件取。”**
  - **后果**：典型的**双份真相（Dual Source of Truth）**反模式！一旦 WS 刷新了缓存或另一个组件做了修改，两份状态立刻不同步并引起莫名闪烁。正确做法是在需要的地方直接调用同一个 `usePluginsQuery()`（TanStack Query 会自动复用缓存，零重复网络请求）。
- **误区 2：“过滤器列表反正只是数组，直接 `rules.map((r, idx) => <Row key={idx} ... />)` 就行了吧。”**
  - **后果**：精准重演 Koishi `k-filter.vue` 的 **Bug C**！删掉中间一行后 React 复用旧下标组件内部状态，引发长列表数据串行。**必须始终使用稳定 `_uid` 作为 `key`**。
- **误区 3：“为了省事让 iframe 里能直接调 `/api/rpc`，给沙箱加上 `sandbox="allow-scripts allow-same-origin"`。”**
  - **后果**：**沙箱瞬间形同虚设！** 根据 HTML 规范，同时授予 `allow-scripts` 和 `allow-same-origin` 允许 iframe 内脚本直接修改自身 `iframe.sandbox` 属性并访问宿主 `window.parent.document` 与 Cookie，等同于完全放弃隔离。**严禁同时开启这两项！**
- **误区 4：“在 `postMessage` 里把宿主的 `queryClient` 或 `onApprove` 回调函数直接传给 iframe。”**
  - **后果**：直接触发浏览器 `DataCloneError` 崩溃。跨 iframe 边界只能传输纯 JSON 数据与可转移对象（如 `MessagePort`），一切行为调用统一走 JSON-RPC 2.0 消息协议。

---

## 九、WebUI 3.0：Agent 核心开屏直连、全插件侧栏直达与渐进式插件级过滤

在 WebUI 2.0「一切基础能力皆插件」的基础上，WebUI 3.0 将控制台交互彻底升级为**「以 Agent 为核心、展开侧栏即可精细治理任一插件」**的双层体验：

1. **Agent 核心主入口与协议优先开屏直连（`SplashOnboardingPage` → `AgentWorkspacePage`）**：
   - **首次进入 / 未就绪开屏（`/welcome` 或 `/` 自动态）**：控制面通过 `agent/onboardingStatus` 实时探测 `ctx.llm` 与默认模型就绪态。若尚未配置可用大模型，首屏直接呈现沉浸式开屏引导界面——点击交互后展开**协议优先（Protocol-First）**极简快速接入面板：支持直接选择内置标准协议（`openai-chat-completions` / `openai-responses` / `anthropic-messages` / `google-generate-content`）或一键套用 OpenAI、DeepSeek、SiliconFlow、OpenRouter、Anthropic、Gemini、Ollama 预设，实时展示最终请求端点预览（`quick-setup-endpoint-preview`），并通过 `llm/discoverModels`（底层复用 `@elysia-ai/maheshvara` 去重 `discoverSourceModels()`，支持尾斜杠原样路径）在线拉取可用模型列表。
   - **单步原子接入（`llm/quickSetup`）**：提交后后端在一次调用内完成密钥安全落盘（`data/secrets.json`）、创建或更新统一多协议模型源 **`@elysia-ai/plugin-llm`** 条目（含标准化 `baseUrl`、`protocols[]` 与初始 `models[]`）、写入 `@elysia-ai/plugin-agent` 的 `defaultModel` 并触发 L1 热生效，前端随即直入全屏 **Agent 对话主工作区（`/chat`，`AgentWorkspacePage`）**。后续进入 `/plugin/%40elysia-ai%2Fplugin-llm` 专属插件工作台还可进一步配置多协议路由、多 Key 调度、任意 `wireOverrides`，并调用 `llmSource/previewWire`（线级请求预览）与 `llmSource/verifyCustomProtocol`（自定义 EAPI v5 协议校验与离线验签）。
   - **默认折叠侧栏（56px Icon Rail）**：进入 `AgentWorkspacePage` 后左侧导航默认收起为 56px 极简图标栏，把 96% 视口留给多会话线程、流式思维链、工具调用轨迹与内联高危审批条；`系统状态与诊断`（`/system/health`）与 `实时日志流`（`/system/logs`）收敛至侧栏底部「系统运维」分区，不再抢占首页。
2. **全已配置插件侧栏直达与纯目录化「插件中心」**：
   - **所有已配置插件与 5 大核心底座插件均拥有独立侧栏项**：展开侧栏后，除顶部 `Agent 对话` 与 `插件中心` 外，按分类分组（`核心底座 / 大模型与认知 / 工具与 MCP / 聊天平台 / 直播与语音`）直接列出 `entries[]` 中已配置的全部插件以及 5 个系统核心底座插件（`@elysia-ai/plugin-webui`、`@elysia-ai/plugin-database`、`@elysia-ai/plugin-runtime`、`@elysia-ai/plugin-agent`、`@elysia-ai/plugin-bot-agent`），每个条目附带实时 Fiber 健康呼吸点。尚未添加实例的可选插件保持收纳于「插件中心」，避免侧栏杂乱。
   - **彻底废除插件中心内部二级配置页**：`PluginsHubPage`（`/plugins`）纯粹承担本地已安装目录检索、启停开关、添加首个实例与实时 npm 市场（`@elysia-ai/plugin-*` / `elysia-ai-plugin-*`）装卸职责。无论在侧栏点击插件，还是在插件中心点击 **`配置`**，History 路由器均统一跳转至该插件专属独立路由 **`/plugin/<encodeURIComponent(packageName)>`**（`PluginWorkbenchPage`）。
3. **专属插件工作台聚合标签页（`PluginWorkbenchPage`）与独立 MCP 检查器**：
   - **双轨配置引擎（`<SchemaForm />` + `<PluginUiHost />`）**：继续支持声明式 Zod v4 JSON Schema 动态表单（含 `SecretVaultField`、联动规则与 L0/L1/L2 热更影响预览）与 `package.json#elysia.ui` 自定义前端双轨渲染及异常降级。
   - **插件自有功能内聚归位（告别跳转到通用 `/extensions` 的割裂感）**：
     - **`@elysia-ai/plugin-live-studio`**：侧栏点击直达 `/plugin/%40elysia-ai%2Fplugin-live-studio`，默认停留在 `插件配置` 标签页，并在同一页面顶栏内聚 `生效范围与过滤` 以及 5 个沙箱导播工作区标签（`直播导播台 / 点歌台 / 形象与混音 / TTS 与即时规则 / OBS 叠加层`）；独立「扩展工作区」侧栏项仅在存在无宿主归属的孤儿 `mcpApps` 时才会按需显现。
     - **`@elysia-ai/plugin-mcp`**：内聚 **`MCP 服务与工具检查器`（`McpInspectorPanel`）** 与 `服务端连接配置` 两个标签——前者通过 `mcp/inspectServers` 展示全部已注册 MCP 服务（含已停用项）、提供基于 **`L0_HOT_READ` 零兄弟服务中断** 的一键启停开关（`mcp/setServerEnabled`），并可展开任意服务查看其暴露的工具函数列表、风险级别及结构化入参字段表（字段名、类型、必填/可选、枚举值与描述）。
     - **`@elysia-ai/plugin-runtime`** 与 **`@elysia-ai/plugin-memory`**：前者在自身插件页内聚 `基础配置 / 全局过滤器规则 / 权限矩阵 / 频道与路由`，后者内聚 `四维记忆浏览器 / 插件配置`。
4. **三层渐进式「插件级生效范围与过滤」（`PluginScopeFilterPanel`）**：
   - 针对所有非基础设施类业务插件（聊天适配器、工具集、直播编排等），在其专属插件页顶栏自动挂载 **`生效范围与过滤`** 标签页，彻底改良 Koishi 晦涩的 `k-filter` 交互：
     - **第一层 · 一键快捷范围与 Tag Chips**：提供可视化范围单选卡（`全频道生效` / `仅限群聊（严格拦截私聊穿透）` / `仅限私聊` / `仅在指定群号白名单生效` / `全局生效但排除黑名单群`）与平台限定勾选、群号/用户 ID 批量粘贴 Tag Chips，通过无损编解码器双向编译为标准 `entry.filter` `FilterAst`；
     - **第二层 · 按频道动态开关覆写**：自动按当前实例 `entry.id` 过滤并绑定 `channel_rules` 表，支持一键为特定活跃群聊或频道设置启用/禁用覆写，无需重启插件即刻生效；
     - **第三层 · 高级条件树与联合沙箱试运行**：可随时展开完整嵌套 `AND / OR / NOT` AST 规则编辑器，并直接调用 `filters/dryRunPlugin` 对当前插件的静态 `entry.filter` 与动态 `channel_rules` 执行实时联合模拟验算与逐节点红绿高亮。

---

**关联文档**：
- 上一篇：[441 · 常驻控制平面宿主、类型化 RPC 与增量同步协议](./441-control-plane-and-rpc.md)
- 运维与部署：[451 · CLI 唯一入口、轻量双进程守护、可观测性与部署](../ops/451-cli-daemon-and-observability.md)
- 痛点溯源：[02 · Koishi 六大痛点源码级复盘与根治方案](../../00-overview/02-koishi-pain-points.md)
- 技术选型：[11 · 技术选型与深度论证](../../10-architecture/11-tech-stack.md)
