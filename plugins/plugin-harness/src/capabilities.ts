import type { Context, Disposable } from '@elysia-ai/kernel'
import { DefaultTier, type PermissionService } from '@elysia-ai/runtime'

/** Capability ID required to read, search, or list files in the host workspace. */
export const HARNESS_FS_READ_CAPABILITY = 'harness:fs.read' as const

/** Capability ID required to write, edit, patch, or delete files in the host workspace. */
export const HARNESS_FS_WRITE_CAPABILITY = 'harness:fs.write' as const

/** Capability ID required to execute shell commands and manage background jobs. */
export const HARNESS_SHELL_EXEC_CAPABILITY = 'harness:shell.exec' as const

/** Capability ID required for interactive planning, todo checklist, and user question tools. */
export const HARNESS_INTERACTION_CAPABILITY = 'harness:interaction' as const

/** Capability ID required to perform outbound web searches. */
export const HARNESS_WEB_SEARCH_CAPABILITY = 'harness:web.search' as const

const PERMISSIONS_SERVICE_KEY = 'permissions' as const
const INTERNAL_SERVICE_EVENT = 'internal/service' as const

function registerAllOnService(permissions: PermissionService): readonly Disposable[] {
  return [
    permissions.registerCapability({
      id: HARNESS_FS_READ_CAPABILITY,
      description: 'Read, inspect, and search files within configured workspace boundaries',
      defaultTier: DefaultTier.ADMIN,
    }),
    permissions.registerCapability({
      id: HARNESS_FS_WRITE_CAPABILITY,
      description: 'Create, overwrite, edit, patch, and delete files in the workspace',
      defaultTier: DefaultTier.ADMIN,
    }),
    permissions.registerCapability({
      id: HARNESS_SHELL_EXEC_CAPABILITY,
      description: 'Execute local shell commands and control background processes',
      defaultTier: DefaultTier.ADMIN,
    }),
    permissions.registerCapability({
      id: HARNESS_INTERACTION_CAPABILITY,
      description: 'Update session checklists, switch plan mode, and ask clarifying questions',
      defaultTier: DefaultTier.MEMBER,
    }),
    permissions.registerCapability({
      id: HARNESS_WEB_SEARCH_CAPABILITY,
      description: 'Perform outbound web search queries via configured search backends',
      defaultTier: DefaultTier.MEMBER,
    }),
  ]
}

/**
 * Register all five harness capability IDs on `ctx.permissions` when available,
 * and re-bind automatically if the `permissions` service mounts later via `internal/service`.
 *
 * @param ctx - Active plugin context.
 * @returns Disposable releasing all registered capabilities and service listener.
 */
export function registerHarnessCapabilities(ctx: Context): Disposable {
  let boundService: PermissionService | undefined
  let activeDisposers: readonly Disposable[] = []

  const releaseCurrent = (): void => {
    for (const dispose of activeDisposers) {
      dispose()
    }
    activeDisposers = []
    boundService = undefined
  }

  const bindIfAvailable = (candidate: PermissionService | undefined): void => {
    if (candidate === undefined || candidate === boundService) return
    releaseCurrent()
    boundService = candidate
    activeDisposers = registerAllOnService(candidate)
  }

  const initialPermissions = ctx.get(PERMISSIONS_SERVICE_KEY, true) as PermissionService | undefined
  bindIfAvailable(initialPermissions)

  const offService = ctx.on(INTERNAL_SERVICE_EVENT, (serviceName: string, value: unknown) => {
    if (serviceName !== PERMISSIONS_SERVICE_KEY) return
    if (value === undefined || value === null) {
      releaseCurrent()
      return
    }
    bindIfAvailable(value as PermissionService)
  })

  return () => {
    offService()
    releaseCurrent()
  }
}
