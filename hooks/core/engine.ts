import {
  containsForbiddenChinese,
  findForbiddenChinese,
  formatForbiddenSummary,
  hashText,
  normalizeEnglishAsciiTypography,
} from './cjk'
import {
  daemonPushConfig,
  DaemonRequestError,
  daemonStatus,
  daemonTranslateInput,
  daemonTranslateOutput,
  daemonTranslateOutputStream,
  daemonTranslateQuestions,
  type DaemonState,
} from './daemon-client'
import { saveBilingualStore, type BilingualStore } from './store'
import type {
  $,
  BackendName,
  ConfirmMode,
  ContextEntry,
  DaemonStatus,
  DisplayMode,
  FailoverInfo,
  InputKind,
  PreviewSession,
  TranslatorOptions,
} from './types'

export const TRANSLATOR_PANE_ID = 'translator-pane'
export const PREVIEW_PANE_ID = 'translator-preview'

export type TranslatorCtx = {
  options: TranslatorOptions
  confirmMode: ConfirmMode
  store: BilingualStore
  liveBlockHashes: Set<string>
  displayMode: DisplayMode
  activeBackend: BackendName
  cachedStatus?: DaemonStatus
  preview?: PreviewSession
  knownFullscreen?: boolean
  daemon: DaemonState
  inFlightOutputs: Map<string, Promise<void>>
  inFlightQuestions: Set<string>
  inputStatus?: string
  failoverNotifiedAt: number
}

export function updateTranslationStatus($: $, ctx: TranslatorCtx) {
  $.ui.status(ctx.inputStatus ?? (ctx.inFlightOutputs.size ? 'Gemini is translating Claude’s reply…' : undefined))
}

export function contextExcerpt(text: string, limit: number): string {
  const clean = text.trim()
  if (clean.length <= limit) return clean
  const head = Math.floor(limit * 0.7)
  return `${clean.slice(0, head)}
…
${clean.slice(-(limit - head - 3))}`
}

export function rememberOpening(store: BilingualStore, rows: readonly { role: string; text: string }[]) {
  const opening = [...store.opening]
  for (const row of rows) {
    if (opening.length >= 2) break
    if (row.role !== 'user' || !row.text?.trim() || contextExcerpt(row.text, 2_000) === store.summary) continue
    const text = contextExcerpt(row.text, 1_200)
    if (!opening.some(entry => entry.text === text)) opening.push({ role: 'user', text })
  }
  if (opening.length > store.opening.length) {
    store.opening = opening
    store.dirty = true
  }
}

async function readPromptContext($: $, store: BilingualStore): Promise<ContextEntry[]> {
  // The opening tasks are cached across turns and resumes; only the latest window changes.
  const rows = await (store.opening.length ? $.session.messages({ last: 6 }) : $.session.messages()).catch(() => [])
  if (!Array.isArray(rows)) return []
  if (store.opening.length < 2) {
    rememberOpening(store, rows)
    void saveBilingualStore($, store)
  }
  const recent: ContextEntry[] = rows.slice(-6).flatMap(({ role, text }) => {
    if ((role !== 'user' && role !== 'assistant') || !text?.trim()) return []
    if (role === 'user' && store.opening.some(entry => entry.text === contextExcerpt(text, 1_200))) return []
    if (store.summary && contextExcerpt(text, 2_000) === store.summary) return []
    return [{ role, text: contextExcerpt(text, 1_000) }]
  })
  return [
    ...store.opening,
    ...(store.summary ? [{ role: 'summary' as const, text: store.summary }] : []),
    ...recent,
  ]
}

export function assertZeroChineseOrThrow(text: string): string {
  const clean = normalizeEnglishAsciiTypography(text)
  if (!clean) throw new Error('The translation was empty. Sending was blocked.')
  const forbidden = findForbiddenChinese(clean)
  if (forbidden.length > 0) {
    throw new Error(`The translation still contains forbidden characters (${formatForbiddenSummary(forbidden)}).`)
  }
  return clean
}

export function notifyFailover($: $, ctx: TranslatorCtx, info: FailoverInfo | null | undefined) {
  if (!info || info.at === ctx.failoverNotifiedAt) return
  ctx.failoverNotifiedAt = info.at
  ctx.activeBackend = info.to
  $.ui.toast('AGY quota exhausted. Automatically switched to Gemini API.', { timeoutMs: 6_000 })
  $.ui.invalidate('ui.render')
}

export async function translateToStrictEnglish(
  $: $,
  ctx: TranslatorCtx,
  text: string,
  kind: InputKind,
): Promise<{
  english: string
  action: 'translated' | 'polished' | 'unchanged'
  notes: string
  backend: BackendName
  model: string
}> {
  const context = kind === 'prompt' ? await readPromptContext($, ctx.store) : undefined
  const res = await daemonTranslateInput($, ctx.daemon, {
    text,
    kind,
    englishPolicy: ctx.options.englishPolicy,
    context,
  })
  notifyFailover($, ctx, res.failover)
  ctx.activeBackend = res.backend
  const english = assertZeroChineseOrThrow(res.english)
  return {
    english,
    action: res.action,
    notes: res.notes ?? '',
    backend: res.backend,
    model: res.model,
  }
}

