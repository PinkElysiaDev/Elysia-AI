/**
 * Public entrypoint for `@elysia-ai/test-utils`: anti-fragile workspace, isolated
 * kernel, in-memory SQLite database, and typed event-wait test fixtures.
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
  type CreateTempWorkspaceOptions,
  createTempWorkspace,
  type TempWorkspace,
} from './workspace.ts'

/** Canonical internal workspace package identifier for `@elysia-ai/test-utils`. */
export const TEST_UTILS_PACKAGE_NAME = '@elysia-ai/test-utils' as const
