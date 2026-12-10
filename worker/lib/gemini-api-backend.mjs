import { ConversationContext } from './conversation.mjs'
import { classifyError } from './errors.mjs'
import {
  buildInputRefinePrompt,
  buildOutputBatchPrompt,
  buildPrimePrompt,
  buildOutputTranslatePrompt,
  buildQuestionsTranslatePrompt,
  buildRedlineRejectionPrompt,
  INPUT_REFINE_SCHEMA,
  MAX_REDLINE_RETRIES,
  parseInputRefineResponse,
  parseOutputBatchResponse,
  parseQuestionsTranslateResponse,
  QUESTIONS_TRANSLATE_SCHEMA,
  SESSION_PRIMER,
} from './prompts.mjs'

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com'
const DEFAULT_MODEL = 'gemini-2.5-flash'
const REQUEST_TIMEOUT_MS = 60_000
const HISTORY_TASKS = 6

const message = (role, text) => ({ role, parts: [{ text }] })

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

export class GeminiApiBackend {
  constructor(config = {}) {
    this.name = 'gemini-api'
    this.apiKey = String(config.geminiApiKey || process.env.GEMINI_API_KEY || '').trim()
    this.model = String(config.geminiModel || DEFAULT_MODEL).trim()
    this.baseUrl = String(config.geminiBaseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch
    this.turns = 0
    this.lastLatencyMs = 0
    this.lastError = null
    this.usageTotals = { inputTokens: 0, cachedReadTokens: 0, outputTokens: 0 }
    this.activeAbort = null
    this.conversation = new ConversationContext()
    this.resetHistory()
  }

  resetHistory() {
    this.conversation.resetWindow()
    this.seed = null
    this.seedIds = []
    this.history = []
  }

  isConfigured() {
    return Boolean(this.apiKey)
  }

  async ensureReady() {
    if (!this.apiKey) {
      throw Object.assign(new Error('Gemini API key is not configured (set geminiApiKey in /config or GEMINI_API_KEY env var)'), {
        classified: { kind: 'auth', halt: true, message: 'Gemini API key is not configured' },
      })
    }
  }

  endpoint(method, sse = false) {
    const encodedModel = encodeURIComponent(this.model)
    const suffix = sse ? '?alt=sse' : ''
    return `${this.baseUrl}/v1beta/models/${encodedModel}:${method}${suffix}`
  }

  async callGenerate({ contents, responseSchema, temperature = 0.1, signal }) {
    await this.ensureReady()
    signal?.throwIfAborted()
    const startedAt = performance.now()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('Gemini API request timed out')), REQUEST_TIMEOUT_MS)
    this.activeAbort = controller

    const body = {
      systemInstruction: { parts: [{ text: SESSION_PRIMER }] },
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
        redirect: 'error',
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

  async callStreamGenerate({ contents, temperature = 0.2, signal }, onDelta) {
    await this.ensureReady()
    signal?.throwIfAborted()
    const startedAt = performance.now()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('Gemini API stream timed out')), REQUEST_TIMEOUT_MS)
    this.activeAbort = controller

    const body = {
      systemInstruction: { parts: [{ text: SESSION_PRIMER }] },
      contents,
      generationConfig: { temperature },
    }

