# 443 · ui-slots

> **一句话**：ui-slot 是插件往界面上"插一块"的标准方式——宿主在前端预留一组有名字的位置（`dashboard.actions`、`plugin.config.extra`…），插件在 `package.json` 里声明自己往哪个位置贡献什么，宿主按声明渲染；需要完整交互页面的插件可以提供一个动态 ESM panel，在受限沙箱里跑。
> **大白话**：宿主是一台带很多空插排的机柜，每个插排上贴了名牌（`message.toolbar`）。插件是带插头的设备：它自己在包装盒（`package.json`）上写明"我插 3 号位、额定功率多少"，插上就能用。要是它是一台整机（panel），就给它单独一个隔间（iframe 沙箱），只能在隔间里操作，通过门上的传话口（postMessage）跟外面说话。

---

## 1. 一句话职责

**做**：定义插槽名称与语义；定义插件声明 UI 贡献的元数据格式；定义 panel 的发现、构建、加载、沙箱与通信；定义失败降级与版本兼容规则。

**不做**：

| 不做 | 归谁 |
|---|---|
| 决定插槽在页面上的具体 CSS 位置 | [442-前端](442-前端.md)（插槽声明里的 `layout` 只是语义提示） |
| 提供 RPC 方法 | [441-RPC协议](441-RPC协议.md)；panel 通过 bridge 的受限代理间接调用 |
| 校验插件业务配置 | `ctx.config`（[402-config](../kernel/402-config.md)） |
| 装载插件（含它的 Node 侧代码） | `ctx.loader`（[401-loader](../kernel/401-loader.md)） |
| 做静态资源托管 | [440-webui宿主](440-webui宿主.md) |

**核心设计取舍**：**插槽优先，panel 兜底**。能用声明式描述符表达的 UI（一个按钮、一行提示、一张卡片）绝不允许插件塞任意 JS 进来——描述符是纯 JSON，宿主渲染，样式统一、暗色自动、可访问性一致、没有安全风险。只有"真的需要自定义交互"时才用 panel，并为此付出沙箱与隔离的成本。

## 2. 架构位置与依赖

```
插件包（Node 侧）                        浏览器侧
plugins/<x>/                              ┌───────────────────────────┐
├─ package.json                           │ 442 前端                  │
│   └─ elysia.ui: {                       │  ├─ slots/registry.ts     │
│        slots: [...],                    │  │   ← 消费 443 的清单    │
│        panels: [...] }                  │  └─ slots/Panel.tsx       │
├─ ui/                     ── 构建 ──►    │      ← iframe + bridge    │
│   ├─ panel.tsx                          └───────────────────────────┘
│   └─ panel.css                                     ▲
└─ dist/ui/panel.js  ──HTTP──► /panels/<pluginId>/<panelId>.js
                                    ▲
                         440 宿主静态资源
                                    ▲
                     ctx.ui（UISlotService）：清单 + revision
```

| 项 | 值 |
|---|---|
| 服务 | `ctx.ui`（`UISlotService`），实现在 `packages/webui/src/service.ts` |
| 前端实现 | `packages/webui-client/src/slots/*` |
| 插件构建 | 插件自己用 Vite/tsdown 把 `ui/` 编成单文件 ESM，产物放 `dist/ui/`，随包发布 |
| 依赖 | `ctx.ui` 只依赖 `kernel`；前端只依赖 442 的运行时 |

### 2.1 为什么 panel 走 ESM 而不是"插件塞一段 script"

| 维度 | 动态 ESM（选定） | 直接注入 `<script>` |
|---|---|---|
| 隔离 | iframe + `sandbox`，无宿主 DOM 访问 | 零隔离，能做任何事 |
| 依赖 | 显式 `import` 宿主提供的共享模块 | 靠全局变量，易冲突 |
| 卸载 | `iframe.remove()` 即彻底回收 | 事件监听、定时器、闭包全部残留 |
| 构建 | 插件有独立入口，可用 JSX/TS | 只能写纯 JS 字符串 |

## 3. 对外 API

### 3.1 服务接口

