import type { Context, Disposable } from '@elysia-ai/kernel'
import { DefaultTier, type PermissionService } from '@elysia-ai/runtime'
import { bindOptionalService, disposeAll } from './tool-helpers.ts'

/** Capability ID required to create, inspect, update, pause, or delete autonomous schedules. */
export const SUPER_AGENT_SCHEDULE_CAPABILITY = 'super-agent:schedule' as const

/** Capability ID required to create, inspect, and update long-horizon autonomous goals. */
export const SUPER_AGENT_GOAL_CAPABILITY = 'super-agent:goal' as const

/** Capability ID required to inspect, create, message, and interrupt sibling Agent sessions. */
export const SUPER_AGENT_SESSION_CAPABILITY = 'super-agent:session' as const

/** Capability ID required for read-only inspection of host runtime, logs, and masked configs. */
export const SUPER_AGENT_HOST_READ_CAPABILITY = 'super-agent:host.read' as const

/** Capability ID required for approval-gated host configuration, plugin, and filter mutations. */
export const SUPER_AGENT_HOST_WRITE_CAPABILITY = 'super-agent:host.write' as const

const PERMISSIONS_SERVICE_KEY = 'permissions' as const

const SUPER_AGENT_CAPABILITY_SPECS = Object.freeze([
  {
    id: SUPER_AGENT_SCHEDULE_CAPABILITY,
    description: 'Create, inspect, update, pause, and delete autonomous Super Agent schedules',
    defaultTier: DefaultTier.ADMIN,
  },
  {
    id: SUPER_AGENT_GOAL_CAPABILITY,
    description: 'Create, inspect, and manage multi-round autonomous Super Agent goals',
    defaultTier: DefaultTier.ADMIN,
  },
  {
    id: SUPER_AGENT_SESSION_CAPABILITY,
    description: 'List, read, create, message, and interrupt other root Agent sessions',
    defaultTier: DefaultTier.ADMIN,
  },
  {
    id: SUPER_AGENT_HOST_READ_CAPABILITY,
    description: 'Inspect host runtime status, redacted logs, and masked plugin configs',
    defaultTier: DefaultTier.ADMIN,
  },
  {
    id: SUPER_AGENT_HOST_WRITE_CAPABILITY,
    description: 'Apply approval-gated host config patches, plugin toggles, and filter updates',
    defaultTier: DefaultTier.ADMIN,
  },
])

function registerCapabilitiesOnService(permissions: PermissionService): Disposable {
  const disposers = SUPER_AGENT_CAPABILITY_SPECS.map((spec) => permissions.registerCapability(spec))
  return () => {
    disposeAll(disposers)
  }
}

/**
 * Register all five Super Agent capability IDs on `ctx.permissions` when available,
 * and re-bind automatically if `permissions` mounts or unmounts via `internal/service`.
 *
 * @param ctx - Active plugin context.
 * @returns Disposable releasing registered capabilities and service listener.
 */
export function registerSuperAgentCapabilities(ctx: Context): Disposable {
  return bindOptionalService<PermissionService>(
    ctx,
    PERMISSIONS_SERVICE_KEY,
    registerCapabilitiesOnService,
  )
}
