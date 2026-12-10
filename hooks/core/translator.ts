import type { Register, RenderInput, TurnStepChunk } from 'claude-code'
import {
  containsForbiddenChinese,
  extractUserRejectionFeedback,
  hashText,
  isLocalNonPromptCommand,
  parseRawPrefix,
} from './cjk'
import {
  createDaemonState,
  daemonCancel,
  daemonShutdown,
  daemonStatus,
} from './daemon-client'
import {
  assertZeroChineseOrThrow,
  contextExcerpt,
  PREVIEW_PANE_ID,
  refreshStatus,
  rememberOpening,
  runPreviewDialog,
  setDisplayMode,
  switchBackend,
  translateOutputBlock,
  translateStringsDeep,
  translateToStrictEnglish,
  TRANSLATOR_PANE_ID,
  updateTranslationStatus,
  type TranslatorCtx,
} from './engine'
import { BilingualStore, loadBilingualStore, saveBilingualStore } from './store'
import type {
  $,
  BackendName,
  ConfirmMode,
  DaemonStatus,
  DisplayMode,
  EnglishPolicy,
  InputKind,
  TranslatorOptions,
} from './types'
import {
  renderAskUserQuestion,
  renderAssistantMessage,
  renderPreviewPane,
  renderTranslatorPane,
  renderUserMessage,
} from './ui'

function setInputStatus($: $, ctx: TranslatorCtx, text?: string) {
  ctx.inputStatus = text
  updateTranslationStatus($, ctx)
}

function parseOptions(raw: Record<string, unknown> = {}): TranslatorOptions {
  const backend: BackendName = raw.backend === 'gemini-api' ? 'gemini-api' : 'agy'
  const displayMode: DisplayMode =
    raw.displayMode === 'zh-only' || raw.displayMode === 'pane' || raw.displayMode === 'off' ? raw.displayMode : 'bilingual'
  const confirmMode: ConfirmMode = raw.confirmMode === 'preview' ? 'preview' : 'auto'
  const englishPolicy: EnglishPolicy =
    raw.englishPolicy === 'minimal' || raw.englishPolicy === 'passthrough' ? raw.englishPolicy : 'polish'
  const agyEffort =
    raw.agyEffort === 'low' || raw.agyEffort === 'medium' || raw.agyEffort === 'high' || raw.agyEffort === 'xhigh'
      ? raw.agyEffort
      : 'inherit'
  return {
    backend,
    displayMode,
    confirmMode,
    englishPolicy,
    agyModel: typeof raw.agyModel === 'string' ? raw.agyModel : 'gemini-4-hydrogen-medium',
    agyEffort,
    agyPath: typeof raw.agyPath === 'string' && raw.agyPath.trim() ? raw.agyPath.trim() : 'agy',
    geminiApiKey: typeof raw.geminiApiKey === 'string' ? raw.geminiApiKey.trim() : '',
    geminiModel: typeof raw.geminiModel === 'string' && raw.geminiModel.trim() ? raw.geminiModel.trim() : 'gemini-2.5-flash',
    geminiBaseUrl:
      typeof raw.geminiBaseUrl === 'string' && raw.geminiBaseUrl.trim()
        ? raw.geminiBaseUrl.trim()
        : 'https://generativelanguage.googleapis.com',
  }
}

function formatStatusText(
  displayMode: DisplayMode,
  confirmMode: ConfirmMode,
  englishPolicy: EnglishPolicy,
  status: DaemonStatus,
): string {
  const lines = [
    'cc-gemini-translator status',
    `  Display mode: ${displayMode} · Prompt confirmation: ${confirmMode} · English policy: ${englishPolicy}`,
    `  Active backend: ${status.activeBackend} (configured default: ${status.configuredBackend})${status.failover ? ' · Automatically switched from AGY' : ''}`,
    `  Gemini API key: ${status.geminiApiConfigured ? 'Configured' : 'Not configured'}`,
    `  AGY: model=${status.agy.model} effort=${status.agy.effort ?? 'inherit'} ready=${status.agy.ready} turns=${status.agy.turns} cache=${status.agy.cacheHitPercent}% last=${status.agy.lastLatencyMs}ms`,
    `  Gemini API: model=${status.geminiApi.model} ready=${status.geminiApi.ready} turns=${status.geminiApi.turns} cache=${status.geminiApi.cacheHitPercent}% last=${status.geminiApi.lastLatencyMs}ms`,
  ]
  if (status.failover) lines.push(`  Failover reason: ${status.failover.reason}`)
  if (status.agy.lastError) lines.push(`  Last AGY error: ${status.agy.lastError}`)
  if (status.geminiApi.lastError) lines.push(`  Last Gemini API error: ${status.geminiApi.lastError}`)
  return lines.join('\n')
}

