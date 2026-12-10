import type { BuiltinToolInputs, RenderInput } from 'claude-code'
import { containsForbiddenChinese, findForbiddenChinese, formatForbiddenSummary, hashText } from './cjk'
import {
  cancelPreview,
  confirmPreview,
  retranslatePreview,
  setDisplayMode,
  startQuestionTranslation,
  switchBackend,
  translateOutputBlock,
  type TranslatorCtx,
} from './engine'
import type { $, BackendName, DisplayMode } from './types'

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
  if (typeof e.viewport?.isFullscreen === 'boolean') ctx.knownFullscreen = e.viewport.isFullscreen
  const mode = ctx.displayMode
  if (mode === 'off' || mode === 'pane') return next(e)

  const record = ctx.store.getInputByText(e.props.text)
  if (!record) return next(e)

  if (mode === 'zh-only') {
    if (e.props.isExpanded) {
      const expanded =
        record.action === 'unchanged'
          ? record.rawInput
          : `${record.rawInput}\n\n[EN -> Claude] ${record.refinedEnglish}${record.notes ? `\n[说明] ${record.notes}` : ''}`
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

export async function renderAssistantMessage(
  $: $,
  ctx: TranslatorCtx,
  e: RenderInput<'AssistantMessage'>,
  next: (ev: RenderInput<'AssistantMessage'>) => Promise<unknown>,
) {
  if (typeof e.viewport?.isFullscreen === 'boolean') ctx.knownFullscreen = e.viewport.isFullscreen
  const mode = ctx.displayMode
  if (mode === 'off' || mode === 'pane') return next(e)

  const rawText = e.props.text
  if (!rawText || !rawText.trim()) return next(e)

  const hash = hashText(rawText)
  let record = ctx.store.outputs.get(hash)

  const isClassic = e.surface === 'terminal' && e.viewport?.isFullscreen === false
  if (!record && (ctx.liveBlockHashes.has(hash) || e.props.isSummary)) {
    const job = translateOutputBlock($, ctx, rawText, {
      isSummary: e.props.isSummary,
      classicSync: isClassic,
    })
    if (isClassic) await job
    record = ctx.store.outputs.get(hash)
  } else if (record && (record.status === 'pending' || record.status === 'streaming') && isClassic) {
    await translateOutputBlock($, ctx, rawText, {
      isSummary: e.props.isSummary,
      classicSync: true,
    })
    record = ctx.store.outputs.get(hash)
  }

  if (!record) return next(e)

  if (mode === 'zh-only') {
    if ((record.status === 'done' || record.status === 'streaming') && record.zh) {
      return next({ ...e, props: { ...e.props, text: record.zh } })
    }
    if (record.status === 'error') {
      const { Box, Text } = $.ui.resolve(e)
      const original = await next(e)
      return Box({
        flexDirection: 'column',
        children: [original as never, Text({ dimColor: true, children: [`[Translation unavailable (${clipLine(record.error || 'unknown error', 64)})]`] })],
      })
    }
    const { Box, Text } = $.ui.resolve(e)
    const original = await next(e)
    return Box({
      flexDirection: 'column',
      children: [original as never, Text({ dimColor: true, children: ['[Translating to Chinese…]'] })],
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
            Text({ dimColor: true, children: [record.status === 'done' ? '[中文译文]' : '[Translating to Chinese…]'] }),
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
        Text({ dimColor: true, children: [`[Chinese translation failed (${clipLine(record.error || 'unknown error', 64)})]`] }),
      ],
    })
  }

  return Box({
    flexDirection: 'column',
    children: [original as never, Text({ dimColor: true, children: ['[Translating to Chinese…]'] })],
  })
}

export async function renderAskUserQuestion(
  $: $,
  ctx: TranslatorCtx,
  e: RenderInput<'AskUserQuestion'>,
  next: (ev: RenderInput<'AskUserQuestion'>) => Promise<unknown>,
) {
  if (ctx.displayMode === 'off') return next(e)

  const questions = e.props.questions as BuiltinToolInputs['AskUserQuestion']['questions']
  if (!Array.isArray(questions) || questions.length === 0) return next(e)

  const key = hashText(`multiline:${JSON.stringify(questions)}`)
  const record = ctx.store.getQuestionsByKey(key)
  if (!record) {
    startQuestionTranslation($, ctx, key, questions.map(({ question, options }) => ({
      question,
      options: options?.map(({ label, description }) => ({ label, description })),
    })))
  }
  if (record?.status !== 'done') return next(e)

  const localized = questions.map((question, index) => {
    const item = record.items[index]
    if (!item) return question

    const questionLines = [question.question, item.questionZh]
    const options = question.options?.map((option, optionIndex) => {
      const translation = item.optionsZh[optionIndex]
      if (!translation?.trim()) return option
      return { ...option, description: [option.description, translation].filter(Boolean).join('\n') }
    })

    // The terminal preview list draws only labels, which the host requires us to preserve.
    if (e.surface === 'terminal' && !question.multiSelect && question.options?.some(option => 'preview' in option && option.preview)) {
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
  return next({ ...e, props: { ...e.props, questions: localized } })
}

export async function renderTranslatorPane($: $, ctx: TranslatorCtx, e: RenderInput<'Pane'>) {
  const { Box, Text, Button, Markdown } = $.ui.resolve(e)
  const mode = ctx.displayMode
  const status = ctx.cachedStatus
  const activeBackend = status?.activeBackend ?? ctx.activeBackend
  const activeStats = activeBackend === 'gemini-api' ? status?.geminiApi : status?.agy

  const modeBtn = (target: DisplayMode, label: string, hotkey: string) =>
    Button({
      key: `mode-${target}`,
      label,
      hotkey,
      plain: true,
      dimColor: mode !== target,
      onPress: () => setDisplayMode($, ctx, target),
    })

  const backendBtn = (target: BackendName, label: string, hotkey: string) =>
    Button({
      key: `backend-${target}`,
      label,
      hotkey,
      plain: true,
      dimColor: activeBackend !== target,
      onPress: () => switchBackend($, ctx, target),
    })

  const statusLine = activeStats
    ? `Backend: ${activeBackend}${status?.failover ? ' (switched automatically)' : ''} · Model: ${activeStats.model} · Cache: ${activeStats.cacheHitPercent}%`
    : `Backend: ${activeBackend} · Initializing…`

  const recent = ctx.store.timeline.slice(-16)
  const entryNodes = recent.flatMap(item => {
    if (item.kind === 'user') {
      const rec = ctx.store.inputs.get(item.hash)
      if (!rec) return []
      return [
        Box({
          flexDirection: 'column',
          borderStyle: 'quote',
          paddingLeft: 1,
          marginTop: 1,
          children: [
            Text({ bold: true, children: [`你：${rec.rawInput}`] }),
            Text({ dimColor: true, children: [`[EN · ${rec.action}] ${rec.refinedEnglish}`] }),
          ],
        }),
      ]
    }
    const rec = ctx.store.outputs.get(item.hash)
    if (!rec) return []
    const body =
      rec.status === 'done' || rec.status === 'streaming'
        ? rec.zh
        : rec.status === 'error'
          ? `Translation failed (${rec.error || 'unknown error'})`
          : 'Translating…'
    return [
      Box({
        flexDirection: 'column',
        marginTop: 1,
        children: [
          Text({ bold: true, color: 'cyan', children: ['Claude（中文译文）：'] }),
          Markdown({ text: body }),
        ],
      }),
    ]
  })

  return Box({
    flexDirection: 'column',
    children: [
      Box({
        flexDirection: 'row',
        columnGap: 2,
        children: [
          modeBtn('bilingual', 'Bilingual', '1'),
          modeBtn('zh-only', 'Chinese Only', '2'),
          modeBtn('pane', 'Pane', '3'),
          modeBtn('off', 'Off', '4'),
          Text({ dimColor: true, children: ['|'] }),
          backendBtn('agy', 'AGY', 'a'),
          backendBtn('gemini-api', 'API', 'g'),
        ],
      }),
      Text({ dimColor: true, children: [statusLine] }),
      ...(entryNodes.length > 0
        ? entryNodes
        : [Text({ dimColor: true, children: ['Send a message in Chinese or English to see translations here.'] })]),
    ],
  })
}

export async function renderPreviewPane($: $, ctx: TranslatorCtx, e: RenderInput<'Pane'>) {
  const preview = ctx.preview
  const { Box, Text, Button, Input } = $.ui.resolve(e)
  if (!preview) {
    return Text({ dimColor: true, children: ['No prompt is awaiting confirmation.'] })
  }

  const draftForbidden = containsForbiddenChinese(preview.draft)
    ? formatForbiddenSummary(findForbiddenChinese(preview.draft))
    : ''

  return Box({
    flexDirection: 'column',
    children: [
      Text({ dimColor: true, children: [`Original: ${clipLine(preview.rawInput, 120)}`] }),
      ...(preview.notes ? [Text({ dimColor: true, children: [`Notes (${preview.action}): ${preview.notes}`] })] : []),
      Box({
        marginTop: 1,
        children: [
          Input({
            key: 'preview-english',
            label: 'EN',
            placeholder: 'English prompt (no Chinese text or fullwidth characters)',
            value: preview.english,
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
            key: 'preview-retranslate',
            label: preview.retranslating ? 'Retranslating…' : 'Retranslate',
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
