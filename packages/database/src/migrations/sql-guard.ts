/**
 * Zero-dependency strict lexical & grammatical SQL guard for plugin migrations (`R2-N9` / `R4-N8` / `R6-N1`).
 *
 * Enforces fail-closed plugin table/index isolation via:
 * 1. Strict lexical scanning (SQL numeric grammar, PostgreSQL `E'...'` escape strings, nested block
 *    comments, dollar-quoted strings, and safe single-word bracketed identifier disambiguation).
 * 2. Strict single-statement boundary enforcement: semicolons unconditionally terminate statements
 *    except inside a structurally verified `CREATE TRIGGER ... ON <owned> ... BEGIN ... END` body.
 * 3. Lexically scoped CTE validation: parenthesized subqueries receive an immutable snapshot of outer
 *    CTEs so inner `WITH` declarations never leak into outer or sibling queries, and non-recursive
 *    CTE bodies are validated before their own name enters scope.
 * 4. Fail-closed DDL/DML grammar validation forbidding `CREATE VIRTUAL TABLE`, PostgreSQL `TABLE`
 *    query shorthands, `CREATE TABLE ... (LIKE ...)`, `SELECT ... INTO`, cross-domain FKs,
 *    schema-qualified identifiers/functions, privileged/meta SQL functions, and `::reg*`/row-type casts.
 */

import { CORE_TABLE_NAME_SET } from '../schema.ts'
import { MigrationError, MigrationErrorCode } from './types.ts'

const HTTP_STATUS_BAD_REQUEST = 400
const PLUGIN_TABLE_SEPARATOR = '__'
const WORD_START_PATTERN = /^[\p{L}_]$/u
const WORD_CONTINUE_PATTERN = /^[\p{L}\p{N}_$]$/u
const HEX_DIGIT_PATTERN = /^[0-9a-fA-F_]$/
const DIGIT_PATTERN = /^[0-9]$/
const DIGIT_OR_UNDERSCORE_PATTERN = /^[0-9_]$/
const DOLLAR_TAG_PATTERN = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/

const FORBIDDEN_FUNCTION_PATTERN =
  /^(?:pg_|lo_|sqlite_|dblink|brin_|gin_|gist_|spgist_|txid_|xid_|set_config$|current_setting$|load_extension$|setval$|nextval$|currval$|lastval$|fts3_tokenizer$|ts_stat$|to_reg[a-z]+$|has_[a-z_]+_privilege$|(?:col|obj|shobj)_description$|query_to_xml|table_to_xml|database_to_xml|cursor_to_xml|inet_server_)/i

const FORBIDDEN_CAST_TYPE_PATTERN =
  /^reg(?:class|proc|procedure|oper|operator|type|role|namespace|config|dictionary|collation)$/i

const SINGLE_WORD_BRACKET_IDENT_PATTERN = /^[\p{L}\p{N}_.$-]+$/u
const MULTI_WORD_BRACKET_IDENT_PATTERN = /^[\p{L}\p{N}_.$ -]+$/u
const BRACKET_FORBIDDEN_SQL_KEYWORD_PATTERN =
  /\b(?:SELECT|FROM|JOIN|WITH|UNION|VALUES|WHERE|INTO)\b/i

const ALLOWED_TOP_LEVEL_OPENERS: ReadonlySet<string> = new Set([
  'CREATE',
  'ALTER',
  'DROP',
  'INSERT',
  'REPLACE',
  'UPDATE',
  'DELETE',
  'MERGE',
  'TRUNCATE',
  'REFRESH',
  'SELECT',
])

const ALLOWED_TRIGGER_BODY_OPENERS: ReadonlySet<string> = new Set([
  'INSERT',
  'REPLACE',
  'UPDATE',
  'DELETE',
  'SELECT',
])

const FORBIDDEN_DDL_OBJECT_KINDS: ReadonlySet<string> = new Set([
  'SCHEMA',
  'EXTENSION',
  'ROLE',
  'USER',
  'DATABASE',
  'TABLESPACE',
  'FUNCTION',
  'PROCEDURE',
  'SYSTEM',
  'POLICY',
  'RULE',
  'PUBLICATION',
  'SUBSCRIPTION',
  'EVENT',
  'FOREIGN',
  'SERVER',
  'TYPE',
  'DOMAIN',
  'OPERATOR',
  'SEQUENCE',
])

const NON_TABLE_UPDATE_PREFIXES: ReadonlySet<string> = new Set([
  'ON',
  'DO',
  'BEFORE',
  'AFTER',
  'OF',
  'FOR',
])

const NON_INHERIT_DDL_PREFIXES: ReadonlySet<string> = new Set([
  'ADD',
  'DROP',
  'ALTER',
  'RENAME',
  'COLUMN',
])

const INLINE_FROM_FUNCTIONS: ReadonlySet<string> = new Set([
  'EXTRACT',
  'TRIM',
  'SUBSTRING',
  'OVERLAY',
])

const SAFE_TABLE_VALUED_FUNCTIONS: ReadonlySet<string> = new Set([
  'JSON_EACH',
  'JSON_TREE',
  'JSONB_EACH',
  'JSONB_EACH_TEXT',
  'JSONB_ARRAY_ELEMENTS',
  'JSONB_ARRAY_ELEMENTS_TEXT',
  'UNNEST',
  'GENERATE_SERIES',
  'REGEXP_SPLIT_TO_TABLE',
  'STRING_TO_TABLE',
  'VALUES',
])

const SUBQUERY_OPENER_WORDS: ReadonlySet<string> = new Set(['SELECT', 'WITH', 'VALUES'])

const JOIN_MODIFIER_WORDS: ReadonlySet<string> = new Set([
  'CROSS',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'OUTER',
  'NATURAL',
  'STRAIGHT_JOIN',
  'JOIN',
])

const TABLE_SOURCE_TERMINATORS: ReadonlySet<string> = new Set([
  'WHERE',
  'GROUP',
  'HAVING',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'SET',
  'RETURNING',
  'WINDOW',
  'FOR',
  'FETCH',
  'VALUES',
  'INTO',
  'WHEN',
  'ON',
  'END',
  'BEGIN',
])

const ALLOWED_TRUNCATE_TRAILING_WORDS: ReadonlySet<string> = new Set([
  'RESTART',
  'CONTINUE',
  'IDENTITY',
  'CASCADE',
  'RESTRICT',
])

const TokenKind = {
  WORD: 'word',
  QUOTED_IDENT: 'quoted_ident',
  STRING: 'string',
  NUMBER: 'number',
  PUNCT: 'punct',
} as const

type TokenKind = (typeof TokenKind)[keyof typeof TokenKind]

interface SqlToken {
  readonly kind: TokenKind
  readonly value: string
  readonly upper: string
  readonly raw: string
}

/** Callbacks injected by `runner.ts` for validating plugin table and index identifiers. */
export interface PluginSqlGuardCallbacks {
  readonly pluginShortName: string
  readonly assertTable: (rawIdentifier: string) => string
  readonly assertIndex: (rawIdentifier: string) => string
}

function throwForbiddenSql(pluginShortName: string, message: string): never {
  throw new MigrationError({
    code: MigrationErrorCode.FORBIDDEN_TABLE_ACCESS,
    message,
    httpStatus: HTTP_STATUS_BAD_REQUEST,
    details: { pluginShortName },
  })
}

function throwForbiddenCrossDomainFk(pluginShortName: string, target: string): never {
  throw new MigrationError({
    code: MigrationErrorCode.FORBIDDEN_CROSS_DOMAIN_FK,
    message: `Plugin "${pluginShortName}" cannot declare physical foreign key referencing "${target}"; cross-domain foreign keys are forbidden`,
    httpStatus: HTTP_STATUS_BAD_REQUEST,
    details: { pluginShortName, referencedTable: target },
  })
}

function skipNestedBlockComment(
  sqlText: string,
  startIndex: number,
  pluginShortName: string,
): number {
  let cursor = startIndex + 2
  let depth = 1
  while (cursor < sqlText.length && depth > 0) {
    const ch = sqlText[cursor]
    const next = sqlText[cursor + 1]
    if (ch === '/' && next === '*') {
      depth += 1
      cursor += 2
      continue
    }
    if (ch === '*' && next === '/') {
      depth -= 1
      cursor += 2
      continue
    }
    cursor += 1
  }
  if (depth !== 0) {
    throwForbiddenSql(
      pluginShortName,
      `Plugin "${pluginShortName}" migration contains an unclosed block comment`,
    )
  }
  return cursor
}

