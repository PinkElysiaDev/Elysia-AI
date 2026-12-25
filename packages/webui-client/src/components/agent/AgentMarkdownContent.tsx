import { Check, Copy } from 'lucide-react'
import { Fragment, type JSX, type ReactNode, useCallback, useEffect, useRef, useState } from 'react'

const COPY_FEEDBACK_MS = 1_500
const COPY_CODE_LABEL = '复制代码'
const COPIED_CODE_LABEL = '已复制'
const DEFAULT_CODE_LANG_LABEL = 'code'
const MAX_HEADING_LEVEL = 4
const DEFAULT_HEADING_LEVEL = 3
const HTTP_PROTOCOL_PREFIX = 'http://'
const HTTPS_PROTOCOL_PREFIX = 'https://'
const MD_BLOCK_KEY_PREFIX = 'md-block-'

const FENCED_CODE_OPEN_PREFIX = '```'
const HEADING_PATTERN = /^(#{1,4})\s+(.+)$/
const UNORDERED_LIST_PATTERN = /^[-*]\s+(.+)$/
const ORDERED_LIST_PATTERN = /^\d+\.\s+(.+)$/
const BLOCKQUOTE_PATTERN = /^>\s?(.*)$/
const HORIZONTAL_RULE_PATTERN = /^(?:---+|\*\*\*+|___+)$/
const INLINE_TOKEN_PATTERN =
  /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\))/g

const HEADING_TAGS = ['h1', 'h2', 'h3', 'h4'] as const
const PARAGRAPH_CLASS = 'whitespace-pre-wrap break-words text-sm leading-relaxed'

const HEADING_CLASS_BY_LEVEL: Readonly<Record<number, string>> = {
  1: 'text-base font-semibold leading-snug text-[var(--studio-ink-primary)]',
  2: 'text-[15px] font-semibold leading-snug text-[var(--studio-ink-primary)]',
  3: 'text-sm font-semibold leading-snug text-[var(--studio-ink-primary)]',
  4: 'text-[13px] font-semibold leading-snug text-[var(--studio-ink-primary)]',
}

type MarkdownBlock =
  | { readonly kind: 'code'; readonly language: string; readonly content: string }
  | { readonly kind: 'heading'; readonly level: number; readonly content: string }
  | { readonly kind: 'unordered-list'; readonly items: readonly string[] }
  | { readonly kind: 'ordered-list'; readonly items: readonly string[] }
  | { readonly kind: 'blockquote'; readonly lines: readonly string[] }
  | { readonly kind: 'hr' }
  | { readonly kind: 'paragraph'; readonly content: string }

/**
 * Copy text to the system clipboard and expose a timed confirmation flag for button feedback.
 *
 * @returns Current copied state and a copy trigger callback.
 */
export function useClipboardCopyFeedback(): {
  readonly isCopied: boolean
  readonly copyText: (text: string) => void
} {
  const [isCopied, setIsCopied] = useState(false)
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) clearTimeout(resetTimerRef.current)
    }
  }, [])

  const copyText = useCallback((text: string): void => {
    void navigator.clipboard?.writeText(text)
    setIsCopied(true)
    if (resetTimerRef.current !== null) clearTimeout(resetTimerRef.current)
    resetTimerRef.current = setTimeout(() => setIsCopied(false), COPY_FEEDBACK_MS)
  }, [])

  return { isCopied, copyText }
}

function collectFencedCodeBlock(
  lines: readonly string[],
  startIndex: number,
  openingTrimmedLine: string,
): { readonly block: MarkdownBlock; readonly nextIndex: number } {
  const language = openingTrimmedLine.slice(FENCED_CODE_OPEN_PREFIX.length).trim()
  const codeLines: string[] = []
  let index = startIndex + 1

  while (index < lines.length) {
    const candidate = lines[index] ?? ''
    if (candidate.trim().startsWith(FENCED_CODE_OPEN_PREFIX)) {
      index += 1
      break
    }
    codeLines.push(candidate)
    index += 1
  }

  return {
    block: { kind: 'code', language, content: codeLines.join('\n') },
    nextIndex: index,
  }
}

