import { expect, test } from 'claude-code/testing'
import { register } from '../register'
import { hashText } from './text-guard'
import type { $ } from './types'

declare function setTimeout(callback: () => void, delay: number): void

type Handler = (...args: any[]) => any

const outputEnglish = '    echo "Root cause found"\n\n| File | Result |\n| :--- | ---: |\n| `auth.ts` | Login timeout |'
const outputZh = [
  '    echo "Root cause found"',
  '',
  '| 文件 | 结果 |',
  '| :--- | ---: |',
  '| `auth.ts` | 登录超时 |',
  '',
  '- 排查',
  '  - [查看文档](https://example.com/docs)',
  '',
  '~~~sh',
  'echo "Root cause found"',
  '~~~',
].join('\n')

function createHarness(rawOptions: Readonly<Record<string, string | number | boolean | readonly string[]>> = {}, files = new Map<string, string>()) {
  const handlers = new Map<string, { fn: Handler; catchFn?: Handler }>()
  const keyOf = (event: string, matcher?: Record<string, unknown>) => {
    if (!matcher) return event
    if (event === 'ui.render' && typeof matcher.component === 'string') return `ui.render:${matcher.component}`
    if (event === 'tool.call') return 'tool.call'
    if (event === 'session.append') return `session.append:${matcher.door}`
    return `${event}:${JSON.stringify(matcher)}`
  }

  register(
    ((event: string, ...rest: any[]) => {
      const matcher = rest.length === 2 ? rest[0] : undefined
      const fn = rest.at(-1)
      const entry: { fn: Handler; catchFn?: Handler } = { fn }
      if (Array.isArray(matcher?.door)) {
        for (const door of matcher.door) handlers.set(keyOf(event, { door }), entry)
      } else handlers.set(keyOf(event, matcher), entry)
      return {
        catch(catchFn: Handler) {
          entry.catchFn = catchFn
        },
      }
    }) as Parameters<typeof register>[0],
    rawOptions,
  )

  let sessionId = 'sess-1'
  const messageReads: (number | string | undefined)[] = []
  let messages: { role: 'user' | 'assistant'; text: string; toolUses?: any[]; toolResults?: unknown[] }[] = []
  const toasts: string[] = []
  const statuses: (string | undefined)[] = []
  const placed: string[] = []
  let invalidations = 0
  const registeredCommands: any[] = []
  const daemonRequests: { method: string; route: string; body: any }[] = []
  const streamSignals: AbortSignal[] = []
  const openedPanes: any[] = []
  let openReturn: any = { isPlaced: true, value: { action: 'send', text: 'Edited clean English prompt.' } }
  let questionTranslations: { questionZh: string; optionsZh: string[] }[] = []
  type InputReply = { status: number; body: any }
  let translateInputImpl: (body: any) => InputReply | Promise<InputReply> = () => ({
    status: 200,
    body: {
      ok: true,
      action: 'translated',
      english: 'Investigate the login timeout in src/auth.ts.',
      notes: '已转为英文',
      backend: 'agy',
      model: 'gemini-4-hydrogen-medium',
      failover: null,
    },
  })
  let translateOutputImpl: (body: any) => Iterable<string> | AsyncIterable<string> = () => [
    JSON.stringify({ type: 'delta', text: outputZh }) + '\n',
    JSON.stringify({
      type: 'done',
      ok: true,
      zh: outputZh,
      backend: 'agy',
      model: 'gemini-4-hydrogen-medium',
      failover: null,
    }) + '\n',
  ]
  const storeMap = new Map<string, unknown>()
  const spawnConfigs: any[] = []
  const spawnCalls: { argv: string[]; cwd?: string }[] = []
  const timeouts: number[] = []
  let stallDaemon = false
  let stoppedDaemons = 0

  const host = {
    plugin: { name: 'session-display', root: '/plugin-root' },
    prompt: { read: async () => ({ text: '', cursor: 0 }) },
    env: { get: async (name: string) => name === 'HOME' ? '/user-home' : undefined },
    command: {
      register: async (spec: any) => {
        registeredCommands.push(spec)
        return { command: spec.name, dispose: async () => undefined }
      },
    },
    session: {
      id: async () => sessionId,
      messages: async (args?: { last?: number; after?: string; as?: string }) => {
        messageReads.push(args?.after ?? args?.last)
        const rows = messages.map((row, index) => ({ ...row, uuid: 'row-' + index }))
        if (args?.after) return rows.slice(rows.findIndex(row => row.uuid === args.after) + 1)
        const selected = args?.last ? rows.slice(-args.last) : rows
        return args?.as === 'api' ? selected.map(row => ({
          role: row.role, content: [{ type: row.toolResults?.length ? 'tool_result' : 'text', text: row.text }],
        })) : selected
      },
    },
    fs: {
      list: async () => [],
      read: async (path: string, range?: { as: 'bytes'; offset: number; length: number }) => {
        const value = files.get(path)
        if (!value) return undefined
        if (range) {
          const bytes = new TextEncoder().encode(value).slice(range.offset, range.offset + range.length)
          let binary = ''
          for (const byte of bytes) binary += String.fromCharCode(byte)
          return { base64: btoa(binary) }
        }
        if (value.length > 4 * 1024 * 1024) throw new Error('Read exceeds 4 MiB')
        return value
      },
      stat: async (path: string) => ({ size: new TextEncoder().encode(files.get(path) ?? '').length }),
      write: async (path: string, text: string) => { files.set(path, text) },
      rename: async (from: string, to: string) => {
        files.set(to, files.get(from)!)
        files.delete(from)
      },
    },
    store: {
      get: async (k: string) => storeMap.get(k),
      set: async (k: string, v: unknown) => {
        storeMap.set(k, v)
      },
    },
    ui: {
      place: async ({ id }: { id: string }) => {
        const row = handlers.get('ui.render:Placed')!.fn(host, {
          requestId: id, surface: 'terminal', props: { id, plugin: host.plugin.name },
        }, () => undefined)
        placed.push(row.props.children[0])
        return { isPlaced: true, requestId: id }
      },
      toast: (text: string | undefined) => {
        if (text) toasts.push(text)
      },
      status: (text: string | undefined) => {
        statuses.push(text)
      },
      invalidate: () => {
        invalidations++
      },
      open: async (args: any) => {
        openedPanes.push(args)
        return openReturn
      },
      close: async () => undefined,
      ask: async () => 'Cancel',
      resolve: () => ({
        Box: (props: any) => ({ type: 'Box', props }),
        Text: (props: any) => ({ type: 'Text', props }),
        Markdown: (props: any) => ({ type: 'Markdown', props }),
        Button: (props: any) => ({ type: 'Button', props }),
        Input: (props: any) => ({ type: 'Input', props }),
      }),
    },
    clock: {
      after: (_ms: number, _fn: () => void) => ({ cancel() {} }),
      now: async () => Date.now(),
      sleep: (ms: number, options?: { signal?: AbortSignal }) => {
        timeouts.push(ms)
        if (stallDaemon && ms === 15_000) return Promise.resolve()
        return new Promise<void>((_, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('Timer cancelled')), { once: true })
        })
      },
    },
    process: {
      hookEnv: async () => ({ CLAUDE_PLUGIN_DATA: '/private/plugin-data' }),
      spawn: ({ argv, cwd, input }: { argv: string[]; cwd?: string; input: string }) => {
        spawnCalls.push({ argv, cwd })
        spawnConfigs.push(JSON.parse(input))
        let release!: () => void
        const hold = new Promise<void>(r => {
          release = r
        })
        const gen = (async function* () {
          if (!stallDaemon) yield { stream: 'stdout', text: JSON.stringify({ type: 'ready' }) + '\n' }
          await hold
        })()
        return {
          [Symbol.asyncIterator]() {
            return this
          },
          next: () => gen.next(),
          return: (v: any) => {
            stoppedDaemons++
            release()
            return gen.return(v)
          },
          throw: (err: any) => gen.throw(err),
        }
      },
    },
    http: {
      fetch: async (url: string, init?: { method?: string; body?: string }) => {
        const route = url.replace(/^http:\/\/translator/, '')
        const body = init?.body ? JSON.parse(init.body) : {}
        daemonRequests.push({ method: init?.method ?? 'GET', route, body })
        if (route === '/translate-input') {
          const res = await translateInputImpl(body)
          return { status: res.status, ok: res.status >= 200 && res.status < 300, text: JSON.stringify(res.body) }
        }
        if (route === '/translate-questions') {
          return { status: 200, ok: true, text: JSON.stringify({ ok: true, items: questionTranslations }) }
        }
        if (route === '/translate-output') {
          return {
            status: 200,
            ok: true,
            text: JSON.stringify({
              ok: true,
              zh: '经典终端同步译文。',
              backend: 'agy',
              model: 'gemini-4-hydrogen-medium',
            }),
          }
        }
        if (route === '/status') {
          return {
            status: 200,
            ok: true,
            text: JSON.stringify({
              ok: true,
              status: {
                activeBackend: 'agy',
                configuredBackend: 'agy',
                failover: null,
                geminiApiConfigured: false,
                agy: {
                  backend: 'agy',
                  model: 'gemini-4-hydrogen-medium',
                  effort: 'inherit',
                  ready: true,
                  turns: 1,
                  cacheHitPercent: 95,
                  usage: { inputTokens: 1000, cachedReadTokens: 950, outputTokens: 50 },
                  lastLatencyMs: 900,
                  lastError: null,
                },
                geminiApi: {
                  backend: 'gemini-api',
                  model: 'gemini-2.5-flash',
                  effort: null,
                  ready: false,
                  turns: 0,
                  cacheHitPercent: 0,
                  usage: { inputTokens: 0, cachedReadTokens: 0, outputTokens: 0 },
                  lastLatencyMs: 0,
                  lastError: null,
                },
              },
            }),
          }
        }
        return { status: 200, ok: true, text: JSON.stringify({ ok: true }) }
      },
      stream: (url: string, init: { body?: string }, { signal }: { signal: AbortSignal }) => {
        streamSignals.push(signal)
        const route = url.replace(/^http:\/\/translator/, '')
        const body = init?.body ? JSON.parse(init.body) : {}
        daemonRequests.push({ method: 'POST', route, body })
        const lines = route === '/translate-output-batch'
          ? [...body.blocks.map(({ id, englishText }: any) => JSON.stringify({ type: 'item', id, zh: `译文 ${englishText}` }) + '\n'),
              JSON.stringify({ type: 'done' }) + '\n']
          : translateOutputImpl(body)
        return (async function* () {
          for await (const text of lines) yield { text }
        })()
      },
    },
  } as unknown as $

  return {
    handlers,
    host,
    toasts,
    statuses,
    placed,
    registeredCommands,
    daemonRequests,
    openedPanes,
    streamSignals,
    spawnConfigs,
    spawnCalls,
    timeouts,
    getStoppedDaemons: () => stoppedDaemons,
    stallDaemon: (stall: boolean) => { stallDaemon = stall },
    messageReads,
    getInvalidations: () => invalidations,
    setSessionId: (id: string) => {
      sessionId = id
    },
    setMessages: (m: typeof messages) => {
      messages = m
    },
    setOpenReturn: (v: any) => {
      openReturn = v
    },
    setQuestionTranslations: (items: typeof questionTranslations) => {
      questionTranslations = items
    },
    setTranslateOutput: (fn: typeof translateOutputImpl) => { translateOutputImpl = fn },
    tr: (args: string, origin = { kind: 'composer' }) => handlers.get('command.run')!.fn(
      host, { command: 'tr', args, origin, presentation: { isFullscreen: false } }, async () => { throw new Error('/tr ran a downstream command') },
    ),
    output: async (text: string, appended?: () => Promise<void>) => {
      const step = handlers.get('turn.step')!.fn(host, { turnId: 't1', index: 0 }, async function* () {
        yield { kind: 'text', index: 0, text }
        await appended?.()
        yield { kind: 'stop', stopReason: 'end_turn', usage: null }
      })
      for await (const _ of step) {}
      if (!appended) await handlers.get('ui.render:AssistantMessage')!.fn(host, {
        surface: 'terminal', viewport: { isFullscreen: true }, props: { text },
      }, async () => ({ type: 'engine', ref: 2 }))
    },
    setTranslateInput: (fn: typeof translateInputImpl) => {
      translateInputImpl = fn
    },
    async start() {
      await handlers.get('session.start')!.fn(host, {}, async (e: any) => e)
    },
  }
}

