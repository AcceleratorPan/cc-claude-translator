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
import { BilingualStore, saveBilingualStore } from './store'
import { ContextSynchronizer, type TranscriptRow } from './sync'
import type {
  $,
  BackendName,
  ConfirmMode,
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
  sync: ContextSynchronizer
  inFlightOutputs: Map<string, Promise<void>>
  inFlightQuestions: Set<string>
  failoverNotifiedAt: number
}

export async function readMainMessages($: $): Promise<TranscriptRow[]> {
  try {
    const raw = await $.session.messages()
    return Array.isArray(raw) ? (raw as TranscriptRow[]) : []
  } catch {
    return []
  }
}

export function assertZeroChineseOrThrow(text: string): string {
  const clean = normalizeEnglishAsciiTypography(text)
  if (!clean) throw new Error('翻译结果为空，已拦截发送')
  const forbidden = findForbiddenChinese(clean)
  if (forbidden.length > 0) {
    throw new Error(`红线拦截：输出仍包含禁止中文/全角字符 ${formatForbiddenSummary(forbidden)}`)
  }
  return clean
}

export function notifyFailover($: $, ctx: TranslatorCtx, info: FailoverInfo | null | undefined) {
  if (!info || info.at === ctx.failoverNotifiedAt) return
  ctx.failoverNotifiedAt = info.at
  ctx.activeBackend = info.to
  $.ui.toast('AGY 额度已耗尽，已自动切换至 Gemini API 后端', { timeoutMs: 6_000 })
  $.ui.invalidate('ui.render')
}

