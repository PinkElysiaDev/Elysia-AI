import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {
  bootstrapKernel,
  ShutdownReason,
  SYSTEM_PLUGIN_BRIDGE_SPECS,
  shutdownKernel,
} from '@elysia-ai/kernel'
import { afterEach, describe, expect, it } from 'vitest'
import { WebuiServiceImpl } from '../src/index.ts'

const ADMIN_TOKEN = 'test-onboarding-admin-token-1234567890'
const TEST_HOST = '127.0.0.1'
const TEST_BASE_URL = `http://${TEST_HOST}`
const HTTP_OK = 200
const HTTP_BAD_REQUEST = 400
const HTTP_NOT_FOUND = 404
const MOCK_DISCOVERED_MODEL_COUNT = 10
const EXPECTED_MAX_AUTO_DISCOVERED_MODELS = 8
const JSON_INDENT_SPACES = 2
const GEMINI_CONTEXT_WINDOW = 1_048_576
const GEMINI_MAX_OUTPUT_TOKENS = 65_536
const TEST_DEEPSEEK_API_KEY = 'sk-deepseek-plain-123456'
const TEST_GEMINI_API_KEY = 'AIza-test-gemini-key'
// First llm/quickSetup compiles EAPI v5 presets lazily and can exceed the 5s default under v8 coverage.
const QUICK_SETUP_TEST_TIMEOUT_MS = 30_000

const AUTH_HEADERS = {
  Host: TEST_HOST,
  Authorization: `Bearer ${ADMIN_TOKEN}`,
  Origin: TEST_BASE_URL,
  'Content-Type': 'application/json',
}

interface RpcEnvelope<TResult> {
  readonly ok: boolean
  readonly result?: TResult
  readonly error?: { readonly code: string; readonly message: string }
}

interface ConfigServiceTestView {
  getSecret(key: string): string | undefined
  getSnapshot(): {
    readonly data: {
      readonly agent: { readonly defaultModel: string }
      readonly entries: readonly {
        readonly id: string
        readonly plugin: string
        readonly config?: Readonly<Record<string, unknown>>
      }[]
    }
  }
}

function createMinimalV2Config(
  extraEntries: readonly Readonly<Record<string, unknown>>[] = [],
): Readonly<Record<string, unknown>> {
  return {
    schemaVersion: 2,
    strictSecrets: true,
    entries: [
      {
        id: 'webui',
        plugin: '@elysia-ai/plugin-webui',
        enabled: true,
        required: true,
        config: { auth: { mode: 'token', adminToken: `\${secret:webui.admin_token}` } },
      },
      ...extraEntries,
    ],
  }
}

async function invokeControlPlaneRpc<TResult>(
  webui: WebuiServiceImpl,
  route: string,
  body: Record<string, unknown> = {},
): Promise<{ readonly status: number; readonly json: RpcEnvelope<TResult> }> {
  const response = await webui.honoApp.request(`${TEST_BASE_URL}/api/rpc/${route}`, {
    method: 'POST',
    headers: AUTH_HEADERS,
    body: JSON.stringify(body),
  })
  const json = (await response.json()) as RpcEnvelope<TResult>
  return { status: response.status, json }
}

