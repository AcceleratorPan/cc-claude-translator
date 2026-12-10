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
  daemonCloseConversation,
  daemonPrime,
  daemonShutdown,
} from './daemon-client'
import {
  assertZeroChineseOrThrow,
  beginConversation,
  contextExcerpt,
  conversationRequest,
  forceStopOutputs,
  notifyFailover,
  PREVIEW_PANE_ID,
  rememberOpening,
  runPreviewDialog,
  StaleError,
  translateOutputBlock,
  translateRounds,
  translateStringsDeep,
  translateToStrictEnglish,
  updateTranslationStatus,
  type TranslatorCtx,
} from './engine'
import { BilingualStore, saveBilingualStore } from './store'
import type {
  $,
  BackendName,
  ConfirmMode,
  DisplayMode,
  EnglishPolicy,
  InputKind,
  TranslatorOptions,
} from './types'
import {
  localizeQuestions,
  questionKey,
  renderAskUserQuestion,
  renderAssistantMessage,
  renderPreviewPane,
  renderUserMessage,
} from './ui'

let commandRegistered = false

function setInputStatus($: $, ctx: TranslatorCtx, text?: string) {
  ctx.inputStatus = text
  updateTranslationStatus($, ctx)
}

function trackLiveBlock(ctx: TranslatorCtx, text: string) {
  const hash = hashText(text)
  ctx.liveBlockHashes.add(hash)
  if (ctx.liveBlockHashes.size > 400) ctx.liveBlockHashes.delete(ctx.liveBlockHashes.values().next().value!)
  return hash
}