function collectPatternLines(
  lines: readonly string[],
  startIndex: number,
  pattern: RegExp,
  shouldTrim: boolean,
): { readonly items: readonly string[]; readonly nextIndex: number } {
  const items: string[] = []
  let index = startIndex

  while (index < lines.length) {
    const candidate = lines[index] ?? ''
    const match = pattern.exec(shouldTrim ? candidate.trim() : candidate)
    if (!match) break
    items.push(match[1] ?? '')
    index += 1
  }

  return { items, nextIndex: index }
}

function isBlockBoundaryLine(line: string, trimmedLine: string): boolean {
  return (
    trimmedLine.length === 0 ||
    trimmedLine.startsWith(FENCED_CODE_OPEN_PREFIX) ||
    HORIZONTAL_RULE_PATTERN.test(trimmedLine) ||
    HEADING_PATTERN.test(trimmedLine) ||
    BLOCKQUOTE_PATTERN.test(line) ||
    UNORDERED_LIST_PATTERN.test(trimmedLine) ||
    ORDERED_LIST_PATTERN.test(trimmedLine)
  )
}

function collectParagraphBlock(
  lines: readonly string[],
  startIndex: number,
): { readonly block: MarkdownBlock; readonly nextIndex: number } {
  const paragraphLines: string[] = []
  let index = startIndex

  while (index < lines.length) {
    const candidate = lines[index] ?? ''
    if (isBlockBoundaryLine(candidate, candidate.trim())) break
    paragraphLines.push(candidate)
    index += 1
  }

  return {
    block: { kind: 'paragraph', content: paragraphLines.join('\n') },
    nextIndex: index,
  }
}

function parseMarkdownBlocks(rawText: string): readonly MarkdownBlock[] {
  const lines = rawText.replace(/\r\n/g, '\n').split('\n')
  const blocks: MarkdownBlock[] = []
  let index = 0

  while (index < lines.length) {
    const line = lines[index] ?? ''
    const trimmed = line.trim()

    if (trimmed.length === 0) {
      index += 1
      continue
    }

    if (trimmed.startsWith(FENCED_CODE_OPEN_PREFIX)) {
      const result = collectFencedCodeBlock(lines, index, trimmed)
      blocks.push(result.block)
      index = result.nextIndex
      continue
    }

    if (HORIZONTAL_RULE_PATTERN.test(trimmed)) {
      blocks.push({ kind: 'hr' })
      index += 1
      continue
    }

    const headingMatch = HEADING_PATTERN.exec(trimmed)
    if (headingMatch) {
      const hashes = headingMatch[1] ?? '#'
      const content = headingMatch[2] ?? ''
      blocks.push({ kind: 'heading', level: Math.min(MAX_HEADING_LEVEL, hashes.length), content })
      index += 1
      continue
    }

    if (BLOCKQUOTE_PATTERN.test(line)) {
      const result = collectPatternLines(lines, index, BLOCKQUOTE_PATTERN, false)
      blocks.push({ kind: 'blockquote', lines: result.items })
      index = result.nextIndex
      continue
    }

    if (UNORDERED_LIST_PATTERN.test(trimmed)) {
      const result = collectPatternLines(lines, index, UNORDERED_LIST_PATTERN, true)
      blocks.push({ kind: 'unordered-list', items: result.items })
      index = result.nextIndex
      continue
    }

    if (ORDERED_LIST_PATTERN.test(trimmed)) {
      const result = collectPatternLines(lines, index, ORDERED_LIST_PATTERN, true)
      blocks.push({ kind: 'ordered-list', items: result.items })
      index = result.nextIndex
      continue
    }

    const paragraphResult = collectParagraphBlock(lines, index)
    blocks.push(paragraphResult.block)
    index = paragraphResult.nextIndex
  }

  return blocks
}