function readDelimitedToken(
  sqlText: string,
  startIndex: number,
  closeChar: string,
  kind: TokenKind,
  pluginShortName: string,
): { readonly token: SqlToken; readonly nextIndex: number } {
  let cursor = startIndex + 1
  let content = ''
  while (cursor < sqlText.length) {
    const ch = sqlText[cursor]
    if (ch === closeChar) {
      if (sqlText[cursor + 1] === closeChar) {
        content += closeChar
        cursor += 2
        continue
      }
      const raw = sqlText.slice(startIndex, cursor + 1)
      return {
        token: { kind, value: content, upper: content.toUpperCase(), raw },
        nextIndex: cursor + 1,
      }
    }
    content += ch
    cursor += 1
  }
  throwForbiddenSql(
    pluginShortName,
    `Plugin "${pluginShortName}" migration contains an unclosed ${kind} literal`,
  )
}

function readEscapeStringToken(
  sqlText: string,
  startIndex: number,
  pluginShortName: string,
): { readonly token: SqlToken; readonly nextIndex: number } {
  // PostgreSQL C-style escape strings (`E'...'` / `e'...'`) interpret both `\'` and `''`.
  let cursor = startIndex + 2
  let content = ''
  while (cursor < sqlText.length) {
    const ch = sqlText[cursor]
    if (ch === '\\') {
      if (cursor + 1 >= sqlText.length) break
      content += sqlText[cursor + 1] ?? ''
      cursor += 2
      continue
    }
    if (ch === "'") {
      if (sqlText[cursor + 1] === "'") {
        content += "'"
        cursor += 2
        continue
      }
      const raw = sqlText.slice(startIndex, cursor + 1)
      return {
        token: { kind: TokenKind.STRING, value: content, upper: content.toUpperCase(), raw },
        nextIndex: cursor + 1,
      }
    }
    content += ch
    cursor += 1
  }
  throwForbiddenSql(
    pluginShortName,
    `Plugin "${pluginShortName}" migration contains an unclosed escape string literal`,
  )
}

function readDollarQuotedString(
  sqlText: string,
  startIndex: number,
  tag: string,
  pluginShortName: string,
): { readonly token: SqlToken; readonly nextIndex: number } {
  const closeIdx = sqlText.indexOf(tag, startIndex + tag.length)
  if (closeIdx === -1) {
    throwForbiddenSql(
      pluginShortName,
      `Plugin "${pluginShortName}" migration contains an unclosed dollar-quoted string`,
    )
  }
  const endIdx = closeIdx + tag.length
  const content = sqlText.slice(startIndex + tag.length, closeIdx)
  const raw = sqlText.slice(startIndex, endIdx)
  return {
    token: { kind: TokenKind.STRING, value: content, upper: content.toUpperCase(), raw },
    nextIndex: endIdx,
  }
}

function readWordToken(
  sqlText: string,
  startIndex: number,
): { readonly token: SqlToken; readonly nextIndex: number } {
  let cursor = startIndex + 1
  while (cursor < sqlText.length && WORD_CONTINUE_PATTERN.test(sqlText[cursor] ?? '')) {
    cursor += 1
  }
  const value = sqlText.slice(startIndex, cursor)
  return {
    token: { kind: TokenKind.WORD, value, upper: value.toUpperCase(), raw: value },
    nextIndex: cursor,
  }
}

function readNumberToken(
  sqlText: string,
  startIndex: number,
): { readonly token: SqlToken; readonly nextIndex: number } {
  // Follow strict SQL numeric grammar so trailing `--` comments or unary operators are never swallowed (`R6-N1`).
  let cursor = startIndex
  if (sqlText[cursor] === '0' && (sqlText[cursor + 1] === 'x' || sqlText[cursor + 1] === 'X')) {
    cursor += 2
    while (cursor < sqlText.length && HEX_DIGIT_PATTERN.test(sqlText[cursor] ?? '')) {
      cursor += 1
    }
  } else {
    while (cursor < sqlText.length && DIGIT_OR_UNDERSCORE_PATTERN.test(sqlText[cursor] ?? '')) {
      cursor += 1
    }
    if (sqlText[cursor] === '.' && DIGIT_PATTERN.test(sqlText[cursor + 1] ?? '')) {
      cursor += 1
      while (cursor < sqlText.length && DIGIT_OR_UNDERSCORE_PATTERN.test(sqlText[cursor] ?? '')) {
        cursor += 1
      }
    }
    if (sqlText[cursor] === 'e' || sqlText[cursor] === 'E') {
      let expCursor = cursor + 1
      if (sqlText[expCursor] === '+' || sqlText[expCursor] === '-') {
        expCursor += 1
      }
      if (DIGIT_PATTERN.test(sqlText[expCursor] ?? '')) {
        cursor = expCursor + 1
        while (cursor < sqlText.length && DIGIT_OR_UNDERSCORE_PATTERN.test(sqlText[cursor] ?? '')) {
          cursor += 1
        }
      }
    }
  }
  const value = sqlText.slice(startIndex, cursor)
  return {
    token: { kind: TokenKind.NUMBER, value, upper: value, raw: value },
    nextIndex: cursor,
  }
}

function tryReadSimpleBracketIdentifier(
  sqlText: string,
  startIndex: number,
  previousToken: SqlToken | undefined,
): { readonly token: SqlToken; readonly nextIndex: number } | null {
  // PostgreSQL `ARRAY[...]` constructors and `expr[idx]` subscripts must always tokenize their
  // inner expressions so subqueries and restricted functions cannot hide inside brackets (`R5-N1`).
  if (
    previousToken !== undefined &&
    (isWord(previousToken, 'ARRAY') ||
      isPunct(previousToken, ')') ||
      isPunct(previousToken, ']') ||
      previousToken.kind === TokenKind.NUMBER ||
      previousToken.kind === TokenKind.STRING)
  ) {
    return null
  }

  let cursor = startIndex + 1
  while (cursor < sqlText.length) {
    const ch = sqlText[cursor]
    const next = sqlText[cursor + 1]
    if (ch === ']') {
      const content = sqlText.slice(startIndex + 1, cursor)
      const trimmed = content.trim()
      if (trimmed.length === 0) return null
      // Single-token identifiers (including SQLite keyword/Unicode names like `[values]`, `[from]`, `[中文列]`)
      // cannot contain subqueries or function calls, and table-position identifiers still pass through `assertTable`.
      const isSingleWordIdent = SINGLE_WORD_BRACKET_IDENT_PATTERN.test(trimmed)
      const isSafeMultiWordIdent =
        !isSingleWordIdent &&
        MULTI_WORD_BRACKET_IDENT_PATTERN.test(trimmed) &&
        !BRACKET_FORBIDDEN_SQL_KEYWORD_PATTERN.test(trimmed)
      if (!isSingleWordIdent && !isSafeMultiWordIdent) {
        return null
      }
      const raw = sqlText.slice(startIndex, cursor + 1)
      return {
        token: { kind: TokenKind.QUOTED_IDENT, value: content, upper: content.toUpperCase(), raw },
        nextIndex: cursor + 1,
      }
    }
    if (
      ch === '[' ||
      ch === '(' ||
      ch === ')' ||
      ch === ';' ||
      ch === ',' ||
      ch === ':' ||
      ch === "'" ||
      ch === '"' ||
      (ch === '-' && next === '-') ||
      (ch === '/' && next === '*')
    ) {
      return null
    }
    cursor += 1
  }
  return null
}