```ts
import { Service, type Context } from '@elysia-ai/kernel'

export type SlotName = string   // 形如 `dashboard.actions`，见 §4.1

export type SlotCardinality = 'single' | 'list' | 'keyed' | 'chain'

export interface SlotDescriptor {
  readonly name: SlotName
  readonly cardinality: SlotCardinality
  /** 语义说明，给 `elysia doctor ui` 与文档用 */
  readonly summary: string
  /** 该插槽期望的贡献形状 */
  readonly accepts: 'action' | 'hint' | 'card' | 'field' | 'column' | 'renderer' | 'component'
  /** 谁拥有这个插槽（内置页面或某个插件）；只有 owner 能声明它 */
  readonly owner: string
  /** 声明即生效：注册清单里出现即存在 */
  readonly version: number
}

export interface SlotContribution {
  slot: SlotName
  /** list/keyed 必填；同一插槽内唯一 */
  id: string
  /** 排序权重，小在前；默认 100 */
  order?: number
  /** 描述符内容；形状由 slot.accepts 决定 */
  content: SlotContent
  /** 只在满足条件时渲染；表达式语法复用过滤器（§7.4） */
  when?: SlotPredicate
  /** 需要的最小前端 scope；不满足时宿主不渲染并打 debug 日志 */
  scope?: 'read' | 'write' | 'admin'
}

export type L10nText = string | Record<string, string>   // 字符串 = 直出；对象 = { 'zh-CN': '…', 'en-US': '…' }

export type SlotContent =
  | ActionContent      // 按钮/菜单项
  | HintContent        // 一行说明/警告
  | CardContent        // 指标卡/信息卡
  | FieldContent       // 配置表单里追加一个字段
  | ColumnContent      // 表格追加一列（渲染值来自 RPC 返回的字段路径）
  | ComponentContent   // 引用本插件 panel 里的一个组件（仅 allowModuleSlots 时可用）

export interface ActionContent {
  kind: 'action'
  label: L10nText
  icon?: string                 // 内置图标名，不允许 URL
  variant?: 'primary' | 'default' | 'danger'
  /** 动作类型：调用一个 RPC 方法 或 导航 或 打开本插件的 panel */
  action:
    | { type: 'rpc'; method: string; params?: Record<string, unknown>; confirm?: L10nText }
    | { type: 'navigate'; path: string }
    | { type: 'panel'; panelId: string }
    | { type: 'copy'; text: string }
}

export interface HintContent {
  kind: 'hint'
  level: 'info' | 'warn' | 'error'
  text: L10nText
  dismissible?: boolean
}

export interface CardContent {
  kind: 'card'
  title: L10nText
  /** 值来自 RPC 或静态文本；不做前端表达式求值 */
  value: { type: 'text'; text: L10nText } | { type: 'rpc'; method: string; path?: string; refreshSec?: number }
  caption?: L10nText
}

export interface FieldContent {
  kind: 'field'
  /** 追加到配置表单的哪个分组 */
  group: string
  /** JSON Schema 片段；宿主用 SchemaForm 渲染 */
  schema: unknown
  /** 该字段读到/写回的值路径（相对 entry.config） */
  pointer: string
}

export interface ColumnContent {
  kind: 'column'
  title: L10nText
  /** 从行数据里取哪个字段；支持一段点路径 */
  field: string
  width?: number
  format?: 'text' | 'time' | 'duration' | 'bytes' | 'count'
}

export interface ComponentContent {
  kind: 'component'
  panelId: string
  exportName: string
  props?: Record<string, unknown>
}

export interface SlotPredicate {
  platform?: string | string[]
  channelType?: number | number[]
  authorityAtLeast?: number
  hasPlugin?: string | string[]
}

export class UISlotService extends Service {
  constructor(ctx: Context)                       // super(ctx, 'ui')

  /** 声明一个插槽（只有 owner 可声明；重复声明抛 ERR_SLOT_DUPLICATE） */
  declare(descriptor: SlotDescriptor): Disposable

  /** 贡献到已存在的插槽；插槽不存在抛 ERR_SLOT_UNKNOWN */
  register(contribution: SlotContribution): Disposable

  /** 声明并注册一个 panel */
  registerPanel(panel: PanelDefinition): Disposable

  get(name: SlotName): SlotDescriptor | undefined
  list(): readonly SlotDescriptor[]
  resolve(name: SlotName): ResolvedSlot

  /** 单调递增；任何变化 +1，前端据此拉增量 */
  readonly revision: number

  /** 供 `ui.registry` RPC 返回的完整 JSON 视图 */
  snapshot(): UIRegistrySnapshot
}

export interface ResolvedSlot {
  slot: SlotDescriptor
  /** 已按 cardinality 规则排好序；single 只留最高优先项 */
  entries: readonly ResolvedEntry[]
  /** chain 的候选（按 priority 升序） */
  chain?: readonly ResolvedEntry[]
}

export interface UIRegistrySnapshot {
  revision: number
  slots: SlotDescriptor[]
  contributions: Array<{ slot: string; id: string; order: number; content: SlotContent; scope: string }>
  panels: PanelManifestEntry[]
}

export interface PanelManifestEntry {
  id: string                        // `<pluginId>:<panelId>`
  pluginId: string
  title: L10nText
  entry: string                     // `/panels/<pluginId>/<panelId>.js`
  css?: string[]                    // 仅静态 CSS（可被宿主作用域化）
  slots: SlotName[]                 // 该 panel 作为 component 被引用的插槽
  scopes: Array<'read' | 'write' | 'admin'>
  rpcMethods: string[]              // 面板可调用的方法白名单
  height?: number | 'auto'
  version: string                   // 面板自己的 semver
  minHostVersion: string            // 需要的宿主协议版本（major.minor）
}
```

### 3.2 panel 模块的导出约定

每个 panel 的 ESM 入口默认导出一个工厂，宿主调用它拿到挂载函数：

> `ElysiaPanelBridge` 的类型定义在 [442-前端](442-前端.md) §3（前端是它的实现方与唯一契约所有者）；本页只规定 `mount` 的形状与调用时机。

```ts
// 插件 ui/panel.tsx 编译产物 dist/ui/panel.js 的形状
export interface PanelModule {
  /** 宿主调用一次；返回的 dispose 在 iframe 卸载前调用 */
  mount(root: HTMLElement, bridge: ElysiaPanelBridge): PanelDispose | Promise<PanelDispose>
}

export type PanelDispose = () => void | Promise<void>

/** 默认导出必须是这个形状 */
export default function createPanel(): PanelModule
```