function isSafeHttpUrl(url: string): boolean {
  return url.startsWith(HTTPS_PROTOCOL_PREFIX) || url.startsWith(HTTP_PROTOCOL_PREFIX)
}

function renderInlineToken(
  token: string,
  linkLabel: string | undefined,
  linkHref: string | undefined,
  key: string,
): ReactNode {
  if (token.startsWith('`') && token.endsWith('`')) {
    return (
      <code
        key={key}
        className="studio-mono rounded-[var(--studio-radius-xs)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] px-1.5 py-0.5 text-[12px] text-[var(--studio-ink-primary)]"
      >
        {token.slice(1, -1)}
      </code>
    )
  }

  if (token.startsWith('**') && token.endsWith('**')) {
    return (
      <strong key={key} className="font-semibold text-[var(--studio-ink-primary)]">
        {token.slice(2, -2)}
      </strong>
    )
  }

  if (token.startsWith('*') && token.endsWith('*')) {
    return (
      <em key={key} className="italic">
        {token.slice(1, -1)}
      </em>
    )
  }

  if (linkLabel !== undefined && linkHref !== undefined && isSafeHttpUrl(linkHref)) {
    return (
      <a
        key={key}
        href={linkHref}
        target="_blank"
        rel="noopener noreferrer"
        className="text-[var(--studio-accent)] underline underline-offset-2 hover:opacity-80"
      >
        {linkLabel}
      </a>
    )
  }

  return token
}

function renderInlineMarkdown(text: string, keyPrefix: string): readonly ReactNode[] {
  const nodes: ReactNode[] = []
  let cursor = 0
  let tokenIndex = 0
  INLINE_TOKEN_PATTERN.lastIndex = 0

  for (let match = INLINE_TOKEN_PATTERN.exec(text); match !== null; ) {
    const token = match[0]
    if (match.index > cursor) {
      nodes.push(text.slice(cursor, match.index))
    }

    const key = `${keyPrefix}-${String(tokenIndex)}`
    tokenIndex += 1
    nodes.push(renderInlineToken(token, match[2], match[3], key))

    cursor = match.index + token.length
    match = INLINE_TOKEN_PATTERN.exec(text)
  }

  if (cursor < text.length) {
    nodes.push(text.slice(cursor))
  }
  return nodes
}

function CodeBlockCard(props: {
  readonly language: string
  readonly content: string
}): JSX.Element {
  const { isCopied, copyText } = useClipboardCopyFeedback()

  return (
    <div className="overflow-hidden rounded-[var(--studio-radius-md)] border border-[var(--studio-hairline)] bg-[var(--studio-surface-subtle)] shadow-[var(--studio-shadow-key)]">
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 studio-hairline-b bg-[var(--studio-surface)]/85">
        <span className="studio-mono text-[11px] font-medium text-[var(--studio-ink-muted)]">
          {props.language || DEFAULT_CODE_LANG_LABEL}
        </span>
        <button
          type="button"
          onClick={() => copyText(props.content)}
          aria-label={isCopied ? COPIED_CODE_LABEL : COPY_CODE_LABEL}
          className="inline-flex items-center gap-1 rounded-[var(--studio-radius-xs)] px-2 py-0.5 text-[11px] text-[var(--studio-ink-secondary)] hover:bg-[var(--studio-surface-hover)] hover:text-[var(--studio-ink-primary)] cursor-pointer transition-colors"
        >
          {isCopied ? (
            <Check className="h-3 w-3 text-[var(--studio-ok)]" />
          ) : (
            <Copy className="h-3 w-3" />
          )}
          <span>{isCopied ? COPIED_CODE_LABEL : COPY_CODE_LABEL}</span>
        </button>
      </div>
      <pre className="studio-mono overflow-x-auto p-3 text-xs leading-relaxed text-[var(--studio-ink-primary)]">
        <code>{props.content}</code>
      </pre>
    </div>
  )
}

