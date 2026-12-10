import { expect, test } from 'claude-code/testing'
import { register } from '../register'
import type { $ } from './types'

declare function setTimeout(callback: () => void, delay: number): void

type Handler = (...args: any[]) => any

function createHarness(rawOptions: Readonly<Record<string, string | number | boolean | readonly string[]>> = {}) {
  const handlers = new Map<string, { fn: Handler; catchFn?: Handler }>()
  const keyOf = (event: string, matcher?: Record<string, unknown>) => {
    if (!matcher) return event
    if (event === 'ui.render' && typeof matcher.component === 'string') return `ui.render:${matcher.component}`
    if (event === 'tool.call') return 'tool.call'
    if (event === 'session.append') return 'session.append'
    return `${event}:${JSON.stringify(matcher)}`
  }

  register(
    ((event: string, ...rest: any[]) => {
      const matcher = rest.length === 2 ? rest[0] : undefined
      const fn = rest.at(-1)
      const entry: { fn: Handler; catchFn?: Handler } = { fn }
      handlers.set(keyOf(event, matcher), entry)
      return {
        catch(catchFn: Handler) {
          entry.catchFn = catchFn
        },
      }
    }) as Parameters<typeof register>[0],
    rawOptions,
  )

  let sessionId = 'sess-1'
  let messages: { role: 'user' | 'assistant'; text: string; toolUses?: any[] }[] = []
  const toasts: string[] = []
  const statuses: (string | undefined)[] = []
  let invalidations = 0
  const registeredCommands: any[] = []
  const daemonRequests: { method: string; route: string; body: any }[] = []
  const openedPanes: any[] = []
  let openReturn: any = { isPlaced: true, value: { action: 'send', text: 'Edited clean English prompt.' } }
  let translateInputImpl: (body: any) => { status: number; body: any } = body => ({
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
  let translateOutputImpl: (body: any) => string[] = () => [
    JSON.stringify({ type: 'delta', text: '已找到登录超时原因。' }) + '\n',
    JSON.stringify({
      type: 'done',
      ok: true,
      zh: '已找到登录超时原因。',
      backend: 'agy',
      model: 'gemini-4-hydrogen-medium',
      failover: null,
    }) + '\n',
  ]
  const storeMap = new Map<string, unknown>()
  const spawnConfigs: any[] = []

  const host = {
    plugin: { name: 'cc-gemini-translator', root: '/plugin-root' },
    env: { get: async () => undefined },
    command: {
      register: async (spec: any) => {
        registeredCommands.push(spec)
        return { command: spec.name, dispose: async () => undefined }
      },
    },
    session: {
      id: async () => sessionId,
      messages: async () => messages,
    },
    store: {
      get: async (k: string) => storeMap.get(k),
      set: async (k: string, v: unknown) => {
        storeMap.set(k, v)
      },
    },
    ui: {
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
    process: {
      hookEnv: async () => ({}),
      spawn: ({ input }: { input: string }) => {
        spawnConfigs.push(JSON.parse(input))
        let release!: () => void
        const hold = new Promise<void>(r => {
          release = r
        })
        const gen = (async function* () {
          yield { stream: 'stdout', text: JSON.stringify({ type: 'ready' }) + '\n' }
          await hold
        })()
        return {
          [Symbol.asyncIterator]() {
            return this
          },
          next: () => gen.next(),
          return: (v: any) => {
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
          const res = translateInputImpl(body)
          return { status: res.status, ok: res.status >= 200 && res.status < 300, text: JSON.stringify(res.body) }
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
                canonicalEntries: messages.length,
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
      stream: (_url: string, init?: { body?: string }) => {
        const body = init?.body ? JSON.parse(init.body) : {}
        daemonRequests.push({ method: 'POST', route: '/translate-output', body })
        const lines = translateOutputImpl(body)
        return (async function* () {
          for (const text of lines) yield { text }
        })()
      },
    },
  } as unknown as $

  return {
    handlers,
    host,
    toasts,
    statuses,
    registeredCommands,
    daemonRequests,
    openedPanes,
    spawnConfigs,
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
    setTranslateInput: (fn: typeof translateInputImpl) => {
      translateInputImpl = fn
    },
    async start() {
      await handlers.get('session.start')!.fn(host, {}, async (e: any) => e)
    },
  }
}

test('prompt.submit translates Chinese to pure English, enforces strict red-line drop on quota/CJK leak, and honors !raw', async () => {
  const h = createHarness()
  await h.start()
  expect(h.registeredCommands[0]?.name).toBe('tr')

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
  expect(r3.drop).toContain('红线拦截')
  expect(submitted.length).toBe(2)

  // 4. AGY quota exhausted with no Gemini API key -> DROPPED, zero Chinese reaches Claude!
  h.setTranslateInput(() => ({
    status: 429,
    body: { ok: false, errorCode: 'QUOTA_EXHAUSTED_NO_FALLBACK', message: 'AGY 额度已耗尽且未配置 Gemini API Key' },
  }))
  const r4 = await submit('把刚才那个报错修了')
  expect(r4.drop).toContain('AGY 额度已耗尽')
  expect(submitted.length).toBe(2)

  // 5. Daemon accidentally leaks a fullwidth symbol -> final red-line gate DROPS it!
  h.setTranslateInput(() => ({
    status: 200,
    body: { ok: true, action: 'translated', english: 'Fix the timeout，please.', notes: '', backend: 'agy', model: 'm' },
  }))
  const r5 = await submit('修复超时')
  expect(r5.drop).toContain('U+FF0C')
  expect(submitted.length).toBe(2)

  // 5b. Daemon returns 422 RED_LINE_CJK_REMAINING after 2 failed rejection retries -> DROPPED!
  h.setTranslateInput(() => ({
    status: 422,
    body: {
      ok: false,
      errorCode: 'RED_LINE_CJK_REMAINING',
      message: "红线拦截：经 2 次驳回修改后，翻译结果仍包含非法字符 '，' (U+FF0C)，已阻止发送给 Claude。",
    },
  }))
  const r5b = await submit('帮我排查超时，然后修复')
  expect(r5b.drop).toContain('经 2 次驳回修改后')
  expect(r5b.drop).toContain('U+FF0C')
  expect(submitted.length).toBe(2)

  // 6. Failover metadata surfaces Chinese toast notification without touching Claude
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
  expect(h.toasts.some(t => t.includes('已自动切换至 Gemini API'))).toBe(true)

  // 7. Fail-closed .catch handler drops Chinese prompt if hook fails before next()
  const catchRes = h.handlers.get('prompt.submit')!.catchFn!(
    h.host,
    { text: '这段中文绝不能泄漏' },
    Object.assign(async (e: any) => e, { called: false, error: { kind: 'timeout', message: 'timed out' } }),
  )
  expect(catchRes.drop).toContain('严禁将中文发给 Claude')
})

test('preview mode confirms/edits refined English prompt and cancels back to input box', async () => {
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
  expect(r2.drop).toContain('已取消发送')
  expect(submitted.length).toBe(1)
})

test('session.compact, session.load (/rewind & /clear), /tr invisibility, and tool rejection red-line guards work end-to-end', async () => {
  const h = createHarness()
  await h.start()

  // /compact translates Chinese instructions & syncs authoritative compacted summary
  let passedInstructions: string | undefined
  await h.handlers.get('session.compact')!.fn(
    h.host,
    { trigger: 'manual', instructions: '保留登录超时改造细节', messages: [] },
    async (e: any) => {
      passedInstructions = e.instructions
      return { messages: [{ role: 'user', text: 'Compacted summary of login fix.' }] }
    },
  )
  expect(passedInstructions).toBe('Investigate the login timeout in src/auth.ts.')
  const compactSync = h.daemonRequests.find(r => r.route === '/sync' && r.body.mode === 'compact')
  expect(compactSync?.body.entries).toEqual([{ role: 'summary', text: 'Compacted summary of login fix.' }])

  // session.load (/rewind) triggers rewind sync
  h.setMessages([{ role: 'user', text: 'Surviving turn 1' }])
  await h.handlers.get('session.load')!.fn(h.host, { id: 'sess-1', messages: [{ role: 'user', text: 'Surviving turn 1' }] }, async () => ({
    id: 'sess-1',
  }))
  const rewindSync = h.daemonRequests.find(r => r.route === '/sync' && r.body.mode === 'rewind')
  expect(rewindSync?.body.entries).toEqual([{ role: 'user', text: 'Surviving turn 1' }])

  // /tr status returns isTextDisplayOnly: true (zero visibility to Claude!)
  const statusRes = await h.handlers.get('command.run')!.fn(h.host, { command: 'tr', args: 'status' }, async (e: any) => e)
  expect(statusRes.isTextDisplayOnly).toBe(true)
  expect(statusRes.text).toContain('gemini-4-hydrogen-medium')

  // Prompt slash command (/plan 中文) translates args; local command (/model) untouched
  let planArgs = ''
  await h.handlers.get('command.run')!.fn(h.host, { command: 'plan', args: '帮我设计缓存' }, async (e: any) => {
    planArgs = e.args
    return {}
  })
  expect(planArgs).toBe('Investigate the login timeout in src/auth.ts.')

  // AskUserQuestion custom Chinese answer translated before Claude reads it
  const askRes = await h.handlers.get('tool.call')!.fn(h.host, { tool: 'AskUserQuestion' }, async () => ({
    result: { answers: { q1: '用方案二并且加缓存' } },
  }))
  expect(askRes.result.answers.q1).toBe('Investigate the login timeout in src/auth.ts.')

  // session.append (door: tool-result) translates user rejection feedback ONLY, leaving repo code untouched
  let appendedBlocks: any[] = []
  await h.handlers.get('session.append')!.fn(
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

test('turn.step preserves 100% pure English stream while ui.render draws bilingual and zh-only views without touching stored text', async () => {
  const h = createHarness()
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

  // turn.step forwards Claude's pure English chunks untouched and triggers async Chinese translation.
  const yielded: any[] = []
  const stepGen = h.handlers.get('turn.step')!.fn(h.host, { turnId: 't1', index: 0 }, () =>
    (async function* () {
      yield { kind: 'text', index: 0, text: 'Root cause ' }
      yield { kind: 'text', index: 0, text: 'found.' }
      yield { kind: 'stop', stopReason: 'end_turn', usage: null }
      return { turnId: 't1', index: 0, answer: 'Root cause found.', toolUses: [], stopReason: 'end_turn', usage: null }
    })(),
  )
  for await (const chunk of stepGen) yielded.push(chunk)
  expect(yielded.filter(c => c.kind === 'text').map(c => c.text).join('')).toBe('Root cause found.')

  // Give microtasks a tick for the mocked async stream to settle.
  await new Promise<void>(r => setTimeout(() => r(), 10))

  // Bilingual AssistantMessage wraps native engine node + Chinese Markdown quote box.
  const tree = await h.handlers.get('ui.render:AssistantMessage')!.fn(
    h.host,
    {
      surface: 'terminal',
      component: 'AssistantMessage',
      requestId: 'a1',
      viewport: { columns: 120, rows: 40, isFullscreen: true },
      props: { text: 'Root cause found.', isFirstOfReply: true, onScreen: null },
    },
    async () => ({ type: 'engine', ref: 2 }),
  )
  expect(JSON.stringify(tree)).toContain('已找到登录超时原因。')

  // Switch to zh-only -> AssistantMessage replaces visual text while preserving read-only props!
  await h.handlers.get('command.run')!.fn(h.host, { command: 'tr', args: 'zh' }, async (e: any) => e)
  let zhProps: any
  await h.handlers.get('ui.render:AssistantMessage')!.fn(
    h.host,
    {
      surface: 'terminal',
      component: 'AssistantMessage',
      requestId: 'a1',
      viewport: { columns: 120, rows: 40, isFullscreen: true },
      props: { text: 'Root cause found.', isFirstOfReply: true, isSummary: true, onScreen: null },
    },
    async (e: any) => {
      zhProps = e.props
      return { type: 'engine', ref: 3 }
    },
  )
  expect(zhProps.text).toBe('已找到登录超时原因。')
  expect(zhProps.isSummary).toBe(true)
  expect(zhProps.onScreen).toBeNull()
})