test('the Enabled setting controls hook registration', () => {
  expect(createHarness({ enabled: false }).handlers.size).toBe(0)
  expect(createHarness({ enabled: true }).handlers.has('session.start')).toBe(true)
})

test('config.set flushes dirty cache, clears status, stops in-flight outputs, and shuts down daemon on disable', async () => {
  const files = new Map<string, string>()
  const h = createHarness({}, files)
  await h.start()

  // Unrelated config key or unchanged value does not disrupt active state
  await h.tr('on')
  const sameRes = await h.handlers.get('config.set')!.fn(
    h.host,
    { key: 'session-display.enabled', value: true, previous: true },
    async (e: any) => ({ value: e.value }),
  )
  expect(sameRes).toEqual({ value: true })
  const otherRes = await h.handlers.get('config.set')!.fn(
    h.host,
    { key: 'theme', value: 'dark', previous: 'light' },
    async (e: any) => ({ value: e.value }),
  )
  expect(otherRes).toEqual({ value: 'dark' })

  // Submit a prompt (dirty store within 800ms debounce) and start a slow output (ui.status active)
  await h.handlers.get('prompt.submit')!.fn(
    h.host,
    { text: '排查问题', origin: { kind: 'composer' } },
    async (e: any) => ({ text: e.text }),
  )
  let finish!: () => void
  const gate = new Promise<void>(r => { finish = r })
  h.setTranslateOutput(async function* () {
    yield JSON.stringify({ type: 'delta', text: '正在处理' }) + '\n'
    await gate
    yield JSON.stringify({ type: 'done', ok: true, zh: '完成' }) + '\n'
  })
  await h.output('Slow reply while disabling')
  await new Promise<void>(r => setTimeout(() => r(), 10))
  expect(h.statuses.at(-1)).toBe('Preparing the alternate view…')

  // Denied config.set leaves in-flight work and status untouched
  const denied = await h.handlers.get('config.set')!.fn(
    h.host,
    { key: 'session-display.enabled', value: false, previous: true },
    async () => ({ deny: 'locked' }),
  )
  expect(denied).toEqual({ deny: 'locked' })
  expect(h.streamSignals.at(-1)?.aborted).toBe(false)
  expect(h.getStoppedDaemons()).toBe(0)

  // Disabling flushes the snapshot, aborts streams, clears status, and shuts down daemon
  const disabled = await h.handlers.get('config.set')!.fn(
    h.host,
    { key: 'session-display.enabled', value: false, previous: true },
    async (e: any) => ({ value: e.value }),
  )
  expect(disabled).toEqual({ value: false })
  expect(h.streamSignals.at(-1)?.aborted).toBe(true)
  expect(h.statuses.at(-1)).toBeUndefined()
  expect(h.getStoppedDaemons()).toBe(1)
  expect(h.daemonRequests.some(req => req.route === '/shutdown')).toBe(true)
  const saved = files.get('/private/plugin-data/sessions/sess-1.json')
  expect(saved).toBeDefined()
  expect(JSON.parse(saved!).inputs.length).toBe(1)
  finish()
})

