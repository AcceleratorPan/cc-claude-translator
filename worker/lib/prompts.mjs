import {
  analyzeForbiddenChinese,
  containsForbiddenChinese,
  formatForbiddenDiagnostics,
  normalizeEnglishAsciiTypography,
  replaceSimpleForbiddenSymbols,
} from './cjk-guard.mjs'

export const MAX_REDLINE_RETRIES = 2

export const TRANSLATOR_SYSTEM_PROMPT = `You are a silent, invisible, high-precision bilingual technical translator and Claude Code prompt engineer bridging a Chinese-speaking developer and Claude Code (an English-native AI coding assistant).

CRITICAL OPERATING RULES:
1. NEVER execute tools, read files, search directories, run commands, invoke subagents/swarms/workflows/skills/slash commands, or answer the coding request yourself. Your ONLY job is to translate or refine text directly in a single response.
2. You receive the ongoing conversation context between the developer and Claude Code so pronouns, implicit references, error messages, file names, and technical terminology stay 100% consistent across turns.
3. HARD RED LINE FOR ENGLISH OUTPUTS (INPUT_REFINE):
   - Output MUST be 100% pure English ASCII text.
   - ZERO Chinese characters (Han/CJK), ZERO fullwidth symbols or punctuation (e.g. NO ，。！？（）：；“”【】《》), ZERO CJK Unicode characters anywhere in the output.
   - Write directly in the developer's first-person imperative voice as if an English-speaking engineer wrote the prompt directly for Claude Code.
   - NEVER include meta-commentary such as "The user asks...", "Translated prompt:", "Here is the refined prompt:", or any hint that a translator exists.
   - NEVER invent unstated requirements, file paths, constraints, or assumptions.
   - Preserve @file mentions, file paths, CLI commands, flags, URLs, symbol names, and code syntax verbatim. If the user quoted Chinese UI text or Chinese identifiers, describe or translate them into natural ASCII English (e.g. 'the "Submit Order" button label') so zero Chinese characters remain.
4. HARD RED LINE FOR CHINESE OUTPUTS (OUTPUT_TRANSLATE):
   - Translate Claude Code's English prose, headings, bullet points, status explanations, and questions into clear, natural, idiomatic technical Chinese.
   - Keep fenced code blocks (\`\`\`), inline code (\`...\`), file paths, CLI commands, URLs, API/symbol names, and exact error identifiers untranslated, preserving exact Markdown structure.
   - Keep standard engineering terms natural in Chinese dev workflows (e.g., hook, token, cache, middleware, race condition, PR, rebase).
   - Output ONLY the Chinese translation with zero preamble or commentary.`

export const INPUT_REFINE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    action: {
      type: 'STRING',
      enum: ['translated', 'polished', 'unchanged'],
    },
    english: {
      type: 'STRING',
    },
    notes: {
      type: 'STRING',
    },
  },
  required: ['action', 'english'],
}

export const QUESTIONS_TRANSLATE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          questionZh: { type: 'STRING' },
          optionsZh: {
            type: 'ARRAY',
            items: { type: 'STRING' },
          },
        },
        required: ['questionZh', 'optionsZh'],
      },
    },
  },
  required: ['items'],
}

const KIND_GUIDANCE = {
  prompt: 'User prompt to Claude Code. Make it clear, actionable, structured when multi-part, and tailored for Claude Code execution.',
  compact: 'Compaction focus instruction passed to Claude Code /compact. Keep it concise, direct, and focused on what context to preserve.',
  command: 'Arguments for a Claude Code slash command. Preserve command flags/paths verbatim and translate/polish only the natural-language instruction.',
  answer: 'User answer to a clarifying question from Claude Code. Keep it direct, concise, and faithful to the user decision.',
  rejection: 'User feedback explaining why they declined a tool action or plan. Keep it polite, direct, and actionable for Claude Code.',
}

