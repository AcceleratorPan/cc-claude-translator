// Strict zero-Chinese & zero-fullwidth red-line guard (must stay identical to worker/lib/cjk-guard.mjs).

export const FORBIDDEN_CHINESE_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u2E80-\u2FDF\u2FF0-\u303F\u3100-\u312F\u3190-\u31EF\u3200-\u33FF\uFE10-\uFE1F\uFE30-\uFE6F\uFF00-\uFFEF\u{1F200}-\u{1F2FF}]/u

export const FORBIDDEN_CHINESE_GLOBAL_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u2E80-\u2FDF\u2FF0-\u303F\u3100-\u312F\u3190-\u31EF\u3200-\u33FF\uFE10-\uFE1F\uFE30-\uFE6F\uFF00-\uFFEF\u{1F200}-\u{1F2FF}]/gu

export type ForbiddenMatch = {
  char: string
  codePoint: string
  index: number
}

export function containsForbiddenChinese(text: string): boolean {
  return typeof text === 'string' && FORBIDDEN_CHINESE_RE.test(text)
}

export function findForbiddenChinese(text: string, limit = 8): ForbiddenMatch[] {
  if (typeof text !== 'string' || !text) return []
  const matches: ForbiddenMatch[] = []
  FORBIDDEN_CHINESE_GLOBAL_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = FORBIDDEN_CHINESE_GLOBAL_RE.exec(text)) !== null) {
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
  return text
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/\u2026/g, '...')
    .replace(/[\u2013\u2014]/g, ' - ')
    .replace(/\u00A0/g, ' ')
    .replace(/\r\n/g, '\n')
    .trim()
}

export function parseRawPrefix(text: string): { isRaw: boolean; body: string } {
  const match = /^!raw(?:[ \t]+|\r?\n)([\s\S]*)$/i.exec(text.trimStart())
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

/** Purely local Claude Code slash commands whose arguments never go to the model as natural-language prompts. */
const LOCAL_NON_PROMPT_COMMANDS = new Set([
  'tr',
  'translator',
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
  'statusline',
  'terminal-setup',
  'doctor',
  'bug',
  'feedback',
  'release-notes',
  'changelog',
  'tasks',
  'agents',
  'skills',
  'codex',
  'agy',
])

export function isLocalNonPromptCommand(name: string): boolean {
  return LOCAL_NON_PROMPT_COMMANDS.has(name.toLowerCase())
}

const USER_REJECTION_PATTERNS = [
  /^(?:The user doesn't want to proceed|User rejected|The user declined|User declined|The user interrupted)[\s\S]*?(?:reason|feedback|message|instead|said):\s*([\s\S]+)$/i,
  /^Rejected by user:\s*([\s\S]+)$/i,
]

/**
 * Matches Claude Code's user-rejection error templates on tool results so we ONLY
 * translate user-authored rejection feedback and NEVER touch repo code read by Read/Grep/Bash.
 */
export function extractUserRejectionFeedback(text: string): { prefix: string; feedback: string } | null {
  if (!text || !containsForbiddenChinese(text)) return null
  for (const re of USER_REJECTION_PATTERNS) {
    const match = re.exec(text)
    if (match && match[1]?.trim()) {
      const feedback = match[1]
      const idx = text.lastIndexOf(feedback)
      if (idx >= 0) {
        return { prefix: text.slice(0, idx), feedback }
      }
    }
  }
  return null
}
