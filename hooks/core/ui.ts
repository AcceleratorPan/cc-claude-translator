import type { BuiltinToolInputs, RenderInput } from 'claude-code'
import { hashTextCached, restrictedInput, userSource } from './text-guard'
import {
  cancelPreview,
  confirmPreview,
  ensureConversation,
  finishRewind,
  raceWithTimeout,
  recordSummary,
  retranslatePreview,
  showLocalText,
  startQuestionTranslation,
  translateOutputBlock,
  type TranslatorCtx,
} from './engine'
import { questionKey } from './store'
import type { $, QuestionRecord } from './types'

function clipLine(text: string, max = 90): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

export const REWIND_PANE_ID = 'rewind-drafts'

export async function openRewind($: $, ctx: TranslatorCtx) {
  await ensureConversation($, ctx)
  const { generation, conversationId: id, store } = ctx
  const rows = await $.session.messages({ id })
  if (generation !== ctx.generation) return
  const choices = []
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (row.role !== 'user' || row.toolResults?.length || !row.handle || !row.text.trim()) continue
      if (ctx.rowBlocks.get(row.handle) === null || /^<(?:local-command-|command-name>|command-message>)/.test(row.text)) continue
      const input = store.getInputByText(row.text, row.handle)
      choices.push({ handle: row.handle, draft: input?.rawInput ?? row.text, sent: input?.refinedEnglish ?? row.text })
    }
  }
  if (!choices.length) {
    $.ui.toast('No prompts available to restore.')
    return
  }
  ctx.rewind = { choices, start: choices.length - 1, maxStart: choices.length - 1 }
  await $.ui.open({ id: REWIND_PANE_ID, title: 'Rewind', rows: 22, focus: true, closeOnEscape: true })
}

export function scrollRewind($: $, ctx: TranslatorCtx, by: number) {
  const picker = ctx.rewind
  if (!picker) return
  const start = Math.max(0, Math.min(picker.maxStart, picker.start + by))
  if (start === picker.start) return
  picker.start = start
  $.ui.invalidate('ui.render')
}

export function renderRewindPane($: $, ctx: TranslatorCtx, e: RenderInput<'Pane'>) {
  const { Box, Button, Text } = $.ui.resolve(e)
  const picker = ctx.rewind
  if (!picker) return Text({ children: ['Session changed. Press Esc to close.'] })
  const { choices } = picker
  const count = Math.max(1, Math.floor((e.props.scroll.bodyRows - 2) / 2))
  picker.maxStart = Math.max(0, choices.length - count)
  picker.start = Math.min(picker.start, picker.maxStart)
  const { start } = picker
  const visible = choices.slice(start, start + count)
  const select = async (position: number) => {
    const { generation, conversationId: id } = ctx
    await $.ui.close({ id: REWIND_PANE_ID })
    if (ctx.rewind !== picker || generation !== ctx.generation) return
    ctx.rewind = undefined
    if (position >= 0) {
      const { handle, draft } = choices[position]!
      const rows = await $.session.messages({ id })
      if (generation !== ctx.generation) return
      const i = Array.isArray(rows) ? rows.findIndex(row => row.handle === handle) : -1
      // Claude only allows a plugin to rewind if at least one row remains.
      if (Array.isArray(rows) && i > 0) {
        const kept = rows.slice(0, i)
        const result = await $.session.load({ id, messages: kept }).catch(() => undefined)
        if (generation !== ctx.generation) return
        if (result?.id) return finishRewind($, ctx, { kept, draft })
      }
    }
    if (generation !== ctx.generation) return
    await $.command.run({ command: 'rewind' })
  }
  return Box({ flexDirection: 'column', children: [
    Box({ children: [
      Button({ key: 'older', label: '↑ Older', plain: true, onPress: () => scrollRewind($, ctx, -1) }),
      Text({ wrap: 'truncate-end', dimColor: true, children: [`   ${start + 1}–${start + visible.length}/${choices.length} · ↑↓ Select · Enter Restore chat only · Esc Cancel`] }),
    ] }),
    ...visible.map(({ draft, sent }, offset) => Button({
      key: 'rewind-' + offset, autoFocus: offset === visible.length - 1 ? true : undefined, plain: true,
      children: [Box({ flexDirection: 'column', children: [
        Text({ wrap: 'truncate-end', children: [clipLine(draft)] }),
        ...(draft === sent ? [] : [Text({ wrap: 'truncate-end', dimColor: true, children: ['  ↳ ' + clipLine(sent)] })]),
      ] })],
      onPress: () => select(start + offset),
    })),
    Box({ columnGap: 3, children: [
      Button({ key: 'newer', label: '↓ Newer', plain: true, onPress: () => scrollRewind($, ctx, 1) }),
      Button({ key: 'native', label: 'All rewind options', hotkey: 'r', plain: true, onPress: () => select(-1) }),
    ] }),
  ] })
}

