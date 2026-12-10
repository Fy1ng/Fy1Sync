export interface ReleaseNoteListItem {
  text: string
  children: string[]
}

export type ReleaseNoteBlock =
  | { kind: 'heading'; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; items: ReleaseNoteListItem[] }

export type InlineNoteToken =
  | { kind: 'text'; text: string }
  | { kind: 'bold'; text: string }
  | { kind: 'code'; text: string }

interface RawSection {
  heading: string | null
  lines: string[]
}

const PRIMARY_HEADING_RE = /^(?:更新内容|主要更新|主要更新内容|变更内容|更新日志)$/
const BOILERPLATE_HEADING_RE = /^(?:更新方式|安装与升级说明|下载选择|下载|升级方式)$/
const SECTION_HEADING_RE = /^##[ \t]+([\s\S]+)$/
const SUB_HEADING_RE = /^#{3,6}[ \t]+([\s\S]+)$/
const TOP_BULLET_RE = /^(?:[-*•]|\d+\.)[ \t]+([\s\S]+)$/
const NESTED_BULLET_RE = /^(?: {2,}|\t)(?:[-*•]|\d+\.)[ \t]+([\s\S]+)$/
const INLINE_TOKEN_RE = /`([^`\n]+)`|\*\*([^*\n]+)\*\*/g

function splitSections(rawNotes: string): RawSection[] {
  const lines = rawNotes.replace(/\r\n?/g, '\n').split('\n')
  const startIndex = lines[0]?.startsWith('# ') ? 1 : 0
  const sections: RawSection[] = []
  let current: RawSection | null = null
  for (let index = startIndex; index < lines.length; index++) {
    const line = lines[index]!
    const headingMatch = SECTION_HEADING_RE.exec(line.trim())
    if (headingMatch) {
      if (current) sections.push(current)
      current = { heading: headingMatch[1]!.trim(), lines: [] }
    } else if (current) {
      current.lines.push(line)
    } else if (line.trim()) {
      current = { heading: null, lines: [line] }
    }
  }
  if (current) sections.push(current)
  return sections.filter(section => section.lines.some(line => line.trim().length > 0))
}

function parseSectionLines(lines: readonly string[]): ReleaseNoteBlock[] {
  const blocks: ReleaseNoteBlock[] = []
  let currentList: ReleaseNoteListItem[] | null = null

  const flushList = (): void => {
    if (currentList && currentList.length > 0) {
      blocks.push({ kind: 'list', items: currentList })
    }
    currentList = null
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) {
      continue
    }

    const subHeading = SUB_HEADING_RE.exec(trimmed)
    if (subHeading) {
      flushList()
      blocks.push({ kind: 'heading', text: subHeading[1]!.trim() })
      continue
    }

    const nestedBullet = NESTED_BULLET_RE.exec(rawLine)
    if (nestedBullet) {
      const text = nestedBullet[1]!.trim()
      if (!text) continue
      if (currentList && currentList.length > 0) {
        currentList[currentList.length - 1]!.children.push(text)
      } else {
        currentList = [{ text, children: [] }]
      }
      continue
    }

    const topBullet = TOP_BULLET_RE.exec(trimmed)
    if (topBullet) {
      const text = topBullet[1]!.trim()
      if (!text) continue
      if (!currentList) currentList = []
      currentList.push({ text, children: [] })
      continue
    }

    flushList()
    blocks.push({ kind: 'paragraph', text: trimmed })
  }

  flushList()
  return blocks
}

/**
 * Extracts the primary changelog content from signed release notes for display inside the
 * update prompt, omitting redundant delivery/install boilerplate sections.
 */
export function extractPrimaryReleaseNotes(rawNotes: string | null | undefined): ReleaseNoteBlock[] {
  if (typeof rawNotes !== 'string' || !rawNotes.trim()) return []
  const sections = splitSections(rawNotes)
  if (sections.length === 0) return []

  const primarySections = sections.filter(section => !section.heading || !BOILERPLATE_HEADING_RE.test(section.heading))
  if (primarySections.length === 0) return []

  const blocks: ReleaseNoteBlock[] = []
  for (const section of primarySections) {
    const parsed = parseSectionLines(section.lines)
    if (parsed.length === 0) continue
    if (section.heading && !PRIMARY_HEADING_RE.test(section.heading)) {
      blocks.push({ kind: 'heading', text: section.heading })
    }
    blocks.push(...parsed)
  }
  return blocks
}

/**
 * Tokenizes inline `code` and **bold** spans safely into plain data without any HTML interpretation.
 */
export function parseInlineNoteTokens(text: string): InlineNoteToken[] {
  if (!text) return []
  const tokens: InlineNoteToken[] = []
  let cursor = 0
  INLINE_TOKEN_RE.lastIndex = 0
  for (;;) {
    const match = INLINE_TOKEN_RE.exec(text)
    if (!match) break
    if (match.index > cursor) {
      tokens.push({ kind: 'text', text: text.slice(cursor, match.index) })
    }
    if (match[1] !== undefined) {
      tokens.push({ kind: 'code', text: match[1] })
    } else if (match[2] !== undefined) {
      tokens.push({ kind: 'bold', text: match[2] })
    }
    cursor = match.index + match[0].length
  }
  if (cursor < text.length) {
    tokens.push({ kind: 'text', text: text.slice(cursor) })
  }
  return tokens
}