    try {
      const response = await this.fetchImpl(this.endpoint('streamGenerateContent', true), {
        method: 'POST',
        redirect: 'error',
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
      return { text: fullText, usage: lastUsage, latencyMs: this.lastLatencyMs }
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

  async runTask({ conversation = this.conversation, context, summaryId, signal }, run) {
    if (this.conversation !== conversation) {
      this.conversation = conversation
      this.resetHistory()
    }
    const entries = conversation.observe(context, summaryId)
    if (conversation.rotate) this.resetHistory()
    const { seed, delta, ids } = conversation.prepare(entries)
    const seedMessage = this.seed ?? message('user', seed)
    const prefix = [seedMessage, ...this.history.flatMap(item => item.contents)]
    const contents = []
    const result = await run(async (taskPrompt, options = {}, onDelta) => {
      const text = contents.length || !delta ? taskPrompt : `${delta}\n\n${taskPrompt}`
      const user = message('user', text)
      const request = { ...options, signal, contents: [...prefix, ...contents, user] }
      const response = onDelta
        ? await this.callStreamGenerate(request, onDelta)
        : await this.callGenerate(request)
      signal?.throwIfAborted()
      conversation.account(text, response.text, response.usage)
      contents.push(user, message('model', response.text))
      return response
    })
    signal?.throwIfAborted()
    if (!this.seed) {
      this.seed = seedMessage
      this.seedIds = ids
    }
    const taskIds = seed ? [] : ids
    if (result.english) taskIds.push(conversation.deliveredText('user', result.english))
    for (const text of result.translatedOutputs ?? []) {
      taskIds.push(conversation.deliveredText('assistant', text))
    }
    this.history.push({ contents: [contents[0], contents.at(-1)], ids: taskIds })
    if (this.history.length > HISTORY_TASKS) this.history.shift()
    conversation.fed.clear()
    conversation.delivered([...this.seedIds, ...this.history.flatMap(item => item.ids)])
    return result
  }

  translateInput(req) {
    return this.runTask(req, send => this.refineInput(req, send))
  }

  async refineInput({ text, kind = 'prompt', englishPolicy = 'polish' }, send) {
    const taskPrompt = buildInputRefinePrompt({ text, kind, englishPolicy, format: 'json' })
    const initial = await send(taskPrompt, { responseSchema: INPUT_REFINE_SCHEMA })
    let parsed = parseInputRefineResponse(initial.text, { originalText: text, format: 'json' })
    let { usage, latencyMs } = initial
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
      const retry = await send(rejectionPrompt, { responseSchema: INPUT_REFINE_SCHEMA, temperature: 0 })
      latencyMs += retry.latencyMs
      if (retry.usage) usage = retry.usage
      parsed = parseInputRefineResponse(retry.text, { originalText: text, format: 'json' })
      if (parsed.autoReplacedSymbols.length) autoReplacedSymbols.push(...parsed.autoReplacedSymbols)
    }

    if (parsed.forbidden.length > 0) {
      throw Object.assign(
        new Error(
          `Translation blocked after ${MAX_REDLINE_RETRIES} retries. The result still contains forbidden characters (${parsed.forbiddenSummary}).`,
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

  async translateOutput(req, onDelta) {
    const { text, usage, latencyMs } = await this.runTask(req, async send => ({
      ...await send(buildOutputTranslatePrompt({ ...req, format: 'plain' }), { temperature: 0.2 }, onDelta),
      translatedOutputs: [req.englishText],
    }))
    return { zh: text, usage, latencyMs, model: this.model }
  }

  async translateQuestions(req) {
    return this.runTask(req, async send => {
      const prompt = buildQuestionsTranslatePrompt({ ...req, format: 'json' })
      const { text, usage, latencyMs } = await send(prompt, { responseSchema: QUESTIONS_TRANSLATE_SCHEMA })
      const items = parseQuestionsTranslateResponse(text, { format: 'json' })
      return { items, usage, latencyMs, model: this.model }
    })
  }

  async prime(req) {
    return this.runTask(req, async send => {
      const { text } = await send(buildPrimePrompt())
      if (text.trim() !== '<ok/>') throw new Error('Translation context prime was not acknowledged')
      return { ok: true }
    })
  }

  async translateBatch(req) {
    return this.runTask(req, async send => {
      const { text } = await send(buildOutputBatchPrompt(req.blocks))
      const items = parseOutputBatchResponse(text)
      const translatedOutputs = req.blocks.filter(block => items.has(block.id)).map(block => block.englishText)
      return { items, translatedOutputs }
    })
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
