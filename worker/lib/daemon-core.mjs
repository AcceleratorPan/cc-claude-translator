import { hashText } from './cjk-guard.mjs'
import { AgyBackend } from './agy-backend.mjs'
import { ConversationContext } from './conversation.mjs'
import { classifyError, protocolError } from './errors.mjs'
import { GeminiApiBackend } from './gemini-api-backend.mjs'

const AGY_RETRY_MS = 15 * 60_000
const outputMethods = new Set(['translateOutput', 'translateBatch'])

function noFallback(retryAt) {
  const seconds = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000))
  return Object.assign(new Error(
    'AGY quota exhausted and no Gemini API key is configured. Retry in ' + seconds + 's.'
  ), { httpStatus: 429, errorCode: 'QUOTA_EXHAUSTED_NO_FALLBACK' })
}

function cancellation() {
  return Object.assign(new Error('Translation cancelled'), { httpStatus: 499, errorCode: 'CANCELLED' })
}

function staleConversation() {
  return Object.assign(new Error('The conversation has changed'), { httpStatus: 409, errorCode: 'STALE_CONVERSATION' })
}

function createLane(config, agy = config.backend === 'agy' ? new AgyBackend(config) : null, gemini = new GeminiApiBackend(config)) {
  return { agy, gemini, queue: [], running: false, active: null, pendingClose: false, lastUsedAt: Date.now(), idleTimer: null }
}

function addUsage(status, other) {
  if (!other) return
  status.turns += other.turns
  for (const name in status.usage) status.usage[name] += other.usage[name]
  const { inputTokens, cachedReadTokens } = status.usage
  if (status.backend === 'gemini-api') status.cacheHitPercent = inputTokens ? Math.round(100 * cachedReadTokens / inputTokens) : 0
}

export class TranslatorCoordinator {
  constructor(config = {}, { agyBackend, geminiBackend, onEvent } = {}) {
    this.config = {
      backend: config.backend === 'gemini-api' ? 'gemini-api' : 'agy',
      englishPolicy: config.englishPolicy || 'polish',
      agyModel: config.agyModel ?? 'gemini-4-hydrogen-medium',
      agyEffort: config.agyEffort ?? 'inherit',
      agyPath: config.agyPath || 'agy',
      agyCwd: config.agyCwd,
      socketPath: config.socketPath,
      rotateChars: config.rotateChars,
      rotateInputTokens: Number(process.env.CC_SD_ROTATE_TOKENS) || config.rotateInputTokens,
      geminiApiKey: config.geminiApiKey || '',
      geminiThinkingBudget: config.geminiThinkingBudget,
      geminiModel: config.geminiModel || 'gemini-2.5-flash',
      geminiBaseUrl: config.geminiBaseUrl || 'https://generativelanguage.googleapis.com',
    }
    this.onEvent = onEvent ?? (() => {})
    this.main = createLane(this.config, agyBackend, geminiBackend)
    this.parallel = null
    this.retired = {}
    this.activeBackendName = this.config.backend
    this.failoverInfo = null
    this.unreportedFailover = null
    this.conversation = null
    this.closedIds = new Map()
    this.latestGeneration = 0
    this.closed = false
  }

  get lanes() {
    return this.parallel ? [this.main, this.parallel] : [this.main]
  }

  conversationFor({ conversationId, generation = 0 }) {
    if (typeof conversationId !== 'string' || !conversationId) {
      throw Object.assign(new Error('conversationId is required'), { httpStatus: 400, errorCode: 'CONVERSATION_REQUIRED' })
    }
    const closedGeneration = this.closedIds.get(conversationId)
    if (closedGeneration !== undefined && generation <= closedGeneration) {
      this.closedIds.delete(conversationId)
      this.closedIds.set(conversationId, closedGeneration)
      throw staleConversation()
    }
    if (generation < this.latestGeneration) throw staleConversation()
    if (this.conversation?.id === conversationId && this.conversation.generation === generation) return this.conversation
    if (this.conversation) this.closeConversation(this.conversation.id, this.conversation.generation)
    this.latestGeneration = generation
    this.conversation = new ConversationContext(conversationId, this.config)
    this.conversation.generation = generation
    return this.conversation
  }

  closeConversation(id, generation = 0) {
    const previous = this.closedIds.get(id) ?? -1
    this.closedIds.delete(id)
    this.closedIds.set(id, Math.max(previous, generation))
    if (this.closedIds.size > 32) this.closedIds.delete(this.closedIds.keys().next().value)
    if (this.conversation?.id !== id || this.conversation.generation !== generation) return
    this.conversation.closed = true
    this.conversation = null
    this.cancel('all')
    for (const lane of this.lanes) {
      lane.pendingClose = true
      void this.drain(lane)
    }
  }

