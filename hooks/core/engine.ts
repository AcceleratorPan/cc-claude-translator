import type { SessionMessage } from 'claude-code'
import {
  findForbiddenChinese,
  formatForbiddenSummary,
  hashTextCached,
  needsOutputTranslation,
  normalizeEnglishAsciiTypography,
  restrictedInput,
} from './cjk'
import {
  DaemonRequestError,
  daemonCancelRequest,
  daemonTranslateInput,
  daemonTranslateOutput,
  daemonTranslateOutputBatch,
  daemonTranslateOutputStream,
  daemonTranslateQuestions,
  type BatchBlock,
  type ConversationRequest,
  type DaemonState,
} from './daemon-client'
import { BilingualStore, loadBilingualStore, scheduleSave } from './store'
import type {
  $,
  BackendName,
  ConfirmMode,
  ContextEntry,
  DisplayMode,
  FailoverInfo,
  InputKind,
  PreviewSession,
  TranslatorOptions,
} from './types'

export const PREVIEW_PANE_ID = 'prompt-preview'

export type TranslatorCtx = {
  options: TranslatorOptions
  confirmMode: ConfirmMode
  store: BilingualStore
  liveBlockHashes: Set<string>
  displayMode: DisplayMode
  conversationId: string
  generation: number
  outputEpoch: number
  outputQueue: { hash: string; text: string; isSummary?: boolean }[]
  outputPumpRunning: boolean
  invalidatePending?: boolean
  activeOutputStep?: { epoch: number }
  autoTranslate: boolean
  submitChain: Promise<unknown>
  inputAbort: AbortController
  preview?: PreviewSession
  knownFullscreen?: boolean
  daemon: DaemonState
  inFlightOutputs: Map<string, Promise<void>>
  inFlightQuestions: Set<string>
  inputStatus?: string
  failoverNotifiedAt: number
}

export function showLocalText($: $, text: string) {
  let part = ''
  for (const line of text.split(/(?<=\n)/)) {
    if (part && part.length + line.length > 1000) {
      $.ui.log(part)
      part = ''
    }
    if (line.length <= 1000) {
      part += line
      continue
    }
    for (const char of line) {
      if (part.length + char.length > 1000) {
        $.ui.log(part)
        part = ''
      }
      part += char
    }
  }
  if (part) $.ui.log(part)
}

export function displayMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function updateTranslationStatus($: $, ctx: TranslatorCtx) {
  $.ui.status(ctx.inputStatus ?? (ctx.inFlightOutputs.size ? 'Preparing the alternate view…' : undefined))
}

export class StaleError extends Error {
  constructor() {
    super('The session changed. Send the prompt again.')
  }
}

export function forceStopOutputs(ctx: TranslatorCtx) {
  ctx.autoTranslate = false
  ctx.outputEpoch++
  ctx.outputQueue.length = 0
  ctx.outputPumpRunning = false
  for (const [hash, record] of ctx.store.outputs) {
    if (record.status === 'pending' || record.status === 'streaming') ctx.store.outputs.delete(hash)
  }
  for (const key of ctx.inFlightQuestions) ctx.store.questions.delete(key)
  ctx.inFlightQuestions = new Set()
  ctx.inFlightOutputs.clear()
  ctx.liveBlockHashes.clear()
}

export async function beginConversation(
  $: $, ctx: TranslatorCtx, sessionId: string, { restore, rewind }: { restore: boolean; rewind?: boolean },
) {
  if (!rewind && sessionId === ctx.conversationId && ctx.store.sessionId === sessionId) return
  const keepAuto = !!rewind && ctx.autoTranslate
  forceStopOutputs(ctx)
  ctx.autoTranslate = keepAuto
  ctx.inputAbort.abort(new StaleError())
  ctx.inputAbort = new AbortController()
  ctx.generation++
  const store = rewind ? ctx.store : new BilingualStore()
  store.cursor = undefined
  store.recent = []
  ctx.store = store
  ctx.inFlightOutputs = new Map()
  ctx.liveBlockHashes = new Set()
  if (ctx.preview) void cancelPreview($).catch(() => undefined)
  ctx.preview = undefined
  ctx.inputStatus = undefined
  ctx.submitChain = Promise.resolve()
  ctx.conversationId = sessionId
  if (restore && !rewind) await loadBilingualStore($, store, sessionId)
  else store.sessionId = sessionId
  if (ctx.store !== store) return
  updateTranslationStatus($, ctx)
  $.ui.invalidate('ui.render')
}