**为什么不是"自己 `createRoot` 到 `#app`"**：那样宿主无法知道"什么时候算加载完"、无法统一报错、无法在 `mount` 抛错时优雅降级。工厂 + `mount` 让生命周期可观测。

### 3.3 元数据声明（`package.json`）

```jsonc
{
  "plugin": "@elysia-ai/plugin-webui-console",
  "elysia": {
    "kind": "panel",
    "displayName": { "zh": "控制台面板", "en": "Console Panel" },
    "ui": {
      "slots": [
        {
          "slot": "dashboard.actions",
          "id": "open-console",
          "order": 20,
          "content": {
            "kind": "action",
            "label": { "zh": "打开控制台", "en": "Open console" },
            "icon": "terminal",
            "variant": "primary",
            "action": { "type": "panel", "panelId": "console" }
          }
        },
        {
          "slot": "plugin.detail.extra",
          "id": "plugin-health",
          "content": {
            "kind": "card",
            "title": { "zh": "健康度", "en": "Health" },
            "value": { "type": "rpc", "method": "plugin.get", "path": "health", "refreshSec": 10 }
          }
        }
      ],
      "panels": [
        {
          "id": "console",
          "title": { "zh": "控制台", "en": "Console" },
          "entry": "dist/ui/console.js",
          "css": ["dist/ui/console.css"],
          "slots": ["dashboard.main"],
          "scopes": ["read", "write"],
          "rpcMethods": ["plugin.list", "plugin.reload", "config.get"],
          "height": 640,
          "minHostVersion": "1.0"
        }
      ]
    }
  }
}
```

**规则**：

1. `elysia.ui` 是**静态声明**，`elysia doctor` 与前端清单都读它；不允许运行时才决定（否则清单不可预知）。
2. `entry` 路径相对包根，构建后必须存在；缺失时 `elysia doctor` 报 error，宿主跳过该 panel 并降级。
3. `rpcMethods` 是白名单，不是"建议"。不在列表里的方法，panel 调用会得到 `-32002`。
4. `minHostVersion` 不满足时宿主**不加载**，显示"需要更新宿主"。

## 4. 数据结构

### 4.1 插槽清单（规范，新增必须改本表）

命名规范：`<区域>.<位置>[.<细分>]`，全小写 kebab 段，用 `.` 分层。**区域必须与页面路由同名**（`dashboard`、`plugins`、`config`、`agents`、`logs`…），这样"这插槽在哪"无需查表。

| 插槽 | cardinality | accepts | owner | 语义 | 典型贡献 |
|---|---|---|---|---|---|
| `root.banner` | list | hint | 内置 | 全局横幅（顶栏下方） | "配置有未生效项"、"插件失败 2 个" |
| `root.actions` | list | action | 内置 | 顶栏右侧按钮组 | 主题切换以外的操作，如"重启 worker" |
| `sidebar.footer` | list | action | 内置 | 侧栏底部 | 版本号、文档链接 |
| `dashboard.actions` | list | action | dashboard | 仪表盘右上按钮 | "打开控制台"、"导出诊断" |
| `dashboard.cards` | list | card | dashboard | 指标卡区 | 自定义指标卡 |
| `dashboard.main` | single | component | dashboard | 仪表盘主区（默认放最近事件） | panel 组件 |
| `plugins.list.actions` | list | action | plugins | 插件列表工具栏 | "从文件安装" |
| `plugins.list.row` | keyed | component | plugins | 某一行插件末尾 | 该插件自己的快捷操作 |
| `plugin.detail.actions` | list | action | plugins | 插件详情页按钮 | "查看源码"、"打开文档" |
| `plugin.detail.extra` | list | card | plugins | 插件详情页附加信息 | 健康度、用量统计 |
| `plugin.config.extra` | list | field | plugins | 插件配置表单末尾追加字段 | 插件自己的高级选项 |
| `plugin.config.banner` | list | hint | plugins | 配置表单顶部提示 | "此项修改需重启 worker" |
| `config.editor.toolbar` | list | action | config | 配置编辑器工具栏 | "格式化"、"导出 JSON" |
| `config.editor.side` | list | card | config | 编辑器右侧信息区 | schema 说明、revision 对比 |
| `agents.list.actions` | list | action | agents | agent 列表工具栏 | "按模型筛选"以外的自定义动作 |
| `agent.session.toolbar` | list | action | agents | 单个 agent 会话工具栏 | "导出 JSONL"、"fork" |
| `agent.session.side` | list | card | agents | 会话右侧栏 | token 用量、工具调用统计 |
| `agent.session.inspector` | single | component | agents | 会话主区右侧抽屉 | 工具调用详情 panel |
| `sessions.table.column` | list | column | sessions | 聊天会话表格加列 | "所属 bot"、"消息数" |
| `message.toolbar` | list | action | sessions | 单条消息上的操作条 | "重新发送"、"引用回复"、"复制元素树" |
| `message.renderer` | chain | component | sessions | 自定义消息元素渲染 | 插件自定义 Element 类型 |
| `logs.toolbar` | list | action | logs | 日志工具栏 | "下载日志" |
| `logs.row.actions` | list | action | logs | 日志行尾操作 | "复制 traceId" |
| `approvals.actions` | list | action | approvals | 审批页工具栏 | 批量批准（谨慎） |
| `approval.card.extra` | list | hint | approvals | 单条审批卡片附加信息 | 风险说明、历史相似审批 |
| `database.side` | list | card | database | 表结构侧栏附加 | 索引建议、迁移历史 |
| `settings.sections` | list | component | settings | 设置页分节 | 插件自己的设置面板 |
| `market.card.badge` | keyed | hint | market | 市场卡片角标 | "官方"、"需 admin" |