  enqueue(task, { method, priority = 2, signal, conversation, requestId, displayOnly } = {}) {
    if (this.closed) return Promise.reject(new Error('translator daemon is shutting down'))
    if (conversation?.closed) return Promise.reject(staleConversation())
    if (signal?.aborted) return Promise.reject(cancellation())
    let lane = this.main
    // Keep a single warm session until input or a question overlaps an output. Never replay a paid turn.
    if (priority < 2 && outputMethods.has(lane.active?.method)) {
      lane = this.parallel ??= createLane({ ...this.config, agyCwd: undefined })
      if (conversation) conversation = conversation.parallel ??= new ConversationContext(conversation.id, this.config)
    }
    clearTimeout(lane.idleTimer)
    return new Promise((resolve, reject) => {
      const abortQueued = () => {
        lane.queue.splice(lane.queue.indexOf(item), 1)
        reject(cancellation())
      }
      const item = { task, method, requestId, displayOnly, resolve, reject, priority, signal, conversation, abortQueued }
      signal?.addEventListener('abort', abortQueued, { once: true })
      const firstLowerPriority = lane.queue.findIndex(pending => pending.priority > priority)
      if (firstLowerPriority === -1) lane.queue.push(item)
      else lane.queue.splice(firstLowerPriority, 0, item)
      void this.drain(lane)
    })
  }

  async drain(lane) {
    if (lane.running) return
    lane.running = true
    try {
      while ((lane.pendingClose || lane.queue.length) && !this.closed) {
        if (lane.pendingClose) {
          lane.pendingClose = false
          await lane.agy?.closeSession()
          continue
        }
        const item = lane.queue.shift()
        item.signal?.removeEventListener('abort', item.abortQueued)
        const controller = new AbortController()
        const abort = () => {
          if (controller.signal.aborted) return
          controller.abort(cancellation())
          lane.agy?.cancel()
          lane.gemini.cancel()
        }
        item.signal?.addEventListener('abort', abort, { once: true })
        lane.active = { method: item.method, priority: item.priority, abort }
        try {
          const result = await item.task(controller.signal, lane, item.conversation)
          controller.signal.throwIfAborted()
          item.resolve(result)
        } catch (err) {
          item.reject(controller.signal.reason ?? err)
        } finally {
          lane.active = null
          item.signal?.removeEventListener('abort', abort)
        }
      }
    } finally {
      lane.running = false
      lane.lastUsedAt = Date.now()
      if (lane === this.parallel && !lane.queue.length && !this.closed) {
        clearTimeout(lane.idleTimer)
        lane.idleTimer = setTimeout(async () => {
          if (lane !== this.parallel || lane.running || lane.queue.length) return
          for (const key of ['agy', 'gemini']) {
            if (!lane[key]) continue
            const totals = lane[key].getStatus()
            addUsage(totals, this.retired[key])
            this.retired[key] = totals
          }
          this.parallel = null
          if (this.conversation) this.conversation.parallel = null
          await Promise.allSettled([lane.agy?.close(), lane.gemini.close()])
        }, 5 * 60_000).unref()
      }
    }
  }

  activateFailover(reason) {
    this.activeBackendName = 'gemini-api'
    this.failoverInfo = {
      from: 'agy',
      to: 'gemini-api',
      reason,
      at: Date.now(),
    }
    this.unreportedFailover = this.failoverInfo
    this.onEvent({ type: 'failover', ...this.failoverInfo })
    return this.failoverInfo
  }

  async executeWithFailover(lane, runOnBackend, signal, onFailover) {
    const agyTurns = lane.agy?.turns
    let name = this.activeBackendName
    const recovering = this.retryAgyAt && Date.now() >= this.retryAgyAt && !this.probing && lane.active?.method !== 'prime'
    if (recovering) {
      this.probing = true
      name = 'agy'
    } else if (this.retryAgyAt && name === 'agy') {
      throw noFallback(this.retryAgyAt)
    }
    try {
      const result = await runOnBackend(name === 'agy' ? lane.agy : lane.gemini)
      signal.throwIfAborted()
      if (recovering) {
        this.retryAgyAt = 0
        this.activeBackendName = 'agy'
        this.failoverInfo = this.unreportedFailover = null
        this.onEvent({ type: 'recovered' })
      }
      const failover = name === 'gemini-api' ? this.unreportedFailover : null
      if (failover) this.unreportedFailover = null
      return { ...result, backend: name, failover }
    } catch (err) {
      signal.throwIfAborted()
      if (err?.errorCode === 'INVALID_RESPONSE') throw err
      const classified = err?.classified ?? classifyError(err, '', name)
      if (name === 'agy' && classified.kind === 'quota') {
        this.retryAgyAt = Date.now() + AGY_RETRY_MS
        if (!lane.gemini.isConfigured()) throw noFallback(this.retryAgyAt)
        if (!this.failoverInfo) this.activateFailover(classified.message)
        // A revision can hit quota after the original turn was already billed.
        if (lane.agy.turns === agyTurns) {
          onFailover?.()
          return this.executeWithFailover(lane, runOnBackend, signal)
        }
      }
      if (classified.kind === 'auth') {
        throw Object.assign(new Error(classified.message), {
          httpStatus: 401,
          errorCode: 'AUTH_REQUIRED',
          classified,
        })
      }
      if (classified.kind === 'quota') {
        throw Object.assign(new Error(classified.message), {
          httpStatus: 429,
          errorCode: 'QUOTA_EXHAUSTED',
          classified,
        })
      }
      if (classified.kind === 'cancelled') {
        throw Object.assign(new Error(classified.message), {
          httpStatus: 499,
          errorCode: 'CANCELLED',
          classified,
        })
      }
      if (classified.kind === 'config') {
        throw Object.assign(new Error(classified.message), { httpStatus: 400, errorCode: 'CONFIG_ERROR', classified })
      }
      if (err?.errorCode === 'RED_LINE_CJK_REMAINING') throw Object.assign(err, { httpStatus: 422 })
      throw Object.assign(new Error(classified.message), {
        httpStatus: 500,
        errorCode: err?.errorCode || 'TRANSLATION_FAILED',
        classified,
      })
    } finally {
      if (recovering) this.probing = false
    }
  }