function renderMarkdownBlock(
  block: MarkdownBlock,
  blockIndex: number,
  trailing?: ReactNode,
): JSX.Element {
  const key = `${MD_BLOCK_KEY_PREFIX}${String(blockIndex)}`

  if (block.kind === 'code') {
    return <CodeBlockCard key={key} language={block.language} content={block.content} />
  }

  if (block.kind === 'hr') {
    return <hr key={key} className="border-0 studio-hairline-t my-2" />
  }

  if (block.kind === 'heading') {
    const HeadingTag = HEADING_TAGS[block.level - 1] ?? 'h3'
    const headingClass =
      HEADING_CLASS_BY_LEVEL[block.level] ?? HEADING_CLASS_BY_LEVEL[DEFAULT_HEADING_LEVEL]
    return (
      <HeadingTag key={key} className={headingClass}>
        {renderInlineMarkdown(block.content, key)}
      </HeadingTag>
    )
  }

  if (block.kind === 'blockquote') {
    return (
      <blockquote
        key={key}
        className="border-l-2 border-[var(--studio-accent-border)] pl-3 text-sm leading-relaxed text-[var(--studio-ink-secondary)]"
      >
        {block.lines.map((line, lineIndex) => (
          <Fragment key={`${key}-q-${String(lineIndex)}`}>
            {lineIndex > 0 && <br />}
            {renderInlineMarkdown(line, `${key}-q-${String(lineIndex)}`)}
          </Fragment>
        ))}
      </blockquote>
    )
  }

  if (block.kind === 'unordered-list') {
    return (
      <ul key={key} className="list-disc pl-5 space-y-1 text-sm leading-relaxed">
        {block.items.map((item, itemIndex) => (
          <li key={`${key}-ul-${String(itemIndex)}`}>
            {renderInlineMarkdown(item, `${key}-ul-${String(itemIndex)}`)}
          </li>
        ))}
      </ul>
    )
  }

  if (block.kind === 'ordered-list') {
    return (
      <ol key={key} className="list-decimal pl-5 space-y-1 text-sm leading-relaxed">
        {block.items.map((item, itemIndex) => (
          <li key={`${key}-ol-${String(itemIndex)}`}>
            {renderInlineMarkdown(item, `${key}-ol-${String(itemIndex)}`)}
          </li>
        ))}
      </ol>
    )
  }

  return (
    <p key={key} className={PARAGRAPH_CLASS}>
      {renderInlineMarkdown(block.content, key)}
      {trailing}
    </p>
  )
}

/** Props accepted by {@link AgentMarkdownContent}. */
export interface AgentMarkdownContentProps {
  readonly text: string
  readonly trailing?: ReactNode
}

/**
 * Pure, XSS-safe React Markdown renderer (no `dangerouslySetInnerHTML`) supporting fenced code
 * blocks with clipboard copy, headings, lists, blockquotes, dividers, inline code, emphasis, and
 * safe HTTP(S) links.
 */
export function AgentMarkdownContent(props: AgentMarkdownContentProps): JSX.Element | null {
  const blocks = parseMarkdownBlocks(props.text)

  if (blocks.length === 0) {
    return props.trailing ? <div>{props.trailing}</div> : null
  }

  const lastIndex = blocks.length - 1
  const hasTrailingParagraph = blocks[lastIndex]?.kind === 'paragraph'

  return (
    <div className="space-y-2.5 text-[var(--studio-ink-primary)] break-words">
      {blocks.map((block, index) =>
        renderMarkdownBlock(
          block,
          index,
          props.trailing && index === lastIndex && hasTrailingParagraph
            ? props.trailing
            : undefined,
        ),
      )}
      {props.trailing && !hasTrailingParagraph && <div>{props.trailing}</div>}
    </div>
  )
}
