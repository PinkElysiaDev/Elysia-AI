import { describe, expect, it } from 'vitest'
import { CONFIG_ERROR_DOMAIN, ConfigErrorCode, WhenEvalError } from '../src/config/types.ts'
import {
  compileWhenExpression,
  isSensitiveWhenEnvKey,
  isWhenExpressionSatisfied,
  MAX_WHEN_AST_NODES,
  MAX_WHEN_NESTING_DEPTH,
  MAX_WHEN_SOURCE_LENGTH,
  type WhenEvalContext,
} from '../src/loader/when-evaluator.ts'

const HTTP_BAD_REQUEST = 400
const NODE_MAJOR_CURRENT = 24
const NODE_MAJOR_OLDER = 20
const EXCEEDING_DEPTH = MAX_WHEN_NESTING_DEPTH + 1
const EXCEEDING_CHAIN_CLAUSES = 35
const NODES_PER_CHAINED_CLAUSE = 2
const EXCEEDING_SOURCE_PADDING = MAX_WHEN_SOURCE_LENGTH + 16
const TEMPLATE_LITERAL_INJECTION_EXPR = `${'`$'}{env.NODE_ENV}${'`'}`

const BASE_CONTEXT: WhenEvalContext = {
  env: {
    NODE_ENV: 'production',
    DEPLOY_REGION: 'ap-east',
    QUOTED_VALUE: 'a"b\\c\nline2',
  },
  platform: 'linux',
  arch: 'x64',
  nodeMajor: NODE_MAJOR_CURRENT,
  mode: 'prod',
  features: {
    voice: true,
    beta: false,
  },
}

const MALICIOUS_AND_INVALID_EXPRESSIONS: readonly {
  readonly label: string
  readonly expr: string
}[] = [
  { label: 'direct process.exit call', expr: 'process.exit(1)' },
  { label: 'constructor RCE chain', expr: "constructor.constructor('return process')()" },
  { label: 'env __proto__ access', expr: 'env.__proto__' },
  { label: 'env constructor access', expr: 'env.constructor' },
  { label: 'env prototype access', expr: 'env.prototype' },
  { label: 'features __proto__ access', expr: 'features.__proto__' },
  { label: 'features constructor access', expr: 'features.constructor' },
  { label: 'bare __proto__ identifier', expr: '__proto__' },
  { label: 'bare constructor identifier', expr: 'constructor' },
  { label: 'bare prototype identifier', expr: 'prototype' },
  { label: 'globalThis access', expr: 'globalThis' },
  { label: 'eval function call', expr: "eval('1 + 1')" },
  { label: 'whitelisted root function call', expr: 'platform()' },
  { label: 'env member function call', expr: 'env.NODE_ENV()' },
  { label: 'grouped expression function call', expr: '(true)()' },
  { label: 'scalar root member access', expr: 'platform.length' },
  { label: 'deep member access on env', expr: 'env.NODE_ENV.toString' },
  { label: 'bracket property access on env', expr: "env['NODE_ENV']" },
  { label: 'bracket __proto__ access', expr: "env['__proto__']" },
  { label: 'bare env root without property', expr: 'env' },
  { label: 'bare features root without property', expr: 'features' },
  { label: 'template literal injection', expr: TEMPLATE_LITERAL_INJECTION_EXPR },
  { label: 'missing comparison right-hand operand', expr: 'platform === ' },
  { label: 'assignment operator', expr: "mode = 'dev'" },
  { label: 'semicolon statement separator', expr: 'true; false' },
  { label: 'single bitwise ampersand', expr: 'true & false' },
  { label: 'single bitwise pipe', expr: 'true | false' },
  { label: 'empty expression', expr: '' },
  { label: 'whitespace-only expression', expr: '   \t\n  ' },
  { label: 'unterminated string literal', expr: "platform === 'linux" },
  { label: 'invalid string escape sequence', expr: "platform === '\\x41'" },
  { label: 'malformed decimal number', expr: 'nodeMajor === 24.1.2' },
  { label: 'trailing decimal point', expr: 'nodeMajor === 24.' },
  { label: 'non-array rhs for in operator', expr: 'platform in env.DEPLOY_REGION' },
  { label: 'non-literal element inside array', expr: 'platform in [mode]' },
  { label: 'unclosed parenthesis', expr: "(platform === 'linux'" },
  { label: 'trailing garbage token', expr: 'true false' },
  { label: 'unclosed array literal', expr: "platform in ['linux', 'darwin'" },
]