export async function computeCurrentSync($: $, ctx: TranslatorCtx, forcedReason?: string) {
  const [sessionId, rows] = await Promise.all([$.session.id().catch(() => ''), readMainMessages($)])
  return ctx.sync.computeSync(sessionId, rows, ctx.store, forcedReason)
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
  const syncPayload = await computeCurrentSync($, ctx)
  const res = await daemonTranslateInput($, ctx.daemon, {
    text,
    kind,
    englishPolicy: ctx.options.englishPolicy,
    ...syncPayload,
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
  const trimmed = englishText.trim()
  if (!trimmed) return
  const hash = hashText(trimmed)
  const existing = ctx.store.outputs.get(hash)
  if (existing && existing.status === 'done') return

  if (opts.classicSync) {
    const syncPayload = await computeCurrentSync($, ctx)
    ctx.store.setOutput({ hash, english: trimmed, zh: '', status: 'pending', isSummary: opts.isSummary, ts: Date.now() })
    try {
      const res = await daemonTranslateOutput(
        $,
        ctx.daemon,
        { englishText: trimmed, isSummary: opts.isSummary, ...syncPayload },
        22_000,
      )
      notifyFailover($, ctx, res.failover)
      ctx.activeBackend = res.backend
      ctx.store.setOutput({
        hash,
        english: trimmed,
        zh: res.zh,
        status: 'done',
        isSummary: opts.isSummary,
        backend: res.backend,
        model: res.model,
        ts: Date.now(),
      })
      void saveBilingualStore($, ctx.store)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      ctx.store.setOutput({ hash, english: trimmed, zh: '', status: 'error', error: msg, isSummary: opts.isSummary, ts: Date.now() })
      if (err instanceof DaemonRequestError && err.errorCode === 'QUOTA_EXHAUSTED_NO_FALLBACK') {
        $.ui.toast(msg, { timeoutMs: 7_000 })
      }
    }
    return
  }

  const running = ctx.inFlightOutputs.get(hash)
  if (running) return running

  ctx.store.setOutput({ hash, english: trimmed, zh: '', status: 'pending', isSummary: opts.isSummary, ts: Date.now() })
  $.ui.invalidate('ui.render')

  const job = (async () => {
    try {
      const syncPayload = await computeCurrentSync($, ctx)
      let streamed = ''
      const res = await daemonTranslateOutputStream(
        $,
        ctx.daemon,
        { englishText: trimmed, isSummary: opts.isSummary, ...syncPayload },
        chunk => {
          streamed += chunk
          ctx.store.setOutput({
            hash,
            english: trimmed,
            zh: streamed,
            status: 'streaming',
            isSummary: opts.isSummary,
            ts: Date.now(),
          })
          $.ui.invalidate('ui.render')
        },
      )
      notifyFailover($, ctx, res.failover)
      ctx.activeBackend = res.backend
      ctx.store.setOutput({
        hash,
        english: trimmed,
        zh: res.zh || streamed,
        status: 'done',
        isSummary: opts.isSummary,
        backend: res.backend,
        model: res.model,
        ts: Date.now(),
      })
      $.ui.invalidate('ui.render')
      void saveBilingualStore($, ctx.store)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      ctx.store.setOutput({ hash, english: trimmed, zh: '', status: 'error', error: msg, isSummary: opts.isSummary, ts: Date.now() })
      $.ui.invalidate('ui.render')
      if (err instanceof DaemonRequestError && err.errorCode === 'QUOTA_EXHAUSTED_NO_FALLBACK') {
        $.ui.toast(msg, { timeoutMs: 7_000 })
      }
    } finally {
      ctx.inFlightOutputs.delete(hash)
    }
  })()

  ctx.inFlightOutputs.set(hash, job)
  return job
}

export function startQuestionTranslation($: $, ctx: TranslatorCtx, key: string, questions: unknown[]) {
  if (ctx.inFlightQuestions.has(key) || ctx.store.questions.has(key)) return
  ctx.inFlightQuestions.add(key)
  ctx.store.setQuestions({ hash: key, status: 'pending', items: [], ts: Date.now() })
  void (async () => {
    try {
      const syncPayload = await computeCurrentSync($, ctx)
      const res = await daemonTranslateQuestions($, ctx.daemon, { questions, ...syncPayload })
      notifyFailover($, ctx, res.failover)
      ctx.store.setQuestions({ hash: key, status: 'done', items: res.items, ts: Date.now() })
      void saveBilingualStore($, ctx.store)
    } catch (err) {
      ctx.store.setQuestions({
        hash: key,
        status: 'error',
        items: [],
        error: err instanceof Error ? err.message : String(err),
        ts: Date.now(),
      })
    } finally {
      ctx.inFlightQuestions.delete(key)
      $.ui.invalidate('ui.render')
    }
  })()
}

export function setDisplayMode($: $, ctx: TranslatorCtx, mode: DisplayMode) {
  ctx.displayMode = mode
  $.ui.invalidate('ui.render')
  if (mode === 'pane') {
    void $.ui.open({ id: TRANSLATOR_PANE_ID, title: '双语翻译 / Translator' }).catch(() => undefined)
  }
  $.ui.toast(`翻译显示模式已切换为：${mode}`, { timeoutMs: 2_500 })
}

export async function switchBackend($: $, ctx: TranslatorCtx, target: BackendName) {
  ctx.activeBackend = target
  try {
    ctx.cachedStatus = await daemonPushConfig($, ctx.daemon, { backend: target })
    $.ui.toast(`翻译后端已切换为：${target}`, { timeoutMs: 2_500 })
  } catch (err) {
    $.ui.toast(`切换后端失败：${err instanceof Error ? err.message : String(err)}`, { timeoutMs: 4_000 })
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
    preview.error = '提示词不能为空'
    $.ui.invalidate('ui.render')
    return
  }
  if (containsForbiddenChinese(candidate)) {
    preview.error = `红线阻断：包含禁止字符 ${formatForbiddenSummary(findForbiddenChinese(candidate))}`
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
      title: '确认英文提示词',
      focus: true,
      closeOnEscape: true,
      holdToasts: true,
      rows: 12,
      wait: true,
    } as Parameters<$['ui']['open']>[0])

    if (!opened.isPlaced) {
      const choice = await $.ui
        .ask(`确认发送以下精翻英文给 Claude？\n\n${initial.english}`, ['Send to Claude', 'Cancel'])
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
  if (typeof value === 'string') {
    if (!containsForbiddenChinese(value)) return value
    const refined = await translateToStrictEnglish($, ctx, value, kind)
    return refined.english
  }
  if (Array.isArray(value)) {
    const out: unknown[] = []
    for (const item of value) out.push(await translateStringsDeep($, ctx, item, kind))
    return out
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = await translateStringsDeep($, ctx, v, kind)
    }
    return out
  }
  return value
}
