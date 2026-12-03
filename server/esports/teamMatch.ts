import type { Cs2Team } from './types'

const plain = (value: string): string => value.replace(/^@/, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Roster qualifiers that distinguish a sister/youth squad from the main roster (e.g. Spirit vs Spirit Academy). */
const SUB_ROSTER_QUALIFIERS = ['academy', 'junior', 'jr', 'fe', 'female', 'women', 'youth', 'rising', 'ii'] as const
const TRAILING_QUALIFIER_RE = new RegExp(`^[\\s._-]*(?:${SUB_ROSTER_QUALIFIERS.join('|')})(?=$|[^a-z0-9])`, 'i')
const HAS_QUALIFIER_RE = new RegExp(`(?:^|[^a-z0-9])(?:${SUB_ROSTER_QUALIFIERS.join('|')})(?=$|[^a-z0-9])`, 'i')
const VS_SPLIT_RE = /\s+(?:vs\.?|v\.s\.?)\s+/i

export function extractMatchupSides(title: string): [string, string] | null {
  const cleaned = title.replace(/^\s*(?:\[[^\]]{1,24}\]|【[^】]{1,24}】)\s*/g, '').trim()
  const match = VS_SPLIT_RE.exec(cleaned)
  if (!match) return null
  const left = cleaned.slice(0, match.index).trim()
  const right = cleaned.slice(match.index + match[0].length).trim()
  return left && right ? [left, right] : null
}

export function teamTokens(team: Cs2Team): string[] {
  const raw = [team.short, team.name].filter((item): item is string => Boolean(item && item.trim() && item !== 'TBD'))
  const tokens = new Set<string>()
  for (const item of raw) {
    const cleaned = item.trim().toLowerCase()
    const compact = plain(cleaned)
    if (compact.length >= 2) tokens.add(compact)
    const stripped = plain(cleaned.replace(/\b(?:team|esports|gaming|clan|club|cs2|cs)\b/gi, ''))
    if (stripped.length >= 2) tokens.add(stripped)
    // Common broadcast shorthand such as "BC.Game" -> "bc.g" / "bcg".
    const dotPrefix = /^([a-z0-9]{2,6})\.([a-z])/i.exec(cleaned)
    if (dotPrefix) tokens.add(`${dotPrefix[1]!.toLowerCase()}${dotPrefix[2]!.toLowerCase()}`)
    // Number-led broadcast shorthand such as "100 Thieves" -> "100t".
    const numPrefix = /^(\d{2,4})\s+([a-z])/i.exec(cleaned)
    if (numPrefix) tokens.add(`${numPrefix[1]}${numPrefix[2]!.toLowerCase()}`)
  }
  return [...tokens]
}

function teamHasQualifier(team: Cs2Team): boolean {
  return HAS_QUALIFIER_RE.test(`${team.name} ${team.short ?? ''}`)
}

function segmentMatchesToken(segment: string, token: string, allowQualifier: boolean): boolean {
  const lower = segment.toLowerCase()
  const useBoundary = (token.length <= 3 && /^[a-z0-9]+$/.test(token)) || /^\d{2,4}[a-z]$/.test(token)
  if (useBoundary) {
    const pattern = new RegExp(`(?:^|[^a-z0-9])(${token.split('').map(escapeRegex).join('\\.?')})(?=$|[^a-z0-9])`, 'gi')
    for (const match of lower.matchAll(pattern)) {
      const end = (match.index ?? 0) + match[0].length
      if (!allowQualifier && TRAILING_QUALIFIER_RE.test(lower.slice(end))) continue
      return true
    }
    return false
  }
  if (/^[a-z0-9]+$/.test(token)) {
    const pattern = new RegExp(`(?:^|[^a-z0-9])(${token.split('').map(escapeRegex).join('[\\s._-]*')})(?=$|[^a-z0-9])`, 'gi')
    for (const match of lower.matchAll(pattern)) {
      const end = (match.index ?? 0) + match[0].length
      if (!allowQualifier && TRAILING_QUALIFIER_RE.test(lower.slice(end))) continue
      return true
    }
    // Fall back to compact match for CJK-adjacent ASCII names (e.g. "PGL新加坡Major" / "Liquid赛事"),
    // still guarding against trailing sister-team qualifiers.
    const compact = plain(segment)
    const index = compact.indexOf(token)
    if (index >= 0) {
      const afterCompact = compact.slice(index + token.length)
      if (!allowQualifier && SUB_ROSTER_QUALIFIERS.some(q => afterCompact.startsWith(q))) return false
      return true
    }
    return false
  }
  return plain(segment).includes(token)
}

export function titleMatchesTeam(title: string, team: Cs2Team): boolean {
  const allowQualifier = teamHasQualifier(team)
  const tokens = teamTokens(team)
  if (!tokens.length) return false
  const sides = extractMatchupSides(title)
  const targets = sides ? sides : [title]
  for (const token of tokens) {
    if (targets.some(segment => segmentMatchesToken(segment, token, allowQualifier))) return true
  }
  return false
}