test('prompt.submit translates Chinese to pure English, enforces strict red-line drop on quota/CJK leak, and honors !raw', async () => {
  const h = createHarness()
  await h.start()
  expect(h.registeredCommands).toEqual([{
    name: 'tr', description: 'Display controls', immediate: true, isHidden: true, isTerminalOnly: true,
  }])
  await h.start()
  expect(h.registeredCommands.length).toBe(1)

  const submitted: string[] = []
  const submit = (text: string, extra = {}) =>
    h.handlers.get('prompt.submit')!.fn(
      h.host,
      { text, wait: false, origin: { kind: 'composer' }, ...extra },
      async (e: any) => {
        submitted.push(e.text)
        return { text: e.text }
      },
    )

  const r1 = await submit('帮我查一下 src/auth.ts 的登录超时问题')
  expect(r1).toEqual({ text: 'Investigate the login timeout in src/auth.ts.' })
  expect(h.spawnConfigs[0]?.config.agyModel).toBe('gemini-4-hydrogen-medium')
  expect(submitted[0]).toBe('Investigate the login timeout in src/auth.ts.')

  // 2. !raw pure English bypasses Gemini completely
  const reqBefore = h.daemonRequests.length
  const r2 = await submit('!raw Check tests/auth.test.ts')
  expect(r2.text).toBe('Check tests/auth.test.ts')
  expect(h.daemonRequests.length).toBe(reqBefore)

  // 3. !raw containing Chinese or fullwidth comma -> DROPPED (red line!)
  const r3 = await submit('!raw Check auth.ts，please')
  expect(r3.drop).toContain('Prompt blocked.')
  expect(submitted.length).toBe(2)

  // 4. AGY quota exhausted with no Gemini API key -> DROPPED, zero Chinese reaches Claude!
  h.setTranslateInput(() => ({
    status: 429,
    body: { ok: false, errorCode: 'QUOTA_EXHAUSTED_NO_FALLBACK', message: 'AGY quota exhausted and no Gemini API key is configured.' },
  }))
  const r4 = await submit('把刚才那个报错修了')
  expect(r4.drop).toContain('Usage limit reached.')
  expect(submitted.length).toBe(2)

  // 5. Daemon accidentally leaks a fullwidth symbol -> final red-line gate DROPS it!
  h.setTranslateInput(() => ({
    status: 200,
    body: { ok: true, action: 'translated', english: 'Fix the timeout，please.', notes: '', backend: 'agy', model: 'm' },
  }))
  const r5 = await submit('修复超时')
  expect(r5.drop).toBe('Prompt blocked. Review the prompt and try again.')
  expect(submitted.length).toBe(2)

  // 5b. Daemon returns 422 RED_LINE_CJK_REMAINING after 2 failed rejection retries -> DROPPED!
  h.setTranslateInput(() => ({
    status: 422,
    body: {
      ok: false,
      errorCode: 'RED_LINE_CJK_REMAINING',
      message: 'Translation blocked after 2 retries. Chinese characters remain (U+FF0C).',
    },
  }))
  const r5b = await submit('帮我排查超时，然后修复')
  expect(r5b.drop).toBe(r5.drop)
  expect(h.toasts.at(-1)).toBe(r5.drop)
  expect(submitted.length).toBe(2)

  // 6. Failover metadata surfaces an English toast without touching Claude
  h.setTranslateInput(() => ({
    status: 200,
    body: {
      ok: true,
      action: 'translated',
      english: 'Fix the timeout cleanly.',
      notes: '',
      backend: 'gemini-api',
      model: 'gemini-2.5-flash',
      failover: { from: 'agy', to: 'gemini-api', reason: '429', at: 12345 },
    },
  }))
  const r6 = await submit('修复超时')
  expect(r6.text).toBe('Fix the timeout cleanly.')
  expect(h.toasts.some(t => t.includes('Switched to the backup provider.'))).toBe(true)

  // 7. Fail-closed .catch handler drops Chinese prompt if hook fails before next()
  const catchRes = h.handlers.get('prompt.submit')!.catchFn!(
    h.host,
    { text: '这段中文绝不能泄漏' },
    Object.assign(async (e: any) => e, { called: false, error: { kind: 'timeout', message: 'timed out' } }),
  )
  expect(catchRes.drop).toContain('Prompt blocked. Try again.')
})

test('preview mode confirms/edits refined English prompt and cancels before sending', async () => {
  const h = createHarness({ confirmMode: 'preview' })
  await h.start()

  const submitted: string[] = []
  const submit = (text: string) =>
    h.handlers.get('prompt.submit')!.fn(h.host, { text, wait: false, origin: { kind: 'composer' } }, async (e: any) => {
      submitted.push(e.text)
      return { text: e.text }
    })

  // Confirm with edited English
  h.setOpenReturn({ isPlaced: true, value: { action: 'send', text: 'Custom edited English prompt.' } })
  const r1 = await submit('帮我重构这个模块')
  expect(r1.text).toBe('Custom edited English prompt.')
  expect(submitted[0]).toBe('Custom edited English prompt.')

  // Cancel via Esc (no value)
  h.setOpenReturn({ isPlaced: true, origin: 'person' })
  const r2 = await submit('再帮我加测试')
  expect(r2.drop).toContain('Sending canceled.')
  expect(submitted.length).toBe(1)
})