function tokenizeSql(rawSql: string, pluginShortName: string): readonly SqlToken[] {
  const tokens: SqlToken[] = []
  let cursor = 0

  while (cursor < rawSql.length) {
    const ch = rawSql[cursor] ?? ''
    const next = rawSql[cursor + 1] ?? ''
    if (/\s/.test(ch)) {
      cursor += 1
      continue
    }
    if (ch === '-' && next === '-') {
      const nl = rawSql.indexOf('\n', cursor + 2)
      cursor = nl === -1 ? rawSql.length : nl + 1
      continue
    }
    if (ch === '/' && next === '*') {
      cursor = skipNestedBlockComment(rawSql, cursor, pluginShortName)
      continue
    }
    if (ch === '"' || ch === '`') {
      const res = readDelimitedToken(rawSql, cursor, ch, TokenKind.QUOTED_IDENT, pluginShortName)
      tokens.push(res.token)
      cursor = res.nextIndex
      continue
    }
    if (ch === '[') {
      const prevToken = tokens[tokens.length - 1]
      const bracketIdent = tryReadSimpleBracketIdentifier(rawSql, cursor, prevToken)
      if (bracketIdent !== null) {
        tokens.push(bracketIdent.token)
        cursor = bracketIdent.nextIndex
        continue
      }
      tokens.push({ kind: TokenKind.PUNCT, value: ch, upper: ch, raw: ch })
      cursor += 1
      continue
    }
    if ((ch === 'E' || ch === 'e') && next === "'") {
      const res = readEscapeStringToken(rawSql, cursor, pluginShortName)
      tokens.push(res.token)
      cursor = res.nextIndex
      continue
    }
    if (ch === "'") {
      const res = readDelimitedToken(rawSql, cursor, "'", TokenKind.STRING, pluginShortName)
      tokens.push(res.token)
      cursor = res.nextIndex
      continue
    }
    if (ch === '$') {
      const tagMatch = DOLLAR_TAG_PATTERN.exec(rawSql.slice(cursor))
      if (tagMatch?.[0] !== undefined) {
        const res = readDollarQuotedString(rawSql, cursor, tagMatch[0], pluginShortName)
        tokens.push(res.token)
        cursor = res.nextIndex
        continue
      }
    }
    if (WORD_START_PATTERN.test(ch)) {
      const res = readWordToken(rawSql, cursor)
      tokens.push(res.token)
      cursor = res.nextIndex
      continue
    }
    if (DIGIT_PATTERN.test(ch)) {
      const res = readNumberToken(rawSql, cursor)
      tokens.push(res.token)
      cursor = res.nextIndex
      continue
    }
    tokens.push({ kind: TokenKind.PUNCT, value: ch, upper: ch, raw: ch })
    cursor += 1
  }
  return tokens
}

function isWord(token: SqlToken | undefined, upperWord: string): boolean {
  return token !== undefined && token.kind === TokenKind.WORD && token.upper === upperWord
}

function isPunct(token: SqlToken | undefined, punct: string): boolean {
  return token !== undefined && token.kind === TokenKind.PUNCT && token.value === punct
}

function isIdentifierToken(token: SqlToken | undefined): token is SqlToken {
  return (
    token !== undefined && (token.kind === TokenKind.WORD || token.kind === TokenKind.QUOTED_IDENT)
  )
}

function isCreateTriggerStatement(tokens: readonly SqlToken[]): boolean {
  if (!isWord(tokens[0], 'CREATE')) return false
  let pos = 1
  if (isWord(tokens[pos], 'TEMP') || isWord(tokens[pos], 'TEMPORARY')) pos += 1
  return isWord(tokens[pos], 'TRIGGER')
}

function splitStrictSemicolonStatements(
  tokens: readonly SqlToken[],
): readonly (readonly SqlToken[])[] {
  const statements: SqlToken[][] = []
  let current: SqlToken[] = []
  for (const token of tokens) {
    if (isPunct(token, ';')) {
      if (current.length > 0) {
        statements.push(current)
        current = []
      }
      continue
    }
    current.push(token)
  }
  if (current.length > 0) statements.push(current)
  return statements
}

function readSingleIdentifier(
  tokens: readonly SqlToken[],
  pos: number,
  pluginShortName: string,
  contextLabel: string,
): { readonly raw: string; readonly value: string; readonly nextPos: number } {
  const token = tokens[pos]
  if (!isIdentifierToken(token)) {
    const rawDisplay = tokens[pos]?.raw ?? '<eof>'
    throwForbiddenSql(
      pluginShortName,
      `Plugin "${pluginShortName}" used invalid or quoted-string identifier "${rawDisplay}" in ${contextLabel}`,
    )
  }
  if (isPunct(tokens[pos + 1], '.')) {
    const second = tokens[pos + 2]?.raw ?? ''
    throwForbiddenSql(
      pluginShortName,
      `Plugin "${pluginShortName}" must not use schema-qualified identifier "${token.raw}.${second}" in ${contextLabel}`,
    )
  }
  return { raw: token.raw, value: token.value, nextPos: pos + 1 }
}

function validateIdentifierList(
  tokens: readonly SqlToken[],
  startPos: number,
  callbacks: PluginSqlGuardCallbacks,
  kind: 'table' | 'index',
  contextLabel: string,
  stopAtCloseParen = false,
): number {
  let pos = startPos
  while (pos < tokens.length) {
    if (stopAtCloseParen && isPunct(tokens[pos], ')')) return pos + 1
    const ident = readSingleIdentifier(tokens, pos, callbacks.pluginShortName, contextLabel)
    if (kind === 'table') callbacks.assertTable(ident.raw)
    else callbacks.assertIndex(ident.raw)
    pos = ident.nextPos
    if (isPunct(tokens[pos], ',')) {
      pos += 1
      continue
    }
    break
  }
  return pos
}

function skipOptionalWords(
  tokens: readonly SqlToken[],
  pos: number,
  sequence: readonly string[],
): number {
  for (let offset = 0; offset < sequence.length; offset += 1) {
    if (!isWord(tokens[pos + offset], sequence[offset] ?? '')) return pos
  }
  return pos + sequence.length
}

function skipMatchingParens(tokens: readonly SqlToken[], openParenPos: number): number {
  if (!isPunct(tokens[openParenPos], '(')) return openParenPos
  let depth = 0
  for (let idx = openParenPos; idx < tokens.length; idx += 1) {
    if (isPunct(tokens[idx], '(')) depth += 1
    else if (isPunct(tokens[idx], ')')) {
      depth -= 1
      if (depth === 0) return idx + 1
    }
  }
  return tokens.length
}

function isCteClauseStart(tokens: readonly SqlToken[], pos: number): boolean {
  if (!isWord(tokens[pos], 'WITH')) return false
  let probe = pos + 1
  if (isWord(tokens[probe], 'RECURSIVE')) probe += 1
  if (!isIdentifierToken(tokens[probe])) return false
  let afterName = probe + 1
  if (isPunct(tokens[afterName], '(')) afterName = skipMatchingParens(tokens, afterName)
  return isWord(tokens[afterName], 'AS')
}

function skipLeadingCteClause(tokens: readonly SqlToken[], startPos: number): number {
  if (!isCteClauseStart(tokens, startPos)) return startPos
  let pos = startPos + 1
  if (isWord(tokens[pos], 'RECURSIVE')) pos += 1
  while (pos < tokens.length) {
    if (!isIdentifierToken(tokens[pos])) break
    pos += 1
    if (isPunct(tokens[pos], '(')) pos = skipMatchingParens(tokens, pos)
    if (isWord(tokens[pos], 'AS')) pos += 1
    if (isWord(tokens[pos], 'NOT')) pos += 1
    if (isWord(tokens[pos], 'MATERIALIZED')) pos += 1
    if (isPunct(tokens[pos], '(')) pos = skipMatchingParens(tokens, pos)
    if (isPunct(tokens[pos], ',')) {
      pos += 1
      continue
    }
    break
  }
  return pos
}

function collectAllowedDdlTableKeywordPositions(
  tokens: readonly SqlToken[],
  mainPos: number,
): ReadonlySet<number> {
  const allowed = new Set<number>()
  const opener = tokens[mainPos]
  if (opener === undefined || opener.kind !== TokenKind.WORD) return allowed

  if (opener.upper === 'CREATE') {
    let pos = mainPos + 1
    if (isWord(tokens[pos], 'OR') && isWord(tokens[pos + 1], 'REPLACE')) pos += 2
    if (
      isWord(tokens[pos], 'TEMP') ||
      isWord(tokens[pos], 'TEMPORARY') ||
      isWord(tokens[pos], 'UNLOGGED')
    ) {
      pos += 1
    }
    if (isWord(tokens[pos], 'TABLE')) {
      allowed.add(pos)
      let colPos = skipOptionalWords(tokens, pos + 1, ['IF', 'NOT', 'EXISTS'])
      if (isIdentifierToken(tokens[colPos])) {
        colPos += 1
        if (isPunct(tokens[colPos], '(')) {
          const closeAfter = skipMatchingParens(tokens, colPos)
          let depth = 0
          for (let i = colPos + 1; i < closeAfter - 1; i += 1) {
            const tok = tokens[i]
            if (isPunct(tok, '(')) {
              depth += 1
              continue
            }
            if (isPunct(tok, ')')) {
              depth = Math.max(0, depth - 1)
              continue
            }
            if (
              depth === 0 &&
              isWord(tok, 'TABLE') &&
              (isPunct(tokens[i - 1], '(') || isPunct(tokens[i - 1], ','))
            ) {
              allowed.add(i)
            }
          }
        }
      }
    }
    return allowed
  }

  if (
    (opener.upper === 'ALTER' || opener.upper === 'DROP' || opener.upper === 'TRUNCATE') &&
    isWord(tokens[mainPos + 1], 'TABLE')
  ) {
    allowed.add(mainPos + 1)
  }
  return allowed
}

