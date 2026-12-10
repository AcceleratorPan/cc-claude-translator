import { AgyBackend } from './agy-backend.mjs'
import { classifyError } from './errors.mjs'
import { GeminiApiBackend } from './gemini-api-backend.mjs'

const MAX_CANONICAL_CHARS = 240_000

function entrySize(entry) {
  return (entry?.text?.length ?? 0) + (entry?.rawZh?.length ?? 0) + (entry?.tools?.length ?? 0) + 32
}

export class TranslatorCoordinator {
  constructor(config = {}, { agyBackend, geminiBackend, onEvent } = {}) {
    this.config = {
      backend: config.backend === 'gemini-api' ? 'gemini-api' : 'agy',
      englishPolicy: config.englishPolicy || 'polish',
      agyModel: config.agyModel ?? 'gemini-4-hydrogen-medium',
      agyEffort: config.agyEffort ?? 'inherit',
      agyPath: config.agyPath || 'agy',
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
    this.canonicalEntries = []
    this.canonicalChars = 0
    this.syncedByBackend = { agy: false, 'gemini-api': false }
    this.queue = []
    this.running = false
    this.closed = false
  }

  get activeBackend() {
    return this.activeBackendName === 'gemini-api' ? this.geminiBackend : this.agyBackend
  }

  recordCanonical({ syncDelta, resetSeed }) {
    if (resetSeed) {
      this.canonicalEntries = Array.isArray(resetSeed.entries) ? [...resetSeed.entries] : []
      this.canonicalChars = this.canonicalEntries.reduce((sum, e) => sum + entrySize(e), 0)
      this.syncedByBackend.agy = false
      this.syncedByBackend['gemini-api'] = false
      return
    }
    if (Array.isArray(syncDelta?.entries) && syncDelta.entries.length > 0) {
      for (const entry of syncDelta.entries) {
        this.canonicalEntries.push(entry)
        this.canonicalChars += entrySize(entry)
      }
      while (this.canonicalChars > MAX_CANONICAL_CHARS && this.canonicalEntries.length > 4) {
        const dropIndex = this.canonicalEntries[0]?.role === 'summary' ? 1 : 0
        const [removed] = this.canonicalEntries.splice(dropIndex, 1)
        this.canonicalChars -= entrySize(removed)
      }
      // Mark the inactive backend out of sync so a future switch/failover seeds it cleanly.
      const other = this.activeBackendName === 'agy' ? 'gemini-api' : 'agy'
      this.syncedByBackend[other] = false
    }
  }

  enqueue(task, { priority = false } = {}) {
    if (this.closed) return Promise.reject(new Error('translator daemon is shutting down'))
    return new Promise((resolve, reject) => {
      const item = { task, resolve, reject }
      if (priority) this.queue.unshift(item)
      else this.queue.push(item)
      void this.drain()
    })
  }

  async drain() {
    if (this.running) return
    this.running = true
    try {
      while (this.queue.length > 0 && !this.closed) {
        const item = this.queue.shift()
        try {
          item.resolve(await item.task())
        } catch (err) {
          item.reject(err)
        }
      }
    } finally {
      this.running = false
    }
  }

  async warmup() {
    return this.enqueue(async () => {
      try {
        await this.activeBackend.ensureReady()
      } catch (err) {
        const classified = err?.classified ?? classifyError(err, '', this.activeBackendName)
        if (this.activeBackendName === 'agy' && classified.kind === 'quota' && this.geminiBackend.isConfigured()) {
          await this.activateFailover(classified.message)
          return
        }
        // Keep daemon alive even if warmup fails; next request will surface a clear error or failover.
        this.onEvent({ type: 'warn', message: classified.message })
      }
    })
  }

  async activateFailover(reason) {
    this.activeBackendName = 'gemini-api'
    this.failoverInfo = {
      from: 'agy',
      to: 'gemini-api',
      reason,
      at: Date.now(),
    }
    this.unreportedFailover = this.failoverInfo
    await this.geminiBackend.resetContext({ reason: 'quota-failover', entries: this.canonicalEntries })
    this.syncedByBackend['gemini-api'] = true
    this.onEvent({ type: 'failover', ...this.failoverInfo })
    return this.failoverInfo
  }

  async executeWithFailover({ syncDelta, resetSeed }, runOnBackend) {
    this.recordCanonical({ syncDelta, resetSeed })

    const callBackend = async (backend, isRetryAfterFailover) => {
      const needsSeed = !this.syncedByBackend[backend.name] || Boolean(resetSeed)
      const effectiveReset = isRetryAfterFailover
        ? undefined
        : needsSeed
          ? { reason: resetSeed?.reason || 'context-sync', entries: this.canonicalEntries }
          : undefined
      const effectiveDelta = isRetryAfterFailover || needsSeed ? undefined : syncDelta
      const result = await runOnBackend(backend, { syncDelta: effectiveDelta, resetSeed: effectiveReset })
      this.syncedByBackend[backend.name] = true
      return result
    }

    try {
      const result = await callBackend(this.activeBackend, false)
      const failover = this.unreportedFailover
      this.unreportedFailover = null
      return { ...result, backend: this.activeBackendName, failover }
    } catch (err) {
      const classified = err?.classified ?? classifyError(err, '', this.activeBackendName)
      if (this.activeBackendName === 'agy' && classified.kind === 'quota') {
        if (this.geminiBackend.isConfigured()) {
          const failover = await this.activateFailover(classified.message)
          const retryResult = await callBackend(this.geminiBackend, true)
          this.unreportedFailover = null
          return { ...retryResult, backend: 'gemini-api', failover }
        }
        throw Object.assign(
          new Error(
            'AGY 额度已耗尽且未配置 Gemini API Key（可在 /config 设置 geminiApiKey 或配置环境变量 GEMINI_API_KEY）。为严守零中文红线，已拦截本次中文输入。',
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

  translateInput(req) {
    return this.enqueue(
      () =>
        this.executeWithFailover(
          { syncDelta: req.syncDelta, resetSeed: req.resetSeed },
          (backend, sync) =>
            backend.translateInput({
              text: req.text,
              kind: req.kind || 'prompt',
              englishPolicy: req.englishPolicy || this.config.englishPolicy,
              syncDelta: sync.syncDelta,
              resetSeed: sync.resetSeed,
            }),
        ),
      { priority: true },
    )
  }

  translateOutput(req, onDelta) {
    return this.enqueue(() =>
      this.executeWithFailover(
        { syncDelta: req.syncDelta, resetSeed: req.resetSeed },
        (backend, sync) =>
          backend.translateOutput(
            {
              englishText: req.englishText,
              isSummary: Boolean(req.isSummary),
              syncDelta: sync.syncDelta,
              resetSeed: sync.resetSeed,
            },
            onDelta,
          ),
      ),
    )
  }

  translateQuestions(req) {
    return this.enqueue(
      () =>
        this.executeWithFailover(
          { syncDelta: req.syncDelta, resetSeed: req.resetSeed },
          (backend, sync) =>
            backend.translateQuestions({
              questions: req.questions,
              syncDelta: sync.syncDelta,
              resetSeed: sync.resetSeed,
            }),
        ),
      { priority: true },
    )
  }

  syncContext({ mode = 'reset', entries = [] }) {
    return this.enqueue(async () => {
      const seed = { reason: mode, entries: Array.isArray(entries) ? entries : [] }
      this.recordCanonical({ resetSeed: seed })
      try {
        await this.activeBackend.resetContext(seed)
        this.syncedByBackend[this.activeBackendName] = true
      } catch (err) {
        const classified = err?.classified ?? classifyError(err, '', this.activeBackendName)
        if (this.activeBackendName === 'agy' && classified.kind === 'quota' && this.geminiBackend.isConfigured()) {
          await this.activateFailover(classified.message)
          return { ok: true, backend: this.activeBackendName, failover: this.failoverInfo }
        }
        // Reset state stays recorded in canonicalEntries; next active request will retry or fail cleanly.
      }
      return { ok: true, backend: this.activeBackendName, entries: this.canonicalEntries.length }
    })
  }

  updateConfig(patch = {}) {
    return this.enqueue(async () => {
      this.config = { ...this.config, ...patch }
      this.agyBackend.updateConfig(this.config)
      this.geminiBackend.updateConfig(this.config)
      if (patch.backend === 'agy' || patch.backend === 'gemini-api') {
        const switched = patch.backend !== this.activeBackendName
        this.activeBackendName = patch.backend
        if (patch.backend === 'agy') this.failoverInfo = null
        if (switched) {
          this.syncedByBackend[this.activeBackendName] = false
        }
      }
      return { ok: true, status: this.getStatus() }
    })
  }

  cancel() {
    this.agyBackend.cancel()
    this.geminiBackend.cancel()
  }

  getStatus() {
    return {
      activeBackend: this.activeBackendName,
      configuredBackend: this.config.backend,
      failover: this.failoverInfo,
      geminiApiConfigured: this.geminiBackend.isConfigured(),
      canonicalEntries: this.canonicalEntries.length,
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
