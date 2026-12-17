import {
  type Context,
  definePlugin,
  HOST_RUNTIME_SERVICE_KEY,
  type HostRuntimeContext,
  type KernelPlugin,
  type PluginDefinition,
  type RuntimeConfig,
  RuntimeConfigSchema,
} from '@elysia-ai/kernel'
import { ProtocolService } from '@elysia-ai/protocol'
import {
  CommandServiceImpl,
  FilterServiceImpl,
  I18nServiceImpl,
  IdentityServiceImpl,
  PermissionServiceImpl,
  RuntimeServiceImpl,
  SchedulerServiceImpl,
} from '@elysia-ai/runtime'

/** Canonical workspace package identifier for `@elysia-ai/plugin-runtime`. */
export const PLUGIN_RUNTIME_PACKAGE_NAME = '@elysia-ai/plugin-runtime' as const

const PROTOCOL_SERVICE_KEY = 'protocol' as const
const RUNTIME_SERVICE_KEY = 'runtime' as const

/** Authoritative Zod v4 configuration schema for the built-in Runtime system plugin. */
export const Config = RuntimeConfigSchema

/** Built-in `@elysia-ai/plugin-runtime` system plugin mounting Protocol & Runtime services. */
export const runtimePlugin: PluginDefinition<RuntimeConfig> = definePlugin({
  name: 'plugin-runtime',
  inject: ['config', 'db'] as const,
  Config: RuntimeConfigSchema,
  async apply(ctx: Context): Promise<void> {
    if (
      ctx.get(PROTOCOL_SERVICE_KEY, true) !== undefined &&
      ctx.get(RUNTIME_SERVICE_KEY, true) !== undefined
    ) {
      return
    }
    const hostRuntime = ctx.get(HOST_RUNTIME_SERVICE_KEY, true) as HostRuntimeContext | undefined
    const serviceChain: readonly {
      readonly key: string
      readonly plugin: KernelPlugin<Record<string, unknown>>
      readonly config?: Record<string, unknown>
    }[] = [
      { key: 'protocol', plugin: ProtocolService as KernelPlugin<Record<string, unknown>> },
      { key: 'identity', plugin: IdentityServiceImpl as KernelPlugin<Record<string, unknown>> },
      { key: 'i18n', plugin: I18nServiceImpl as KernelPlugin<Record<string, unknown>> },
      { key: 'filters', plugin: FilterServiceImpl as KernelPlugin<Record<string, unknown>> },
      {
        key: 'permissions',
        plugin: PermissionServiceImpl as KernelPlugin<Record<string, unknown>>,
      },
      {
        key: 'runtime',
        plugin: RuntimeServiceImpl as KernelPlugin<Record<string, unknown>>,
        config: hostRuntime !== undefined ? { redactor: hostRuntime.redactor } : undefined,
      },
      { key: 'commands', plugin: CommandServiceImpl as KernelPlugin<Record<string, unknown>> },
      { key: 'scheduler', plugin: SchedulerServiceImpl as KernelPlugin<Record<string, unknown>> },
    ]
    for (const item of serviceChain) {
      if (ctx.get(item.key, true) !== undefined) continue
      await Promise.resolve(ctx.plugin(item.plugin, item.config ?? {}))
    }
  },
  onConfigUpdate(): void {
    // L0 runtime fields (prefixes, nicknames, outbound, filters, etc.) hot-read ctx.config.
  },
})

export default runtimePlugin
