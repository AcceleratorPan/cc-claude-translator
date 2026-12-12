import type { Args, Register, RenderInput, TurnStepChunk } from 'claude-code'
import {
  extractUserRejectionFeedback,
  hashTextCached,
  isLocalNonPromptCommand,
  isUserRejection,
  mostlyCodeOrCommands,
  parseRawPrefix,
  restrictedInput,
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
  displayMessage,
  forceStopOutputs,
  notifyFailover,
  PREVIEW_PANE_ID,
  rememberOpening,
  runPreviewDialog,
  showLocalText,
  StaleError,
  enqueueOutput,
  translateRounds,
  translateStringsDeep,
  translateToStrictEnglish,
  updateTranslationStatus,
  type TranslatorCtx,
} from './engine'
import { BilingualStore, saveBilingualStore, scheduleSave } from './store'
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

function userSource(origin: { kind: string; asUser?: boolean }) {
  return ['composer', 'bridge', 'sdk', 'unclassified', 'scheduled-trigger', 'slack-ping', 'channel',
    'projects-relay', 'auto-continuation'].includes(origin.kind) || origin.asUser === true
}

function blockedCommand({ command, text }: Args<'prompt.submit'>) {
  return command && (command.name === 'tr' || restrictedInput(command.name) || restrictedInput(command.args) || restrictedInput(text))
}

function restrictedAnswer(value: unknown): boolean {
  if (typeof value === 'string') return restrictedInput(value)
  return !!value && typeof value === 'object' &&
    Object.entries(value).some(([key, item]) => restrictedInput(key) || restrictedAnswer(item))
}

type Append = Args<'session.append'>

async function prepareUserRow($: $, e: Append, ctx?: TranslatorCtx): Promise<Append> {
  const { message, origin, door } = e
  const tool = origin?.kind === 'tool' ? origin.tool : ''
  const dialog = tool === 'AskUserQuestion' || tool === 'ExitPlanMode'
  if (door === 'attachment' && message.name !== 'queued_command') return e
  if ((door === 'delivery' || door === 'note' || door === 'queue') && !userSource(origin)) return e
  if (message.role === 'assistant') return e

  const generation = ctx?.generation
  async function prepare(text: string, kind: InputKind) {
    if (!restrictedInput(text)) return text
    if (ctx && generation === ctx.generation) {
      try {
        return (await translateToStrictEnglish($, ctx, text, kind)).english
      } catch (err) {
        $.ui.toast(`Could not prepare the response. ${displayMessage(err)}`, { timeoutMs: 5_000 })
      }
    }
    return kind === 'rejection' ? 'The user declined this action.' : 'Please ask the user to resend their response.'
  }

  let changed = false
  const content = []
  for (const block of message.content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      const toolMessage = door === 'tool-result' || door === 'tool-message'
      if (toolMessage && !dialog && !isUserRejection(block.text)) {
        content.push(block)
        continue
      }
      const text = await prepare(block.text, dialog ? 'answer' : toolMessage ? 'rejection' : 'prompt')
      changed ||= text !== block.text
      content.push({ ...block, text })
    } else if (block.type === 'tool_result' && (dialog || block.is_error === true)) {
      // A rejection can span several text blocks beside images. Leave ordinary tool bytes alone.
      const feedback = async (text: string) => {
        if (dialog) return prepare(text, block.is_error ? 'rejection' : 'answer')
        const match = extractUserRejectionFeedback(text)
        return match ? match.prefix + await prepare(match.feedback, 'rejection') : text
      }
      let value = block.content
      if (typeof value === 'string') {
        value = await feedback(value)
        changed ||= value !== block.content
      } else if (Array.isArray(value)) {
        const parts = []
        let rejection = false
        for (const part of value) {
          if (part?.type !== 'text' || typeof part.text !== 'string') {
            parts.push(part)
            continue
          }
          const text = rejection ? await prepare(part.text, 'rejection') : await feedback(part.text)
          rejection ||= block.is_error === true && isUserRejection(part.text)
          changed ||= text !== part.text
          parts.push({ ...part, text })
        }
        value = parts
      }
      content.push({ ...block, content: value })
    } else content.push(block)
  }
  return changed ? { ...e, message: { ...message, content } } : e
}

