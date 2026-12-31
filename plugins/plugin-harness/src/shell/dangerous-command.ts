/** Matched dangerous command rule returned by {@link matchDangerousCommand}. */
export interface DangerousCommandMatch {
  /** Machine-readable rule identifier. */
  readonly ruleId: string
  /** Concise human-readable reason explaining why approval is required. */
  readonly reason: string
}

interface DangerousPatternRule {
  readonly ruleId: string
  readonly reason: string
  readonly pattern: RegExp
}

const DANGEROUS_COMMAND_RULES: readonly DangerousPatternRule[] = Object.freeze([
  {
    ruleId: 'rm_recursive_force',
    reason: 'Recursive forced file deletion (`rm -rf`) may permanently erase data',
    pattern:
      /\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive\s+--force|--force\s+--recursive)\b/i,
  },
  {
    ruleId: 'pwsh_remove_item_recurse',
    reason: 'PowerShell recursive removal (`Remove-Item -Recurse`) may permanently erase data',
    pattern: /\bremove-item\b[^\n;|&]*-recurse\b/i,
  },
  {
    ruleId: 'cmd_rd_recursive',
    reason: 'Windows recursive directory removal (`rd /s`) may permanently erase data',
    pattern: /\b(?:rd|rmdir)\s+\/s\b/i,
  },
  {
    ruleId: 'cmd_del_recursive',
    reason: 'Windows forced recursive file deletion (`del /f /s`) may permanently erase data',
    pattern: /\bdel\b[^\n;|&]*\/f[^\n;|&]*\/s\b|\bdel\b[^\n;|&]*\/s[^\n;|&]*\/f\b/i,
  },
  {
    ruleId: 'git_reset_hard',
    reason: '`git reset --hard` discards uncommitted working tree changes',
    pattern: /\bgit\s+reset\s+--hard\b/i,
  },
  {
    ruleId: 'git_clean_force',
    reason: '`git clean -f` permanently deletes untracked files',
    pattern: /\bgit\s+clean\s+(?:-[a-z]*f|--force)\b/i,
  },
  {
    ruleId: 'git_push_force',
    reason: '`git push --force` rewrites remote branch history',
    pattern: /\bgit\s+push\b[^\n;|&]*(?:--force(?!-with-lease)|(?<=\s)-f(?=\s|$))/i,
  },
  {
    ruleId: 'git_branch_force_delete',
    reason: '`git branch -D` force-deletes a branch without merge verification',
    pattern: /\bgit\s+branch\s+-D\b/,
  },
  {
    ruleId: 'disk_mkfs',
    reason: 'Filesystem creation (`mkfs`) destroys disk contents',
    pattern: /\bmkfs(?:\.[a-z0-9]+)?\b/i,
  },
  {
    ruleId: 'disk_format',
    reason: 'Volume format (`format`) destroys disk contents',
    pattern: /(?:^|[;&|]\s*)format\s+[a-z]:/i,
  },
  {
    ruleId: 'diskpart',
    reason: '`diskpart` modifies disk partitions directly',
    pattern: /\bdiskpart\b/i,
  },
  {
    ruleId: 'system_shutdown',
    reason: '`shutdown` powers off or restarts the host machine',
    pattern: /\bshutdown\b/i,
  },
  {
    ruleId: 'system_reboot',
    reason: '`reboot` restarts the host machine',
    pattern: /\breboot\b/i,
  },
  {
    ruleId: 'chmod_777_root',
    reason: 'Recursive world-writable permission change on `/` compromises system security',
    pattern: /\bchmod\s+-R\s+777\s+\/(?:\s|$)/,
  },
])

/**
 * Inspect a shell command string for high-risk destructive operations.
 *
 * @param command - Raw command string requested by the model.
 * @returns First matching {@link DangerousCommandMatch}, or `null` if safe.
 */
export function matchDangerousCommand(command: string): DangerousCommandMatch | null {
  for (const rule of DANGEROUS_COMMAND_RULES) {
    if (rule.pattern.test(command)) {
      return { ruleId: rule.ruleId, reason: rule.reason }
    }
  }
  return null
}
