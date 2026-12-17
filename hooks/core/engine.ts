import type { SessionMessage } from 'claude-code'
import {
  hashTextCached,
  needsOutputTranslation,
  clearHashCache,
  restrictedInput,
} from './text-guard'
import {
  DaemonRequestError,
  daemonCloseConversation,
  daemonTranslateInput,
  daemonTranslateOutput,
  daemonTranslateOutputBatch,
  daemonTranslateOutputStream,
  daemonTranslateQuestions,
  notifyFailover,
  type BatchBlock,
  type ConversationRequest,
  type DaemonState,
} from './daemon-client'
import { BilingualStore, loadBilingualStore, outputKey, saveBilingualStore, scheduleSave } from './store'
import type {
  $,
  AgyCheckpoint,
  BackendName,
  ContextEntry,
  InputKind,
  PreviewSession,
  TranslatorOptions,
} from './types'

export const PREVIEW_PANE_ID = 'prompt-preview'
const PREAMBLE_RE = /^here(?: is|'s) (?:the |your )?(?:english |chinese )?(?:translation|translated (?:prompt|text)):\s*/i
const GLOBAL_ERROR_CODES = new Set([
  'QUOTA_EXHAUSTED', 'QUOTA_EXHAUSTED_NO_FALLBACK', 'AUTH_REQUIRED', 'CONFIG_ERROR', 'DAEMON_START_FAILED',
])

export type TranslatorCtx = {
  options: TranslatorOptions
  store: BilingualStore
  liveBlockHashes: Set<string>
  conversationId: string
  generation: number
  starting?: Promise<void>
  agyCheckpoint?: AgyCheckpoint
  rewind?: { choices: { handle: string; draft: string; sent: string }[]; start: number; maxStart: number }
  reading?: { cursor?: string; promise: Promise<ContextEntry[]> }
  outputEpoch: number
  outputQueue: BatchBlock[]
  outputAbort: AbortController
  manualReads: number
  retryTimer?: { cancel: () => void; at: number }
  rowBlocks: Map<string, { ids: string[]; pending: boolean; epoch?: number } | null>
  summaries: Map<string, string>
  outputPumpRunning: boolean
  invalidatePending?: boolean
  activeOutputStep?: { epoch: number }
  autoTranslate: boolean
  submitChain: Promise<unknown>
  inputAbort: AbortController
  preview?: PreviewSession
  daemon: DaemonState
  inFlightOutputs: Map<string, Promise<void>>
  inFlightQuestions: Set<string>
  inputStatus?: string
}

export async function raceWithTimeout($: $, work: Promise<unknown>, ms: number) {
  const timer = new AbortController()
  try {
    await Promise.race([work, $.clock.sleep(ms, { signal: timer.signal })])
  } finally {
    timer.abort()
  }
}

export function showLocalText($: $, text: string) {
  if (!text) return
  if (text.length <= 1000) {
    $.ui.log(text)
    return
  }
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
    let offset = 0
    while (offset < line.length) {
      const room = 1000 - part.length
      if (line.length - offset <= room) {
        part += line.slice(offset)
        break
      }
      let end = offset + room
      const code = line.charCodeAt(end - 1)
      const next = line.charCodeAt(end)
      if (code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--
      part += line.slice(offset, end)
      $.ui.log(part)
      part = ''
      offset = end
    }
  }
  if (part) $.ui.log(part)
}

export function displayMessage(error: unknown): string {
  // Provider errors can quote the request or include internal instructions.
  if (error instanceof DaemonRequestError) {
    switch (error.errorCode) {
      case 'QUOTA_EXHAUSTED':
      case 'QUOTA_EXHAUSTED_NO_FALLBACK': return 'Usage limit reached. Try again later.'
      case 'AUTH_REQUIRED': return 'Sign in and try again.'
      case 'CONFIG_ERROR': return 'Check your settings and try again.'
      case 'DAEMON_READY_TIMEOUT':
      case 'TRANSLATION_TIMEOUT': return 'Request timed out. Try again.'
      case 'RED_LINE_CJK_REMAINING': return 'Review the prompt and try again.'
    }
  }
  return 'Request failed. Try again.'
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
  ctx.invalidatePending = false
  ctx.outputEpoch++
  ctx.outputAbort.abort()
  ctx.outputAbort = new AbortController()
  ctx.manualReads = 0
  ctx.retryTimer?.cancel()
  ctx.retryTimer = undefined
  ctx.outputQueue.length = 0
  ctx.outputPumpRunning = false
  ctx.store.active.clear()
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
  if (ctx.conversationId) {
    void daemonCloseConversation($, ctx.daemon, ctx.conversationId, ctx.generation)
    if (!rewind) void saveBilingualStore($, ctx.store)
  }
  ctx.reading = undefined
  ctx.agyCheckpoint = undefined
  ctx.rewind = undefined
  ctx.rowBlocks.clear()
  if (!rewind) ctx.summaries.clear()
  clearHashCache()
  ctx.inputAbort = new AbortController()
  ctx.generation++
  const store = rewind ? ctx.store : new BilingualStore()
  store.cursor = undefined
  store.recent = []
  ctx.store = store
  if (ctx.preview) void cancelPreview($).catch(() => undefined)
  ctx.preview = undefined
  ctx.inputStatus = undefined
  ctx.submitChain = Promise.resolve()
  ctx.conversationId = sessionId
  const generation = ctx.generation
  if (restore && !rewind) await loadBilingualStore($, store, sessionId)
  else store.sessionId = sessionId
  if (generation !== ctx.generation) return
  updateTranslationStatus($, ctx)
  if (!rewind) {
    scheduleSave($, store)
    $.ui.invalidate('ui.render')
  }
}

export async function finishRewind($: $, ctx: TranslatorCtx, selection?: { kept: SessionMessage[]; draft: string }) {
  const { conversationId: id, store } = ctx
  await beginConversation($, ctx, id, { restore: false, rewind: true })
  const { generation } = ctx
  // Native session.load supplies handles only. Read the bound transcript before trimming the cache.
  const rows = selection?.kept ?? await $.session.messages({ id })
  if (ctx.generation !== generation || !Array.isArray(rows)) return
  const inputs = selection ? [] : [...store.inputs.values()]
  const kept = new Set(rows.filter(row => row.role === 'assistant').map(row => row.handle ?? row.uuid))
  for (const uuid of ctx.summaries.keys()) if (!kept.has(uuid)) ctx.summaries.delete(uuid)
  store.pruneToMessages(rows, new Set([...ctx.summaries.values()].map(text => hashTextCached(text))))
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!
    const handle = row.role === 'user' ? row.handle : undefined
    const checkpoint = handle && store.inputs.get(handle)?.agyCheckpoint
    if (checkpoint) {
      ctx.agyCheckpoint = checkpoint
      break
    }
  }
  if (!store.summary || !rows.some(row => row.role === 'user' && contextExcerpt(row.text, 2_000) === store.summary)) {
    store.summary = undefined
    store.opening = []
  }
  $.ui.invalidate('ui.render')
  await saveBilingualStore($, store)
  if (generation !== ctx.generation) return
  if (selection) return $.prompt.fill({ text: selection.draft })
  if (!inputs.length) return
  const { text } = await $.prompt.read()
  const original = inputs.find(input => input.refinedEnglish === text && input.rawInput !== text && (!input.uuid || !store.inputs.has(input.uuid)))
  if (!original) return
  // The native picker refuses fills until the session.load hook returns.
  $.clock.after(50, async () => {
    try {
      const draft = await $.prompt.read()
      if (generation === ctx.generation && draft.text === text) await $.prompt.fill({ text: original.rawInput })
    } catch {
      // The session may have closed while the picker was dismissing.
    }
  })
}

