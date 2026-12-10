import { AgyBackend } from './agy-backend.mjs'
import { ConversationContext } from './conversation.mjs'
import { classifyError } from './errors.mjs'
import { GeminiApiBackend } from './gemini-api-backend.mjs'

function cancellation() {
  return Object.assign(new Error('Translation cancelled'), { httpStatus: 499, errorCode: 'CANCELLED' })
}

function staleConversation() {
  return Object.assign(new Error('The conversation has changed'), { httpStatus: 409, errorCode: 'STALE_CONVERSATION' })
}

function preemption() {
  return Object.assign(new Error('Translation preempted by input'), { errorCode: 'PREEMPTED' })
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
      geminiApiKey: config.geminiApiKey || '',
      geminiModel: config.geminiModel || 'gemini-2.5-flash',
      geminiBaseUrl: config.geminiBaseUrl || 'https://generativelanguage.googleapis.com',
    }
    this.onEvent = onEvent ?? (() => {})
    this.agyBackend = agyBackend ?? new AgyBackend(this.config)
    this.geminiBackend = geminiBackend ?? new GeminiApiBackend(this.config)
    this.activeBackendName = this.config.backend
    this.failoverInfo = null
    this.unreportedFailover = null
    this.conversation = null
    this.closedIds = new Map()
    this.latestGeneration = 0
    this.pendingClose = false
    this.queue = []
    this.running = false
    this.activeRequest = null
    this.activeItem = null
    this.closed = false
  }

  get activeBackend() {
    return this.activeBackendName === 'gemini-api' ? this.geminiBackend : this.agyBackend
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
    this.conversation = new ConversationContext(conversationId)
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
    this.pendingClose = true
    void this.drain()
  }

  enqueue(task, { priority = false, signal, conversation } = {}) {
    if (this.closed) return Promise.reject(new Error('translator daemon is shutting down'))
    if (conversation?.closed) return Promise.reject(staleConversation())
    return new Promise((resolve, reject) => {
      const item = { task, resolve, reject, priority, signal, preemptions: 0 }
      const firstBackground = priority ? this.queue.findIndex(pending => !pending.priority) : -1
      if (firstBackground === -1) this.queue.push(item)
      else this.queue.splice(firstBackground, 0, item)
      const active = this.activeItem
      if (priority && active && !active.priority && !active.preempted && active.preemptions < 2) {
        active.preempted = true
        this.queue.splice(firstBackground === -1 ? this.queue.length : firstBackground + 1, 0, {
          ...active, preempted: false, preemptions: active.preemptions + 1,
        })
        this.activeRequest(preemption())
      }
      void this.drain()
    })
  }

  async drain() {
    if (this.running) return
    this.running = true
    try {
      while ((this.pendingClose || this.queue.length > 0) && !this.closed) {
        if (this.pendingClose) {
          this.pendingClose = false
          this.geminiBackend.resetHistory()
          await this.agyBackend.closeSession()
          continue
        }
        const item = this.queue.shift()
        if (item.signal?.aborted) {
          item.reject(cancellation())
          continue
        }
        const controller = new AbortController()
        this.activeRequest = (reason = cancellation()) => {
          if (controller.signal.aborted) return
          controller.abort(reason)
          this.activeBackend.cancel()
        }
        const abort = () => this.activeRequest()
        item.signal?.addEventListener('abort', abort, { once: true })
        this.activeItem = item
        try {
          const result = await item.task(controller.signal, item.preemptions > 0)
          controller.signal.throwIfAborted()
          item.resolve(result)
        } catch (err) {
          const error = controller.signal.reason ?? err
          if (error.errorCode !== 'PREEMPTED') item.reject(error)
        } finally {
          this.activeRequest = null
          this.activeItem = null
          item.signal?.removeEventListener('abort', abort)
        }
      }
    } finally {
      this.running = false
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

  async executeWithFailover(runOnBackend, signal, onFailover) {
    try {
      const result = await runOnBackend(this.activeBackend)
      const failover = this.unreportedFailover
      this.unreportedFailover = null
      return { ...result, backend: this.activeBackendName, failover }
    } catch (err) {
      signal.throwIfAborted()
      const classified = err?.classified ?? classifyError(err, '', this.activeBackendName)
      if (this.activeBackendName === 'agy' && classified.kind === 'quota') {
        if (this.geminiBackend.isConfigured()) {
          const failover = this.activateFailover(classified.message)
          signal.throwIfAborted()
          onFailover?.()
          const retryResult = await runOnBackend(this.geminiBackend)
          this.unreportedFailover = null
          return { ...retryResult, backend: 'gemini-api', failover }
        }
        throw Object.assign(
          new Error(
            'AGY quota exhausted and no Gemini API key is configured. Set geminiApiKey in /config or set the GEMINI_API_KEY environment variable.',
          ),
          {
            httpStatus: 429,
            errorCode: 'QUOTA_EXHAUSTED_NO_FALLBACK',
            classified,
          },
        )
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
      throw Object.assign(new Error(err?.message || classified.message), {
        httpStatus: err?.errorCode === 'RED_LINE_CJK_REMAINING' ? 422 : 500,
        errorCode: err?.errorCode || 'TRANSLATION_FAILED',
        classified,
      })
    }
  }

  translateInput(req, signal) {
    return this.enqueue(current => this.executeWithFailover(
      backend => backend.translateInput({ ...req, englishPolicy: req.englishPolicy || this.config.englishPolicy, signal: current }),
      current,
    ), { priority: true, signal, conversation: req.conversation })
  }

  translateOutput(req, signal, onDelta) {
    const reset = () => onDelta?.(null)
    return this.enqueue((current, restarted) => {
      if (restarted) reset()
      return this.executeWithFailover(
        backend => backend.translateOutput({ ...req, signal: current }, onDelta),
        current,
        reset,
      )
    }, { signal, conversation: req.conversation })
  }

  translateQuestions(req, signal) {
    return this.enqueue(current => this.executeWithFailover(
      backend => backend.translateQuestions({ ...req, signal: current }),
      current,
    ), { priority: true, signal, conversation: req.conversation })
  }

  prime(req, signal) {
    return this.enqueue(current => this.executeWithFailover(
      backend => backend.prime({ ...req, signal: current }),
      current,
    ), { signal, conversation: req.conversation })
  }

  async translateBatch({ blocks, ...req }, signal, onItem) {
    let failed
    const translateOne = async ({ id, englishText }) => {
      try {
        const { zh } = await this.translateOutput({ ...req, englishText }, signal)
        if (!zh.trim()) throw new Error(`Empty translation for block ${id}`)
        onItem({ id, zh })
      } catch (err) {
        if (err?.errorCode === 'CANCELLED' || err?.errorCode === 'STALE_CONVERSATION') throw err
        failed ??= err
      }
    }
    const translateGroup = async group => {
      if (!group.length) return
      const tagged = group.map(({ englishText }, index) => ({ id: String(index), englishText }))
      const { items } = await this.enqueue(current => this.executeWithFailover(
        backend => backend.translateBatch({ ...req, blocks: tagged, signal: current }),
        current,
      ), { signal, conversation: req.conversation })
      for (const [index, block] of group.entries()) {
        const zh = items.get(String(index))
        if (zh) onItem({ id: block.id, zh })
        else await translateOne(block)
      }
    }
    let group = []
    let length = 0
    for (const block of blocks) {
      if (length + block.englishText.length > 12_000) {
        await translateGroup(group)
        group = []
        length = 0
      }
      if (block.englishText.length > 12_000) {
        await translateOne(block)
      } else {
        group.push(block)
        length += block.englishText.length
      }
    }
    await translateGroup(group)
    if (failed) throw failed
  }

  cancel(scope = 'all') {
    if (scope === 'all' || (this.activeItem && !this.activeItem.priority)) this.activeRequest?.()
    this.queue = this.queue.filter(item => {
      if (scope === 'output' && item.priority) return true
      item.reject(cancellation())
      return false
    })
  }

  getStatus() {
    return {
      activeBackend: this.activeBackendName,
      configuredBackend: this.config.backend,
      failover: this.failoverInfo,
      geminiApiConfigured: this.geminiBackend.isConfigured(),
      agy: this.agyBackend.getStatus(),
      geminiApi: this.geminiBackend.getStatus(),
    }
  }

  async close() {
    this.closed = true
    this.cancel()
    while (this.queue.length > 0) {
      const item = this.queue.shift()
      item.reject(new Error('translator daemon closed'))
    }
    await Promise.allSettled([this.agyBackend.close(), this.geminiBackend.close()])
  }
}
