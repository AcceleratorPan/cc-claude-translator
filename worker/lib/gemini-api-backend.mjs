import { ConversationContext, addTokens } from './conversation.mjs'
import { classifyError, protocolError } from './errors.mjs'
import {
  batchChunkHandler,
  buildInputRefinePrompt,
  buildOutputBatchPrompt,
  buildOutputTranslatePrompt,
  buildQuestionsTranslatePrompt,
  buildRedlineRejectionPrompt,
  INPUT_REFINE_SCHEMA,
  makeNonce,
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

const message = (role, text) => ({ role, parts: [{ text }] })

function mapGeminiUsage(meta) {
  if (!meta || typeof meta !== 'object') return null
  const inputTokens = Number(meta.promptTokenCount ?? 0)
  const cachedReadTokens = Number(meta.cachedContentTokenCount ?? 0)
  const outputTokens = Number(meta.candidatesTokenCount ?? 0)
  return { inputTokens, cachedReadTokens, outputTokens, thoughtsTokenCount: Number(meta.thoughtsTokenCount ?? 0) }
}

function parseResponse(text) {
  try {
    return JSON.parse(text)
  } catch {
    throw protocolError('Invalid Gemini response')
  }
}

function geminiError(error, httpStatus = error?.code) {
  const invalidKey = error?.details?.some(detail => detail?.reason === 'API_KEY_INVALID')
  const status = invalidKey ? 'API_KEY_INVALID' : error?.status
  return Object.assign(new Error('Gemini API request failed'), { httpStatus, status })
}

function extractGeminiText(payload, streaming = false) {
  if (payload?.error) throw geminiError(payload.error)
  if (payload?.promptFeedback?.blockReason) throw protocolError('Gemini blocked the prompt')
  const candidate = payload?.candidates?.[0]
  const reason = candidate?.finishReason
  const intermediate = streaming && (!reason || reason === 'FINISH_REASON_UNSPECIFIED')
  if (!intermediate && reason !== 'STOP') throw protocolError('Gemini did not complete the response')
  const parts = candidate?.content?.parts ?? []
  const text = parts.map(p => p?.thought !== true && typeof p?.text === 'string' ? p.text : '').join('')
  return { text, done: reason === 'STOP' }
}

export class GeminiApiBackend {
  constructor(config = {}) {
    this.name = 'gemini-api'
    this.apiKey = String(config.geminiApiKey || process.env.GEMINI_API_KEY || '').trim()
    this.model = String(config.geminiModel || DEFAULT_MODEL).trim()
    this.baseUrl = String(config.geminiBaseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
    this.thinkingBudget = Number.isFinite(config.geminiThinkingBudget) ? config.geminiThinkingBudget : 0
    this.thinkingConfig = /^gemini-2\.5-pro/.test(this.model) && this.thinkingBudget === 0
      ? undefined : { thinkingBudget: this.thinkingBudget }
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch
    this.turns = 0
    this.lastLatencyMs = 0
    this.lastError = null
    let endpoint
    try {
      endpoint = new URL(this.baseUrl)
    } catch {}
    if (endpoint?.protocol !== 'https:' &&
        !(endpoint?.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(endpoint.hostname))) {
      this.apiKey = ''
      this.lastError = { kind: 'config', message: 'Gemini API requires HTTPS except on localhost or 127.0.0.1' }
    }
    this.usageTotals = { inputTokens: 0, cachedReadTokens: 0, outputTokens: 0, thoughtsTokenCount: 0 }
    this.activeAbort = null
  }

  isConfigured() {
    return Boolean(this.apiKey)
  }

  async ensureReady() {
    if (this.lastError?.kind === 'config') throw Object.assign(new Error(this.lastError.message), { classified: this.lastError })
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

  async post(body, controller, signal, stream = false) {
    const url = this.endpoint(stream ? 'streamGenerateContent' : 'generateContent', stream)
    const response = await this.fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': this.apiKey },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
    })
    if (response.ok) return response
    let payload
    try {
      payload = JSON.parse(await response.text())
    } catch {
      // Non-JSON proxy errors still have an HTTP status.
    }
    throw geminiError(payload?.error, response.status)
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
        thinkingConfig: this.thinkingConfig,
        ...(responseSchema
          ? { responseMimeType: 'application/json', responseSchema }
          : {}),
      },
    }

    try {
      const response = await this.post(body, controller, signal)
      const data = parseResponse(await response.text())
      const { text } = extractGeminiText(data)
      const usage = mapGeminiUsage(data.usageMetadata)
      this.recordMetrics(usage, performance.now() - startedAt)
      return { text, usage, latencyMs: this.lastLatencyMs }
    } catch (err) {
      if (err?.errorCode === 'INVALID_RESPONSE') throw err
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
      generationConfig: { temperature, thinkingConfig: this.thinkingConfig },
    }

    try {
      const response = await this.post(body, controller, signal, true)
      let fullText = ''
      let lastUsage = null
      let stopped = false
      const parse = chunk => {
        for (const rawLine of chunk.split('\n')) {
          const line = rawLine.trim()
          if (!line || line.startsWith(':') || /^(?:event|id|retry):/.test(line)) continue
          if (!line.startsWith('data:')) throw protocolError()
          const data = line.slice(5).trim()
          if (!data || data === '[DONE]') continue
          const payload = parseResponse(data)
          const { text, done } = extractGeminiText(payload, true)
          if (stopped && payload.candidates?.length) throw protocolError()
          stopped ||= done
          lastUsage = mapGeminiUsage(payload.usageMetadata) ?? lastUsage
          if (text) {
            fullText += text
            onDelta?.(text)
          }
        }
      }
      const decoder = new TextDecoder()
      let buffer = ''
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true })
        const end = buffer.lastIndexOf('\n') + 1
        if (end) {
          parse(buffer.slice(0, end))
          buffer = buffer.slice(end)
        }
      }
      parse(buffer + decoder.decode())
      if (!stopped) throw protocolError('Gemini stream ended early')

      this.recordMetrics(lastUsage, performance.now() - startedAt)
      return { text: fullText, usage: lastUsage, latencyMs: this.lastLatencyMs }
    } catch (err) {
      if (err?.errorCode === 'INVALID_RESPONSE') throw err
      const classified = err?.classified ?? classifyError(err, '', 'gemini-api')
      this.lastError = classified
      throw Object.assign(new Error(classified.message), { classified, cause: err })
    } finally {
      clearTimeout(timer)
      if (this.activeAbort === controller) this.activeAbort = null
    }
  }

  recordMetrics(usage, elapsedMs) {
    this.turns++
    this.lastLatencyMs = Math.round(elapsedMs)
    this.lastError = null
    addTokens(this.usageTotals, usage)
  }

  async runTask(req, run) {
    const { conversation = new ConversationContext(), context, summaryId, signal } = req
    const contents = []
    if (!req.ephemeral) {
      conversation.observe(context, summaryId, this.name)
      const snapshot = conversation.apiContext(req)
      if (snapshot) contents.push(message('user', snapshot))
    }
    return run(async (taskPrompt, options = {}, onDelta) => {
      contents.push(message('user', taskPrompt))
      const request = { ...options, signal, contents: [...contents] }
      const response = onDelta
        ? await this.callStreamGenerate(request, onDelta)
        : await this.callGenerate(request)
      signal?.throwIfAborted()
      contents.push(message('model', response.text))
      return response
    })
  }

  translateInput(req) {
    const nonce = makeNonce()
    return this.runTask(req, send => this.refineInput(req, send, nonce))
  }

  async refineInput({ text, kind = 'prompt', englishPolicy = 'polish' }, send, nonce) {
    const taskPrompt = buildInputRefinePrompt({ text, kind, englishPolicy, nonce, format: 'json' })
    const initial = await send(taskPrompt, { responseSchema: INPUT_REFINE_SCHEMA })
    let parsed = parseInputRefineResponse(initial.text, { originalText: text, nonce, format: 'json' })
    let { usage, latencyMs } = initial
    let redlineRetries = 0
    const autoReplacedSymbols = [...parsed.autoReplacedSymbols]

    for (let attempt = 1; attempt <= MAX_REDLINE_RETRIES && parsed.needsRevision; attempt++) {
      redlineRetries = attempt
      const rejectionPrompt = buildRedlineRejectionPrompt({
        analysis: parsed.forbiddenAnalysis,
        nonce,
        attempt,
        maxRetries: MAX_REDLINE_RETRIES,
        format: 'json',
      })
      const retry = await send(rejectionPrompt, { responseSchema: INPUT_REFINE_SCHEMA, temperature: 0 })
      latencyMs += retry.latencyMs
      usage = addTokens(usage, retry.usage)
      parsed = parseInputRefineResponse(retry.text, { originalText: text, nonce, format: 'json' })
      if (parsed.autoReplacedSymbols.length) autoReplacedSymbols.push(...parsed.autoReplacedSymbols)
    }

    if (parsed.needsRevision) {
      throw Object.assign(
        new Error(
          `Translation blocked after ${MAX_REDLINE_RETRIES} retries. The result still contains restricted content (${parsed.forbiddenSummary}).`,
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
    const nonce = makeNonce()
    const { text, usage, latencyMs } = await this.runTask(req, send =>
      send(buildOutputTranslatePrompt({ ...req, nonce, format: 'plain' }), { temperature: 0.2 }, onDelta))
    return { zh: text, usage, latencyMs, model: this.model }
  }

  async translateQuestions(req) {
    const nonce = makeNonce()
    return this.runTask(req, async send => {
      const prompt = buildQuestionsTranslatePrompt({ ...req, nonce, format: 'json' })
      const { text, usage, latencyMs } = await send(prompt, { responseSchema: QUESTIONS_TRANSLATE_SCHEMA })
      const items = parseQuestionsTranslateResponse(text, { nonce, questions: req.questions, format: 'json' })
      return { items, usage, latencyMs, model: this.model }
    })
  }

  async prime() {
    await this.ensureReady()
    return { ok: true }
  }

  async translateBatch(req, onItem) {
    const nonce = makeNonce()
    return this.runTask(req, async send => {
      const { text } = await send(buildOutputBatchPrompt(req.blocks, nonce), {}, batchChunkHandler(nonce, onItem))
      const items = parseOutputBatchResponse(text, nonce)
      return { items }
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
