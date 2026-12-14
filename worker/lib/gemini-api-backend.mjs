import { ConversationContext, addTokens } from './conversation.mjs'
import { classifiedError, classifyError, protocolError } from './errors.mjs'
import {
  batchChunkHandler,
  buildOutputBatchPrompt,
  buildOutputTranslatePrompt,
  buildQuestionsTranslatePrompt,
  INPUT_REFINE_SCHEMA,
  makeNonce,
  parseQuestionsTranslateResponse,
  QUESTIONS_TRANSLATE_SCHEMA,
  runInputRefine,
  SESSION_PRIMER,
} from './prompts.mjs'

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com'
const DEFAULT_MODEL = 'gemini-3.5-flash-lite'
const REQUEST_TIMEOUT_MS = 60_000
const SSE_META_RE = /^(?:event|id|retry):/

const message = (role, text) => ({ role, parts: [{ text }] })

function mapGeminiUsage(meta) {
  if (!meta || typeof meta !== 'object') return null
  return {
    inputTokens: Number(meta.promptTokenCount ?? 0),
    cachedReadTokens: Number(meta.cachedContentTokenCount ?? 0),
    outputTokens: Number(meta.candidatesTokenCount ?? 0),
    thoughtsTokenCount: Number(meta.thoughtsTokenCount ?? 0),
  }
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
  const parts = candidate?.content?.parts
  let text = ''
  if (parts) {
    for (const p of parts) {
      if (p?.thought !== true && typeof p?.text === 'string') text += p.text
    }
  }
  return { text, done: reason === 'STOP' }
}

export class GeminiApiBackend {
  constructor(config = {}) {
    this.name = 'gemini-api'
    this.apiKey = String(config.geminiApiKey || process.env.GEMINI_API_KEY || '').trim()
    this.model = String(config.geminiModel || DEFAULT_MODEL).trim()
    // Google's legacy 2.5 Flash endpoint now routes to 3.5 Flash-Lite.
    this.useModelDefaults = /^gemini-(?:3\.|4[.-])/.test(this.model) ||
      this.model === 'gemini-2.5-flash'
    const thinkingBudget = Number.isFinite(config.geminiThinkingBudget) ? config.geminiThinkingBudget : 0
    this.thinkingConfig = this.useModelDefaults || (/^gemini-2\.5-pro/.test(this.model) && thinkingBudget === 0)
      ? undefined : { thinkingBudget }
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch
    this.turns = 0
    this.lastLatencyMs = 0
    this.lastError = null
    this.usageTotals = { inputTokens: 0, cachedReadTokens: 0, outputTokens: 0, thoughtsTokenCount: 0 }
    this.activeAbort = null
  }

  isConfigured() {
    return Boolean(this.apiKey)
  }

  async ensureReady() {
    if (this.lastError?.kind === 'config') throw classifiedError(this.lastError)
    if (!this.apiKey) {
      throw Object.assign(new Error('Gemini API key is not configured (set geminiApiKey in /config or GEMINI_API_KEY env var)'), {
        classified: { kind: 'auth', halt: true, message: 'Gemini API key is not configured' },
      })
    }
  }

  endpoint(method, sse = false) {
    const encodedModel = encodeURIComponent(this.model)
    const suffix = sse ? '?alt=sse' : ''
    return `${DEFAULT_BASE_URL}/v1beta/models/${encodedModel}:${method}${suffix}`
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

  async executeGenerate({ contents, responseSchema, temperature, signal, stream, timeoutMsg }, handleResponse) {
    await this.ensureReady()
    signal?.throwIfAborted()
    const startedAt = performance.now()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(Object.assign(new Error(timeoutMsg), {
      code: 'ACP_TIMEOUT', errorCode: 'TRANSLATION_TIMEOUT',
    })), REQUEST_TIMEOUT_MS)
    this.activeAbort = controller

    const body = {
      systemInstruction: { parts: [{ text: SESSION_PRIMER }] },
      contents,
      generationConfig: {
        temperature: this.useModelDefaults ? undefined : temperature,
        thinkingConfig: this.thinkingConfig,
        ...(responseSchema
          ? { responseMimeType: 'application/json', responseSchema }
          : {}),
      },
    }

    try {
      const response = await this.post(body, controller, signal, stream)
      const { text, usage } = await handleResponse(response)
      this.recordMetrics(usage, performance.now() - startedAt)
      return { text, usage, latencyMs: this.lastLatencyMs }
    } catch (err) {
      if (err?.errorCode === 'INVALID_RESPONSE') throw err
      const classified = err?.classified ?? classifyError(err, '', 'gemini-api')
      if (classified.kind !== 'cancelled') this.lastError = classified
      throw classifiedError(classified, err)
    } finally {
      clearTimeout(timer)
      if (this.activeAbort === controller) this.activeAbort = null
    }
  }

  callGenerate({ contents, responseSchema, temperature = 0.1, signal }) {
    return this.executeGenerate(
      { contents, responseSchema, temperature, signal, stream: false, timeoutMsg: 'Gemini API request timed out' },
      async response => {
        const data = parseResponse(await response.text())
        const { text } = extractGeminiText(data)
        return { text, usage: mapGeminiUsage(data.usageMetadata) }
      },
    )
  }

  callStreamGenerate({ contents, temperature = 0.2, signal }, onDelta) {
    return this.executeGenerate(
      { contents, temperature, signal, stream: true, timeoutMsg: 'Gemini API stream timed out' },
      async response => {
        let fullText = ''
        let lastUsage = null
        let stopped = false
        const parse = chunk => {
          for (const rawLine of chunk.split('\n')) {
            const line = rawLine.trim()
            if (!line || line.startsWith(':') || SSE_META_RE.test(line)) continue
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
        return { text: fullText, usage: lastUsage }
      },
    )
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
    return this.runTask(req, send => runInputRefine({
      text: req.text,
      kind: req.kind,
      englishPolicy: req.englishPolicy,
      format: 'json',
      sendInitial: prompt => send(prompt, { responseSchema: INPUT_REFINE_SCHEMA }),
      sendRetry: prompt => send(prompt, { responseSchema: INPUT_REFINE_SCHEMA, temperature: 0 }),
      getModel: () => this.model,
    }))
  }

  async translateOutput(req, onDelta) {
    const { text, usage, latencyMs } = await this.runTask(req, send =>
      send(buildOutputTranslatePrompt({ ...req, format: 'plain' }), { temperature: 0.2 }, onDelta))
    return { zh: text, usage, latencyMs, model: this.model }
  }

  async translateQuestions(req) {
    return this.runTask(req, async send => {
      const prompt = buildQuestionsTranslatePrompt({ ...req, format: 'json' })
      const { text, usage, latencyMs } = await send(prompt, { responseSchema: QUESTIONS_TRANSLATE_SCHEMA })
      const items = parseQuestionsTranslateResponse(text, { questions: req.questions, format: 'json' })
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
      const onChunk = batchChunkHandler(nonce, onItem)
      const { text } = await send(buildOutputBatchPrompt(req.blocks, nonce), {}, onChunk)
      return { items: onChunk.finish(text, req.blocks.length) }
    })
  }

  cancel() {
    this.activeAbort?.abort(Object.assign(new Error('Gemini API translation cancelled'), {
      name: 'AbortError', errorCode: 'CANCELLED',
    }))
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