function assertSafeCastTargetType(
  tokens: readonly SqlToken[],
  typeStartPos: number,
  callbacks: PluginSqlGuardCallbacks,
  requiredPrefix: string,
): void {
  const first = tokens[typeStartPos]
  if (!isIdentifierToken(first)) return
  const isSchemaQualified = isPunct(tokens[typeStartPos + 1], '.')
  const targetTok = isSchemaQualified ? tokens[typeStartPos + 2] : first
  if (!isIdentifierToken(targetTok)) return

  const lowerType = targetTok.value.toLowerCase()
  if (FORBIDDEN_CAST_TYPE_PATTERN.test(lowerType)) {
    throwForbiddenSql(
      callbacks.pluginShortName,
      `Plugin "${callbacks.pluginShortName}" migration cannot cast to PostgreSQL catalog type "${targetTok.raw}"`,
    )
  }
  if (
    CORE_TABLE_NAME_SET.has(lowerType) ||
    (lowerType.includes(PLUGIN_TABLE_SEPARATOR) && !lowerType.startsWith(requiredPrefix))
  ) {
    throwForbiddenSql(
      callbacks.pluginShortName,
      `Plugin "${callbacks.pluginShortName}" migration cannot cast to restricted table row type "${targetTok.raw}"`,
    )
  }
}

function checkForbiddenFunctionsCastsTableShorthandsAndFks(
  tokens: readonly SqlToken[],
  allowedTableKeywordPositions: ReadonlySet<number>,
  callbacks: PluginSqlGuardCallbacks,
): void {
  const requiredPrefix = `${callbacks.pluginShortName}${PLUGIN_TABLE_SEPARATOR}`
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === undefined) continue

    // Block both unquoted AND quoted privileged/system/meta function calls as well as schema.func().
    if (isIdentifierToken(token) && isPunct(tokens[i + 1], '(')) {
      if (isPunct(tokens[i - 1], '.')) {
        const schemaToken = tokens[i - 2]?.raw ?? ''
        throwForbiddenSql(
          callbacks.pluginShortName,
          `Plugin "${callbacks.pluginShortName}" migration cannot invoke schema-qualified function "${schemaToken}.${token.raw}()"`,
        )
      }
      if (FORBIDDEN_FUNCTION_PATTERN.test(token.value)) {
        throwForbiddenSql(
          callbacks.pluginShortName,
          `Plugin "${callbacks.pluginShortName}" migration cannot invoke restricted SQL function "${token.raw}()"`,
        )
      }
    }

    // Block PostgreSQL `::regclass` / `::reg*` metadata casts and `::users` / `::other__tbl` row-type casts.
    if (isPunct(token, ':') && isPunct(tokens[i + 1], ':')) {
      assertSafeCastTargetType(tokens, i + 2, callbacks, requiredPrefix)
    }
    if (isWord(token, 'CAST') && isPunct(tokens[i + 1], '(')) {
      const closeAfter = skipMatchingParens(tokens, i + 1)
      let depth = 0
      for (let scan = i + 2; scan < closeAfter - 1; scan += 1) {
        if (isPunct(tokens[scan], '(')) depth += 1
        else if (isPunct(tokens[scan], ')')) depth = Math.max(0, depth - 1)
        else if (depth === 0 && isWord(tokens[scan], 'AS')) {
          assertSafeCastTargetType(tokens, scan + 1, callbacks, requiredPrefix)
          break
        }
      }
    }

    // Inverted PostgreSQL `TABLE [ONLY] <ident>` query shorthand rule (`R6-N4`, `R6-N18.1`):
    // blocks `INSERT INTO t TABLE users`, `INSERT INTO t (c) TABLE users`, `WITH x AS (...) TABLE users`,
    // `(TABLE users)`, `AS TABLE users`, while allowing column names like `INSERT INTO rss__t (table)`
    // and `CREATE VIEW rss__v (table)` where `table` is followed by `,` or `)`.
    if (isWord(token, 'TABLE') && !allowedTableKeywordPositions.has(i)) {
      const next = tokens[i + 1]
      if (isWord(next, 'ONLY') || isIdentifierToken(next)) {
        throwForbiddenSql(
          callbacks.pluginShortName,
          `Plugin "${callbacks.pluginShortName}" migration cannot use PostgreSQL TABLE query shorthand`,
        )
      }
    }

    if (isWord(token, 'REFERENCES')) {
      const target = readSingleIdentifier(tokens, i + 1, callbacks.pluginShortName, 'REFERENCES')
      const normalized = target.value.toLowerCase()
      if (CORE_TABLE_NAME_SET.has(normalized) || !normalized.startsWith(requiredPrefix)) {
        throwForbiddenCrossDomainFk(callbacks.pluginShortName, normalized)
      }
    }
  }
}

function checkGlobalTableKeywords(
  tokens: readonly SqlToken[],
  isAlterTableStmt: boolean,
  callbacks: PluginSqlGuardCallbacks,
): void {
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (isWord(tok, 'INHERITS') && isPunct(tokens[i + 1], '(')) {
      validateIdentifierList(tokens, i + 2, callbacks, 'table', 'INHERITS', true)
      continue
    }
    if (isWord(tok, 'PARTITION') && isWord(tokens[i + 1], 'OF')) {
      const target = readSingleIdentifier(tokens, i + 2, callbacks.pluginShortName, 'PARTITION OF')
      callbacks.assertTable(target.raw)
      continue
    }
    if ((isWord(tok, 'ATTACH') || isWord(tok, 'DETACH')) && isWord(tokens[i + 1], 'PARTITION')) {
      const target = readSingleIdentifier(
        tokens,
        i + 2,
        callbacks.pluginShortName,
        `${tok?.upper ?? ''} PARTITION`,
      )
      callbacks.assertTable(target.raw)
      continue
    }
    if (isAlterTableStmt && isWord(tok, 'INHERIT')) {
      const prev = tokens[i - 1]
      const prevPrev = tokens[i - 2]
      const isNoInherit = isWord(prev, 'NO')
      const guardToken = isNoInherit ? prevPrev : prev
      if (guardToken === undefined || !NON_INHERIT_DDL_PREFIXES.has(guardToken.upper)) {
        const target = readSingleIdentifier(tokens, i + 1, callbacks.pluginShortName, 'INHERIT')
        callbacks.assertTable(target.raw)
      }
    }
  }
}

function validateCreateTableClauses(
  tokens: readonly SqlToken[],
  afterTablePos: number,
  callbacks: PluginSqlGuardCallbacks,
): void {
  // Reject MySQL/SQLite `CREATE TABLE x LIKE y` and PostgreSQL `CREATE TABLE x OF type_name`.
  if (isWord(tokens[afterTablePos], 'LIKE') || isWord(tokens[afterTablePos], 'OF')) {
    throwForbiddenSql(
      callbacks.pluginShortName,
      `Plugin "${callbacks.pluginShortName}" cannot use CREATE TABLE ${tokens[afterTablePos]?.upper ?? ''} clause`,
    )
  }

  // Inspect top-level column/table definition list `(...)` for PostgreSQL `(LIKE other_table ...)`.
  if (!isPunct(tokens[afterTablePos], '(')) return
  const closeAfter = skipMatchingParens(tokens, afterTablePos)
  let depth = 0
  for (let i = afterTablePos + 1; i < closeAfter - 1; i += 1) {
    const tok = tokens[i]
    if (isPunct(tok, '(')) {
      depth += 1
      continue
    }
    if (isPunct(tok, ')')) {
      depth = Math.max(0, depth - 1)
      continue
    }
    if (depth === 0 && isWord(tok, 'LIKE')) {
      const prev = tokens[i - 1]
      const isTableElementStart = prev === undefined || isPunct(prev, '(') || isPunct(prev, ',')
      if (isTableElementStart) {
        const likeTarget = readSingleIdentifier(
          tokens,
          i + 1,
          callbacks.pluginShortName,
          'CREATE TABLE (LIKE ...)',
        )
        callbacks.assertTable(likeTarget.raw)
      }
    }
  }
}

