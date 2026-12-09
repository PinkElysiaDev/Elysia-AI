# 63 · Live2D 模型渲染与互动插件（`@elysia-ai/plugin-live2d`）

> **所属层**：L6 官方插件（桌面虚拟形象）｜**npm 包**：`@elysia-ai/plugin-live2d`（`plugins/plugin-live2d/`）｜**暴露服务键**：`ctx.live2d`｜**配套原生执行器**：`native/live2d-executor/`（`elysia-live2d-executor`）

---

## 一、一句话职责与通俗类比

**一句话职责**：托管 C++20 Live2D 原生执行器进程（`elysia-live2d-executor`：Windows 已落地 **DirectComposition / D3D11 无边框透明置顶窗口壳**，提供 **`--headless` 诚实无头模式**，支持本地构建期可选 **`-DCUBISM_SDK_PATH`** 注入 Cubism Native SDK，仓库零专有 SDK 提交），将模型加载、不可信模型资源防逃逸校验、表情/动作/换装控制、舞台物理参数、窗口透明置顶/点击穿透与拖窗写回以及 **音频驱动口型同步（Lip-Sync）** 封装为可热插拔的 `ctx.live2d` 服务，并按需向 `ctx.commands` 和 `ctx.agent` 暴露标准动作/表情工具。

**通俗类比**：把它想象成**虚拟主播的“人偶操纵师 + 舞台灯光师”**：
- `native/live2d-executor` 是**舞台上的提线人偶和渲染幕布**——只管把每一帧漂亮地画在透明窗口上给 OBS 捕获，不操心业务规则；
- `@elysia-ai/plugin-live2d` 是**后台提线师**——检查新导入的模型包安不安全、听到语音音量就实时牵动嘴唇开合、收到 AI 大脑发来的“开心/脸红/挥手”指令就立刻切换对应表情与动作。

---

## 二、包归属、服务键与依赖边界

| 维度 | 规范定义 |
|---|---|
| **npm 包与路径** | `@elysia-ai/plugin-live2d`（`plugins/plugin-live2d/`，L6） |
| **原生执行器路径** | `native/live2d-executor/`（Windows 内置 DirectComposition/D3D11 无边框透明窗口壳 + 跨平台 `--headless` 诚实无头桩后端；可选通过本地构建参数 `-DCUBISM_SDK_PATH` 或环境变量 `CUBISM_SDK_PATH` 启用 Cubism Native SDK，**严禁将任何专有 SDK 源码或二进制入库**） |
| **对外服务键** | `ctx.live2d`（`Live2dService`） |
| **强依赖（`inject`）** | `['config'] as const`（独立可用，不绑死 B 站或 LLM） |
| **可选软探测（子插件隔离）** | `audio`（订阅 30Hz `voice` 电平驱动口型同步）、`commands`（注册 `/表情`、`/动作`、`/换装` 管理员指令）、`agent`（注册 `live2d.*` Agent 表达工具）、`webui`（挂载模型/舞台/窗口控制 RPC 与预览 Slot） |
| **数据库表** | **0 张表**（模型目录、当前模型路径、表情映射 `emotionMap`、舞台与窗口参数统一存于 `elysia.config.json`） |

---

## 三、核心机制：执行器协议、模型安全校验与音频口型联动

### 3.1 执行器 RPC 方法与双向防回声同步

执行器监听 `127.0.0.1:19276`（WS JSON-RPC 2.0 + Bearer 令牌；托管模式经子进程环境变量 **`ELYSIA_LIVE2D_TOKEN`** 传递令牌而非命令行参数，同时检测目标端口防陌生进程劫持并支持 `--models-dir` / `--bg-dir` / `--headless`），全部触碰图形设备与模型的 RPC 由 IPC 线程投递到主渲染线程执行（单次超时 5s）：

