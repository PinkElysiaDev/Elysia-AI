/**
 * Outcome of three-color DFS capability inheritance expansion performed by
 * {@link expandCapabilitiesSafely}.
 *
 * Callers MUST treat `{ ok: false }` as **Fail-Closed** (deny access) and never
 * silently skip a cyclic edge or treat `visiting` as allowed.
 */
export type CapabilityExpansionResult =
  | { readonly ok: true; readonly closure: ReadonlySet<string> }
  | { readonly ok: false; readonly cycleAt: string; readonly cyclePath: readonly string[] }

/**
 * Safely expand a capability inheritance graph using three-color DFS (`visiting` / `visited`).
 *
 * - Valid diamond DAGs (`A -> B`, `A -> C`, `B -> D`, `C -> D`) succeed because `D` is in `visited`.
 * - Any back-edge hitting `visiting` immediately aborts expansion and returns
 *   `{ ok: false, cycleAt, cyclePath }` so callers enforce **Fail-Closed (`false`)** authorization.
 *
 * @param rootCapability - Starting capability identifier to expand.
 * @param getParents - Lookup function returning parent capability group IDs for a capability.
 * @returns Acyclic transitive capability closure or cycle diagnostic payload.
 */
export function expandCapabilitiesSafely(
  rootCapability: string,
  getParents: (capability: string) => readonly string[],
): CapabilityExpansionResult {
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const closure = new Set<string>()
  const stack: string[] = []

  const dfs = (
    capability: string,
  ): { readonly cycleAt: string; readonly cyclePath: readonly string[] } | null => {
    // Iron rule: hitting an active ancestor in `visiting` indicates a cycle => fail closed.
    if (visiting.has(capability)) {
      const cycleStart = stack.indexOf(capability)
      const cyclePath = cycleStart >= 0 ? [...stack.slice(cycleStart), capability] : [capability]
      return { cycleAt: capability, cyclePath }
    }
    if (visited.has(capability)) {
      return null
    }

    visiting.add(capability)
    closure.add(capability)
    stack.push(capability)

    for (const parent of getParents(capability)) {
      const detected = dfs(parent)
      if (detected !== null) {
        return detected
      }
    }

    stack.pop()
    visiting.delete(capability)
    visited.add(capability)
    return null
  }

  const cycle = dfs(rootCapability)
  if (cycle !== null) {
    return { ok: false, cycleAt: cycle.cycleAt, cyclePath: cycle.cyclePath }
  }
  return { ok: true, closure }
}

/**
 * Determine whether expanding `rootCapability` encounters a cycle in the inheritance graph.
 *
 * @param rootCapability - Capability identifier to probe.
 * @param getParents - Parent capability group lookup callback.
 * @returns `true` if a cycle exists anywhere reachable from `rootCapability`.
 */
export function hasCapabilityCycle(
  rootCapability: string,
  getParents: (capability: string) => readonly string[],
): boolean {
  return !expandCapabilitiesSafely(rootCapability, getParents).ok
}