function isImplicitKeywordAlias(tokens: readonly SqlToken[], pos: number): boolean {
  const after = tokens[pos + 1]
  if (isPunct(after, ',')) return true
  if (after === undefined || after.kind !== TokenKind.WORD) return false
  return (
    JOIN_MODIFIER_WORDS.has(after.upper) ||
    after.upper === 'ON' ||
    after.upper === 'USING' ||
    after.upper === 'TABLESAMPLE' ||
    after.upper === 'INDEXED' ||
    (after.upper === 'NOT' && isWord(tokens[pos + 2], 'INDEXED'))
  )
}

function isValidTableSourceListTerminator(tokens: readonly SqlToken[], pos: number): boolean {
  const tok = tokens[pos]
  if (tok === undefined || isPunct(tok, ';') || isPunct(tok, ')')) return true
  if (tok.kind !== TokenKind.WORD) return false
  if (TABLE_SOURCE_TERMINATORS.has(tok.upper)) return true
  if (
    tok.upper === 'WITH' &&
    (isWord(tokens[pos + 1], 'CHECK') ||
      isWord(tokens[pos + 1], 'CASCADED') ||
      isWord(tokens[pos + 1], 'LOCAL') ||
      isWord(tokens[pos + 1], 'DATA') ||
      (isWord(tokens[pos + 1], 'NO') && isWord(tokens[pos + 2], 'DATA')))
  ) {
    return true
  }
  return false
}

function skipTableSourceModifiersAndAlias(
  tokens: readonly SqlToken[],
  startPos: number,
  callbacks: PluginSqlGuardCallbacks,
  contextLabel: string,
): number {
  let pos = startPos
  let hasConsumedAlias = false

  while (pos < tokens.length) {
    if (isPunct(tokens[pos], '*')) {
      pos += 1
      continue
    }
    if (isWord(tokens[pos], 'TABLESAMPLE')) {
      pos += 1
      if (!isIdentifierToken(tokens[pos]) || !isPunct(tokens[pos + 1], '(')) {
        throwForbiddenSql(
          callbacks.pluginShortName,
          `Malformed TABLESAMPLE clause in ${contextLabel}`,
        )
      }
      pos = skipMatchingParens(tokens, pos + 1)
      if (isWord(tokens[pos], 'REPEATABLE')) {
        if (!isPunct(tokens[pos + 1], '(')) {
          throwForbiddenSql(
            callbacks.pluginShortName,
            `Malformed REPEATABLE clause in ${contextLabel}`,
          )
        }
        pos = skipMatchingParens(tokens, pos + 1)
      }
      continue
    }
    if (isWord(tokens[pos], 'WITH') && isWord(tokens[pos + 1], 'ORDINALITY')) {
      pos += 2
      continue
    }
    if (isWord(tokens[pos], 'INDEXED') && isWord(tokens[pos + 1], 'BY')) {
      if (!isIdentifierToken(tokens[pos + 2])) {
        throwForbiddenSql(
          callbacks.pluginShortName,
          `Malformed INDEXED BY clause in ${contextLabel}`,
        )
      }
      pos += 3
      continue
    }
    if (isWord(tokens[pos], 'NOT') && isWord(tokens[pos + 1], 'INDEXED')) {
      pos += 2
      continue
    }
    if (!hasConsumedAlias && isWord(tokens[pos], 'AS')) {
      hasConsumedAlias = true
      pos += 1
      if (isIdentifierToken(tokens[pos])) pos += 1
      if (isPunct(tokens[pos], '(')) pos = skipMatchingParens(tokens, pos)
      continue
    }
    if (!hasConsumedAlias) {
      const candidate = tokens[pos]
      const isClauseTerminator =
        candidate?.kind === TokenKind.WORD &&
        (TABLE_SOURCE_TERMINATORS.has(candidate.upper) ||
          isValidTableSourceListTerminator(tokens, pos))
      const isAllowedImplicitAlias =
        isIdentifierToken(candidate) &&
        (candidate.kind === TokenKind.QUOTED_IDENT ||
          (!JOIN_MODIFIER_WORDS.has(candidate.upper) &&
            candidate.upper !== 'USING' &&
            candidate.upper !== 'INDEXED' &&
            candidate.upper !== 'NOT' &&
            (!isClauseTerminator || isImplicitKeywordAlias(tokens, pos))))
      if (isAllowedImplicitAlias) {
        hasConsumedAlias = true
        pos += 1
        if (isPunct(tokens[pos], '(')) pos = skipMatchingParens(tokens, pos)
        continue
      }
    }
    break
  }

  return pos
}

function skipJoinOnExpression(tokens: readonly SqlToken[], startPos: number): number {
  let pos = startPos
  let depth = 0
  while (pos < tokens.length) {
    const tok = tokens[pos]
    if (isPunct(tok, '(')) {
      depth += 1
      pos += 1
      continue
    }
    if (isPunct(tok, ')')) {
      if (depth === 0) break
      depth -= 1
      pos += 1
      continue
    }
    if (depth === 0) {
      if (isPunct(tok, ',') || isPunct(tok, ';')) break
      if (
        tok?.kind === TokenKind.WORD &&
        (JOIN_MODIFIER_WORDS.has(tok.upper) ||
          TABLE_SOURCE_TERMINATORS.has(tok.upper) ||
          tok.upper === 'USING')
      ) {
        break
      }
    }
    pos += 1
  }
  return pos
}

function validateTableSourceList(
  tokens: readonly SqlToken[],
  startPos: number,
  cteNames: ReadonlySet<string>,
  callbacks: PluginSqlGuardCallbacks,
  contextLabel: string,
): number {
  let pos = startPos
  while (pos < tokens.length) {
    if (isWord(tokens[pos], 'ONLY')) pos += 1
    if (isWord(tokens[pos], 'LATERAL')) pos += 1
    const nextTok = tokens[pos]
    if (nextTok === undefined || isPunct(nextTok, ';') || isPunct(nextTok, ')')) break
    if (nextTok.kind === TokenKind.WORD && TABLE_SOURCE_TERMINATORS.has(nextTok.upper)) break

    if (isPunct(nextTok, '(')) {
      const closeAfter = skipMatchingParens(tokens, pos)
      const innerStart = pos + 1
      const innerEnd = Math.max(innerStart, closeAfter - 1)
      const firstInner = tokens[innerStart]
      const isSubquery =
        firstInner !== undefined &&
        firstInner.kind === TokenKind.WORD &&
        SUBQUERY_OPENER_WORDS.has(firstInner.upper)
      if (!isSubquery) {
        const innerSlice = tokens.slice(innerStart, innerEnd)
        validateTableSourceList(innerSlice, 0, cteNames, callbacks, `${contextLabel} (...)`)
      }
      pos = skipTableSourceModifiersAndAlias(tokens, closeAfter, callbacks, contextLabel)
    } else if (isIdentifierToken(nextTok) && isPunct(tokens[pos + 1], '(')) {
      if (nextTok.kind !== TokenKind.WORD || !SAFE_TABLE_VALUED_FUNCTIONS.has(nextTok.upper)) {
        throwForbiddenSql(
          callbacks.pluginShortName,
          `Plugin "${callbacks.pluginShortName}" cannot invoke unapproved table-valued function "${nextTok.raw}()" in ${contextLabel}`,
        )
      }
      const afterFn = skipMatchingParens(tokens, pos + 1)
      pos = skipTableSourceModifiersAndAlias(tokens, afterFn, callbacks, contextLabel)
    } else {
      const target = readSingleIdentifier(tokens, pos, callbacks.pluginShortName, contextLabel)
      if (!cteNames.has(target.value.toLowerCase())) {
        callbacks.assertTable(target.raw)
      }
      pos = skipTableSourceModifiersAndAlias(tokens, target.nextPos, callbacks, contextLabel)
    }

    while (pos < tokens.length) {
      if (isWord(tokens[pos], 'ON')) {
        pos = skipJoinOnExpression(tokens, pos + 1)
        continue
      }
      if (isWord(tokens[pos], 'USING') && isPunct(tokens[pos + 1], '(')) {
        pos = skipMatchingParens(tokens, pos + 1)
        continue
      }
      break
    }

    if (isPunct(tokens[pos], ',')) {
      pos += 1
      continue
    }
    if (tokens[pos]?.kind === TokenKind.WORD && JOIN_MODIFIER_WORDS.has(tokens[pos]?.upper ?? '')) {
      while (
        pos < tokens.length &&
        tokens[pos]?.kind === TokenKind.WORD &&
        JOIN_MODIFIER_WORDS.has(tokens[pos]?.upper ?? '')
      ) {
        const isTerminalJoin =
          tokens[pos]?.upper === 'JOIN' || tokens[pos]?.upper === 'STRAIGHT_JOIN'
        pos += 1
        if (isTerminalJoin) break
      }
      continue
    }
    if (isValidTableSourceListTerminator(tokens, pos)) {
      break
    }
    throwForbiddenSql(
      callbacks.pluginShortName,
      `Plugin "${callbacks.pluginShortName}" used unexpected token "${tokens[pos]?.raw ?? ''}" in ${contextLabel} table source list`,
    )
  }
  return pos
}