export function contextExcerpt(text: string, limit: number): string {
  const clean = text.trim()
  if (clean.length <= limit) return clean
  const head = Math.floor(limit * 0.7)
  return `${clean.slice(0, head)}\n…\n${clean.slice(-(limit - head - 3))}`
}

export function rememberOpening<T extends { role: string; text: string; toolResults?: readonly unknown[] }>(
  store: BilingualStore,
  rows: readonly T[],
  filter?: (row: T) => boolean,
) {
  const opening = [...store.opening]
  for (const row of rows) {
    if (opening.length >= 2) break
    if ((filter && !filter(row)) || row.role !== 'user' || row.toolResults?.length || !row.text?.trim()) continue
    if (store.summary && contextExcerpt(row.text, 2_000) === store.summary) continue
    const text = contextExcerpt(row.text, 1_200)
    if (!opening.some(entry => entry.text === text)) opening.push({ id: 'u:' + hashTextCached(row.text), role: 'user', text })
  }
  if (opening.length > store.opening.length) {
    store.opening = opening
    store.dirty = true
  }
}

export function recordSummary(ctx: TranslatorCtx, uuid: string, text: string): boolean {
  if (ctx.summaries.get(uuid) === text) return false
  ctx.summaries.set(uuid, text)
  if (ctx.summaries.size > 400) ctx.summaries.delete(ctx.summaries.keys().next().value!)
  const idx = ctx.store.recent.findIndex(entry => entry.uuid === uuid)
  if (idx >= 0) {
    ctx.store.recent[idx] = {
      uuid,
      id: 'a:' + hashTextCached(text),
      role: 'assistant',
      text: contextExcerpt(text, 1_500),
    }
  }
  return true
}