export async function translateOutputBlock(
  $: $,
  ctx: TranslatorCtx,
  englishText: string,
  opts: { isSummary?: boolean; classicSync: boolean },
): Promise<void> {
  if (!englishText.trim()) return
  const hash = hashText(englishText)
  const { store, inFlightOutputs } = ctx
  const existing = store.outputs.get(hash)
  if (existing?.status === 'done') return
  const running = inFlightOutputs.get(hash)
  if (running) return running

  const record = { hash, english: englishText, isSummary: opts.isSummary, ts: Date.now() }
  store.setOutput({ ...record, zh: '', status: 'pending' })

  const job = (async () => {
    try {
      let streamed = ''
      const request = { englishText, isSummary: opts.isSummary }
      const res = opts.classicSync
        ? await daemonTranslateOutput($, ctx.daemon, request)
        : await daemonTranslateOutputStream($, ctx.daemon, request, chunk => {
            if (ctx.store !== store) return
            streamed = chunk === null ? '' : streamed + chunk
            store.setOutput({ ...record, zh: streamed, status: streamed ? 'streaming' : 'pending' })
            $.ui.invalidate('ui.render')
          })
      if (ctx.store !== store) return
      const zh = res.zh || streamed
      if (!zh.trim()) throw new Error('The translation was empty.')
      notifyFailover($, ctx, res.failover)
      ctx.activeBackend = res.backend
      store.setOutput({ ...record, zh, status: 'done', backend: res.backend, model: res.model })
      void saveBilingualStore($, store)
    } catch (err) {
      if (ctx.store !== store) return
      const msg = err instanceof Error ? err.message : String(err)
      store.setOutput({ ...record, zh: '', status: 'error', error: msg })
      if (err instanceof DaemonRequestError && err.errorCode === 'QUOTA_EXHAUSTED_NO_FALLBACK') {
        $.ui.toast(msg, { timeoutMs: 7_000 })
      }
    } finally {
      inFlightOutputs.delete(hash)
      if (ctx.store === store) {
        if (!inFlightOutputs.size) updateTranslationStatus($, ctx)
        $.ui.invalidate('ui.render')
      }
    }
  })()
  inFlightOutputs.set(hash, job)
  if (inFlightOutputs.size === 1) updateTranslationStatus($, ctx)
  return job
}

export function startQuestionTranslation($: $, ctx: TranslatorCtx, key: string, questions: unknown[]) {
  const { store, inFlightQuestions } = ctx
  if (inFlightQuestions.has(key) || store.questions.has(key)) return
  inFlightQuestions.add(key)
  store.setQuestions({ hash: key, status: 'pending', items: [], ts: Date.now() })
  void (async () => {
    try {
      const res = await daemonTranslateQuestions($, ctx.daemon, { questions })
      if (ctx.store !== store) return
      notifyFailover($, ctx, res.failover)
      store.setQuestions({ hash: key, status: 'done', items: res.items, ts: Date.now() })
      void saveBilingualStore($, store)
    } catch (err) {
      if (ctx.store !== store) return
      const error = err instanceof Error ? err.message : String(err)
      store.setQuestions({ hash: key, status: 'error', items: [], error, ts: Date.now() })
      $.ui.toast(`Question translation failed. ${error}`, { timeoutMs: 4_000 })
    } finally {
      inFlightQuestions.delete(key)
      if (ctx.store === store) $.ui.invalidate('ui.render')
    }
  })()
}

export function setDisplayMode($: $, ctx: TranslatorCtx, mode: DisplayMode) {
  ctx.displayMode = mode
  $.ui.invalidate('ui.render')
  if (mode === 'pane') {
    void $.ui.open({ id: TRANSLATOR_PANE_ID, title: 'Translator' }).catch(() => undefined)
  }
  $.ui.toast(`Translation display mode set to ${mode}.`, { timeoutMs: 2_500 })
}

export async function switchBackend($: $, ctx: TranslatorCtx, target: BackendName) {
  ctx.activeBackend = target
  try {
    ctx.cachedStatus = await daemonPushConfig($, ctx.daemon, { backend: target })
    $.ui.toast(`Translation backend switched to ${target}.`, { timeoutMs: 2_500 })
  } catch (err) {
    $.ui.toast(`Could not switch translation backends. ${err instanceof Error ? err.message : String(err)}`, { timeoutMs: 4_000 })
  }
  $.ui.invalidate('ui.render')
}

export async function refreshStatus($: $, ctx: TranslatorCtx) {
  ctx.cachedStatus = await daemonStatus($, ctx.daemon).catch(() => ctx.cachedStatus)
  $.ui.invalidate('ui.render')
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
  if (containsForbiddenChinese(candidate)) {
    preview.error = `The prompt contains forbidden characters (${formatForbiddenSummary(findForbiddenChinese(candidate))}).`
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
    if (ctx.preview === preview) preview.error = err instanceof Error ? err.message : String(err)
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
  ctx.preview = {
    rawInput,
    english: initial.english,
    draft: initial.english,
    action: initial.action,
    notes: initial.notes,
    resolve: () => undefined,
    onRetranslate: async () => undefined,
  }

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
    ctx.preview = undefined
  }
}

export async function translateStringsDeep($: $, ctx: TranslatorCtx, value: unknown, kind: InputKind): Promise<unknown> {
  const translated = new Map<string, string>()

  async function visit(item: unknown): Promise<unknown> {
    if (typeof item === 'string' && containsForbiddenChinese(item)) {
      const cached = translated.get(item)
      if (cached !== undefined) return cached
      const { english } = await translateToStrictEnglish($, ctx, item, kind)
      translated.set(item, english)
      return english
    }
    if (Array.isArray(item)) {
      const out: unknown[] = []
      for (const member of item) out.push(await visit(member))
      return out
    }
    if (item && typeof item === 'object') {
      const entries: [string, unknown][] = []
      for (const [key, member] of Object.entries(item)) entries.push([key, await visit(member)])
      return Object.fromEntries(entries)
    }
    return item
  }

  return visit(value)
}