function buildNestedParens(depth: number): string {
  return `${'('.repeat(depth)}true${')'.repeat(depth)}`
}

function buildChainedUnaryNot(depth: number): string {
  return `${'!'.repeat(depth)}true`
}

describe('when-evaluator whitelisted expression engine', () => {
  it('evaluates whitelisted roots, comparisons, arrays, escapes, and logical chains', () => {
    expect(isWhenExpressionSatisfied("env.NODE_ENV !== 'test'", BASE_CONTEXT)).toBe(true)
    expect(isWhenExpressionSatisfied("env.MISSING_VAR === 'yes'", BASE_CONTEXT)).toBe(false)
    expect(isWhenExpressionSatisfied('!env.MISSING_VAR', BASE_CONTEXT)).toBe(true)
    expect(isWhenExpressionSatisfied("platform in ['linux', 'darwin',]", BASE_CONTEXT)).toBe(true)
    expect(isWhenExpressionSatisfied("platform in ['win32']", BASE_CONTEXT)).toBe(false)
    expect(isWhenExpressionSatisfied('platform in []', BASE_CONTEXT)).toBe(false)
    expect(isWhenExpressionSatisfied("arch == 'x64' && mode != 'dev'", BASE_CONTEXT)).toBe(true)
    expect(isWhenExpressionSatisfied('nodeMajor >= 24 && nodeMajor < 25', BASE_CONTEXT)).toBe(true)
    expect(isWhenExpressionSatisfied('nodeMajor <= 24 && nodeMajor > 20', BASE_CONTEXT)).toBe(true)
    expect(isWhenExpressionSatisfied('features.voice && !features.beta', BASE_CONTEXT)).toBe(true)
    expect(isWhenExpressionSatisfied('features.unregistered', BASE_CONTEXT)).toBe(false)
    expect(
      isWhenExpressionSatisfied(
        '(platform === "win32" || features.voice) && env.QUOTED_VALUE === "a\\"b\\\\c\\nline2"',
        BASE_CONTEXT,
      ),
    ).toBe(true)
  })

  it('compiles once and evaluates cleanly across multiple contexts without prototype leakage', () => {
    const compiled = compileWhenExpression(
      "mode === 'prod' && platform in ['linux', 'darwin'] && nodeMajor >= 24",
    )
    expect(compiled.source).toContain('nodeMajor >= 24')
    expect(compiled.evaluate(BASE_CONTEXT)).toBe(true)
    expect(
      compiled.evaluate({
        ...BASE_CONTEXT,
        nodeMajor: NODE_MAJOR_OLDER,
      }),
    ).toBe(false)

    // Object.hasOwn prevents inherited Object.prototype keys from resolving as truthy.
    expect(isWhenExpressionSatisfied('!env.toString && !features.valueOf', BASE_CONTEXT)).toBe(true)
  })

  it.each(MALICIOUS_AND_INVALID_EXPRESSIONS)(
    'rejects disallowed or malformed expression: $label',
    ({ expr }) => {
      try {
        compileWhenExpression(expr)
        expect.unreachable(`Expected WhenEvalError for expression: ${expr}`)
      } catch (error: unknown) {
        expect(error).toBeInstanceOf(WhenEvalError)
        expect(error).toBeInstanceOf(Error)
        const evalError = error as WhenEvalError
        expect(evalError.code).toBe(ConfigErrorCode.VALIDATION_FAILED)
        expect(evalError.domain).toBe(CONFIG_ERROR_DOMAIN)
        expect(evalError.httpStatus).toBe(HTTP_BAD_REQUEST)
        expect(evalError.retryable).toBe(false)
        expect(evalError.source).toBe(expr)
        expect(evalError.reason.length).toBeGreaterThan(0)
      }
    },
  )

  it('enforces maximum nesting depth (8), AST node count (64), and source length limits', () => {
    expect(isWhenExpressionSatisfied(buildNestedParens(MAX_WHEN_NESTING_DEPTH), BASE_CONTEXT)).toBe(
      true,
    )
    expect(() => compileWhenExpression(buildNestedParens(EXCEEDING_DEPTH))).toThrow(WhenEvalError)
    expect(() => compileWhenExpression(buildChainedUnaryNot(EXCEEDING_DEPTH))).toThrow(
      WhenEvalError,
    )

    // 35 clauses joined by && produce 35 + 34 = 69 > MAX_WHEN_AST_NODES (64) nodes.
    const oversizedChain = Array.from({ length: EXCEEDING_CHAIN_CLAUSES }, () => 'true').join(
      ' && ',
    )
    expect(EXCEEDING_CHAIN_CLAUSES * NODES_PER_CHAINED_CLAUSE - 1).toBeGreaterThan(
      MAX_WHEN_AST_NODES,
    )
    expect(() => compileWhenExpression(oversizedChain)).toThrow(WhenEvalError)

    const oversizedSource = `'${'a'.repeat(EXCEEDING_SOURCE_PADDING)}'`
    expect(() => compileWhenExpression(oversizedSource)).toThrow(WhenEvalError)
  })

  it('hides sensitive environment variables while preserving safe runtime env vars', () => {
    const contextWithSecrets: WhenEvalContext = {
      ...BASE_CONTEXT,
      env: {
        NODE_ENV: 'production',
        ELYSIA_MODE: 'vtuber',
        CI: 'true',
        TZ: 'Asia/Shanghai',
        LANG: 'zh_CN.UTF-8',
        OPENAI_API_KEY: 'sk-openai-live-secret',
        OPENAI_ORG_ID: 'org-secret-123',
        ANTHROPIC_API_KEY: 'sk-ant-live-secret',
        DATABASE_URL: 'postgres://admin:pass@db.internal:5432/elysia',
        MY_SECRET_TOKEN: 'tok-live-secret',
        AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
        AWS_SECRET_ACCESS_KEY: 'aws-secret-value',
        DB_PASSWORD: 'db-secret-password',
        SIGNING_KEY: 'hmac-signing-key',
        ELYSIA_ADMIN_TOKEN: 'admin-bearer-token',
      },
    }

    const blockedEnvVars: readonly string[] = [
      'OPENAI_API_KEY',
      'OPENAI_ORG_ID',
      'ANTHROPIC_API_KEY',
      'DATABASE_URL',
      'MY_SECRET_TOKEN',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'DB_PASSWORD',
      'SIGNING_KEY',
      'ELYSIA_ADMIN_TOKEN',
    ]

    for (const key of blockedEnvVars) {
      expect(isSensitiveWhenEnvKey(key)).toBe(true)
      expect(isWhenExpressionSatisfied(`env.${key}`, contextWithSecrets)).toBe(false)
      expect(isWhenExpressionSatisfied(`!env.${key}`, contextWithSecrets)).toBe(true)
      expect(
        compileWhenExpression(`env.${key} === '${contextWithSecrets.env[key]}'`).evaluate(
          contextWithSecrets,
        ),
      ).toBe(false)
    }

    expect(isSensitiveWhenEnvKey('NODE_ENV')).toBe(false)
    expect(isSensitiveWhenEnvKey('ELYSIA_MODE')).toBe(false)
    expect(isSensitiveWhenEnvKey('CI')).toBe(false)
    expect(isSensitiveWhenEnvKey('TZ')).toBe(false)
    expect(isSensitiveWhenEnvKey('LANG')).toBe(false)

    expect(
      isWhenExpressionSatisfied(
        "env.NODE_ENV === 'production' && env.ELYSIA_MODE === 'vtuber' && env.CI === 'true' && env.TZ === 'Asia/Shanghai' && env.LANG === 'zh_CN.UTF-8'",
        contextWithSecrets,
      ),
    ).toBe(true)
  })
})