function parseAndValidateCteClause(
  tokens: readonly SqlToken[],
  startPos: number,
  activeCtes: Set<string>,
  callbacks: PluginSqlGuardCallbacks,
): number {
  let pos = startPos + 1
  const isRecursive = isWord(tokens[pos], 'RECURSIVE')
  if (isRecursive) pos += 1

  while (pos < tokens.length) {
    const nameToken = tokens[pos]
    if (!isIdentifierToken(nameToken)) break
    const lowerCteName = nameToken.value.toLowerCase()
    if (CORE_TABLE_NAME_SET.has(lowerCteName)) {
      throwForbiddenSql(
        callbacks.pluginShortName,
        `Plugin "${callbacks.pluginShortName}" cannot declare CTE "${nameToken.raw}" shadowing core table`,
      )
    }
    pos += 1
    if (isPunct(tokens[pos], '(')) pos = skipMatchingParens(tokens, pos)
    if (isWord(tokens[pos], 'AS')) pos += 1
    if (isWord(tokens[pos], 'NOT')) pos += 1
    if (isWord(tokens[pos], 'MATERIALIZED')) pos += 1

    // In `WITH RECURSIVE`, the CTE name resolves to itself inside its own definition;
    // in non-recursive `WITH`, validate the body BEFORE exposing the CTE name so it cannot shadow a foreign table.
    if (isRecursive) activeCtes.add(lowerCteName)
    if (isPunct(tokens[pos], '(')) {
      const closeAfter = skipMatchingParens(tokens, pos)
      const bodySlice = tokens.slice(pos + 1, Math.max(pos + 1, closeAfter - 1))
      validateScopedDmlAndSelectReferences(bodySlice, activeCtes, callbacks, null)
      pos = closeAfter
    }
    if (!isRecursive) activeCtes.add(lowerCteName)

    if (isPunct(tokens[pos], ',')) {
      pos += 1
      continue
    }
    break
  }
  return pos
}

function validateScopedDmlAndSelectReferences(
  tokens: readonly SqlToken[],
  outerCtes: ReadonlySet<string>,
  callbacks: PluginSqlGuardCallbacks,
  enclosingFn: string | null,
): void {
  const activeCtes = new Set<string>(outerCtes)
  let activeDmlClause: 'DELETE' | 'MERGE' | 'OTHER' = 'OTHER'

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (tok === undefined) continue

    if (isCteClauseStart(tokens, i)) {
      const afterCte = parseAndValidateCteClause(tokens, i, activeCtes, callbacks)
      i = Math.max(i, afterCte - 1)
      continue
    }

    if (isPunct(tok, '(')) {
      const closeAfter = skipMatchingParens(tokens, i)
      const prev = tokens[i - 1]
      const childFn = prev?.kind === TokenKind.WORD ? prev.upper : null
      const innerSlice = tokens.slice(i + 1, Math.max(i + 1, closeAfter - 1))
      validateScopedDmlAndSelectReferences(innerSlice, activeCtes, callbacks, childFn)
      i = Math.max(i, closeAfter - 1)
      continue
    }

    if (isWord(tok, 'INSERT')) {
      activeDmlClause = 'OTHER'
      let pos = i + 1
      if (isWord(tokens[pos], 'OR')) pos += 2
      if (isWord(tokens[pos], 'INTO')) {
        const target = readSingleIdentifier(
          tokens,
          pos + 1,
          callbacks.pluginShortName,
          'INSERT INTO',
        )
        callbacks.assertTable(target.raw)
      }
      continue
    }
    if (isWord(tok, 'REPLACE') && isWord(tokens[i + 1], 'INTO')) {
      activeDmlClause = 'OTHER'
      const target = readSingleIdentifier(tokens, i + 2, callbacks.pluginShortName, 'REPLACE INTO')
      callbacks.assertTable(target.raw)
      continue
    }
    if (isWord(tok, 'MERGE') && isWord(tokens[i + 1], 'INTO')) {
      activeDmlClause = 'MERGE'
      let pos = i + 2
      if (isWord(tokens[pos], 'ONLY')) pos += 1
      const target = readSingleIdentifier(tokens, pos, callbacks.pluginShortName, 'MERGE INTO')
      callbacks.assertTable(target.raw)
      continue
    }
    if (isWord(tok, 'UPDATE')) {
      const prev = tokens[i - 1]
      const isForNoKeyUpdate =
        isWord(prev, 'KEY') && isWord(tokens[i - 2], 'NO') && isWord(tokens[i - 3], 'FOR')
      if (isForNoKeyUpdate || (prev !== undefined && NON_TABLE_UPDATE_PREFIXES.has(prev.upper))) {
        continue
      }
      activeDmlClause = 'OTHER'
      let pos = i + 1
      if (isWord(tokens[pos], 'OR')) pos += 2
      if (isWord(tokens[pos], 'ONLY')) pos += 1
      const target = readSingleIdentifier(tokens, pos, callbacks.pluginShortName, 'UPDATE')
      callbacks.assertTable(target.raw)
      continue
    }
    if (isWord(tok, 'DELETE') && isWord(tokens[i + 1], 'FROM')) {
      activeDmlClause = 'DELETE'
      let pos = i + 2
      if (isWord(tokens[pos], 'ONLY')) pos += 1
      const target = readSingleIdentifier(tokens, pos, callbacks.pluginShortName, 'DELETE FROM')
      callbacks.assertTable(target.raw)
      continue
    }
    if (isWord(tok, 'SELECT')) {
      activeDmlClause = 'OTHER'
      let scan = i + 1
      let depth = 0
      while (scan < tokens.length) {
        if (isPunct(tokens[scan], '(')) depth += 1
        else if (isPunct(tokens[scan], ')')) depth = Math.max(0, depth - 1)
        else if (depth === 0 && isWord(tokens[scan], 'FROM')) break
        else if (depth === 0 && isWord(tokens[scan], 'INTO')) {
          throwForbiddenSql(
            callbacks.pluginShortName,
            `Plugin "${callbacks.pluginShortName}" migration cannot use SELECT ... INTO`,
          )
        }
        scan += 1
      }
      continue
    }
    if (isWord(tok, 'USING')) {
      if (activeDmlClause === 'DELETE' || activeDmlClause === 'MERGE') {
        validateTableSourceList(tokens, i + 1, activeCtes, callbacks, 'USING')
      }
      continue
    }
    if (isWord(tok, 'FROM') || isWord(tok, 'JOIN')) {
      if (isWord(tok, 'FROM') && enclosingFn !== null && INLINE_FROM_FUNCTIONS.has(enclosingFn)) {
        continue
      }
      if (isWord(tok, 'FROM') && isWord(tokens[i - 1], 'DELETE')) continue
      validateTableSourceList(tokens, i + 1, activeCtes, callbacks, tok.upper)
    }
  }
}

