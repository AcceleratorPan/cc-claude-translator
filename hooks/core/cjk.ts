// Strict zero-Chinese & zero-fullwidth red-line guard (must stay identical to worker/lib/cjk-guard.mjs).

export const FORBIDDEN_CHINESE_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u2E80-\u2FDF\u2FF0-\u303F\u3100-\u33FF\uFE10-\uFE1F\uFE30-\uFE6F\uFF00-\uFFEF\u{1F200}-\u{1F2FF}\u{20000}-\u{2FA1F}\u{30000}-\u{3347F}]/u

export const FORBIDDEN_CHINESE_GLOBAL_RE = new RegExp(FORBIDDEN_CHINESE_RE.source, 'gu')

export type ForbiddenMatch = {
  char: string
  codePoint: string
  index: number
}

export function containsForbiddenChinese(text: string): boolean {
  return typeof text === 'string' && FORBIDDEN_CHINESE_RE.test(text)
}

const fencedCode = /^[ \t]*(`{3,}(?=[^`\n]*\n)|~{3,}(?!~))[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm

export function splitCodeSegments(text: string) {
  const segments: { isCode: boolean; text: string; start: number; end: number }[] = []
  let start = 0
  function append(end: number, isCode: boolean) {
    if (end > start) segments.push({ isCode, text: text.slice(start, end), start, end })
    start = end
  }
  function inline(end: number) {
    const offset = start
    for (const match of text.slice(start, end).matchAll(/(?<!`)(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/g)) {
      const index = offset + match.index
      append(index, false)
      append(index + match[0].length, true)
    }
    append(end, false)
  }
  for (const match of text.matchAll(fencedCode)) {
    inline(match.index)
    append(match.index + match[0].length, true)
  }
  inline(text.length)
  return segments
}

export function maskCodeForGuard(text: string) {
  return splitCodeSegments(text).map(part => part.isCode ? part.text.replace(/[^\n]/g, ' ') : part.text).join('')
}

export function mostlyCodeOrCommands(text: string) {
  const lines = text.replace(fencedCode, block => block.replace(/^/gm, '> ')).split('\n')
  return lines.filter(line => /^[$>] /.test(line)).length >= lines.length * 0.6
}

export function needsOutputTranslation(text: string) {
  const prose = maskCodeForGuard(text)
  return !containsForbiddenChinese(prose) && /[a-z][^a-z]*[a-z][^a-z]*[a-z]/i.test(prose)
}

export function restrictedInput(text: string) {
  return containsForbiddenChinese(maskCodeForGuard(text))
}

export function findForbiddenChinese(text: string, limit = 8, { skipCode = true } = {}): ForbiddenMatch[] {
  if (typeof text !== 'string' || !text) return []
  const matches: ForbiddenMatch[] = []
  const target = skipCode ? maskCodeForGuard(text) : text
  FORBIDDEN_CHINESE_GLOBAL_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = FORBIDDEN_CHINESE_GLOBAL_RE.exec(target)) !== null) {
    const char = match[0]!
    const cp = char.codePointAt(0)!
    matches.push({
      char,
      codePoint: `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`,
      index: match.index,
    })
    if (matches.length >= limit) break
  }
  return matches
}

export function formatForbiddenSummary(matches: readonly ForbiddenMatch[]): string {
  return matches.map(m => m.codePoint).join(', ')
}

export function normalizeEnglishAsciiTypography(text: string): string {
  return splitCodeSegments(text).map(part => part.isCode ? part.text : part.text
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/\u2026/g, '...')
    .replace(/[\u2013\u2014]/g, ' - ')
    .replace(/\u00A0/g, ' ')
    .replace(/\r\n/g, '\n')
  ).join('').trim()
}

export function parseRawPrefix(text: string): { isRaw: boolean; body: string } {
  const match = /^(?:::|!)raw(?:[ \t]+|\r?\n)([\s\S]*)$/i.exec(text.trimStart())
  if (!match) return { isRaw: false, body: text }
  return { isRaw: true, body: match[1] ?? '' }
}

/**
 * Deterministic 64-bit hex hash (dual independent FNV-1a lanes) for correlating
 * transcript text blocks across ui.render, turn.step, and persisted bilingual cache.
 */
export function hashText(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n').trim()
  let h1 = 0x811c9dc5
  let h2 = 0x050c5d1f
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i)
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= code ^ ((i + 1) & 0xff)
    h2 = Math.imul(h2, 0x27d4eb2d)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`
}

const hashes = new Map<string, string>()

export function clearHashCache() {
  hashes.clear()
}

export function hashTextCached(text: string): string {
  if (text.length > 4096) return hashText(text)
  const hash = hashes.get(text) ?? hashText(text)
  hashes.delete(text)
  hashes.set(text, hash)
  if (hashes.size > 512) hashes.delete(hashes.keys().next().value!)
  return hash
}

/** Purely local Claude Code slash commands whose arguments never go to the model as natural-language prompts. */
const LOCAL_NON_PROMPT_COMMANDS = new Set([
  'model',
  'models',
  'effort',
  'resume',
  'rename',
  'clear',
  'rewind',
  'undo',
  'branch',
  'fork',
  'config',
  'settings',
  'plugin',
  'plugins',
  'status',
  'cost',
  'context',
  'usage',
  'quota',
  'diff',
  'copy',
  'export',
  'mcp',
  'hooks',
  'permissions',
  'memory',
  'cd',
  'add-dir',
  'help',
  'exit',
  'quit',
  'logout',
  'login',
  'theme',
  'vim',
  'keybindings',
  'terminal-setup',
  'doctor',
  'bug',
  'feedback',
  'release-notes',
  'changelog',
  'tasks',
  'agents',
  'skills',
])

export function isLocalNonPromptCommand(name: string): boolean {
  return LOCAL_NON_PROMPT_COMMANDS.has(name.toLowerCase())
}

export function userSource(origin: { kind: string; asUser?: boolean }) {
  return ['composer', 'bridge', 'sdk', 'unclassified', 'scheduled-trigger', 'slack-ping', 'channel',
    'projects-relay', 'auto-continuation'].includes(origin.kind) || origin.asUser === true
}

export function isUserRejection(text: string) {
  return /^\s*(?:<tool_use_error>\s*)?(?:(?:the )?user (?:doesn't want to proceed|rejected|declined|denied|interrupted)|rejected by user)\b/i.test(text)
}

export function extractUserRejectionFeedback(text: string): { prefix: string; feedback: string } | null {
  if (!isUserRejection(text) || !restrictedInput(text)) return null
  const prefix = /^[\s\S]*?(?:reason|feedback|message|instead|said|told you|wants to tell you|following|rejected by user|user rejected|user declined):[ \t\r\n]*/i.exec(text)?.[0]
  if (!prefix || restrictedInput(prefix)) return { prefix: '', feedback: text }
  return { prefix, feedback: text.slice(prefix.length) }
}
