// Strict zero-Chinese & zero-fullwidth red-line checker shared by the Node daemon.
// Keep identical Unicode ranges in hooks/core/cjk.ts so both sides enforce the same boundary.

export const FORBIDDEN_CHINESE_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u2E80-\u2FDF\u2FF0-\u303F\u3100-\u33FF\uFE10-\uFE1F\uFE30-\uFE6F\uFF00-\uFFEF\u{1F200}-\u{1F2FF}\u{20000}-\u{2FA1F}\u{30000}-\u{3347F}]/u

export const FORBIDDEN_CHINESE_GLOBAL_RE = new RegExp(FORBIDDEN_CHINESE_RE.source, 'gu')

const HAN_RE = /\p{Script=Han}/u
const ASCII_WORD_RE = /[A-Za-z0-9]/
const ASCII_ALPHA_OR_TICK_RE = /[A-Za-z`]/
const ASCII_ALNUM_OR_TICK_RE = /[A-Za-z0-9`]/
const ASCII_DIGIT_RE = /[0-9]/

/**
 * Deterministic 1-to-1 replacements for unambiguous CJK / fullwidth / halfwidth
 * punctuation, brackets, whitespace, and small/vertical symbol forms.
 * Fullwidth printable ASCII (U+FF01..U+FF5E) is handled programmatically below.
 * Han characters, Bopomofo, halfwidth Katakana/Hangul, and currency symbols (e.g. ￥)
 * are intentionally excluded and must be handled by Gemini or blocked.
 */
const SIMPLE_SYMBOL_SPECS = new Map()
for (const [chars, ascii, space] of [
  // CJK symbols & punctuation, halfwidth/fullwidth, small & vertical forms
  ['\u3000', ' ', 'none'],
  ['、､﹐﹑︐︑', ',', 'comma'],
  ['。｡﹒︒', '.', 'period'],
  ['﹕︓', ':', 'colon'],
  ['﹔︔', ';', 'trail'],
  ['﹖︖', '?', 'trail'],
  ['﹗︕', '!', 'trail'],
  ['《「〝｢', '"', 'open'],
  ['》」〞〟｣', '"', 'close'],
  ['『', "'", 'open'],
  ['』', "'", 'close'],
  ['【〔〖〘〚︗', '[', 'open'],
  ['】〕〗〙〛︘', ']', 'close'],
  ['〈﹤', '<', 'none'],
  ['〉﹥', '>', 'none'],
  ['〜〰￣', '~', 'none'],
  ['｟﹙', '(', 'none'],
  ['｠﹚', ')', 'none'],
  ['･﹘﹣', '-', 'none'],
  ['￤', '|', 'none'],
  ['﹛', '{', 'none'],
  ['﹜', '}', 'none'],
  ['﹝', '[', 'none'],
  ['﹞', ']', 'none'],
  ['﹟', '#', 'none'],
  ['﹠', '&', 'none'],
  ['﹡', '*', 'none'],
  ['﹢', '+', 'none'],
  ['﹦', '=', 'none'],
  ['﹨', '\\', 'none'],
  ['﹪', '%', 'none'],
  ['﹫', '@', 'none'],
  ['︙', '...', 'none'],
]) {
  const spec = { ascii, space }
  for (const ch of chars) SIMPLE_SYMBOL_SPECS.set(ch, spec)
}

function getSimpleSymbolSpec(ch) {
  const direct = SIMPLE_SYMBOL_SPECS.get(ch)
  if (direct) return direct
  const cp = ch.codePointAt(0)
  // Fullwidth printable ASCII U+FF01..U+FF5E maps directly to ASCII U+0021..U+007E.
  if (cp >= 0xff01 && cp <= 0xff5e) {
    const ascii = String.fromCharCode(cp - 0xfee0)
    let space = 'none'
    if (ascii === ',') space = 'comma'
    else if (ascii === '.') space = 'period'
    else if (ascii === ':') space = 'colon'
    else if (ascii === ';' || ascii === '!' || ascii === '?') space = 'trail'
    return { ascii, space }
  }
  return null
}

function formatCodePoint(ch) {
  const cp = ch.codePointAt(0)
  return `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`
}