function validateTruncateStatement(
  tokens: readonly SqlToken[],
  mainPos: number,
  callbacks: PluginSqlGuardCallbacks,
): void {
  let pos = mainPos + 1
  if (isWord(tokens[pos], 'TABLE')) pos += 1
  let parsedAny = false
  while (pos < tokens.length) {
    if (isWord(tokens[pos], 'ONLY')) pos += 1
    const target = readSingleIdentifier(tokens, pos, callbacks.pluginShortName, 'TRUNCATE')
    callbacks.assertTable(target.raw)
    parsedAny = true
    pos = target.nextPos
    if (isPunct(tokens[pos], '*')) pos += 1
    if (isPunct(tokens[pos], ',')) {
      pos += 1
      continue
    }
    break
  }
  if (!parsedAny) {
    throwForbiddenSql(callbacks.pluginShortName, 'Malformed TRUNCATE statement in plugin migration')
  }
  while (pos < tokens.length) {
    const trailing = tokens[pos]
    if (
      trailing === undefined ||
      trailing.kind !== TokenKind.WORD ||
      !ALLOWED_TRUNCATE_TRAILING_WORDS.has(trailing.upper)
    ) {
      throwForbiddenSql(
        callbacks.pluginShortName,
        `Plugin "${callbacks.pluginShortName}" used unexpected token "${trailing?.raw ?? ''}" in TRUNCATE statement`,
      )
    }
    pos += 1
  }
}

function validateCreateTriggerStatement(
  tokens: readonly SqlToken[],
  triggerKeywordPos: number,
  callbacks: PluginSqlGuardCallbacks,
): void {
  const pos = skipOptionalWords(tokens, triggerKeywordPos + 1, ['IF', 'NOT', 'EXISTS'])
  const trig = readSingleIdentifier(tokens, pos, callbacks.pluginShortName, 'CREATE TRIGGER')
  callbacks.assertTable(trig.raw)

  let onPos = trig.nextPos
  while (onPos < tokens.length && !isWord(tokens[onPos], 'ON')) {
    if (isPunct(tokens[onPos], ';') || isWord(tokens[onPos], 'BEGIN')) {
      throwForbiddenSql(
        callbacks.pluginShortName,
        'CREATE TRIGGER header malformed before ON target table',
      )
    }
    onPos += 1
  }
  if (onPos >= tokens.length) {
    throwForbiddenSql(callbacks.pluginShortName, 'CREATE TRIGGER missing ON target table')
  }
  const table = readSingleIdentifier(
    tokens,
    onPos + 1,
    callbacks.pluginShortName,
    'CREATE TRIGGER ON',
  )
  callbacks.assertTable(table.raw)

  let beginPos = table.nextPos
  while (beginPos < tokens.length && !isWord(tokens[beginPos], 'BEGIN')) {
    if (isPunct(tokens[beginPos], ';')) {
      throwForbiddenSql(
        callbacks.pluginShortName,
        'CREATE TRIGGER cannot contain top-level semicolon before BEGIN',
      )
    }
    beginPos += 1
  }
  if (beginPos >= tokens.length) {
    throwForbiddenSql(callbacks.pluginShortName, 'CREATE TRIGGER missing BEGIN ... END body')
  }

  // Strip optional trailing semicolon after final END; forbid any other trailing tokens.
  let effectiveEnd = tokens.length - 1
  while (effectiveEnd > beginPos && isPunct(tokens[effectiveEnd], ';')) {
    effectiveEnd -= 1
  }
  if (!isWord(tokens[effectiveEnd], 'END')) {
    throwForbiddenSql(
      callbacks.pluginShortName,
      'CREATE TRIGGER must terminate cleanly with END (trailing statements are forbidden)',
    )
  }

  const bodyTokens = tokens.slice(beginPos + 1, effectiveEnd)
  if (bodyTokens.length === 0) {
    throwForbiddenSql(callbacks.pluginShortName, 'CREATE TRIGGER body cannot be empty')
  }
  for (const tok of bodyTokens) {
    if (isWord(tok, 'BEGIN')) {
      throwForbiddenSql(
        callbacks.pluginShortName,
        'CREATE TRIGGER body cannot contain nested BEGIN blocks',
      )
    }
  }

  const bodyStatements = splitStrictSemicolonStatements(bodyTokens)
  if (bodyStatements.length === 0) {
    throwForbiddenSql(callbacks.pluginShortName, 'CREATE TRIGGER body contains no DML statements')
  }
  for (const bodyStmt of bodyStatements) {
    validateSingleStatement(bodyStmt, callbacks, ALLOWED_TRIGGER_BODY_OPENERS)
  }
}

function validateCreateStatement(
  tokens: readonly SqlToken[],
  startPos: number,
  callbacks: PluginSqlGuardCallbacks,
): void {
  let pos = startPos + 1
  if (isWord(tokens[pos], 'OR') && isWord(tokens[pos + 1], 'REPLACE')) pos += 2
  if (
    isWord(tokens[pos], 'TEMP') ||
    isWord(tokens[pos], 'TEMPORARY') ||
    isWord(tokens[pos], 'UNLOGGED')
  ) {
    pos += 1
  }
  if (isWord(tokens[pos], 'VIRTUAL')) {
    throwForbiddenSql(
      callbacks.pluginShortName,
      `Plugin "${callbacks.pluginShortName}" cannot execute CREATE VIRTUAL TABLE (virtual table modules bypass table-domain isolation)`,
    )
  }
  if (isWord(tokens[pos], 'UNIQUE')) pos += 1
  if (isWord(tokens[pos], 'MATERIALIZED')) pos += 1

  const objTok = tokens[pos]
  if (objTok === undefined || objTok.kind !== TokenKind.WORD) {
    throwForbiddenSql(callbacks.pluginShortName, 'Malformed CREATE statement in plugin migration')
  }
  if (FORBIDDEN_DDL_OBJECT_KINDS.has(objTok.upper)) {
    throwForbiddenSql(
      callbacks.pluginShortName,
      `Plugin "${callbacks.pluginShortName}" cannot execute CREATE ${objTok.upper}`,
    )
  }

  if (objTok.upper === 'TABLE') {
    pos = skipOptionalWords(tokens, pos + 1, ['IF', 'NOT', 'EXISTS'])
    const target = readSingleIdentifier(tokens, pos, callbacks.pluginShortName, 'CREATE TABLE')
    callbacks.assertTable(target.raw)
    validateCreateTableClauses(tokens, target.nextPos, callbacks)
    return
  }

  if (objTok.upper === 'VIEW') {
    pos = skipOptionalWords(tokens, pos + 1, ['IF', 'NOT', 'EXISTS'])
    const target = readSingleIdentifier(tokens, pos, callbacks.pluginShortName, 'CREATE VIEW')
    callbacks.assertTable(target.raw)
    return
  }

  if (objTok.upper === 'INDEX') {
    pos += 1
    if (isWord(tokens[pos], 'CONCURRENTLY')) pos += 1
    pos = skipOptionalWords(tokens, pos, ['IF', 'NOT', 'EXISTS'])
    const idx = readSingleIdentifier(tokens, pos, callbacks.pluginShortName, 'CREATE INDEX')
    callbacks.assertIndex(idx.raw)
    pos = idx.nextPos
    if (!isWord(tokens[pos], 'ON')) {
      throwForbiddenSql(callbacks.pluginShortName, 'CREATE INDEX missing ON target table')
    }
    pos += 1
    if (isWord(tokens[pos], 'ONLY')) pos += 1
    const table = readSingleIdentifier(tokens, pos, callbacks.pluginShortName, 'CREATE INDEX ON')
    callbacks.assertTable(table.raw)
    return
  }

  if (objTok.upper === 'TRIGGER') {
    validateCreateTriggerStatement(tokens, pos, callbacks)
    return
  }

  throwForbiddenSql(
    callbacks.pluginShortName,
    `Plugin "${callbacks.pluginShortName}" cannot execute CREATE ${objTok.upper}`,
  )
}