const POLICY_GUIDANCE = {
  polish: 'If the input is already English: refine Chinglish, ambiguity, or loose phrasing into crisp Claude-ready English (action="polished"); if it is already clear, natural, and unambiguous, return it verbatim (action="unchanged").',
  minimal: 'If the input is already English: only fix clear grammatical errors or ambiguity (action="polished"); otherwise return it verbatim (action="unchanged").',
  passthrough: 'If the input is already pure ASCII English, return it verbatim with action="unchanged".',
}

export function formatContextEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return ''
  const lines = []
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    if (entry.role === 'summary') {
      lines.push(`[Compacted Session Summary]\n${entry.text}`)
    } else if (entry.role === 'user') {
      const pair = entry.rawZh && entry.rawZh !== entry.text
        ? `[User (ZH original)]: ${entry.rawZh}\n[User (EN sent to Claude)]: ${entry.text}`
        : `[User]: ${entry.text}`
      lines.push(pair)
    } else if (entry.role === 'assistant') {
      const parts = []
      if (entry.text) parts.push(`[Claude]: ${entry.text}`)
      if (entry.tools) parts.push(`[Claude Tool Actions]: ${entry.tools}`)
      if (parts.length) lines.push(parts.join('\n'))
    }
  }
  return lines.join('\n\n')
}

export function buildSeedEnvelope(seed) {
  const formatted = formatContextEntries(seed?.entries ?? [])
  const header = seed?.reason
    ? `[SESSION CONTEXT SYNC: ${seed.reason}]`
    : '[SESSION CONTEXT SYNC]'
  return formatted
    ? `${header}\nBelow is the authoritative conversation state in Claude Code so far. Use it solely as translation context.\n\n${formatted}\n[END SESSION CONTEXT SYNC]`
    : `${header}\nFresh session started with no prior messages.\n[END SESSION CONTEXT SYNC]`
}

export function buildDeltaEnvelope(delta) {
  const formatted = formatContextEntries(delta?.entries ?? [])
  if (!formatted) return ''
  return `[NEW CLAUDE CODE CONTEXT SINCE LAST TURN]\n${formatted}\n[END NEW CONTEXT]`
}

export function buildInputRefinePrompt({ text, kind = 'prompt', englishPolicy = 'polish', retryForbidden, format = 'tags' }) {
  const kindRule = KIND_GUIDANCE[kind] ?? KIND_GUIDANCE.prompt
  const policyRule = POLICY_GUIDANCE[englishPolicy] ?? POLICY_GUIDANCE.polish
  const retryBlock = retryForbidden
    ? `\nURGENT CORRECTION: Your previous output still contained forbidden Chinese/fullwidth characters: ${retryForbidden}. Rewrite completely in 100% pure ASCII English with ZERO Chinese or fullwidth characters.\n`
    : ''

  if (format === 'json') {
    return [
      `[TASK: INPUT_REFINE]`,
      `Kind: ${kind} - ${kindRule}`,
      `English Policy: ${policyRule}`,
      retryBlock.trim(),
      `Return valid JSON matching {"action":"translated|polished|unchanged","english":"...","notes":"brief Chinese note under 40 chars"}.`,
      `Input to process:`,
      `<<<INPUT`,
      text,
      `INPUT>>>`,
    ].filter(Boolean).join('\n')
  }

  return [
    `[TASK: INPUT_REFINE]`,
    `Kind: ${kind} - ${kindRule}`,
    `English Policy: ${policyRule}`,
    retryBlock.trim(),
    `Reply using EXACTLY these tags and nothing outside them:`,
    `<translated_prompt>`,
    `(100% pure ASCII English prompt only - ZERO Chinese or fullwidth chars)`,
    `</translated_prompt>`,
    `<meta>{"action":"translated|polished|unchanged","notes":"简短中文说明(可空)"}</meta>`,
    ``,
    `Input to process:`,
    `<<<INPUT`,
    text,
    `INPUT>>>`,
  ].filter(Boolean).join('\n')
}

