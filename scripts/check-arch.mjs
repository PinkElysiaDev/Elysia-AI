#!/usr/bin/env node
/**
 * Architecture boundary and erasable-TypeScript gate entrypoint.
 *
 * Thin wrapper delegating to `scripts/check-deps.mjs` so CLI invocations matching
 * `docs/50-engineering/50-testing-and-quality.md` (`node scripts/check-arch.mjs`)
 * share a single AST checker implementation.
 *
 * Usage:
 *   node scripts/check-arch.mjs
 *   node scripts/check-arch.mjs --root <workspace-dir>
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { auditRepository, RULE_CODES, runCheckDepsCli } from './check-deps.mjs'

export { auditRepository, RULE_CODES, runCheckDepsCli }

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isMainModule) {
  process.exit(runCheckDepsCli())
}