**新增插槽的门槛**（三条全满足才批）：

1. 有 ≥ 2 个真实插件会用（或"官方插件 + 明确的外部需求"）。
2. 语义能用一句话说清，且不与已有插槽重叠。
3. 宿主侧有默认贡献（空插槽也要有意义：要么隐藏，要么有占位）。

**不许**为单个插件开插槽——那种情况用 panel。

### 4.2 cardinality 语义

| 值 | 单/多 | 排序 | 冲突时 |
|---|---|---|---|
| `single` | 单 | `order` 小者优先 | 高优先级胜出，其余**不渲染**（不是叠加） |
| `list` | 多 | `order` 再注册顺序 | 全部渲染；同 `id` 重复注册抛错 |
| `keyed` | 多 | 按 `id` 定址 | 同一 `id` 只留一个；后者替换前者并 warn |
| `chain` | 多 | `order` 升序 | 首个返回非 null 的胜出；全 null 时渲染 owner 的 fallback |

`chain` 是唯一允许"由贡献者决定是否接管"的形状，用于 `message.renderer` 这种"谁能渲染这个元素"的场景。**普通增量功能一律用 `list`**，不要用 `single` 去"抢位置"。

### 4.3 一次渲染的数据流

```
ctx.ui.register(...)                ← 插件 apply（Node 侧）
   │  变化 → revision++
   ▼
rpc.publish('ui/changed', { revision, slots, panels })
   │
   ▼
前端 subscriptions / ui.changed     ← 442
   │  revision 变化 → 拉 ui.registry（增量：只取变化的插槽）
   ▼
slots/registry.ts：按 name 建 Map
   │
   ▼
页面组件调用 <Slot name="dashboard.actions" /> → 取 resolve(name).entries → 渲染
```

**关键点**：前端不缓存"每个贡献的内容"作为业务数据，它缓存的是**清单**（schema 级），渲染时用清单 + 当前页面上下文（如当前 `entryId`）算出实际 props。这样"同一份清单在不同页面渲染出不同内容"是自然的，不需要每个页面各存一份。

### 4.4 面板清单与静态资源布局

```
packages/webui/dist/client/            ← 前端产物（442）
plugins/webui-console/
├─ package.json                        ← elysia.ui 元数据
└─ dist/ui/
   ├─ console.js                       ← 单文件 ESM（含 CSS-in-JS 或独立 css）
   └─ console.css

运行期 URL：
  /panels/webui-console/console.js     ← 宿主按 package.json 的 entry 映射
  /plugin-assets/webui-console/console.css
```

宿主在 `ctx.ui.registerPanel()` 时校验：`entry` 文件存在、大小 < 2 MiB（单文件）、是合法 ESM（首 4KB 能解析出 `export`）。不合规则拒绝注册并报 error——**在注册期就失败，而不是等用户点开才发现白屏**。

## 5. 生命周期

### 5.1 插槽贡献的生命周期

| 触发 | 做什么 |
|---|---|
| 插件 fiber ACTIVE（`apply` 里调 `ctx.ui.register`） | 校验插槽存在、校验 content 形状、写入注册表、`revision++`、`publish('ui/changed')` |
| 插件 fiber UNLOADING（effect 回滚） | 移除该插件全部贡献、`revision++`、publish |
| 插槽 owner 卸载 | 递归移除该插槽下的**全部**贡献（含别人贡献的），`revision++` |
| 配置变更导致某贡献 `when` 不再满足 | 不卸载，但 `resolve()` 时过滤掉；前端渲染时会消失（不需要 revision 变化） |
| 宿主重启 / 前端刷新 | 前端重新拉 `ui.registry`，全量重建 |

**"owner 卸载时别人的贡献也消失"是刻意设计**：`plugin.config.extra` 属于 plugins 页面，当 plugins 页面插件被卸载，插槽不存在了，往里贡献的东西自然无处可放。这防止"孤儿贡献"在内存里堆积。

### 5.2 panel 的加载时序

```
① 用户点"打开控制台"（或页面渲染 dashboard.main）
② 前端读清单 → 得到 entry URL、scopes、rpcMethods
③ 权限预检：peer.scopes ⊇ panel.scopes？否 → 显示"需要权限 X"，结束
④ 版本预检：panel.minHostVersion ≤ 宿主协议版本？否 → "需要更新宿主"，结束
⑤ 创建 <iframe sandbox="allow-scripts" src="/panel-host.html">（同源空白壳）
⑥ iframe onload → 向 iframe postMessage({ type: 'panel/mount', entry, props, theme, locale })
⑦ iframe 内：动态 import(entry) → 拿到 createPanel() → module.mount(root, bridge)
⑧ panel 回 postMessage({ type: 'panel/ready', height }) → 宿主撤掉骨架屏
⑨ 交互中：panel → 宿主（call/subscribe/toast/navigate），宿主 → panel（theme/locale/data）
⑩ 卸载（切路由/关抽屉/插件被停用）：宿主发 { type: 'panel/dispose' }，等 ≤ 500ms，
   然后 iframe.remove()；无论 panel 是否响应都必须 remove
```

