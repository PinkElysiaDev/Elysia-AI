import { ScopeType } from '@elysia-ai/database'

const WILDCARD_SCOPE_ID = '*'
const SCOPE_SEPARATOR = ':'
const WHITESPACE_PATTERN = /\s/

/**
 * Determine whether `scopeId` satisfies the canonical `<platform>:<entityId>` format
 * required for `guild` and `channel` scopes.
 *
 * The platform prefix must be non-empty without whitespace, and the entity suffix must be
 * non-empty without leading or trailing whitespace (internal colons inside the entity ID,
 * such as thread or Matrix room identifiers, are permitted).
 *
 * @param scopeId - Candidate scope identifier.
 * @returns `true` when `scopeId` is a syntactically valid `<platform>:<entityId>` key.
 */
export function isQualifiedScopeId(scopeId: string): boolean {
  const separatorIndex = scopeId.indexOf(SCOPE_SEPARATOR)
  if (separatorIndex <= 0) return false

  const platformPart = scopeId.slice(0, separatorIndex)
  const entityPart = scopeId.slice(separatorIndex + 1)
  if (platformPart !== platformPart.trim() || WHITESPACE_PATTERN.test(platformPart)) {
    return false
  }
  return entityPart.length > 0 && entityPart === entityPart.trim()
}

/**
 * Validate a `(scopeType, scopeId)` pair shared by `channel_rules` and `permission_policies`.
 *
 * - `global`: must equal `"*"`
 * - `platform`: non-empty platform name without whitespace, `"*"`, or `":"`
 * - `guild` / `channel`: qualified `"<platform>:<id>"` format matching runtime lookup keys
 *
 * @param scopeType - Hierarchical scope tier.
 * @param scopeId - Target scope identifier.
 * @returns Human-readable validation error message, or `null` when valid.
 */
export function validateScopedTarget(scopeType: ScopeType, scopeId: string): string | null {
  if (scopeType === ScopeType.GLOBAL) {
    return scopeId === WILDCARD_SCOPE_ID
      ? null
      : `Global scope must use scopeId "${WILDCARD_SCOPE_ID}"`
  }

  if (scopeId.trim().length === 0) {
    return `Scope "${scopeType}" requires a non-empty scopeId`
  }

  if (scopeType === ScopeType.PLATFORM) {
    if (
      scopeId !== scopeId.trim() ||
      WHITESPACE_PATTERN.test(scopeId) ||
      scopeId === WILDCARD_SCOPE_ID ||
      scopeId.includes(SCOPE_SEPARATOR)
    ) {
      return `Platform scopeId must be a bare platform name (e.g. "onebot"), received "${scopeId}"`
    }
    return null
  }

  if (!isQualifiedScopeId(scopeId)) {
    return `Scope "${scopeType}" requires "<platform>:<id>" format (e.g. "onebot:10086"), received "${scopeId}"`
  }
  return null
}