  dispatch(method, req, signal, onDelta, delivered) {
    return this.enqueue((current, lane, conversation) => this.executeWithFailover(
      lane,
      backend => {
        const request = { ...req, conversation, signal: current }
        if (delivered?.size) {
          request.blocks = req.blocks.filter(block => !delivered.has(block.id))
          if (!request.blocks.length) return { items: [] }
        }
        return backend[method](request, onDelta)
      },
      current,
      method === 'translateOutput' ? () => onDelta?.(null) : undefined,
    ), { method, requestId: req.requestId, displayOnly: req.displayOnly,
      priority: method === 'translateInput' ? 0 : method === 'translateQuestions' ? 1 : 2, signal, conversation: req.conversation })
  }

  translateInput(req, signal) {
    return this.dispatch('translateInput', { ...req, englishPolicy: req.englishPolicy || this.config.englishPolicy }, signal)
  }

  translateOutput(req, signal, onDelta) {
    return this.dispatch('translateOutput', req, signal, onDelta)
  }

  translateQuestions(req, signal) {
    return this.dispatch('translateQuestions', req, signal)
  }

  prime(req, signal) {
    if (this.main.active?.method === 'prime' || this.main.active?.method === 'translateInput' ||
        this.main.queue.some(item => item.method === 'translateInput' || item.method === 'prime')) {
      return Promise.resolve({ ok: true })
    }
    return this.dispatch('prime', req, signal)
  }

  async translateBatch({ blocks, ...req }, signal, onItem) {
    req.batchIds = blocks.map(block => 'a:' + hashText(block.englishText))
    const delivered = new Set()
    const emit = (id, zh) => {
      const block = blocks[id]
      if (!block || !zh?.trim() || delivered.has(id)) return
      delivered.add(id)
      onItem({ id: block.id, zh })
    }
    const send = async group => {
      const { items } = await this.dispatch('translateBatch', { ...req, blocks: group }, signal, emit, delivered)
      for (const [id, zh] of items) emit(id, zh)
    }
    const tagged = blocks.map(({ englishText }, index) => ({ id: String(index), englishText }))
    await send(tagged)
    if (delivered.size === blocks.length) return
    if (!delivered.size) throw protocolError('No valid batch translations')
    const missing = tagged.filter(block => !delivered.has(block.id))
    if (missing.length === 1) {
      const { id, englishText } = missing[0]
      const { zh } = await this.translateOutput({ ...req, englishText }, signal)
      emit(id, zh)
    } else await send(missing)
    if (delivered.size !== blocks.length) throw protocolError('Incomplete batch translation')
  }

  cancel(scope = 'all', queuedPrimeId) {
    for (const lane of this.lanes) {
      if (!queuedPrimeId && (scope === 'all' || (lane.active?.priority > 0 && lane.active.method !== 'prime'))) {
        lane.active?.abort()
      }
      lane.queue = lane.queue.filter(item => {
        if (queuedPrimeId && item.requestId !== queuedPrimeId) return true
        if (scope === 'output' && (item.priority === 0 || (item.method === 'prime' && !item.displayOnly))) return true
        item.signal?.removeEventListener('abort', item.abortQueued)
        item.reject(cancellation())
        return false
      })
    }
  }

  getStatus() {
    const status = key => {
      if (!this.main[key]) return null
      const main = this.main[key].getStatus()
      addUsage(main, this.retired[key])
      const other = this.parallel?.[key]?.getStatus()
      addUsage(main, other)
      if (other) main.ready ||= other.ready
      return main
    }
    return {
      activeBackend: this.activeBackendName,
      configuredBackend: this.config.backend,
      failover: this.failoverInfo,
      geminiApiConfigured: this.main.gemini.isConfigured(),
      agy: status('agy'),
      geminiApi: status('gemini'),
    }
  }

  async close() {
    this.closed = true
    clearTimeout(this.parallel?.idleTimer)
    this.cancel()
    await Promise.allSettled(this.lanes.flatMap(lane => [lane.agy?.close(), lane.gemini.close()]))
  }
}
