import type { RenderInput } from 'claude-code'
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

  const originKind = e.props.origin?.kind
  if (originKind !== 'composer' && originKind !== 'bridge') return next(e)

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
    await translateOutputBlock($, ctx, rawText, {
      isSummary: e.props.isSummary,
      classicSync: isClassic,
    })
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
    if (record.status === 'done' && record.zh) {
      return next({ ...e, props: { ...e.props, text: record.zh } })
    }
    if (record.status === 'streaming' && record.zh) {
      return next({ ...e, props: { ...e.props, text: `${record.zh} ▌` } })
    }
    if (record.status === 'error') {
      const { Box, Text } = $.ui.resolve(e)
      const original = await next(e)
      return Box({
        flexDirection: 'column',
        children: [original as never, Text({ dimColor: true, children: [`[译文不可用: ${clipLine(record.error || '翻译失败', 64)}]`] })],
      })
    }
    const { Box, Text } = $.ui.resolve(e)
    const original = await next(e)
    return Box({
      flexDirection: 'column',
      children: [original as never, Text({ dimColor: true, children: ['[正在翻译为中文…]'] })],
    })
  }

  const { Box, Text, Markdown } = $.ui.resolve(e)
  const original = await next(e)

  if (record.status === 'done' && record.zh) {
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
            Text({ dimColor: true, children: ['[中文译文]'] }),
            Markdown({ text: record.zh }),
          ],
        }),
      ],
    })
  }

  if (record.status === 'streaming' && record.zh) {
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
            Text({ dimColor: true, children: ['[中文译文 · 生成中…]'] }),
            Markdown({ text: `${record.zh} ▌` }),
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
        Text({ dimColor: true, children: [`[中文译文失败: ${clipLine(record.error || '未知错误', 64)}]`] }),
      ],
    })
  }

  return Box({
    flexDirection: 'column',
    children: [original as never, Text({ dimColor: true, children: ['[正在翻译为中文…]'] })],
  })
}

export async function renderAskUserQuestion(
  $: $,
  ctx: TranslatorCtx,
  e: RenderInput<'AskUserQuestion'>,
  next: (ev: RenderInput<'AskUserQuestion'>) => Promise<unknown>,
) {
  if (ctx.displayMode === 'off') return next(e)

  const questions = Array.isArray(e.props.questions) ? e.props.questions : []
  if (questions.length === 0) return next(e)

  const key = hashText(JSON.stringify(questions))
  const record = ctx.store.getQuestionsByKey(key)
  if (!record) {
    startQuestionTranslation($, ctx, key, questions)
  }

  const { Box, Text } = $.ui.resolve(e)
  const dialog = await next(e)

  const lines: string[] = []
  if (!record || record.status === 'pending') {
    lines.push('中文译文：正在翻译提问…')
  } else if (record.status === 'error') {
    lines.push(`中文译文失败：${clipLine(record.error || '请直接阅读下方英文', 50)}`)
  } else {
    const maxItems = e.surface === 'terminal' ? 2 : 4
    for (const item of record.items.slice(0, maxItems)) {
      if (item.questionZh) lines.push(`问：${clipLine(item.questionZh, 68)}`)
      if (item.optionsZh.length > 0) {
        const opts = item.optionsZh.slice(0, 4).map((o, i) => `${i + 1}.${clipLine(o, 22)}`).join(' / ')
        lines.push(`选：${clipLine(opts, 70)}`)
      }
    }
    if (record.items.length > maxItems) {
      lines.push(`…另有 ${record.items.length - maxItems} 项`)
    }
  }

  if (lines.length === 0) return dialog
  return Box({
    flexDirection: 'column',
    children: [
      Box({
        flexDirection: 'column',
        borderStyle: 'quote',
        paddingLeft: 1,
        children: lines.slice(0, 6).map(line => Text({ dimColor: true, children: [line] })),
      }),
      dialog as never,
    ],
  })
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
    ? `后端: ${activeBackend}${status?.failover ? ' (已自动切换)' : ''} · 模型: ${activeStats.model} · 缓存: ${activeStats.cacheHitPercent}% · 上下文: ${status?.canonicalEntries ?? 0} 条`
    : `后端: ${activeBackend} · 就绪中…`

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
      rec.status === 'done'
        ? rec.zh
        : rec.status === 'streaming'
          ? `${rec.zh} ▌`
          : rec.status === 'error'
            ? `(译文失败: ${rec.error || '未知错误'})`
            : '正在翻译…'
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
          modeBtn('bilingual', '双语', '1'),
          modeBtn('zh-only', '纯中', '2'),
          modeBtn('pane', '面板', '3'),
          modeBtn('off', '关闭', '4'),
          Text({ dimColor: true, children: ['|'] }),
          backendBtn('agy', 'AGY', 'a'),
          backendBtn('gemini-api', 'API', 'g'),
        ],
      }),
      Text({ dimColor: true, children: [statusLine] }),
      ...(entryNodes.length > 0
        ? entryNodes
        : [Text({ dimColor: true, children: ['暂无双语记录。发送中文或英文消息后将在此实时显示。'] })]),
    ],
  })
}

export async function renderPreviewPane($: $, ctx: TranslatorCtx, e: RenderInput<'Pane'>) {
  const preview = ctx.preview
  const { Box, Text, Button, Input } = $.ui.resolve(e)
  if (!preview) {
    return Text({ dimColor: true, children: ['没有待确认的提示词。'] })
  }

  const draftForbidden = containsForbiddenChinese(preview.draft)
    ? formatForbiddenSummary(findForbiddenChinese(preview.draft))
    : ''

  return Box({
    flexDirection: 'column',
    children: [
      Text({ dimColor: true, children: [`中文原句：${clipLine(preview.rawInput, 120)}`] }),
      ...(preview.notes ? [Text({ dimColor: true, children: [`润色说明（${preview.action}）：${preview.notes}`] })] : []),
      Box({
        marginTop: 1,
        children: [
          Input({
            key: 'preview-english',
            label: 'EN',
            placeholder: '纯英文提示词（严禁中文或全角符号）',
            value: preview.english,
            rows: 3,
            autoFocus: true,
            submitLabel: '发送',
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
        ? [Text({ color: 'red', children: [`红线阻断：包含禁止中文/全角字符 ${draftForbidden}`] })]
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
            label: '发送给 Claude',
            hotkey: 'y',
            variant: 'primary',
            onPress: () => confirmPreview($, ctx),
          }),
          Button({
            key: 'preview-retranslate',
            label: preview.retranslating ? '重新翻译中…' : '重新翻译',
            hotkey: 'r',
            onPress: () => retranslatePreview($, ctx),
          }),
          Button({
            key: 'preview-cancel',
            label: '取消 (Esc)',
            hotkey: 'n',
            role: 'dismiss',
            onPress: () => cancelPreview($),
          }),
        ],
      }),
    ],
  })
}
