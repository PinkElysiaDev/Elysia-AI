import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  type AgentService,
  SUBAGENT_CANCEL_CAPABILITY,
  SUBAGENT_FORK_CAPABILITY,
  SUBAGENT_SPAWN_CAPABILITY,
  SUBAGENT_STATUS_CAPABILITY,
  ToolApprovalPolicy,
  ToolRegistry,
  ToolRiskLevel,
} from '@elysia-ai/agent'
import { DatabaseService } from '@elysia-ai/database'
import { createKernel, LogLevel, ShutdownReason, shutdownKernel } from '@elysia-ai/kernel'
import { ProtocolService } from '@elysia-ai/protocol'
import {
  FilterServiceImpl,
  I18nServiceImpl,
  IdentityServiceImpl,
  PermissionServiceImpl,
  RuntimeServiceImpl,
} from '@elysia-ai/runtime'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { BotAgentFusionService } from '../src/index.ts'

const SILENT_LOG_DESTINATION = { write(): void {} }
const TEST_MODEL_ID = 'mock/cap-test'

describe('BotAgentFusionService Capability Registration & Dynamic MCP Mirroring', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const cleanup = cleanups.pop()
      await cleanup?.()
    }
  })

  it('registers subagent capabilities and mirrors dynamic MCP server/tool capabilities with ref-counted teardown', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'elysia-cap-mirror-'))
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }))

    const kernel = createKernel({
      rootDir: tempDir,
      logLevel: LogLevel.WARN,
      logDestination: SILENT_LOG_DESTINATION,
    })

    const dbUrl = `file:${path.join(tempDir, 'cap-mirror.db')}`
    const mockConfig = {
      getSnapshot: () => ({
        rev: 1,
        data: {
          database: {
            dialect: 'sqlite',
            url: dbUrl,
          },
          runtime: {
            prefixes: ['/'],
            defaultLocale: 'zh-CN',
            permissionLevels: [
              { id: 'guest', rank: 0, label: 'Guest', isBuiltin: true, tierAlias: 'guest' },
              { id: 'member', rank: 10, label: 'Member', isBuiltin: true, tierAlias: 'member' },
              { id: 'admin', rank: 100, label: 'Admin', isBuiltin: true, tierAlias: 'admin' },
            ],
          },
          entries: [],
        },
      }),
    }
    kernel.root.provide('config')
    kernel.root.set('config', mockConfig as never)

    const dbFiber = await kernel.root.plugin(DatabaseService, {})
    cleanups.push(async () => {
      if (!kernel.isShuttingDown()) {
        await shutdownKernel(kernel, { reason: ShutdownReason.MANUAL, exitCode: 0 })
      }
      await dbFiber.dispose()
    })
    await kernel.root.plugin(ProtocolService, {})
    await kernel.root.plugin(IdentityServiceImpl, {})
    await kernel.root.plugin(I18nServiceImpl, {})
    await kernel.root.plugin(FilterServiceImpl, {})
    await kernel.root.plugin(PermissionServiceImpl, {})
    await kernel.root.plugin(RuntimeServiceImpl, {})

    // Mount lightweight tool registry + fake AgentService exposing onToolsChanged + listTools
    const toolRegistry = new ToolRegistry()
    const fakeAgent = {
      registerTool: (entry: Parameters<ToolRegistry['register']>[0]) =>
        toolRegistry.register(entry),
      listTools: (filter?: Parameters<ToolRegistry['list']>[0]) => toolRegistry.list(filter),
      listToolDefinitions: () => toolRegistry.toLlmDefinitions(),
      onToolsChanged: (listener: Parameters<ToolRegistry['onChange']>[0]) =>
        toolRegistry.onChange(listener),
      createSession: async () => {
        throw new Error('unused')
      },
      forkSession: async () => {
        throw new Error('unused')
      },
      getSession: async () => null,
      findLatestSession: async () => null,
      archiveSession: async () => undefined,
      submitTurn: async () => {
        throw new Error('unused')
      },
      cancelTurn: async () => false,
      getActiveTurn: () => null,
      listEvents: async () => ({ items: [], nextCursor: null }),
      getThread: async () => null,
    }
    kernel.root.provide('agent')
    kernel.root.set('agent', fakeAgent as unknown as AgentService)
    await kernel.root.plugin(BotAgentFusionService, {
      config: { defaultModel: TEST_MODEL_ID } as never,
    })

    const permissions = kernel.root.permissions
    const initialMap = new Map(permissions.listCapabilities().map((cap) => [cap.id, cap]))
    expect(initialMap.get(SUBAGENT_SPAWN_CAPABILITY)?.defaultTier).toBe('member')
    expect(initialMap.get(SUBAGENT_FORK_CAPABILITY)?.defaultTier).toBe('member')
    expect(initialMap.get(SUBAGENT_STATUS_CAPABILITY)?.defaultTier).toBe('member')
    expect(initialMap.get(SUBAGENT_CANCEL_CAPABILITY)?.defaultTier).toBe('member')

    // Register two synthetic MCP tools from the same server directly in ToolRegistry.
    const disposeForecast = toolRegistry.register({
      name: 'mcp__weather_srv__forecast',
      description: 'Forecast weather',
      inputSchema: z.object({}).strict(),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      needsApproval: ToolApprovalPolicy.NEVER,
      requiredCapabilities: ['mcp:weather_srv', 'tool:mcp__weather_srv__forecast'],
      execute: async () => ({ ok: true, content: [{ type: 'text', text: 'sunny' }] }),
    })
    const disposeAlerts = toolRegistry.register({
      name: 'mcp__weather_srv__alerts',
      description: 'Weather alerts',
      inputSchema: z.object({}).strict(),
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      riskLevel: ToolRiskLevel.LOW,
      needsApproval: ToolApprovalPolicy.NEVER,
      requiredCapabilities: ['mcp:weather_srv', 'tool:mcp__weather_srv__alerts'],
      execute: async () => ({ ok: true, content: [{ type: 'text', text: 'clear' }] }),
    })

    const afterMcp = new Map(permissions.listCapabilities().map((cap) => [cap.id, cap]))
    expect(afterMcp.get('mcp:weather_srv')?.defaultTier).toBe('admin')
    expect(afterMcp.get('tool:mcp__weather_srv__forecast')?.inherits).toEqual(['mcp:weather_srv'])
    expect(afterMcp.get('tool:mcp__weather_srv__alerts')?.inherits).toEqual(['mcp:weather_srv'])

    // Verify member is denied by default while admin is allowed via mcp:weather_srv inheritance.
    expect(
      await permissions.checkAll(
        { userId: 'u-member', level: 10, levelId: 'member', flags: 0, roles: [] },
        ['mcp:weather_srv', 'tool:mcp__weather_srv__forecast'],
      ),
    ).toBe(false)
    expect(
      await permissions.checkAll(
        { userId: 'u-admin', level: 100, levelId: 'admin', flags: 0, roles: [] },
        ['mcp:weather_srv', 'tool:mcp__weather_srv__forecast'],
      ),
    ).toBe(true)

    // Remove all server tools -> both tool caps and ref-counted server cap dispose.
    disposeForecast()
    disposeAlerts()
    const afterUnload = new Set(permissions.listCapabilities().map((cap) => cap.id))
    expect(afterUnload.has('mcp:weather_srv')).toBe(false)
    expect(afterUnload.has('tool:mcp__weather_srv__forecast')).toBe(false)
    expect(afterUnload.has('tool:mcp__weather_srv__alerts')).toBe(false)
  })
})