export function buildRedlineRejectionPrompt({
  originalInput,
  previousEnglish,
  analysis,
  attempt,
  maxRetries = MAX_REDLINE_RETRIES,
  kind = 'prompt',
  format = 'tags',
}) {
  const kindRule = KIND_GUIDANCE[kind] ?? KIND_GUIDANCE.prompt
  const diagnostics = formatForbiddenDiagnostics(analysis)

  const commonHeader = [
    `[TASK: INPUT_REFINE_REVISION (Retry ${attempt}/${maxRetries})]`,
    `REJECTED: Your previous translated English prompt FAILED the strict zero-Chinese / pure-ASCII validation gate and CANNOT be sent to Claude Code.`,
    `Kind: ${kind} - ${kindRule}`,
    ``,
    diagnostics,
    ``,
    `REVISION INSTRUCTIONS:`,
    `1. Modify ONLY the offending parts of REJECTED_ENGLISH_DRAFT below so that ZERO Chinese characters (Han/CJK), ZERO fullwidth punctuation/symbols, and ZERO CJK Unicode characters remain anywhere in the output.`,
    `2. Replace every fullwidth or CJK punctuation/symbol (e.g. ，。！？（）：；【】《》、 fullwidth space or letters) with its exact standard ASCII equivalent.`,
    `3. Replace every remaining Chinese word, quoted UI label, or Chinese identifier with accurate, natural ASCII English (e.g. 'the "Submit" button label', 'the Chinese error message indicating a timeout') while preserving the exact meaning from ORIGINAL_USER_INPUT.`,
    `4. Keep all already-valid English wording, @file mentions, file paths, CLI commands, flags, URLs, symbol names, and Markdown/code syntax intact.`,
    `5. Keep first-person imperative voice addressed to Claude Code. Do NOT apologize, explain the fix, or add any meta-commentary.`,
    `6. Verify every character before replying: use ONLY printable ASCII characters (U+0020-U+007E) and newlines.`,
  ]

  const payloadSection = [
    ``,
    `<<<REJECTED_ENGLISH_DRAFT`,
    previousEnglish,
    `REJECTED_ENGLISH_DRAFT>>>`,
    ``,
    `<<<ORIGINAL_USER_INPUT`,
    originalInput,
    `ORIGINAL_USER_INPUT>>>`,
  ]

  if (format === 'json') {
    return [
      ...commonHeader,
      ``,
      `Return valid JSON matching {"action":"translated|polished|unchanged","english":"...","notes":"brief Chinese note under 40 chars"}.`,
      ...payloadSection,
    ].join('\n')
  }

  return [
    ...commonHeader,
    ``,
    `Reply using EXACTLY these tags and nothing outside them:`,
    `<translated_prompt>`,
    `(Revised 100% pure ASCII English prompt only - ZERO Chinese or fullwidth chars)`,
    `</translated_prompt>`,
    `<meta>{"action":"translated|polished|unchanged","notes":"简短中文说明(可空)"}</meta>`,
    ...payloadSection,
  ].join('\n')
}

export function buildOutputTranslatePrompt({ englishText, isSummary = false, format = 'tags' }) {
  const kindNote = isSummary
    ? 'This is a brief Claude Code activity summary line. Keep the Chinese translation equally concise.'
    : 'Translate this Claude Code assistant response into natural, accurate technical Chinese while keeping all Markdown, code fences, inline code, paths, commands, and identifiers intact.'

  if (format === 'plain') {
    return [
      `[TASK: OUTPUT_TRANSLATE]`,
      kindNote,
      `Output ONLY the Chinese Markdown translation with zero preamble or wrapper tags.`,
      `<<<CLAUDE_OUTPUT`,
      englishText,
      `CLAUDE_OUTPUT>>>`,
    ].join('\n')
  }

  return [
    `[TASK: OUTPUT_TRANSLATE]`,
    kindNote,
    `Reply using EXACTLY these tags and nothing outside them:`,
    `<zh_translation>`,
    `(Natural technical Chinese Markdown translation)`,
    `</zh_translation>`,
    ``,
    `<<<CLAUDE_OUTPUT`,
    englishText,
    `CLAUDE_OUTPUT>>>`,
  ].join('\n')
}

