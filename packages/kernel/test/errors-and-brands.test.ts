import { describe, expect, it } from 'vitest'
import {
  asAccountId,
  asChannelId,
  asFiberId,
  asSessionId,
  asTurnId,
  asUserId,
} from '../src/brands.ts'
import { ElysiaError, ErrorDomain, KernelErrorCode, SessionUserError } from '../src/errors.ts'
import { createFiberSnapshot, FiberStatus, toFiberStatus } from '../src/fiber-status.ts'
import {
  createScopePath,
  formatScopeSegments,
  getScopeLevel,
  isScopeAncestor,
  narrowAllowedSet,
  narrowNumericLimit,
  narrowPolicyDecision,
  narrowScopePath,
  ScopeLevel,
  ScopePolicyDecision,
} from '../src/scope.ts'

const EXPECTED_DOMAIN_COUNT = 9
const DEFAULT_ERROR_STATUS = 500
const DEFAULT_USER_ERROR_STATUS = 400
const FORBIDDEN_STATUS = 403
const SERVICE_UNAVAILABLE_STATUS = 503
const UNKNOWN_FIBER_STATE_ORDINAL = 99
const PENDING_FIBER_UID = 7
const FAILED_FIBER_UID = 8
const SAMPLE_EPOCH = 3
const SAMPLE_TIMESTAMP = 1_765_173_600_000
const PARENT_TOKEN_LIMIT = 4096
const CHILD_SMALLER_LIMIT = 1024
const CHILD_LARGER_LIMIT = 8192

const CORDIS_ORDINALS = {
  PENDING: 0,
  LOADING: 1,
  ACTIVE: 2,
  FAILED: 3,
  DISPOSED: 4,
  UNLOADING: 5,
} as const

describe('ElysiaError & SessionUserError', () => {
  it('exposes all 9 authoritative error domains and kernel defaults', () => {
    expect(Object.values(ErrorDomain)).toHaveLength(EXPECTED_DOMAIN_COUNT)
    expect(Object.values(ErrorDomain)).toEqual([
      'kernel',
      'config',
      'protocol',
      'runtime',
      'perm',
      'filter',
      'agent',
      'tool',
      'webui',
    ])

    const causeError = new Error('underlying socket error')
    const defaultError = new ElysiaError({
      code: KernelErrorCode.INACTIVE_EFFECT,
      domain: ErrorDomain.KERNEL,
      message: 'inactive context',
      cause: causeError,
    })

    expect(defaultError).toBeInstanceOf(Error)
    expect(defaultError).toBeInstanceOf(ElysiaError)
    expect(ElysiaError.is(defaultError)).toBe(true)
    expect(SessionUserError.is(defaultError)).toBe(false)
    expect(ElysiaError.is(causeError)).toBe(false)
    expect(defaultError.name).toBe('ElysiaError')
    expect(defaultError.code).toBe('KERNEL_INACTIVE_EFFECT')
    expect(defaultError.domain).toBe(ErrorDomain.KERNEL)
    expect(defaultError.httpStatus).toBe(DEFAULT_ERROR_STATUS)
    expect(defaultError.retryable).toBe(false)
    expect(defaultError.isUserFacing).toBe(false)
    expect(defaultError.cause).toBe(causeError)
  })

  it('supports custom retryable status and structured details on ElysiaError', () => {
    const unavailableError = new ElysiaError({
      code: KernelErrorCode.SERVICE_UNAVAILABLE,
      domain: ErrorDomain.KERNEL,
      message: 'db service is loading',
      httpStatus: SERVICE_UNAVAILABLE_STATUS,
      retryable: true,
      details: { service: 'db' },
    })

    expect(unavailableError.httpStatus).toBe(SERVICE_UNAVAILABLE_STATUS)
    expect(unavailableError.retryable).toBe(true)
    expect(unavailableError.details).toEqual({ service: 'db' })
  })

  it('constructs SessionUserError with isUserFacing=true, non-retryable, and userMessageKey', () => {
    const deniedError = new SessionUserError({
      code: 'PERM_DENIED',
      domain: ErrorDomain.PERM,
      message: 'missing permission core.admin',
      userMessageKey: 'errors.permission.denied',
      userMessageParams: { capability: 'core.admin' },
      httpStatus: FORBIDDEN_STATUS,
    })

    expect(deniedError).toBeInstanceOf(ElysiaError)
    expect(deniedError).toBeInstanceOf(SessionUserError)
    expect(ElysiaError.is(deniedError)).toBe(true)
    expect(SessionUserError.is(deniedError)).toBe(true)
    expect(deniedError.name).toBe('SessionUserError')
    expect(deniedError.isUserFacing).toBe(true)
    expect(deniedError.retryable).toBe(false)
    expect(deniedError.httpStatus).toBe(FORBIDDEN_STATUS)
    expect(deniedError.userMessageKey).toBe('errors.permission.denied')
    expect(deniedError.userMessageParams).toEqual({ capability: 'core.admin' })

    const defaultStatusUserError = new SessionUserError({
      code: 'RUNTIME_COMMAND_INVALID_ARGS',
      domain: ErrorDomain.RUNTIME,
      message: 'invalid command args',
      userMessageKey: 'errors.command.invalidArgs',
    })
    expect(defaultStatusUserError.httpStatus).toBe(DEFAULT_USER_ERROR_STATUS)
  })
})

