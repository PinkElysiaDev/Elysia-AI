# 62 · 双总线音频播放器插件（`@elysia-ai/plugin-audio`）

> **所属层**：L6 官方插件（原生音频能力）｜**npm 包**：`@elysia-ai/plugin-audio`（`plugins/plugin-audio/`）｜**暴露服务键**：`ctx.audio`｜**配套原生执行器**：`native/audio-executor/`（`elysia-audio-executor`）

---

## 一、一句话职责与通俗类比

**一句话职责**：将无窗口 C++ 原生双通道音频执行器（`elysia-audio-executor`，基于 `miniaudio` + 硬件设备直出）托管为 Elysia-AI 的标准 `ctx.audio` 服务，向上游提供**相互隔离的 `music`（音乐）与 `voice`（语音/TTS）双总线**、**语音播报自动闪避背景音乐（Auto-Ducking）**、以及 **30Hz 实时 RMS/Peak 电平流**（直供 Live2D 口型同步与控制台频谱条）。

**通俗类比**：把它想象成**直播间里的专业双推子数字调音台**：
- 左推子（`music`）接点歌台，右推子（`voice`）接 TTS 语音；
- 停掉语音绝不会把正在放的歌切掉，切歌也绝不会打断 AI 说话；
- 只要右推子开始说话，调音台自动把左推子平滑压低到 30%（闪避），说完再平滑推回 100%；
- 同时调音台每秒 30 次把音量指针（RMS/Peak）送给 Live2D 模型张嘴闭嘴。

---

## 二、包归属、服务键与依赖边界

| 维度 | 规范定义 |
|---|---|
| **npm 包与路径** | `@elysia-ai/plugin-audio`（`plugins/plugin-audio/`，L6） |
| **原生执行器路径** | `native/audio-executor/`（共享 `native/common/` 的 IPC、音频解码与 HTTP 拉流） |
| **对外服务键** | `ctx.audio`（`AudioService`） |
| **强依赖（`inject`）** | `['config'] as const`（**零数据库依赖、零平台适配器依赖**，可被任意插件复用） |
| **可选软探测** | `ctx.get('webui', true)`（注册音量/设备切换 RPC 与电平监控主题） |
| **数据库表** | **0 张表**（音频设备偏好、音量与闪避参数全部保存在 `elysia.config.json`） |

---

## 三、核心机制：执行器 IPC、双总线闪避与电平分发

### 3.1 执行器进程管理与 WS JSON-RPC 2.0 协议

- **进程角色**：`elysia-audio-executor` 为无窗口后台进程，仅监听 `127.0.0.1:<port>`（默认 `19277`）；
- **鉴权**：握手请求头优先 `Authorization: Bearer <token>`（来自 `${secret:audio.executor_token}` 或运行期自动生成的一次性随机令牌），令牌不匹配直接拒绝握手；
- **启动与附着双模式**：
  - `managed`（默认）：启动时先探测端口，未监听则 `spawn` 本地二进制并每 300ms 探活（15s 超时）；进程崩溃时按指数退避（5s → 10s → … → 60s）拉起；
  - `attach`：连接用户手动启动的外部执行器，仅重连不拉起进程；
- **握手与心跳**：建立连接后首包必调 `system.hello` 校验 `protocolVersion === 1` 与 `role === 'audio-executor'`；运行期每 30s 调 `system.ping`，连续失败 2 次判定断连并触发重连。

### 3.2 执行器 RPC 方法与通知契约

| 方向 | Method | 核心参数 / 载荷 | 说明 |
|---|---|---|---|
| **请求 → 执行器** | `player.play` | `{ channel: 'music' \| 'voice', url?, audioBase64?, format?, title?, volume?, device?, headers?, positionMs? }` | 在指定总线播放；`url` 仅允许 `http(s)://` 或受控白名单 `file://`；兼容原生编码 `tts` 别名映射至 `voice` |
| **请求 → 执行器** | `player.stop` / `pause` / `resume` | `{ channel }` | 仅影响单条总线，互不干扰 |
| **请求 → 执行器** | `player.seek` | `{ channel, positionMs }` | 原地进度跳转 |
| **请求 → 执行器** | `player.volume` | `{ channel, volume }` | 0–100 音量控制（支持闪避目标音量平滑插值） |
| **请求 → 执行器** | `player.status` / `player.devices` | 无 | 读取双总线状态（含 `positionMs` / `durationMs`）与本机 WASAPI / CoreAudio / PulseAudio 设备列表 |
| **通知 ← 执行器** | `player.ended` | `{ channel, url, reason: 'completed' \| 'stopped' \| 'error', error? }` | 单段播放结束，驱动点歌台切下一首或 TTS 播下一句 |
| **通知 ← 执行器** | `player.levels` | `{ music: { rms, peak }, voice: { rms, peak } }` | 约 **30Hz** 实时电平（`0..1`），进程内经 `subscribeLevels` 纯内存扇出；向 WebUI 推送时统一使用 `ctx.webui.broadcastVolatile('audio.levels', frame)`（不分配 `seq`、不进 `EventSeqRingBuffer`、客户端背压自动 Drop-Oldest） |
| **通知 ← 执行器** | `player.progress` | `{ channel, positionMs, durationMs? }` | 约 **1Hz** 进度更新，供控制台进度条与歌词同步 |