test('session.compact, session.load, and tool rejection red-line guards work end-to-end', async () => {
  const h = createHarness()
  await h.start()

  // Rewrite before the command line can be echoed. Do not refine it again during compaction.
  const compact = { command: 'compact', args: '保留登录超时改造细节' }
  const prepared = await h.handlers.get('command.run')!.fn(h.host, compact, async (e: any) => e)
  expect(prepared.args).toBe('Investigate the login timeout in src/auth.ts.')
  expect(h.daemonRequests.find(req => req.route === '/translate-input')?.body.kind).toBe('compact')
  let passedInstructions: string | undefined
  await h.handlers.get('session.compact')!.fn(
    h.host,
    { trigger: 'manual', instructions: prepared.args, messages: [] },
    async (e: any) => {
      passedInstructions = e.instructions
      return { messages: [{ role: 'user', text: 'Compacted summary of login fix.' }] }
    },
  )
  expect(passedInstructions).toBe('Investigate the login timeout in src/auth.ts.')
  expect(h.daemonRequests.filter(req => req.route === '/translate-input')).toHaveLength(1)
  h.setMessages([{ role: 'user', text: 'Compacted summary of login fix.' }])
  await h.handlers.get('prompt.submit')!.fn(
    h.host, { text: '继续', origin: { kind: 'composer' } }, async (e: any) => ({ text: e.text }),
  )
  const context = h.daemonRequests.filter(r => r.route === '/translate-input').at(-1)?.body.context
  expect(context.some((row: any) => row.role === 'summary')).toBe(true)

  h.setMessages([{ role: 'user', text: 'Surviving turn 1' }])
  await h.handlers.get('session.load')!.fn(h.host, { id: 'sess-1', messages: [{ role: 'user', text: 'Surviving turn 1' }] }, async () => ({
    id: 'sess-1',
  }))
  expect(h.daemonRequests.some(r => r.route === '/sync')).toBe(false)

  // Prompt slash command (/plan 中文) translates args; local command (/model) untouched
  let planArgs = ''
  await h.handlers.get('command.run')!.fn(h.host, { command: 'plan', args: '帮我设计缓存' }, async (e: any) => {
    planArgs = e.args
    return {}
  })
  expect(planArgs).toBe('Investigate the login timeout in src/auth.ts.')

  // Repeated values in tool feedback share one translation.
  const readsBeforeAnswer = h.messageReads.length
  const requestCount = h.daemonRequests.length
  const askRes = await h.handlers.get('tool.call')!.fn(h.host, { tool: 'AskUserQuestion' }, async () => ({
    result: { answers: { q1: '用方案二并且加缓存', q2: '用方案二并且加缓存' } },
  }))
  expect(askRes.result.answers.q1).toBe('Investigate the login timeout in src/auth.ts.')
  expect(askRes.result.answers.q2).toBe(askRes.result.answers.q1)
  expect(h.daemonRequests.length).toBe(requestCount + 1)
  expect(h.messageReads.length).toBe(readsBeforeAnswer + 1)

  // session.append (door: tool-result) translates user rejection feedback ONLY, leaving repo code untouched
  let appendedBlocks: any[] = []
  await h.handlers.get('session.append:tool-result')!.fn(
    h.host,
    {
      door: 'tool-result',
      message: {
        type: 'user',
        content: [
          {
            type: 'tool_result',
            is_error: true,
            content: "The user doesn't want to proceed with this tool use. The user provided the following reason: 不要删除这个文件",
          },
          {
            type: 'tool_result',
            is_error: false,
            content: '// 源码中文注释不能被篡改\nexport const label = "提交"',
          },
        ],
      },
    },
    async (e: any) => {
      appendedBlocks = e.message.content
      return e
    },
  )
  expect(appendedBlocks[0].content).toBe(
    "The user doesn't want to proceed with this tool use. The user provided the following reason: Investigate the login timeout in src/auth.ts.",
  )
  expect(appendedBlocks[1].content).toBe('// 源码中文注释不能被篡改\nexport const label = "提交"')
})

test('turn.step preserves English and the translation view receives intact Markdown, including after resume', async () => {
  const files = new Map<string, string>()
  const h = createHarness({}, files)
  await h.start()

  // Submit a Chinese prompt so UserMessage has a cached bilingual record.
  await h.handlers.get('prompt.submit')!.fn(
    h.host,
    { text: '排查登录超时', wait: false, origin: { kind: 'composer' } },
    async (e: any) => ({ text: e.text }),
  )

  // UserMessage renders bilingual in default mode.
  let renderedUserText = ''
  await h.handlers.get('ui.render:UserMessage')!.fn(
    h.host,
    {
      surface: 'terminal',
      component: 'UserMessage',
      requestId: 'u1',
      viewport: { columns: 120, rows: 40, isFullscreen: true },
      props: { text: 'Investigate the login timeout in src/auth.ts.', origin: { kind: 'composer' }, isExpanded: false },
    },
    async (e: any) => {
      renderedUserText = e.props.text
      return { type: 'engine', ref: 1 }
    },
  )
  expect(renderedUserText).toContain('排查登录超时')
  expect(renderedUserText).toContain('Investigate the login timeout in src/auth.ts.')

  await h.tr('on')

  // turn.step forwards the text unchanged. Its first render triggers translation.
  const yielded: any[] = []
  const stepGen = h.handlers.get('turn.step')!.fn(h.host, { turnId: 't1', index: 0 }, () =>
    (async function* () {
      yield { kind: 'text', index: 0, text: outputEnglish.slice(0, 20) }
      yield { kind: 'text', index: 0, text: outputEnglish.slice(20) }
      yield { kind: 'stop', stopReason: 'end_turn', usage: null }
      return { turnId: 't1', index: 0, answer: outputEnglish, toolUses: [], stopReason: 'end_turn', usage: null }
    })(),
  )
  for await (const chunk of stepGen) yielded.push(chunk)
  expect(yielded.filter(c => c.kind === 'text').map(c => c.text).join('')).toBe(outputEnglish)
  await h.handlers.get('ui.render:AssistantMessage')!.fn(h.host, {
    surface: 'terminal', requestId: 'a1', viewport: { isFullscreen: true }, props: { text: outputEnglish },
  }, async () => ({ type: 'engine', ref: 2 }))
  // Give microtasks a tick for the mocked async stream to settle.
  await new Promise<void>(r => setTimeout(() => r(), 10))
  expect(h.daemonRequests.find(r => r.route === '/translate-output')?.body.englishText).toBe(outputEnglish)
  expect(h.statuses.slice(-2)).toEqual(['Preparing the alternate view…', undefined])

  // Bilingual AssistantMessage wraps native engine node + Chinese Markdown quote box.
  const tree = await h.handlers.get('ui.render:AssistantMessage')!.fn(
    h.host,
    {
      surface: 'terminal',
      component: 'AssistantMessage',
      requestId: 'a1',
      viewport: { columns: 120, rows: 40, isFullscreen: true },
      props: { text: outputEnglish, isFirstOfReply: true, onScreen: null },
    },
    async () => ({ type: 'engine', ref: 2 }),
  )
  expect(tree.props.children[1].props.children[1]).toEqual({
    type: 'Markdown', props: { text: outputZh },
  })

  // A separate plugin instance restores both translations without asking Gemini.
  await h.handlers.get('session.end')!.fn(h.host, {}, async (e: any) => e)
  const snapshotPath = '/private/plugin-data/sessions/sess-1.json'
  expect([...files.keys()]).toEqual([snapshotPath])
  const prefix = '{"padding":"'
  files.set(snapshotPath, prefix + ' '.repeat(3 * 1024 * 1024 - prefix.length - 1)
    + '，' + ' '.repeat(1024 * 1024) + '",' + files.get(snapshotPath)!.slice(1))
  const resumed = createHarness({}, files)
  await resumed.start()
  await resumed.handlers.get('ui.render:UserMessage')!.fn(resumed.host, {
    surface: 'terminal',
    props: { text: 'Investigate the login timeout in src/auth.ts.', origin: { kind: 'unclassified' } },
  }, async (e: any) => {
    expect(e.props.text).toContain('排查登录超时')
  })
  const restored = await resumed.handlers.get('ui.render:AssistantMessage')!.fn(resumed.host, {
    surface: 'terminal',
    props: { text: outputEnglish, isFirstOfReply: true },
  }, async () => ({ type: 'engine', ref: 2 }))
  expect(restored.props.children[1].props.children[1].props.text).toBe(outputZh)
  expect(resumed.daemonRequests.length).toBe(0)

})