function hasContextText(row: { role: string; text: string; toolResults?: readonly unknown[] }) {
  return (row.role === 'user' || row.role === 'assistant') && row.text?.trim() && !row.toolResults?.length
}

async function readPromptContext($: $, ctx: TranslatorCtx, retry = true): Promise<ContextEntry[]> {
  const { store, generation } = ctx
  const last = store.opening.length >= 2 ? 32 : 4096
  const { cursor, contextEpoch } = store
  const added = cursor ? await $.session.messages({ after: cursor }).catch(() => undefined) : undefined
  if (generation !== ctx.generation) throw new StaleError()
  const rows = Array.isArray(added) ? added : await $.session.messages({ last }).catch(() => [])
  if (generation !== ctx.generation) throw new StaleError()
  if (contextEpoch !== store.contextEpoch) {
    if (!retry) throw new StaleError()
    return ctx.reading?.promise ?? readPromptContext($, ctx, false)
  }
  if (!Array.isArray(rows) || store.cursor !== cursor) return []
  const isVisible = (row: { uuid?: string }) => !row.uuid || ctx.rowBlocks.get(row.uuid) !== null
  if (!Array.isArray(added)) store.truncated = rows.length >= last
  if (store.opening.length < 2 && !store.truncated) {
    rememberOpening(store, rows, isVisible)
    scheduleSave($, store)
  }
  const opening = store.opening.map(row => ({ ...row, id: row.id?.startsWith('u:') ? row.id : 'u:' + (row.id ?? hashTextCached(row.text)), opening: true as const }))
  const summary = store.summary ? { id: 's:' + hashTextCached(store.summary), role: 'summary' as const, text: store.summary } : undefined
  const tail: typeof rows = []
  for (let i = rows.length - 1; i >= 0 && tail.length < 8; i--) {
    const row = rows[i]!
    if (isVisible(row) && hasContextText(row)) tail.push(row)
  }
  tail.reverse()
  const recent: typeof store.recent = []
  for (const { role, text, uuid } of tail) {
    const displayed = role === 'assistant' && uuid ? ctx.summaries.get(uuid) : undefined
    const body = displayed ?? text
    const id = role[0] + ':' + hashTextCached(body)
    if (role === 'user' && opening.length) {
      const openingText = contextExcerpt(body, 1_200)
      if (opening.some(entry => entry.id === id || entry.text === openingText)) continue
    }
    if (summary && contextExcerpt(body, 2_000) === summary.text) continue
    const ids = !displayed && uuid ? ctx.rowBlocks.get(uuid)?.ids : undefined
    const blockIds = ids && ids.length > 1 ? ids : undefined
    recent.push({ ...(uuid && { uuid }), id, role, text: contextExcerpt(body, 1_500), ...(blockIds && { blockIds }) })
  }
  const window = Array.isArray(added) ? [...store.recent, ...recent].slice(-8) : recent
  store.cursor = rows.at(-1)?.uuid ?? (Array.isArray(added) ? cursor : undefined)
  store.recent = window
  // Keep pending rows behind the cursor until the UI identifies the displayed text.
  const visible = window.filter(entry => !entry.uuid || !ctx.rowBlocks.get(entry.uuid)?.pending)
  return [...opening, ...(summary ? [summary] : []), ...visible.map(({ uuid: _, ...entry }) => entry)]
}