function parseOptions(raw: Record<string, unknown> = {}): TranslatorOptions {
  const backend: BackendName = raw.backend === 'gemini-api' ? 'gemini-api' : 'agy'
  const displayMode: DisplayMode =
    raw.displayMode === 'zh-only' ? raw.displayMode : 'bilingual'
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
    conversationId: '',
    generation: 0,
    outputEpoch: 0,
    autoTranslate: false,
    submitChain: Promise.resolve(),
    daemon: createDaemonState(options),
    inFlightOutputs: new Map(),
    inFlightQuestions: new Set(),
    failoverNotifiedAt: 0,
  }

  on('session.start', async ($, e, next) => {
    if (!commandRegistered) {
      commandRegistered = true
      await $.command.register({
        name: 'tr',
        description: 'Translate Claude output to Chinese',
        argumentHint: '[on|off|all|N]',
        immediate: true,
      }).catch(() => { commandRegistered = false })
    }
    const id = await $.session.id().catch(() => '')
    if (id) await beginConversation($, ctx, id, { restore: true })
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta) return next(e)
    if (e.origin.kind !== 'composer' && e.origin.kind !== 'bridge' && e.origin.kind !== 'sdk') return next(e)
    const gen = ctx.generation
    const run = ctx.submitChain.then(async () => {
      if (gen !== ctx.generation) return { drop: 'The session changed. Send the prompt again.' }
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
      if (!hasForbidden && ctx.options.englishPolicy === 'passthrough') {
        return next(e)
      }

      setInputStatus($, ctx, hasForbidden ? 'Gemini is translating the prompt…' : 'Gemini is refining the English prompt…')
      const { store } = ctx
      try {
        const timer = new AbortController()
        const refined = await Promise.race([
          translateToStrictEnglish($, ctx, rawText, 'prompt'),
          $.clock.sleep(95_000, { signal: timer.signal }).then(() => { throw new Error('Input translation timed out') }),
        ]).finally(() => timer.abort())
        if (gen !== ctx.generation) throw new StaleError()
        setInputStatus($, ctx)

        let finalText = refined.english
        if (ctx.confirmMode === 'preview' && (hasForbidden || refined.action !== 'unchanged')) {
          const decision = await runPreviewDialog($, ctx, rawText, refined)
          if (gen !== ctx.generation) throw new StaleError()
          if (decision.action === 'cancel') {
            return { drop: 'Sending canceled. The original prompt was restored to the input box.' }
          }
          finalText = assertZeroChineseOrThrow(decision.text)
        }

        const hash = hashText(finalText)
        if (gen !== ctx.generation) throw new StaleError()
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
        if (err instanceof StaleError || gen !== ctx.generation) return { drop: 'The session changed. Send the prompt again.' }
        setInputStatus($, ctx)
        const msg = err instanceof Error ? err.message : String(err)
        if (hasForbidden) {
          $.ui.toast(`Prompt blocked. ${msg}`, { timeoutMs: 7_000 })
          return { drop: `Chinese text and fullwidth characters cannot be sent to Claude. ${msg}` }
        }
        $.ui.toast(`English refinement failed. The original English prompt was sent. ${msg}`, { timeoutMs: 5_000 })
        return next(e)
      }
    })
    ctx.submitChain = run.catch(() => undefined)
    return run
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

    const { generation, store } = ctx
    let nextEvent = e
    if (e.instructions && (containsForbiddenChinese(e.instructions) || ctx.options.englishPolicy !== 'passthrough')) {
      const hasForbidden = containsForbiddenChinese(e.instructions)
      setInputStatus($, ctx, 'Gemini is translating /compact instructions…')
      try {
        const refined = await translateToStrictEnglish($, ctx, e.instructions, 'compact')
        nextEvent = { ...e, instructions: refined.english }
      } catch (err) {
        if (err instanceof StaleError) return { skip: err.message }
        if (hasForbidden) {
          const msg = err instanceof Error ? err.message : String(err)
          $.ui.toast(`/compact blocked. ${msg}`, { timeoutMs: 7_000 })
          return { skip: `/compact blocked because instruction translation failed. ${msg}` }
        }
      } finally {
        if (generation === ctx.generation) setInputStatus($, ctx)
      }
    }

    const result = await next(nextEvent)
    if (generation === ctx.generation && e.trigger !== 'precompute' && !result.skip && Array.isArray(result.messages)) {
      const summary = result.messages[0]?.text
      if (summary?.trim()) {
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
    if (e.command === 'tr') {
      const arg = e.args.trim().toLowerCase()
      const displayOnly = { isTextDisplayOnly: true as const }
      if (arg === 'on') {
        if (ctx.autoTranslate) {
          $.ui.toast('Auto translation is already on.', { timeoutMs: 3_000 })
        } else {
          forceStopOutputs(ctx)
          ctx.autoTranslate = true
          const epoch = ctx.outputEpoch
          void conversationRequest($, ctx).then(async request => {
            if (epoch !== ctx.outputEpoch) return
            const result = await daemonPrime($, ctx.daemon, request)
            if (epoch === ctx.outputEpoch) notifyFailover($, ctx, result.failover)
          }).catch(() => undefined)
          updateTranslationStatus($, ctx)
          $.ui.invalidate('ui.render')
          $.ui.toast('Auto translation on.', { timeoutMs: 3_000 })
        }
      } else if (arg === 'off') {
        if (!ctx.autoTranslate) {
          $.ui.toast('Auto translation is already off.', { timeoutMs: 3_000 })
        } else {
          forceStopOutputs(ctx)
          void daemonCancel($, ctx.daemon, 'output')
          updateTranslationStatus($, ctx)
          $.ui.invalidate('ui.render')
          $.ui.toast('Auto translation off.', { timeoutMs: 3_000 })
        }
      } else if (!arg || arg === 'all' || (/^\d{1,3}$/.test(arg) && Number(arg) >= 1)) {
        if (ctx.autoTranslate) $.ui.toast('Auto translation is on.', { timeoutMs: 3_000 })
        else {
          const text = await translateRounds($, ctx, arg === 'all' ? arg : Number(arg || 1))
          if (text) return { ...displayOnly, text }
        }
      } else {
        $.ui.toast('Usage: /tr [on|off|all|N]', { timeoutMs: 6_000 })
      }
      return displayOnly
    }

    if (e.command !== 'compact' && !isLocalNonPromptCommand(e.command) && e.args.trim() && containsForbiddenChinese(e.args)) {
      setInputStatus($, ctx, `Gemini is translating /${e.command} arguments…`)
      try {
        const refined = await translateToStrictEnglish($, ctx, e.args, 'command')
        setInputStatus($, ctx)
        return next({ ...e, args: refined.english })
      } catch (err) {
        setInputStatus($, ctx)
        const msg = err instanceof Error ? err.message : String(err)
        return { text: `/${e.command} blocked: ${msg}`, isTextDisplayOnly: true }
      }
    }

    return next(e)
  }).catch(($, e, next) => {
    const reason = next.error?.message || next.error?.kind || 'Unknown error.'
    if (e.command === 'tr') {
      $.ui.toast(`/tr could not run. ${reason}`, { timeoutMs: 7_000 })
      return { isTextDisplayOnly: true }
    }
    setInputStatus($, ctx)
    if (next.called) return next(e)
    if (e.command !== 'compact' && !isLocalNonPromptCommand(e.command) && containsForbiddenChinese(e.args)) {
      return { text: `/${e.command} blocked: ${reason}`, isTextDisplayOnly: true }
    }
    return next(e)
  })

  on('session.load', async ($, e, next) => {
    const loaded = await next(e)
    if (!loaded.id) return loaded

    const sameSession = loaded.id === ctx.store.sessionId
    const clearing = !e.id && e.messages?.length === 0
    await beginConversation($, ctx, loaded.id, { restore: !clearing })
    if (sameSession && !clearing && e.messages?.length) {
      const { store } = ctx
      const rows = await $.session.messages().catch(() => undefined)
      if (Array.isArray(rows) && ctx.store === store) {
        store.pruneToMessages(rows)
        if (!store.summary) store.opening = []
        void saveBilingualStore($, store)
        $.ui.invalidate('ui.render')
      }
    }
    return loaded
  })

  on('tool.call', { tool: ['AskUserQuestion', 'ExitPlanMode'] }, async ($, e, next) => {
    const { generation, store } = ctx
    const questions = e.tool === 'AskUserQuestion' ? e.questions : undefined
    const originals = new Map<string, string>()
    if (questions?.length) {
      const record = store.questions.get(questionKey(questions))
      if (record?.status === 'done') {
        const localized = localizeQuestions(questions, record, true)
        const plain = localizeQuestions(questions, record, false)
        questions.forEach((question, index) => {
          originals.set(localized[index]!.question, question.question)
          originals.set(plain[index]!.question, question.question)
          question.options?.forEach((option, optionIndex) => {
            const description = localized[index]?.options?.[optionIndex]?.description
            if (description && option.description) originals.set(description, option.description)
            const translation = record.items[index]?.optionsZh[optionIndex]
            if (translation) {
              originals.set(translation, option.label)
              const label = translation.split('\n', 1)[0]?.trim()
              if (label) originals.set(label, option.label)
            }
          })
        })
      }
    }
    const res = await next(e)
    if (generation !== ctx.generation) return { deny: 'The session changed. Ask the user again.' }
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
          const translated = await translateStringsDeep($, ctx, res.result, kind, originals)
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

  on('session.append', { door: 'command' }, ($, e, next) => {
    const { content, name, role } = e.message
    const block = content[0]
    if (name !== 'local_command' || role !== 'user' || block?.type !== 'text' || typeof block.text !== 'string') return next(e)

    // Claude Code 2.1.341 can carry immediate command output despite isTextDisplayOnly.
    const stdout = /^<local-command-stdout>cc-gemini-translator: ([\s\S]*)<\/local-command-stdout>$/.exec(block.text)
    const echo = /^<command-name>\/([^<]+)<\/command-name>/.exec(block.text)?.[1]
    if (stdout) {
      for (const part of stdout[1]!.match(/[\s\S]{1,1000}/gu) ?? []) $.ui.log(part)
    } else if (echo !== 'tr' && !(echo && !isLocalNonPromptCommand(echo) && containsForbiddenChinese(block.text))) {
      return next(e)
    }
    return next({ ...e, message: { ...e.message, content: [] } })
  })

  on('session.append', { door: 'response' }, ($, e, next) => {
    // Classic draws stored blocks before turn.step sees the next text index.
    if (!e.agentId && ctx.knownFullscreen === false && ctx.activeOutputStep?.epoch === ctx.outputEpoch) {
      for (const block of e.message.content) {
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) trackLiveBlock(ctx, block.text)
      }
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId || !ctx.autoTranslate) return yield* next(e)

    const { store, outputEpoch: epoch } = ctx
    const active = { epoch }
    const textBuffers = new Map<number, string>()

    const finishBlock = (idx: number) => {
      const text = textBuffers.get(idx)
      textBuffers.delete(idx)
      if (!text?.trim() || ctx.store !== store || epoch !== ctx.outputEpoch) return
      const hash = trackLiveBlock(ctx, text)
      if (ctx.knownFullscreen !== false && !store.outputs.has(hash)) {
        void translateOutputBlock($, ctx, text, { classicSync: false, epoch })
      }
    }

    ctx.activeOutputStep = active
    try {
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
    } finally {
      if (ctx.activeOutputStep === active) ctx.activeOutputStep = undefined
    }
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
    if (ctx.autoTranslate) void daemonCancel($, ctx.daemon, 'output')
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    const permanent = !['clear', 'resume'].includes(String(e.reason))
    const budget = typeof next.budget === 'number' ? next.budget : 1_000
    const { store, conversationId, generation } = ctx
    forceStopOutputs(ctx)
    ctx.generation++
    ctx.conversationId = ''
    ctx.inputStatus = undefined
    updateTranslationStatus($, ctx)
    const timer = new AbortController()
    try {
      await Promise.race([saveBilingualStore($, store), $.clock.sleep(budget * 0.4, { signal: timer.signal })])
    } finally {
      timer.abort()
    }
    if (permanent) await daemonShutdown($, ctx.daemon, budget * 0.5).catch(() => undefined)
    else if (conversationId) void daemonCloseConversation($, ctx.daemon, conversationId, generation)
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
    if (e.requestId === PREVIEW_PANE_ID) {
      return renderPreviewPane($, ctx, e as RenderInput<'Pane'>) as never
    }
    return next(e)
  })
}