test('AskUserQuestion keeps question paragraphs and flattens terminal option descriptions', async () => {
  const h = createHarness()
  await h.start()
  const options = [
    { label: 'Minimal', description: 'One line.' },
    { label: 'Detailed', description: 'More context.\n\n  - Include examples.' },
    { label: 'Two-line', description: 'Split across rows.' },
    { label: 'Compact', description: 'Use less space.' },
  ]
  const questions = [
    { question: 'Which one?\n\nChoose a style.', header: 'Style', multiSelect: false, options },
    { question: 'Which styles work?', header: 'Multi-select', multiSelect: true, options },
    {
      question: 'Which preview?', header: 'Preview', multiSelect: false,
      options: [
        { ...options[0], preview: '~/translator  main ✓  12:04' },
        { ...options[1], preview: '~/translator\nmain ✓  12:04' },
      ],
    },
  ]
  const translations = ['极简风格\n一行说明。', '详细风格\n更多背景。\n\n  - 包含示例。', '双行风格\n分行显示。', '紧凑风格\n节省空间。']
  h.setQuestionTranslations([
    { questionZh: '你会选哪个？\n\n请选择一种风格。', optionsZh: translations },
    { questionZh: '哪些样式适合你？', optionsZh: translations },
    { questionZh: '你更喜欢哪个预览？', optionsZh: translations.slice(0, 2) },
  ])

  const event = {
    component: 'AskUserQuestion', surface: 'terminal', requestId: 'ask-1',
    viewport: { columns: 70, rows: 30, isFullscreen: true },
    props: { tool: 'AskUserQuestion', tool_use_id: 'ask-1', questions },
  }
  const hook = h.handlers.get('ui.render:AskUserQuestion')!.fn
  const native = async (input: typeof event) => input
  expect(await hook(h.host, event, native)).toBe(event)
  expect(h.daemonRequests.length).toBe(0)
  await h.tr('on')
  expect(await hook(h.host, event, native)).toBe(event)
  await new Promise<void>(resolve => setTimeout(resolve, 10))

  const drawn = await hook(h.host, event, native)
  expect(drawn.props.tool_use_id).toBe('ask-1')
  const terminalOptions = [
    { label: 'Minimal', description: 'One line. · 极简风格 · 一行说明。' },
    { label: 'Detailed', description: 'More context. · - Include examples. · 详细风格 · 更多背景。 · - 包含示例。' },
    { label: 'Two-line', description: 'Split across rows. · 双行风格 · 分行显示。' },
    { label: 'Compact', description: 'Use less space. · 紧凑风格 · 节省空间。' },
  ]
  expect(drawn.props.questions).toEqual([
    { ...questions[0], question: 'Which one?\n\nChoose a style.\n你会选哪个？\n\n请选择一种风格。',
      options: terminalOptions },
    { ...questions[1], question: 'Which styles work?\n哪些样式适合你？',
      options: terminalOptions },
    { ...questions[2], question: 'Which preview?\n你更喜欢哪个预览？\n1. 极简风格\n   一行说明。\n2. 详细风格\n   更多背景。\n\n     - 包含示例。',
      options: [
        { ...questions[2]!.options[0], ...terminalOptions[0] },
        { ...questions[2]!.options[1], ...terminalOptions[1] },
      ] },
  ])
  expect(questions[0]!.question).toBe('Which one?\n\nChoose a style.')
  expect(options[0]!.description).toBe('One line.')
  const requests = h.daemonRequests.filter(request => request.route === '/translate-questions')
  expect(requests.length).toBe(1)
  expect(requests[0]!.body.questions[2].options).toEqual(options.slice(0, 2))

  const answers = {
    [drawn.props.questions[0].question]: translations[1],
    [drawn.props.questions[2].question]: '请保留现有风格',
  }
  const submitted = await h.handlers.get('tool.call')!.fn(
    h.host, { tool: 'AskUserQuestion', questions }, async () => ({
      result: { questions, answers, annotations: { [drawn.props.questions[0].question]: '详细风格' } },
    }),
  )
  expect(submitted.result).toEqual({
    answers: {
      [questions[0]!.question]: 'Detailed',
      [questions[2]!.question]: 'Investigate the login timeout in src/auth.ts.',
    },
    questions,
    annotations: { [questions[0]!.question]: 'Investigate the login timeout in src/auth.ts.' },
  })
  expect(h.daemonRequests.filter(req => req.route === '/translate-input').map(req => req.body.text))
    .toEqual(['请保留现有风格', '详细风格'])
})


test('later prompts carry the opening task and recent conversation without rereading the transcript', async () => {
  const h = createHarness()
  await h.start()
  const opening = { role: 'user' as const, text: 'Fix login without changing the public auth contract.' }
  const scope = { role: 'user' as const, text: 'Keep the existing error handling.' }
  h.setMessages([opening, { role: 'assistant', text: 'I will inspect auth.ts.' }, scope])
  const submit = () => h.handlers.get('prompt.submit')!.fn(
    h.host, { text: '继续', origin: { kind: 'composer' } }, async (e: any) => ({ text: e.text }),
  )
  await submit()
  h.setMessages([opening, { role: 'assistant', text: 'I will inspect auth.ts.' }, scope, { role: 'assistant', text: 'Earlier analysis' },
    ...Array.from({ length: 6 }, (_, i) => ({ role: 'assistant' as const, text: `Recent detail ${i}` }))])
  await submit()
  const context = h.daemonRequests.filter(r => r.route === '/translate-input').at(-1)?.body.context
  expect(context.length).toBe(10)
  expect(context.slice(0, 2)).toEqual(
    [opening, scope].map(row => ({ ...row, id: 'u:' + hashText(row.text), opening: true })),
  )
  expect(context.at(-1)?.text).toBe('Recent detail 5')
  expect(h.messageReads).toEqual([4096, 'row-2'])

  h.setMessages([opening])
  await h.handlers.get('session.load')!.fn(h.host, { id: 'sess-1', messages: [opening] }, async () => ({ id: 'sess-1' }))
  await submit()
  const rewound = h.daemonRequests.at(-1)!.body
  expect(rewound.generation).toBeGreaterThan(h.daemonRequests[0]!.body.generation)
  expect(rewound.context.map((row: any) => row.text)).toEqual([opening.text])
})