function classifyForbiddenChar(ch) {
  const cp = ch.codePointAt(0)
  if (HAN_RE.test(ch)) return 'Han/CJK ideograph'
  if (cp >= 0xff00 && cp <= 0xffef) return 'Fullwidth/halfwidth CJK form'
  if (cp >= 0x3000 && cp <= 0x303f) return 'CJK symbol/punctuation'
  if (cp >= 0xfe10 && cp <= 0xfe6f) return 'CJK compatibility/small form'
  if (cp >= 0x1f200 && cp <= 0x1f2ff) return 'Enclosed ideographic symbol'
  return 'CJK/Chinese Unicode character'
}

function getAsciiHint(ch) {
  return getSimpleSymbolSpec(ch)?.ascii ?? null
}

/**
 * First-pass deterministic fixer: scans text and replaces ONLY unambiguous
 * fullwidth/halfwidth/CJK punctuation, brackets, whitespace, and fullwidth ASCII
 * with their standard ASCII equivalents (with natural English spacing).
 * Never strips or guesses Han/CJK words, Katakana/Hangul, or currency symbols.
 */
export function replaceSimpleForbiddenSymbols(text, { skipCode = true } = {}) {
  if (typeof text !== 'string' || !text || !FORBIDDEN_CHINESE_RE.test(text)) {
    return { text: typeof text === 'string' ? text : '', replacedCount: 0, replacements: [] }
  }

  const recordMap = new Map()
  let replacedCount = 0
  let out = ''

  const segments = skipCode ? splitCodeSegments(text) : [{ text, isCode: false }]
  for (const part of segments) {
    if (part.isCode || !FORBIDDEN_CHINESE_RE.test(part.text)) {
      out += part.text
      continue
    }
    FORBIDDEN_CHINESE_GLOBAL_RE.lastIndex = 0
    let cursor = 0
    let m
    while ((m = FORBIDDEN_CHINESE_GLOBAL_RE.exec(part.text)) !== null) {
      const ch = m[0]
      const spec = getSimpleSymbolSpec(ch)
      if (!spec) continue

      out += part.text.slice(cursor, m.index)
      const nextIdx = m.index + ch.length
      const prevOut = out.length > 0 ? out[out.length - 1] : ''
      let rawNext = ''
      if (nextIdx < part.text.length) {
        const cp = part.text.codePointAt(nextIdx)
        rawNext = cp > 0xffff ? part.text.slice(nextIdx, nextIdx + 2) : part.text[nextIdx]
      } else {
        rawNext = text[part.end] ?? ''
      }
      const nextResolved = rawNext ? getSimpleSymbolSpec(rawNext)?.ascii?.[0] ?? rawNext : ''

      let piece = spec.ascii
      if (spec.space === 'open') {
        if (prevOut && ASCII_WORD_RE.test(prevOut)) piece = ` ${piece}`
      } else if (spec.space === 'close') {
        if (nextResolved && ASCII_WORD_RE.test(nextResolved)) piece = `${piece} `
      } else if (spec.space === 'comma') {
        const numericPair = prevOut && nextResolved && ASCII_DIGIT_RE.test(prevOut) && ASCII_DIGIT_RE.test(nextResolved)
        if (!numericPair && nextResolved && ASCII_ALNUM_OR_TICK_RE.test(nextResolved)) piece = `${piece} `
      } else if (spec.space === 'period') {
        const numericPair = prevOut && nextResolved && ASCII_DIGIT_RE.test(prevOut) && ASCII_DIGIT_RE.test(nextResolved)
        if (!numericPair && nextResolved && ASCII_ALPHA_OR_TICK_RE.test(nextResolved)) piece = `${piece} `
      } else if (spec.space === 'colon' || spec.space === 'trail') {
        if (nextResolved && ASCII_ALPHA_OR_TICK_RE.test(nextResolved)) piece = `${piece} `
      }

      out += piece
      cursor = nextIdx
      replacedCount++

      const existing = recordMap.get(ch)
      if (existing) {
        existing.count++
      } else {
        recordMap.set(ch, {
          char: ch,
          codePoint: formatCodePoint(ch),
          replacement: spec.ascii,
          count: 1,
        })
      }
    }
    if (cursor < part.text.length) out += part.text.slice(cursor)
  }

  return {
    text: out,
    replacedCount,
    replacements: Array.from(recordMap.values()),
  }
}

