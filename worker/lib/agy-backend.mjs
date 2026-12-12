import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AcpClient, assertCompliantAgyModel, buildTranslatorAgyArgs } from './acp-client.mjs'
import { ConversationContext, addTokens } from './conversation.mjs'
import { classifyError, protocolError } from './errors.mjs'
import {
  batchChunkHandler,
  buildInputRefinePrompt,
  buildOutputBatchPrompt,
  buildOutputTranslatePrompt,
  buildQuestionsTranslatePrompt,
  buildRedlineRejectionPrompt,
  makeNonce,
  MAX_REDLINE_RETRIES,
  parseInputRefineResponse,
  parseOutputBatchResponse,
  parseOutputTranslateResponse,
  parseQuestionsTranslateResponse,
  StreamingTagExtractor,
  SESSION_PRIMER,
} from './prompts.mjs'

const COMPOUND_EFFORT_RE = /-(low|medium|high|xhigh)$/i
const MAX_PROMPT_TIMEOUT_MS = 120_000

function findConfigOption(configOptions, idOrCategory) {
  if (!Array.isArray(configOptions)) return undefined
  return configOptions.find(o => o?.id === idOrCategory || o?.category === idOrCategory)
}

function mapAcpUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') return null
  const input = Number(rawUsage.inputTokens ?? 0)
  const cachedRead = Number(rawUsage.cachedReadTokens ?? 0)
  const cachedWrite = Number(rawUsage.cachedWriteTokens ?? 0)
  const output = Number(rawUsage.outputTokens ?? 0)
  return {
    inputTokens: input,
    cachedReadTokens: cachedRead,
    cachedWriteTokens: cachedWrite,
    outputTokens: output,
  }
}

function denyPermissionResponse(options = []) {
  const reject = options.find(
    o => o?.kind === 'reject_once' || o?.kind === 'reject_always',
  )
  if (reject?.optionId) {
    return { outcome: { outcome: 'selected', optionId: reject.optionId } }
  }
  return { outcome: { outcome: 'cancelled' } }
}

export class AgyBackend {
  constructor(config = {}) {
    this.name = 'agy'
    this.agyPath = config.agyPath || 'agy'
    this.requestedModel = assertCompliantAgyModel(config.agyModel ?? 'gemini-4-hydrogen-medium')
    this.requestedEffort = config.agyEffort ?? 'inherit'
    this.effectiveModel = this.requestedModel || null
    this.effectiveEffort = this.requestedEffort === 'inherit' ? null : this.requestedEffort
    this.agyCwd = config.agyCwd
    this.socketPath = config.socketPath
    this.sandboxDir = null
    this.client = null
    this.sessionId = null
    this.canCloseSession = false
    this.conversation = new ConversationContext(undefined, config)
    this.activeChunkHandler = null
    this.turns = 0
    this.lastError = null
    this.usageTotals = { inputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 0 }
    this.lastLatencyMs = 0
    this.inFlight = false
    this.closed = false
  }