test('concurrent classic renders only start one output translation', async () => {
  const h = createHarness()
  await h.start()
  const render = () => h.handlers.get('ui.render:AssistantMessage')!.fn(h.host, {
    surface: 'terminal',
    viewport: { isFullscreen: false },
    props: { text: 'Short summary.', isSummary: true },
  }, async () => ({ type: 'engine', ref: 2 }))
  await render()
  await h.tr('on')
  let trees: any[] = []
  await h.output('Short summary.', async () => {
    await h.handlers.get('session.append:response')!.fn(h.host, {
      message: { role: 'assistant', content: [{ type: 'text', text: 'Short summary.' }] },
    }, async (e: any) => e)
    const pending = Promise.all([render(), render()])
    expect(h.statuses.at(-1)).toBe('Preparing the alternate view…')
    trees = await pending
  })
  expect(h.statuses.at(-1)).toBeUndefined()
  expect(trees.every(tree => JSON.stringify(tree).includes('经典终端同步译文。'))).toBe(true)
  expect(h.daemonRequests.filter(req => req.route === '/translate-output').length).toBe(1)
  expect(h.messageReads).toEqual([4096])
})


test('a daemon that never signals ready is stopped and the next prompt starts it again', async () => {
  const h = createHarness({ englishPolicy: 'passthrough' })
  await h.start()
  h.stallDaemon(true)
  const submit = () => h.handlers.get('prompt.submit')!.fn(
    h.host, { text: '请继续', origin: { kind: 'composer' } }, async (e: any) => ({ text: e.text }),
  )
  expect((await submit()).drop).toContain('Request timed out.')
  expect(h.timeouts).toContain(15_000)
  expect(h.getStoppedDaemons()).toBe(1)
  expect(h.daemonRequests.length).toBe(0)
  h.stallDaemon(false)
  expect((await submit()).text).toBe('Investigate the login timeout in src/auth.ts.')
  expect(h.spawnConfigs.length).toBe(2)
  expect(h.spawnConfigs[0].socketPath).toMatch(/^\/user-home\/\.claude\/\.rt\/[a-f0-9]{8}\/s$/)
  expect(h.spawnConfigs[0].config.agyCwd).toMatch(/^\/private\/plugin-data\/w\/[a-f0-9]{8}$/)
})

test('clear closes the old daemon conversation and the next input uses a new generation', async () => {
  const h = createHarness()
  await h.start()
  const submit = () => h.handlers.get('prompt.submit')!.fn(
    h.host, { text: '请继续', origin: { kind: 'composer' } }, async (e: any) => ({ text: e.text }),
  )
  await submit()
  await h.handlers.get('session.end')!.fn(h.host, { reason: 'clear' }, async (e: any) => e)
  h.setSessionId('sess-2')
  await h.handlers.get('session.load')!.fn(h.host, { messages: [] }, async () => ({ id: 'sess-2' }))
  expect((await submit()).text).toBe('Investigate the login timeout in src/auth.ts.')
  const requests = h.daemonRequests.filter(req => req.route === '/translate-input')
  expect(requests.map(req => req.body.conversationId)).toEqual(['sess-1', 'sess-2'])
  expect(requests[1]!.body.generation).toBeGreaterThan(requests[0]!.body.generation)
  expect(h.daemonRequests.find(req => req.route === '/conversation/close')?.body).toEqual({
    conversationId: 'sess-1', generation: requests[0]!.body.generation,
  })
  expect(h.spawnConfigs.length).toBe(1)
})

test('bare /tr uses the rendered summary for the latest reply when automatic display is off', async () => {
  const h = createHarness()
  await h.start()
  h.setMessages([
    { role: 'user', text: 'Check the results' },
    { role: 'assistant', text: 'A detailed report of the results.' },
    { role: 'user', text: 'Tool result', toolResults: [{}] },
    { role: 'assistant', text: '' },
    { role: 'user', text: 'Another tool result', toolResults: [{}] },
    { role: 'assistant', text: 'No response requested.' },
  ])
  await h.handlers.get('ui.render:AssistantMessage')!.fn(h.host, {
    requestId: 'row-3', props: { text: 'Short progress report.', isSummary: true },
  }, async (e: any) => e)
  await h.tr('')
  expect(h.placed).toEqual(['译文 Short progress report.'])
  const output = h.daemonRequests.find(req => req.route === '/translate-output-batch')
  expect(output?.body.blocks.map((block: any) => block.englishText)).toEqual(['Short progress report.'])
  expect(output?.body.blocks[0].isSummary).toBeUndefined()
  await h.tr('')
  expect(h.placed.length).toBe(1)
})

test('classic /tr and /tr 1 select the same block, and /tr N counts blocks across prompts', async () => {
  const h = createHarness()
  await h.start()
  const command = h.tr
  const displayOnly = { isTextDisplayOnly: true }
  h.setMessages([
    { role: 'user', text: 'First prompt' },
    { role: 'assistant', text: 'First block' },
    { role: 'user', text: 'Second prompt' },
    { role: 'assistant', text: 'Second block' },
    { role: 'user', text: 'Third prompt' },
    { role: 'assistant', text: 'Third block' },
    { role: 'user', text: 'Fourth prompt' },
    { role: 'assistant', text: 'Fourth block' },
    { role: 'user', text: 'Tool result', toolResults: [{}] },
    { role: 'assistant', text: 'Fifth block' },
  ])
  await h.handlers.get('ui.render:UserMessage')!.fn(h.host, {
    surface: 'terminal', viewport: { isFullscreen: false }, props: { text: 'Fourth prompt' },
  }, async (e: any) => e)
  expect(await command('')).toEqual(displayOnly)
  expect(h.placed.at(-1)).toBe('译文 Fifth block')
  expect(await command('1')).toEqual(displayOnly)
  expect(h.placed.length).toBe(1)
  expect(await command('3')).toEqual(displayOnly)
  const recent = ['Third', 'Fourth', 'Fifth'].map(name => '译文 ' + name + ' block').join('\n\n---\n\n')
  expect(h.placed.at(-1)).toBe(recent)
  expect(await command('all')).toEqual(displayOnly)
  const all = '译文 First block\n\n---\n\n译文 Second block\n\n---\n\n' + recent
  expect(h.placed.at(-1)).toBe(all)
  expect(await command('all')).toEqual(displayOnly)
  expect(h.placed.at(-1)).toBe(all)
  for (const arg of ['0', '1000', 'xyz', 'status', 'off', 'on', 'on', '', '3', 'all', 'off']) {
    expect(await command(arg)).toEqual(displayOnly)
  }
  expect(h.daemonRequests.filter(req => req.route === '/translate-output-batch').map(req => req.body.blocks.length))
    .toEqual([1, 2, 2])
  expect(h.daemonRequests.some(req => req.route === '/cancel' && req.body.scope)).toBe(false)
  expect(h.placed.length).toBe(3)
  expect(h.toasts.includes('Automatic display is on.')).toBe(false)
  expect(h.toasts).toContain('Choose on, off, seen, all, rewind, or a number.')
  const onError = Object.assign(async () => undefined, { called: false, error: { message: 'Unavailable' } })
  expect(h.handlers.get('command.run')!.catchFn!(h.host, { command: 'tr', args: 'all' }, onError)).toEqual(displayOnly)
  expect(h.handlers.get('command.run')!.catchFn!(h.host, { command: 'agy', args: '继续' }, onError))
    .toEqual(displayOnly)
  expect(h.toasts.at(-1)).toBe('Command blocked. Try again.')
})

