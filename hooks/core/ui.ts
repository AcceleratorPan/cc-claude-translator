import type { BuiltinToolInputs, RenderInput } from 'claude-code'
import { restrictedInput, findForbiddenChinese, formatForbiddenSummary, hashTextCached, userSource } from './cjk'
import {
  cancelPreview,
  confirmPreview,
  displayMessage,
  retranslatePreview,
  showLocalText,
  startQuestionTranslation,
  translateOutputBlock,
  type TranslatorCtx,
} from './engine'
import { outputKey } from './store'
import type { $, QuestionRecord } from './types'

function clipLine(text: string, max = 90): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

export async function renderUserMessage(
  $: $,
  ctx: TranslatorCtx,
  e: RenderInput<'UserMessage'>,
  next: (ev: RenderInput<'UserMessage'>) => Promise<unknown>,
) {
  if (e.surface === 'terminal' && typeof e.viewport?.isFullscreen === 'boolean') ctx.knownFullscreen = e.viewport.isFullscreen
  const mode = ctx.displayMode

  if (e.props.task || e.props.from || !e.props.origin || !userSource(e.props.origin)) return next(e)
  const record = ctx.store.getInputByText(e.props.text)
  if (!record) return next(e)

  if (mode === 'zh-only') {
    if (e.props.isExpanded) {
      const expanded =
        record.action === 'unchanged'
          ? record.rawInput
          : `${record.rawInput}\n\n[EN -> Claude] ${record.refinedEnglish}${record.notes ? `\n[说明] ${displayMessage(record.notes)}` : ''}`
      return next({ ...e, props: { ...e.props, text: expanded } })
    }
    return next({ ...e, props: { ...e.props, text: record.rawInput } })
  }

  if (record.action === 'unchanged' && record.rawInput.trim() === record.refinedEnglish.trim()) {
    return next(e)
  }
  const bilingual = `${record.rawInput}\n↳ [EN] ${record.refinedEnglish}`
  return next({ ...e, props: { ...e.props, text: bilingual } })
}

async function waitForClassic($: $, job: Promise<void>) {
  const timer = new AbortController()
  try {
    await Promise.race([job, $.clock.sleep(20_000, { signal: timer.signal })])
  } finally {
    timer.abort()
  }
}