describe('Branded IDs', () => {
  it('accepts non-empty strings for all 6 branded ID constructors', () => {
    expect(asFiberId('fiber-1')).toBe('fiber-1')
    expect(asSessionId('sess-01')).toBe('sess-01')
    expect(asTurnId('turn-01')).toBe('turn-01')
    expect(asAccountId('acct-01')).toBe('acct-01')
    expect(asChannelId('chan-01')).toBe('chan-01')
    expect(asUserId('user-01')).toBe('user-01')
  })

  it('rejects empty and whitespace-only strings with domain-specific ElysiaError codes', () => {
    const cases: ReadonlyArray<{
      readonly ctor: (raw: string) => string
      readonly code: string
      readonly domain: ErrorDomain
    }> = [
      { ctor: asFiberId, code: 'KERNEL_INVALID_FIBER_ID', domain: ErrorDomain.KERNEL },
      { ctor: asSessionId, code: 'RUNTIME_INVALID_SESSION_ID', domain: ErrorDomain.RUNTIME },
      { ctor: asTurnId, code: 'AGENT_INVALID_TURN_ID', domain: ErrorDomain.AGENT },
      { ctor: asAccountId, code: 'RUNTIME_INVALID_ACCOUNT_ID', domain: ErrorDomain.RUNTIME },
      { ctor: asChannelId, code: 'PROTO_INVALID_CHANNEL_ID', domain: ErrorDomain.PROTOCOL },
      { ctor: asUserId, code: 'RUNTIME_INVALID_USER_ID', domain: ErrorDomain.RUNTIME },
    ]

    for (const testCase of cases) {
      for (const blankValue of ['', '   ', '\t\n']) {
        let caught: unknown
        try {
          testCase.ctor(blankValue)
        } catch (error) {
          caught = error
        }
        expect(ElysiaError.is(caught)).toBe(true)
        if (ElysiaError.is(caught)) {
          expect(caught.code).toBe(testCase.code)
          expect(caught.domain).toBe(testCase.domain)
          expect(caught.httpStatus).toBe(DEFAULT_USER_ERROR_STATUS)
        }
      }
    }
  })
})

describe('FiberStatus & FiberSnapshot', () => {
  it('maps all 6 Cordis numeric FiberState ordinals and rejects unknown ordinals', () => {
    expect(toFiberStatus(CORDIS_ORDINALS.PENDING)).toBe(FiberStatus.PENDING)
    expect(toFiberStatus(CORDIS_ORDINALS.LOADING)).toBe(FiberStatus.LOADING)
    expect(toFiberStatus(CORDIS_ORDINALS.ACTIVE)).toBe(FiberStatus.ACTIVE)
    expect(toFiberStatus(CORDIS_ORDINALS.FAILED)).toBe(FiberStatus.FAILED)
    expect(toFiberStatus(CORDIS_ORDINALS.DISPOSED)).toBe(FiberStatus.DISPOSED)
    expect(toFiberStatus(CORDIS_ORDINALS.UNLOADING)).toBe(FiberStatus.UNLOADING)
    expect(() => toFiberStatus(UNKNOWN_FIBER_STATE_ORDINAL)).toThrow(RangeError)
  })

  it('captures missing dependencies, epoch, and errorMessage in frozen FiberSnapshot', () => {
    const pendingFiber = {
      uid: PENDING_FIBER_UID,
      name: 'plugin-audit',
      state: CORDIS_ORDINALS.PENDING,
      inject: { db: null, runtime: null },
      _revision: SAMPLE_EPOCH,
      _store: { runtime: {} },
    }
    const pendingSnapshot = createFiberSnapshot(pendingFiber, SAMPLE_TIMESTAMP)
    expect(Object.isFrozen(pendingSnapshot)).toBe(true)
    expect(pendingSnapshot).toEqual({
      uid: PENDING_FIBER_UID,
      name: 'plugin-audit',
      status: FiberStatus.PENDING,
      epoch: SAMPLE_EPOCH,
      waitingFor: ['db'],
      updatedAt: SAMPLE_TIMESTAMP,
    })

    const failedFiber = {
      uid: FAILED_FIBER_UID,
      name: 'plugin-broken',
      state: CORDIS_ORDINALS.FAILED,
      _error: new Error('connect ECONNREFUSED'),
    }
    const failedSnapshot = createFiberSnapshot(failedFiber, SAMPLE_TIMESTAMP)
    expect(failedSnapshot.status).toBe(FiberStatus.FAILED)
    expect(failedSnapshot.errorMessage).toBe('connect ECONNREFUSED')
    expect(failedSnapshot.waitingFor).toEqual([])
  })
})