export function buildQuestionsTranslatePrompt({ questions, format = 'tags' }) {
  const payload = JSON.stringify(questions)
  if (format === 'json') {
    return [
      `[TASK: QUESTIONS_TRANSLATE]`,
      `Translate each question and its option labels/descriptions from Claude Code's AskUserQuestion payload into concise Chinese for display above the dialog. Preserve the exact item and option count/order.`,
      `Return JSON: {"items":[{"questionZh":"...","optionsZh":["..."]}]}`,
      `<<<QUESTIONS_JSON`,
      payload,
      `QUESTIONS_JSON>>>`,
    ].join('\n')
  }

  return [
    `[TASK: QUESTIONS_TRANSLATE]`,
    `Translate each question and its option labels/descriptions into concise Chinese for display above the dialog. Preserve exact count and order.`,
    `Reply using EXACTLY these tags:`,
    `<questions_zh>`,
    `{"items":[{"questionZh":"...","optionsZh":["..."]}]}`,
    `</questions_zh>`,
    ``,
    `<<<QUESTIONS_JSON`,
    payload,
    `QUESTIONS_JSON>>>`,
  ].join('\n')
}

function stripOuterFence(text) {
  const trimmed = String(text ?? '').trim()
  const match = /^```(?:json|markdown|md|text)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed)
  return match ? match[1].trim() : trimmed
}

export function parseInputRefineResponse(rawText, { originalText = '', format = 'tags' } = {}) {
  let action = 'translated'
  let english = ''
  let notes = ''

  if (format === 'json') {
    const cleaned = stripOuterFence(rawText)
    const parsed = JSON.parse(cleaned)
    if (!parsed || typeof parsed.english !== 'string') {
      throw new Error('Gemini API returned invalid JSON schema for input refinement')
    }
    action = ['translated', 'polished', 'unchanged'].includes(parsed.action) ? parsed.action : 'translated'
    english = parsed.english
    notes = typeof parsed.notes === 'string' ? parsed.notes.trim() : ''
  } else {
    const promptMatch = /<translated_prompt>([\s\S]*?)<\/translated_prompt>/i.exec(rawText)
    const metaMatch = /<meta>([\s\S]*?)<\/meta>/i.exec(rawText)
    if (promptMatch) {
      english = promptMatch[1].trim()
    } else {
      // Fallback: if model returned JSON anyway, try parsing it; else strip fences.
      const cleaned = stripOuterFence(rawText)
      try {
        const parsed = JSON.parse(cleaned)
        if (typeof parsed?.english === 'string') {
          english = parsed.english
          if (['translated', 'polished', 'unchanged'].includes(parsed.action)) action = parsed.action
          if (typeof parsed.notes === 'string') notes = parsed.notes.trim()
        } else {
          english = cleaned
        }
      } catch {
        english = cleaned
      }
    }
    if (metaMatch) {
      try {
        const meta = JSON.parse(stripOuterFence(metaMatch[1]))
        if (['translated', 'polished', 'unchanged'].includes(meta?.action)) action = meta.action
        if (typeof meta?.notes === 'string') notes = meta.notes.trim()
      } catch {
        // Ignore malformed optional meta tag.
      }
    }
  }

  english = normalizeEnglishAsciiTypography(english)
  if (!english) throw new Error('Translator returned an empty English prompt')

  if (action === 'unchanged' && originalText && !containsForbiddenChinese(originalText)) {
    english = normalizeEnglishAsciiTypography(originalText)
  } else if (originalText && english === normalizeEnglishAsciiTypography(originalText)) {
    action = 'unchanged'
  }

  // Stage 1: Scan -> mechanically replace simple fullwidth/halfwidth/CJK symbols -> re-scan.
  let autoReplacedSymbols = []
  if (containsForbiddenChinese(english)) {
    const fixed = replaceSimpleForbiddenSymbols(english)
    if (fixed.replacedCount > 0) {
      english = fixed.text.trim()
      autoReplacedSymbols = fixed.replacements
      if (action === 'unchanged') action = 'polished'
    }
  }

  const forbiddenAnalysis = analyzeForbiddenChinese(english)
  return {
    action,
    english,
    notes,
    forbidden: forbiddenAnalysis.matches,
    forbiddenAnalysis,
    forbiddenSummary: forbiddenAnalysis.summary,
    autoReplacedSymbols,
  }
}

export function parseOutputTranslateResponse(rawText, { format = 'tags' } = {}) {
  const text = String(rawText ?? '')
  if (format === 'plain') return text.trim()
  const match = /<zh_translation>([\s\S]*?)<\/zh_translation>/i.exec(text)
  if (match) return match[1].trim()
  // Handle unclosed opening tag if stream cut off.
  const openIdx = text.toLowerCase().indexOf('<zh_translation>')
  if (openIdx >= 0) {
    return text.slice(openIdx + '<zh_translation>'.length).replace(/<\/zh_translation>\s*$/i, '').trim()
  }
  return text.trim()
}

/**
 * Stateful streaming extractor for `<zh_translation>...</zh_translation>` chunks
 * so wrapper tags never flash on the user's screen during live streaming.
 */
export class StreamingTagExtractor {
  constructor(openTag = '<zh_translation>', closeTag = '</zh_translation>') {
    this.openTag = openTag
    this.closeTag = closeTag
    this.openLower = openTag.toLowerCase()
    this.closeLower = closeTag.toLowerCase()
    this.state = 'before_open'
    this.buffer = ''
    this.emitted = ''
  }

  push(chunk) {
    if (!chunk) return ''
    this.buffer += chunk
    let out = ''

    if (this.state === 'before_open') {
      const lower = this.buffer.toLowerCase()
      const idx = lower.indexOf(this.openLower)
      if (idx >= 0) {
        this.buffer = this.buffer.slice(idx + this.openTag.length).replace(/^\r?\n/, '')
        this.state = 'inside'
      } else {
        // Keep waiting while buffer could still be a prefix of openTag (or leading whitespace).
        const trimmed = this.buffer.trimStart()
        if (trimmed.length > this.openTag.length && !trimmed.startsWith('<')) {
          // Model skipped wrapper tags; pass straight through.
          this.state = 'plain'
        } else {
          return ''
        }
      }
    }

    if (this.state === 'plain') {
      out = this.buffer
      this.buffer = ''
      this.emitted += out
      return out
    }

    if (this.state === 'inside') {
      const lower = this.buffer.toLowerCase()
      const closeIdx = lower.indexOf(this.closeLower)
      if (closeIdx >= 0) {
        out = this.buffer.slice(0, closeIdx)
        this.buffer = ''
        this.state = 'done'
      } else {
        // Hold back trailing potential partial closing tag (at most closeTag.length - 1 chars).
        const hold = this.closeTag.length - 1
        if (this.buffer.length > hold) {
          const safeLen = this.buffer.length - hold
          out = this.buffer.slice(0, safeLen)
          this.buffer = this.buffer.slice(safeLen)
        }
      }
      this.emitted += out
      return out
    }

    return ''
  }

  finish() {
    let tail = ''
    if (this.state === 'before_open') {
      // Never saw tag; return buffered text cleaned.
      tail = parseOutputTranslateResponse(this.buffer, { format: 'tags' })
    } else if (this.state === 'inside') {
      tail = this.buffer.replace(/<\/zh_translation>\s*$/i, '')
    } else if (this.state === 'plain') {
      tail = this.buffer
    }
    this.buffer = ''
    this.emitted += tail
    return { tail, full: this.emitted.trim() }
  }
}

export function parseQuestionsTranslateResponse(rawText, { format = 'tags' } = {}) {
  let body = String(rawText ?? '').trim()
  if (format !== 'json') {
    const match = /<questions_zh>([\s\S]*?)<\/questions_zh>/i.exec(body)
    if (match) body = match[1].trim()
  }
  const parsed = JSON.parse(stripOuterFence(body))
  if (!parsed || !Array.isArray(parsed.items)) {
    throw new Error('Translator returned invalid questions translation payload')
  }
  return parsed.items.map(item => ({
    questionZh: String(item?.questionZh ?? '').trim(),
    optionsZh: Array.isArray(item?.optionsZh) ? item.optionsZh.map(o => String(o ?? '').trim()) : [],
  }))
}