### 3.3 自动语音闪避（Auto-Ducking）状态机

```mermaid
stateDiagram-v2
  [*] --> Normal: music = userMusicVolume
  Normal --> Ducked: voice 总线开始播放\n(平滑降至 userMusicVolume * duckRatio)
  Ducked --> Ducked: voice 队列连续播放下一句\n(保持压低，取消恢复计时器)
  Ducked --> Normal: voice 结束且静音超过 releaseDelayMs (默认 350ms)\n(平滑恢复至 userMusicVolume)
```

- 在闪避期间若用户在控制台手动调整音乐主音量，`ctx.audio` 记录新的 `userMusicVolume` 并按当前 `duckRatio` 等比调整实际输出音量，避免闪避结束后跳回旧音量。

---

## 四、核心 API 与配置 Schema

```ts
import { z } from 'zod'
import { Context, Service, type Disposable } from '@elysia-ai/kernel'

export const AudioChannel = {
  MUSIC: 'music',
  VOICE: 'voice',
} as const

export type AudioChannel = (typeof AudioChannel)[keyof typeof AudioChannel]

export const AudioPluginConfig = z.object({
  mode: z.enum(['managed', 'attach']).default('managed'),
  executablePath: z.string().default(''),
  port: z.number().int().min(1024).max(65535).default(19277),
  token: z.string().optional().meta({ secret: true }),
  deviceId: z.string().default(''),
  musicVolume: z.number().int().min(0).max(100).default(70),
  voiceVolume: z.number().int().min(0).max(100).default(100),
  ducking: z
    .object({
      enabled: z.boolean().default(true),
      ratio: z.number().min(0.05).max(1).default(0.3),
      releaseDelayMs: z.number().int().min(0).max(3000).default(350),
    })
    .prefault({}),
})

export type AudioPluginConfig = z.infer<typeof AudioPluginConfig>

export interface AudioPlayRequest {
  readonly channel: AudioChannel
  readonly url?: string
  readonly audioBase64?: string
  readonly format?: 'mp3' | 'wav' | 'ogg' | 'flac' | 'pcm'
  readonly title?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly positionMs?: number
}

export interface AudioChannelState {
  readonly channel: AudioChannel
  readonly playing: boolean
  readonly paused: boolean
  readonly title: string
  readonly url: string
  readonly volume: number
  readonly positionMs: number
  readonly durationMs: number
}

export interface AudioLevelsFrame {
  readonly music: { readonly rms: number; readonly peak: number }
  readonly voice: { readonly rms: number; readonly peak: number }
  readonly ts: number
}

export interface AudioEndedEvent {
  readonly channel: AudioChannel
  readonly url: string
  readonly reason: 'completed' | 'stopped' | 'error'
  readonly error?: string
}

export interface AudioDeviceInfo {
  readonly id: string
  readonly name: string
  readonly isDefault: boolean
}

export interface AudioServiceApi {
  readonly connected: boolean
  play(req: AudioPlayRequest): Promise<void>
  stop(channel: AudioChannel): Promise<void>
  pause(channel: AudioChannel): Promise<void>
  resume(channel: AudioChannel): Promise<void>
  seek(channel: AudioChannel, positionMs: number): Promise<void>
  setVolume(channel: AudioChannel, volume: number): Promise<void>
  setDevice(deviceId: string): Promise<void>
  listDevices(): Promise<readonly AudioDeviceInfo[]>
  getState(): Readonly<Record<AudioChannel, AudioChannelState>>
  /** 订阅 30Hz 实时电平（纯内存直推，自动绑定调用方清理） */
  subscribeLevels(listener: (frame: AudioLevelsFrame) => void): Disposable
}

declare module '@elysia-ai/kernel' {
  interface Context {
    audio: AudioServiceApi
  }
  interface Events {
    'audio/ended'(event: AudioEndedEvent): void
    'audio/progress'(event: { readonly channel: AudioChannel; readonly positionMs: number; readonly durationMs: number }): void
    'audio/executor-state'(event: { readonly state: 'stopped' | 'starting' | 'online' | 'reconnecting' | 'error'; readonly message?: string }): void
  }
}

export class AudioService extends Service implements AudioServiceApi {
  static readonly provide = 'audio' as const
  static readonly inject = ['config'] as const
  static readonly Config = AudioPluginConfig

  #config: AudioPluginConfig
  #connected = false

  constructor(ctx: Context, config: AudioPluginConfig) {
    super(ctx, AudioService.provide)
    this.#config = config
  }

  get connected(): boolean {
    return this.#connected
  }

  async [Service.init](): Promise<void> {
    this.ctx.logger('plugin-audio').info('audio plugin ready on port %d', this.#config.port)
  }

  async play(_req: AudioPlayRequest): Promise<void> {}
  async stop(_channel: AudioChannel): Promise<void> {}
  async pause(_channel: AudioChannel): Promise<void> {}
  async resume(_channel: AudioChannel): Promise<void> {}
  async seek(_channel: AudioChannel, _positionMs: number): Promise<void> {}
  async setVolume(_channel: AudioChannel, _volume: number): Promise<void> {}
  async setDevice(_deviceId: string): Promise<void> {}
  async listDevices(): Promise<readonly AudioDeviceInfo[]> {
    return []
  }

  getState(): Readonly<Record<AudioChannel, AudioChannelState>> {
    return {
      music: { channel: 'music', playing: false, paused: false, title: '', url: '', volume: this.#config.musicVolume, positionMs: 0, durationMs: 0 },
      voice: { channel: 'voice', playing: false, paused: false, title: '', url: '', volume: this.#config.voiceVolume, positionMs: 0, durationMs: 0 },
    }
  }

  subscribeLevels(_listener: (frame: AudioLevelsFrame) => void): Disposable {
    return () => {}
  }
}
```