async function createTempWebuiHarness(
  cleanups: Array<() => Promise<void>>,
  options: {
    readonly configData: Readonly<Record<string, unknown>>
    readonly secrets?: Readonly<Record<string, string>>
    readonly shouldIncludeClientDist?: boolean
  },
) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-webui-onboard-'))
  const configPath = path.join(rootDir, 'elysia.config.json')
  const secretsPath = path.join(rootDir, 'data', 'secrets.json')
  await mkdir(path.join(rootDir, 'data'), { recursive: true })
  await writeFile(
    secretsPath,
    JSON.stringify({
      version: 1,
      secrets: {
        'webui.admin_token': ADMIN_TOKEN,
        ...(options.secrets ?? {}),
      },
    }),
    'utf8',
  )
  await writeFile(configPath, JSON.stringify(options.configData, null, JSON_INDENT_SPACES), 'utf8')

  let clientDistDir: string | undefined
  if (options.shouldIncludeClientDist) {
    clientDistDir = path.join(rootDir, 'client-dist')
    await mkdir(path.join(clientDistDir, 'assets'), { recursive: true })
    await writeFile(
      path.join(clientDistDir, 'index.html'),
      '<!doctype html><html><head><title>Elysia</title></head><body><div id="root"></div></body></html>',
      'utf8',
    )
  }

  const boot = await bootstrapKernel({
    kernelOptions: { rootDir, configPath, logDestination: { write() {} } },
    configOptions: { configPath, secretsPath },
    auditGraceMs: 0,
    mountControlPlane: async (kernel) => {
      const fiber = kernel.mountRootChild('control-plane', WebuiServiceImpl, {
        rootDir,
        ...(clientDistDir !== undefined ? { clientDistDir } : {}),
        shouldStartServer: false,
        redactor: kernel.redactor,
      })
      await Promise.resolve(fiber)
    },
  })

  cleanups.push(async () => {
    await shutdownKernel(boot.kernel, { reason: ShutdownReason.MANUAL })
    await rm(rootDir, { recursive: true, force: true })
  })

  const webui = boot.kernel.root.get('webui', true) as WebuiServiceImpl
  return { rootDir, configPath, secretsPath, boot, webui }
}

async function startEphemeralHttpServer(
  cleanups: Array<() => Promise<void>>,
  handler: http.RequestListener,
): Promise<number> {
  const mockServer = http.createServer(handler)
  await new Promise<void>((resolve) => mockServer.listen(0, TEST_HOST, () => resolve()))
  cleanups.push(() => new Promise<void>((resolve) => mockServer.close(() => resolve())))
  const serverAddress = mockServer.address() as { readonly port: number }
  return serverAddress.port
}

async function startMockModelsServer(
  cleanups: Array<() => Promise<void>>,
  modelCount: number,
): Promise<number> {
  return startEphemeralHttpServer(cleanups, (request, response) => {
    if (request.url === '/v1/models') {
      response.writeHead(HTTP_OK, { 'Content-Type': 'application/json' })
      response.end(
        JSON.stringify({
          data: Array.from({ length: modelCount }, (_, index) => ({
            id: `model-${String(index).padStart(2, '0')}`,
          })),
        }),
      )
      return
    }
    response.writeHead(HTTP_NOT_FOUND)
    response.end('not found')
  })
}