**超时**：`⑦` 超过 8s 未 ready → 显示"面板加载超时"+ 重试按钮，iframe 保留（可能是慢而不是坏）。`⑩` 的 500ms 是"礼貌等待"，不是依赖。

### 5.3 状态迁移图

```
        ┌────────┐  解析清单   ┌─────────┐  import 成功   ┌────────┐
        │  idle  │───────────►│ loading │──────────────►│ ready  │
        └────────┘             └────┬────┘               └───┬────┘
                                    │ 超时/import 失败        │ 用户关闭/切路由
                                    ▼                        ▼
                               ┌────────┐              ┌──────────┐
                               │ failed │              │ disposed │
                               └────┬───┘              └──────────┘
                                    │ 点重试
                                    └──────► loading
```

`failed` 时若 `panel.fallback` 声明了替代（如"用简单表格代替图表"），则渲染 fallback；否则渲染占位卡片。**任何情况下都不许把异常冒泡成宿主白屏**——`Panel` 容器外层必须有组件级错误边界（见 [442](442-前端.md) §8.1）。

## 6. 配置项

```jsonc
{
  "webui": {
    "ui": {
      "allowModuleSlots": false,        // 是否允许 kind:'component' 的插槽贡献（默认关）
      "panelSandbox": "allow-scripts",  // iframe sandbox 属性；可选 allow-scripts + allow-forms
      "panelTimeoutMs": 8000,           // 加载超时
      "panelDisposeMs": 500,            // 卸载等待
      "maxPanelBytes": 2097152,         // 单 panel 入口文件上限 2 MiB
      "maxContributionsPerPlugin": 32,  // 单插件贡献总数上限（防刷）
      "externalPanelOrigins": [],       // 允许从其他 origin 加载 panel（默认空 = 只允许同源）
      "csp": {
        "panelFrameExtra": ""           // 追加到 frame-src 的额外源；空 = 仅 'self'
      }
    }
  }
}
```

**`allowModuleSlots` 默认 `false` 的理由**：`kind:'component'` 意味着插件代码在**宿主页面内**执行（不是 iframe），能直接碰 DOM 与 `window`。这只有在"我方官方插件"场景才可接受。默认关掉，让别人必须走 panel（iframe）——安全默认值（fail-closed，见 [01-设计理念](../../00-总纲/01-设计理念.md) 原则四）。

**`panelSandbox` 的取值约束**：

| 值 | 允许 | 何时用 |
|---|---|---|
| `allow-scripts` | 跑 JS（默认） | 所有正常 panel |
| `allow-scripts allow-forms` | 额外允许原生表单提交 | 需要 `<form>` 提交的 panel |
| `allow-scripts allow-same-origin` | **禁止** | 与 `allow-scripts` 组合等于没沙箱，宿主拒绝此组合并报错 |

## 7. 事件与扩展点

### 7.1 宿主发出的事件

| 事件 | 载荷 | 说明 |
|---|---|---|
| `ui/registered` | `{ slot?, panel?, pluginId }` | 新贡献/面板 |
| `ui/disposed` | `{ slot?, panel?, pluginId, reason }` | 撤销；`reason: 'unload' \| 'owner-gone' \| 'error'` |
| `ui/changed` | `{ revision, slots: string[], panels: string[] }` | RPC 主题；前端据此增量刷新 |

**粒度刻意很粗**：`ui/changed` 在 200ms 窗口内合并，前端只关心"哪个插槽/面板变了"，不关心"哪一条贡献变了"。理由：UI 清单很小（几十条），全量重取比做增量协议便宜。

### 7.2 postMessage 契约（宿主 ↔ panel）

所有消息都是 `{ type, id?, payload }`；**必须校验 `event.origin` 与 `event.source`**，不匹配直接丢弃。

**宿主 → panel**：

```ts
type HostToPanel =
  | { type: 'panel/mount'; payload: { entry: string; props: Record<string, unknown>;
      theme: { mode: 'light' | 'dark'; tokens: Record<string, string> };
      locale: string; panelId: string; pluginId: string; protocolVersion: string } }
  | { type: 'panel/dispose' }
  | { type: 'theme/changed'; payload: { mode: 'light' | 'dark'; tokens: Record<string, string> } }
  | { type: 'locale/changed'; payload: { locale: string } }
  | { type: 'rpc/result'; payload: { callId: string; ok: true; value: unknown } | { callId: string; ok: false; error: RpcErrorObject } }
  | { type: 'rpc/event'; payload: { subId: string; topic: string; data: unknown } }
```

**panel → 宿主**：

```ts
type PanelToHost =
  | { type: 'panel/ready'; payload: { height?: number } }
  | { type: 'panel/error'; payload: { message: string; stack?: string } }
  | { type: 'panel/resize'; payload: { height: number } }
  | { type: 'rpc/call'; payload: { callId: string; method: string; params?: unknown } }
  | { type: 'rpc/subscribe'; payload: { subId: string; topic: string; params?: unknown } }
  | { type: 'rpc/unsubscribe'; payload: { subId: string } }
  | { type: 'ui/toast'; payload: { kind: 'info' | 'success' | 'warn' | 'error'; message: string } }
  | { type: 'ui/navigate'; payload: { path: string } }
  | { type: 'ui/copy'; payload: { text: string } }
```

