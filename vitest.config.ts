import { defineConfig } from 'vitest/config'

const TEST_INCLUDE_PATTERNS = [
  'packages/*/test/**/*.test.{ts,tsx}',
  'plugins/*/test/**/*.test.{ts,tsx}',
  'apps/*/test/**/*.test.ts',
  'tests/integration/**/*.test.ts',
]

const COVERAGE_REPORTERS = ['text', 'lcov', 'json-summary']

const COVERAGE_INCLUDE_PATTERNS = ['packages/*/src/**/*.{ts,tsx}', 'apps/cli/src/**/*.ts']

const COVERAGE_EXCLUDE_PATTERNS = [
  '**/types.ts',
  '**/*.d.ts',
  'packages/_test-utils/**',
  'packages/webui-client/**',
]

// Tiered coverage gates aligned with docs/50-engineering/50-testing-and-quality.md (G3):
// - Global core business logic floor >= 75% (lines/statements/functions)
// - Security & invariant paths (including filters & turn-machine) >= 90% (lines/statements/functions)
const GLOBAL_COVERAGE_THRESHOLDS = {
  lines: 75,
  statements: 75,
  functions: 75,
  branches: 65,
}

const CORE_SECURITY_COVERAGE_THRESHOLDS = {
  'packages/runtime/src/filters/**/*.ts': {
    lines: 90,
    statements: 90,
    functions: 90,
    branches: 80,
  },
  'packages/runtime/src/permissions/**/*.ts': {
    lines: 90,
    statements: 90,
    functions: 90,
    branches: 80,
  },
  'packages/agent/src/tools/**/*.ts': {
    lines: 90,
    statements: 90,
    functions: 90,
    branches: 80,
  },
  'packages/agent/src/loop/turn-machine.ts': {
    lines: 90,
    statements: 90,
    functions: 90,
    branches: 80,
  },
  'packages/agent/src/session/recovery.ts': {
    lines: 90,
    statements: 90,
    functions: 90,
    branches: 85,
  },
  'packages/agent/src/session/projection.ts': {
    lines: 90,
    statements: 90,
    functions: 90,
    branches: 80,
  },
  'packages/kernel/src/config/**/*.ts': {
    lines: 90,
    statements: 90,
    functions: 90,
    branches: 80,
  },
  'packages/kernel/src/logging/redactor.ts': {
    lines: 90,
    statements: 90,
    functions: 90,
    branches: 80,
  },
  'packages/kernel/src/loader/when-evaluator.ts': {
    lines: 90,
    statements: 90,
    functions: 90,
    branches: 90,
  },
}

const DEFAULT_TEST_TIMEOUT_MS = 15_000

export default defineConfig({
  test: {
    include: TEST_INCLUDE_PATTERNS,
    environment: 'node',
    passWithNoTests: false,
    testTimeout: DEFAULT_TEST_TIMEOUT_MS,
    coverage: {
      provider: 'v8',
      reporter: COVERAGE_REPORTERS,
      include: COVERAGE_INCLUDE_PATTERNS,
      exclude: COVERAGE_EXCLUDE_PATTERNS,
      thresholds: {
        ...GLOBAL_COVERAGE_THRESHOLDS,
        ...CORE_SECURITY_COVERAGE_THRESHOLDS,
      },
    },
  },
})