function consumeCheckpoint(ctx: TranslatorCtx, request: ConversationRequest) {
  if (request.agyCheckpoint && !request.ephemeral && request.generation === ctx.generation && ctx.agyCheckpoint === request.agyCheckpoint) {
    ctx.agyCheckpoint = undefined
  }
  request.agyCheckpoint = undefined
}

export async function ensureConversation($: $, ctx: TranslatorCtx) {
  if (ctx.conversationId) return
  if (ctx.starting) await ctx.starting.catch(() => undefined)
  if (ctx.conversationId) return
  const generation = ctx.generation
  const id = await $.session.id().catch(() => '')
  if (id && generation === ctx.generation && !ctx.conversationId) {
    await beginConversation($, ctx, id, { restore: true })
  }
}

export async function conversationRequest($: $, ctx: TranslatorCtx, agentId?: string): Promise<ConversationRequest> {
  await ensureConversation($, ctx)
  const { conversationId, generation, store, agyCheckpoint } = ctx
  if (agentId) return { conversationId, generation, context: [], ephemeral: true }
  let reading = ctx.reading
  if (!reading || reading.cursor !== store.cursor) {
    reading = { cursor: store.cursor, promise: readPromptContext($, ctx) }
    ctx.reading = reading
  }
  let context
  try {
    context = await reading.promise
  } finally {
    if (ctx.reading === reading) ctx.reading = undefined
  }
  if (generation !== ctx.generation) throw new StaleError()
  return { conversationId, generation, agyCheckpoint, context, summaryId: context.find(entry => entry.role === 'summary')?.id }
}

export function assertZeroChineseOrThrow(clean: string): string {
  if (!clean?.trim()) throw new Error('The prepared prompt was empty. Sending was blocked.')
  if (restrictedInput(clean)) throw new DaemonRequestError('Invalid prompt', 422, 'RED_LINE_CJK_REMAINING')
  return clean
}

export async function translateToStrictEnglish(
  $: $,
  ctx: TranslatorCtx,
  text: string,
  kind: InputKind,
  snapshot?: ConversationRequest,
  timeout?: { signal?: AbortSignal; remaining?: () => number },
): Promise<{
  english: string
  action: 'translated' | 'polished' | 'unchanged'
  notes: string
  backend: BackendName
  model: string
  agyCheckpoint?: AgyCheckpoint
  snapshot: ConversationRequest
}> {
  const signal = timeout?.signal ? AbortSignal.any([ctx.inputAbort.signal, timeout.signal]) : ctx.inputAbort.signal
  const request = snapshot ?? await conversationRequest($, ctx)
  if (request.generation !== ctx.generation) throw new StaleError()
  signal.throwIfAborted()
  const remaining = timeout?.remaining?.()
  if (remaining !== undefined && remaining <= 0) throw new DaemonRequestError('Input translation timed out', 504, 'TRANSLATION_TIMEOUT')
  const res = await daemonTranslateInput($, ctx.daemon, {
    ...request,
    text,
    kind,
    englishPolicy: ctx.options.englishPolicy,
  }, remaining, signal)
  signal.throwIfAborted()
  if (request.generation !== ctx.generation) throw new StaleError()
  consumeCheckpoint(ctx, request)
  notifyFailover($, ctx.daemon, res.failover)
  if (typeof res.english !== 'string' || !res.english.trim()) throw new Error('The prepared prompt was empty.')
  const draft = res.action === 'unchanged' && !restrictedInput(text) ? text : res.english
  const english = assertZeroChineseOrThrow(PREAMBLE_RE.test(text.trimStart()) ? draft : draft.replace(PREAMBLE_RE, ''))
  return {
    english,
    action: res.action,
    notes: res.notes ?? '',
    backend: res.backend,
    model: res.model,
    agyCheckpoint: res.agyCheckpoint,
    snapshot: request,
  }
}

function invalidateThrottled($: $, ctx: TranslatorCtx) {
  if (ctx.invalidatePending) return
  ctx.invalidatePending = true
  const { signal } = ctx.outputAbort
  void $.clock.sleep(80, { signal }).then(() => {
    if (signal.aborted) return
    ctx.invalidatePending = false
    $.ui.invalidate('ui.render')
  }).catch(() => undefined)
}

function takeGroup(queue: BatchBlock[]) {
  let size = 0
  let count = 0
  for (const block of queue) {
    size += block.englishText.length + block.id.length + 32
    if (count && (size > 12_000 || count === 20 || block.isSummary)) break
    count++
    if (block.isSummary) break
  }
  return queue.splice(0, count)
}

