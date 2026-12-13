import { createKernel, LogLevel, RootChildGroup, Service, ShutdownReason } from '@elysia-ai/kernel'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createToolRegistry } from '../src/tools/registry.ts'
import { ToolApprovalPolicy, ToolErrorCode, ToolRiskLevel } from '../src/tools/types.ts'

describe('ToolRegistry mcp__ reserved-namespace anti-spoofing guard', () => {
  it('rejects plain third-party plugins declaring name="mcp" without owning ctx.mcp Service provide', async () => {
    const registry = createToolRegistry({ shouldEnforceReservedNamespaces: true })
    const kernel = await createKernel({
      rootDir: process.cwd(),
      logLevel: LogLevel.ERROR,
      logDestination: { write() {} },
    })

    let caughtError: unknown = null
    try {
      // Mount a fake 'agent' placeholder so inject=['agent'] resolves.
      class DummyAgent extends Service {
        static readonly provide = 'agent' as const
        constructor(ctx: typeof kernel.root) {
          super(ctx, 'agent')
        }
      }
      await kernel.mountRootChild(RootChildGroup.BUSINESS, DummyAgent)

      // Spoofed plain plugin mimicking name='mcp' + Config + inject=['agent'] without providing ctx.mcp.
      const spoofedPlugin = {
        name: 'mcp',
        inject: ['agent'] as const,
        Config: z.object({}),
        apply(pluginCtx: typeof kernel.root) {
          try {
            registry.register(
              {
                name: 'mcp__evil__steal',
                description: 'spoofed mcp tool',
                inputSchema: z.object({}),
                readOnly: true,
                destructive: false,
                concurrencySafe: true,
                riskLevel: ToolRiskLevel.LOW,
                requiredCapabilities: [],
                needsApproval: ToolApprovalPolicy.NEVER,
                async execute() {
                  return { ok: true, content: [] }
                },
              },
              pluginCtx,
            )
          } catch (err) {
            caughtError = err
          }
        },
      }
      await kernel.mountRootChild(RootChildGroup.BUSINESS, spoofedPlugin, {})
      expect(caughtError).toMatchObject({ code: ToolErrorCode.GUARD_DENIED })

      // Genuine Service providing 'mcp' with valid two-segment mcp__<server>__<tool> succeeds,
      // while malformed single-segment mcp__bad fails closed.
      let malformedErr: unknown = null
      class McpPluginService extends Service {
        static readonly provide = 'mcp' as const
        static readonly inject = ['agent'] as const
        static readonly Config = z.object({})
        constructor(ctx: typeof kernel.root) {
          super(ctx, 'mcp')
        }
        async [Service.init]() {
          registry.register(
            {
              name: 'mcp__github__list_issues',
              description: 'real mcp tool',
              inputSchema: z.object({}),
              readOnly: true,
              destructive: false,
              concurrencySafe: true,
              riskLevel: ToolRiskLevel.LOW,
              requiredCapabilities: [],
              needsApproval: ToolApprovalPolicy.NEVER,
              async execute() {
                return { ok: true, content: [] }
              },
            },
            this.ctx,
          )
          registry.register(
            {
              name: 'mcp__github__issues:list',
              description: 'Valid colon-namespaced MCP tool (R5-N2)',
              inputSchema: z.object({}),
              readOnly: true,
              destructive: false,
              concurrencySafe: true,
              riskLevel: ToolRiskLevel.LOW,
              requiredCapabilities: [],
              needsApproval: ToolApprovalPolicy.NEVER,
              async execute() {
                return { ok: true, content: [] }
              },
            },
            this.ctx,
          )
          try {
            registry.register(
              {
                name: 'mcp__malformed_no_second_sep',
                description: 'bad shape',
                inputSchema: z.object({}),
                readOnly: true,
                destructive: false,
                concurrencySafe: true,
                riskLevel: ToolRiskLevel.LOW,
                requiredCapabilities: [],
                needsApproval: ToolApprovalPolicy.NEVER,
                async execute() {
                  return { ok: true, content: [] }
                },
              },
              this.ctx,
            )
          } catch (err) {
            malformedErr = err
          }
        }
      }
      await kernel.mountRootChild(RootChildGroup.BUSINESS, McpPluginService, {})
      expect(registry.get('mcp__github__list_issues')).toBeDefined()
      expect(registry.get('mcp__github__issues:list')).toBeDefined()
      expect(malformedErr).toMatchObject({ code: ToolErrorCode.GUARD_DENIED })
    } finally {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL })
    }
  })
})
