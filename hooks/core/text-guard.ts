// Strict zero-Chinese & zero-fullwidth red-line guard (must stay identical to worker/lib/text-guard.mjs).

export const FORBIDDEN_CHINESE_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u2E80-\u2FDF\u2FF0-\u303F\u3100-\u33FF\uFE10-\uFE1F\uFE30-\uFE6F\uFF00-\uFFEF\u{1F200}-\u{1F2FF}\u{20000}-\u{2FA1F}\u{30000}-\u{3347F}]/u

export function containsForbiddenChinese(text: string): boolean {
  return typeof text === 'string' && FORBIDDEN_CHINESE_RE.test(text)
}

const FENCED_CODE_RE = /^[ \t]*(`{3,}(?=[^`\n]*\n)|~{3,}(?!~))[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm
const INLINE_CODE_RE = /(?<!`)(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/g
const THREE_ALPHA_RE = /[a-z][^a-z]*[a-z][^a-z]*[a-z]/i
const LINE_PROMPT_RE = /^[$>] /
const RAW_PREFIX_RE = /^(?:::|!)raw(?:[ \t]+|\r?\n)([\s\S]*)$/i
const REJECTION_RE = /^\s*(?:<tool_use_error>\s*)?(?:(?:the )?user (?:doesn't want to proceed|rejected|declined|denied|interrupted)|rejected by user)\b/i
const REJECTION_PREFIX_RE = /^[\s\S]*?(?:reason|feedback|message|instead|said|told you|wants to tell you|following|rejected by user|user rejected|user declined):[ \t\r\n]*/i

export function maskCodeForGuard(text: string) {
  if (!text.includes('`') && !text.includes('~~~')) return text
  // Mask fences first so inline backticks inside them cannot affect the surrounding prose.
  return text
    .replace(FENCED_CODE_RE, code => code.replace(/[^\n]/g, ' '))
    .replace(INLINE_CODE_RE, code => ' '.repeat(code.length))
}

export function mostlyCodeOrCommands(text: string) {
  const normalized = text.includes('```') || text.includes('~~~')
    ? text.replace(FENCED_CODE_RE, block => block.replace(/^/gm, '> '))
    : text
  const lines = normalized.split('\n')
  let count = 0
  for (const line of lines) if (LINE_PROMPT_RE.test(line)) count++
  return count >= lines.length * 0.6
}

export function needsOutputTranslation(text: string) {
  const prose = maskCodeForGuard(text)
  return !containsForbiddenChinese(prose) && THREE_ALPHA_RE.test(prose)
}

export function restrictedInput(text: string) {
  if (!containsForbiddenChinese(text)) return false
  const masked = maskCodeForGuard(text)
  return masked === text || containsForbiddenChinese(masked)
}

export function parseRawPrefix(text: string): { isRaw: boolean; body: string } {
  const match = RAW_PREFIX_RE.exec(text.trimStart())
  if (!match) return { isRaw: false, body: text }
  return { isRaw: true, body: match[1] ?? '' }
}

/**
 * Deterministic 64-bit hex hash (dual independent FNV-1a lanes) for correlating
 * transcript text blocks across ui.render, turn.step, and persisted bilingual cache.
 */
export function hashText(text: string): string {
  const normalized = (text.includes('\r') ? text.replace(/\r\n/g, '\n') : text).trim()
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

const MAX_HASH_ENTRIES = 512
const MAX_HASH_CHARS = 2 * 1024 * 1024
const MAX_HASH_KEY_CHARS = 256 * 1024
const hashes = new Map<string, string>()
let cachedHashChars = 0

export function clearHashCache() {
  hashes.clear()
  cachedHashChars = 0
}

export function hashTextCached(text: string): string {
  if (text.length > MAX_HASH_KEY_CHARS) return hashText(text)
  let hash = hashes.get(text)
  if (hash !== undefined) {
    hashes.delete(text)
    hashes.set(text, hash)
    return hash
  }
  hash = hashText(text)
  hashes.set(text, hash)
  cachedHashChars += text.length
  while (hashes.size > MAX_HASH_ENTRIES || cachedHashChars > MAX_HASH_CHARS) {
    const oldest = hashes.keys().next().value
    if (oldest === undefined) break
    hashes.delete(oldest)
    cachedHashChars -= oldest.length
  }
  return hash
}

/** Purely local Claude Code slash commands whose arguments never go to the model as natural-language prompts. */
const LOCAL_NON_PROMPT_COMMANDS = new Set([
  'model', 'models', 'effort', 'resume', 'rename', 'clear', 'rewind', 'undo', 'branch', 'fork',
  'config', 'settings', 'plugin', 'plugins', 'status', 'cost', 'context', 'usage', 'quota', 'diff',
  'copy', 'export', 'mcp', 'hooks', 'permissions', 'memory', 'cd', 'add-dir', 'help', 'exit', 'quit',
  'logout', 'login', 'theme', 'vim', 'keybindings', 'terminal-setup', 'doctor', 'bug', 'feedback',
  'release-notes', 'changelog', 'tasks', 'agents', 'skills',
])

export function isLocalNonPromptCommand(name: string): boolean {
  return LOCAL_NON_PROMPT_COMMANDS.has(name.toLowerCase())
}

const USER_SOURCE_KINDS = new Set([
  'composer', 'bridge', 'sdk', 'unclassified', 'scheduled-trigger', 'slack-ping', 'channel',
  'projects-relay', 'auto-continuation',
])

export function userSource(origin: { kind: string; asUser?: boolean }) {
  return USER_SOURCE_KINDS.has(origin.kind) || origin.asUser === true
}

export function isUserRejection(text: string) {
  return REJECTION_RE.test(text)
}

export function extractUserRejectionFeedback(text: string): { prefix: string; feedback: string } | null {
  if (!isUserRejection(text) || !restrictedInput(text)) return null
  const prefix = REJECTION_PREFIX_RE.exec(text)?.[0]
  if (!prefix || restrictedInput(prefix)) return { prefix: '', feedback: text }
  return { prefix, feedback: text.slice(prefix.length) }
}