function pendingRecord(store: BilingualStore, { id: hash, englishText: english, isSummary }: BatchBlock) {
  const attempts = store.getOutput(hash, isSummary)?.attempts
  store.setOutput({ hash, english, isSummary, attempts, zh: '', status: 'pending', ts: Date.now() })
}

function enqueueOutput($: $, ctx: TranslatorCtx, text: string, isSummary?: boolean) {
  if (!needsOutputTranslation(text)) return
  const block = { id: hashTextCached(text), englishText: text, isSummary }
  pendingRecord(ctx.store, block)
  ctx.outputQueue.push(block)
  if (!ctx.outputPumpRunning) void pumpOutputs($, ctx)
}

async function pumpOutputs($: $, ctx: TranslatorCtx) {
  const { outputEpoch: epoch, outputQueue } = ctx
  ctx.outputPumpRunning = true
  try {
    while (epoch === ctx.outputEpoch && outputQueue.length) {
      await startOutputs($, ctx, takeGroup(outputQueue))
    }
  } finally {
    if (epoch === ctx.outputEpoch) ctx.outputPumpRunning = false
  }
}

function scheduleRetry($: $, ctx: TranslatorCtx) {
  if (!ctx.autoTranslate) return
  let at = Infinity
  for (const record of ctx.store.active.values()) {
    if (record.retryAt) at = Math.min(at, record.retryAt)
  }
  if (!Number.isFinite(at) || (ctx.retryTimer && ctx.retryTimer.at <= at)) return
  ctx.retryTimer?.cancel()
  const timer = $.clock.after(Math.max(0, at - Date.now()), () => {
    ctx.retryTimer = undefined
    for (const record of ctx.store.active.values()) {
      if (record.retryAt && record.retryAt <= Math.max(at, Date.now())) enqueueOutput($, ctx, record.english, record.isSummary)
    }
    scheduleRetry($, ctx)
  })
  ctx.retryTimer = { at, cancel: () => timer.cancel() }
}

export function translateOutputBlock(
  $: $, ctx: TranslatorCtx, englishText: string, opts: { isSummary?: boolean; classicSync: boolean },
) {
  if (!opts.classicSync) return enqueueOutput($, ctx, englishText, opts.isSummary)
  if (!needsOutputTranslation(englishText)) return
  return startOutputs($, ctx, [{ id: hashTextCached(englishText), englishText, isSummary: opts.isSummary }], true)
}