export const registerTranslator = (
  on: Parameters<Register>[0],
  rawOptions: Record<string, unknown>,
): void => {
  const options = parseOptions(rawOptions)
  const ctx: TranslatorCtx = {
    options,
    confirmMode: options.confirmMode,
    store: new BilingualStore(),
    liveBlockHashes: new Set(),
    displayMode: options.displayMode,
    activeBackend: options.backend,
    daemon: createDaemonState(options, {
      onFailover: info => {
        ctx.activeBackend = info.to
      },
    }),
    inFlightOutputs: new Map(),
    inFlightQuestions: new Set(),
    failoverNotifiedAt: 0,
  }

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'tr',
      aliases: ['translator'],
      description: 'Change the translation view or backend, or open the translation pane',
      argumentHint: '[bilingual|zh|pane|off|preview|auto|agy|api|status|reset]',
    })
    const id = await $.session.id().catch(() => '')
    if (id) await loadBilingualStore($, ctx.store, id)
    return next(e)
  })

  on('prompt.attachment', { type: 'sandbox_instructions' }, async ($, e, next) => {
    const home = await $.env.get('HOME').catch(() => undefined)
    const paths = [$.plugin.root, ...(home ? [`${home}/.gemini/antigravity-cli`] : [])]
    const normalize = (path: string) => path.replace(/^\/private(?=\/(?:tmp|var)\/)/, '').replace(/\/$/, '')
    const privatePaths = paths.map(normalize)
    // This attachment describes the sandbox to the model. The launcher still enforces the full path list.
    const text = e.text.replace(/^Filesystem: (.+)$/m, (line, json: string) => {
      try {
        return `Filesystem: ${JSON.stringify(JSON.parse(json), (_, value: unknown) =>
          Array.isArray(value) ? value.filter(entry => {
            if (typeof entry !== 'string') return true
            const path = normalize(entry)
            return !privatePaths.some(root => path === root || path.startsWith(`${root}/`))
          }) : value,
        )}`
      } catch {
        return line
      }
    })
    return next({ ...e, text })
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta) return next(e)
    if (e.origin.kind !== 'composer' && e.origin.kind !== 'bridge' && e.origin.kind !== 'sdk') return next(e)
    const rawText = e.text
    if (!rawText.trim()) return next(e)

    const { isRaw, body } = parseRawPrefix(rawText)
    if (isRaw) {
      if (containsForbiddenChinese(body)) {
        $.ui.toast('Prompt blocked. !raw cannot send Chinese text or fullwidth characters to Claude.', { timeoutMs: 5_000 })
        return { drop: 'Prompt blocked. Remove Chinese text and fullwidth characters, or remove !raw to translate automatically.' }
      }
      return body.trim() ? next({ ...e, text: body }) : { drop: 'Enter an English prompt to send.' }
    }

    const hasForbidden = containsForbiddenChinese(rawText)
    if (!hasForbidden && (ctx.displayMode === 'off' || ctx.options.englishPolicy === 'passthrough')) {
      return next(e)
    }

    setInputStatus($, ctx, hasForbidden ? 'Gemini is translating the prompt…' : 'Gemini is refining the English prompt…')
    const { store } = ctx
    try {
      const refined = await translateToStrictEnglish($, ctx, rawText, 'prompt')
      setInputStatus($, ctx)

      let finalText = refined.english
      if (ctx.confirmMode === 'preview' && (hasForbidden || refined.action !== 'unchanged')) {
        const decision = await runPreviewDialog($, ctx, rawText, refined)
        if (decision.action === 'cancel') {
          return { drop: 'Sending canceled. The original prompt was restored to the input box.' }
        }
        finalText = assertZeroChineseOrThrow(decision.text)
      }

      const hash = hashText(finalText)
      if (ctx.store !== store) return { drop: 'The session changed. Send the prompt again.' }
      if (finalText !== rawText) store.setInput({
        hash,
        rawInput: rawText,
        refinedEnglish: finalText,
        action: refined.action,
        notes: refined.notes,
        kind: 'prompt',
        backend: refined.backend,
        model: refined.model,
        ts: Date.now(),
      })
      void saveBilingualStore($, store)
      $.ui.invalidate('ui.render')
      return next({ ...e, text: finalText })
    } catch (err) {
      setInputStatus($, ctx)
      const msg = err instanceof Error ? err.message : String(err)
      if (hasForbidden) {
        $.ui.toast(`Prompt blocked. ${msg}`, { timeoutMs: 7_000 })
        return { drop: `Chinese text and fullwidth characters cannot be sent to Claude. ${msg}` }
      }
      $.ui.toast(`English refinement failed. The original English prompt was sent. ${msg}`, { timeoutMs: 5_000 })
      return next(e)
    }
  }).catch(($, e, next) => {
    setInputStatus($, ctx)
    if (next.called) return next(e)
    if (containsForbiddenChinese(e.text)) {
      const reason = next.error?.message || next.error?.kind || 'hook error'
      $.ui.toast(`Prompt blocked because the translation hook failed. ${reason}`, { timeoutMs: 7_000 })
      return { drop: `The translation hook failed. Chinese text and fullwidth characters cannot be sent to Claude. ${reason}` }
    }
    return next(e)
  })

  on('session.compact', async ($, e, next) => {
    if (e.agentId) return next(e)

    let nextEvent = e
    if (e.instructions && (containsForbiddenChinese(e.instructions) || ctx.options.englishPolicy !== 'passthrough')) {
      const hasForbidden = containsForbiddenChinese(e.instructions)
      setInputStatus($, ctx, 'Gemini is translating /compact instructions…')
      try {
        const refined = await translateToStrictEnglish($, ctx, e.instructions, 'compact')
        nextEvent = { ...e, instructions: refined.english }
      } catch (err) {
        if (hasForbidden) {
          const msg = err instanceof Error ? err.message : String(err)
          $.ui.toast(`/compact blocked. ${msg}`, { timeoutMs: 7_000 })
          return { skip: `/compact blocked because instruction translation failed. ${msg}` }
        }
      } finally {
        setInputStatus($, ctx)
      }
    }

    const result = await next(nextEvent)
    if (e.trigger !== 'precompute' && !result.skip && Array.isArray(result.messages)) {
      const summary = result.messages[0]?.text
      if (summary?.trim()) {
        const store = ctx.store
        rememberOpening(store, e.messages)
        store.summary = contextExcerpt(summary, 2_000)
        store.dirty = true
        void saveBilingualStore($, store)
      }
    }
    return result
  }).catch(($, e, next) => {
    setInputStatus($, ctx)
    if (next.called) return next(e)
    if (e.instructions && containsForbiddenChinese(e.instructions)) {
      return { skip: `/compact blocked because the translation hook failed. ${next.error?.message || next.error?.kind || 'error'}` }
    }
    return next(e)
  })

  on('command.run', async ($, e, next) => {
    if (e.command === 'tr' || e.command === 'translator') {
      const arg = e.args.trim().toLowerCase()
      if (!arg) {
        const opened = await $.ui.open({ id: TRANSLATOR_PANE_ID, title: 'Translator', focus: true })
        void refreshStatus($, ctx)
        if (!opened.isPlaced) {
          $.ui.toast(`The translation pane could not open (${opened.reason}). You can use /tr bilingual, /tr zh, or /tr status.`, { timeoutMs: 6_000 })
        }
        return {}
      }
      if (arg === 'bilingual' || arg === 'zh' || arg === 'zh-only' || arg === 'pane' || arg === 'off') {
        const mode: DisplayMode = arg === 'zh' ? 'zh-only' : arg
        setDisplayMode($, ctx, mode)
        return {}
      }
      if (arg === 'preview' || arg === 'auto') {
        ctx.confirmMode = arg
        $.ui.toast(`Prompt confirmation set to ${arg}.`, { timeoutMs: 2_500 })
        return {}
      }
      if (arg === 'agy' || arg === 'api' || arg === 'gemini-api') {
        const target: BackendName = arg === 'agy' ? 'agy' : 'gemini-api'
        await switchBackend($, ctx, target)
        return {}
      }
      if (arg === 'reset' || arg === 'resync') {
        ctx.store.opening = []
        ctx.store.summary = undefined
        ctx.store.dirty = true
        void saveBilingualStore($, ctx.store)
        $.ui.toast('The next translation will rebuild context from the current session.', { timeoutMs: 3_000 })
        return {}
      }
      if (arg === 'status') {
        try {
          ctx.cachedStatus = await daemonStatus($, ctx.daemon)
          $.ui.toast(formatStatusText(ctx.displayMode, ctx.confirmMode, ctx.options.englishPolicy, ctx.cachedStatus), { timeoutMs: 12_000 })
        } catch (err) {
          $.ui.toast(`Could not read the translation daemon status. ${err instanceof Error ? err.message : String(err)}`, { timeoutMs: 6_000 })
        }
        return {}
      }
      $.ui.toast('Usage: /tr [bilingual|zh|pane|off|preview|auto|agy|api|status|reset]', { timeoutMs: 6_000 })
      return {}
    }

    if (!isLocalNonPromptCommand(e.command) && e.args.trim() && containsForbiddenChinese(e.args)) {
      setInputStatus($, ctx, `Gemini is translating /${e.command} arguments…`)
      try {
        const refined = await translateToStrictEnglish($, ctx, e.args, 'command')
        setInputStatus($, ctx)
        return next({ ...e, args: refined.english })
      } catch (err) {
        setInputStatus($, ctx)
        const msg = err instanceof Error ? err.message : String(err)
        $.ui.toast(`/${e.command} blocked. ${msg}`, { timeoutMs: 7_000 })
        return {}
      }
    }

    return next(e)
  }).catch(($, e, next) => {
    setInputStatus($, ctx)
    if (next.called) return next(e)
    if (e.command === 'tr' || e.command === 'translator' ||
        (!isLocalNonPromptCommand(e.command) && containsForbiddenChinese(e.args))) {
      $.ui.toast(`/${e.command} could not run. ${next.error?.message || next.error?.kind || 'Unknown error.'}`, { timeoutMs: 7_000 })
      return {}
    }
    return next(e)
  })

  on('session.load', async ($, e, next) => {
    const loaded = await next(e)
    if (!loaded.id) return loaded

    const old = ctx.store
    const store = new BilingualStore()
    ctx.store = store
    ctx.inFlightOutputs = new Map()
    ctx.inFlightQuestions = new Set()
    ctx.liveBlockHashes = new Set()
    setInputStatus($, ctx)
    await Promise.all([daemonCancel($, ctx.daemon), saveBilingualStore($, old)])
    if (loaded.id === old.sessionId && !e.id && e.messages?.length === 0) {
      store.sessionId = loaded.id
    } else {
      await loadBilingualStore($, store, loaded.id)
      if (e.messages?.length && loaded.id === old.sessionId) {
        const rows = await $.session.messages().catch(() => undefined)
        if (Array.isArray(rows)) {
          store.pruneToMessages(rows)
          if (!store.summary) store.opening = []
          void saveBilingualStore($, store)
        }
      }
    }
    $.ui.invalidate('ui.render')
    return loaded
  })

  on('tool.call', { tool: ['AskUserQuestion', 'ExitPlanMode'] }, async ($, e, next) => {
    const res = await next(e)
    const kind: InputKind = e.tool === 'ExitPlanMode' ? 'rejection' : 'answer'
    if ('deny' in res && typeof res.deny === 'string' && containsForbiddenChinese(res.deny)) {
      try {
        const refined = await translateToStrictEnglish($, ctx, res.deny, 'rejection')
        return { deny: refined.english }
      } catch (err) {
        $.ui.toast(`User feedback was withheld because translation failed. ${err instanceof Error ? err.message : String(err)}`, { timeoutMs: 6_000 })
        return { deny: 'The user declined this action. Ask for clarification before proceeding.' }
      }
    }
    if ('result' in res && res.result !== undefined) {
      const serialized = JSON.stringify(res.result)
      if (containsForbiddenChinese(serialized)) {
        try {
          const translated = await translateStringsDeep($, ctx, res.result, kind)
          if (containsForbiddenChinese(JSON.stringify(translated))) {
            return { deny: 'The user response could not be processed cleanly. Please ask the user again.' }
          }
          return { ...res, result: translated as never }
        } catch (err) {
          $.ui.toast(`The answer was withheld because translation failed. ${err instanceof Error ? err.message : String(err)}`, { timeoutMs: 6_000 })
          return { deny: 'The user response could not be processed cleanly. Please ask the user again.' }
        }
      }
    }
    return res
  }).catch(($, e, next) => {
    if (!next.called) return next(e)
    return { deny: 'The user response could not be processed cleanly. Please ask the user again.' }
  })

  on('session.append', { door: 'tool-result' }, async ($, e, next) => {
    if (e.agentId) return next(e)
    const blocks = e.message.content
    if (!Array.isArray(blocks) || blocks.length === 0) return next(e)

    let changed = false
    const updatedBlocks = []
    for (const block of blocks) {
      const rec = block as { type?: string; is_error?: boolean; content?: unknown }
      if (rec?.type === 'tool_result' && rec.is_error === true && typeof rec.content === 'string') {
        const extracted = extractUserRejectionFeedback(rec.content)
        if (extracted) {
          try {
            const refined = await translateToStrictEnglish($, ctx, extracted.feedback, 'rejection')
            updatedBlocks.push({ ...rec, content: `${extracted.prefix}${refined.english}` })
            changed = true
            continue
          } catch {
            updatedBlocks.push({ ...rec, content: `${extracted.prefix}The user declined this tool action.` })
            changed = true
            continue
          }
        }
      }
      updatedBlocks.push(block)
    }

    if (!changed) return next(e)
    return next({ ...e, message: { ...e.message, content: updatedBlocks as never } })
  }).catch(($, e, next) => {
    if (next.called) return next(e)
    const blocks = e.message.content
    if (!Array.isArray(blocks)) return next(e)
    const sanitized = blocks.map(block => {
      const rec = block as { type?: string; is_error?: boolean; content?: unknown }
      if (rec?.type === 'tool_result' && rec.is_error === true && typeof rec.content === 'string') {
        const extracted = extractUserRejectionFeedback(rec.content)
        if (extracted) return { ...rec, content: `${extracted.prefix}The user declined this tool action.` }
      }
      return block
    })
    return next({ ...e, message: { ...e.message, content: sanitized as never } })
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId) return yield* next(e)

    if (ctx.displayMode === 'off') return yield* next(e)
    const { store, liveBlockHashes } = ctx
    const textBuffers = new Map<number, string>()

    const finishBlock = (idx: number) => {
      const text = textBuffers.get(idx)
      textBuffers.delete(idx)
      if (!text?.trim() || ctx.store !== store || ctx.displayMode === 'off') return
      const hash = hashText(text)
      liveBlockHashes.add(hash)
      if (liveBlockHashes.size > 400) liveBlockHashes.delete(liveBlockHashes.values().next().value!)
      if (ctx.knownFullscreen !== false || ctx.displayMode === 'pane') {
        void translateOutputBlock($, ctx, text, { classicSync: false })
      }
    }

    const gen = next(e)
    let current = await gen.next()
    while (!current.done) {
      const chunk = current.value as TurnStepChunk
      if (chunk.kind === 'text') {
        for (const prevIdx of textBuffers.keys()) {
          if (prevIdx !== chunk.index) finishBlock(prevIdx)
        }
        textBuffers.set(chunk.index, (textBuffers.get(chunk.index) ?? '') + chunk.text)
      } else if (chunk.kind === 'tool' || chunk.kind === 'stop') {
        for (const idx of textBuffers.keys()) finishBlock(idx)
      }
      yield chunk
      current = await gen.next()
    }

    for (const idx of textBuffers.keys()) finishBlock(idx)
    return current.value
  })

  on('turn.complete', async ($, e, next) => {
    if (!e.agentId) {
      void saveBilingualStore($, ctx.store)
    }
    return next(e)
  })

  on('session.stop', async ($, e, next) => {
    ctx.inputStatus = undefined
    $.ui.status(undefined)
    void daemonCancel($, ctx.daemon)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    await saveBilingualStore($, ctx.store)
    await daemonShutdown($, ctx.daemon, typeof next.budget === 'number' ? next.budget : 1_000).catch(() => undefined)
    return next(e)
  })

  on('ui.render', { component: 'UserMessage' }, ($, e, next) =>
    renderUserMessage($, ctx, e as RenderInput<'UserMessage'>, next as never) as never,
  )

  on('ui.render', { component: 'AssistantMessage' }, ($, e, next) =>
    renderAssistantMessage($, ctx, e as RenderInput<'AssistantMessage'>, next as never) as never,
  )

  on('ui.render', { component: 'AskUserQuestion' }, ($, e, next) =>
    renderAskUserQuestion($, ctx, e as RenderInput<'AskUserQuestion'>, next as never) as never,
  )

  on('ui.render', { component: 'Pane' }, ($, e, next) => {
    if (e.requestId === TRANSLATOR_PANE_ID) {
      return renderTranslatorPane($, ctx, e as RenderInput<'Pane'>) as never
    }
    if (e.requestId === PREVIEW_PANE_ID) {
      return renderPreviewPane($, ctx, e as RenderInput<'Pane'>) as never
    }
    return next(e)
  })
}
