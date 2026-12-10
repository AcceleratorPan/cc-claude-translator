import { classifyError } from './errors.mjs'
import {
  buildInputRefinePrompt,
  buildOutputTranslatePrompt,
  buildQuestionsTranslatePrompt,
  buildRedlineRejectionPrompt,
  formatContextEntries,
  INPUT_REFINE_SCHEMA,
  MAX_REDLINE_RETRIES,
  parseInputRefineResponse,
  parseQuestionsTranslateResponse,
  QUESTIONS_TRANSLATE_SCHEMA,
  TRANSLATOR_SYSTEM_PROMPT,
} from './prompts.mjs'

const MAX_CONTEXT_CHARS = 240_000
const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com'
const DEFAULT_MODEL = 'gemini-2.5-flash'
const REQUEST_TIMEOUT_MS = 60_000

function mapGeminiUsage(meta) {
  if (!meta || typeof meta !== 'object') return null
  const inputTokens = Number(meta.promptTokenCount ?? 0)
  const cachedReadTokens = Number(meta.cachedContentTokenCount ?? 0)
  const outputTokens = Number(meta.candidatesTokenCount ?? 0)
  return { inputTokens, cachedReadTokens, outputTokens }
}

function extractGeminiText(payload) {
  const candidates = payload?.candidates
  if (!Array.isArray(candidates) || candidates.length === 0) return ''
  const parts = candidates[0]?.content?.parts
  if (!Array.isArray(parts)) return ''
  return parts.map(p => (typeof p?.text === 'string' ? p.text : '')).join('')
}

function buildContextTurnText(entries) {
  const body = formatContextEntries(entries)
  return body ? `[CLAUDE CODE CONVERSATION CONTEXT]\n${body}` : ''
}

export class GeminiApiBackend {
  constructor(config = {}) {
    this.name = 'gemini-api'
    this.apiKey = String(config.geminiApiKey || process.env.GEMINI_API_KEY || '').trim()
    this.model = String(config.geminiModel || DEFAULT_MODEL).trim()
    this.baseUrl = String(config.geminiBaseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch
    // Alternating user/model prefix kept byte-identical across linear turns for Gemini Implicit Caching.
    this.prefixContents = []
    this.prefixChars = 0
    this.turns = 0
    this.lastLatencyMs = 0
    this.lastError = null
    this.usageTotals = { inputTokens: 0, cachedReadTokens: 0, outputTokens: 0 }
    this.activeAbort = null
  }

  isConfigured() {
    return Boolean(this.apiKey)
  }

  updateConfig(config = {}) {
    if (config.geminiApiKey !== undefined) {
      this.apiKey = String(config.geminiApiKey || process.env.GEMINI_API_KEY || '').trim()
    }
    if (config.geminiModel !== undefined && config.geminiModel.trim()) {
      this.model = config.geminiModel.trim()
    }
    if (config.geminiBaseUrl !== undefined && config.geminiBaseUrl.trim()) {
      this.baseUrl = config.geminiBaseUrl.trim().replace(/\/+$/, '')
    }
  }

  async ensureReady() {
    if (!this.apiKey) {
      throw Object.assign(new Error('Gemini API key is not configured (set geminiApiKey in /config or GEMINI_API_KEY env var)'), {
        classified: { kind: 'auth', halt: true, message: 'Gemini API key is not configured' },
      })
    }
  }

  async resetContext(seed) {
    this.prefixContents = []
    this.prefixChars = 0
    const entries = seed?.entries ?? []
    if (entries.length > 0) this.appendEntries(entries)
  }

  appendEntries(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return
    const text = buildContextTurnText(entries)
    if (!text) return
    this.prefixContents.push(
      { role: 'user', parts: [{ text }] },
      { role: 'model', parts: [{ text: 'Context noted.' }] },
    )
    this.prefixChars += text.length + 14
    // Trim oldest pairs only if exceeding safety ceiling (keeps recent context intact).
    while (this.prefixChars > MAX_CONTEXT_CHARS && this.prefixContents.length > 4) {
      const removedUser = this.prefixContents.shift()
      const removedModel = this.prefixContents.shift()
      this.prefixChars -= (removedUser?.parts?.[0]?.text?.length ?? 0) + (removedModel?.parts?.[0]?.text?.length ?? 0)
    }
  }

  applySync({ syncDelta, resetSeed }) {
    if (resetSeed) {
      this.prefixContents = []
      this.prefixChars = 0
      if (resetSeed.entries?.length) this.appendEntries(resetSeed.entries)
    } else if (syncDelta?.entries?.length) {
      this.appendEntries(syncDelta.entries)
    }
  }

  endpoint(method, sse = false) {
    const encodedModel = encodeURIComponent(this.model)
    const suffix = sse ? '?alt=sse' : ''
    return `${this.baseUrl}/v1beta/models/${encodedModel}:${method}${suffix}`
  }

  async callGenerate({ contents, responseSchema, temperature = 0.1 }) {
    await this.ensureReady()
    const startedAt = performance.now()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('Gemini API request timed out')), REQUEST_TIMEOUT_MS)
    this.activeAbort = controller