function startOutputs(
  $: $, ctx: TranslatorCtx, blocks: BatchBlock[], classicSync = false, manual?: Map<string, string>,
) {
  const { store, inFlightOutputs, outputQueue, outputAbort: { signal } } = ctx
  const queue = [...blocks]
  const discard = ({ id, isSummary }: BatchBlock) => {
    store.active.delete(outputKey(id, isSummary))
    ctx.liveBlockHashes.delete(id)
  }
  const job = (async () => {
    let snapshot: ConversationRequest
    try {
      snapshot = await conversationRequest($, ctx)
    } catch (err) {
      if (signal.aborted) return
      blocks.forEach(discard)
      if (!(err instanceof StaleError)) $.ui.toast('Could not read the conversation.', { timeoutMs: 6_000 })
      $.ui.invalidate('ui.render')
      return
    }
    while (!signal.aborted && queue.length) {
      const group = manual ? takeGroup(queue) : queue.splice(0)
      const pending = new Map(group.map(block => [block.id, block]))
      const upcoming = outputQueue.length && snapshot.context?.length ? new Set(outputQueue.map(block => block.id)) : undefined
      const excluded = (id: string) => inFlightOutputs.has(id) || inFlightOutputs.has(outputKey(id, true)) || Boolean(upcoming?.has(id))
      const context = snapshot.context?.filter(row => row.role !== 'assistant' ||
        (!excluded(row.id!.slice(2)) && !row.blockIds?.some(excluded)))
      const request = { ...snapshot, context }
      const complete = (id: string, zh: string, info?: { backend: BackendName; model: string }) => {
        const block = pending.get(id)
        if (signal.aborted || !block || !zh?.trim()) return
        pending.delete(id)
        manual?.set(outputKey(id, block.isSummary), zh)
        store.setOutput({
          hash: id, english: block.englishText, isSummary: block.isSummary, zh, status: 'done',
          backend: info?.backend, model: info?.model, ts: Date.now(),
        })
        if (pending.size) invalidateThrottled($, ctx)
      }
      try {
        const first = group[0]!
        if (group.length === 1 && (!manual || first.isSummary || first.englishText.length > 12_000)) {
          const { id, englishText, isSummary } = first
          const params = { ...request, englishText, isSummary }
          const activeKey = outputKey(id, isSummary)
          let streamed = ''
          const result = classicSync
            ? await daemonTranslateOutput($, ctx.daemon, params, signal)
            : await daemonTranslateOutputStream($, ctx.daemon, params, signal, chunk => {
                if (signal.aborted) return
                streamed = chunk === null ? '' : streamed + chunk
                const rec = store.active.get(activeKey)
                if (rec) {
                  rec.zh = streamed
                  rec.status = streamed ? 'streaming' : 'pending'
                }
                invalidateThrottled($, ctx)
              })
          if (signal.aborted) return
          notifyFailover($, ctx.daemon, result.failover)
          complete(id, result.zh, result)
        } else {
          await daemonTranslateOutputBatch($, ctx.daemon, { ...request, blocks: group }, signal, complete)
        }
        consumeCheckpoint(ctx, request)
        snapshot.agyCheckpoint = undefined
        if (pending.size) throw new DaemonRequestError('Incomplete translation response', 502, 'INVALID_RESPONSE')
      } catch (err) {
        if (signal.aborted) return
        const code = err instanceof DaemonRequestError ? err.errorCode : 'TRANSLATION_FAILED'
        if (code === 'CANCELLED' || code === 'STALE_CONVERSATION') {
          pending.forEach(discard)
          queue.forEach(discard)
          return
        }
        const global = GLOBAL_ERROR_CODES.has(code)
        const failed = [...pending.values()]
        if (global) {
          failed.push(...queue.splice(0))
          if (!manual) failed.push(...outputQueue.splice(0))
        }
        const error = displayMessage(err)
        const retryable = !manual && !global && (code === 'TRANSLATION_FAILED' || code === 'TRANSLATION_TIMEOUT')
        const now = Date.now()
        for (const { id: hash, englishText: english, isSummary } of failed) {
          const attempts = (store.active.get(outputKey(hash, isSummary))?.attempts ?? 0) + 1
          const retryAt = retryable && attempts < 3 ? now + 30_000 : undefined
          store.setOutput({ hash, english, isSummary, attempts, zh: '', status: 'error', error, retryAt, ts: now })
        }
        if (retryable) scheduleRetry($, ctx)
        if (manual || global) $.ui.toast(error, { timeoutMs: 6_000 })
      } finally {
        if (!signal.aborted) {
          for (const block of group) inFlightOutputs.delete(outputKey(block.id, block.isSummary))
          if (group.some(block => !pending.has(block.id))) scheduleSave($, store)
          $.ui.invalidate('ui.render')
        }
      }
    }
  })().finally(() => {
    if (signal.aborted) return
    for (const { id, isSummary } of blocks) {
      const key = outputKey(id, isSummary)
      if (inFlightOutputs.get(key) === job) inFlightOutputs.delete(key)
    }
    if (!inFlightOutputs.size) updateTranslationStatus($, ctx)
  })
  for (const block of blocks) {
    if (store.getOutput(block.id, block.isSummary)?.status !== 'pending') pendingRecord(store, block)
    inFlightOutputs.set(outputKey(block.id, block.isSummary), job)
  }
  updateTranslationStatus($, ctx)
  return job
}

type Reply = Pick<BatchBlock, 'englishText' | 'isSummary'>
type Selection = number | 'all' | 'latest'

