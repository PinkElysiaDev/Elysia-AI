import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  collectChangedJsonPaths,
  collectKeyedArrayStructuralPaths,
  computeConfigDiff,
  decideHotReloadLevel,
  resolvePointerReloadTier,
} from '../src/config/diff-tier.ts'
import {
  buildLineStartOffsets,
  formatValidationIssues,
  fromJsonPointer,
  locateOffset,
  parseConfigOrThrow,
  SYNTHETIC_PLUGIN_CONFIG_FILE,
  toJsonPointer,
  validateConfigDocument,
} from '../src/config/parser.ts'
import {
  collectSchemaSecretPaths,
  ElysiaRootConfigSchema,
  isSecretConfigPath,
  resolveConfigFieldMeta,
} from '../src/config/schema.ts'
import {
  CONFIG_ERROR_DOMAIN,
  ConfigErrorCode,
  ConfigParseError,
  type ElysiaRootConfig,
  HotReloadLevel,
} from '../src/config/types.ts'

const HTTP_BAD_REQUEST = 400
const DEFAULT_WEBUI_PORT = 5140
const UPDATED_WEBUI_PORT = 6140
const UPDATED_POOL_MAX = 25
const UPDATED_RING_BUFFER_SIZE = 2000
const UPDATED_MAX_STEPS = 48
const UPDATED_COOLDOWN_MS = 5000
const CUSTOM_SAFE_NUMBER = 42
const EXPECTED_BASELINE_ENTRY_COUNT = 2
const TEST_LINE_TWO = 2
const TEST_LINE_THREE = 3
const TEST_COLUMN_ONE = 1
const TEST_COLUMN_THREE = 3
const UNKNOWN_KEY_LINE = 4
const PORT_ERROR_LINE = 6
const MISSING_COMMA_LINE = 4
const GUEST_PERMISSION_RANK = 5
const DEFAULT_LLM_LISTEN_PORT = 8080
const UPDATED_LLM_LISTEN_PORT = 9090
const TEST_LLM_ENDPOINT = 'https://llm.example/v1'

const FULL_ANNOTATED_JSONC = `{
  // Top-level schema pointer
  "$schema": "./node_modules/@elysia-ai/kernel/schemas/elysia.config.schema.json",
  "schemaVersion": 1,
  /* Runtime settings with trailing comma */
  "runtime": {
    "prefixes": ["/", ".",],
    "nicknames": ["爱莉", "Elysia"],
    "defaultLocale": "zh-CN",
    "selfMessagePolicy": "observe-only",
    "strictSecrets": true,
    "log": {
      "level": "info",
      "ringBufferSize": 1000,
      "file": {
        "enabled": true,
      },
    },
  },
  "database": {
    "dialect": "sqlite",
    "url": "file:./data/elysia.db",
    "pool": {
      "max": 10,
    },
  },
  "webui": {
    "enabled": true,
    "host": "127.0.0.1",
    "port": 5140,
    "auth": {
      "mode": "token",
      "adminToken": "\${secret:webui.admin_token}",
    },
  },
  "agent": {
    "defaultModel": "anthropic/claude-sonnet-4-5",
    "maxStepsPerTurn": 24,
    "maxConcurrentTurns": 8,
    "defaultTemperature": 0.7,
    "toolsSecurity": {
      "approvalTimeoutMs": 300000,
    },
  },
  "entries": [
    {
      "id": "plugin-welcome",
      "plugin": "@elysia-ai/plugin-welcome",
      "enabled": true,
      "group": "community",
      "when": "env.NODE_ENV !== 'test' && platform in ['linux', 'win32']",
      "filter": "platform == 'onebot'",
      "config": {
        "cooldownMs": 3000,
      },
    },
    {
      "id": "llm-primary",
      "plugin": "@elysia-ai/plugin-llm",
      "enabled": true,
      "config": {
        "apiKey": "\${env:OPENAI_API_KEY}",
      },
    },
  ],
}
`

function createBaselineConfig(): ElysiaRootConfig {
  return parseConfigOrThrow(FULL_ANNOTATED_JSONC)
}

