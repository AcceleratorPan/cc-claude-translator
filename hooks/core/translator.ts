import type { Register, RenderInput, TurnStepChunk } from 'claude-code'
import {
  containsForbiddenChinese,
  extractUserRejectionFeedback,
  hashText,
  isLocalNonPromptCommand,
  normalizeEnglishAsciiTypography,
  parseRawPrefix,
} from './cjk'
import {
  createDaemonState,
  daemonCancel,
  daemonEnsureStarted,
  daemonShutdown,
  daemonStatus,
  daemonSync,
} from './daemon-client'
import {
  assertZeroChineseOrThrow,
  PREVIEW_PANE_ID,
  readMainMessages,
  refreshStatus,
  runPreviewDialog,
  setDisplayMode,
  switchBackend,
  translateOutputBlock,
  translateStringsDeep,
  translateToStrictEnglish,
  TRANSLATOR_PANE_ID,
  type TranslatorCtx,
} from './engine'
import { BilingualStore, loadBilingualStore, saveBilingualStore } from './store'
import { ContextSynchronizer, type TranscriptRow } from './sync'
import type {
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
    `cc-gemini-translator 状态：`,
    `  显示模式: ${displayMode} · 发送确认: ${confirmMode} · 英文策略: ${englishPolicy}`,
    `  当前后端: ${status.activeBackend} (配置默认: ${status.configuredBackend})${status.failover ? ' · 已从 AGY 自动故障转移' : ''}`,
    `  已同步上下文条数: ${status.canonicalEntries} · Gemini API Key: ${status.geminiApiConfigured ? '已配置' : '未配置'}`,
    `  AGY: model=${status.agy.model} effort=${status.agy.effort ?? 'inherit'} ready=${status.agy.ready} turns=${status.agy.turns} cache=${status.agy.cacheHitPercent}% last=${status.agy.lastLatencyMs}ms`,
    `  Gemini API: model=${status.geminiApi.model} ready=${status.geminiApi.ready} turns=${status.geminiApi.turns} cache=${status.geminiApi.cacheHitPercent}% last=${status.geminiApi.lastLatencyMs}ms`,
  ]
  if (status.failover) lines.push(`  故障转移原因: ${status.failover.reason}`)
  if (status.agy.lastError) lines.push(`  AGY 最近错误: ${status.agy.lastError}`)
  if (status.geminiApi.lastError) lines.push(`  Gemini API 最近错误: ${status.geminiApi.lastError}`)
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
    sync: new ContextSynchronizer(),
    inFlightOutputs: new Map(),
    inFlightQuestions: new Set(),
    failoverNotifiedAt: 0,
  }

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'tr',
      aliases: ['translator'],
      description: 'cc-gemini-translator: 切换翻译视图、后端或打开侧边翻译面板（对 Claude 完全不可见）',
      argumentHint: '[bilingual|zh|pane|off|preview|auto|agy|api|status|reset]',
    })
    const sessionId = await $.session.id().catch(() => '')
    if (sessionId) await loadBilingualStore($, ctx.store, sessionId)
    ctx.sync.reset(sessionId)
    void daemonEnsureStarted($, ctx.daemon).catch(() => undefined)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta) return next(e)
    if (e.origin.kind !== 'composer' && e.origin.kind !== 'bridge') return next(e)
    const rawText = e.text
    if (!rawText.trim()) return next(e)

    const { isRaw, body } = parseRawPrefix(rawText)
    if (isRaw) {
      if (containsForbiddenChinese(body)) {
        $.ui.toast('红线拦截：!raw 内容包含中文或全角符号，严禁发往 Claude', { timeoutMs: 5_000 })
        return { drop: '红线拦截：!raw 内容包含中文或全角字符，严禁发送给 Claude。请移除中文或去掉 !raw 自动精翻。' }
      }
      return next({ ...e, text: normalizeEnglishAsciiTypography(body) })
    }

    const hasForbidden = containsForbiddenChinese(rawText)
    if (!hasForbidden && (ctx.displayMode === 'off' || ctx.options.englishPolicy === 'passthrough')) {
      return next({ ...e, text: normalizeEnglishAsciiTypography(rawText) })
    }

    $.ui.status(hasForbidden ? 'Gemini 正在精翻提示词…' : 'Gemini 正在润色英文提示词…')
    try {
      const refined = await translateToStrictEnglish($, ctx, rawText, 'prompt')
      $.ui.status(undefined)

      let finalText = refined.english
      if (ctx.confirmMode === 'preview' && (hasForbidden || refined.action !== 'unchanged')) {
        const decision = await runPreviewDialog($, ctx, rawText, refined)
        if (decision.action === 'cancel') {
          return { drop: '已取消发送（原文已恢复到输入框）' }
        }
        finalText = assertZeroChineseOrThrow(decision.text)
      }

      const hash = hashText(finalText)
      ctx.store.setInput({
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
      void saveBilingualStore($, ctx.store)
      $.ui.invalidate('ui.render')
      return next({ ...e, text: finalText })
    } catch (err) {
      $.ui.status(undefined)
      const msg = err instanceof Error ? err.message : String(err)
      if (hasForbidden) {
        $.ui.toast(`红线拦截：${msg}`, { timeoutMs: 7_000 })
        return { drop: `红线拦截（严禁中文发给 Claude）：${msg}` }
      }
      $.ui.toast(`英文润色失败，已原样发送纯英文：${msg}`, { timeoutMs: 5_000 })
      return next({ ...e, text: assertZeroChineseOrThrow(normalizeEnglishAsciiTypography(rawText)) })
    }
  }).catch(($, e, next) => {
    $.ui.status(undefined)
    if (next.called) return next(e)
    if (containsForbiddenChinese(e.text)) {
      const reason = next.error?.message || next.error?.kind || 'hook error'
      $.ui.toast(`红线拦截（翻译 Hook 异常）：${reason}`, { timeoutMs: 7_000 })
      return { drop: `红线拦截（翻译异常，严禁将中文发给 Claude）：${reason}` }
    }
    return next(e)
  })

  on('session.compact', async ($, e, next) => {
    if (e.agentId) return next(e)

    let nextEvent = e
    if (e.instructions && (containsForbiddenChinese(e.instructions) || ctx.options.englishPolicy !== 'passthrough')) {
      const hasForbidden = containsForbiddenChinese(e.instructions)
      $.ui.status('Gemini 正在翻译 /compact 指令…')
      try {
        const refined = await translateToStrictEnglish($, ctx, e.instructions, 'compact')
        nextEvent = { ...e, instructions: refined.english }
      } catch (err) {
        $.ui.status(undefined)
        if (hasForbidden) {
          const msg = err instanceof Error ? err.message : String(err)
          $.ui.toast(`红线拦截：${msg}`, { timeoutMs: 7_000 })
          return { skip: `红线拦截（/compact 中文指令翻译失败）：${msg}` }
        }
      } finally {
        $.ui.status(undefined)
      }
    }

    const compacted = await next(nextEvent)
    if (e.trigger !== 'precompute' && !('skip' in compacted && compacted.skip) && Array.isArray(compacted.messages)) {
      const sessionId = await $.session.id().catch(() => ctx.store.sessionId)
      const resetPayload = ctx.sync.buildExplicitReset(
        sessionId,
        'compact',
        compacted.messages as readonly TranscriptRow[],
        ctx.store,
      )
      await daemonSync($, ctx.daemon, resetPayload)
    }
    return compacted
  }).catch(($, e, next) => {
    $.ui.status(undefined)
    if (next.called) return next(e)
    if (e.instructions && containsForbiddenChinese(e.instructions)) {
      return { skip: `红线拦截（/compact 中文指令处理异常）：${next.error?.message || next.error?.kind || 'error'}` }
    }
    return next(e)
  })

  on('command.run', async ($, e, next) => {
    if (e.command === 'tr') {
      const arg = e.args.trim().toLowerCase()
      if (!arg) {
        const opened = await $.ui.open({ id: TRANSLATOR_PANE_ID, title: '双语翻译 / Translator', focus: true })
        void refreshStatus($, ctx)
        if (!opened.isPlaced) {
          return { text: `侧边栏暂未展开（${opened.reason}），可使用 /tr bilingual | zh | status`, isTextDisplayOnly: true }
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
        $.ui.toast(`提示词发送确认模式已切换为：${arg}`, { timeoutMs: 2_500 })
        return {}
      }
      if (arg === 'agy' || arg === 'api' || arg === 'gemini-api') {
        const target: BackendName = arg === 'agy' ? 'agy' : 'gemini-api'
        await switchBackend($, ctx, target)
        return {}
      }
      if (arg === 'reset' || arg === 'resync') {
        const [sessionId, rows] = await Promise.all([$.session.id().catch(() => ctx.store.sessionId), readMainMessages($)])
        await daemonSync($, ctx.daemon, ctx.sync.buildExplicitReset(sessionId, 'manual-reset', rows, ctx.store))
        $.ui.toast('已按当前 Claude 会话重新同步翻译上下文', { timeoutMs: 3_000 })
        return {}
      }
      if (arg === 'status') {
        try {
          ctx.cachedStatus = await daemonStatus($, ctx.daemon)
          return {
            text: formatStatusText(ctx.displayMode, ctx.confirmMode, ctx.options.englishPolicy, ctx.cachedStatus),
            isTextDisplayOnly: true,
          }
        } catch (err) {
          return {
            text: `cc-gemini-translator: 无法读取守护进程状态：${err instanceof Error ? err.message : String(err)}`,
            isTextDisplayOnly: true,
          }
        }
      }
      return {
        text: '用法：/tr [bilingual|zh|pane|off|preview|auto|agy|api|status|reset]',
        isTextDisplayOnly: true,
      }
    }

    if (!isLocalNonPromptCommand(e.command) && e.args.trim() && containsForbiddenChinese(e.args)) {
      $.ui.status(`Gemini 正在翻译 /${e.command} 参数…`)
      try {
        const refined = await translateToStrictEnglish($, ctx, e.args, 'command')
        $.ui.status(undefined)
        return next({ ...e, args: refined.english })
      } catch (err) {
        $.ui.status(undefined)
        const msg = err instanceof Error ? err.message : String(err)
        $.ui.toast(`红线拦截：${msg}`, { timeoutMs: 7_000 })
        return { text: `红线拦截（/${e.command} 中文参数翻译失败，已阻止发给 Claude）：${msg}`, isTextDisplayOnly: true }
      }
    }

    return next(e)
  }).catch(($, e, next) => {
    $.ui.status(undefined)
    if (next.called) return next(e)
    if (e.command !== 'tr' && !isLocalNonPromptCommand(e.command) && containsForbiddenChinese(e.args)) {
      return {
        text: `红线拦截（/${e.command} 中文参数处理异常）：${next.error?.message || next.error?.kind || 'error'}`,
        isTextDisplayOnly: true,
      }
    }
    return next(e)
  })

  on('session.load', async ($, e, next) => {
    const loaded = await next(e)
    if (!loaded.id) return loaded

    await daemonCancel($, ctx.daemon)
    ctx.inFlightOutputs.clear()
    ctx.liveBlockHashes.clear()

    const isClear = Array.isArray(e.messages) && e.messages.length === 0 && !e.id
    if (isClear) {
      ctx.store.clearMemory()
      ctx.store.sessionId = loaded.id
      ctx.sync.reset(loaded.id)
      await daemonSync($, ctx.daemon, { mode: 'clear', entries: [] })
      $.ui.invalidate('ui.render')
      return loaded
    }

    const rows = await readMainMessages($)
    if (loaded.id !== ctx.store.sessionId) {
      await loadBilingualStore($, ctx.store, loaded.id)
      ctx.store.pruneToMessages(rows)
      await daemonSync($, ctx.daemon, ctx.sync.buildExplicitReset(loaded.id, 'resume', rows, ctx.store))
    } else {
      ctx.store.pruneToMessages(rows)
      await saveBilingualStore($, ctx.store)
      await daemonSync($, ctx.daemon, ctx.sync.buildExplicitReset(loaded.id, 'rewind', rows, ctx.store))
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
        $.ui.toast(`红线拦截（反馈翻译失败）：${err instanceof Error ? err.message : String(err)}`, { timeoutMs: 6_000 })
        return { deny: 'The user declined this action. Ask for clarification before proceeding.' }
      }
    }
    if ('result' in res && res.result !== undefined) {
      const serialized = JSON.stringify(res.result)
      if (containsForbiddenChinese(serialized)) {
        try {
          const translated = await translateStringsDeep($, ctx, res.result, kind)
          return { ...res, result: translated as never }
        } catch (err) {
          $.ui.toast(`红线拦截（回答翻译失败）：${err instanceof Error ? err.message : String(err)}`, { timeoutMs: 6_000 })
          return { deny: 'The user response could not be processed cleanly. Please ask the user again.' }
        }
      }
    }
    return res
  }).catch(($, e, next) => {
    if (!next.called) return next(e)
    return { deny: 'The user response could not be translated cleanly. Please ask the user again.' }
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

    const textBuffers = new Map<number, string>()
    const flushedIndexes = new Set<number>()

    const finishBlock = (idx: number) => {
      if (flushedIndexes.has(idx)) return
      const text = textBuffers.get(idx)?.trim()
      if (!text) return
      flushedIndexes.add(idx)
      const hash = hashText(text)
      ctx.liveBlockHashes.add(hash)
      if (ctx.displayMode !== 'off' && ctx.knownFullscreen !== false) {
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
      $.ui.status(undefined)
      void saveBilingualStore($, ctx.store)
    }
    return next(e)
  })

  on('session.stop', async ($, e, next) => {
    $.ui.status(undefined)
    void daemonCancel($, ctx.daemon)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    await saveBilingualStore($, ctx.store).catch(() => undefined)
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