export function renderUserMessage(
  ctx: TranslatorCtx,
  e: RenderInput<'UserMessage'>,
  next: (ev: RenderInput<'UserMessage'>) => Promise<unknown>,
) {
  const mode = ctx.options.displayMode

  if (e.props.task || e.props.from || !e.props.origin || !userSource(e.props.origin)) return next(e)
  const record = ctx.store.getInputByText(e.props.text, e.requestId)
  if (!record) return next(e)

  const same = record.rawInput.trim() === record.refinedEnglish.trim()
  if (mode === 'zh-only') {
    const text = e.props.isExpanded && !same ? `${record.rawInput}\n\nSent: ${record.refinedEnglish}` : record.rawInput
    return next({ ...e, props: { ...e.props, text } })
  }

  if (same) return next(e)
  const bilingual = `${record.rawInput}\n↳ ${record.refinedEnglish}`
  return next({ ...e, props: { ...e.props, text: bilingual } })
}

export async function renderAssistantMessage(
  $: $,
  ctx: TranslatorCtx,
  e: RenderInput<'AssistantMessage'>,
  next: (ev: RenderInput<'AssistantMessage'>) => Promise<unknown>,
) {
  const mode = ctx.options.displayMode

  const { text: rawText, onScreen } = e.props
  if (e.surface === 'terminal' && onScreen !== undefined) {
    // Keep render order across edge-only scroll updates. Row 0 alone is the native spacer.
    const visible = onScreen && (onScreen.last > 0 || onScreen.of === 1)
    ctx.screen.set(e.requestId, visible ? {
      text: rawText, edge: onScreen.first > 0 ? -1 : onScreen.last + 1 < onScreen.of ? 1 : 0,
    } : null)
  }
  if (!rawText?.trim()) return next(e)
  const row = ctx.rowBlocks.get(e.requestId)
  if (row) row.pending = false
  // Narration is stored as thinking. Only the rendered AssistantMessage supplies its visible text.
  const newSummary = Boolean(e.props.isSummary && recordSummary(ctx, e.requestId, rawText))
  const hasLiveOutput = ctx.autoTranslate && (newSummary || ctx.liveBlockHashes.size)
  if (!hasLiveOutput && !ctx.store.outputs.size && !ctx.store.active.size) return next(e)

  const hash = hashTextCached(rawText)
  let record = ctx.store.getOutput(hash)

  const isClassic = e.surface === 'terminal' && e.viewport?.isFullscreen === false
  const live = (!row || row.epoch === ctx.outputEpoch) && (newSummary || ctx.liveBlockHashes.has(hash))
  if (ctx.autoTranslate && (live || (isClassic && record?.status === 'pending'))) {
    const epoch = ctx.outputEpoch
    const job = !record
      ? translateOutputBlock($, ctx, { id: hash, englishText: rawText }, isClassic)
      : ctx.inFlightOutputs.get(hash)
    if (isClassic && job) {
      await raceWithTimeout($, job, 20_000)
      // Classic cannot redraw a row after its render deadline. Only the starting render prints late results.
      if (!record && ctx.inFlightOutputs.get(hash) === job) {
        void job.then(() => {
          const result = ctx.store.getOutput(hash)
          if (ctx.outputEpoch === epoch && result?.status === 'done') {
            ctx.placedBlocks.add(hash)
            return showLocalText($, ctx, result.zh, [hash])
          }
        })
      }
    }
    if (!record || (isClassic && job)) record = ctx.store.getOutput(hash)
  }

  if (!record || record.model === 'skip' || (isClassic && ctx.placedBlocks.has(hash))) return next(e)

  const hasZh = (record.status === 'done' || record.status === 'streaming') && record.zh
  if (mode === 'zh-only' && hasZh) {
    return next({ ...e, props: { ...e.props, text: record.zh } })
  }

  const { Box, Text, Markdown } = $.ui.resolve(e)
  const original = await next(e)

  if (hasZh) {
    return Box({
      flexDirection: 'column',
      children: [
        original as never,
        Box({
          flexDirection: 'column',
          borderStyle: 'quote',
          paddingLeft: 1,
          marginTop: 1,
          children: [
            Text({ dimColor: true, children: [record.status === 'done' ? '[Alternate view]' : '[Preparing alternate view…]'] }),
            Markdown({ text: record.zh }),
          ],
        }),
      ],
    })
  }

  const label = record.status === 'error'
    ? `[${mode === 'zh-only' ? 'Alternate view unavailable' : 'Could not prepare the alternate view'} (${clipLine(record.error || 'unknown error', 64)})]`
    : '[Preparing alternate view…]'
  return Box({
    flexDirection: 'column',
    children: [original as never, Text({ dimColor: true, children: [label] })],
  })
}