function createV2LlmConfig(options: {
  readonly isPrimaryEnabled: boolean
  readonly listenPort: number
}): ElysiaRootConfig {
  return parseConfigOrThrow(
    JSON.stringify({
      schemaVersion: 2,
      entries: [
        {
          id: 'llm-gateway',
          plugin: '@elysia-ai/plugin-llm',
          enabled: true,
          config: {
            sources: [
              {
                id: 'primary',
                enabled: options.isPrimaryEnabled,
                endpoint: TEST_LLM_ENDPOINT,
              },
            ],
            listenPort: options.listenPort,
          },
        },
      ],
    }),
  )
}

describe('JSONC parser, CST locator, and Zod v4 diagnostics', () => {
  it('parses annotated JSONC with comments/trailing commas and fills nested prefault defaults', () => {
    const fullConfig = parseConfigOrThrow(FULL_ANNOTATED_JSONC)
    expect(fullConfig.schemaVersion).toBe(1)
    expect(fullConfig.runtime.prefixes).toEqual(['/', '.'])
    expect(fullConfig.database.dialect).toBe('sqlite')
    expect(fullConfig.webui.port).toBe(DEFAULT_WEBUI_PORT)
    expect(fullConfig.entries).toHaveLength(EXPECTED_BASELINE_ENTRY_COUNT)

    const minimalConfig = parseConfigOrThrow('{}')
    expect(minimalConfig.schemaVersion).toBe(2)
    expect(minimalConfig.runtime.defaultChannelRouting.mode).toBe('shared')
    expect(minimalConfig.runtime.log.file.enabled).toBe(true)
    expect(minimalConfig.database.url).toBe('file:./data/elysia.db')
    expect(minimalConfig.webui.host).toBe('127.0.0.1')
    expect(minimalConfig.entries).toEqual([])
  })

  it('computes 1-based line:column offsets accurately across LF/CRLF and encodes RFC 6901 pointers', () => {
    const crlfSource = '{\r\n  "a": 1,\r\n  "b": 2\r\n}'
    const offsets = buildLineStartOffsets(crlfSource)

    expect(locateOffset(offsets, 0)).toEqual({ line: 1, column: TEST_COLUMN_ONE })
    expect(locateOffset(offsets, crlfSource.indexOf('"a"'))).toEqual({
      line: TEST_LINE_TWO,
      column: TEST_COLUMN_THREE,
    })
    expect(locateOffset(offsets, crlfSource.indexOf('"b"'))).toEqual({
      line: TEST_LINE_THREE,
      column: TEST_COLUMN_THREE,
    })
    expect(locateOffset([], 0)).toEqual({ line: 1, column: TEST_COLUMN_ONE })

    expect(toJsonPointer([])).toBe('')
    expect(toJsonPointer(['entries', 0, 'a/b', 'c~d'])).toBe('/entries/0/a~1b/c~0d')
    expect(fromJsonPointer('')).toEqual([])
    expect(fromJsonPointer('/entries/0/a~1b/c~0d')).toEqual(['entries', '0', 'a/b', 'c~d'])
    expect(() => fromJsonPointer('invalid-pointer')).toThrow(RangeError)
  })

  it('reports exact file:line:column, pointer, and suggestion for syntax errors', () => {
    const brokenJsonc = [
      '{',
      '  "schemaVersion": 1,',
      '  "webui": {',
      '    "host": "127.0.0.1"',
      '    "port": 5140',
      '  }',
      '}',
    ].join('\n')

    const outcome = validateConfigDocument(brokenJsonc, { filePath: 'custom.config.json' })
    expect(outcome.ok).toBe(false)
    if (outcome.ok) return

    expect(outcome.issues.length).toBeGreaterThan(0)
    const firstIssue = outcome.issues[0]
    expect(firstIssue).toBeDefined()
    expect(firstIssue?.code).toBe(ConfigErrorCode.SYNTAX_ERROR)
    expect(firstIssue?.filePath).toBe('custom.config.json')
    expect(firstIssue?.line).toBeGreaterThanOrEqual(MISSING_COMMA_LINE)
    expect(firstIssue?.suggestion).toBeTruthy()

    const emptyOutcome = validateConfigDocument('   ')
    expect(emptyOutcome.ok).toBe(false)
    if (!emptyOutcome.ok) {
      expect(emptyOutcome.issues[0]?.code).toBe(ConfigErrorCode.SYNTAX_ERROR)
    }
  })

  it('reports exact positions and suggestions for unknown top-level keys, type errors, bad when, and duplicate entry IDs', () => {
    const invalidSchemaJsonc = [
      '{',
      '  "schemaVersion": 1,',
      '  // Unknown key on line 4',
      '  "unknownTopKey": true,',
      '  "webui": {',
      '    "port": "5140"',
      '  },',
      '  "entries": [',
      '    { "id": "dup-id", "plugin": "@elysia-ai/a", "enabled": true, "when": "process.exit(1)" },',
      '    { "id": "dup-id", "plugin": "@elysia-ai/b", "enabled": true }',
      '  ]',
      '}',
    ].join('\n')

    try {
      parseConfigOrThrow(invalidSchemaJsonc, { filePath: 'elysia.config.json' })
      expect.unreachable('Expected ConfigParseError')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ConfigParseError)
      const parseError = error as ConfigParseError
      expect(parseError.code).toBe(ConfigErrorCode.VALIDATION_FAILED)
      expect(parseError.domain).toBe(CONFIG_ERROR_DOMAIN)
      expect(parseError.httpStatus).toBe(HTTP_BAD_REQUEST)
      expect(parseError.retryable).toBe(false)

      const unknownIssue = parseError.issues.find((issue) => issue.jsonPointer === '/unknownTopKey')
      expect(unknownIssue).toMatchObject({
        line: UNKNOWN_KEY_LINE,
        column: TEST_COLUMN_THREE,
      })

      const portIssue = parseError.issues.find((issue) => issue.jsonPointer === '/webui/port')
      expect(portIssue?.line).toBe(PORT_ERROR_LINE)
      expect(portIssue?.suggestion).toContain('5140')

      const whenIssue = parseError.issues.find((issue) => issue.jsonPointer === '/entries/0/when')
      expect(whenIssue?.message).toContain('when')

      const duplicateIssue = parseError.issues.find(
        (issue) => issue.jsonPointer === '/entries/1/id',
      )
      expect(duplicateIssue?.message).toContain('重复')

      const formatted = formatValidationIssues(parseError.issues)
      expect(formatted).toContain('elysia.config.json:4:3')
      expect(formatted).toContain('/webui/port')

      const syntheticFormatted = formatValidationIssues([
        {
          code: ConfigErrorCode.VALIDATION_FAILED,
          filePath: SYNTHETIC_PLUGIN_CONFIG_FILE,
          line: TEST_COLUMN_ONE,
          column: TEST_COLUMN_ONE,
          jsonPointer: '/entries/0/config/token',
          message: '缺少必填凭证',
        },
      ])
      expect(syntheticFormatted).not.toContain(`${SYNTHETIC_PLUGIN_CONFIG_FILE}:1:1`)
      expect(syntheticFormatted).toContain('字段路径：/entries/0/config/token')
    }
  })

  it('introspects secret field metadata and exports valid JSON Schema via z.toJSONSchema', () => {
    expect(collectSchemaSecretPaths()).toEqual([
      ['otel', 'headers', '*'],
      ['runtime', 'otel', 'headers', '*'],
      ['webui', 'auth', 'adminToken'],
    ])
    expect(isSecretConfigPath(['webui', 'auth', 'adminToken'])).toBe(true)
    expect(isSecretConfigPath(['webui', 'host'])).toBe(false)
    expect(resolvePointerReloadTier('')).toBe(HotReloadLevel.L2_PROCESS_RESTART)

    const exportedSchema = z.toJSONSchema(ElysiaRootConfigSchema, {
      io: 'input',
      target: 'draft-2020-12',
    }) as {
      readonly additionalProperties?: boolean
      readonly properties?: Readonly<Record<string, unknown>>
    }
    expect(exportedSchema.additionalProperties).toBe(false)
    expect(Object.keys(exportedSchema.properties ?? {})).toEqual([
      '$schema',
      'schemaVersion',
      'strictSecrets',
      'log',
      'shutdown',
      'otel',
      'runtime',
      'database',
      'webui',
      'agent',
      'fusion',
      'entries',
    ])
  })
})