describe('Four-tier ScopePath & Monotonic Narrowing', () => {
  it('validates hierarchy, narrows monotonically, and checks ancestry', () => {
    const deployment = createScopePath({ deploymentId: 'dep-main' })
    expect(getScopeLevel(deployment)).toBe(ScopeLevel.DEPLOYMENT)
    expect(formatScopeSegments(deployment)).toEqual(['dep-main'])

    const bot = narrowScopePath(deployment, { botId: 'bot-qq-1' })
    const channel = narrowScopePath(bot, { channelId: 'group-42' })
    const session = narrowScopePath(channel, { sessionId: 'sess-99' })

    expect(getScopeLevel(bot)).toBe(ScopeLevel.BOT)
    expect(getScopeLevel(channel)).toBe(ScopeLevel.CHANNEL)
    expect(getScopeLevel(session)).toBe(ScopeLevel.SESSION)
    expect(formatScopeSegments(session)).toEqual(['dep-main', 'bot-qq-1', 'group-42', 'sess-99'])

    expect(isScopeAncestor(deployment, session)).toBe(true)
    expect(isScopeAncestor(bot, channel)).toBe(true)
    expect(isScopeAncestor(session, session)).toBe(true)
    expect(isScopeAncestor(channel, bot)).toBe(false)

    const otherBot = narrowScopePath(deployment, { botId: 'bot-tg-2' })
    expect(isScopeAncestor(bot, otherBot)).toBe(false)
  })

  it('rejects skipped hierarchy levels, blank segments, and ancestor overrides', () => {
    expect(() => createScopePath({ deploymentId: '   ' })).toThrow(ElysiaError)
    expect(() => createScopePath({ deploymentId: 'dep-1', channelId: 'ch-1' })).toThrow(ElysiaError)
    expect(() =>
      createScopePath({ deploymentId: 'dep-1', botId: 'bot-1', sessionId: 'sess-1' }),
    ).toThrow(ElysiaError)

    const botScope = createScopePath({ deploymentId: 'dep-1', botId: 'bot-1' })
    let caughtOverride: unknown
    try {
      narrowScopePath(botScope, { botId: 'bot-2' })
    } catch (error) {
      caughtOverride = error
    }
    expect(ElysiaError.is(caughtOverride)).toBe(true)
    if (ElysiaError.is(caughtOverride)) {
      expect(caughtOverride.code).toBe(KernelErrorCode.SCOPE_WIDENING_VIOLATION)
    }
  })

  it('enforces monotonic policy decision, capability intersection, and numeric budget caps', () => {
    expect(narrowPolicyDecision(ScopePolicyDecision.DENY, ScopePolicyDecision.ALLOW)).toBe(
      ScopePolicyDecision.DENY,
    )
    expect(
      narrowPolicyDecision(ScopePolicyDecision.REQUIRE_APPROVAL, ScopePolicyDecision.ALLOW),
    ).toBe(ScopePolicyDecision.REQUIRE_APPROVAL)
    expect(
      narrowPolicyDecision(ScopePolicyDecision.ALLOW, ScopePolicyDecision.REQUIRE_APPROVAL),
    ).toBe(ScopePolicyDecision.REQUIRE_APPROVAL)
    expect(
      narrowPolicyDecision(ScopePolicyDecision.REQUIRE_APPROVAL, ScopePolicyDecision.DENY),
    ).toBe(ScopePolicyDecision.DENY)

    const parentTools = new Set(['time.get', 'web.fetch'])
    const childTools = new Set(['web.fetch', 'shell.exec'])
    expect([...narrowAllowedSet(parentTools, childTools)]).toEqual(['web.fetch'])

    expect(narrowNumericLimit(PARENT_TOKEN_LIMIT, CHILD_SMALLER_LIMIT)).toBe(CHILD_SMALLER_LIMIT)
    expect(narrowNumericLimit(PARENT_TOKEN_LIMIT, CHILD_LARGER_LIMIT)).toBe(PARENT_TOKEN_LIMIT)
  })
})