async function readReplies($: $, ctx: TranslatorCtx, count: Selection, current: () => boolean) {
  const last = count === 'all' ? 4096 : count === 'latest' ? 40 : Math.min(4096, count * 40)
  // Only transcript rows carry the IDs of rendered summaries. API rows preserve text block boundaries.
  const needIds = ctx.summaries.size || [...ctx.rowBlocks.values()].some(row => row?.pending)
  const transcript = needIds ? await $.session.messages({ last }) : undefined
  if (!current()) return
  const rows = Array.isArray(transcript) ? transcript : await $.session.messages({ as: 'api', last })
  if (!current()) return

  function collect(source: typeof rows) {
    const rounds: Reply[][] = count === 'latest' ? [[]] : []
    for (const row of source) {
      if (row.role === 'user') {
        if (count === 'latest') continue
        const prompt = 'content' in row
          ? !row.content.some(b => b.type === 'tool_result') &&
            row.content.some(b => b.type === 'text' && typeof b.text === 'string' && b.text.trim())
          : hasContextText(row)
        if (prompt) rounds.push([])
        continue
      }
      const round = rounds.at(-1)
      if (!round) continue
      if ('content' in row) {
        for (const block of row.content) {
          if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            round.push({ englishText: block.text })
          }
        }
      } else if (row.text.trim()) {
        const id = row.uuid ?? row.handle
        if (id && ctx.rowBlocks.get(id)?.pending) {
          if (count === 'latest') round.length = 0
          continue
        }
        const summary = id && ctx.summaries.get(id)
        round.push(summary ? { englishText: summary, isSummary: true } : { englishText: row.text })
      }
    }
    return rounds
  }

  let rounds = collect(rows)
  let joined = Array.isArray(transcript)
  const incomplete = count === 'latest' ? !rounds[0]?.length : count === 'all' || rounds.length < count
  if (rows.length >= last && incomplete) {
    const all = await $.session.messages({ id: ctx.conversationId })
    if (!current()) return
    if (Array.isArray(all)) {
      rounds = collect(all)
      joined = true
    } else {
      $.ui.toast('Only the most recent ' + rows.length + ' messages are available.', { timeoutMs: 4_000 })
    }
  }
  const replies = count === 'latest' ? rounds[0]!.slice(-1)
    : (count === 'all' ? rounds : rounds.slice(-count)).flat()
  // A transcript row can join multiple blocks that the UI translates separately.
  if (joined && replies.some(r => !r.isSummary && r.englishText.includes('\n'))) {
    const api = await $.session.messages({ as: 'api', last })
    const split = new Map<string, string[]>()
    for (const row of api) {
      if (row.role !== 'assistant') continue
      const texts = row.content.flatMap(b => b.type === 'text' && typeof b.text === 'string' ? [b.text] : [])
      if (texts.length > 1) split.set(texts.join('\n'), texts.filter(text => text.trim()))
    }
    const blocks = replies.flatMap(reply => {
      const texts = !reply.isSummary && split.get(reply.englishText)
      return texts ? texts.map(englishText => ({ englishText })) : [reply]
    })
    return count === 'latest' ? blocks.slice(-1) : blocks
  }
  return replies
}

export async function translateReplies($: $, ctx: TranslatorCtx, count: Selection, fullscreen: boolean) {
  await ensureConversation($, ctx)
  const { store, outputEpoch: epoch, inFlightOutputs } = ctx
  const current = () => epoch === ctx.outputEpoch
  ctx.manualReads++
  const selected: BatchBlock[] = []
  try {
    const replies = await readReplies($, ctx, count, current)
    if (!current() || !replies) return
    for (const reply of replies) {
      if (needsOutputTranslation(reply.englishText)) selected.push({ id: hashTextCached(reply.englishText), ...reply })
    }
  } finally {
    if (current()) ctx.manualReads--
  }
  const pending = new Map<string, BatchBlock>()
  const translated = new Map<string, string>()
  const jobs = new Set<Promise<void>>()
  for (const block of selected) {
    const cached = store.getOutput(block.id, block.isSummary)
    const key = outputKey(block.id, block.isSummary)
    const running = inFlightOutputs.get(key)
    if (cached?.status === 'done') translated.set(key, cached.zh)
    else if (running) jobs.add(running)
    else if (!cached || cached.status === 'error') pending.set(key, block)
  }
  if (pending.size) jobs.add(startOutputs($, ctx, [...pending.values()], false, translated))
  if (!jobs.size) return
  if (fullscreen) {
    $.ui.toast(pending.size ? 'Preparing ' + pending.size + ' blocks…' : 'Selected blocks are already being prepared…', { timeoutMs: 3_000 })
    $.ui.invalidate('ui.render')
    return
  }
  await Promise.all(jobs)
  if (current()) return selected.flatMap(({ id, isSummary }) => translated.get(outputKey(id, isSummary)) || store.getOutput(id, isSummary)?.zh || []).join('\n\n---\n\n')
}