| 类别 | Method | 参数与语义 |
|---|---|---|
| **模型控制** | `live2d.load` / `live2d.status` / `live2d.list` | 加载白名单目录下的 `.model3.json`，返回 `{ ok, live2d, diagnostics[] }` |
| **扩展资源** | `live2d.loadExtra` | 注入 `model3.json` 未显式声明的额外表情/动作 JSON（相对模型目录安全解析） |
| **形象表达** | `live2d.expression` / `live2d.resetExpression` / `live2d.motion` | 切换表情（含换装表情）与播放动作（`name` 优先，兼容 `group/index`） |
| **实时口型** | `live2d.lipSync` | 轻量单向通知 `{ mouthOpenY: 0..1 }`，由插件订阅 `ctx.audio.subscribeLevels` 经平滑滤波后下发 |
| **舞台与窗口** | `live2d.transform` / `live2d.setStage` / `window.apply` / `live2d.lock` | 缩放位移、风力/重力/物理速率/背景模式、透明/置顶/点击穿透与锁定 |
| **字幕与环境** | `display.show` / `live2d.setEnv` | 在模型窗口叠加轻量字幕，注入 `webuiUrl` 与舞台背景图白名单目录 `data/live2d_bg/` |
| **回传通知** | `live2d.stageChanged` / `window.moved` / `executor.error` | 用户拖动窗口或编辑悬浮面板时回传插件，插件以 L0 静默写回配置且**禁止再下发回执行器**防回声 |

### 3.2 不可信第三方模型资源安全校验

第三方 Live2D 模型包往往存在路径穿越、恶意巨型纹理或畸形 JSON，插件与执行器联合实施纵深校验：

1. **路径防逃逸**：所有模型主路径必须位于配置的 `modelsDir`（默认 `data/models/`）内；`model3.json` 内所有引用文件拒绝 `..`、UNC/盘符绝对路径，经 `realpath` 解析后必须严格落在模型根目录内（防软链接逃逸）；
2. **硬资源上限**：`model3.json <= 1 MiB`、`.moc3 <= 128 MiB`、纹理数量 `<= 16`、单张纹理 `<= 64 MiB` 且单边 `<= 8192px`、总像素 `<= 6400 万`、动作 `<= 256`、表情 `<= 128`、目录扫描深度 `<= 16`；
3. **两级错误分级**：
   - **致命错误**（清单/`.moc3`/主纹理损坏或越界）：拒绝加载并返回结构化错误；
   - **可容忍诊断**（个别动作/表情/HitArea 缺失）：允许模型正常渲染，并在 `diagnostics[]` 中回报给 WebUI 展示修复提示。

### 3.3 当前真实渲染实现与跨平台能力矩阵

`native/live2d-executor` 坚持**诚实能力声明**——`system.hello` 按实际编译与启动模式如实返回 `backend` 与 `features[]`，绝不虚标未实现的图形管线：

| 平台 / 模式 | 当前真实实现状态 | 窗口与渲染行为 | `system.hello` 能力回报 |
|---|---|---|---|
| **Windows（默认桌面模式）** | **已落地**（`win32_d3d11_render_backend.cpp`） | Win32 + `WS_EX_NOREDIRECTIONBITMAP` + **DirectComposition / D3D11** 无边框透明置顶窗口壳，支持透明/纯色预乘清屏帧、置顶、点击穿透（`WS_EX_TRANSPARENT`）、实时 FPS 测量及用户拖窗 `window.moved` 双向回传 | `backend: "d3d11-win32"`，`features: ["transparent", "always-on-top", "click-through", "position", "lip-sync", "stage", "subtitle"]` |
| **Windows + `-DCUBISM_SDK_PATH`** | **构建期可选钩子**（仓库零专有 SDK 提交） | 本地提供 Live2D Cubism Native SDK（含 `Core/include` 与 `Framework/src`）时以 `ELYSIA_HAS_CUBISM_SDK=1` 接入 Cubism 渲染调用点；未提供 SDK 时窗口壳与全部 RPC/校验/口型状态机照常运行 | `backend: "d3d11-cubism"`，额外追加 `"cubism-sdk"` 能力标识 |
| **`--headless` 模式 / macOS & Linux** | **已落地诚实无头桩**（`stub_render_backend.cpp`） | 无窗口无头运行，完整执行 `.model3.json` 安全防逃逸校验、表情/动作/舞台/口型状态机与全部 WS JSON-RPC 2.0 协议（用于无桌面服务器、CI 与 E2E 测试）；macOS Metal / Linux OpenGL 3.3 桌面窗口作为后续跨端扩展预留 | `backend: "stub-headless"`，`features: ["headless-stub"]`（前端据此诚实展示无头模式提示，不伪装 GPU 渲染） |