  ensureSandboxDir() {
    if (this.sandboxDir && fs.existsSync(this.sandboxDir)) return this.sandboxDir
    if (this.agyCwd) {
      fs.mkdirSync(path.dirname(this.agyCwd), { recursive: true, mode: 0o700 })
      fs.mkdirSync(this.agyCwd, { mode: 0o700 })
      this.sandboxDir = this.agyCwd
      // A fallback socket can be under a different TMPDIR in each window.
      if (this.socketPath && /^[a-f0-9]{12}$/.test(path.basename(this.agyCwd)) &&
          path.basename(path.dirname(this.agyCwd)) === 'w') {
        try {
          fs.symlinkSync(this.socketPath, this.agyCwd + '.socket')
          this.socketLink = this.agyCwd + '.socket'
        } catch {}
      }
    } else {
      this.sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), '.session-'))
    }
    fs.chmodSync(this.sandboxDir, 0o700)
    return this.sandboxDir
  }

  async ensureClient(signal) {
    signal?.throwIfAborted()
    if (this.closed) throw new Error('agy backend is closed')
    if (this.client && !this.client.fatalError && !this.client.closed) return this.client

    await this.closeClientOnly()
    signal?.throwIfAborted()
    if (this.closed) throw new Error('agy backend is closed')
    const cwd = this.ensureSandboxDir()
    const args = buildTranslatorAgyArgs()
    this.client = new AcpClient(this.agyPath, args, cwd, {
      onNotification: (method, params) => {
        if (method !== 'session/update') return
        if (this.sessionId && params?.sessionId && params.sessionId !== this.sessionId) return
        const update = params?.update
        if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
          this.stopForTool?.()
          return
        }
        if (update?.sessionUpdate === 'agent_message_chunk') {
          const text =
            update.content?.type === 'text' && typeof update.content.text === 'string'
              ? update.content.text
              : typeof update.content === 'string'
                ? update.content
                : ''
          if (text && this.activeChunkHandler) this.activeChunkHandler(text)
        }
      },
      onRequest: async (method, params) => {
        // Translator sandbox: unconditionally refuse EVERY tool permission and form elicitation.
        if (method === 'session/request_permission') {
          return { result: denyPermissionResponse(params?.options ?? []) }
        }
        if (method === 'elicitation/create') {
          return { result: { action: 'cancel' } }
        }
        return { error: { code: -32601, message: `session-display does not handle ${method}` } }
      },
    })

    try {
      const initialized = await this.client.request(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: 'session-display', version: '0.3.0' },
        },
        30_000,
      )
      signal?.throwIfAborted()
      this.canCloseSession = Boolean(initialized?.agentCapabilities?.sessionCapabilities?.close)
      return this.client
    } catch (err) {
      const classified = classifyError(err, this.client?.stderr, 'agy')
      this.lastError = classified
      await this.closeClientOnly()
      throw Object.assign(new Error(classified.message), { classified, cause: err })
    }
  }

  async applySessionConfig(client, sessionId, openRes) {
    let configOptions = openRes?.configOptions
    const currentModelId = openRes?.models?.currentModelId
    const cached = this.sessionConfig
    const modelOption = findConfigOption(configOptions, 'model') ?? findConfigOption(configOptions, cached?.modelConfigId ?? 'model')
    const modelConfigId = modelOption?.id ?? cached?.modelConfigId ?? 'model'
    const effortOption = options => findConfigOption(options, 'thought_level') ??
      findConfigOption(options, cached?.effortConfigId ?? 'thought_level')
    const currentBaseModel = modelOption?.currentValue
    let effectiveModel = currentModelId ?? currentBaseModel ?? null
    let effectiveEffort = effortOption(configOptions)?.currentValue ?? null
    let usedCompoundModel = false

    const requestedModel = assertCompliantAgyModel(this.requestedModel)
    const explicitEffort = this.requestedEffort !== 'inherit' ? this.requestedEffort : undefined
    if (requestedModel) {
      const availableModels = openRes?.models?.availableModels
      const compound = Array.isArray(availableModels)
        ? availableModels.some(m => m?.modelId === requestedModel)
        : cached?.usedCompound ?? false
      const currentModel = compound ? currentModelId ?? currentBaseModel : currentBaseModel ?? currentModelId
      const compoundEffort = compound ? COMPOUND_EFFORT_RE.exec(requestedModel)?.[1]?.toLowerCase() : undefined
      if (requestedModel === currentModel && (explicitEffort || !compoundEffort || !effectiveEffort || compoundEffort === effectiveEffort)) {
        usedCompoundModel = compound
        effectiveModel = requestedModel
        effectiveEffort ??= compoundEffort
      } else {
        try {
          const res = compound
            ? await client.request('session/set_model', { sessionId, modelId: requestedModel }, 15_000)
            : await client.request(
                'session/set_config_option',
                { sessionId, configId: modelConfigId, value: requestedModel },
                15_000,
              )
          usedCompoundModel = compound
          if (Array.isArray(res?.configOptions)) configOptions = res.configOptions
          effectiveModel = usedCompoundModel
            ? requestedModel
            : findConfigOption(res?.configOptions, 'model')?.currentValue ?? requestedModel
          effectiveEffort = effortOption(configOptions)?.currentValue ?? compoundEffort ?? null
        } catch (err) {
          const classified = classifyError(err, client.stderr, 'agy')
          if (classified.halt || classified.kind === 'cancelled') throw Object.assign(new Error(classified.message), { classified, cause: err })
          // Non-fatal: continue with AGY's default model if requested slug isn't listed.
        }
      }
    }

    const effortConfigId = effortOption(configOptions)?.id ?? cached?.effortConfigId ?? 'thought_level'
    if (explicitEffort && explicitEffort !== effectiveEffort) {
      try {
        const res = await client.request(
          'session/set_config_option',
          { sessionId, configId: effortConfigId, value: explicitEffort },
          15_000,
        )
        if (Array.isArray(res?.configOptions)) configOptions = res.configOptions
        effectiveEffort = effortOption(res?.configOptions)?.currentValue ?? explicitEffort
      } catch (err) {
        const classified = classifyError(err, client.stderr, 'agy')
        if (classified.halt || classified.kind === 'cancelled') throw Object.assign(new Error(classified.message), { classified, cause: err })
      }
    }

    const modeOpt = findConfigOption(configOptions, 'mode') ?? findConfigOption(openRes?.configOptions, 'mode')
    if (modeOpt?.currentValue !== 'plan') {
      try {
        await client.request('session/set_config_option', { sessionId, configId: modeOpt?.id ?? 'mode', value: 'plan' }, 10_000)
      } catch (err) {
        const classified = classifyError(err, client.stderr, 'agy')
        if (classified.halt || classified.kind === 'cancelled') throw Object.assign(err, { classified })
        if ([-32601, -32602].includes(err.rpcError?.code) || /unsupported|not supported|unknown (?:config|option)/i.test(err.rpcError?.message)) {
          await client.request('session/set_mode', { sessionId, modeId: 'plan' }, 10_000).catch(error => {
            const failure = classifyError(error, client.stderr, 'agy')
            if (failure.halt || failure.kind === 'cancelled') throw Object.assign(error, { classified: failure })
          })
        }
      }
    }

    if (effectiveModel) assertCompliantAgyModel(effectiveModel)
    if ((!requestedModel || requestedModel === effectiveModel) && (!explicitEffort || explicitEffort === effectiveEffort)) {
      this.sessionConfig = { modelConfigId, effortConfigId, usedCompound: usedCompoundModel }
    }
    this.effectiveModel = effectiveModel
    this.effectiveEffort = effectiveEffort
  }

  async ensureSession(signal) {
    const client = await this.ensureClient(signal)
    signal?.throwIfAborted()
    if (this.sessionId) return { client, sessionId: this.sessionId }
    const cwd = this.ensureSandboxDir()
    try {
      const openRes = await client.request('session/new', { cwd, mcpServers: [] }, 45_000)
      if (!openRes?.sessionId) throw new Error('agy acp session/new returned no sessionId')
      this.sessionId = openRes.sessionId
      signal?.throwIfAborted()
      await this.applySessionConfig(client, openRes.sessionId, openRes)
      signal?.throwIfAborted()
      return { client, sessionId: this.sessionId }
    } catch (err) {
      const classified = err?.classified ?? classifyError(err, client.stderr, 'agy')
      this.lastError = classified
      if (this.sessionId) await this.closeSession()
      else if (!classified.halt) await this.closeClientOnly()
      throw Object.assign(new Error(classified.message), { classified, cause: err })
    }
  }

  async closeSession() {
    const { sessionId, client } = this
    this.sessionId = null
    if (!sessionId || !client) return
    if (this.canCloseSession && !client.fatalError) {
      try {
        await client.request('session/close', { sessionId }, 2_000)
        return
      } catch {}
    }
    await this.closeClientOnly()
  }

  async runTask(taskPrompt, req, onRawChunk) {
    const { conversation = this.conversation, context, summaryId, signal } = req
    if (this.conversation !== conversation) {
      await this.closeSession()
      this.conversation = conversation
      conversation.resetWindow()
    }
    if (req.ephemeral) {
      const ready = this.sessionId && !this.client?.fatalError && conversation.seeded
      const text = ready ? taskPrompt : [SESSION_PRIMER, taskPrompt].join('\n\n')
      return this.runTurn([{ type: 'text', text }], signal, onRawChunk)
    }
    const entries = conversation.observe(context, summaryId, this.name)
    if (conversation.rotate || (conversation.sessionChars && taskPrompt && conversation.sessionChars + taskPrompt.length > conversation.rotateChars)) {
      await this.closeSession()
      conversation.resetWindow()
    }
    if (!this.sessionId || this.client?.fatalError) conversation.resetWindow()
    if (!taskPrompt) return this.runTurn(null, signal)
    const { seed, delta, ids } = conversation.prepare(entries, req)
    const prompt = [conversation.seeded ? '' : SESSION_PRIMER, seed, delta, taskPrompt].filter(Boolean).join('\n\n')
    const result = await this.runTurn([{ type: 'text', text: prompt }], signal, onRawChunk)
    conversation.delivered(ids)
    return result
  }

  async runTurn(promptBlocks, signal, onRawChunk) {
    signal?.throwIfAborted()
    let client
    let cancelTimer
    const abort = () => {
      // ACP cancellation is cooperative. Release the queue if the process does not answer it.
      cancelTimer = setTimeout(() => void this.closeClientOnly(), 500).unref()
    }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      // An agy session left idle before its first prompt can stall on that prompt.
      if (!promptBlocks) {
        await this.ensureClient(signal)
        return { ok: true }
      }
      const session = await this.ensureSession(signal)
      client = session.client
      signal?.throwIfAborted()
      const startedAt = performance.now()
      let rawText = ''
      this.inFlight = true
      this.activeChunkHandler = chunk => {
        if (signal?.aborted) return
        rawText += chunk
        onRawChunk?.(chunk)
      }
      const toolCall = new Promise((_, reject) => {
        this.stopForTool = () => {
          this.stopForTool = null
          this.activeChunkHandler = null
          this.cancel()
          reject(protocolError('agy attempted a tool call during translation'))
        }
      })
      const promptReq = client.request('session/prompt', { sessionId: session.sessionId, prompt: promptBlocks }, MAX_PROMPT_TIMEOUT_MS)
      promptReq.catch(() => {})
      const promptRes = await Promise.race([toolCall, promptReq])
      client.cancelPendingServerRequests()
      this.turns++
      this.lastLatencyMs = Math.round(performance.now() - startedAt)
      this.lastError = null
      const usage = mapAcpUsage(promptRes?.usage)
      addTokens(this.usageTotals, usage)
      if (promptRes?.stopReason === 'cancelled') {
        throw Object.assign(new Error('agy translation cancelled'), {
          classified: { kind: 'cancelled', halt: false, message: 'agy translation cancelled' },
        })
      }
      if (promptRes?.stopReason && promptRes.stopReason !== 'end_turn') {
        throw protocolError('agy stopped before completing the response')
      }
      signal?.throwIfAborted()
      this.conversation.account(promptBlocks.map(block => block.text).join(''), rawText, usage)
      return { rawText, usage, latencyMs: this.lastLatencyMs }
    } catch (err) {
      if (err?.errorCode === 'INVALID_RESPONSE') {
        await this.closeSession()
        throw err
      }
      signal?.throwIfAborted()
      const classified = err?.classified ?? classifyError(err, client?.stderr, 'agy')
      this.lastError = classified
      if (client?.fatalError) this.sessionId = null
      // A timed-out turn can still emit chunks on the old session.
      if (err?.code === 'ACP_TIMEOUT') await this.closeClientOnly()
      throw Object.assign(new Error(classified.message), { classified, cause: err })
    } finally {
      clearTimeout(cancelTimer)
      signal?.removeEventListener('abort', abort)
      this.inFlight = false
      this.stopForTool = null
      this.activeChunkHandler = null
    }
  }

  async translateInput(req) {
    const nonce = makeNonce()
    const { text, signal } = req
    const taskPrompt = buildInputRefinePrompt({ ...req, nonce })
    let { rawText, usage, latencyMs } = await this.runTask(taskPrompt, req)
    let parsed = parseInputRefineResponse(rawText, { originalText: text, nonce, format: 'tags' })
    let redlineRetries = 0
    const autoReplacedSymbols = [...parsed.autoReplacedSymbols]

    for (let attempt = 1; attempt <= MAX_REDLINE_RETRIES && parsed.needsRevision; attempt++) {
      redlineRetries = attempt
      const rejectionPrompt = buildRedlineRejectionPrompt({
        analysis: parsed.forbiddenAnalysis,
        nonce,
        attempt,
        maxRetries: MAX_REDLINE_RETRIES,
        format: 'tags',
      })
      const retry = await this.runTurn([{ type: 'text', text: rejectionPrompt }], signal)
      latencyMs += retry.latencyMs
      usage = addTokens(usage, retry.usage)
      parsed = parseInputRefineResponse(retry.rawText, { originalText: text, nonce, format: 'tags' })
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
      model: this.effectiveModel || this.requestedModel || 'agy-default',
    }
  }

  async translateOutput(req, onDelta) {
    const nonce = makeNonce()
    const taskPrompt = buildOutputTranslatePrompt({ ...req, nonce })
    const extractor = onDelta ? new StreamingTagExtractor(nonce) : null
    const { rawText, usage, latencyMs } = await this.runTask(taskPrompt, req, chunk => {
      if (!extractor) return
      const piece = extractor.push(chunk)
      if (piece) onDelta(piece)
    })
    let zh
    if (extractor) {
      const fin = extractor.finish()
      if (fin.tail) onDelta(fin.tail)
      zh = fin.full
    } else {
      zh = parseOutputTranslateResponse(rawText, { nonce })
    }
    this.conversation.deliveredText('assistant', req.englishText)
    return {
      zh,
      usage,
      latencyMs,
      model: this.effectiveModel || this.requestedModel || 'agy-default',
    }
  }

  async translateQuestions(req) {
    const nonce = makeNonce()
    const taskPrompt = buildQuestionsTranslatePrompt({ ...req, nonce })
    const { rawText, usage, latencyMs } = await this.runTask(taskPrompt, req)
    const items = parseQuestionsTranslateResponse(rawText, { nonce, questions: req.questions })
    return {
      items,
      usage,
      latencyMs,
      model: this.effectiveModel || this.requestedModel || 'agy-default',
    }
  }

  prime(req) {
    return this.runTask(null, req)
  }

  async translateBatch(req, onItem) {
    const nonce = makeNonce()
    const { rawText } = await this.runTask(buildOutputBatchPrompt(req.blocks, nonce), req, batchChunkHandler(nonce, onItem))
    const items = parseOutputBatchResponse(rawText, nonce)
    for (const block of req.blocks) {
      if (items.has(block.id)) this.conversation.deliveredText('assistant', block.englishText)
    }
    return { items }
  }

  cancel() {
    if (this.client && this.sessionId && this.inFlight) {
      this.client.cancelPendingServerRequests()
      this.client.notify('session/cancel', { sessionId: this.sessionId })
    }
  }

  getStatus() {
    return {
      backend: 'agy',
      model: this.effectiveModel || this.requestedModel || '(default)',
      effort: this.effectiveEffort || this.requestedEffort || 'inherit',
      ready: Boolean(this.client && !this.client.fatalError && this.sessionId),
      turns: this.turns,
      cacheHitPercent: null, // ACP reports raw counters without a common denominator.
      usage: { ...this.usageTotals },
      lastLatencyMs: this.lastLatencyMs,
      lastError: this.lastError ? `${this.lastError.kind}: ${this.lastError.message}` : null,
    }
  }

  async closeClientOnly() {
    const client = this.client
    this.client = null
    this.sessionId = null
    this.canCloseSession = false
    if (client) {
      try {
        await client.close(2500)
      } catch {}
    }
  }

  async close() {
    this.closed = true
    await this.closeClientOnly()
    if (this.sandboxDir) {
      try {
        fs.rmSync(this.sandboxDir, { recursive: true, force: true })
        if (this.socketLink) fs.unlinkSync(this.socketLink)
      } catch {}
      this.sandboxDir = null
    }
  }
}