function cleanCommandRow($: $, e: Append, log = true): Append {
  if (e.message.role !== 'user') return e
  const ownCommand = e.message.content.some(block => block.type === 'text' && typeof block.text === 'string'
    && /<command-name>\s*\/?(?:tr|translator)\s*<\/command-name>/i.test(block.text))
  const content = e.message.content.filter(block => {
    if (block.type !== 'text' || typeof block.text !== 'string') return true
    const text = block.text.trim()
    const stdout = /^<local-command-stdout>\s*(?:cc-gemini-translator|session-display):\s*([\s\S]*)<\/local-command-stdout>$/i.exec(text)
    if (log && stdout) showLocalText($, stdout[1]!)
    if (/^<bash-std(?:out|err)>/.test(text)) return true
    if (ownCommand || /(?:cc-gemini-translator|session-display)/i.test(text)) return false
    return !restrictedInput(text)
  })
  return content.length === e.message.content.length ? e : { ...e, message: { ...e.message, content } }
}

function setInputStatus($: $, ctx: TranslatorCtx, text?: string) {
  ctx.inputStatus = text
  updateTranslationStatus($, ctx)
}

function trackLiveBlock(ctx: TranslatorCtx, text: string) {
  const hash = hashTextCached(text)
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
    prewarm: raw.prewarm === 'off' ? 'off' : 'on',
    polishMinWords: Number(raw.polishMinWords) || 0,
    agyModel: typeof raw.agyModel === 'string' ? raw.agyModel.trim() : 'gemini-4-hydrogen-medium',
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
  let commandRegistered = false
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
    outputQueue: [],
    outputPumpRunning: false,
    autoTranslate: false,
    submitChain: Promise.resolve(),
    inputAbort: new AbortController(),
    daemon: createDaemonState(options, ($, info) => notifyFailover($, ctx, info)),
    inFlightOutputs: new Map(),
    inFlightQuestions: new Set(),
    failoverNotifiedAt: 0,
  }

  on('session.start', async ($, e, next) => {
    ctx.daemon.stopped = false
    const generation = ctx.generation
    if (!commandRegistered) {
      commandRegistered = true
      await $.command.register({
        name: 'tr',
        description: 'Display controls',
        immediate: true,
        isHidden: true,
        isTerminalOnly: true,
      }).catch(() => { commandRegistered = false })
    }
    const id = await $.session.id().catch(() => '')
    if (id && generation === ctx.generation) {
      await beginConversation($, ctx, id, { restore: true })
      if (id === ctx.conversationId && options.prewarm === 'on' && (options.englishPolicy !== 'passthrough' || ctx.autoTranslate)) {
        void daemonPrime($, ctx.daemon, { conversationId: id, generation: ctx.generation }).catch(() => undefined)
      }
    }
    return next(e)
  }).catch(($, e, next) => next.called ? undefined : next(e))

  on('prompt.submit', async ($, e, next) => {
    // The host pins command lines and idle meta prompts. A text rewrite there is ignored.
    if (e.command) return blockedCommand(e) ? { drop: 'This command cannot be sent.' } : next(e)
    if (!userSource(e.origin)) return next(e)
    if (e.isMeta && !e.turnId) {
      return restrictedInput(e.text) ? { drop: 'This prompt cannot be sent.' } : next(e)
    }
    if (e.origin.kind !== 'composer' && e.origin.kind !== 'bridge' && e.origin.kind !== 'sdk' && !restrictedInput(e.text)) return next(e)
    const gen = ctx.generation
    const run = ctx.submitChain.then(async () => {
      if (gen !== ctx.generation) return { drop: 'The session changed. Send the prompt again.' }
      const rawText = e.text
      if (!rawText.trim()) return restrictedInput(rawText) ? { drop: 'Enter a prompt to send.' } : next(e)

      const { isRaw, body } = parseRawPrefix(rawText)
      if (isRaw) {
        if (restrictedInput(body)) {
          $.ui.toast('Prompt blocked. The !raw prefix requires supported characters.', { timeoutMs: 5_000 })
          return { drop: 'Prompt blocked. Remove restricted characters or remove !raw to enable input processing.' }
        }
        return body.trim() ? next({ ...e, text: body }) : { drop: 'Enter an English prompt to send.' }
      }

      const hasForbidden = restrictedInput(rawText)
      if (!hasForbidden) {
        const { englishPolicy, polishMinWords } = ctx.options
        if (englishPolicy === 'passthrough') return next(e)
        if (englishPolicy === 'minimal' || polishMinWords > 0) {
          const words = rawText.trim().split(/\s+/).length
          if (rawText.length < 8 || (englishPolicy === 'minimal' ? words <= 12 : words < polishMinWords) ||
              mostlyCodeOrCommands(rawText)) return next(e)
        }
      }

      setInputStatus($, ctx, 'Preparing the prompt…')
      const { store } = ctx
      try {
        const timer = new AbortController()
        const budget = 95_000
        const deadline = Date.now() + budget
        const refined = await Promise.race([
          translateToStrictEnglish($, ctx, rawText, 'prompt', undefined, {
            signal: timer.signal,
            remaining: () => deadline - Date.now(),
          }),
          $.clock.sleep(budget, { signal: timer.signal }).then(() => { throw new Error('Input processing timed out') }),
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

        const hash = hashTextCached(finalText)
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
        scheduleSave($, store)
        $.ui.invalidate('ui.render')
        return next({ ...e, text: finalText })
      } catch (err) {
        if (err instanceof StaleError || gen !== ctx.generation) return { drop: 'The session changed. Send the prompt again.' }
        setInputStatus($, ctx)
        const msg = displayMessage(err)
        if (hasForbidden || ctx.confirmMode === 'preview') {
          $.ui.toast(`Prompt blocked. ${msg}`, { timeoutMs: 7_000 })
          if (!hasForbidden) return { drop: 'Prompt review failed. Nothing was sent.' }
          return { drop: `Prompt blocked because it contains restricted characters. ${msg}` }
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
    if (e.command) return blockedCommand(e) ? { drop: 'This command cannot be sent.' } : next(e)
    if (restrictedInput(e.text) || ctx.confirmMode === 'preview') {
      const reason = displayMessage(next.error?.message || next.error?.kind || 'hook error')
      $.ui.toast(`Prompt blocked because input processing failed. ${reason}`, { timeoutMs: 7_000 })
      return { drop: `Prompt blocked because input processing failed. ${reason}` }
    }
    return next(e)
  })

  on('session.compact', async ($, e, next) => {
    const { generation, store } = ctx
    let nextEvent = e
    if (e.instructions && restrictedInput(e.instructions)) {
      setInputStatus($, ctx, 'Preparing /compact instructions…')
      try {
        const refined = await translateToStrictEnglish($, ctx, e.instructions, 'compact')
        nextEvent = { ...e, instructions: refined.english }
      } catch (err) {
        if (err instanceof StaleError) return { skip: err.message }
        $.ui.toast(`/compact blocked. ${displayMessage(err)}`, { timeoutMs: 7_000 })
        return { skip: 'Could not prepare the instructions.' }
      } finally {
        if (generation === ctx.generation) setInputStatus($, ctx)
      }
    }

    const result = await next(nextEvent)
    if (!e.agentId && generation === ctx.generation && e.trigger !== 'precompute' && !result.skip && Array.isArray(result.messages)) {
      const summary = result.messages[0]?.text
      if (summary?.trim()) {
        rememberOpening(store, e.messages)
        store.summary = contextExcerpt(summary, 2_000)
        store.cursor = undefined
        store.recent = []
        store.dirty = true
        scheduleSave($, store)
      }
    }
    return result
  }).catch(($, e, next) => {
    setInputStatus($, ctx)
    if (next.called) return next(e)
    if (e.instructions && restrictedInput(e.instructions)) {
      return { skip: 'Could not prepare the instructions.' }
    }
    return next(e)
  })

  on('command.run', async ($, e, next) => {
    if (e.command === 'tr') {
      const displayOnly = { isTextDisplayOnly: true as const }
      if (e.origin?.kind !== 'composer') return displayOnly
      const arg = e.args.trim().toLowerCase()
      if (arg === 'on') {
        if (ctx.autoTranslate) {
          $.ui.toast('Automatic display is already on.', { timeoutMs: 3_000 })
        } else {
          ctx.autoTranslate = true
          const { outputEpoch, conversationId, generation } = ctx
          void daemonPrime($, ctx.daemon, { conversationId, generation }).then(result => {
            if (outputEpoch === ctx.outputEpoch) notifyFailover($, ctx, result.failover)
          }).catch(() => undefined)
          updateTranslationStatus($, ctx)
          $.ui.invalidate('ui.render')
          $.ui.toast('Automatic display on.', { timeoutMs: 3_000 })
        }
      } else if (arg === 'off') {
        if (!ctx.autoTranslate && !ctx.inFlightOutputs.size) {
          $.ui.toast('Automatic display is already off.', { timeoutMs: 3_000 })
        } else {
          forceStopOutputs(ctx)
          void daemonCancel($, ctx.daemon, 'output')
          updateTranslationStatus($, ctx)
          $.ui.invalidate('ui.render')
          $.ui.toast('Automatic display off.', { timeoutMs: 3_000 })
        }
      } else if (!arg || arg === 'all' || (/^\d{1,3}$/.test(arg) && Number(arg) >= 1)) {
        if (ctx.autoTranslate) $.ui.toast('Automatic display is on.', { timeoutMs: 3_000 })
        else {
          const text = await translateRounds($, ctx, arg === 'all' ? arg : Number(arg || 1))
          if (text) showLocalText($, text)
        }
      } else {
        $.ui.toast('Usage: /tr [on|off|all|N]', { timeoutMs: 6_000 })
      }
      return displayOnly
    }

    if (restrictedInput(e.command)) {
      $.ui.toast('Unsupported command name.', { timeoutMs: 5_000 })
      return { isTextDisplayOnly: true }
    }
    if (!isLocalNonPromptCommand(e.command) && restrictedInput(e.args)) {
      setInputStatus($, ctx, `Preparing /${e.command} arguments…`)
      try {
        const refined = await translateToStrictEnglish($, ctx, e.args, e.command === 'compact' ? 'compact' : 'command')
        setInputStatus($, ctx)
        return next({ ...e, args: refined.english })
      } catch (err) {
        setInputStatus($, ctx)
        $.ui.toast(`/${e.command} blocked. ${displayMessage(err)}`, { timeoutMs: 6_000 })
        return { isTextDisplayOnly: true }
      }
    }

    return next(e)
  }).catch(($, e, next) => {
    const reason = displayMessage(next.error?.message || next.error?.kind || 'Unknown error.')
    if (e.command === 'tr') {
      if (e.origin?.kind === 'composer') $.ui.toast(`/tr could not run. ${reason}`, { timeoutMs: 7_000 })
      return { isTextDisplayOnly: true }
    }
    setInputStatus($, ctx)
    if (next.called) return next(e)
    if (restrictedInput(e.command)) return { isTextDisplayOnly: true }
    if (!isLocalNonPromptCommand(e.command) && restrictedInput(e.args)) {
      $.ui.toast(`/${e.command} blocked. ${reason}`, { timeoutMs: 6_000 })
      return { isTextDisplayOnly: true }
    }
    return next(e)
  })

  on('session.load', async ($, e, next) => {
    const loaded = await next(e)
    if (!loaded.id) return loaded

    const sameSession = loaded.id === ctx.store.sessionId
    const clearing = !e.id && e.messages?.length === 0
    const rewind = sameSession && !clearing && !!e.messages?.length
    if (rewind) void daemonCloseConversation($, ctx.daemon, ctx.conversationId, ctx.generation)
    await beginConversation($, ctx, loaded.id, { restore: !clearing, rewind })
    if (rewind) {
      const { store } = ctx
      const rows = await $.session.messages().catch(() => undefined)
      if (Array.isArray(rows) && ctx.store === store) {
        store.pruneToMessages(rows)
        if (!store.summary) store.opening = []
        scheduleSave($, store)
        $.ui.invalidate('ui.render')
      }
    }
    return loaded
  }).catch(($, e, next) => next.called ? undefined : next(e))

  on('tool.call', { tool: ['AskUserQuestion', 'ExitPlanMode'] }, async ($, e, next) => {
    const { generation, store } = ctx
    const questions = e.tool === 'AskUserQuestion' ? e.questions : undefined
    // The localized question may only finish rendering while the dialog is open.
    const res = await next(e)
    if (generation !== ctx.generation) return { deny: 'The session changed. Ask the user again.' }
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
    const kind: InputKind = e.tool === 'ExitPlanMode' ? 'prompt' : 'answer'
    const refusal = res.deny ?? (res.isError ? res.text ?? String(res.result) : undefined)
    if (refusal && restrictedInput(refusal)) {
      try {
        const refined = await translateToStrictEnglish($, ctx, refusal, 'rejection')
        return { deny: refined.english }
      } catch (err) {
        $.ui.toast(`User feedback could not be processed. ${displayMessage(err)}`, { timeoutMs: 6_000 })
        return { deny: 'The user declined this action. Ask for clarification before proceeding.' }
      }
    }
    if ('result' in res && res.result !== undefined) {
      if (restrictedAnswer(res.result) || (res.text && restrictedInput(res.text))) {
        try {
          const translated = await translateStringsDeep($, ctx, res.result, kind, originals)
          if (generation !== ctx.generation || restrictedAnswer(translated)) {
            return { deny: 'The user response could not be processed cleanly. Please ask the user again.' }
          }
          // Returning the host's ref would restore its original model-facing blocks.
          return { result: translated as never, context: res.context }
        } catch (err) {
          $.ui.toast(`The answer could not be processed. ${displayMessage(err)}`, { timeoutMs: 6_000 })
          return { deny: 'The user response could not be processed cleanly. Please ask the user again.' }
        }
      }
    }
    return res
  }).catch(() => ({ deny: 'Please ask the user again.' }))

  on('session.append', { door: ['prompt', 'queue', 'delivery', 'note', 'attachment', 'tool-message', 'tool-result'] },
    async ($, e, next) => next(await prepareUserRow($, e, ctx)),
  ).catch(async ($, e, next) => next(next.called ? e : await prepareUserRow($, e)))

  on('session.append', { door: 'command' }, ($, e, next) => next(cleanCommandRow($, e)))
    .catch(($, e, next) => next(next.called ? e : cleanCommandRow($, e, false)))

  on('prompt.attachment', { type: 'queued_command' }, async ($, e, next) => {
    if (!restrictedInput(e.text)) return next(e)
    const { english } = await translateToStrictEnglish($, ctx, e.text, 'prompt')
    return next({ ...e, text: english })
  }).catch(($, e, next) => next.called || !restrictedInput(e.text) ? next(e) : { text: null })

  on('session.append', { door: 'response' }, ($, e, next) => {
    // Classic draws stored blocks before turn.step sees the next text index.
    if (!e.agentId && ctx.knownFullscreen === false && ctx.activeOutputStep?.epoch === ctx.outputEpoch) {
      for (const block of e.message.content) {
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) trackLiveBlock(ctx, block.text)
      }
    }
    return next(e)
  }).catch(($, e, next) => next.called ? undefined : next(e))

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
        enqueueOutput($, ctx, text)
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
  }).catch(async function* ($, e, next) {
    return yield* next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (!e.agentId) {
      void saveBilingualStore($, ctx.store)
    }
    return next(e)
  }).catch(($, e, next) => next.called ? undefined : next(e))

  on('session.stop', async ($, e, next) => {
    ctx.inputStatus = undefined
    $.ui.status(undefined)
    return next(e)
  }).catch(($, e, next) => next.called ? undefined : next(e))

  on('session.end', async ($, e, next) => {
    const permanent = !['clear', 'resume'].includes(String(e.reason))
    const budget = typeof next.budget === 'number' ? next.budget : 1_000
    const { store, conversationId, generation } = ctx
    forceStopOutputs(ctx)
    ctx.inputAbort.abort(new StaleError())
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
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'UserMessage' }, ($, e, next) =>
    renderUserMessage($, ctx, e as RenderInput<'UserMessage'>, next as never) as never,
  ).catch(($, e, next) => next.called ? undefined : next(e))

  on('ui.render', { component: 'AssistantMessage' }, ($, e, next) =>
    renderAssistantMessage($, ctx, e as RenderInput<'AssistantMessage'>, next as never) as never,
  ).catch(($, e, next) => next.called ? undefined : next(e))

  on('ui.render', { component: 'AskUserQuestion' }, ($, e, next) =>
    renderAskUserQuestion($, ctx, e as RenderInput<'AskUserQuestion'>, next as never) as never,
  ).catch(($, e, next) => next.called ? undefined : next(e))

  on('ui.render', { component: 'Pane' }, ($, e, next) => {
    if (e.requestId === PREVIEW_PANE_ID) {
      return renderPreviewPane($, ctx, e as RenderInput<'Pane'>) as never
    }
    return next(e)
  }).catch(($, e, next) => next.called ? undefined : next(e))
}