test('/tr ignores programmatic and unattested invocations before reading the session', async () => {
  const h = createHarness()
  await h.start()
  for (const kind of ['sdk', 'plugin', 'peer-send-message', 'bridge', 'unclassified']) {
    for (const args of ['on', 'off', 'all', 'seen']) {
      expect(await h.tr(args, { kind })).toEqual({ isTextDisplayOnly: true })
    }
  }
  expect(h.toasts).toEqual([])
  expect(h.messageReads).toEqual([])
  expect(h.daemonRequests.map(req => req.route)).toEqual(['/prime'])
  await h.tr('seen')
  expect(h.toasts.pop()).toBe('Use /tui fullscreen to run /tr seen.')
  expect(h.messageReads).toEqual([])
  expect(await h.tr('off')).toEqual({ isTextDisplayOnly: true })
  expect(h.toasts).toEqual(['Automatic display is already off.'])
})

test('auto translation starts with new output and off discards late streaming data across clear and resume', async () => {
  const h = createHarness()
  await h.start()
  const before = 'Reply before enabling'
  const after = 'Reply while enabled'
  const render = (text: string) => h.handlers.get('ui.render:AssistantMessage')!.fn(h.host, {
    surface: 'terminal', viewport: { isFullscreen: true }, props: { text },
  }, async () => ({ type: 'engine', ref: 2 }))
  await h.output(before)
  expect(await render(before)).toEqual({ type: 'engine', ref: 2 })
  expect(h.daemonRequests.map(req => req.route)).toEqual(['/prime'])

  let finish!: () => void
  let streaming!: () => void
  const finishGate = new Promise<void>(resolve => { finish = resolve })
  const streamingGate = new Promise<void>(resolve => { streaming = resolve })
  h.setTranslateOutput(async function* () {
    yield JSON.stringify({ type: 'delta', text: '初始' }) + '\n'
    streaming()
    await finishGate
    yield JSON.stringify({ type: 'done', ok: true, zh: '迟到的结果' }) + '\n'
  })
  await h.tr('on')
  await h.output(after)
  await streamingGate
  expect(JSON.stringify(await render(after))).toContain('初始')
  expect(await render(before)).toEqual({ type: 'engine', ref: 2 })
  await h.tr('off')
  expect(h.streamSignals.at(-1)?.aborted).toBe(true)
  expect(await render(after)).toEqual({ type: 'engine', ref: 2 })
  finish()
  await new Promise<void>(resolve => setTimeout(resolve, 10))
  expect(await render(after)).toEqual({ type: 'engine', ref: 2 })

  for (const [reason, id] of [['clear', 'sess-2'], ['resume', 'sess-1']] as const) {
    await h.tr('on')
    const outputCount = h.daemonRequests.filter(req => req.route === '/translate-output').length
    await h.handlers.get('session.end')!.fn(h.host, { reason }, async (e: any) => e)
    h.setSessionId(id)
    await h.handlers.get('session.load')!.fn(h.host, reason === 'resume' ? { id } : { messages: [] }, async () => ({ id }))
    await h.output(`Reply after ${reason}`)
    expect(h.daemonRequests.filter(req => req.route === '/translate-output').length).toBe(outputCount)
    await h.tr('off')
    expect(h.toasts.at(-1)).toBe('Automatic display is already off.')
  }
})

test('automatic output errors retry after 30 seconds up to three attempts', async () => {
  const h = createHarness()
  await h.start()
  await h.tr('on')
  h.setTranslateOutput(() => [JSON.stringify({ type: 'error', message: 'Translation failed for 中文 (session-display)' }) + '\n'])
  const text = 'Retryable reply'
  const count = () => h.daemonRequests.filter(req => req.route === '/translate-output').length
  const render = () => h.handlers.get('ui.render:AssistantMessage')!.fn(h.host, {
    surface: 'terminal', viewport: { isFullscreen: true }, props: { text },
  }, async () => ({ type: 'engine', ref: 2 }))
  const settle = () => new Promise<void>(resolve => setTimeout(resolve, 5))
  const timers: (() => void)[] = []
  h.host.clock.after = (ms, fn) => {
    expect(ms <= 30_000 && ms > 29_000).toBe(true)
    timers.push(fn)
    return { cancel() {} }
  }
  await h.output(text)
  await settle()
  expect(count()).toBe(1)
  for (let attempt = 2; attempt <= 3; attempt++) {
    timers.shift()!()
    await settle()
    expect(count()).toBe(attempt)
  }
  const errorView = JSON.stringify(await render())
  expect(errorView).toContain('Request failed. Try again.')
  expect(errorView.includes('Translation failed for 中文')).toBe(false)
  await settle()
  expect(count()).toBe(3)
  expect(timers.length).toBe(0)
})

test('prompt submissions serialize and a new conversation drops both old running and queued prompts', async () => {
  const h = createHarness()
  await h.start()
  let release!: () => void
  let started!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const firstRequest = new Promise<void>(resolve => { started = resolve })
  h.setTranslateInput(async body => {
    if (body.text === '第一条') {
      started()
      await gate
    }
    return {
      status: 200,
      body: { ok: true, action: 'translated', english: 'Here is the English translation:\nClean prompt.', backend: 'agy', model: 'm' },
    }
  })
  const sent: string[] = []
  const submit = (text: string) => h.handlers.get('prompt.submit')!.fn(
    h.host, { text, origin: { kind: 'composer' } }, async (e: any) => {
      sent.push(e.text)
      return { text: e.text }
    },
  )
  const running = submit('第一条')
  await firstRequest
  const queued = submit('第二条')
  await Promise.resolve()
  expect(h.daemonRequests.filter(req => req.route === '/translate-input').map(req => req.body.text)).toEqual(['第一条'])

  await h.handlers.get('session.end')!.fn(h.host, { reason: 'resume' }, async (e: any) => e)
  h.setSessionId('sess-2')
  await h.handlers.get('session.load')!.fn(h.host, { id: 'sess-2' }, async () => ({ id: 'sess-2' }))
  expect(await submit('新会话')).toEqual({ text: 'Clean prompt.' })
  release()
  const stale = { drop: 'The session changed. Send the prompt again.' }
  expect(await running).toEqual(stale)
  expect(await queued).toEqual(stale)
  expect(sent).toEqual(['Clean prompt.'])
})

