import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AcpClient, assertCompliantAgyModel, buildTranslatorAgyArgs } from './acp-client.mjs'
import { classifyError } from './errors.mjs'
import {
  buildDeltaEnvelope,
  buildInputRefinePrompt,
  buildOutputTranslatePrompt,
  buildQuestionsTranslatePrompt,
  buildRedlineRejectionPrompt,
  buildSeedEnvelope,
  MAX_REDLINE_RETRIES,
  parseInputRefineResponse,
  parseOutputTranslateResponse,
  parseQuestionsTranslateResponse,
  StreamingTagExtractor,
  TRANSLATOR_SYSTEM_PROMPT,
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
    inputTokens: input + cachedRead,
    cachedReadTokens: cachedRead,
    cachedWriteTokens: cachedWrite,
    outputTokens: output,
  }
}

function denyPermissionResponse(options = []) {
  const reject = options.find(
    o => o?.kind === 'reject_once' || o?.kind === 'reject_always' || /reject|deny/i.test(String(o?.optionId ?? o?.name ?? '')),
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
    this.sandboxDir = null
    this.client = null
    this.sessionId = null
    this.initialized = false
    this.sessionSeeded = false
    this.pendingSeed = null
    this.activeChunkHandler = null
    this.turns = 0
    this.lastError = null
    this.usageTotals = { inputTokens: 0, cachedReadTokens: 0, outputTokens: 0 }
    this.lastLatencyMs = 0
    this.inFlight = false
    this.closed = false
  }

  updateConfig(config = {}) {
    const nextModel = config.agyModel !== undefined ? assertCompliantAgyModel(config.agyModel) : this.requestedModel
    const modelChanged = config.agyModel !== undefined && nextModel !== this.requestedModel
    const effortChanged = config.agyEffort !== undefined && config.agyEffort !== this.requestedEffort
    const pathChanged = config.agyPath !== undefined && config.agyPath !== this.agyPath
    if (config.agyPath !== undefined) this.agyPath = config.agyPath || 'agy'
    if (config.agyModel !== undefined) this.requestedModel = nextModel
    if (config.agyEffort !== undefined) this.requestedEffort = config.agyEffort || 'inherit'
    if (pathChanged && this.client) {
      void this.closeClientOnly()
    } else if ((modelChanged || effortChanged) && this.client && this.sessionId) {
      this.sessionId = null
      this.sessionSeeded = false
    }
  }

  ensureSandboxDir() {
    if (this.sandboxDir && fs.existsSync(this.sandboxDir)) return this.sandboxDir
    this.sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-tr-agy-'))
    fs.chmodSync(this.sandboxDir, 0o700)
    return this.sandboxDir
  }

  async ensureClient() {
    if (this.closed) throw new Error('agy backend is closed')
    if (this.client && !this.client.fatalError && !this.client.closed) return this.client

    await this.closeClientOnly()
    const cwd = this.ensureSandboxDir()
    const args = buildTranslatorAgyArgs()
    this.client = new AcpClient(this.agyPath, args, cwd, {
      onNotification: (method, params) => {
        if (method !== 'session/update') return
        if (this.sessionId && params?.sessionId && params.sessionId !== this.sessionId) return
        const update = params?.update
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
        return { error: { code: -32601, message: `cc-gemini-translator does not handle ${method}` } }
      },
    })

    try {
      await this.client.request(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: 'cc-gemini-translator', version: '0.1.0' },
        },
        30_000,
      )
      this.initialized = true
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
    const modelOption = findConfigOption(configOptions, 'model')
    const currentBaseModel = modelOption?.currentValue
    let effectiveModel = currentModelId ?? currentBaseModel ?? null
    let effectiveEffort = findConfigOption(configOptions, 'thought_level')?.currentValue ?? null
    let usedCompoundModel = false

    const requestedModel = assertCompliantAgyModel(this.requestedModel || 'gemini-4-hydrogen-medium')
    if (requestedModel) {
      const availableModels = openRes?.models?.availableModels
      const compound = Array.isArray(availableModels) && availableModels.some(m => m?.modelId === requestedModel)
      const currentModel = compound ? currentModelId : currentBaseModel ?? currentModelId
      const compoundEffort = compound ? COMPOUND_EFFORT_RE.exec(requestedModel)?.[1]?.toLowerCase() : undefined
      if (requestedModel === currentModel && (!compoundEffort || !effectiveEffort || compoundEffort === effectiveEffort)) {
        usedCompoundModel = compound
        effectiveModel = requestedModel
        effectiveEffort = compoundEffort ?? effectiveEffort
      } else {
        try {
          const res = compound
            ? await client.request('session/set_model', { sessionId, modelId: requestedModel }, 15_000)
            : await client.request(
                'session/set_config_option',
                { sessionId, configId: modelOption?.id ?? 'model', value: requestedModel },
                15_000,
              )
          usedCompoundModel = compound
          if (Array.isArray(res?.configOptions)) configOptions = res.configOptions
          effectiveModel = usedCompoundModel
            ? requestedModel
            : findConfigOption(res?.configOptions, 'model')?.currentValue ?? requestedModel
          effectiveEffort = findConfigOption(res?.configOptions, 'thought_level')?.currentValue ?? compoundEffort ?? null
        } catch (err) {
          const classified = classifyError(err, client.stderr, 'agy')
          if (classified.halt) throw Object.assign(new Error(classified.message), { classified, cause: err })
          // Non-fatal: continue with AGY's default model if requested slug isn't listed.
        }
      }
    }

    const explicitEffort = this.requestedEffort && this.requestedEffort !== 'inherit' ? this.requestedEffort : undefined
    const thoughtOpt = findConfigOption(configOptions, 'thought_level')
    if (explicitEffort && explicitEffort !== effectiveEffort) {
      try {
        const res = await client.request(
          'session/set_config_option',
          { sessionId, configId: thoughtOpt?.id ?? 'thought_level', value: explicitEffort },
          15_000,
        )
        if (Array.isArray(res?.configOptions)) configOptions = res.configOptions
        effectiveEffort = findConfigOption(res?.configOptions, 'thought_level')?.currentValue ?? explicitEffort
      } catch (err) {
        const classified = classifyError(err, client.stderr, 'agy')
        if (classified.halt) throw Object.assign(new Error(classified.message), { classified, cause: err })
      }
    }

    // Best-effort switch to plan mode (permission refusal already blocks all tool execution).
    const modeOpt = findConfigOption(configOptions, 'mode')
    if (modeOpt?.currentValue !== 'plan') {
      try {
        await client.request('session/set_config_option', { sessionId, configId: modeOpt?.id ?? 'mode', value: 'plan' }, 10_000)
      } catch {
        try {
          await client.request('session/set_mode', { sessionId, modeId: 'plan' }, 10_000)
        } catch {
          // Non-fatal: permission denial + empty sandbox dir enforce isolation regardless.
        }
      }
    }

    if (effectiveModel) assertCompliantAgyModel(effectiveModel)
    this.effectiveModel = effectiveModel
    this.effectiveEffort = effectiveEffort
  }

  async ensureSession() {
    const client = await this.ensureClient()
    if (this.sessionId) return { client, sessionId: this.sessionId }
    const cwd = this.ensureSandboxDir()
    try {
      const openRes = await client.request('session/new', { cwd, mcpServers: [] }, 45_000)
      if (!openRes?.sessionId) throw new Error('agy acp session/new returned no sessionId')
      this.sessionId = openRes.sessionId
      this.sessionSeeded = false
      await this.applySessionConfig(client, this.sessionId, openRes)
      return { client, sessionId: this.sessionId }
    } catch (err) {
      const classified = err?.classified ?? classifyError(err, client.stderr, 'agy')
      this.lastError = classified
      if (classified.halt) throw Object.assign(new Error(classified.message), { classified, cause: err })
      await this.closeClientOnly()
      throw Object.assign(new Error(classified.message), { classified, cause: err })
    }
  }

  async ensureReady() {
    await this.ensureSession()
  }

  async resetContext(seed) {
    this.pendingSeed = seed ?? { reason: 'reset', entries: [] }
    this.sessionSeeded = false
    if (this.client && !this.client.fatalError && !this.client.closed) {
      // Opening a fresh ACP session inside the warm process is fast and clears prior history completely.
      this.sessionId = null
      await this.ensureSession()
    } else {
      this.sessionId = null
    }
  }

  buildPromptBlocks({ taskPrompt, syncDelta, resetSeed }) {
    const parts = []
    if (!this.sessionSeeded) {
      parts.push(TRANSLATOR_SYSTEM_PROMPT)
      const seed = resetSeed ?? this.pendingSeed
      if (seed) parts.push(buildSeedEnvelope(seed))
      this.pendingSeed = null
    } else if (syncDelta) {
      const deltaBlock = buildDeltaEnvelope(syncDelta)
      if (deltaBlock) parts.push(deltaBlock)
    }
    parts.push(taskPrompt)
    return [{ type: 'text', text: parts.join('\n\n') }]
  }

  async runTurn(promptBlocks, onRawChunk) {
    const { client, sessionId } = await this.ensureSession()
    const startedAt = performance.now()
    let rawText = ''
    this.inFlight = true
    this.activeChunkHandler = chunk => {
      rawText += chunk
      onRawChunk?.(chunk)
    }
    try {
      const promptRes = await client.request('session/prompt', { sessionId, prompt: promptBlocks }, MAX_PROMPT_TIMEOUT_MS)
      client.cancelPendingServerRequests()
      this.sessionSeeded = true
      this.turns++
      this.lastLatencyMs = Math.round(performance.now() - startedAt)
      this.lastError = null
      const usage = mapAcpUsage(promptRes?.usage)
      if (usage) {
        this.usageTotals.inputTokens += usage.inputTokens
        this.usageTotals.cachedReadTokens += usage.cachedReadTokens
        this.usageTotals.outputTokens += usage.outputTokens
      }
      if (promptRes?.stopReason === 'cancelled') {
        throw Object.assign(new Error('agy translation cancelled'), {
          classified: { kind: 'cancelled', halt: false, message: 'agy translation cancelled' },
        })
      }
      if (promptRes?.stopReason === 'refusal') {
        throw new Error('agy refused translation request')
      }
      return { rawText, usage, latencyMs: this.lastLatencyMs }
    } catch (err) {
      const classified = err?.classified ?? classifyError(err, client?.stderr, 'agy')
      this.lastError = classified
      if (client?.fatalError) {
        this.sessionId = null
        this.sessionSeeded = false
      }
      throw Object.assign(new Error(classified.message), { classified, cause: err })
    } finally {
      this.inFlight = false
      this.activeChunkHandler = null
    }
  }

  async translateInput({ text, kind = 'prompt', englishPolicy = 'polish', syncDelta, resetSeed }) {
    if (resetSeed) await this.resetContext(resetSeed)
    const taskPrompt = buildInputRefinePrompt({ text, kind, englishPolicy, format: 'tags' })
    const blocks = this.buildPromptBlocks({ taskPrompt, syncDelta, resetSeed })
    let { rawText, usage, latencyMs } = await this.runTurn(blocks)
    let parsed = parseInputRefineResponse(rawText, { originalText: text, format: 'tags' })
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
        format: 'tags',
      })
      const retry = await this.runTurn([{ type: 'text', text: rejectionPrompt }])
      latencyMs += retry.latencyMs
      if (retry.usage) usage = retry.usage
      parsed = parseInputRefineResponse(retry.rawText, { originalText: text, format: 'tags' })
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
      model: this.effectiveModel || this.requestedModel || 'agy-default',
    }
  }

  async translateOutput({ englishText, isSummary = false, syncDelta, resetSeed }, onDelta) {
    if (resetSeed) await this.resetContext(resetSeed)
    const taskPrompt = buildOutputTranslatePrompt({ englishText, isSummary, format: 'tags' })
    const blocks = this.buildPromptBlocks({ taskPrompt, syncDelta, resetSeed })
    const extractor = onDelta ? new StreamingTagExtractor() : null
    const { rawText, usage, latencyMs } = await this.runTurn(blocks, chunk => {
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
      zh = parseOutputTranslateResponse(rawText, { format: 'tags' })
    }
    return {
      zh,
      usage,
      latencyMs,
      model: this.effectiveModel || this.requestedModel || 'agy-default',
    }
  }

  async translateQuestions({ questions, syncDelta, resetSeed }) {
    if (resetSeed) await this.resetContext(resetSeed)
    const taskPrompt = buildQuestionsTranslatePrompt({ questions, format: 'tags' })
    const blocks = this.buildPromptBlocks({ taskPrompt, syncDelta, resetSeed })
    const { rawText, usage, latencyMs } = await this.runTurn(blocks)
    const items = parseQuestionsTranslateResponse(rawText, { format: 'tags' })
    return {
      items,
      usage,
      latencyMs,
      model: this.effectiveModel || this.requestedModel || 'agy-default',
    }
  }

  cancel() {
    if (this.client && this.sessionId && this.inFlight) {
      this.client.cancelPendingServerRequests()
      this.client.notify('session/cancel', { sessionId: this.sessionId })
    }
  }

  getStatus() {
    const cacheRatio =
      this.usageTotals.inputTokens > 0
        ? Math.round((this.usageTotals.cachedReadTokens / this.usageTotals.inputTokens) * 100)
        : 0
    return {
      backend: 'agy',
      model: this.effectiveModel || this.requestedModel || '(default)',
      effort: this.effectiveEffort || this.requestedEffort || 'inherit',
      ready: Boolean(this.client && !this.client.fatalError && this.sessionId),
      turns: this.turns,
      cacheHitPercent: cacheRatio,
      usage: { ...this.usageTotals },
      lastLatencyMs: this.lastLatencyMs,
      lastError: this.lastError ? `${this.lastError.kind}: ${this.lastError.message}` : null,
    }
  }

  async closeClientOnly() {
    const client = this.client
    this.client = null
    this.sessionId = null
    this.initialized = false
    this.sessionSeeded = false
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
      } catch {}
      this.sandboxDir = null
    }
  }
}
