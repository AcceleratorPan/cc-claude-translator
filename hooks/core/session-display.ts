import type { Args, BuiltinToolResults, Register, RenderInput } from 'claude-code'
import {
  containsForbiddenChinese,
  extractUserRejectionFeedback,
  hashTextCached,
  isLocalNonPromptCommand,
  isUserRejection,
  mostlyCodeOrCommands,
  parseRawPrefix,
  restrictedInput,
  maskCodeForGuard,
  userSource,
} from './text-guard'
import {
  createDaemonState,
  daemonCloseConversation,
  daemonPrime,
  daemonShutdown,
  notifyFailover,
} from './daemon-client'
import {
  assertZeroChineseOrThrow,
  beginConversation,
  cancelPreview,
  contextExcerpt,
  displayMessage,
  ensureConversation,
  forceStopOutputs,
  finishRewind,
  PREVIEW_PANE_ID,
  raceWithTimeout,
  rememberOpening,
  runPreviewDialog,
  showLocalText,
  StaleError,
  translateReplies,
  prepareFeedback,
  conversationRequest,
  translateToStrictEnglish,
  updateTranslationStatus,
  type TranslatorCtx,
} from './engine'
import { BilingualStore, questionKey, saveBilingualStore, scheduleSave } from './store'
import type {
  $,
  BackendName,
  ConfirmMode,
  DisplayMode,
  EnglishPolicy,
  PreparedPrompt,
  TranslatorOptions,
} from './types'
import {
  localizeQuestions,
  openRewind,
  type Questions,
  REWIND_PANE_ID,
  renderAskUserQuestion,
  renderAssistantMessage,
  renderPreviewPane,
  renderRewindPane,
  renderUserMessage,
  scrollRewind,
} from './ui'

const DISPLAY_ONLY = { isTextDisplayOnly: true } as const
const LOCAL_OUTPUT_RE = /^<local-command-(stdout|stderr)>\s*(?:cc-gemini-translator|session-display):\s*([\s\S]*)<\/local-command-\1>$/i
const TR_COMMAND_ECHO_RE = /^(?:<command-message>[\s\S]*?<\/command-message>\s*)?<command-name>\/tr<\/command-name>(?:\s*<command-(message|args)>[\s\S]*?<\/command-\1>)*$/i

// A command has no display text. Only ordinary input returns undefined.
function localDisplayText(text: string) {
  const line = parseRawPrefix(text).body.trim()
  if (/^\/tr(?:[ \t]+[^\r\n]*)?$/i.test(line) || TR_COMMAND_ECHO_RE.test(line)) return ''
  return LOCAL_OUTPUT_RE.exec(line)?.[2]
}

function blockedCommand({ command, text }: Args<'prompt.submit'>, registered: boolean) {
  if (!command) return registered && localDisplayText(text) !== undefined
  return (registered && command.name === 'tr') || restrictedInput(command.name) || restrictedInput(command.args) || restrictedInput(text)
}

function selectedLabels(value: string, question: Questions[number], translations?: string[]) {
  const options = question.options ?? []
  if (options.some(option => option.label === value)) return value
  const candidates = options.map(({ label }, index) => {
    const translated = translations?.[index]
    const names = new Set<string>()
    for (const candidate of [label, translated, translated?.split('\n')[0]?.trim()]) {
      if (candidate) names.add(candidate)
    }
    return { label, names: [...names] }
  })
  const matches = new Set<string>()
  function match(rest: string, chosen: string[]) {
    for (const { label, names } of candidates) {
      if (chosen.includes(label)) continue
      for (const name of names) {
        if (!rest.startsWith(name)) continue
        const labels = [...chosen, label]
        if (rest === name) matches.add(labels.join(', '))
        else if (question.multiSelect && rest[name.length] === ',') match(rest.slice(name.length + 1).trimStart(), labels)
      }
    }
  }
  match(value, [])
  return matches.size === 1 ? matches.values().next().value : undefined
}

type Append = Args<'session.append'>

