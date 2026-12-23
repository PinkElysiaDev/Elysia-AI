import { createKernel, type KernelHandle, LogLevel, ShutdownReason } from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  ContentBlockType,
  createToolRegistry,
  ToolApprovalPolicy,
  type ToolEntry,
  ToolRiskLevel,
} from '../src/index.ts'

const CLEAN_EXIT_CODE = 0

function createSimpleTool(name: string): ToolEntry {
  return {
    name,
    description: `Scoped test tool ${name}`,
    inputSchema: z.object({}),
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: [],
    needsApproval: ToolApprovalPolicy.NEVER,
    execute: async () => ({
      ok: true,
      content: [{ type: ContentBlockType.TEXT, text: name }],
    }),
  }
}

describe('ToolRegistry ownerCtx capture and turn filterContext scoping', () => {
  let kernel: KernelHandle | null = null

  afterEach(async () => {
    if (kernel) {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL, exitCode: CLEAN_EXIT_CODE })
      kernel = null
    }
  })

  it('captures ownerCtx and filters visible tools when filterContext is provided', async () => {
    kernel = createKernel({
      rootDir: '/virtual/tool-scope-filter-test',
      logLevel: LogLevel.ERROR,
      logDestination: { write: () => {} },
    })

    const discordCtx = kernel.root.extend({ pluginScope: 'discord-only' })
    const webuiCtx = kernel.root.extend({ pluginScope: 'webui-only' })
    const registry = createToolRegistry({
      matchesFilterContext: (ownerCtx, filterContext) => {
        const tag = (ownerCtx as unknown as { readonly pluginScope?: string }).pluginScope
        if (tag === 'discord-only') return filterContext.platform === 'discord'
        if (tag === 'webui-only') return filterContext.scene === 'webui'
        return true
      },
    })

    registry.register(createSimpleTool('discord_helper'), discordCtx)
    registry.register(createSimpleTool('webui_helper'), webuiCtx)
    registry.register(createSimpleTool('global_helper'))

    expect(registry.getOwnerContext('discord_helper')).toBe(discordCtx)
    expect(registry.getOwnerContext('webui_helper')).toBe(webuiCtx)
    expect(registry.getOwnerContext('global_helper')).toBeUndefined()

    // Backwards compatibility: omitting filterContext returns all tools.
    expect(registry.list().map((tool) => tool.name)).toEqual([
      'discord_helper',
      'webui_helper',
      'global_helper',
    ])

    // Filtered turn for Discord channel excludes webui-only tool.
    expect(
      registry
        .toLlmDefinitions({ filterContext: { platform: 'discord', scene: 'channel' } })
        .map((def) => def.name),
    ).toEqual(['discord_helper', 'global_helper'])

    // Filtered turn for WebUI excludes discord-only tool.
    expect(
      registry
        .list({ filterContext: { platform: 'webui', scene: 'webui', isDirect: true } })
        .map((tool) => tool.name),
    ).toEqual(['webui_helper', 'global_helper'])
  })
})
