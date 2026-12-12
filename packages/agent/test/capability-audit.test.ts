import { DatabaseService, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
import {
  type Context,
  createKernel,
  ElysiaRootConfigSchema,
  LogLevel,
  RootChildGroup,
  Service,
  ShutdownReason,
} from '@elysia-ai/kernel'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { LlmService } from '../src/llm/service.ts'
import { AgentService } from '../src/loop/service.ts'
import { ToolApprovalPolicy, ToolRiskLevel } from '../src/tools/types.ts'

describe('AgentService runtime tool capability audit hook (R4-N3)', () => {
  it('audits registered and late-mounted tools against soft-probed ctx.permissions and logs warnings on missing capabilities', async () => {
    const registeredCaps = new Set<string>([
      'demo:registered',
      'tool:skill.read',
      'tool:subagent.spawn',
      'tool:subagent.fork',
      'tool:subagent.status',
      'tool:subagent.cancel',
    ])

    class MockConfigService extends Service {
      static readonly provide = 'config' as const
      private readonly snapshot = Object.freeze({
        rev: 1,
        path: 'inline',
        data: ElysiaRootConfigSchema.parse({
          database: { dialect: 'sqlite', url: SQLITE_MEMORY_PATH },
        }),
      })
      constructor(ownerCtx: Context) {
        super(ownerCtx, 'config')
      }
      getSnapshot() {
        return this.snapshot
      }
    }

    class MockPermissionsService extends Service {
      static readonly provide = 'permissions' as const
      constructor(ownerCtx: Context) {
        super(ownerCtx, 'permissions')
      }
      listCapabilities() {
        return [...registeredCaps].map((id) => ({ id }))
      }
    }

    const logLines: string[] = []
    const kernel = await createKernel({
      logLevel: LogLevel.WARN,
      logDestination: {
        write(line: string) {
          logLines.push(line)
        },
      },
    })
    try {
      await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, MockConfigService)
      await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService, { defaultMaxRetries: 0 })
      await kernel.mountRootChild(RootChildGroup.BUSINESS, MockPermissionsService)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService)

      const ctx = kernel.root
      logLines.length = 0

      const disposeValid = ctx.agent.registerTool(
        {
          name: 'demo.valid',
          description: 'valid tool',
          inputSchema: z.object({}),
          readOnly: true,
          destructive: false,
          concurrencySafe: true,
          riskLevel: ToolRiskLevel.LOW,
          requiredCapabilities: ['demo:registered'],
          needsApproval: ToolApprovalPolicy.NEVER,
          async execute() {
            return { output: 'ok' }
          },
        },
        ctx,
      )
      expect(ctx.agent.auditToolCapabilities?.()).toEqual([])
      expect(logLines).toEqual([])

      // Late-mounted tool with unregistered capability triggers immediate warning + audit report.
      const disposeMissing = ctx.agent.registerTool(
        {
          name: 'demo.unregistered',
          description: 'missing cap tool',
          inputSchema: z.object({}),
          readOnly: true,
          destructive: false,
          concurrencySafe: true,
          riskLevel: ToolRiskLevel.LOW,
          requiredCapabilities: ['demo:ghost'],
          needsApproval: ToolApprovalPolicy.NEVER,
          async execute() {
            return { output: 'ok' }
          },
        },
        ctx,
      )

      expect(ctx.agent.auditToolCapabilities?.()).toEqual([
        { toolName: 'demo.unregistered', missingCapabilities: ['demo:ghost'] },
      ])
      expect(
        logLines.some(
          (line) =>
            line.includes('demo.unregistered') &&
            line.includes('demo:ghost') &&
            line.includes('unregistered permission capabilities'),
        ),
      ).toBe(true)

      // Once registered, audit clears cleanly.
      registeredCaps.add('demo:ghost')
      expect(ctx.agent.auditToolCapabilities?.()).toEqual([])

      disposeMissing()
      disposeValid()
    } finally {
      await kernel.shutdown(ShutdownReason.MANUAL)
    }
  })
})