test('classic command rows discard model-bound echoes and print the translation locally', async () => {
  const h = createHarness()
  await h.start()
  const append = h.handlers.get('session.append:command')!.fn
  const row = (text: string, role: 'user' | undefined = 'user') => ({
    door: 'command', message: { name: 'local_command', role, content: [{ type: 'text', text }] },
  })
  const next = async (e: any) => e
  const echo = row('<command-name>/tr</command-name>\n<command-args>3</command-args>')
  const output = row('<local-command-stdout>session-display: 中文译文</local-command-stdout>')
  const blocked = row('<command-name>/agy</command-name>\n<command-args>继续</command-args>')
  const other = row('<local-command-stdout>Other plugin output</local-command-stdout>')
  expect(await append(h.host, blocked, next)).toBe(blocked)
  for (const event of [echo, output]) expect((await append(h.host, event, next)).message.content).toEqual([])
  expect(await append(h.host, other, next)).toBe(other)
  expect(h.placed).toEqual(['中文译文'])
})

test('only CJK and fullwidth prose is restricted in raw, preview, commands and queued input', async () => {
  const h = createHarness({ englishPolicy: 'passthrough' })
  await h.start()
  const next = async (e: any) => e
  const submit = (text: string, extra = {}) => h.handlers.get('prompt.submit')!.fn(
    h.host, { origin: { kind: 'composer' }, text, ...extra }, next,
  )
  const answer = 'Investigate the login timeout in src/auth.ts.'
  for (const origin of [{ kind: 'unclassified' }, { kind: 'plugin', asUser: true }, { kind: 'scheduled-trigger' }, { kind: 'channel' }]) {
    expect((await submit('中文Ａ', { origin })).text).toBe(answer)
  }
  expect((await submit('Translate Chinese labels')).text).toBe('Translate Chinese labels')
  expect((await submit('!raw Chinese')).text).toBe('Chinese')
  expect((await submit('　')).drop).toBeTruthy()
  expect((await submit('继续', { isMeta: true })).drop).toBeTruthy()
  expect((await submit('/plan 继续', { command: { name: 'plan', args: '继续' } })).drop).toBeTruthy()
  expect((await h.handlers.get('command.run')!.fn(h.host, { command: 'plan', args: 'TRANSLATE' }, next)).args).toBe('TRANSLATE')

  const append = h.handlers.get('session.append:prompt')!
  const row = { door: 'prompt', origin: { kind: 'composer' }, message: { role: 'user',
    content: [{ type: 'text', text: 'first' }, { type: 'text', text: '全角？' }, { type: 'image', id: 'media' }] } }
  expect((await append.fn(h.host, row, next)).message.content[1].text).toBe(answer)
  expect((await append.catchFn!(h.host, row, next)).message.content[1].text).not.toMatch(/全角|？/)
  const attachment = h.handlers.get('session.append:attachment')!
  const fileRow = { ...row, door: 'attachment', message: { ...row.message, name: 'file' } }
  expect(await attachment.fn(h.host, fileRow, next)).toBe(fileRow)
  const queued = { ...fileRow, message: { ...row.message, name: 'queued_command' } }
  expect((await attachment.fn(h.host, queued, next)).message.content[1].text).toBe(answer)

  h.setTranslateInput(() => ({ status: 200, body: { english: 'Here is the Chinese translation.' } }))
  expect((await submit('翻译')).text).toBe('Here is the Chinese translation.')
  const preview = createHarness({ confirmMode: 'preview' })
  await preview.start()
  preview.setOpenReturn({ isPlaced: true, value: { action: 'send', text: 'Chinese' } })
  expect((await preview.handlers.get('prompt.submit')!.fn(preview.host, { origin: { kind: 'sdk' }, text: '检查' }, next)).text).toBe('Chinese')
})

test('dialog replies drop original host references and nested rejection feedback stays out of tool results', async () => {
  const h = createHarness()
  await h.start()
  const clean = 'Investigate the login timeout in src/auth.ts.'
  const res = await h.handlers.get('tool.call')!.fn(h.host, { tool: 'AskUserQuestion' }, async () => ({
    ref: 42, text: '原文', result: { response: '继续', annotations: { note: '继续' } },
  }))
  expect(res.ref).toBeUndefined()
  expect(res.text).toBeUndefined()
  expect(res.result.response).toBe(clean)
  expect(res.result.annotations.note).toBe(clean)
  const plan = await h.handlers.get('tool.call')!.fn(h.host, { tool: 'ExitPlanMode' }, async () => ({
    result: { planWasEdited: true, plan: '批准，保留测试' }, ref: 7,
  }))
  expect(plan.result.plan).toBe(clean)
  expect(h.daemonRequests.at(-1)?.body.kind).toBe('prompt')
  const refusal = await h.handlers.get('tool.call')!.fn(h.host, { tool: 'ExitPlanMode' }, async () => ({
    isError: true, text: '先不要执行', ref: 8,
  }))
  expect(refusal).toEqual({ deny: clean })
  expect(h.daemonRequests.at(-1)?.body.kind).toBe('rejection')
  const append = h.handlers.get('session.append:tool-result')!
  const row = { door: 'tool-result', agentId: 'child', origin: { kind: 'tool', tool: 'Read' }, message: { content: [
    { type: 'tool_result', is_error: true, content: [
      { type: 'text', text: 'Rejected by user:' }, { type: 'text', text: '不要这样' }, { type: 'image', id: 'ok' },
    ] },
    { type: 'tool_result', is_error: true, content: 'Error reading 文件Ａ' },
    { type: 'tool_result', content: 'Translate Chinese 标签' },
  ] } }
  const next = async (e: any) => e
  const blocks = (await append.fn(h.host, row, next)).message.content
  expect(blocks[0].content[1].text).toBe(clean)
  expect(blocks[0].content[2]).toEqual({ type: 'image', id: 'ok' })
  expect(blocks.slice(1)).toEqual(row.message.content.slice(1))
  expect(JSON.stringify((await append.catchFn!(h.host, row, next)).message.content[0])).not.toContain('不要这样')
})

test('daemon spawns with neutral script path and temp cwd without touching prompt.compose', async () => {
  const h = createHarness()
  await h.start()
  expect(h.handlers.has('prompt.compose')).toBe(false)
  await h.handlers.get('prompt.submit')!.fn(h.host, { text: '修复', origin: { kind: 'composer' } }, async (e: any) => e)
  expect(h.spawnCalls[0]?.argv).toEqual(['node', '/plugin-root/worker/session-daemon.mjs'])
  expect(h.spawnCalls[0]?.cwd).toBe('/tmp')
})
