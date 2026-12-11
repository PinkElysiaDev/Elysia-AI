import { createSecretRedactor, VALUE_REDACTED_MARKER } from '@elysia-ai/kernel'
import { ElementType, h } from '@elysia-ai/protocol'
import { describe, expect, it } from 'vitest'
import {
  applyOutboundModeration,
  OUTBOUND_MODERATION_BLOCKED_REASON,
} from '../src/runtime/outbound-guard.ts'

describe('Built-in runtime/before-send outbound redaction & moderation guard', () => {
  it('recursively scrubs registered secrets and inline credentials from text, markdown, and card elements', () => {
    const redactor = createSecretRedactor()
    const secret = 'ELYSIA-OUTBOUND-SECRET-TOKEN-999'
    redactor.register(secret)

    const elements = [
      h.text(`Hello with ${secret}`),
      h.markdown(`Auth: Bearer ${secret}`),
      h.card({ title: `Card ${secret}`, footer: 'ok' }, [h.text(`Nested ${secret}`)]),
    ]
    const outcome = applyOutboundModeration(elements, { redactSecrets: true }, redactor)
    expect(outcome.isBlocked).toBe(false)
    if (outcome.isBlocked) return

    expect(outcome.didModify).toBe(true)
    const serialized = JSON.stringify(outcome.elements)
    expect(serialized).not.toContain(secret)
    expect(serialized).toContain(VALUE_REDACTED_MARKER)
  })

  it('redacts or blocks matching keywords and linear-safe regex patterns while skipping ReDoS patterns', () => {
    const redactor = createSecretRedactor()
    const warnings: string[] = []

    const redactedOutcome = applyOutboundModeration(
      [h.text('please leak forbidden-word and code-4242 here')],
      {
        redactSecrets: false,
        blockedKeywords: ['forbidden-word'],
        blockedPatterns: ['code-\\d{4}', '(a+)+$'],
        moderationAction: 'redact',
        replacementText: '[MASKED]',
      },
      redactor,
      (pattern) => warnings.push(pattern),
    )
    expect(warnings).toEqual(['(a+)+$'])
    expect(redactedOutcome.isBlocked).toBe(false)
    if (!redactedOutcome.isBlocked) {
      const textEl = redactedOutcome.elements[0]
      expect(textEl?.type).toBe(ElementType.TEXT)
      if (textEl?.type === ElementType.TEXT) {
        expect((textEl.attrs as { readonly content: string }).content).toBe(
          'please leak [MASKED] and [MASKED] here',
        )
      }
    }

    const blockedOutcome = applyOutboundModeration(
      [h.text('contains forbidden-word')],
      {
        redactSecrets: false,
        blockedKeywords: ['forbidden-word'],
        moderationAction: 'block',
      },
      redactor,
    )
    expect(blockedOutcome).toEqual({
      isBlocked: true,
      reason: OUTBOUND_MODERATION_BLOCKED_REASON,
    })
  })
})