export type Questions = BuiltinToolInputs['AskUserQuestion']['questions']

export function localizeQuestions(questions: Questions, record: QuestionRecord, terminal: boolean): Questions {
  if (questions.length !== record.items.length) return questions
  return questions.map((question, index) => {
    const item = record.items[index]
    if (!item?.questionZh || item.optionsZh.length !== (question.options?.length ?? 0)) return question

    const questionLines = [question.question, item.questionZh]
    const options = question.options?.map((option, optionIndex) => {
      const translation = item.optionsZh[optionIndex]
      if (!translation?.trim()) return option
      const description = [option.description, translation].filter(Boolean).join('\n')
      // Terminal option descriptions render control characters as replacement glyphs.
      return { ...option, description: terminal ? description.replace(/\s*\n\s*/g, ' · ') : description }
    })

    // The terminal preview list draws only labels, which the host requires us to preserve.
    if (terminal && !question.multiSelect && question.options?.some(option => 'preview' in option && option.preview)) {
      question.options.forEach((_, optionIndex) => {
        const translation = item.optionsZh[optionIndex]
        if (translation?.trim()) questionLines.push(`${optionIndex + 1}. ${translation.replace(/\n(?=.)/g, '\n   ')}`)
      })
    }
    return {
      ...question,
      question: questionLines.filter(line => line.trim()).join('\n'),
      ...(options && { options }),
    }
  })
}

export function renderAskUserQuestion(
  $: $,
  ctx: TranslatorCtx,
  e: RenderInput<'AskUserQuestion'>,
  next: (ev: RenderInput<'AskUserQuestion'>) => Promise<unknown>,
) {
  const questions = e.props.questions as Questions
  if (!Array.isArray(questions) || questions.length === 0) return next(e)
  if (!ctx.autoTranslate && !ctx.store.questions.size) return next(e)

  const key = questionKey(questions)
  const record = ctx.store.questions.get(key)
  const instance = e.props.tool_use_id || e.requestId
  if (ctx.autoTranslate && (!record || (record.status === 'error' && instance !== record.instance))) {
    startQuestionTranslation($, ctx, key, questions.map(({ question, options }) => ({
      question,
      options: options?.map(({ label, description }) => ({ label, description })),
    })), instance)
  }
  if (!record?.items.length || (record.status === 'error' && record.instance !== instance)) return next(e)

  const localized = localizeQuestions(questions, record, e.surface === 'terminal')
  return next({ ...e, props: { ...e.props, questions: localized } })
}

export function renderPreviewPane($: $, ctx: TranslatorCtx, e: RenderInput<'Pane'>) {
  const preview = ctx.preview
  const { Box, Text, Button, Input } = $.ui.resolve(e)
  if (!preview) {
    return Text({ dimColor: true, children: ['No prompt is awaiting confirmation.'] })
  }
  const updateDraft = (value: string) => {
    if (!ctx.preview) return
    ctx.preview.draft = value
    ctx.preview.error = undefined
  }

  return Box({
    flexDirection: 'column',
    children: [
      Text({ dimColor: true, children: [`Original: ${clipLine(preview.rawInput, 120)}`] }),
      Box({
        marginTop: 1,
        children: [
          Input({
            key: 'preview-draft',
            label: 'Draft',
            placeholder: 'Enter a prompt',
            value: preview.draft,
            rows: 3,
            autoFocus: true,
            submitLabel: 'Send',
            onInput: updateDraft,
            onSubmit: value => {
              updateDraft(value)
              return confirmPreview($, ctx)
            },
          }),
        ],
      }),
      ...(restrictedInput(preview.draft)
        ? [Text({ color: 'red', children: ['Remove unsupported characters before sending.'] })]
        : preview.error
          ? [Text({ color: 'red', children: [preview.error] })]
          : []),
      Box({
        flexDirection: 'row',
        columnGap: 2,
        marginTop: 1,
        children: [
          Button({
            key: 'preview-send',
            label: 'Send to Claude',
            hotkey: 'y',
            variant: 'primary',
            onPress: () => confirmPreview($, ctx),
          }),
          Button({
            key: 'preview-refresh',
            label: preview.retranslating ? 'Preparing…' : 'Prepare again',
            hotkey: 'r',
            onPress: () => retranslatePreview($, ctx),
          }),
          Button({
            key: 'preview-cancel',
            label: 'Cancel (Esc)',
            hotkey: 'n',
            role: 'dismiss',
            onPress: () => cancelPreview($),
          }),
        ],
      }),
    ],
  })
}
