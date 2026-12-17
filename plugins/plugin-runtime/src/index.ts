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
const WEBUI_SERVICE_KEY = 'webui' as const

interface OptionalWebuiNavRegistrar {
  registerNavPage?(page: {
    readonly id: string
    readonly pluginId: string
    readonly title: string
    readonly icon?: string
    readonly order?: number
    readonly section?: 'workspace' | 'extensions'
    readonly builtinRoute?: string
  }): () => void
}

/**
 * Register the default Runtime control-plane sidebar pages (`filters`, `permissions`, `channels`)
 * onto `ctx.webui` when active, auto-disposing on plugin/context teardown.
 *
 * @param ctx - Active Cordis context hosting the Runtime subsystem.
 */
export function registerRuntimeNavPages(ctx: Context): void {
  const webui = ctx.get(WEBUI_SERVICE_KEY, true) as OptionalWebuiNavRegistrar | undefined
  if (typeof webui?.registerNavPage !== 'function') return
  const pages = [
    {
      id: 'filters',
      pluginId: PLUGIN_RUNTIME_PACKAGE_NAME,
      title: '过滤器规则',
      icon: 'filter',
      order: 10,
      section: 'workspace' as const,
      builtinRoute: 'filters',
    },
    {
      id: 'permissions',
      pluginId: PLUGIN_RUNTIME_PACKAGE_NAME,
      title: '权限矩阵',
      icon: 'shield',
      order: 20,
      section: 'workspace' as const,
      builtinRoute: 'permissions',
    },
    {
      id: 'channels',
      pluginId: PLUGIN_RUNTIME_PACKAGE_NAME,
      title: '频道与路由',
      icon: 'network',
      order: 30,
      section: 'workspace' as const,
      builtinRoute: 'channels',
    },
  ]
  const disposables = pages.map((page) => webui.registerNavPage?.(page))
  ctx.effect(
    () => () => {
      for (const dispose of disposables) {
        dispose?.()
      }
    },
    'plugin-runtime:webui-nav-pages',
  )
}

/** Authoritative Zod v4 configuration schema for the built-in Runtime system plugin. */
export const Config = RuntimeConfigSchema

/** Built-in `@elysia-ai/plugin-runtime` system plugin mounting Protocol & Runtime services. */
export const runtimePlugin: PluginDefinition<RuntimeConfig> = definePlugin({
  name: 'plugin-runtime',
  inject: ['config', 'db'] as const,
  Config: RuntimeConfigSchema,
  async apply(ctx: Context): Promise<void> {
    registerRuntimeNavPages(ctx)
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