---

## 四、核心 API、配置 Schema 与 Agent 工具注册

```ts
import { z } from 'zod'
import { Context, Service, definePlugin } from '@elysia-ai/kernel'

export const Live2dStageConfig = z.object({
  windX: z.number().default(0),
  windY: z.number().default(0),
  gravityX: z.number().default(0),
  gravityY: z.number().default(-1),
  physicsSpeed: z.number().min(0.1).max(3).default(1),
  bgMode: z.enum(['transparent', 'color', 'image']).default('transparent'),
  bgColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#000000'),
  bgAlpha: z.number().min(0).max(1).default(0),
  bgImage: z.string().default(''),
  fpsOverlay: z.boolean().default(false),
})

export const Live2dPluginConfig = z.object({
  mode: z.enum(['managed', 'attach']).default('managed'),
  executablePath: z.string().default(''),
  port: z.number().int().min(1024).max(65535).default(19276),
  token: z.string().optional().meta({ secret: true }),
  modelsDir: z.string().default('data/models'),
  activeModelPath: z.string().default(''),
  lipSyncEnabled: z.boolean().default(true),
  lipSyncGain: z.number().min(0.2).max(4).default(1.8),
  /** 语义情绪 → 模型表情/动作映射表（供 Agent 与即时规则复用） */
  emotionMap: z.record(
    z.string(),
    z.object({
      expression: z.string().optional(),
      motion: z.string().optional(),
    }),
  ).prefault({}),
  stage: Live2dStageConfig.prefault({}),
  window: z
    .object({
      width: z.number().int().min(200).max(3840).default(720),
      height: z.number().int().min(200).max(2160).default(960),
      transparent: z.boolean().default(true),
      alwaysOnTop: z.boolean().default(true),
      locked: z.boolean().default(false),
    })
    .prefault({}),
})

export type Live2dPluginConfig = z.infer<typeof Live2dPluginConfig>

export interface Live2dModelSnapshot {
  readonly loaded: boolean
  readonly path: string
  readonly expressions: readonly string[]
  readonly motions: readonly string[]
  readonly currentExpression: string | null
  readonly fps: number
  readonly features: readonly string[]
  readonly diagnostics: readonly string[]
}

export interface Live2dServiceApi {
  readonly connected: boolean
  getStatus(): Live2dModelSnapshot
  loadModel(relativePath: string): Promise<{ readonly ok: boolean; readonly diagnostics: readonly string[]; readonly error?: string }>
  reloadModel(): Promise<void>
  setExpression(name: string): Promise<void>
  resetExpression(): Promise<void>
  playMotion(name: string): Promise<void>
  applyEmotion(emotionKey: string): Promise<void>
  switchCostume(expressionName: string): Promise<void>
  showDisplay(payload: { readonly text: string; readonly style?: string; readonly emotion?: string; readonly durationMs?: number }): Promise<void>
  setLocked(locked: boolean): Promise<void>
  applyStage(patch: Partial<z.infer<typeof Live2dStageConfig>>): Promise<void>
}

declare module '@elysia-ai/kernel' {
  interface Context {
    live2d: Live2dServiceApi
  }
}

/** 可选子插件：仅当 ctx.agent 上线时自动挂载 Live2D 表达工具，严格对齐 433 ToolEntry 契约 */
const Live2dAgentToolsAddon = definePlugin({
  name: 'plugin-live2d:agent-tools',
  inject: ['live2d', 'agent'] as const,
  apply(ctx: Context) {
    ctx.agent.registerTool({
      name: 'live2d.express',
      description: '控制虚拟主播 Live2D 形象的表情或播放指定动作',
      inputSchema: z.object({
        emotion: z.string().optional(),
        expression: z.string().optional(),
        motion: z.string().optional(),
      }),
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
      riskLevel: 'low',
      requiredCapabilities: ['live2d:express'],
      needsApproval: 'never',
      execute: async (args) => {
        if (args.emotion) await ctx.live2d.applyEmotion(args.emotion)
        if (args.expression) await ctx.live2d.setExpression(args.expression)
        if (args.motion) await ctx.live2d.playMotion(args.motion)
        return {
          ok: true,
          content: [{ type: 'text', text: '已更新 Live2D 表情/动作' }],
        }
      },
    })
  },
})

export class Live2dService extends Service implements Live2dServiceApi {
  static readonly provide = 'live2d' as const
  static readonly inject = ['config'] as const
  static readonly Config = Live2dPluginConfig

  #config: Live2dPluginConfig
  #connected = false

  constructor(ctx: Context, config: Live2dPluginConfig) {
    super(ctx, Live2dService.provide)
    this.#config = config
  }

  get connected(): boolean {
    return this.#connected
  }

  async [Service.init](): Promise<void> {
    this.ctx.plugin(Live2dAgentToolsAddon)
    // 可选挂接 audio 口型同步子插件：audio 上线自动订阅，audio 卸载自动清理
    const audio = this.ctx.get('audio', true)
    if (audio && this.#config.lipSyncEnabled) {
      this.ctx.effect(() => audio.subscribeLevels(() => {}), 'live2d:lip-sync')
    }
  }

  getStatus(): Live2dModelSnapshot {
    return {
      loaded: false,
      path: this.#config.activeModelPath,
      expressions: [],
      motions: [],
      currentExpression: null,
      fps: 0,
      features: [],
      diagnostics: [],
    }
  }

  async loadModel(_relativePath: string): Promise<{ readonly ok: boolean; readonly diagnostics: readonly string[]; readonly error?: string }> {
    return { ok: false, diagnostics: [], error: 'executor-offline' }
  }

  async reloadModel(): Promise<void> {}
  async setExpression(_name: string): Promise<void> {}
  async resetExpression(): Promise<void> {}
  async playMotion(_name: string): Promise<void> {}
  async applyEmotion(_emotionKey: string): Promise<void> {}
  async switchCostume(_expressionName: string): Promise<void> {}
  async showDisplay(_payload: { readonly text: string; readonly style?: string; readonly emotion?: string; readonly durationMs?: number }): Promise<void> {}
  async setLocked(_locked: boolean): Promise<void> {}
  async applyStage(_patch: Partial<z.infer<typeof Live2dStageConfig>>): Promise<void> {}
}
```

---

## 五、重同步与验收场景

1. **执行器重启全量重同步**：执行器断开重连后，插件按固定顺序下发 `live2d.setEnv` → `live2d.load` → `live2d.loadExtra` → `live2d.transform` → `live2d.setStage` → `window.apply`，确保画面瞬时恢复；
2. **模型目录逃逸拦截**：构造包含 `../../etc/passwd` 或符号链接指向目录外的 `.model3.json`，`loadModel` 必须直接拒绝并记安全告警；
3. **可选依赖解耦验收**：不启用 `plugin-audio` 和 `agent` 时，`plugin-live2d` 独立启动渲染并接受 WebUI 表情/动作调试；动态启用 `plugin-audio` 后自动开始口型同步，停用 `plugin-audio` 后零报错退回静音闭嘴态。