describe('config diff, L0/L1/L2 reload tier classification, and patch redaction', () => {
  it('classifies runtime.*, agent.*, and webui.auth.* changes as L0 hot-read', () => {
    const baseline = createBaselineConfig()

    const identicalDiff = computeConfigDiff(baseline, baseline)
    expect(identicalDiff.level).toBe(HotReloadLevel.L0_HOT_READ)
    expect(identicalDiff.restartRequired).toBe(false)
    expect(identicalDiff.changedPointers).toEqual([])
    expect(identicalDiff.redactedPatch).toEqual([])

    const nextConfig: ElysiaRootConfig = {
      ...baseline,
      runtime: {
        ...baseline.runtime,
        prefixes: ['/', '!'],
        log: {
          ...baseline.runtime.log,
          level: 'debug',
        },
      },
      agent: {
        ...baseline.agent,
        maxStepsPerTurn: UPDATED_MAX_STEPS,
      },
      webui: {
        ...baseline.webui,
        auth: {
          ...baseline.webui.auth,
          mode: 'both',
        },
      },
    }

    const diff = computeConfigDiff(baseline, nextConfig)
    expect(diff.level).toBe(HotReloadLevel.L0_HOT_READ)
    expect(diff.restartRequired).toBe(false)
    expect(diff.affectedEntryIds).toEqual([])
    expect(diff.changedPointers).toEqual(
      expect.arrayContaining([
        '/runtime/prefixes',
        '/runtime/log/level',
        '/agent/maxStepsPerTurn',
        '/webui/auth/mode',
      ]),
    )

    // Boot-frozen ringBufferSize honestly requires L2 process restart.
    const ringBufferDiff = computeConfigDiff(baseline, {
      ...baseline,
      runtime: {
        ...baseline.runtime,
        log: { ...baseline.runtime.log, ringBufferSize: UPDATED_RING_BUFFER_SIZE },
      },
    })
    expect(ringBufferDiff.level).toBe(HotReloadLevel.L2_PROCESS_RESTART)
    expect(ringBufferDiff.restartRequired).toBe(true)
  })

  it('classifies same-dialect database.url/pool, log.file.enabled, and entries changes as L1', () => {
    const baseline = createBaselineConfig()

    const dbUrlDiff = computeConfigDiff(baseline, {
      ...baseline,
      database: {
        ...baseline.database,
        url: 'file:./data/elysia-next.db',
        pool: { max: UPDATED_POOL_MAX },
      },
    })
    expect(dbUrlDiff.level).toBe(HotReloadLevel.L1_SUBTREE_RELOAD)
    expect(dbUrlDiff.restartRequired).toBe(false)
    expect(dbUrlDiff.changedPointers).toEqual(['/database/url', '/database/pool/max'])

    const logFileDiff = computeConfigDiff(baseline, {
      ...baseline,
      runtime: {
        ...baseline.runtime,
        log: {
          ...baseline.runtime.log,
          file: { enabled: false },
        },
      },
    })
    expect(logFileDiff.level).toBe(HotReloadLevel.L1_SUBTREE_RELOAD)

    const [welcomeEntry, openaiEntry] = baseline.entries
    expect(welcomeEntry).toBeDefined()
    expect(openaiEntry).toBeDefined()
    if (!welcomeEntry || !openaiEntry) return

    // Modify entry 0 and keep entry 1 intact: only entry 0 is reported as affected.
    const entryUpdatedDiff = computeConfigDiff(baseline, {
      ...baseline,
      entries: [
        {
          ...welcomeEntry,
          config: { cooldownMs: UPDATED_COOLDOWN_MS },
        },
        openaiEntry,
      ],
    })
    expect(entryUpdatedDiff.level).toBe(HotReloadLevel.L1_SUBTREE_RELOAD)
    expect(entryUpdatedDiff.changedPointers).toEqual(['/entries/0/config/cooldownMs'])
    expect(entryUpdatedDiff.affectedEntryIds).toEqual(['plugin-welcome'])

    // Removing entry 0 shifts entry 1 to index 0, yet affectedEntryIds only names removed entry 0.
    const entryRemovedDiff = computeConfigDiff(baseline, {
      ...baseline,
      entries: [openaiEntry],
    })
    expect(entryRemovedDiff.level).toBe(HotReloadLevel.L1_SUBTREE_RELOAD)
    expect(entryRemovedDiff.affectedEntryIds).toEqual(['plugin-welcome'])
  })

  it('classifies cross-dialect database.dialect and webui.host/port/enabled/tls as L2 process restart', () => {
    const baseline = createBaselineConfig()

    const crossDialectDiff = computeConfigDiff(baseline, {
      ...baseline,
      database: {
        ...baseline.database,
        dialect: 'postgres',
        url: 'postgres://admin:topSecret123@db.local:5432/elysia',
      },
    })
    expect(crossDialectDiff.level).toBe(HotReloadLevel.L2_PROCESS_RESTART)
    expect(crossDialectDiff.restartRequired).toBe(true)

    const webuiPortDiff = computeConfigDiff(baseline, {
      ...baseline,
      webui: {
        ...baseline.webui,
        port: UPDATED_WEBUI_PORT,
      },
    })
    expect(webuiPortDiff.level).toBe(HotReloadLevel.L2_PROCESS_RESTART)
    expect(webuiPortDiff.restartRequired).toBe(true)

    expect(decideHotReloadLevel(['/runtime/prefixes', '/database/url'])).toBe(
      HotReloadLevel.L1_SUBTREE_RELOAD,
    )
    expect(decideHotReloadLevel(['/runtime/prefixes', '/webui/host'])).toBe(
      HotReloadLevel.L2_PROCESS_RESTART,
    )
    expect(decideHotReloadLevel(['/webui/tls/certPath'])).toBe(HotReloadLevel.L2_PROCESS_RESTART)
  })

  it('redacts schema secrets, sensitive keys, URL credentials, Bearer tokens, and extra secret pointers', () => {
    const baseline = createBaselineConfig()
    const nextConfig: ElysiaRootConfig = {
      ...baseline,
      database: {
        ...baseline.database,
        url: 'postgres://admin:superSecretPass@db.internal:5432/elysia',
      },
      webui: {
        ...baseline.webui,
        auth: {
          ...baseline.webui.auth,
          adminToken: 'plaintext-admin-secret-999',
        },
      },
      entries: [
        ...baseline.entries,
        {
          id: 'adapter-tg',
          plugin: '@elysia-ai/adapter-telegram',
          enabled: true,
          required: false,
          config: {
            botToken: '123456:ABCDEF-REAL-TOKEN',
            upstreamHeader: 'Bearer live-bearer-xyz',
            customVaultField: 'vault-secret-value',
            safeNumber: CUSTOM_SAFE_NUMBER,
          },
        },
      ],
    }

    const diff = computeConfigDiff(baseline, nextConfig, {
      extraSecretPointers: new Set(['/entries/2/config/customVaultField']),
    })

    const serializedPatch = JSON.stringify(diff.redactedPatch)
    expect(serializedPatch).not.toContain('superSecretPass')
    expect(serializedPatch).not.toContain('plaintext-admin-secret-999')
    expect(serializedPatch).not.toContain('123456:ABCDEF-REAL-TOKEN')
    expect(serializedPatch).not.toContain('live-bearer-xyz')
    expect(serializedPatch).not.toContain('vault-secret-value')

    const dbUrlOp = diff.redactedPatch.find((item) => item.path === '/database/url')
    expect(dbUrlOp?.value).toBe('postgres://admin:***@db.internal:5432/elysia')

    const adminTokenOp = diff.redactedPatch.find((item) => item.path === '/webui/auth/adminToken')
    expect(adminTokenOp?.value).toBe('***')

    const addedEntryOp = diff.redactedPatch.find((item) => item.path === '/entries/2')
    expect(addedEntryOp?.value).toMatchObject({
      id: 'adapter-tg',
      config: {
        botToken: '***',
        upstreamHeader: 'Bearer ***',
        customVaultField: '***',
        safeNumber: CUSTOM_SAFE_NUMBER,
      },
    })
  })

  it('marks shifted element indices and structural paths for id-keyed arrays like runtime.permissionLevels', () => {
    const baseline = createBaselineConfig()
    const prependedLevelsConfig: ElysiaRootConfig = {
      ...baseline,
      runtime: {
        ...baseline.runtime,
        permissionLevels: [
          { id: 'guest', label: '访客', rank: GUEST_PERMISSION_RANK },
          ...baseline.runtime.permissionLevels,
        ],
      },
    }

    const shiftedPaths = collectChangedJsonPaths(baseline, prependedLevelsConfig)
    expect(shiftedPaths).toEqual([
      ['runtime', 'permissionLevels', 0],
      ['runtime', 'permissionLevels', 1],
      ['runtime', 'permissionLevels', 2],
      ['runtime', 'permissionLevels', 3],
    ])
    expect(collectKeyedArrayStructuralPaths(baseline, prependedLevelsConfig)).toEqual([
      ['runtime', 'permissionLevels'],
    ])

    const diff = computeConfigDiff(baseline, prependedLevelsConfig)
    expect(diff.level).toBe(HotReloadLevel.L0_HOT_READ)
    expect(diff.changedPointers).toEqual([
      '/runtime/permissionLevels/0',
      '/runtime/permissionLevels/1',
      '/runtime/permissionLevels/2',
      '/runtime/permissionLevels/3',
    ])

    // In-place update keeping identical ids and length reports only leaf path and no structural shift.
    const inPlaceLevelConfig: ElysiaRootConfig = {
      ...baseline,
      runtime: {
        ...baseline.runtime,
        permissionLevels: baseline.runtime.permissionLevels.map((level) =>
          level.id === 'member' ? { ...level, label: '认证成员' } : level,
        ),
      },
    }
    expect(collectChangedJsonPaths(baseline, inPlaceLevelConfig)).toEqual([
      ['runtime', 'permissionLevels', 1, 'label'],
    ])
    expect(collectKeyedArrayStructuralPaths(baseline, inPlaceLevelConfig)).toEqual([])
  })

  it('classifies nested plugin config diffs under z.unknown() as L1 while honoring explicit plugin L2 annotations', () => {
    expect(
      resolveConfigFieldMeta(['entries', '0', 'config', 'sources', '0', 'enabled']),
    ).toMatchObject({ reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD })
    expect(resolveConfigFieldMeta(['entries', '0', 'filter', 'match', 'platform'])).toMatchObject({
      reloadTier: HotReloadLevel.L1_SUBTREE_RELOAD,
    })

    const v2Baseline = createV2LlmConfig({
      isPrimaryEnabled: true,
      listenPort: DEFAULT_LLM_LISTEN_PORT,
    })
    const toggledSourceConfig = createV2LlmConfig({
      isPrimaryEnabled: false,
      listenPort: DEFAULT_LLM_LISTEN_PORT,
    })

    const diffWithoutSchema = computeConfigDiff(v2Baseline, toggledSourceConfig)
    expect(diffWithoutSchema.changedPointers).toEqual(['/entries/0/config/sources/0/enabled'])
    expect(diffWithoutSchema.level).toBe(HotReloadLevel.L1_SUBTREE_RELOAD)
    expect(diffWithoutSchema.restartRequired).toBe(false)

    const unannotatedLlmSchema = z
      .object({
        sources: z.array(
          z
            .object({
              id: z.string(),
              enabled: z.boolean(),
              endpoint: z.string(),
            })
            .strict(),
        ),
        listenPort: z.number().int().meta({ reloadTier: HotReloadLevel.L2_PROCESS_RESTART }),
      })
      .strict()
      .superRefine(() => undefined)
      .transform((value) => value)

    const diffWithSchema = computeConfigDiff(v2Baseline, toggledSourceConfig, {
      resolveEntrySchema: () => unannotatedLlmSchema,
    })
    expect(diffWithSchema.level).toBe(HotReloadLevel.L1_SUBTREE_RELOAD)
    expect(diffWithSchema.restartRequired).toBe(false)
    expect(
      decideHotReloadLevel(
        ['/entries/0/config/sources/0/enabled'],
        toggledSourceConfig.entries,
        () => unannotatedLlmSchema,
      ),
    ).toBe(HotReloadLevel.L1_SUBTREE_RELOAD)

    const l2ChangedConfig = createV2LlmConfig({
      isPrimaryEnabled: true,
      listenPort: UPDATED_LLM_LISTEN_PORT,
    })
    const l2Diff = computeConfigDiff(v2Baseline, l2ChangedConfig, {
      resolveEntrySchema: () => unannotatedLlmSchema,
    })
    expect(l2Diff.changedPointers).toEqual(['/entries/0/config/listenPort'])
    expect(l2Diff.level).toBe(HotReloadLevel.L2_PROCESS_RESTART)
    expect(l2Diff.restartRequired).toBe(true)
  })
})