    const body = {
      systemInstruction: { parts: [{ text: TRANSLATOR_SYSTEM_PROMPT }] },
      contents,
      generationConfig: {
        temperature,
        ...(responseSchema
          ? { responseMimeType: 'application/json', responseSchema }
          : {}),
      },
    }

    try {
      const response = await this.fetchImpl(this.endpoint('generateContent'), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })

      const rawBody = await response.text()
      if (!response.ok) {
        const err = Object.assign(new Error(`Gemini API HTTP ${response.status}: ${rawBody.slice(0, 400)}`), {
          httpStatus: response.status,
        })
        const classified = classifyError(err, '', 'gemini-api')
        this.lastError = classified
        throw Object.assign(new Error(classified.message), { classified, cause: err })
      }

      const data = JSON.parse(rawBody)
      const text = extractGeminiText(data)
      const usage = mapGeminiUsage(data.usageMetadata)
      this.recordMetrics(usage, performance.now() - startedAt)
      return { text, usage, latencyMs: this.lastLatencyMs }
    } catch (err) {
      const classified = err?.classified ?? classifyError(err, '', 'gemini-api')
      this.lastError = classified
      throw Object.assign(new Error(classified.message), { classified, cause: err })
    } finally {
      clearTimeout(timer)
      if (this.activeAbort === controller) this.activeAbort = null
    }
  }

  async callStreamGenerate({ contents, temperature = 0.2 }, onDelta) {
    await this.ensureReady()
    const startedAt = performance.now()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('Gemini API stream timed out')), REQUEST_TIMEOUT_MS)
    this.activeAbort = controller

    const body = {
      systemInstruction: { parts: [{ text: TRANSLATOR_SYSTEM_PROMPT }] },
      contents,
      generationConfig: { temperature },
    }

    try {
      const response = await this.fetchImpl(this.endpoint('streamGenerateContent', true), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })

      if (!response.ok) {
        const errText = await response.text()
        const err = Object.assign(new Error(`Gemini API HTTP ${response.status}: ${errText.slice(0, 400)}`), {
          httpStatus: response.status,
        })
        const classified = classifyError(err, '', 'gemini-api')
        this.lastError = classified
        throw Object.assign(new Error(classified.message), { classified, cause: err })
      }

      let fullText = ''
      let lastUsage = null
      if (!response.body) {
        const text = await response.text()
        const parsed = this.parseSseBuffer(text, piece => {
          fullText += piece
          onDelta?.(piece)
        })
        lastUsage = parsed.usage
      } else {
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const idx = buffer.lastIndexOf('\n')
          if (idx >= 0) {
            const complete = buffer.slice(0, idx + 1)
            buffer = buffer.slice(idx + 1)
            const res = this.parseSseBuffer(complete, piece => {
              fullText += piece
              onDelta?.(piece)
            })
            if (res.usage) lastUsage = res.usage
          }
        }
        if (buffer.trim()) {
          const res = this.parseSseBuffer(buffer, piece => {
            fullText += piece
            onDelta?.(piece)
          })
          if (res.usage) lastUsage = res.usage
        }
      }

      this.recordMetrics(lastUsage, performance.now() - startedAt)
      return { text: fullText.trim(), usage: lastUsage, latencyMs: this.lastLatencyMs }
    } catch (err) {
      const classified = err?.classified ?? classifyError(err, '', 'gemini-api')
      this.lastError = classified
      throw Object.assign(new Error(classified.message), { classified, cause: err })
    } finally {
      clearTimeout(timer)
      if (this.activeAbort === controller) this.activeAbort = null
    }
  }

  parseSseBuffer(chunk, onText) {
    let usage = null
    for (const rawLine of chunk.split('\n')) {
      const line = rawLine.trim()
      if (!line.startsWith('data:')) continue
      const payloadStr = line.slice(5).trim()
      if (!payloadStr || payloadStr === '[DONE]') continue
      try {
        const payload = JSON.parse(payloadStr)
        const piece = extractGeminiText(payload)
        if (piece) onText(piece)
        const u = mapGeminiUsage(payload.usageMetadata)
        if (u) usage = u
      } catch {
        // Ignore non-JSON SSE keepalives.
      }
    }
    return { usage }
  }

  recordMetrics(usage, elapsedMs) {
    this.turns++
    this.lastLatencyMs = Math.round(elapsedMs)
    this.lastError = null
    if (usage) {
      this.usageTotals.inputTokens += usage.inputTokens
      this.usageTotals.cachedReadTokens += usage.cachedReadTokens
      this.usageTotals.outputTokens += usage.outputTokens
    }
  }

  async translateInput({ text, kind = 'prompt', englishPolicy = 'polish', syncDelta, resetSeed }) {
    this.applySync({ syncDelta, resetSeed })
    const taskPrompt = buildInputRefinePrompt({ text, kind, englishPolicy, format: 'json' })
    let attemptContents = [...this.prefixContents, { role: 'user', parts: [{ text: taskPrompt }] }]
    let { text: rawText, usage, latencyMs } = await this.callGenerate({
      contents: attemptContents,
      responseSchema: INPUT_REFINE_SCHEMA,
      temperature: 0.1,
    })
    let parsed = parseInputRefineResponse(rawText, { originalText: text, format: 'json' })
    let redlineRetries = 0
    const autoReplacedSymbols = [...parsed.autoReplacedSymbols]

    for (let attempt = 1; attempt <= MAX_REDLINE_RETRIES && parsed.forbidden.length > 0; attempt++) {
      redlineRetries = attempt
      const rejectionPrompt = buildRedlineRejectionPrompt({
        originalInput: text,
        previousEnglish: parsed.english,
        analysis: parsed.forbiddenAnalysis,
        attempt,
        maxRetries: MAX_REDLINE_RETRIES,
        kind,
        format: 'json',
      })
      attemptContents = [
        ...attemptContents,
        { role: 'model', parts: [{ text: rawText }] },
        { role: 'user', parts: [{ text: rejectionPrompt }] },
      ]
      const retry = await this.callGenerate({
        contents: attemptContents,
        responseSchema: INPUT_REFINE_SCHEMA,
        temperature: 0.0,
      })
      rawText = retry.text
      latencyMs += retry.latencyMs
      if (retry.usage) usage = retry.usage
      parsed = parseInputRefineResponse(rawText, { originalText: text, format: 'json' })
      if (parsed.autoReplacedSymbols.length) autoReplacedSymbols.push(...parsed.autoReplacedSymbols)
    }

    if (parsed.forbidden.length > 0) {
      throw Object.assign(
        new Error(
          `红线拦截：经 ${MAX_REDLINE_RETRIES} 次驳回修改后，翻译结果仍包含非法字符 ${parsed.forbiddenSummary}，已阻止发送给 Claude。`,
        ),
        {
          errorCode: 'RED_LINE_CJK_REMAINING',
          retriesAttempted: MAX_REDLINE_RETRIES,
          forbidden: parsed.forbidden,
        },
      )
    }

    return {
      action: parsed.action,
      english: parsed.english,
      notes: parsed.notes,
      usage,
      latencyMs,
      redlineRetries,
      autoReplacedSymbols,
      model: this.model,
    }
  }

  async translateOutput({ englishText, isSummary = false, syncDelta, resetSeed }, onDelta) {
    this.applySync({ syncDelta, resetSeed })
    const taskPrompt = buildOutputTranslatePrompt({ englishText, isSummary, format: 'plain' })
    const contents = [...this.prefixContents, { role: 'user', parts: [{ text: taskPrompt }] }]
    if (onDelta) {
      const { text, usage, latencyMs } = await this.callStreamGenerate({ contents, temperature: 0.2 }, onDelta)
      return { zh: text, usage, latencyMs, model: this.model }
    }
    const { text, usage, latencyMs } = await this.callGenerate({ contents, temperature: 0.2 })
    return { zh: text.trim(), usage, latencyMs, model: this.model }
  }

  async translateQuestions({ questions, syncDelta, resetSeed }) {
    this.applySync({ syncDelta, resetSeed })
    const taskPrompt = buildQuestionsTranslatePrompt({ questions, format: 'json' })
    const contents = [...this.prefixContents, { role: 'user', parts: [{ text: taskPrompt }] }]
    const { text, usage, latencyMs } = await this.callGenerate({
      contents,
      responseSchema: QUESTIONS_TRANSLATE_SCHEMA,
      temperature: 0.1,
    })
    const items = parseQuestionsTranslateResponse(text, { format: 'json' })
    return { items, usage, latencyMs, model: this.model }
  }

  cancel() {
    this.activeAbort?.abort(new Error('Gemini API translation cancelled'))
  }

  getStatus() {
    const cacheRatio =
      this.usageTotals.inputTokens > 0
        ? Math.round((this.usageTotals.cachedReadTokens / this.usageTotals.inputTokens) * 100)
        : 0
    return {
      backend: 'gemini-api',
      model: this.model,
      effort: null,
      ready: this.isConfigured(),
      turns: this.turns,
      cacheHitPercent: cacheRatio,
      usage: { ...this.usageTotals },
      lastLatencyMs: this.lastLatencyMs,
      lastError: this.lastError ? `${this.lastError.kind}: ${this.lastError.message}` : null,
    }
  }

  async close() {
    this.cancel()
  }
}
