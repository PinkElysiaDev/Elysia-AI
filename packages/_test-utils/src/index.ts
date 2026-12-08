/**
 * Public entrypoint for `@elysia-ai/test-utils`: anti-fragile workspace, isolated
 * kernel, in-memory SQLite database, typed event-wait helper, controllable
 * `MockAdapter`/`MockBot`, and scripted `MockLlmProvider` test fixtures.
 */

export {
  type CreateMemoryDbOptions,
  createMemoryDb,
  type MemoryDbFixture,
} from './db.ts'
export {
  type CreateTestKernelOptions,
  createTestKernel,
  type TestKernelFixture,
  type WaitForEventOptions,
  waitForEvent,
} from './kernel.ts'
export {
  type CreateMockAdapterOptions,
  createMockAdapter,
  DEFAULT_MOCK_BOT_CAPABILITIES,
  type InjectInteractionInput,
  type InjectMessageInput,
  MockAdapter,
  type MockAdapterFixture,
  MockBot,
  type MockBotOptions,
  type MockDeletedMessage,
  type MockEditedMessage,
  type MockSendInterceptor,
  type MockSentMessage,
  type WaitForSentMessageOptions,
} from './mock-adapter.ts'
export {
  type CapturedLlmRequest,
  type CreateMockLlmProviderOptions,
  createMockLlmProvider,
  type MockLlmProvider,
  type MockLlmScriptedTurn,
  type MockLlmToolCallSpec,
} from './mock-llm.ts'
export {
  type CreateTempWorkspaceOptions,
  createTempWorkspace,
  type TempWorkspace,
} from './workspace.ts'

/** Canonical internal workspace package identifier for `@elysia-ai/test-utils`. */
export const TEST_UTILS_PACKAGE_NAME = '@elysia-ai/test-utils' as const