---

## 五、生命周期、容错与安全边界

1. **进程隔离与优雅关机**：插件卸载或进程退出时，`ctx.effect` 先向执行器发送 `system.shutdown`（最多等待 2s），超时则强杀子进程并清空所有在途 RPC Promise；
2. **断线重同步**：执行器异常崩溃后，插件广播 `audio/executor-state`（`error` / `reconnecting`），并将双总线状态重置为未播放；上游 `plugin-jukebox` 收到重连成功事件后可将中断曲目优雅恢复或切至下一首；
3. **路径与 URL 防护**：`player.play` 传入 `file://` 时严格校验目标文件位于受信任数据目录（如 `data/cache/tts/` 或白名单本地曲库目录），拒绝路径穿越与任意系统文件读取；
4. **30Hz 高频帧隔离**：电平流在进程内通过 `subscribeLevels` 纯内存扇出（直供 `plugin-live2d` 驱动口型同步）；向 WebUI 控制台推送实时频谱时，强制使用 [441-control-plane-and-rpc.md](../40-modules/webui/441-control-plane-and-rpc.md) 提供的易失高频通道 **`ctx.webui.broadcastVolatile('audio.levels', frame)`**——不分配全局单调 `seq`、不写入 `EventSeqRingBuffer`、在慢消费端出现背压时自动 Drop-Oldest，绝不冲刷 `config.patch` / `agent.stream` / `approval.update` 等可靠控制面增量事件。

---

## 六、关键验收场景

1. **双总线互不干扰**：音乐播放中触发语音播报，音乐平滑闪避至 30%，语音完毕 350ms 后平滑恢复 100%；期间调用 `stop('voice')` 不中断音乐；
2. **执行器崩溃自愈**：强杀 `elysia-audio-executor` 进程后 5 秒内自动拉起并重连成功，不导致主进程崩溃或事件监听泄漏；
3. **跨平台构建基线**：Windows（WASAPI）、macOS（CoreAudio）、Linux（PulseAudio/ALSA）共享同一套 `miniaudio` 后端与 JSON-RPC 契约。