describe('Phase 1: onboardingStatus, llm/quickSetup, system plugin fallbacks, and dot-safe SPA routes', () => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup()
    }
  })

  it(
    'reports onboardingStatus, runs llm/quickSetup on v2 config, handles discovery fallback, and validates Anthropic apiKey',
    async () => {
      const harness = await createTempWebuiHarness(cleanups, {
        configData: createMinimalV2Config(),
        secrets: { 'existing.ref': 'sk-existing-ref-999' },
      })

      // Initially needsSetup is true (no configured LLM provider and 0 live models).
      const initialStatus = await invokeControlPlaneRpc<{
        readonly schemaVersion: 1 | 2
        readonly hasDb: boolean
        readonly hasAgent: boolean
        readonly hasLlmService: boolean
        readonly hasConfiguredLlmProvider: boolean
        readonly registeredModelCount: number
        readonly isDefaultModelAvailable: boolean
        readonly needsSetup: boolean
        readonly configuredProviders: readonly unknown[]
      }>(harness.webui, 'agent/onboardingStatus', {})
      expect(initialStatus.status).toBe(HTTP_OK)
      expect(initialStatus.json.ok).toBe(true)
      expect(initialStatus.json.result?.schemaVersion).toBe(2)
      expect(initialStatus.json.result?.needsSetup).toBe(true)
      expect(initialStatus.json.result?.hasConfiguredLlmProvider).toBe(false)
      expect(initialStatus.json.result?.registeredModelCount).toBe(0)
      expect(initialStatus.json.result?.isDefaultModelAvailable).toBe(false)

      // Invalid protocol rejected with 400.
      const invalidUrlResponse = await invokeControlPlaneRpc(harness.webui, 'llm/quickSetup', {
        protocol: 'openai-compatible',
        baseUrl: 'ftp://example.com/v1',
      })
      expect(invalidUrlResponse.status).toBe(HTTP_BAD_REQUEST)

      // Anthropic without apiKey rejected with 400.
      const anthropicMissingKeyResponse = await invokeControlPlaneRpc(
        harness.webui,
        'llm/quickSetup',
        {
          protocol: 'anthropic',
          baseUrl: 'https://api.anthropic.com',
        },
      )
      expect(anthropicMissingKeyResponse.status).toBe(HTTP_BAD_REQUEST)

      const mockServerPort = await startMockModelsServer(cleanups, MOCK_DISCOVERED_MODEL_COUNT)
      const quickSetupResponse = await invokeControlPlaneRpc<{
        readonly rev: number
        readonly entryId: string
        readonly packageName: string
        readonly sourceId: string
        readonly providerId: string
        readonly secretKey?: string
        readonly defaultModel: string
        readonly availableModels: readonly string[]
      }>(harness.webui, 'llm/quickSetup', {
        protocol: 'openai-compatible',
        baseUrl: `${TEST_BASE_URL}:${String(mockServerPort)}/v1`,
        apiKey: TEST_DEEPSEEK_API_KEY,
        sourceId: 'deepseek',
        displayName: 'DeepSeek',
      })
      expect(quickSetupResponse.status).toBe(HTTP_OK)
      expect(quickSetupResponse.json.ok).toBe(true)
      expect(quickSetupResponse.json.result?.entryId).toBe('llm')
      expect(quickSetupResponse.json.result?.packageName).toBe('@elysia-ai/plugin-llm')
      expect(quickSetupResponse.json.result?.sourceId).toBe('deepseek')
      expect(quickSetupResponse.json.result?.providerId).toBe('deepseek')
      expect(quickSetupResponse.json.result?.secretKey).toBe('llm_deepseek_api_key')
      expect(quickSetupResponse.json.result?.availableModels).toHaveLength(
        EXPECTED_MAX_AUTO_DISCOVERED_MODELS,
      )
      expect(quickSetupResponse.json.result?.defaultModel).toBe('deepseek/model-00')

      // Plaintext secret is stored in vault and referenced by ${secret:...}, never written raw to config.
      const configService = harness.boot.kernel.root.get('config', true) as ConfigServiceTestView
      expect(configService.getSecret('llm_deepseek_api_key')).toBe(TEST_DEEPSEEK_API_KEY)
      expect(harness.boot.kernel.redactor.redactString(`key=${TEST_DEEPSEEK_API_KEY}`)).toBe(
        'key=***',
      )
      const rawConfigText = await readFile(harness.configPath, 'utf8')
      expect(rawConfigText).not.toContain(TEST_DEEPSEEK_API_KEY)
      expect(rawConfigText).toContain(`\${secret:llm_deepseek_api_key}`)

      const llmEntry = configService
        .getSnapshot()
        .data.entries.find((entry) => entry.plugin === '@elysia-ai/plugin-llm')
      const llmSources = llmEntry?.config?.sources as Array<Record<string, unknown>> | undefined
      expect(llmEntry?.id).toBe('llm')
      expect(llmSources).toHaveLength(1)
      expect(llmSources?.[0]?.sourceId).toBe('deepseek')
      expect(llmSources?.[0]?.baseUrl).toBe(`${TEST_BASE_URL}:${String(mockServerPort)}`)
      expect(llmSources?.[0]?.protocols).toEqual([
        { protocolId: 'openai-chat-completions', enabled: true },
      ])

      // Agent core entry was created because v2 config had no agent entry.
      const agentEntry = configService
        .getSnapshot()
        .data.entries.find((entry) => entry.plugin === '@elysia-ai/plugin-agent')
      expect(agentEntry?.id).toBe('core-agent')
      expect(agentEntry?.config?.defaultModel).toBe('deepseek/model-00')

      // Re-running quickSetup updates existing source in-place rather than duplicating entry or source.
      const updateResponse = await invokeControlPlaneRpc<{
        readonly entryId: string
        readonly secretKey?: string
        readonly defaultModel: string
      }>(harness.webui, 'llm/quickSetup', {
        protocol: 'openai-compatible',
        baseUrl: `${TEST_BASE_URL}:${String(mockServerPort)}/v1`,
        apiKey: `\${secret:existing.ref}`,
        providerId: 'deepseek',
        modelId: 'deepseek/deepseek-chat',
      })
      expect(updateResponse.status).toBe(HTTP_OK)
      expect(updateResponse.json.result?.entryId).toBe('llm')
      expect(updateResponse.json.result?.secretKey).toBeUndefined()
      expect(updateResponse.json.result?.defaultModel).toBe('deepseek/deepseek-chat')
      expect(
        configService
          .getSnapshot()
          .data.entries.filter((entry) => entry.plugin === '@elysia-ai/plugin-llm'),
      ).toHaveLength(1)

      // Discovery failure falls back gracefully to default model and appends second source into sources[].
      const fallbackResponse = await invokeControlPlaneRpc<{
        readonly entryId: string
        readonly defaultModel: string
        readonly providerId: string
      }>(harness.webui, 'llm/quickSetup', {
        protocol: 'anthropic',
        baseUrl: `${TEST_BASE_URL}:1`,
        apiKey: 'sk-ant-fallback-test-1234',
        setAsDefault: false,
      })
      expect(fallbackResponse.status).toBe(HTTP_OK)
      expect(fallbackResponse.json.result?.entryId).toBe('llm')
      expect(fallbackResponse.json.result?.providerId).toBe('anthropic')
      expect(fallbackResponse.json.result?.defaultModel).toBe('deepseek/deepseek-chat')
      const updatedLlmEntry = configService
        .getSnapshot()
        .data.entries.find((entry) => entry.id === 'llm')
      const updatedSources = updatedLlmEntry?.config?.sources as
        | Array<Record<string, unknown>>
        | undefined
      expect(updatedSources).toHaveLength(2)
      const anthropicSource = updatedSources?.find((source) => source.sourceId === 'anthropic')
      expect(anthropicSource?.models).toEqual(['claude-sonnet-4-5'])

      // onboardingStatus now sees configured enabled providers with masked apiKey.
      const afterStatus = await invokeControlPlaneRpc<{
        readonly needsSetup: boolean
        readonly hasConfiguredLlmProvider: boolean
        readonly configuredProviders: readonly {
          readonly providerId: string
          readonly hasApiKey: boolean
          readonly enabled: boolean
        }[]
      }>(harness.webui, 'agent/onboardingStatus', {})
      expect(afterStatus.status).toBe(HTTP_OK)
      expect(afterStatus.json.result?.hasConfiguredLlmProvider).toBe(true)
      expect(afterStatus.json.result?.needsSetup).toBe(false)
      expect(
        afterStatus.json.result?.configuredProviders.every((provider) => provider.hasApiKey),
      ).toBe(true)
    },
    QUICK_SETUP_TEST_TIMEOUT_MS,
  )

  it('supports schemaVersion 1 quickSetup patching agent.defaultModel and exposes all 5 built-in system plugins with virtual entries', async () => {
    const harness = await createTempWebuiHarness(cleanups, {
      configData: {
        schemaVersion: 1,
        strictSecrets: true,
        webui: {
          auth: { mode: 'token', adminToken: `\${secret:webui.admin_token}` },
        },
        agent: {
          defaultModel: 'openai/gpt-4.1',
        },
        entries: [],
      },
    })

    // All 5 built-in system plugins appear in catalog with isInstalled: true and virtual v1 entries.
    const catalogResponse = await invokeControlPlaneRpc<{
      readonly schemaVersion: 1 | 2
      readonly items: readonly {
        readonly packageName: string
        readonly version: string
        readonly isInstalled: boolean
        readonly isOfficial: boolean
        readonly manifest: { readonly displayName: string }
        readonly entries: readonly { readonly id: string; readonly enabled: boolean }[]
      }[]
    }>(harness.webui, 'plugins/catalog', {})
    expect(catalogResponse.status).toBe(HTTP_OK)
    expect(catalogResponse.json.result?.schemaVersion).toBe(1)

    for (const spec of SYSTEM_PLUGIN_BRIDGE_SPECS) {
      const catalogItem = catalogResponse.json.result?.items.find(
        (candidate) => candidate.packageName === spec.packageName,
      )
      expect(catalogItem).toBeDefined()
      expect(catalogItem?.isInstalled).toBe(true)
      expect(catalogItem?.isOfficial).toBe(true)
      expect(catalogItem?.version).not.toBe('uninstalled')
      expect(catalogItem?.manifest.displayName.length).toBeGreaterThan(0)
      expect(catalogItem?.entries[0]?.id).toBe(spec.defaultEntryId)
      expect(catalogItem?.entries[0]?.enabled).toBe(true)

      const detailResponse = await invokeControlPlaneRpc<{
        readonly packageName: string
        readonly isInstalled: boolean
        readonly version: string
        readonly entries: readonly { readonly id: string }[]
      }>(harness.webui, 'plugins/getDetail', { pluginOrEntryId: spec.packageName })
      expect(detailResponse.status).toBe(HTTP_OK)
      expect(detailResponse.json.result?.isInstalled).toBe(true)
      expect(detailResponse.json.result?.version).not.toBe('uninstalled')
      expect(detailResponse.json.result?.entries[0]?.id).toBe(spec.defaultEntryId)
    }

    // quickSetup on v1 patches ['agent', 'defaultModel'] cleanly.
    const setupResponse = await invokeControlPlaneRpc<{
      readonly sourceId: string
      readonly providerId: string
      readonly defaultModel: string
    }>(harness.webui, 'llm/quickSetup', {
      protocol: 'openai-responses',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-openai-v1-test-123456',
      modelId: 'gpt-4.1-mini',
    })
    expect(setupResponse.status).toBe(HTTP_OK)
    expect(setupResponse.json.result?.sourceId).toBe('openai')
    expect(setupResponse.json.result?.providerId).toBe('openai')
    expect(setupResponse.json.result?.defaultModel).toBe('openai/gpt-4.1-mini')

    const configService = harness.boot.kernel.root.get('config', true) as ConfigServiceTestView
    expect(configService.getSnapshot().data.agent.defaultModel).toBe('openai/gpt-4.1-mini')
    const llmEntry = configService.getSnapshot().data.entries.find((entry) => entry.id === 'llm')
    const llmSources = llmEntry?.config?.sources as Array<Record<string, unknown>> | undefined
    expect(llmSources?.[0]?.baseUrl).toBe('https://api.openai.com')
    expect(llmSources?.[0]?.protocols).toEqual([{ protocolId: 'openai-responses', enabled: true }])
  })

  it('discovers and configures google-generate-content (/v1beta/models with x-goog-api-key) and projects llm/listModels capabilities', async () => {
    const geminiPort = await startEphemeralHttpServer(cleanups, (request, response) => {
      if (
        request.url === '/v1beta/models' &&
        request.headers['x-goog-api-key'] === TEST_GEMINI_API_KEY
      ) {
        response.writeHead(HTTP_OK, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({
            models: [
              {
                name: 'models/gemini-2.5-flash',
                displayName: 'Gemini 2.5 Flash',
                inputTokenLimit: GEMINI_CONTEXT_WINDOW,
              },
              {
                name: 'models/gemini-2.5-pro',
                displayName: 'Gemini 2.5 Pro',
                inputTokenLimit: GEMINI_CONTEXT_WINDOW,
              },
            ],
          }),
        )
        return
      }
      if (request.url === '/custom/models') {
        response.writeHead(HTTP_OK, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({
            models: [{ name: 'models/gemini-verbatim' }],
          }),
        )
        return
      }
      response.writeHead(HTTP_NOT_FOUND)
      response.end('not found')
    })

    const harness = await createTempWebuiHarness(cleanups, {
      configData: createMinimalV2Config(),
    })

    // Missing API key rejected for google-generate-content.
    const missingKey = await invokeControlPlaneRpc(harness.webui, 'llm/quickSetup', {
      protocol: 'google-generate-content',
      baseUrl: `${TEST_BASE_URL}:${String(geminiPort)}/v1beta`,
    })
    expect(missingKey.status).toBe(HTTP_BAD_REQUEST)

    // Non-verbatim /v1beta suffix is deduplicated to /v1beta/models with x-goog-api-key header.
    const discoverResponse = await invokeControlPlaneRpc<{
      readonly endpoint: string
      readonly items: readonly { readonly id: string }[]
    }>(harness.webui, 'llm/discoverModels', {
      protocol: 'google-generate-content',
      baseUrl: `${TEST_BASE_URL}:${String(geminiPort)}/v1beta`,
      apiKey: TEST_GEMINI_API_KEY,
    })
    expect(discoverResponse.status).toBe(HTTP_OK)
    expect(discoverResponse.json.result?.endpoint).toBe(
      `${TEST_BASE_URL}:${String(geminiPort)}/v1beta/models`,
    )
    expect(discoverResponse.json.result?.items.map((model) => model.id)).toEqual([
      'gemini-2.5-flash',
      'gemini-2.5-pro',
    ])

    // Trailing-slash verbatim mode is left untouched.
    const verbatimDiscover = await invokeControlPlaneRpc<{
      readonly endpoint: string
      readonly items: readonly { readonly id: string }[]
    }>(harness.webui, 'llm/discoverModels', {
      protocol: 'google-generate-content',
      baseUrl: `${TEST_BASE_URL}:${String(geminiPort)}/custom/models/`,
      apiKey: TEST_GEMINI_API_KEY,
    })
    expect(verbatimDiscover.status).toBe(HTTP_OK)
    expect(verbatimDiscover.json.result?.endpoint).toBe(
      `${TEST_BASE_URL}:${String(geminiPort)}/custom/models`,
    )
    expect(verbatimDiscover.json.result?.items.map((model) => model.id)).toEqual([
      'gemini-verbatim',
    ])

    // Quick setup persists @elysia-ai/plugin-llm entry with google-generate-content protocol.
    const setupResponse = await invokeControlPlaneRpc<{
      readonly packageName: string
      readonly sourceId: string
      readonly defaultModel: string
      readonly entryId: string
    }>(harness.webui, 'llm/quickSetup', {
      protocol: 'google-generate-content',
      baseUrl: `${TEST_BASE_URL}:${String(geminiPort)}/v1beta`,
      apiKey: TEST_GEMINI_API_KEY,
    })
    expect(setupResponse.status).toBe(HTTP_OK)
    expect(setupResponse.json.result?.packageName).toBe('@elysia-ai/plugin-llm')
    expect(setupResponse.json.result?.sourceId).toBe('gemini')
    expect(setupResponse.json.result?.entryId).toBe('llm')
    expect(setupResponse.json.result?.defaultModel).toBe('gemini/gemini-2.5-flash')

    // llm/listModels projects nested capabilities.* fields and source/protocol metadata.
    const disposeLlm = harness.boot.kernel.root.provide('llm', {
      listModels: () => [
        {
          id: 'gemini/gemini-2.5-flash',
          providerId: 'gemini',
          displayName: 'Gemini 2.5 Flash',
          capabilities: {
            contextWindow: GEMINI_CONTEXT_WINDOW,
            maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS,
            supportsTools: true,
            supportsVision: true,
            supportsThinking: true,
          },
        },
      ],
    })
    cleanups.push(async () => disposeLlm())

    const listModelsResponse = await invokeControlPlaneRpc<{
      readonly defaultModel: string
      readonly items: readonly {
        readonly id: string
        readonly sourceDisplayName?: string
        readonly protocolId?: string
        readonly contextWindow?: number
        readonly maxOutputTokens?: number
        readonly supportsTools?: boolean
        readonly supportsVision?: boolean
        readonly supportsReasoning?: boolean
      }[]
    }>(harness.webui, 'llm/listModels', {})
    expect(listModelsResponse.status).toBe(HTTP_OK)
    // Configured default model is offline, so llm/listModels self-heals to the first online model.
    expect(listModelsResponse.json.result?.defaultModel).toBe('gemini/gemini-2.5-flash')
    expect(listModelsResponse.json.result?.items[0]).toEqual({
      id: 'gemini/gemini-2.5-flash',
      providerId: 'gemini',
      modelName: 'gemini-2.5-flash',
      displayName: 'Gemini 2.5 Flash',
      sourceDisplayName: 'Google Gemini',
      protocolId: 'google-generate-content',
      contextWindow: GEMINI_CONTEXT_WINDOW,
      maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS,
      supportsTools: true,
      supportsVision: true,
      supportsReasoning: true,
    })

    // llm/setDefaultModel rejects unknown models with 400 and persists live models.
    const unknownDefaultResponse = await invokeControlPlaneRpc(
      harness.webui,
      'llm/setDefaultModel',
      {
        modelId: 'gemini/non-existent-model',
      },
    )
    expect(unknownDefaultResponse.status).toBe(HTTP_BAD_REQUEST)
    expect(unknownDefaultResponse.json.error?.message).toContain('未在当前可用模型列表中')

    const validDefaultResponse = await invokeControlPlaneRpc<{
      readonly defaultModel: string
      readonly rev: number
    }>(harness.webui, 'llm/setDefaultModel', {
      modelId: 'gemini/gemini-2.5-flash',
    })
    expect(validDefaultResponse.status).toBe(HTTP_OK)
    expect(validDefaultResponse.json.result?.defaultModel).toBe('gemini/gemini-2.5-flash')
    expect(validDefaultResponse.json.result?.rev).toBeGreaterThanOrEqual(1)
  })

  it('migrates legacy plugin-llm config preserving customProtocols on quickSetup and treats empty sources[] as unconfigured', async () => {
    const harness = await createTempWebuiHarness(cleanups, {
      configData: createMinimalV2Config([
        {
          id: 'llm',
          plugin: '@elysia-ai/plugin-llm',
          enabled: true,
          config: {},
        },
      ]),
      secrets: { legacy_key: 'sk-legacy-123' },
    })

    // Empty config {} has 0 sources -> needsSetup is true
    const emptyStatus = await invokeControlPlaneRpc<{
      readonly hasConfiguredLlmProvider: boolean
      readonly needsSetup: boolean
      readonly configuredProviders: readonly unknown[]
    }>(harness.webui, 'agent/onboardingStatus', {})
    expect(emptyStatus.status).toBe(HTTP_OK)
    expect(emptyStatus.json.result?.hasConfiguredLlmProvider).toBe(false)
    expect(emptyStatus.json.result?.needsSetup).toBe(true)
    expect(emptyStatus.json.result?.configuredProviders).toEqual([])

    // Patch entry with legacy single-source config + customProtocols
    const configService = harness.boot.kernel.root.get('config', true) as ConfigServiceTestView
    const snapshotRev = (configService.getSnapshot() as unknown as { readonly rev: number }).rev
    await invokeControlPlaneRpc(harness.webui, 'plugins/updateEntry', {
      expectedRev: snapshotRev,
      entryId: 'llm',
      patch: {
        config: {
          sourceId: 'legacy-src',
          displayName: 'Legacy Channel',
          baseUrl: 'https://legacy.example.com',
          apiKey: `\${secret:legacy_key}`,
          protocols: [{ protocolId: 'openai-chat-completions', enabled: true }],
          models: ['legacy-1'],
          customProtocols: {
            'my-custom': { id: 'my-custom', name: 'My Custom' },
          },
        },
      },
    })

    // quickSetup with a second source migrates legacy config to sources[] and preserves customProtocols
    const setupResponse = await invokeControlPlaneRpc<{ readonly entryId: string }>(
      harness.webui,
      'llm/quickSetup',
      {
        protocol: 'openai-chat-completions',
        baseUrl: 'https://second.example.com',
        apiKey: 'sk-second-key-1234',
        sourceId: 'second-src',
        modelId: 'second-model',
      },
    )
    expect(setupResponse.status).toBe(HTTP_OK)
    expect(setupResponse.json.result?.entryId).toBe('llm')

    const llmEntry = configService.getSnapshot().data.entries.find((entry) => entry.id === 'llm')
    const sources = llmEntry?.config?.sources as Array<Record<string, unknown>> | undefined
    expect(sources?.map((source) => source.sourceId)).toEqual(['legacy-src', 'second-src'])
    expect(llmEntry?.config?.customProtocols).toEqual({
      'my-custom': { id: 'my-custom', name: 'My Custom' },
    })
  })

  it('serves SPA index.html for dot-containing plugin/client routes while returning 404 for missing static assets', async () => {
    const harness = await createTempWebuiHarness(cleanups, {
      shouldIncludeClientDist: true,
      configData: createMinimalV2Config(),
    })

    for (const spaPath of [
      '/plugin/my.custom.plugin',
      '/plugin/@elysia-ai%2Fplugin-webui',
      '/plugin/my.plugin.js',
      '/plugins/foo.bar',
      '/system/v1.0',
      '/setup',
    ]) {
      const spaResponse = await harness.webui.honoApp.request(`${TEST_BASE_URL}${spaPath}`, {
        headers: { Host: TEST_HOST },
      })
      expect(spaResponse.status, spaPath).toBe(HTTP_OK)
      expect(spaResponse.headers.get('content-type')).toContain('text/html')
    }

    for (const assetPath of [
      '/assets/missing.js',
      '/missing.css',
      '/missing.map',
      '/favicon.ico',
      '/bundle.wasm',
    ]) {
      const assetResponse = await harness.webui.honoApp.request(`${TEST_BASE_URL}${assetPath}`, {
        headers: { Host: TEST_HOST },
      })
      expect(assetResponse.status, assetPath).toBe(HTTP_NOT_FOUND)
    }
  })

  it('exposes configuredDefaultModel & isConfiguredDefaultOnline on llm/listModels and auto-reconciles offline defaultModel on plugin-llm save', async () => {
    const harness = await createTempWebuiHarness(cleanups, {
      configData: createMinimalV2Config([
        {
          id: 'core-agent',
          plugin: '@elysia-ai/plugin-agent',
          enabled: true,
          config: { defaultModel: 'stale-provider/offline-model' },
        },
        {
          id: 'llm',
          plugin: '@elysia-ai/plugin-llm',
          enabled: true,
          config: {
            sources: [
              {
                sourceId: 'live-src',
                baseUrl: 'https://api.example.com',
                models: ['live-model'],
              },
            ],
          },
        },
      ]),
    })

    const disposeLlm = harness.boot.kernel.root.provide('llm', {
      listModels: () => [
        {
          id: 'live-src/live-model',
          providerId: 'live-src',
          displayName: 'Live Model',
        },
      ],
    })
    cleanups.push(async () => disposeLlm())

    const initialModels = await invokeControlPlaneRpc<{
      readonly defaultModel: string
      readonly configuredDefaultModel?: string
      readonly isConfiguredDefaultOnline?: boolean
      readonly items: readonly { readonly id: string }[]
    }>(harness.webui, 'llm/listModels', {})
    expect(initialModels.status).toBe(HTTP_OK)
    expect(initialModels.json.result?.configuredDefaultModel).toBe('stale-provider/offline-model')
    expect(initialModels.json.result?.isConfiguredDefaultOnline).toBe(false)
    expect(initialModels.json.result?.defaultModel).toBe('live-src/live-model')

    const configService = harness.boot.kernel.root.get('config', true) as ConfigServiceTestView
    const currentRev = (configService.getSnapshot() as unknown as { readonly rev: number }).rev

    // dryRun must NOT reconcile defaultModel.
    const dryRunResponse = await invokeControlPlaneRpc(harness.webui, 'plugins/updateEntry', {
      expectedRev: currentRev,
      entryId: 'llm',
      dryRun: true,
      patch: {
        config: {
          sources: [
            {
              sourceId: 'live-src',
              baseUrl: 'https://api.example.com',
              models: ['live-model'],
            },
          ],
        },
      },
    })
    expect(dryRunResponse.status).toBe(HTTP_OK)
    expect(configService.getSnapshot().data.agent.defaultModel).toBe('stale-provider/offline-model')

    // Real save on @elysia-ai/plugin-llm auto-reconciles offline defaultModel to the live model.
    const saveResponse = await invokeControlPlaneRpc(harness.webui, 'plugins/updateEntry', {
      expectedRev: currentRev,
      entryId: 'llm',
      patch: {
        config: {
          sources: [
            {
              sourceId: 'live-src',
              baseUrl: 'https://api.example.com',
              models: ['live-model'],
            },
          ],
        },
      },
    })
    expect(saveResponse.status).toBe(HTTP_OK)
    expect(configService.getSnapshot().data.agent.defaultModel).toBe('live-src/live-model')

    const afterModels = await invokeControlPlaneRpc<{
      readonly defaultModel: string
      readonly configuredDefaultModel?: string
      readonly isConfiguredDefaultOnline?: boolean
    }>(harness.webui, 'llm/listModels', {})
    expect(afterModels.json.result?.configuredDefaultModel).toBe('live-src/live-model')
    expect(afterModels.json.result?.isConfiguredDefaultOnline).toBe(true)
    expect(afterModels.json.result?.defaultModel).toBe('live-src/live-model')
  })
})