export function contextExcerpt(text: string, limit: number): string {
  const clean = text.trim()
  if (clean.length <= limit) return clean
  const head = Math.floor(limit * 0.7)
  return `${clean.slice(0, head)}
…
${clean.slice(-(limit - head - 3))}`
}

export function rememberOpening(store: BilingualStore, rows: readonly { role: string; text: string; toolResults?: readonly unknown[] }[]) {
  const opening = [...store.opening]
  for (const row of rows) {
    if (opening.length >= 2) break
    if (row.role !== 'user' || row.toolResults?.length || !row.text?.trim() || contextExcerpt(row.text, 2_000) === store.summary) continue
    const text = contextExcerpt(row.text, 1_200)
    if (!opening.some(entry => entry.text === text)) opening.push({ id: hashTextCached(row.text), role: 'user', text })
  }
  if (opening.length > store.opening.length) {
    store.opening = opening
    store.dirty = true
  }
}

function hasContextText(row: { role: string; text: string; toolResults?: readonly unknown[] }) {
  return (row.role === 'user' || row.role === 'assistant') && row.text?.trim() && !row.toolResults?.length
}

async function readPromptContext($: $, store: BilingualStore, snapshot?: SessionMessage[]): Promise<ContextEntry[]> {
  const cursor = snapshot ? undefined : store.cursor
  const added = cursor ? await $.session.messages({ after: cursor }).catch(() => undefined) : undefined
  const rows = Array.isArray(added) ? added : snapshot ?? await $.session.messages({ last: store.opening.length >= 2 ? 32 : 4096 }).catch(() => [])
  if (!Array.isArray(rows)) return []
  if (store.opening.length < 2) {
    rememberOpening(store, rows)
    scheduleSave($, store)
  }
  const opening = store.opening.map(row => ({ ...row, id: row.id ?? hashTextCached(row.text), opening: true as const }))
  const summary = store.summary ? { id: 's:' + hashTextCached(store.summary), role: 'summary' as const, text: store.summary } : undefined
  const recent = rows.filter(hasContextText).slice(-8).flatMap(({ role, text }) => {
    const id = hashTextCached(text)
    if (opening.some(entry => entry.id === id || entry.text === contextExcerpt(text, 1_200))) return []
    if (summary && contextExcerpt(text, 2_000) === summary.text) return []
    return [{ id, role, text: contextExcerpt(text, 1_500) }]
  })
  const window = Array.isArray(added) ? [...store.recent, ...recent].slice(-8) : recent
  if (store.cursor === cursor) {
    store.cursor = rows.at(-1)?.uuid ?? (Array.isArray(added) ? cursor : undefined)
    store.recent = window
  }
  return [...opening, ...(summary ? [summary] : []), ...window]
}

async function conversationRequest($: $, ctx: TranslatorCtx, snapshot?: SessionMessage[]): Promise<ConversationRequest> {
  const { conversationId, generation, store } = ctx
  const context = await readPromptContext($, store, snapshot)
  if (generation !== ctx.generation) throw new StaleError()
  return { conversationId, generation, context, summaryId: context.find(entry => entry.role === 'summary')?.id }
}