宿主侧的代理实现（伪代码）：

```ts
window.addEventListener('message', async (ev) => {
  if (ev.source !== iframe.contentWindow) return
  const msg = ev.data as PanelToHost
  if (!isPanelToHost(msg)) return                        // 形状校验
  if (msg.type === 'rpc/call') {
    const { method, params, callId } = msg.payload
    if (!panelMeta.rpcMethods.includes(method)) {
      return reply({ callId, ok: false, error: { code: -32002, message: 'FORBIDDEN', data: { method } } })
    }
    if (msg.payload.method === 'ui/navigate') { /* 只允许站内相对路径 */ }
    try {
      const value = await rpc.call(method as never, params, { signal: panelSignal })
      reply({ callId, ok: true, value })
    } catch (err) {
      reply({ callId, ok: false, error: toRpcError(err) })
    }
  }
  // …其余分支同理，每个都做白名单 + 形状校验
})
```

**四条硬规则**：

1. **白名单**：`rpcMethods` 之外一律 `-32002`。不做"前缀匹配"（`config.*` 这种）。
2. **作用域取交集**：panel 实际可用 scope = `peer.scopes ∩ panel.scopes`。
3. **不转发 `admin` 方法**：即使 `rpcMethods` 里写了，宿主也会拒绝——admin 操作必须在宿主页面里由人点（panel 里的自动化脚本不该能卸载插件）。
4. **`ui/navigate` 只接受站内相对路径**（以 `/` 开头且不含 `..`、不含 `//`），拒绝 `javascript:`、`http(s)://`。

### 7.3 面板与"宿主页面"的分工

| 场景 | 用插槽 | 用 panel |
|---|---|---|
| 加一个按钮/菜单项 | ✔ | — |
| 加一行提示/警告 | ✔ | — |
| 加一张指标卡（值来自 RPC） | ✔ | — |
| 给配置表单加几个字段 | ✔ | — |
| 表格加一列 | ✔ | — |
| 需要自定义图表交互 | — | ✔ |
| 需要画布/编辑器/拖拽 | — | ✔ |
| 需要长驻的轮询与本地状态 | — | ✔ |
| 需要自定义消息元素渲染 | `message.renderer`（chain） | ✔（component 形态） |

**判断口诀**："能不能用 JSON 描述它长什么样？" 能 → 插槽；不能 → panel。

### 7.4 `when` 谓词的子集语义

`when` 是**极简结构**，不是通用表达式语言（这是与 [425-过滤器](../runtime/425-过滤器.md) 的关键区别）：

```jsonc
{ "platform": ["onebot", "telegram"], "authorityAtLeast": 3, "hasPlugin": "agent" }
```

- 全部字段是 `AND` 关系；数组值内部是 `OR`。
- **不支持** `$or`/`$not`/正则。要复杂逻辑，在插件自己的 RPC 里判断并在 content 里体现，或用 panel。
- 求值发生在 `resolve()`，输入是"当前页面上下文"（平台、频道类型、当前用户 authority、已装插件集合）。

**为什么阉割**：UI 条件求值若支持完整表达式，就要复用 filter compiler 与选择器 ctx 的整套语义（那套语义面向"消息会话"），在 UI 里会引入"为什么这条过滤器在这里不生效"的困惑。极简子集够覆盖 95% 场景。

## 8. 错误处理与降级

### 8.1 失败矩阵

| 失败点 | 检测时机 | 表现 | 恢复 |
|---|---|---|---|
| `elysia.ui.slots` 引用了不存在的插槽 | 插件加载期（`ctx.ui.register` 抛 `ERR_SLOT_UNKNOWN`） | 插件 fiber FAILED；`elysia doctor` 报 error | 装缺失的 owner 插件，或改声明 |
| 两个插件声明同名插槽 | 声明期 | 后者 FAILED，报 `ERR_SLOT_DUPLICATE` | 改名 |
| `content` 形状不符合 `slot.accepts` | 注册期 | 拒绝该贡献，报 error，其他贡献照常 | 修声明 |
| `entry` 文件缺失/超限/非 ESM | 注册期 | 拒绝该 panel，`ui/changed` 中不含它 | 重新构建 |
| `minHostVersion` 不满足 | 前端加载前 | 卡片："此面板需要宿主 ≥ x.y，请升级" | 升级 |
| scope 不足 | 前端加载前 | 卡片："需要 `admin` 权限" | 换 token |
| ESM `import()` 失败（404/语法错/CSP） | 加载中 | 卡片："面板加载失败"+ 重试 + 错误详情折叠 | 修包或重试 |
| `mount()` 抛错 | 加载中 | 同上；错误上报 `panel/error` | — |
| `ready` 超时（8s） | 加载中 | 骨架 + "加载较慢"+ 重试（不判死） | 网络恢复后自动 ready |
| panel 内未捕获异常 | 运行时 | iframe 内白屏；宿主 3s 内收不到心跳 → 显示"面板已崩溃"+ 重载 | 重载 iframe |
| `rpc/call` 被拒（白名单外） | 调用时 | panel 收到 `-32002`，自己决定怎么提示 | — |
| 宿主 revision 变化 | 运行时 | 已打开的 panel 不断开（它的入口没变）；新增贡献下次渲染生效 | — |

