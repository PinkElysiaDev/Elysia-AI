import {
  type Context,
  definePlugin,
  HOST_RUNTIME_SERVICE_KEY,
  type HostRuntimeContext,
  type KernelPlugin,
  type PluginDefinition,
  type WebuiConfig,
  WebuiConfigSchema,
} from '@elysia-ai/kernel'
import { WebuiServiceImpl, type WebuiServiceOptions } from '@elysia-ai/webui'

/** Canonical workspace package identifier for `@elysia-ai/plugin-webui`. */
export const PLUGIN_WEBUI_PACKAGE_NAME = '@elysia-ai/plugin-webui' as const

const WEBUI_SERVICE_KEY = 'webui' as const

/** Authoritative Zod v4 configuration schema for the built-in WebUI system plugin. */
export const Config = WebuiConfigSchema

/** Built-in `@elysia-ai/plugin-webui` system plugin mounting `WebuiServiceImpl` in P2 (`control-plane`). */
export const webuiPlugin: PluginDefinition<WebuiConfig> = definePlugin({
  name: 'plugin-webui',
  inject: ['config'] as const,
  Config: WebuiConfigSchema,
  async apply(ctx: Context, config: WebuiConfig): Promise<void> {
    if (ctx.get(WEBUI_SERVICE_KEY, true) !== undefined) return
    const hostRuntime = ctx.get(HOST_RUNTIME_SERVICE_KEY, true) as HostRuntimeContext | undefined
    const shouldStart = hostRuntime?.isWebuiForced ?? config.enabled
    if (!shouldStart) return

    const serviceOptions: WebuiServiceOptions = {
      rootDir: hostRuntime?.rootDir ?? process.cwd(),
      host: hostRuntime?.webuiHostOverride ?? config.host,
      port: hostRuntime?.webuiPortOverride ?? config.port,
      shouldStartServer: true,
      clientDistDir: hostRuntime?.webuiClientDistDir,
      logBuffer: hostRuntime?.logBuffer,
      redactor: hostRuntime?.redactor,
      onRequestL2Restart: hostRuntime?.onRequestL2Restart,
    }
    await Promise.resolve(
      ctx.plugin(WebuiServiceImpl as KernelPlugin<WebuiServiceOptions>, serviceOptions),
    )
  },
  onConfigUpdate(): void {
    // L0 WebUI fields (auth, allowedOrigins, trustedProxies, maxUploadBytes) hot-read ctx.config.
  },
})

export default webuiPlugin
