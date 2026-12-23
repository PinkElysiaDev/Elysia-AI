import type { ControlPlaneRuleScopeType } from '@elysia-ai/webui/contracts'

const GLOBAL_SCOPE_WILDCARD = '*'
const SCOPE_COLON = ':'
const WHITESPACE_PATTERN = /\s/

const SCOPE_ID_PLACEHOLDERS: Readonly<Record<ControlPlaneRuleScopeType, string>> = {
  global: '*',
  platform: '例如 discord 或 bililive',
  guild: '例如 discord:123456 或 onebot:10086',
  channel: '例如 discord:987654 或 bililive:21452505',
}

/**
 * Return the dynamic example placeholder string matching the expected format of `scopeType`.
 *
 * @param scopeType - Selected hierarchical rule/policy scope tier.
 * @returns Human-readable placeholder string illustrating valid syntax.
 */
export function resolveScopeIdPlaceholder(scopeType: ControlPlaneRuleScopeType): string {
  return SCOPE_ID_PLACEHOLDERS[scopeType]
}

function isValidQualifiedScopeId(scopeId: string): boolean {
  const colonIdx = scopeId.indexOf(SCOPE_COLON)
  if (colonIdx <= 0) return false
  const platformPart = scopeId.slice(0, colonIdx)
  const entityPart = scopeId.slice(colonIdx + 1)
  return (
    !WHITESPACE_PATTERN.test(platformPart) &&
    entityPart.length > 0 &&
    entityPart === entityPart.trimStart()
  )
}

/**
 * Validate a `(scopeType, scopeId)` pair on the client matching runtime & WebUI server contracts:
 * - `global`: strictly `"*"`
 * - `platform`: bare platform identifier (no whitespace, `":"`, or `"*"`)
 * - `guild` / `channel`: qualified `"<platform>:<id>"` format
 *
 * @param scopeType - Hierarchical scope tier.
 * @param rawScopeId - User-entered scope identifier.
 * @returns Chinese diagnostic error message, or `null` when valid.
 */
export function validateScopeIdInput(
  scopeType: ControlPlaneRuleScopeType,
  rawScopeId: string,
): string | null {
  const scopeId = rawScopeId.trim()
  if (scopeType === 'global') {
    return scopeId === GLOBAL_SCOPE_WILDCARD
      ? null
      : `全局作用域 (global) 的作用域 ID 必须为 "${GLOBAL_SCOPE_WILDCARD}"。`
  }
  if (scopeId.length === 0) {
    return `作用域 "${scopeType}" 需要填写非空的作用域 ID。`
  }
  if (scopeType === 'platform') {
    if (
      WHITESPACE_PATTERN.test(scopeId) ||
      scopeId === GLOBAL_SCOPE_WILDCARD ||
      scopeId.includes(SCOPE_COLON)
    ) {
      return `平台作用域 (platform) 必须为纯平台名（例如 "onebot"），不可包含 ":" 或空格。`
    }
    return null
  }
  return isValidQualifiedScopeId(scopeId)
    ? null
    : `作用域 "${scopeType}" 必须采用 "<platform>:<id>" 格式（例如 "onebot:10086"）。`
}