### 8.2 降级阶梯

```
插槽贡献（描述符）
  ├─ 渲染失败（content 结构怪）→ 跳过该条 + console.warn，其余正常
  └─ 插槽为空 → 宿主默认贡献 / 整块隐藏（不显示空盒子）

panel
  ├─ 未加载（版本/权限）→ 说明性卡片
  ├─ 加载失败 → 错误卡片 + 重试
  ├─ 崩溃 → "面板已崩溃" + 重载按钮
  └─ 全部失败 → 页面主体显示 owner 的 fallback（如"用表格查看原始数据"）
```

**"空插槽不许留白"**是必须遵守的细节：一个 `min-height: 200px` 的空区域会让界面看起来坏了。owner 要么给默认内容，要么整块 `display: none`。

### 8.3 安全边界（panel 是最不可信的代码）

| 威胁 | 对策 |
|---|---|
| 读宿主 cookie / localStorage | iframe 不带 `allow-same-origin` → 独立 origin，无宿主存储访问 |
| 父页面 DOM 操作 | 无 `allow-same-origin` 时跨源，`parent.document` 抛错 |
| 伪造 postMessage 来源 | 宿主校验 `event.source === iframe.contentWindow` |
| 调任意 RPC | 白名单 + scope 交集 + 不转发 admin |
| 弹窗钓鱼 | 沙箱无 `allow-modals` / `allow-popups`；`openLink` 由宿主代开 |
| 拖垮宿主 | 独立进程（跨站 iframe 通常独立渲染进程）+ CPU 由浏览器调度；超时即卸载 |
| 窃取 token | panel 从来拿不到 token，只有受限代理 |
| XSS 逃逸 | CSP 的 `frame-src 'self'`；面板资源同源但 `Content-Type: text/javascript`，无 HTML 注入面 |

**panel 不许做的事，写进插件作者文档**：不许 `top.location = ...`；不许假设有自己的 `localStorage`（可用，但只在 iframe origin 下，宿主不保证持久）；不许访问 `window.parent.__ELYSIA__`（它不存在）。

## 9. 与其他模块的边界

| 相邻 | 边界 |
|---|---|
| [442-前端](442-前端.md) | 442 提供 `Slot` 组件与渲染器；443 定义"有什么插槽、贡献长什么样"。样式与布局归 442，语义归 443 |
| [441-RPC协议](441-RPC协议.md) | panel 的 RPC 走 441 的同一套方法；443 只加"白名单 + 代理"，不新增协议 |
| [440-webui宿主](440-webui宿主.md) | 宿主提供 `/panels/*` 静态服务与 CSP `frame-src`；443 不自己开端口 |
| [20-插件契约](../../20-约定/20-插件契约.md) | `elysia.ui` 是 `package.json` 元数据的扩展；插件的 `apply` 仍负责调用 `ctx.ui.register`（元数据只是声明，注册是运行时行为） |
| [401-loader](../kernel/401-loader.md) | 插件被停用 → fiber 卸载 → effect 回滚 → 贡献自动消失，443 不额外处理 |
| [450-可观测性](../ops/450-可观测性.md) | 面板加载失败与 RPC 拒绝写 warn 日志；不写审计（不是敏感操作） |

**两条容易混淆的线**：

1. **`package.json` 的 `elysia.ui` vs `ctx.ui.register()`**：前者是"清单声明"（供 doctor 与市场展示、供前端预知），后者是"实际注册"（决定运行时是否存在）。二者必须一致；不一致时 `elysia doctor` 报 warning（声明了但没注册 = 用户看不到）。
2. **插槽 vs 事件**：插槽是"UI 的扩展点"，事件是"逻辑的扩展点"。一个插件要"在仪表盘显示一个数字"，用插槽（`dashboard.cards`）而不是 `ctx.on('metric/tick')` 自己往前端推。

## 10. 测试要点

### 10.1 单元（`ctx.ui`）

| 用例 | 断言 |
|---|---|
| 声明 + 注册 | `register` 后 `resolve()` 含该条；`revision` +1 |
| 未声明插槽注册 | 抛 `ERR_SLOT_UNKNOWN`，错误含插槽名与 owner 提示 |
| 重复声明 | 抛 `ERR_SLOT_DUPLICATE` |
| 重复 `id`（list） | 抛 `ERR_SLOT_DUPLICATE_ID` |
| 排序 | `order` 相同时按注册顺序；`order` 小的在前 |
| `single` 冲突 | 只留 `order` 最小的，其余不渲染且记 debug |
| `chain` 全 null | 返回 owner fallback |
| owner 卸载 | 该插槽下全部贡献消失；其他插槽不受影响 |
| `when` 过滤 | 不满足条件时不出现在 `resolve()`，但仍在注册表里 |
| 上限 | 第 33 个贡献被拒，报 `ERR_SLOT_LIMIT` |

### 10.2 集成（真实宿主 + 真实浏览器）

- 装一个贡献 3 个插槽 + 1 个 panel 的测试插件：`ui.registry` 返回完整清单；`ui/changed` 在前端引发对应插槽重渲染（用 Playwright 断言 DOM 变化，且无关区域无重绘）。
- 停用插件：插槽内容消失、panel 卸载、`revision` 单调递增。
- 面板 RPC 白名单：调不在名单里的方法 → `-32002`；调 `admin` 方法 → `-32002`（即使写了）。
- 面板崩溃：`mount()` 里 `throw` → 宿主显示错误卡片，其他插槽正常。