export function startQuestionTranslation($: $, ctx: TranslatorCtx, key: string, questions: { options?: unknown[] }[], instance: string) {
  const { store, inFlightQuestions, outputEpoch } = ctx
  const previous = store.questions.get(key)
  if (previous && (previous.status !== 'error' || previous.instance === instance)) return
  inFlightQuestions.add(key)
  store.setQuestions({ hash: key, status: 'pending', items: [], ts: Date.now() })
  void (async () => {
    try {
      const request = await conversationRequest($, ctx)
      if (outputEpoch !== ctx.outputEpoch) return
      const res = await daemonTranslateQuestions($, ctx.daemon, { ...request, questions }, ctx.outputAbort.signal)
      if (outputEpoch !== ctx.outputEpoch) return
      consumeCheckpoint(ctx, request)
      notifyFailover($, ctx.daemon, res.failover)
      if (res.items.length !== questions.length) throw new Error('Incomplete question list')
      if (res.items.some((item, i) => !item.questionZh || item.optionsZh.length !== (questions[i]?.options?.length ?? 0))) {
        store.setQuestions({ hash: key, status: 'error', instance, items: res.items, ts: Date.now() })
        return
      }
      store.setQuestions({ hash: key, status: 'done', items: res.items, ts: Date.now() })
      scheduleSave($, store)
    } catch (err) {
      if (outputEpoch !== ctx.outputEpoch) return
      const error = displayMessage(err)
      store.setQuestions({ hash: key, status: 'error', instance, items: [], error, ts: Date.now() })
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
  const candidate = preview.draft
  if (!candidate.trim()) {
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
    const draft = preview.draft
    const fresh = await translateToStrictEnglish($, ctx, preview.rawInput, 'prompt', { ...preview.snapshot, agyCheckpoint: undefined })
    if (ctx.preview === preview && preview.draft === draft) {
      preview.english = fresh.english
      preview.draft = fresh.english
      preview.action = fresh.action
      preview.notes = fresh.notes
      preview.backend = fresh.backend
      preview.model = fresh.model
      preview.agyCheckpoint = fresh.agyCheckpoint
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
  initial: Awaited<ReturnType<typeof translateToStrictEnglish>>,
): Promise<{ action: 'send'; text: string; refined: PreviewSession } | { action: 'cancel' }> {
  const preview: PreviewSession = { ...initial, rawInput, draft: initial.english }

  ctx.preview = preview
  try {
    const opened = await $.ui.open({
      id: PREVIEW_PANE_ID,
      title: 'Review prompt',
      focus: true,
      closeOnEscape: true,
      holdToasts: true,
      rows: 12,
      wait: true,
    } as Parameters<$['ui']['open']>[0])

    if (!opened.isPlaced) {
      const choice = await $.ui
        .ask(`Send this prompt to Claude?\n\n${initial.english}`, ['Send to Claude', 'Cancel'])
        .catch(() => 'Cancel')
      return choice === 'Send to Claude' ? { action: 'send', text: initial.english, refined: preview } : { action: 'cancel' }
    }

    const val = (opened as { value?: { action?: string; text?: string } }).value
    if (val?.action === 'send' && typeof val.text === 'string') {
      return { action: 'send', text: val.text, refined: preview }
    }
    return { action: 'cancel' }
  } finally {
    if (ctx.preview === preview) ctx.preview = undefined
  }
}

export function prepareFeedback($: $, ctx?: TranslatorCtx, agentId?: string) {
  const generation = ctx?.generation
  const translated = new Map<string, string>()
  let snapshot: ConversationRequest | undefined
  return async (text: string, kind: InputKind) => {
    if (!restrictedInput(text)) return text
    if (translated.has(text)) return translated.get(text)!
    let result = kind === 'rejection' ? 'The user declined this action.' : 'Please ask the user to restate their comment.'
    if (ctx && generation === ctx.generation) {
      try {
        snapshot ??= await conversationRequest($, ctx, agentId)
        result = (await translateToStrictEnglish($, ctx, text, kind, snapshot)).english
      } catch (err) {
        if (generation === ctx.generation) $.ui.toast(displayMessage(err), { timeoutMs: 5_000 })
      }
    }
    translated.set(text, result)
    return result
  }
}