function validateAlterStatement(
  tokens: readonly SqlToken[],
  startPos: number,
  callbacks: PluginSqlGuardCallbacks,
): void {
  let pos = startPos + 1
  if (isWord(tokens[pos], 'MATERIALIZED')) pos += 1
  const objTok = tokens[pos]
  if (objTok === undefined || objTok.kind !== TokenKind.WORD) {
    throwForbiddenSql(callbacks.pluginShortName, 'Malformed ALTER statement in plugin migration')
  }
  if (objTok.upper === 'TABLE' || objTok.upper === 'VIEW') {
    pos = skipOptionalWords(tokens, pos + 1, ['IF', 'EXISTS'])
    if (isWord(tokens[pos], 'ONLY')) pos += 1
    const target = readSingleIdentifier(
      tokens,
      pos,
      callbacks.pluginShortName,
      `ALTER ${objTok.upper}`,
    )
    callbacks.assertTable(target.raw)
    for (let i = target.nextPos; i < tokens.length; i += 1) {
      if (isWord(tokens[i], 'RENAME') && isWord(tokens[i + 1], 'TO')) {
        const renamed = readSingleIdentifier(tokens, i + 2, callbacks.pluginShortName, 'RENAME TO')
        callbacks.assertTable(renamed.raw)
      }
      if (isWord(tokens[i], 'SET') && isWord(tokens[i + 1], 'SCHEMA')) {
        throwForbiddenSql(
          callbacks.pluginShortName,
          `Plugin "${callbacks.pluginShortName}" cannot execute ALTER ${objTok.upper} SET SCHEMA`,
        )
      }
      if (isWord(tokens[i], 'OWNER') && isWord(tokens[i + 1], 'TO')) {
        throwForbiddenSql(
          callbacks.pluginShortName,
          `Plugin "${callbacks.pluginShortName}" cannot execute ALTER ${objTok.upper} OWNER TO`,
        )
      }
    }
    return
  }
  if (objTok.upper === 'INDEX') {
    pos = skipOptionalWords(tokens, pos + 1, ['IF', 'EXISTS'])
    const idx = readSingleIdentifier(tokens, pos, callbacks.pluginShortName, 'ALTER INDEX')
    callbacks.assertIndex(idx.raw)
    for (let i = idx.nextPos; i < tokens.length; i += 1) {
      if (isWord(tokens[i], 'RENAME') && isWord(tokens[i + 1], 'TO')) {
        const renamed = readSingleIdentifier(
          tokens,
          i + 2,
          callbacks.pluginShortName,
          'ALTER INDEX RENAME TO',
        )
        callbacks.assertIndex(renamed.raw)
      }
      if (isWord(tokens[i], 'OWNER') && isWord(tokens[i + 1], 'TO')) {
        throwForbiddenSql(
          callbacks.pluginShortName,
          `Plugin "${callbacks.pluginShortName}" cannot execute ALTER INDEX OWNER TO`,
        )
      }
    }
    return
  }
  throwForbiddenSql(
    callbacks.pluginShortName,
    `Plugin "${callbacks.pluginShortName}" cannot execute ALTER ${objTok.upper}`,
  )
}

function validateDropStatement(
  tokens: readonly SqlToken[],
  startPos: number,
  callbacks: PluginSqlGuardCallbacks,
): void {
  let pos = startPos + 1
  if (isWord(tokens[pos], 'MATERIALIZED')) pos += 1
  const objTok = tokens[pos]
  if (objTok === undefined || objTok.kind !== TokenKind.WORD) {
    throwForbiddenSql(callbacks.pluginShortName, 'Malformed DROP statement in plugin migration')
  }
  if (objTok.upper === 'TABLE' || objTok.upper === 'VIEW') {
    pos = skipOptionalWords(tokens, pos + 1, ['IF', 'EXISTS'])
    validateIdentifierList(tokens, pos, callbacks, 'table', `DROP ${objTok.upper}`)
    return
  }
  if (objTok.upper === 'INDEX') {
    pos += 1
    if (isWord(tokens[pos], 'CONCURRENTLY')) pos += 1
    pos = skipOptionalWords(tokens, pos, ['IF', 'EXISTS'])
    validateIdentifierList(tokens, pos, callbacks, 'index', 'DROP INDEX')
    return
  }
  if (objTok.upper === 'TRIGGER') {
    pos = skipOptionalWords(tokens, pos + 1, ['IF', 'EXISTS'])
    const trig = readSingleIdentifier(tokens, pos, callbacks.pluginShortName, 'DROP TRIGGER')
    callbacks.assertTable(trig.raw)
    if (isWord(tokens[trig.nextPos], 'ON')) {
      const table = readSingleIdentifier(
        tokens,
        trig.nextPos + 1,
        callbacks.pluginShortName,
        'DROP TRIGGER ON',
      )
      callbacks.assertTable(table.raw)
    }
    return
  }
  throwForbiddenSql(
    callbacks.pluginShortName,
    `Plugin "${callbacks.pluginShortName}" cannot execute DROP ${objTok.upper}`,
  )
}

function validateSingleStatement(
  tokens: readonly SqlToken[],
  callbacks: PluginSqlGuardCallbacks,
  allowedOpeners: ReadonlySet<string>,
): void {
  if (tokens.length === 0) return

  const mainPos = skipLeadingCteClause(tokens, 0)
  const opener = tokens[mainPos]
  if (opener === undefined || opener.kind !== TokenKind.WORD || !allowedOpeners.has(opener.upper)) {
    throwForbiddenSql(
      callbacks.pluginShortName,
      `Plugin "${callbacks.pluginShortName}" migration attempted a forbidden SQL command "${opener?.raw ?? ''}"`,
    )
  }

  const allowedTableKeywordPositions = collectAllowedDdlTableKeywordPositions(tokens, mainPos)
  checkForbiddenFunctionsCastsTableShorthandsAndFks(tokens, allowedTableKeywordPositions, callbacks)

  const isAlterTableStmt = opener.upper === 'ALTER' && isWord(tokens[mainPos + 1], 'TABLE')
  checkGlobalTableKeywords(tokens, isAlterTableStmt, callbacks)
  validateScopedDmlAndSelectReferences(tokens, new Set<string>(), callbacks, null)

  if (opener.upper === 'CREATE') {
    validateCreateStatement(tokens, mainPos, callbacks)
  } else if (opener.upper === 'ALTER') {
    validateAlterStatement(tokens, mainPos, callbacks)
  } else if (opener.upper === 'DROP') {
    validateDropStatement(tokens, mainPos, callbacks)
  } else if (opener.upper === 'TRUNCATE') {
    validateTruncateStatement(tokens, mainPos, callbacks)
  } else if (opener.upper === 'REFRESH') {
    if (!isWord(tokens[mainPos + 1], 'MATERIALIZED') || !isWord(tokens[mainPos + 2], 'VIEW')) {
      throwForbiddenSql(
        callbacks.pluginShortName,
        'Malformed REFRESH statement in plugin migration',
      )
    }
    let pos = mainPos + 3
    if (isWord(tokens[pos], 'CONCURRENTLY')) pos += 1
    const view = readSingleIdentifier(
      tokens,
      pos,
      callbacks.pluginShortName,
      'REFRESH MATERIALIZED VIEW',
    )
    callbacks.assertTable(view.raw)
  }
}

/**
 * Tokenize and validate raw plugin migration SQL fail-closed against strict single-statement
 * boundaries, table/index prefix ownership, cross-domain FKs, virtual tables, PostgreSQL `TABLE`
 * shorthands, `LIKE` clones, quoted/schema-qualified privileged functions, metadata casts, and
 * lexically scoped CTE rules.
 *
 * @param rawSql - Raw SQL string submitted by a plugin migration.
 * @param callbacks - Owning plugin name and table/index prefix assertion callbacks.
 */
export function assertTokenizedPluginSqlAllowed(
  rawSql: string,
  callbacks: PluginSqlGuardCallbacks,
): void {
  const tokens = tokenizeSql(rawSql, callbacks.pluginShortName)
  if (tokens.length === 0) return

  // Only a structurally verified `CREATE TRIGGER` may contain internal semicolons inside `BEGIN ... END`.
  if (isCreateTriggerStatement(tokens)) {
    validateSingleStatement(tokens, callbacks, ALLOWED_TOP_LEVEL_OPENERS)
    return
  }

  // Outside `CREATE TRIGGER`, strictly enforce single-statement execution: every semicolon terminates
  // the statement unconditionally, and multi-statement strings are rejected fail-closed.
  const statements = splitStrictSemicolonStatements(tokens)
  if (statements.length > 1) {
    throwForbiddenSql(
      callbacks.pluginShortName,
      `Plugin "${callbacks.pluginShortName}" migration must execute one SQL statement per call (multi-statement SQL is forbidden)`,
    )
  }
  const single = statements[0]
  if (single !== undefined) {
    validateSingleStatement(single, callbacks, ALLOWED_TOP_LEVEL_OPENERS)
  }
}