export async function renderAssistantMessage(
  $: $,
  ctx: TranslatorCtx,
  e: RenderInput<'AssistantMessage'>,
  next: (ev: RenderInput<'AssistantMessage'>) => Promise<unknown>,
) {
  if (e.surface === 'terminal' && typeof e.viewport?.isFullscreen === 'boolean') ctx.knownFullscreen = e.viewport.isFullscreen
  const mode = ctx.displayMode

  const rawText = e.props.text
  if (!rawText || !rawText.trim()) return next(e)

  const hash = hashTextCached(rawText)
  let record = ctx.store.getOutput(hash, e.props.isSummary)

  const isClassic = e.surface === 'terminal' && e.viewport?.isFullscreen === false
  if (ctx.autoTranslate && ctx.liveBlockHashes.has(hash)) {
    const epoch = ctx.outputEpoch
    const key = outputKey(hash, e.props.isSummary)
    const job = !record
      ? translateOutputBlock($, ctx, rawText, {
          isSummary: e.props.isSummary, classicSync: isClassic, epoch,
        })
      : ctx.inFlightOutputs.get(key)
    if (isClassic && job) {
      await waitForClassic($, job)
      // Classic cannot redraw a row after its render deadline. Only the starting render prints late results.
      if (!record && ctx.inFlightOutputs.get(key) === job) {
        void job.then(() => {
          const result = ctx.store.getOutput(hash, e.props.isSummary)
          if (ctx.outputEpoch === epoch && result?.status === 'done') showLocalText($, result.zh)
        })
      }
    }
    record = ctx.store.getOutput(hash, e.props.isSummary)
  }

  if (!record || record.model === 'skip') return next(e)

  if (mode === 'zh-only') {
    if ((record.status === 'done' || record.status === 'streaming') && record.zh) {
      return next({ ...e, props: { ...e.props, text: record.zh } })
    }
    if (record.status === 'error') {
      const { Box, Text } = $.ui.resolve(e)
      const original = await next(e)
      return Box({
        flexDirection: 'column',
        children: [original as never, Text({ dimColor: true, children: [`[Alternate view unavailable (${clipLine(record.error || 'unknown error', 64)})]`] })],
      })
    }
    const { Box, Text } = $.ui.resolve(e)
    const original = await next(e)
    return Box({
      flexDirection: 'column',
      children: [original as never, Text({ dimColor: true, children: ['[Preparing alternate view…]'] })],
    })
  }

  const { Box, Text, Markdown } = $.ui.resolve(e)
  const original = await next(e)

  if ((record.status === 'done' || record.status === 'streaming') && record.zh) {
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

  if (record.status === 'error') {
    return Box({
      flexDirection: 'column',
      children: [
        original as never,
        Text({ dimColor: true, children: [`[Could not prepare the alternate view (${clipLine(record.error || 'unknown error', 64)})]`] }),
      ],
    })
  }

  return Box({
    flexDirection: 'column',
    children: [original as never, Text({ dimColor: true, children: ['[Preparing alternate view…]'] })],
  })
}

export type Questions = BuiltinToolInputs['AskUserQuestion']['questions']

export function questionKey(questions: Questions) {
  return hashTextCached(`multiline:${JSON.stringify(questions)}`)
}

export function localizeQuestions(questions: Questions, record: QuestionRecord, terminal: boolean): Questions {
  if (questions.length !== record.items.length) return questions
  return questions.map((question, index) => {
    const item = record.items[index]
    if (!item?.questionZh || item.optionsZh.length !== (question.options?.length ?? 0)) return question

    const questionLines = [question.question, item.questionZh]
    const options = question.options?.map((option, optionIndex) => {
      const translation = item.optionsZh[optionIndex]
      if (!translation?.trim()) return option
      return { ...option, description: [option.description, translation].filter(Boolean).join('\n') }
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

export async function renderAskUserQuestion(
  $: $,
  ctx: TranslatorCtx,
  e: RenderInput<'AskUserQuestion'>,
  next: (ev: RenderInput<'AskUserQuestion'>) => Promise<unknown>,
) {
  const questions = e.props.questions as BuiltinToolInputs['AskUserQuestion']['questions']
  if (!Array.isArray(questions) || questions.length === 0) return next(e)

  const key = questionKey(questions)
  const record = ctx.store.getQuestionsByKey(key)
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

export async function renderPreviewPane($: $, ctx: TranslatorCtx, e: RenderInput<'Pane'>) {
  const preview = ctx.preview
  const { Box, Text, Button, Input } = $.ui.resolve(e)
  if (!preview) {
    return Text({ dimColor: true, children: ['No prompt is awaiting confirmation.'] })
  }

  const draftForbidden = restrictedInput(preview.draft)
    ? formatForbiddenSummary(findForbiddenChinese(preview.draft, 8, { skipCode: true }))
    : ''

  return Box({
    flexDirection: 'column',
    children: [
      Text({ dimColor: true, children: [`Original: ${clipLine(preview.rawInput, 120)}`] }),
      ...(preview.notes ? [Text({ dimColor: true, children: [`Notes: ${displayMessage(preview.notes)}`] })] : []),
      Box({
        marginTop: 1,
        children: [
          Input({
            key: 'preview-english',
            label: 'EN',
            placeholder: 'Prompt using supported characters',
            value: preview.draft,
            rows: 3,
            autoFocus: true,
            submitLabel: 'Send',
            onInput: value => {
              if (ctx.preview) {
                ctx.preview.draft = value
                ctx.preview.error = undefined
              }
            },
            onSubmit: async value => {
              if (ctx.preview) {
                ctx.preview.draft = value
                ctx.preview.error = undefined
              }
              await confirmPreview($, ctx)
            },
          }),
        ],
      }),
      ...(draftForbidden
        ? [Text({ color: 'red', children: [`The prompt contains forbidden characters (${draftForbidden}).`] })]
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