async function prepareUserRow($: $, e: Append, registered: boolean, ctx?: TranslatorCtx): Promise<Append> {
  const { message, origin, door } = e
  if (door === 'attachment' && message.name !== 'queued_command') return e
  if ((door === 'delivery' || door === 'note' || door === 'queue') && !userSource(origin)) return e
  if (message.role === 'assistant') return e

  const prepare = prepareFeedback($, ctx, e.agentId)
  const feedback = async (text: string) => {
    const match = extractUserRejectionFeedback(text)
    return match ? match.prefix + await prepare(match.feedback, 'rejection') : text
  }

  const toolMessage = door === 'tool-result' || door === 'tool-message'
  const filterCommands = registered && !toolMessage && door !== 'note'
  let changed = false
  const content = []
  for (const block of message.content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      if (filterCommands && localDisplayText(block.text) !== undefined) {
        changed = true
        continue
      }
      const text = toolMessage ? await feedback(block.text) : await prepare(block.text, 'prompt')
      changed ||= text !== block.text
      content.push({ ...block, text })
    } else if (block.type === 'tool_result' && block.is_error === true) {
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
          rejection = isUserRejection(part.text) && /:\s*$/.test(part.text)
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

function cleanCommandRow($: $, e: Append, ctx?: TranslatorCtx): Append {
  if (e.message.role !== 'user') return e
  const content = e.message.content.filter(block => {
    if (block.type !== 'text' || typeof block.text !== 'string') return true
    const output = localDisplayText(block.text)
    if (ctx && output) void showLocalText($, ctx, output)
    return output === undefined
  })
  return content.length === e.message.content.length ? e : { ...e, message: { ...e.message, content } }
}

function setInputStatus($: $, ctx: TranslatorCtx, text?: string) {
  ctx.inputStatus = text
  updateTranslationStatus($, ctx)
}

function rememberRow(ctx: TranslatorCtx, uuid: string, hashes: string[] | null) {
  ctx.rowBlocks.set(uuid, hashes && {
    ids: hashes, pending: !ctx.summaries.has(uuid), epoch: ctx.autoTranslate ? ctx.outputEpoch : undefined,
  })
  if (ctx.rowBlocks.size > 100) ctx.rowBlocks.delete(ctx.rowBlocks.keys().next().value!)
}

const passthroughOnError = <E, R>(_$: $, e: E, next: ((ev: E) => R) & { called?: boolean }): R | undefined =>
  next.called ? undefined : next(e)

const passThrough = <E, R>(_$: $, e: E, next: (ev: E) => R) => next(e)

function trackLiveHash(ctx: TranslatorCtx, hash: string) {
  ctx.liveBlockHashes.add(hash)
  if (ctx.liveBlockHashes.size > 400) ctx.liveBlockHashes.delete(ctx.liveBlockHashes.values().next().value!)
}

function parseOptions(raw: Record<string, unknown> = {}): TranslatorOptions {
  const backend: BackendName = raw.backend === 'gemini-api' ? 'gemini-api' : 'agy'
  const displayMode: DisplayMode =
    raw.displayMode === 'single' || raw.displayMode === 'zh-only' ? 'zh-only' : 'bilingual'
  const confirmMode: ConfirmMode = raw.confirmMode === 'preview' ? 'preview' : 'auto'
  const englishPolicy: EnglishPolicy =
    raw.englishPolicy === 'minimal' || raw.englishPolicy === 'passthrough' ? raw.englishPolicy : 'polish'
  return {
    backend,
    displayMode,
    confirmMode,
    englishPolicy,
    polishMinWords: Number(raw.polishMinWords) || 0,
    agyModel: typeof raw.agyModel === 'string' ? raw.agyModel.trim() : 'gemini-4-hydrogen-medium',
    geminiApiKey: typeof raw.geminiApiKey === 'string' ? raw.geminiApiKey.trim() : '',
    geminiModel: (typeof raw.geminiModel === 'string' && raw.geminiModel.trim()) || 'gemini-3.5-flash-lite',
  }
}

export const registerTranslator = (
  on: Parameters<Register>[0],
  rawOptions: Record<string, unknown>,
): void => {
  if (rawOptions?.enabled === false) return

  let commandRegistered = false
  const options = parseOptions(rawOptions)
  const ctx: TranslatorCtx = {
    options,
    store: new BilingualStore(),
    liveBlockHashes: new Set(),
    conversationId: '',
    generation: 0,
    outputEpoch: 0,
    outputQueue: [],
    outputAbort: new AbortController(),
    manualReads: 0,
    rowBlocks: new Map(),
    summaries: new Map(),
    screen: new Map(),
    placedText: new Map(),
    placedBlocks: new Set(),
    outputPumpRunning: false,
    autoTranslate: false,
    submitChain: Promise.resolve(),
    inputAbort: new AbortController(),
    daemon: createDaemonState(options),
    inFlightOutputs: new Map(),
    inFlightQuestions: new Set(),
  }

  on('session.start', async ($, e, next) => {
    ctx.daemon.stopped = false
    const generation = ctx.generation
    const init = (async () => {
      if (!commandRegistered) {
        await $.command.register({
          name: 'tr',
          description: 'Display controls',
          immediate: true,
          isHidden: true,
          isTerminalOnly: true,
        }).then(() => { commandRegistered = true }).catch(() => {
          $.ui.toast('Display controls are unavailable.', { timeoutMs: 5_000 })
        })
      }
      const id = await $.session.id().catch(() => '')
      if (id && generation === ctx.generation) {
        await beginConversation($, ctx, id, { restore: true })
        if (id === ctx.conversationId && (options.englishPolicy !== 'passthrough' || ctx.autoTranslate)) {
          void daemonPrime($, ctx.daemon, { conversationId: id, generation: ctx.generation, agyCheckpoint: ctx.agyCheckpoint }).catch(() => undefined)
        }
      }
    })()
    ctx.starting = init
    try {
      await init
    } finally {
      if (ctx.starting === init) ctx.starting = undefined
    }
    return next(e)
  }).catch(passthroughOnError)

  on('config.set', async ($, e, next) => {
    if (!e.key.startsWith(`${$.plugin.name}.`) || e.value === e.previous) return next(e)
    await raceWithTimeout($, saveBilingualStore($, ctx.store), 1_000)
    const res = await next(e)
    if (res.deny === undefined && res.value !== e.previous) {
      const { store } = ctx
      forceStopOutputs(ctx)
      ctx.inputAbort.abort(new StaleError())
      ctx.generation++
      ctx.conversationId = ''
      setInputStatus($, ctx)
      ctx.reading = undefined
      if (ctx.preview) {
        ctx.preview = undefined
        void cancelPreview($).catch(() => undefined)
      }
      if (ctx.rewind) {
        ctx.rewind = undefined
        void $.ui.close({ id: REWIND_PANE_ID }).catch(() => undefined)
      }
      const disabling = e.key === `${$.plugin.name}.enabled` && res.value === false
      const closing = disabling ? daemonShutdown($, ctx.daemon, 1_000) : undefined
      await raceWithTimeout($, Promise.allSettled([closing, saveBilingualStore($, store)]), 1_000)
    }
    return res
  }).catch(passThrough)

  on('prompt.submit', async ($, e, next) => {
    // The host pins command lines and idle meta prompts. A text rewrite there is ignored.
    if (blockedCommand(e, commandRegistered)) return { drop: 'This command cannot be sent.' }
    if (e.command || !userSource(e.origin)) return next(e)
    if (e.isMeta && !e.turnId) {
      return restrictedInput(e.text) ? { drop: 'This prompt cannot be sent.' } : next(e)
    }
    if (e.origin.kind !== 'composer' && e.origin.kind !== 'bridge' && e.origin.kind !== 'sdk' && !restrictedInput(e.text)) return next(e)
    await ensureConversation($, ctx)
    const gen = ctx.generation
    const run = ctx.submitChain.then(async () => {
      if (gen !== ctx.generation) return { drop: 'The session changed. Send the prompt again.' }
      if (next.signal?.aborted) return { drop: 'Sending canceled.' }
      const rawText = e.text
      if (!rawText.trim()) return restrictedInput(rawText) ? { drop: 'Enter a prompt to send.' } : next(e)

      const { isRaw, body } = parseRawPrefix(rawText)
      if (isRaw) {
        if (restrictedInput(body)) {
          $.ui.toast('Check the prompt for unsupported characters.', { timeoutMs: 5_000 })
          return { drop: 'Prompt blocked. Remove unsupported characters or the raw prefix.' }
        }
        return body.trim() ? next({ ...e, text: body }) : { drop: 'Enter a prompt to send.' }
      }

      const prose = maskCodeForGuard(rawText)
      const hasForbidden = containsForbiddenChinese(prose)
      if (!hasForbidden && !prose.trim()) return next(e)
      if (!hasForbidden) {
        const { englishPolicy, polishMinWords } = ctx.options
        if (englishPolicy === 'passthrough') return next(e)
        if (englishPolicy === 'minimal' || polishMinWords > 0) {
          if (rawText.length < 8) return next(e)
          const words = rawText.trim().split(/\s+/).length
          if ((englishPolicy === 'minimal' ? words <= 12 : words < polishMinWords) ||
              mostlyCodeOrCommands(rawText)) return next(e)
        }
      }

      setInputStatus($, ctx, 'Preparing the prompt…')
      const { store } = ctx
      let refined: PreparedPrompt
      let finalText: string
      try {
        const timer = new AbortController()
        const budget = 95_000
        const deadline = Date.now() + budget
        const signal = next.signal ? AbortSignal.any([timer.signal, next.signal]) : timer.signal
        refined = await Promise.race([
          translateToStrictEnglish($, ctx, rawText, 'prompt', undefined, {
            signal,
            remaining: () => deadline - Date.now(),
          }),
          $.clock.sleep(budget, { signal }).then(() => { throw new Error('Input processing timed out') }),
        ]).finally(() => timer.abort())
        if (gen !== ctx.generation) throw new StaleError()
        setInputStatus($, ctx)

        finalText = refined.english
        if (ctx.options.confirmMode === 'preview' && (hasForbidden || finalText !== rawText)) {
          const decision = await runPreviewDialog($, ctx, rawText, refined)
          if (gen !== ctx.generation) throw new StaleError()
          if (decision.action === 'cancel') {
            return { drop: 'Sending canceled.' }
          }
          refined = decision.refined
          finalText = assertZeroChineseOrThrow(decision.text)
        }
      } catch (err) {
        if (err instanceof StaleError || gen !== ctx.generation) return { drop: 'The session changed. Send the prompt again.' }
        setInputStatus($, ctx)
        if (next.signal?.aborted) return { drop: 'Sending canceled.' }
        const msg = displayMessage(err)
        if (hasForbidden || ctx.options.confirmMode === 'preview') {
          $.ui.toast(`Prompt blocked. ${msg}`, { timeoutMs: 7_000 })
          if (!hasForbidden) return { drop: 'Prompt review failed. Nothing was sent.' }
          return { drop: `Prompt blocked. ${msg}` }
        }
        $.ui.toast('The original prompt was sent unchanged.', { timeoutMs: 5_000 })
        return next(e)
      }
      if (next.signal?.aborted) return { drop: 'Sending canceled.' }
      if (finalText === rawText && !refined.agyCheckpoint) return next(e)
      const record = store.pendingInput = {
        hash: hashTextCached(finalText), rawInput: rawText, refinedEnglish: finalText, kind: 'prompt' as const,
        action: refined.action, notes: refined.notes, backend: refined.backend, model: refined.model, ts: Date.now(),
        agyCheckpoint: refined.agyCheckpoint,
      }
      let result
      try {
        result = await next({ ...e, text: finalText })
      } finally {
        store.pendingInput = undefined
      }
      if (result.drop === undefined && gen === ctx.generation) {
        store.setInput(record)
        scheduleSave($, store)
        $.ui.invalidate('ui.render')
      }
      return result
    })
    ctx.submitChain = run.catch(() => undefined)
    return run
  }).catch(($, e, next) => {
    setInputStatus($, ctx)
    if (next.called) return next(e)
    if (blockedCommand(e, commandRegistered)) return { drop: 'This command cannot be sent.' }
    if (e.command) return next(e)
    if (restrictedInput(e.text) || ctx.options.confirmMode === 'preview') {
      $.ui.toast('Prompt blocked. Try again.', { timeoutMs: 7_000 })
      return { drop: 'Prompt blocked. Try again.' }
    }
    return next(e)
  })

  on('session.compact', async ($, e, next) => {
    await ensureConversation($, ctx)
    const { generation, store } = ctx
    let nextEvent = e
    if (e.instructions && restrictedInput(e.instructions)) {
      setInputStatus($, ctx, 'Preparing /compact instructions…')
      try {
        const snapshot = await conversationRequest($, ctx, e.agentId)
        const refined = await translateToStrictEnglish($, ctx, e.instructions, 'compact', snapshot)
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
        store.contextEpoch++
        ctx.reading = undefined
        ctx.screen.clear()
        ctx.placedText.clear()
        ctx.placedBlocks.clear()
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

  // Let Claude move focus between rows. At either edge, scroll under the focused row.
  on('ui.focus', { component: 'Pane', requestId: REWIND_PANE_ID, element: ['older', 'newer'] }, ($, e, next) => {
    if (!ctx.rewind) return next(e)
    scrollRewind($, ctx, e.element === 'older' ? -1 : 1)
    return {}
  }).catch(passThrough)

  on('ui.scroll', { component: 'Pane', requestId: REWIND_PANE_ID }, ($, e, next) => {
    if (!ctx.rewind) return next(e)
    scrollRewind($, ctx, e.by)
    return {}
  }).catch(passThrough)

  on('command.run', async ($, e, next) => {
    if (commandRegistered && e.command === 'tr') {
      if (e.origin?.kind !== 'composer') return DISPLAY_ONLY
      const arg = e.args.trim().toLowerCase()
      if (arg === 'rewind') {
        await openRewind($, ctx)
      } else if (arg === 'on') {
        if (ctx.autoTranslate) {
          $.ui.toast('Automatic display is already on.', { timeoutMs: 3_000 })
        } else {
          await ensureConversation($, ctx)
          ctx.autoTranslate = true
          const { outputEpoch, conversationId, generation } = ctx
          if (conversationId) {
            void daemonPrime($, ctx.daemon, { conversationId, generation, agyCheckpoint: ctx.agyCheckpoint }, ctx.outputAbort.signal).then(result => {
              if (outputEpoch === ctx.outputEpoch) notifyFailover($, ctx.daemon, result.failover)
            }).catch(() => undefined)
          }
          updateTranslationStatus($, ctx)
          $.ui.invalidate('ui.render')
          $.ui.toast('Automatic display on.', { timeoutMs: 3_000 })
        }
      } else if (arg === 'off') {
        if (!ctx.autoTranslate && !ctx.inFlightOutputs.size && !ctx.manualReads && !ctx.inFlightQuestions.size) {
          $.ui.toast('Automatic display is already off.', { timeoutMs: 3_000 })
        } else {
          forceStopOutputs(ctx)
          updateTranslationStatus($, ctx)
          $.ui.invalidate('ui.render')
          $.ui.toast('Automatic display off.', { timeoutMs: 3_000 })
        }
      } else if (arg === 'seen' && e.presentation?.isFullscreen === false) {
        $.ui.toast('Use /tui fullscreen to run /tr seen.', { timeoutMs: 6_000 })
      } else if (!arg || arg === 'seen' || arg === 'all' || (/^-?\d{1,3}$/.test(arg) && Number(arg) !== 0)) {
        const selection = arg === 'seen' || arg === 'all' ? arg
          : !arg && e.presentation?.isFullscreen ? 'first' : Number(arg || '1')
        await translateReplies($, ctx, selection, e.presentation?.isFullscreen !== false)
      } else {
        $.ui.toast('Choose on, off, seen, all, rewind, or a number.', { timeoutMs: 6_000 })
      }
      return DISPLAY_ONLY
    }

    if (restrictedInput(e.command)) {
      $.ui.toast('Unsupported command name.', { timeoutMs: 5_000 })
      return DISPLAY_ONLY
    }
    if (!isLocalNonPromptCommand(e.command) && restrictedInput(e.args)) {
      await ensureConversation($, ctx)
      const { generation } = ctx
      setInputStatus($, ctx, 'Preparing command…')
      let refined
      try {
        refined = await translateToStrictEnglish($, ctx, e.args, e.command === 'compact' ? 'compact' : 'command', undefined, { signal: next.signal })
      } catch (err) {
        if (generation === ctx.generation) $.ui.toast(`Command blocked. ${displayMessage(err)}`, { timeoutMs: 6_000 })
        return DISPLAY_ONLY
      } finally {
        if (generation === ctx.generation) setInputStatus($, ctx)
      }
      return next({ ...e, args: refined.english })
    }

    return next(e)
  }).catch(($, e, next) => {
    if (commandRegistered && e.command === 'tr') {
      if (e.origin?.kind === 'composer') $.ui.toast('Command failed. Try again.', { timeoutMs: 7_000 })
      return DISPLAY_ONLY
    }
    setInputStatus($, ctx)
    if (next.called) return next(e)
    if (restrictedInput(e.command)) return DISPLAY_ONLY
    if (!isLocalNonPromptCommand(e.command) && restrictedInput(e.args)) {
      $.ui.toast('Command blocked. Try again.', { timeoutMs: 6_000 })
      return DISPLAY_ONLY
    }
    return next(e)
  })

  on('session.load', async ($, e, next) => {
    const loaded = await next(e)
    if (!loaded.id) return loaded

    if (e.messages && e.id === loaded.id && loaded.id === ctx.conversationId) {
      await finishRewind($, ctx)
    } else {
      const clearing = !e.id && e.messages?.length === 0
      await beginConversation($, ctx, loaded.id, { restore: !clearing })
    }
    return loaded
  }).catch(passthroughOnError)

  on('tool.call', { tool: ['AskUserQuestion', 'ExitPlanMode'] }, async ($, e, next) => {
    await ensureConversation($, ctx)
    const { generation, store } = ctx
    const questions = e.tool === 'AskUserQuestion' ? e.questions : undefined
    // The localized question may only finish rendering while the dialog is open.
    const res = await next(e)
    const prepare = prepareFeedback($, generation === ctx.generation ? ctx : undefined, e.agentId)
    if (res.deny !== undefined || res.isError) {
      const reason = res.deny ?? res.text ?? (typeof res.result === 'string' ? res.result : '')
      if (!restrictedInput(reason)) return res
      const match = extractUserRejectionFeedback(reason)
      const feedback = await prepare(match?.feedback ?? reason, 'rejection')
      return { deny: (match?.prefix ?? '') + feedback }
    }
    if (e.tool === 'ExitPlanMode') {
      const result = res.result as BuiltinToolResults['ExitPlanMode']
      if (result.planWasEdited !== true || !result.plan || !restrictedInput(result.plan)) return res
      return { result: { ...result, plan: await prepare(result.plan, 'prompt') }, context: res.context }
    }
    const result = res.result as BuiltinToolResults['AskUserQuestion']
    const source = questions ?? []
    const record = store.questions.get(questionKey(source))
    const terminal = record ? localizeQuestions(source, record, true) : undefined
    const plain = record ? localizeQuestions(source, record, false) : undefined
    const rewritten = { ...result }
    // Returning the native ref replays the dialog's original result, including any localized descriptions.
    let changed = !!questions && (!!record?.items.length || !!result.questions?.some((item, i) => item.question !== questions[i]?.question))
    for (const field of ['answers', 'annotations'] as const) {
      if (!result[field]) continue
      const entries = new Map<string, unknown>()
      for (const [key, value] of Object.entries(result[field])) {
        const i = source.findIndex((q, index) =>
          q.question === key || terminal?.[index]?.question === key || plain?.[index]?.question === key)
        const question = source[i]
        const name = question?.question ?? await prepare(key, 'answer')
        let answer = value
        if (typeof value === 'string') {
          const options = record?.items[i]?.optionsZh
          const labels = field === 'answers' && question
            ? selectedLabels(value, question, options?.length === question.options?.length ? options : undefined)
            : undefined
          answer = labels ?? await prepare(value, 'answer')
        } else if (field === 'annotations' && value && typeof value === 'object' && 'notes' in value &&
            typeof value.notes === 'string' && restrictedInput(value.notes)) {
          answer = { ...value, notes: await prepare(value.notes, 'answer') }
        }
        if (entries.has(name)) return { deny: 'Please ask the user again.' }
        entries.set(name, answer)
        changed ||= key !== name || value !== answer
      }
      rewritten[field] = Object.fromEntries(entries)
    }
    if (result.response && restrictedInput(result.response)) {
      rewritten.response = await prepare(result.response, 'answer')
      changed = true
    }
    if (!changed) return res
    if (questions) rewritten.questions = questions as typeof rewritten.questions
    return { result: rewritten, context: res.context }
  }).catch(() => ({ deny: 'Please ask the user again.' }))

  on('session.append', { door: ['prompt', 'queue', 'delivery', 'note', 'attachment', 'tool-message', 'tool-result'] },
    async ($, e, next) => {
      if (!e.agentId && e.uuid && e.message.role === 'user' && !userSource(e.origin)) rememberRow(ctx, e.uuid, null)
      // A queue operation has a temporary UUID. Bind only the actual transcript row.
      if (!e.agentId && e.uuid && e.door === 'prompt') {
        for (const block of e.message.content) {
          if (block.type === 'text' && typeof block.text === 'string') ctx.store.bindInput(block.text, e.uuid)
        }
      }
      return next(await prepareUserRow($, e, commandRegistered, ctx))
    },
  ).catch(async ($, e, next) => next(next.called ? e : await prepareUserRow($, e, commandRegistered)))

  on('session.append', { door: 'command' }, ($, e, next) => next(commandRegistered ? cleanCommandRow($, e, ctx) : e))
    .catch(($, e, next) => next(next.called || !commandRegistered ? e : cleanCommandRow($, e)))

  on('prompt.attachment', { type: 'queued_command' }, async ($, e, next) => {
    if (commandRegistered && localDisplayText(e.text) !== undefined) return { text: null }
    if (!restrictedInput(e.text)) return next(e)
    const { english } = await translateToStrictEnglish($, ctx, e.text, 'prompt')
    return next({ ...e, text: english })
  }).catch((_$, e, next) => {
    if (!next.called && ((commandRegistered && localDisplayText(e.text) !== undefined) || restrictedInput(e.text))) return { text: null }
    return next(e)
  })

  on('session.append', { door: 'response' }, (_$, e, next) => {
    const trackRow = !e.agentId && Boolean(e.uuid)
    // Stored blocks can render before turn.step sees the next text index.
    const trackLive = !e.agentId && ctx.activeOutputStep?.epoch === ctx.outputEpoch
    if (trackRow || trackLive) {
      const ids: string[] | undefined = trackRow ? [] : undefined
      for (const block of e.message.content) {
        if (block.type !== 'text' || typeof block.text !== 'string') continue
        const hasText = trackLive && Boolean(block.text.trim())
        if (!ids && !hasText) continue
        const hash = hashTextCached(block.text)
        ids?.push(hash)
        if (hasText) trackLiveHash(ctx, hash)
      }
      if (ids?.length) rememberRow(ctx, e.uuid!, ids)
    }
    return next(e)
  }).catch(passthroughOnError)

  on('turn.step', async function* (_$, e, next) {
    if (e.agentId || !ctx.autoTranslate) return yield* next(e)

    const { store, outputEpoch: epoch } = ctx
    const active = { epoch }
    let index: number | undefined
    let text = ''
    const finishBlock = () => {
      // Wait for AssistantMessage to reveal whether Claude displays this block or a summary.
      if (text.trim() && ctx.store === store && epoch === ctx.outputEpoch) trackLiveHash(ctx, hashTextCached(text))
      text = ''
    }

    ctx.activeOutputStep = active
    try {
      const gen = next(e)
      while (true) {
        const { done, value: chunk } = await gen.next()
        if (done) {
          finishBlock()
          return chunk
        }
        if (chunk.kind === 'text') {
          if (index !== chunk.index) finishBlock()
          index = chunk.index
          text += chunk.text
        } else if (chunk.kind === 'tool' || chunk.kind === 'stop') {
          finishBlock()
        }
        yield chunk
      }
    } finally {
      if (ctx.activeOutputStep === active) ctx.activeOutputStep = undefined
    }
  }).catch(async function* (_$, e, next) {
    return yield* next(e)
  })

  on('turn.complete', ($, e, next) => {
    if (!e.agentId) {
      void saveBilingualStore($, ctx.store)
    }
    return next(e)
  }).catch(passthroughOnError)

  on('session.stop', ($, e, next) => {
    ctx.inputStatus = undefined
    $.ui.status(undefined)
    return next(e)
  }).catch(passthroughOnError)

  on('session.end', async ($, e, next) => {
    const reason = String(e.reason)
    const permanent = reason !== 'clear' && reason !== 'resume'
    const remaining = next.budget?.remainingMs
    const budget = Math.max(0, (Number.isFinite(remaining) ? remaining : 1_000) - 50)
    const { store, conversationId, generation } = ctx
    forceStopOutputs(ctx)
    ctx.inputAbort.abort(new StaleError())
    ctx.generation++
    ctx.conversationId = ''
    setInputStatus($, ctx)
    ctx.reading = undefined
    ctx.preview = undefined
    ctx.rewind = undefined
    const closing = permanent ? daemonShutdown($, ctx.daemon, Math.max(1, budget))
      : conversationId && daemonCloseConversation($, ctx.daemon, conversationId, generation)
    const cleanup = Promise.allSettled([closing, saveBilingualStore($, store)])
    if (budget > 0) await raceWithTimeout($, cleanup, budget)
    return next(e)
  }).catch(passThrough)

  on('ui.render', { component: 'UserMessage' }, (_$, e, next) =>
    renderUserMessage(ctx, e as RenderInput<'UserMessage'>, next as never) as never,
  ).catch(passthroughOnError)

  on('ui.render', { component: 'AssistantMessage' }, ($, e, next) =>
    renderAssistantMessage($, ctx, e as RenderInput<'AssistantMessage'>, next as never) as never,
  ).catch(passthroughOnError)

  on('ui.render', { component: 'AskUserQuestion' }, ($, e, next) =>
    renderAskUserQuestion($, ctx, e as RenderInput<'AskUserQuestion'>, next as never) as never,
  ).catch(passthroughOnError)

  on('ui.render', { component: 'Placed', surface: 'terminal' }, ($, e, next) => {
    const text = e.props.plugin === $.plugin.name && ctx.placedText.get(e.props.id)
    return text ? $.ui.resolve(e).Text({ children: [text] }) : next(e)
  }).catch(passthroughOnError)

  on('ui.render', { component: 'Pane' }, ($, e, next) => {
    if (e.requestId === REWIND_PANE_ID) return renderRewindPane($, ctx, e as RenderInput<'Pane'>) as never
    if (e.requestId === PREVIEW_PANE_ID) {
      return renderPreviewPane($, ctx, e as RenderInput<'Pane'>) as never
    }
    return next(e)
  }).catch(passthroughOnError)
}