function makeSnippet(text, start, end, radius = 18) {
  const left = Math.max(0, start - radius)
  const right = Math.min(text.length, end + radius)
  const prefix = left > 0 ? '...' : ''
  const suffix = right < text.length ? '...' : ''
  const before = text.slice(left, start).replace(/\r?\n/g, '\\n')
  const mid = end - start > 80
    ? text.slice(start, start + 32) + '… (' + (end - start) + ' chars) …' + text.slice(end - 32, end)
    : text.slice(start, end).replace(/\r?\n/g, '\\n')
  const after = text.slice(end, right).replace(/\r?\n/g, '\\n')
  return `${prefix}${before}>>>${mid}<<<${after}${suffix}`
}

export function containsForbiddenChinese(text) {
  return typeof text === 'string' && FORBIDDEN_CHINESE_RE.test(text)
}

const FENCED_CODE_RE = /^[ \t]*(`{3,}(?=[^`\n]*\n)|~{3,}(?!~))[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm
const INLINE_CODE_RE = /(?<!`)(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/g
const TYPOGRAPHY_RE = /[\u2013\u2014\u2018-\u201F\u2026\u00A0]|\r\n/g
const TYPOGRAPHY_MAP = {
  '\u2018': "'", '\u2019': "'", '\u201A': "'", '\u201B': "'",
  '\u201C': '"', '\u201D': '"', '\u201E': '"', '\u201F': '"',
  '\u2026': '...', '\u2013': ' - ', '\u2014': ' - ', '\u00A0': ' ', '\r\n': '\n',
}

export function splitCodeSegments(text) {
  if (!text) return []
  const hasTick = text.includes('`')
  const hasFence = (hasTick && text.includes('```')) || text.includes('~~~')
  if (!hasTick && !hasFence) return [{ isCode: false, text, start: 0, end: text.length }]

  const segments = []
  let start = 0
  function append(end, isCode) {
    if (end > start) segments.push({ isCode, text: text.slice(start, end), start, end })
    start = end
  }
  function inline(end) {
    if (!hasTick) return append(end, false)
    const offset = start
    for (const match of text.slice(start, end).matchAll(INLINE_CODE_RE)) {
      const index = offset + match.index
      append(index, false)
      append(index + match[0].length, true)
    }
    append(end, false)
  }
  if (hasFence) {
    for (const match of text.matchAll(FENCED_CODE_RE)) {
      inline(match.index)
      append(match.index + match[0].length, true)
    }
  }
  inline(text.length)
  return segments
}

export function maskCodeForGuard(text, allowed) {
  if (!text.includes('`') && !text.includes('~~~')) return text
  return splitCodeSegments(text)
    .map(part => !(part.isCode && (!allowed || allowed.has(part.text))) ? part.text : part.text.includes('\n') ? part.text.replace(/[^\n]/g, ' ') : ' '.repeat(part.text.length))
    .join('')
}

export function restrictedInput(text) {
  if (!containsForbiddenChinese(text)) return false
  const masked = maskCodeForGuard(text)
  return masked === text || containsForbiddenChinese(masked)
}

export function findForbiddenChinese(text, limit = 8, { skipCode = true } = {}) {
  if (!containsForbiddenChinese(text)) return []
  const matches = []
  const target = skipCode ? maskCodeForGuard(text) : text
  FORBIDDEN_CHINESE_GLOBAL_RE.lastIndex = 0
  let m
  while ((m = FORBIDDEN_CHINESE_GLOBAL_RE.exec(target)) !== null) {
    const ch = m[0]
    matches.push({
      char: ch,
      codePoint: formatCodePoint(ch),
      index: m.index,
      category: classifyForbiddenChar(ch),
      asciiHint: getAsciiHint(ch),
      snippet: makeSnippet(text, m.index, m.index + ch.length),
    })
    if (matches.length >= limit) break
  }
  return matches
}

/**
 * Full diagnostic scan of forbidden Chinese / fullwidth / CJK Unicode characters:
 * returns exact counts, deduplicated codepoint inventory, and grouped contiguous spans
 * with context snippets so a rejection prompt can pinpoint every violation cleanly.
 */
export function analyzeForbiddenChinese(text, { charLimit = 16, spanLimit = 8, skipCode = true, allowedCode } = {}) {
  if (!containsForbiddenChinese(text)) {
    return { totalCount: 0, matches: [], uniqueChars: [], spans: [], summary: '' }
  }
  const matches = []
  const uniqueMap = new Map()
  const spans = []
  let totalCount = 0
  let activeSpan = null

  const flushSpan = () => {
    if (activeSpan && spans.length < spanLimit) {
      spans.push({
        text: activeSpan.text,
        start: activeSpan.start,
        end: activeSpan.end,
        codePoints: activeSpan.codePoints,
        snippet: makeSnippet(text, activeSpan.start, activeSpan.end),
      })
    }
  }

  const target = skipCode ? maskCodeForGuard(text, allowedCode) : text
  FORBIDDEN_CHINESE_GLOBAL_RE.lastIndex = 0
  let m
  while ((m = FORBIDDEN_CHINESE_GLOBAL_RE.exec(target)) !== null) {
    const ch = m[0]
    const start = m.index
    const end = start + ch.length
    totalCount++

    let item = uniqueMap.get(ch)
    if (item) {
      item.count++
    } else {
      item = {
        char: ch,
        codePoint: formatCodePoint(ch),
        category: classifyForbiddenChar(ch),
        asciiHint: getAsciiHint(ch),
        count: 1,
      }
      uniqueMap.set(ch, item)
    }

    if (matches.length < charLimit) {
      matches.push({
        char: ch,
        codePoint: item.codePoint,
        index: start,
        category: item.category,
        asciiHint: item.asciiHint,
        snippet: makeSnippet(text, start, end),
      })
    }

    if (spans.length < spanLimit) {
      if (activeSpan && start === activeSpan.end) {
        activeSpan.end = end
        activeSpan.text += ch
        activeSpan.codePoints.push(item.codePoint)
      } else {
        flushSpan()
        activeSpan = spans.length < spanLimit ? { text: ch, start, end, codePoints: [item.codePoint] } : null
      }
    }
  }

  flushSpan()

  const uniqueChars = Array.from(uniqueMap.values())
  const summary = formatForbiddenSummary(uniqueChars.slice(0, charLimit))
  return { totalCount, matches, uniqueChars, spans, summary }
}

export function formatForbiddenSummary(matches) {
  return matches.map(m => m.codePoint).join(', ')
}

export function formatForbiddenDiagnostics(analysis) {
  if (!analysis || analysis.totalCount === 0) return ''
  const lines = [
    `Detected ${analysis.totalCount} forbidden character(s) across ${analysis.uniqueChars.length} unique code point(s):`,
  ]
  for (const item of analysis.uniqueChars.slice(0, 16)) {
    const guidance = item.asciiHint
      ? `replace with ASCII '${item.asciiHint}'`
      : 'translate or describe in natural ASCII English'
    lines.push(`- '${item.char}' (${item.codePoint}, ${item.category}; ${guidance}) x${item.count}`)
  }
  if (analysis.uniqueChars.length > 16) {
    lines.push(`- ... and ${analysis.uniqueChars.length - 16} more unique forbidden character(s)`)
  }
  if (analysis.spans.length > 0) {
    lines.push('')
    lines.push('Exact locations in your previous English draft (offending segments marked with >>>...<<<):')
    analysis.spans.forEach((span, idx) => {
      const cps = span.codePoints.slice(0, 6).join(', ') + (span.codePoints.length > 6 ? ', ...' : '')
      lines.push(`${idx + 1}. offset ${span.start} [${cps}]: "${span.snippet}"`)
    })
  }
  return lines.join('\n')
}

/**
 * Normalizes typographic smart quotes, ellipses, dashes, and NBSP into clean ASCII English.
 * Never strips or silently deletes Han/CJK characters; those must fail the strict check.
 */
export function normalizeEnglishAsciiTypography(text) {
  if (typeof text !== 'string') return ''
  TYPOGRAPHY_RE.lastIndex = 0
  if (!TYPOGRAPHY_RE.test(text)) return text.trim()
  return splitCodeSegments(text)
    .map(part => part.isCode ? part.text : part.text.replace(TYPOGRAPHY_RE, ch => TYPOGRAPHY_MAP[ch]))
    .join('')
    .trim()
}

/**
 * Deterministic 64-bit hex hash (dual independent FNV-1a lanes) for correlating
 * transcript text blocks across ui.render, turn.step, and persisted bilingual cache.
 */
export function hashText(text) {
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
