import { DatabaseService } from '@elysia-ai/database'
import {
  type Context,
  type DatabaseConfig,
  DatabaseConfigSchema,
  definePlugin,
  HOST_RUNTIME_SERVICE_KEY,
  type HostRuntimeContext,
  type PluginDefinition,
} from '@elysia-ai/kernel'

/** Canonical workspace package identifier for `@elysia-ai/plugin-database`. */
export const PLUGIN_DATABASE_PACKAGE_NAME = '@elysia-ai/plugin-database' as const

const DB_SERVICE_KEY = 'db' as const

/** Authoritative Zod v4 configuration schema for the built-in Database system plugin. */
export const Config = DatabaseConfigSchema

/** Built-in `@elysia-ai/plugin-database` system plugin mounting `DatabaseService` in P3 (`database`). */
export const databasePlugin: PluginDefinition<DatabaseConfig> = definePlugin({
  name: 'plugin-database',
  inject: ['config'] as const,
  Config: DatabaseConfigSchema,
  async apply(ctx: Context): Promise<void> {
    if (ctx.get(DB_SERVICE_KEY, true) !== undefined) return
    const hostRuntime = ctx.get(HOST_RUNTIME_SERVICE_KEY, true) as HostRuntimeContext | undefined
    await Promise.resolve(
      ctx.plugin(DatabaseService, {
        baseDir: hostRuntime?.rootDir ?? process.cwd(),
      }),
    )
  },
})

export default databasePlugin