### 10.3 安全回归（进 CI）

1. 一个恶意 panel 尝试 `parent.document.body.innerHTML = ''` → 抛错（跨源），宿主不受影响。
2. panel 尝试 `postMessage` 伪造 `source`（从另一个 iframe 发）→ 宿主丢弃。
3. panel 请求 `navigate('javascript:alert(1)')` → 拒绝。
4. panel 请求 `navigate('//evil.com/x')` 与 `'../admin'` → 拒绝。
5. `panelSandbox` 配置成 `allow-scripts allow-same-origin` → 启动期报错。
6. `externalPanelOrigins: []` 时从其他 origin 的面板 URL → 拒绝。
7. 一个 3 MiB 的 panel 入口 → 注册被拒（`maxPanelBytes`）。

### 10.4 兼容性

- `minHostVersion` 矩阵：宿主 1.0 + panel 要求 1.1 → 不加载并给准确提示；宿主 1.2 + panel 要求 1.1 → 正常。
- 面板 ESM 里 import 了宿主没提供的模块 → `import()` 失败 → 错误卡片（而不是静默空白）。

## 11. 反模式 / 禁止事项

1. ❌ **为单个插件开新插槽**。那是 panel 的活；插槽是给"多插件共享的扩展位"的。
2. ❌ **用 `single` 抢位置**。`single` 让后来者无法共存；除非语义上确实只能有一个（如 `dashboard.main`）。
3. ❌ **在插槽 content 里塞任意 HTML 字符串或 ReactNode**。content 必须是可 JSON 化、可校验、宿主可渲染的描述符。
4. ❌ **让 panel 直接调 `fetch('/rpc')`**。它拿不到 cookie（跨源），且会绕过白名单。必须走 bridge。
5. ❌ **给 panel 加 `allow-same-origin`**。与 `allow-scripts` 组合等于拆掉沙箱。
6. ❌ **在 panel 里做权限判断并"以为安全"**。前端判断只是体验；真拒绝在宿主代理与服务端。
7. ❌ **插槽渲染时忽略 `when` 与 `scope`**。这会让不该看见的人看见按钮，从而点出一个 403（体验差）或更糟。
8. ❌ **插件卸载后不清理 panel 的定时器/WS**。iframe 卸载会回收，但 panel 自己开的 `WebSocket` 与 `setInterval` 在 dispose 前仍在跑；必须在 `mount` 的实现里用 `onDispose` 清理。
9. ❌ **在 `list()` 里返回可变引用**。全部 `readonly` / 冻结；否则插件能偷改别的插件的贡献。
10. ❌ **把 `ui/changed` 做成高频事件**（每次贡献变化立刻发）。必须 200ms 合并；否则"装 20 个插件"会引发 20 次全量重取。
11. ❌ **panel 加载失败时抛异常给宿主**。必须降级成占位卡片——任何插件都不该能让控制台白屏。
12. ❌ **在 `package.json` 的 `elysia.ui` 里写构建期才有的路径**（如 `src/panel.tsx`）。必须是**发布产物路径**（`dist/ui/*.js`）。

## 12. 未决事项

### 12.1 `kind: 'component'` 是否要长期保留

- **方案 A（倾向）**：保留，但默认关，只在官方插件集（`webui-console`、`webui-market`、`webui-sandbox`）用。理由：官方插件与宿主同版本发布，风险可控；iframe 的通信开销对高频交互（如日志虚拟滚动）太重。
- **方案 B**：彻底删除，所有自定义 UI 必须走 panel。安全模型最简单，但官方的大表格组件也要跨 iframe，性能与开发体验都会退。
- 触发条件：出现一次因 component 形态导致的事故，或 React 跨包版本冲突无法解决时，切 B。

### 12.2 panel 之间是否需要通信

现状：不允许。两个 panel 各自独立 iframe，只能通过宿主中转（都调 RPC，靠服务端状态同步）。

- **方案 A（倾向）**：不提供 panel ↔ panel 直连。要协作就落服务端状态（数据库/服务内存），各自订阅。理由：直连会形成隐式的强耦合，且要引入"广播给所有 iframe"的权限模型。
- **方案 B**：提供 `ctx.ui.broadcast(channel, payload)`，频道需声明。优点：轻量协作（如两个视图联动高亮）。缺点：又一套消息协议，且难以调试。
- 触发条件：出现"两个 panel 必须实时联动"的真实需求（如画布 + 属性面板）。

### 12.3 插槽清单是否需要"外部插件自定义插槽"

现状：只有 owner 能声明插槽，且 owner 是内置页面或我方插件。

- **方案 A（倾向）**：不开放。第三方插件想给别人留扩展位，就用 panel + 自己的 RPC。理由：任意插件互开插槽会形成一张难以审计的 UI 依赖网，且 `elysia doctor` 无法给出有意义的建议。
- **方案 B**：允许插件声明插槽，但必须带 `owner: '<pluginId>'` 且只允许 `list`/`keyed`（不许 `single`/`chain`）。这能支撑"第三方生态里有一套共享 UI 框架"，代价是需要在卸载时做级联清理（本页 §5.1 的规则已支持）。