export function assertZeroChineseOrThrow(text: string, originalText = text): string {
  let clean = normalizeEnglishAsciiTypography(text)
  const preamble = /^here(?: is|'s) (?:the |your )?(?:english |chinese )?(?:translation|translated (?:prompt|text)):\s*/i
  if (!preamble.test(originalText.trimStart())) clean = clean.replace(preamble, '')
  if (!clean) throw new Error('The prepared prompt was empty. Sending was blocked.')
  const forbidden = findForbiddenChinese(clean, 8, { skipCode: true })
  if (forbidden.length > 0) {
    throw new Error(`The prepared prompt still contains restricted characters (${formatForbiddenSummary(forbidden)}).`)
  }
  return clean
}

export function notifyFailover($: $, ctx: TranslatorCtx, info: FailoverInfo | null | undefined) {
  if (!info || info.at === ctx.failoverNotifiedAt) return
  ctx.failoverNotifiedAt = info.at
  $.ui.toast('AGY quota exhausted. Automatically switched to Gemini API.', { timeoutMs: 6_000 })
  $.ui.invalidate('ui.render')
}

export async function translateToStrictEnglish(
  $: $,
  ctx: TranslatorCtx,
  text: string,
  kind: InputKind,
  snapshot?: ConversationRequest,
  timeout?: { signal: AbortSignal; remaining: () => number },
): Promise<{
  english: string
  action: 'translated' | 'polished' | 'unchanged'
  notes: string
  backend: BackendName
  model: string
}> {
  const gen = ctx.generation
  const signal = timeout ? AbortSignal.any([ctx.inputAbort.signal, timeout.signal]) : ctx.inputAbort.signal
  const request = snapshot ?? await conversationRequest($, ctx)
  if (request.generation !== ctx.generation) throw new StaleError()
  const remaining = timeout?.remaining()
  if (remaining !== undefined && remaining <= 0) throw new DaemonRequestError('Input translation timed out', 504, 'TRANSLATION_TIMEOUT')
  let requestId: string | undefined
  const cancel = () => {
    if (requestId) void daemonCancelRequest($, ctx.daemon, requestId)
  }
  const res = await daemonTranslateInput($, ctx.daemon, {
    ...request,
    text,
    kind,
    englishPolicy: ctx.options.englishPolicy,
  }, remaining, id => {
    signal.throwIfAborted()
    requestId = id
    signal.addEventListener('abort', cancel, { once: true })
  }).catch(err => {
    if (!signal.aborted && !(err instanceof DaemonRequestError)) cancel()
    if (gen !== ctx.generation) throw new StaleError()
    throw err
  }).finally(() => signal.removeEventListener('abort', cancel))
  signal.throwIfAborted()
  if (gen !== ctx.generation) throw new StaleError()
  notifyFailover($, ctx, res.failover)
  const english = assertZeroChineseOrThrow(res.english, text)
  return {
    english,
    action: res.action,
    notes: res.notes ?? '',
    backend: res.backend,
    model: res.model,
  }
}

function invalidateThrottled($: $, ctx: TranslatorCtx) {
  if (ctx.invalidatePending) return
  ctx.invalidatePending = true
  void $.clock.sleep(80).then(() => $.ui.invalidate('ui.render')).finally(() => {
    ctx.invalidatePending = false
  }).catch(() => undefined)
}

export function enqueueOutput($: $, ctx: TranslatorCtx, text: string, isSummary?: boolean) {
  const hash = hashTextCached(text)
  if (!needsOutputTranslation(text)) {
    ctx.store.setOutput({ hash, english: text, isSummary, zh: text, status: 'done', backend: 'local', model: 'skip', ts: Date.now() })
    scheduleSave($, ctx.store)
    return
  }
  ctx.store.setOutput({ hash, english: text, isSummary, zh: '', status: 'pending', ts: Date.now() })
  ctx.outputQueue.push({ hash, text, isSummary })
  if (!ctx.outputPumpRunning) void pumpOutputs($, ctx)
}

async function pumpOutputs($: $, ctx: TranslatorCtx) {
  const { outputEpoch: epoch, outputQueue } = ctx
  ctx.outputPumpRunning = true
  try {
    while (epoch === ctx.outputEpoch && outputQueue.length) {
      const first = outputQueue.shift()!
      const group = [first]
      let length = first.text.length
      while (outputQueue.length && length + outputQueue[0]!.text.length <= 12_000) {
        const block = outputQueue.shift()!
        length += block.text.length
        group.push(block)
      }
      if (group.length === 1) {
        await translateOutputBlock($, ctx, first.text, { isSummary: first.isSummary, classicSync: false, epoch })
      } else {
        const blocks = group.map(({ hash, text }) => ({ id: hash, englishText: text }))
        await translateBatch($, ctx, new Map(blocks.map(block => [block.id, block])))
      }
    }
  } finally {
    if (epoch === ctx.outputEpoch) ctx.outputPumpRunning = false
  }
}

async function outputRequest($: $, ctx: TranslatorCtx, rows?: SessionMessage[]) {
  const request = await conversationRequest($, ctx, rows)
  const queued = new Set(ctx.outputQueue.map(block => block.hash))
  request.context = request.context?.filter(row => row.role !== 'assistant' || !row.id ||
    (!ctx.inFlightOutputs.has(row.id) && !queued.has(row.id)))
  return request
}

export async function translateOutputBlock(
  $: $,
  ctx: TranslatorCtx,
  englishText: string,
  opts: { isSummary?: boolean; classicSync: boolean; epoch: number },
): Promise<void> {
  const { epoch } = opts
  if (!englishText.trim() || epoch !== ctx.outputEpoch) return
  const hash = hashTextCached(englishText)
  const { store, inFlightOutputs } = ctx
  const existing = store.outputs.get(hash)
  if (existing?.status === 'done') return
  const running = inFlightOutputs.get(hash)
  if (running) return running

  const record = { hash, english: englishText, isSummary: opts.isSummary, ts: Date.now() }
  if (existing?.status !== 'pending') store.setOutput({ ...record, zh: '', status: 'pending' })

  const job = (async () => {
    try {
      let streamed = ''
      const conversation = await outputRequest($, ctx)
      if (epoch !== ctx.outputEpoch) return
      const request = { ...conversation, englishText, isSummary: opts.isSummary }
      const res = opts.classicSync
        ? await daemonTranslateOutput($, ctx.daemon, request)
        : await daemonTranslateOutputStream($, ctx.daemon, request, chunk => {
            if (ctx.store !== store || epoch !== ctx.outputEpoch) return
            streamed = chunk === null ? '' : streamed + chunk
            store.setOutput({ ...record, zh: streamed, status: streamed ? 'streaming' : 'pending' })
            invalidateThrottled($, ctx)
          })
      if (ctx.store !== store || epoch !== ctx.outputEpoch) return
      const zh = res.zh || streamed
      if (!zh.trim()) throw new Error('The result was empty.')
      notifyFailover($, ctx, res.failover)
      store.setOutput({ ...record, zh, status: 'done', backend: res.backend, model: res.model })
      scheduleSave($, store)
    } catch (err) {
      if (ctx.store !== store || epoch !== ctx.outputEpoch) return
      const msg = displayMessage(err)
      const errorCode = err instanceof DaemonRequestError ? err.errorCode : undefined
      if (errorCode === 'CANCELLED' || errorCode === 'STALE_CONVERSATION') {
        store.outputs.delete(hash)
        ctx.liveBlockHashes.delete(hash)
        return
      }
      const retryAt = await $.clock.now().catch(() => Date.now()) + 30_000
      if (ctx.store !== store || epoch !== ctx.outputEpoch) return
      store.setOutput({
        ...record, zh: '', status: 'error', error: msg,
        retryAt, attempts: (existing?.attempts ?? 0) + 1,
      })
      if (errorCode === 'QUOTA_EXHAUSTED_NO_FALLBACK') {
        $.ui.toast(msg, { timeoutMs: 7_000 })
      }
    } finally {
      if (ctx.store === store && epoch === ctx.outputEpoch) {
        inFlightOutputs.delete(hash)
        if (!inFlightOutputs.size) updateTranslationStatus($, ctx)
        $.ui.invalidate('ui.render')
      }
    }
  })()
  inFlightOutputs.set(hash, job)
  if (inFlightOutputs.size === 1) updateTranslationStatus($, ctx)
  return job
}

export async function translateRounds($: $, ctx: TranslatorCtx, count: number | 'all'): Promise<string | undefined> {
  const { store, outputEpoch: epoch, inFlightOutputs } = ctx
  const current = () => ctx.store === store && ctx.outputEpoch === epoch
  const last = count === 'all' ? 4096 : Math.min(4096, count * 40)
  let rows = await $.session.messages({ last })
  if (typeof count === 'number' && last < 4096 && Array.isArray(rows) && rows.length === last &&
      rows.filter(row => row.role === 'user' && hasContextText(row)).length < count && current()) {
    rows = await $.session.messages({ last: 4096 })
  }
  if (!Array.isArray(rows) || !current()) return

  const rounds: BatchBlock[][] = []
  for (const row of rows) {
    if (!row.text.trim()) continue
    if (row.role === 'user' && !row.toolResults?.length) rounds.push([])
    else if (row.role === 'assistant') rounds.at(-1)?.push({ id: hashTextCached(row.text), englishText: row.text })
  }

  const selected = (count === 'all' ? rounds : rounds.slice(-count)).flat()
  const pending = new Map<string, BatchBlock>()
  for (const block of selected) {
    if (store.outputs.get(block.id)?.status !== 'done' && !inFlightOutputs.has(block.id)) pending.set(block.id, block)
  }
  if (!pending.size) {
    $.ui.toast('No new views to prepare in the selected turns.', { timeoutMs: 3_000 })
    return
  }

  const blocks = [...pending.values()]
  for (const { id, englishText } of blocks) {
    store.setOutput({ hash: id, english: englishText, zh: '', status: 'pending', ts: Date.now() })
  }
  const translated = new Map<string, string>()
  const classic = ctx.knownFullscreen === false
  // A full recent window may start halfway through the conversation.
  const snapshot = last < 4096 && rows.length === last && store.opening.length < 2 ? undefined : rows
  const job = translateBatch($, ctx, pending, snapshot, translated)
  if (!classic) {
    $.ui.toast(`Preparing ${blocks.length} blocks…`, { timeoutMs: 3_000 })
    return
  }
  await job
  if (current()) return selected.flatMap(({ id }) => translated.get(id) ?? []).join('\n\n---\n\n')
}

function translateBatch(
  $: $, ctx: TranslatorCtx, pending: Map<string, BatchBlock>, rows?: SessionMessage[], translated?: Map<string, string>,
) {
  const { store, outputEpoch: epoch, inFlightOutputs } = ctx
  const current = () => ctx.store === store && ctx.outputEpoch === epoch
  const blocks = [...pending.values()]
  const job = (async () => {
    try {
      const request = await outputRequest($, ctx, rows)
      if (!current()) return
      await daemonTranslateOutputBatch($, ctx.daemon, { ...request, blocks }, (id, zh) => {
        const block = pending.get(id)
        if (!current() || !block || !zh.trim()) return
        pending.delete(id)
        translated?.set(id, zh)
        store.setOutput({ hash: id, english: block.englishText, zh, status: 'done', ts: Date.now() })
        $.ui.invalidate('ui.render')
      })
    } catch (err) {
      if (current() && !(err instanceof DaemonRequestError && ['CANCELLED', 'STALE_CONVERSATION'].includes(err.errorCode))) {
        const error = displayMessage(err)
        $.ui.toast(`Could not prepare the alternate view. ${error}`, { timeoutMs: 6_000 })
        if (!translated) {
          const ts = Date.now()
          for (const { id, englishText } of pending.values()) {
            store.setOutput({ hash: id, english: englishText, zh: '', status: 'error', error, ts, retryAt: ts + 30_000, attempts: 1 })
          }
          pending.clear()
        }
      }
    } finally {
      if (current()) {
        for (const { id } of blocks) inFlightOutputs.delete(id)
        for (const id of pending.keys()) {
          store.outputs.delete(id)
          if (!translated) ctx.liveBlockHashes.delete(id)
        }
        scheduleSave($, store)
        updateTranslationStatus($, ctx)
        $.ui.invalidate('ui.render')
      }
    }
  })()
  for (const { id } of blocks) inFlightOutputs.set(id, job)
  updateTranslationStatus($, ctx)
  $.ui.invalidate('ui.render')
  return job
}

export function startQuestionTranslation($: $, ctx: TranslatorCtx, key: string, questions: unknown[]) {
  const { store, inFlightQuestions, outputEpoch } = ctx
  if (inFlightQuestions.has(key) || store.questions.has(key)) return
  inFlightQuestions.add(key)
  store.setQuestions({ hash: key, status: 'pending', items: [], ts: Date.now() })
  void (async () => {
    try {
      const request = await conversationRequest($, ctx)
      if (outputEpoch !== ctx.outputEpoch) return
      const res = await daemonTranslateQuestions($, ctx.daemon, { ...request, questions })
      if (outputEpoch !== ctx.outputEpoch) return
      notifyFailover($, ctx, res.failover)
      store.setQuestions({ hash: key, status: 'done', items: res.items, ts: Date.now() })
      scheduleSave($, store)
    } catch (err) {
      if (outputEpoch !== ctx.outputEpoch) return
      const error = displayMessage(err)
      store.setQuestions({ hash: key, status: 'error', items: [], error, ts: Date.now() })
      $.ui.toast(`Could not prepare the question view. ${error}`, { timeoutMs: 4_000 })
    } finally {
      inFlightQuestions.delete(key)
      if (outputEpoch === ctx.outputEpoch) $.ui.invalidate('ui.render')
    }
  })()
}

export async function confirmPreview($: $, ctx: TranslatorCtx) {
  const preview = ctx.preview
  if (!preview) return
  const candidate = preview.draft.trim()
  if (!candidate) {
    preview.error = 'Enter a prompt to send.'
    $.ui.invalidate('ui.render')
    return
  }
  if (restrictedInput(candidate)) {
    preview.error = 'Remove restricted characters before sending.'
    $.ui.invalidate('ui.render')
    return
  }
  await $.ui.close({ id: PREVIEW_PANE_ID, value: { action: 'send', text: candidate } } as Parameters<$['ui']['close']>[0])
}

export async function cancelPreview($: $) {
  await $.ui.close({ id: PREVIEW_PANE_ID, value: { action: 'cancel' } } as Parameters<$['ui']['close']>[0])
}

export async function retranslatePreview($: $, ctx: TranslatorCtx) {
  const preview = ctx.preview
  if (!preview || preview.retranslating) return
  preview.retranslating = true
  preview.error = undefined
  $.ui.invalidate('ui.render')
  try {
    const fresh = await translateToStrictEnglish($, ctx, preview.rawInput, 'prompt')
    if (ctx.preview === preview) {
      preview.english = fresh.english
      preview.draft = fresh.english
      preview.action = fresh.action
      preview.notes = fresh.notes
    }
  } catch (err) {
    if (ctx.preview === preview) preview.error = displayMessage(err)
  } finally {
    if (ctx.preview === preview) preview.retranslating = false
    $.ui.invalidate('ui.render')
  }
}

export async function runPreviewDialog(
  $: $,
  ctx: TranslatorCtx,
  rawInput: string,
  initial: { english: string; action: 'translated' | 'polished' | 'unchanged'; notes: string },
): Promise<{ action: 'send'; text: string } | { action: 'cancel' }> {
  const preview: PreviewSession = {
    rawInput,
    english: initial.english,
    draft: initial.english,
    action: initial.action,
    notes: initial.notes,
    resolve: () => undefined,
    onRetranslate: async () => undefined,
  }

  ctx.preview = preview
  try {
    const opened = await $.ui.open({
      id: PREVIEW_PANE_ID,
      title: 'Confirm English Prompt',
      focus: true,
      closeOnEscape: true,
      holdToasts: true,
      rows: 12,
      wait: true,
    } as Parameters<$['ui']['open']>[0])

    if (!opened.isPlaced) {
      const choice = await $.ui
        .ask(`Send this English prompt to Claude?\n\n${initial.english}`, ['Send to Claude', 'Cancel'])
        .catch(() => 'Cancel')
      return choice === 'Send to Claude' ? { action: 'send', text: initial.english } : { action: 'cancel' }
    }

    const val = (opened as { value?: { action?: string; text?: string } }).value
    if (val?.action === 'send' && typeof val.text === 'string') {
      return { action: 'send', text: val.text }
    }
    return { action: 'cancel' }
  } finally {
    if (ctx.preview === preview) ctx.preview = undefined
  }
}

export async function translateStringsDeep(
  $: $, ctx: TranslatorCtx, value: unknown, kind: InputKind, originals: ReadonlyMap<string, string> = new Map(),
): Promise<unknown> {
  const translated = new Map<string, string>()
  const generation = ctx.generation
  let snapshot: ConversationRequest | undefined

  async function translate(text: string) {
    if (generation !== ctx.generation) throw new StaleError()
    const original = originals.get(text) ?? text
    if (!restrictedInput(original)) return original
    const cached = translated.get(original)
    if (cached !== undefined) return cached
    snapshot ??= await conversationRequest($, ctx)
    const { english } = await translateToStrictEnglish($, ctx, original, kind, snapshot)
    translated.set(original, english)
    return english
  }

  async function visit(item: unknown): Promise<unknown> {
    if (typeof item === 'string') return translate(item)
    if (Array.isArray(item)) {
      const out: unknown[] = []
      for (const member of item) out.push(await visit(member))
      return out
    }
    if (item && typeof item === 'object') {
      const entries = new Map<string, unknown>()
      for (const [key, member] of Object.entries(item)) {
        const name = await translate(key)
        if (entries.has(name)) throw new Error('Two answers have the same key.')
        entries.set(name, await visit(member))
      }
      return Object.fromEntries(entries)
    }
    return item
  }

  return visit(value)
}
