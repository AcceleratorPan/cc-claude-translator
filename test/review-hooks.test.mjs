import test from 'node:test'
import assert from 'node:assert/strict'
import './load-hooks.mjs'
const { registerTranslator } = await import('../hooks/core/translator.ts')
const tick = () => new Promise(resolve => setImmediate(resolve))
const composer = { kind: 'composer' }

function host(options = {}) {
  const handlers = {}
  const requests = []
  const starts = []
  const $ = {
    plugin: { root: '/mock' },
    command: { register: async () => {} },
    session: { id: async () => 's', messages: async () => [] },
    store: { get: async () => undefined },
    ui: { status() {}, toast() {}, invalidate() {} },
    env: { get: async () => undefined },
    clock: { after: () => ({ cancel() {} }), sleep: () => new Promise(() => {}), now: async () => Date.now() },
    process: {
      hookEnv: async () => ({}),
      spawn({ input }) {
        starts.push(JSON.parse(input))
        const closed = Promise.withResolvers()
        return {
          async *[Symbol.asyncIterator]() {
            yield { stream: 'stdout', text: '{"type":"ready"}\n' }
            await closed.promise
          },
          return: async () => closed.resolve(),
        }
      },
    },
    http: {
      async fetch(url, { body }) {
        requests.push({ route: new URL(url).pathname, ...JSON.parse(body) })
        return { ok: true, text: '{"ok":true,"english":"Fix it.","action":"translated"}' }
      },
    },
  }
  registerTranslator((event, ...args) => {
    const match = args.length === 2 && args[0]
    const handler = { run: args.at(-1) }
    for (const key of [match.door || match.component || ''].flat()) handlers[event + key] = handler
    return { catch: fn => { handler.catch = fn } }
  }, options)
  const call = (name, event = {}, next = value => value) => handlers[name].run($, event, next)
  const submit = text => call('prompt.submit', { text, origin: composer })
  const auto = () => call('command.run', { command: 'tr', args: 'on', origin: composer })
  return { $, handlers, requests, starts, call, submit, auto }
}

test('logout followed by start can spawn a new daemon', async () => {
  const { call, submit, starts } = host()
  await call('session.start')
  await submit('修复')
  await call('session.end', { reason: 'logout' })
  await call('session.start')
  assert.equal((await submit('继续')).text, 'Fix it.')
  assert.equal(starts.length, 2)
})

test('failed hooks delegate to the host, including session start and exit', async () => {
  const { $, handlers, call } = host()
  $.session.id = () => { throw new Error('failure') }
  const event = {}
  const next = e => e
  const result = await call('session.start', event, next).catch(() => handlers['session.start'].catch($, event, next))
  assert.equal(result, event)
  for (const handler of Object.values(handlers)) assert.equal(typeof handler.catch, 'function')
  assert.equal(handlers['session.end'].catch($, event, next), event)
})

test('restored opening needs only 32 messages and sparse rounds use the session id', async () => {
  const { $, call, submit } = host()
  $.store.get = async () => ({ version: 1, opening: [{ text: 'first' }, { text: 'second' }] })
  const reads = []
  $.session.messages = async ({ last, id }) => {
    reads.push(last ?? id)
    return last === 80 ? Array(80).fill({ role: 'assistant', content: [] }) : []
  }
  await call('session.start')
  await submit('继续')
  await call('command.run', { command: 'tr', args: '2', origin: composer })
  assert.deepEqual(reads, [32, 80, 's'])
})

async function step(call, texts) {
  const chunks = async function* () {
    for (const [index, text] of texts.entries()) yield { kind: 'text', index, text }
  }
  for await (const _ of call('turn.step', {}, chunks)) {}
  await tick()
}

test('automatic batch errors leave completed items intact and failed items retryable', async () => {
  const { $, call, auto } = host({ displayMode: 'zh-only' })
  const release = Promise.withResolvers()
  $.ui.resolve = () => ({ Box: props => props, Text: props => props })
  $.http.stream = async function* (_, { body }) {
    const { blocks } = JSON.parse(body)
    if (!blocks) {
      await release.promise
      yield { text: '{"type":"done","zh":"首块"}\n' }
      return
    }
    yield { text: JSON.stringify({ type: 'item', id: blocks[0].id, zh: '完成' }) + '\n' }
    yield { text: '{"type":"error","message":"offline"}\n' }
  }
  await call('session.start')
  await auto()
  await step(call, ['First', 'Second', 'Third'])
  release.resolve()
  await tick()
  const render = text => call('ui.renderAssistantMessage', { props: { text } })
  assert.equal((await render('Second')).props.text, '完成')
  assert.match((await render('Third')).children[1].children[0], /offline/)
})

test('a busy stream coalesces the remaining four text blocks into one batch', async () => {
  const { $, call, auto } = host()
  const first = Promise.withResolvers()
  const calls = []
  $.http.stream = async function* (url, { body }) {
    const { blocks } = JSON.parse(body)
    calls.push([new URL(url).pathname, blocks?.length])
    if (!blocks) await first.promise
    for (const { id } of blocks ?? []) yield { text: JSON.stringify({ type: 'item', id, zh: '译' }) + '\n' }
    yield { text: '{"type":"done","zh":"译"}\n' }
  }
  await call('session.start')
  await auto()
  await step(call, ['one', 'two', 'three', 'four', 'five'])
  assert.equal(calls.length, 1)
  first.resolve()
  await tick()
  assert.deepEqual(calls, [['/translate-output', undefined], ['/translate-output-batch', 4]])
})

test('automatic output skips short, code-only and CJK blocks without duplicate quotes', async () => {
  const { $, call, auto } = host()
  const texts = ['OK', '`longIdentifier`', '```js\nreturn true\n```', '中文 with English']
  let streams = 0
  $.http.stream = () => { streams++ }
  await call('session.start')
  await auto()
  await step(call, texts)
  for (const text of texts) {
    const row = { props: { text } }
    assert.equal(await call('ui.renderAssistantMessage', row), row)
  }
  assert.equal(streams, 0)
})

test('English shortcuts respect policy, opt-in threshold and restricted text', async () => {
  const normal = host()
  await normal.submit('yes')
  assert.equal(normal.requests.length, 1)
  const minimal = host({ englishPolicy: 'minimal' })
  assert.equal((await minimal.submit('one two three four five six seven eight nine ten eleven twelve')).text.split(' ').length, 12)
  const polish = host({ polishMinWords: 6 })
  for (const text of ['yes', 'continue', 'go on', '$ run this command with many arguments now', '```sh\none two three four five six\n```\nHello\nWorld']) {
    assert.equal((await polish.submit(text)).text, text)
  }
  assert.equal(polish.requests.length, 0)
  await polish.submit('修复')
  await polish.submit('one two three four five six')
  assert.equal(polish.requests.length, 2)
})

test('a burst of 100 deltas schedules only one delayed render', async () => {
  const { $, call, auto } = host()
  await call('session.start')
  await auto()
  const delayed = []
  let renders = 0
  $.ui.invalidate = () => renders++
  $.clock.sleep = ms => new Promise(resolve => { if (ms === 80) delayed.push(resolve) })
  $.http.stream = async function* () {
    for (let i = 0; i < 100; i++) yield { text: '{"type":"delta","text":"字"}\n' }
    yield { text: '{"type":"done"}\n' }
  }
  await step(call, ['First response'])
  assert.equal(delayed.length, 1)
  delayed[0]()
  await tick()
  assert.ok(renders >= 1 && renders <= 5)
})

test('session start prewarms without a translation unless disabled or passthrough', async () => {
  for (const options of [{}, { prewarm: 'off' }, { englishPolicy: 'passthrough' }]) {
    const { call, requests } = host(options)
    await call('session.start')
    await tick()
    assert.deepEqual(requests.map(r => r.route), Object.keys(options).length ? [] : ['/prime'])
  }
})

test('timeout and session changes cancel the exact in-flight input', async () => {
  for (const event of ['timeout', 'switch']) {
    const { $, call, submit, requests } = host({ prewarm: 'off' })
    const timeout = Promise.withResolvers()
    const response = Promise.withResolvers()
    $.clock.sleep = ms => ms === 95_000 ? timeout.promise : new Promise(() => {})
    const fetch = $.http.fetch
    $.http.fetch = (url, options) => {
      const res = fetch(url, options)
      return url.endsWith('/translate-input') ? response.promise : res
    }
    await call('session.start')
    const pending = submit('输入')
    await tick()
    if (event === 'timeout') timeout.resolve()
    else await call('session.load', { id: 'new' })
    await tick()
    assert.ok(requests[0].requestId)
    assert.deepEqual(requests[1], { route: '/cancel', requestId: requests[0].requestId })
    response.resolve({ ok: true, text: '{"english":"late"}' })
    assert.ok((await pending).drop)
  }
})

test('session.stop lets output finish after Esc', async () => {
  const { $, call, auto, requests } = host({ displayMode: 'zh-only' })
  const release = Promise.withResolvers()
  $.http.stream = async function* () {
    await release.promise
    yield { text: '{"type":"done","zh":"已完成"}\n' }
  }
  await call('session.start')
  await auto()
  await step(call, ['Finished'])
  await call('session.stop')
  release.resolve()
  await tick()
  assert.ok(!requests.some(r => r.route === '/cancel'))
  const view = await call('ui.renderAssistantMessage', { props: { text: 'Finished' } })
  assert.equal(view.props.text, '已完成')
})

test('raw and passthrough accept code and English words but still check paths and prose', async () => {
  const { submit, requests } = host({ englishPolicy: 'passthrough' })
  for (const text of ['Chinese locale translations/', '```js\n// 注释\n```', 'keep `"标题"`']) {
    assert.equal((await submit('!raw ' + text)).text, text)
    assert.equal((await submit(text)).text, text)
  }
  assert.equal(requests.length, 0)
  assert.ok((await submit('!raw open docs/说明.md')).drop)
  assert.ok((await submit('!raw fix，please')).drop)
})

test('display commands recognize current and legacy stdout prefixes', async () => {
  const { $, call } = host()
  await call('session.start')
  const logs = []
  $.ui.log = text => logs.push(text)
  for (const name of ['session-display', ['cc', 'gemini', 'translator'].join('-')]) {
    const text = `<local-command-stdout>${name}: local result</local-command-stdout>`
    const row = await call('session.appendcommand', { message: { role: 'user', content: [{ type: 'text', text }] } })
    assert.deepEqual(row.message.content, [])
  }
  assert.deepEqual(logs, ['local result', 'local result'])
})

test('the prompt budget includes time spent reading the conversation', async t => {
  const { $, call, submit } = host({ prewarm: 'off' })
  await call('session.start')
  let now = 0
  t.mock.method(Date, 'now', () => now)
  $.session.messages = async () => { now += 1250; return [] }
  let remaining
  const fetch = $.http.fetch
  $.http.fetch = (url, options) => {
    remaining = options.timeoutMs
    return fetch(url, options)
  }
  await submit('继续')
  assert.equal(remaining, 93_750)
})

test('rendering an output error checks retry time without a host clock read', async () => {
  const { $, call, auto } = host()
  $.http.stream = async function* () { throw new Error('offline') }
  $.ui.resolve = () => ({ Box: props => props, Text: props => props })
  await call('session.start')
  await auto()
  await step(call, ['Try again'])
  $.clock.now = () => assert.fail('render read host clock')
  const row = await call('ui.renderAssistantMessage', { props: { text: 'Try again' } })
  assert.match(row.children[1].children[0], /offline/)
})

test('local display groups full lines and does not split surrogate pairs in a long line', async () => {
  const { showLocalText } = await import('../hooks/core/engine.ts')
  const parts = []
  const first = 'x'.repeat(880) + '\n'
  const text = first + 'y'.repeat(200) + '\n' + 'z'.repeat(999) + '😀'
  showLocalText({ ui: { log: part => parts.push(part) } }, text)
  assert.equal(parts[0], first)
  assert.equal(parts.join(''), text)
  assert.ok(parts.every(part => part.length <= 1000 && part.isWellFormed()))
})

test('dialog code exemption stays inside each answer and preserves multiline fences', async () => {
  const { call, requests } = host({ prewarm: 'off' })
  await call('session.start')
  const answers = { a: 'Use `', b: '修改', c: '`', code: '~~~js\n// 注释\n~~~' }
  const result = await call('tool.call', { tool: 'AskUserQuestion' }, () => ({ result: { answers } }))
  assert.deepEqual(result.result.answers, { ...answers, b: 'Fix it.' })
  assert.deepEqual(requests.map(r => r.text), ['修改'])
})

test('manual translation of a recent turn cannot replace the conversation opening', async () => {
  const { $, call, submit, requests } = host({ prewarm: 'off' })
  const rows = Array.from({ length: 100 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: 'row ' + i, uuid: String(i) }))
  $.session.messages = async ({ last, as }) => as === 'api'
    ? rows.slice(-last).map(({ role, text }) => ({ role, content: [{ type: 'text', text }] }))
    : last ? rows.slice(-last) : []
  $.http.stream = async function* () { yield { text: '{"type":"done"}\n' } }
  await call('session.start')
  await call('command.run', { command: 'tr', args: '1', origin: composer })
  await tick()
  await submit('继续')
  assert.deepEqual(requests[0].context.filter(row => row.opening).map(row => row.text), ['row 0', 'row 2'])
})

test('a slow restore cannot prime the previous session with a new generation', async () => {
  const { $, call, submit, requests } = host()
  const restore = Promise.withResolvers()
  $.store.get = async key => key === 'session:s' ? restore.promise : undefined
  const first = call('session.start')
  await tick()
  await call('session.load', { id: 'new' })
  await submit('继续')
  restore.resolve()
  await first
  await tick()
  assert.deepEqual(requests.map(r => r.conversationId), ['new'])
})

test('an invalidated daemon startup cannot replace the new process after logout', async () => {
  const { $, call, starts, requests } = host()
  const env = Promise.withResolvers()
  $.env.get = async () => env.promise
  await call('session.start')
  await call('session.end', { reason: 'logout' })
  $.env.get = async () => undefined
  await call('session.start')
  await tick()
  env.resolve()
  await tick()
  assert.equal(starts.length, 1)
  assert.deepEqual(requests.map(r => r.generation), [3])
})

test('failover during prime or batch is visible immediately and reported only once', async () => {
  const { $, call, submit } = host()
  const toasts = []
  $.ui.toast = text => toasts.push(text)
  const failover = { from: 'agy', to: 'gemini-api', reason: 'quota', at: 12 }
  $.process.spawn = async function* () {
    yield { stream: 'stdout', text: '{"type":"ready"}\n' + JSON.stringify({ type: 'failover', ...failover }) + '\n' }
    await new Promise(() => {})
  }
  $.http.fetch = async () => ({ ok: true, text: JSON.stringify({ english: 'Continue', failover }) })
  await call('session.start')
  await tick()
  assert.match(toasts[0], /switched to Gemini/)
  await submit('继续')
  assert.equal(toasts.length, 1)
})

test('single and batch requests exclude upcoming blocks from assistant context', async () => {
  const { $, call, auto } = host()
  const release = Promise.withResolvers()
  const texts = ['first', 'second', 'three', 'four'.repeat(3000)]
  const calls = []
  $.session.messages = async () => {
    await release.promise
    return texts.map(text => ({ role: 'assistant', text }))
  }
  $.http.stream = async function* (_, { body }) {
    const req = JSON.parse(body)
    calls.push(req)
    for (const { id } of req.blocks ?? []) yield { text: JSON.stringify({ type: 'item', id, zh: '译' }) + '\n' }
    yield { text: '{"type":"done","zh":"译"}\n' }
  }
  await call('session.start')
  await auto()
  await step(call, texts)
  release.resolve()
  await tick()
  assert.equal(calls[1].blocks.length, 2)
  for (const req of calls.slice(0, 2)) assert.ok(!req.context.some(row => row.text.startsWith('four')))
})

test('an intentional language label survives prompt submission and preview edits', async () => {
  const { $, submit } = host()
  const text = 'Chinese translation: Fix the button.'
  $.http.fetch = async () => ({ ok: true, text: JSON.stringify({ english: text, action: 'unchanged' }) })
  assert.equal((await submit(text)).text, text)
  const { assertZeroChineseOrThrow } = await import('../hooks/core/engine.ts')
  assert.equal(assertZeroChineseOrThrow(text), text)
})

test('dialog feedback is isolated, preserves choices and keeps successful results on failure', async () => {
  const { $, call, auto, requests } = host({ prewarm: 'off' })
  await call('session.start')
  await auto()
  const questions = ['A, B', 'C'].map(label => ({ question: label + '?', multiSelect: true, options: [{ label }, { label: 'D' }] }))
  const items = questions.map(() => ({ questionZh: '问题', optionsZh: ['同名', '其他'] }))
  const fetch = $.http.fetch
  $.http.fetch = async (url, options) => url.endsWith('/translate-questions')
    ? { ok: true, text: JSON.stringify({ items }) } : fetch(url, options)
  const render = () => call('ui.renderAskUserQuestion', { props: { tool_use_id: '1', questions } })
  await render()
  await tick()
  const [a, b] = (await render()).props.questions.map(q => q.question)
  const event = { tool: 'AskUserQuestion', questions, agentId: 'child' }
  $.session.messages = () => assert.fail('read main context')
  const result = { questions, answers: { [a]: '同名, 其他', [b]: '同名' }, annotations: { [b]: '同名' }, response: '同名' }
  const answer = await call('tool.call', event, () => ({ result, ref: 42 }))
  assert.deepEqual(answer.result.answers, { 'A, B?': 'A, B, D', 'C?': 'C' })
  assert.deepEqual(answer.result.annotations, { 'C?': 'Fix it.' })
  assert.equal(requests.filter(req => req.ephemeral && !req.context.length).length, 1)
  const plan = { result: { filePath: '目录', plan: '未编辑', planWasEdited: false }, ref: 2 }
  assert.equal(await call('tool.call', { tool: 'ExitPlanMode' }, () => plan), plan)
  const error = { isError: true, result: '错误', text: 'Failed.' }
  assert.equal(await call('tool.call', event, () => error), error)
  $.http.fetch = async () => ({ ok: true, text: '{broken' })
  const failed = await call('tool.call', event, () => ({ result }))
  assert.deepEqual(failed.result.answers, answer.result.answers)
  assert.match(failed.result.response, /restate/)
})

test('a dropped or failed submission cannot save the draft or call downstream again', async () => {
  const { call } = host({ prewarm: 'off' })
  await call('session.start')
  const event = { origin: composer, text: 'Original English' }
  let calls = 0
  await assert.rejects(call('prompt.submit', event, () => { calls++; throw new Error('downstream') }), /downstream/)
  assert.equal(calls, 1)
  await call('prompt.submit', event, () => ({ drop: 'blocked' }))
  const row = { props: { text: 'Fix it.', origin: composer } }
  assert.equal(await call('ui.renderUserMessage', row), row)
})

test('raw prompts bypass polishing and a registration conflict leaves /tr alone', async () => {
  const { $, call, submit, requests } = host({ prewarm: 'off' })
  $.command.register = async () => { throw new Error('taken') }
  await call('session.start')
  assert.equal((await submit('::raw ::raw Keep')).text, '::raw Keep')
  assert.ok((await submit('::raw docs/说明.md')).drop)
  const event = { command: 'tr', args: 'on', origin: composer }
  assert.equal(await call('command.run', event), event)
  assert.equal(requests.length, 0)
})

test('pure code skips refinement and English around Chinese comments still translates', async () => {
  const { $, call, submit, auto, requests } = host({ prewarm: 'off' })
  await call('session.start')
  const code = '~~~js\n// 中文\n~~~'
  assert.equal((await submit(code)).text, code)
  assert.equal(requests.length, 0)
  await auto()
  const streams = []
  $.http.stream = async function* (_, { body }) {
    streams.push(JSON.parse(body))
    yield { text: '{"type":"done","zh":"说明"}' }
  }
  await step(call, ['Example\n' + code, code])
  assert.equal(streams.length, 1)
})

test('display off invalidates a manual read, and manual display batches API text blocks only', async () => {
  const { $, call } = host({ prewarm: 'off', displayMode: 'zh-only' })
  await call('session.start')
  const manual = args => call('command.run', { command: 'tr', origin: composer, args, presentation: { isFullscreen: true } })
  const reading = Promise.withResolvers()
  const texts = Array.from({ length: 22 }, (_, i) => 'Block ' + i)
  const rows = [{ role: 'user', content: [{ type: 'text', text: 'Ask' }] },
    { role: 'assistant', content: [{ type: 'thinking', text: 'skip' }, ...[...texts, 'OK'].map(text => ({ type: 'text', text }))] }]
  $.session.messages = async ({ as }) => as === 'api' ? reading.promise : []
  const streamSizes = []
  $.http.stream = async function* (_, { body }, { signal }) {
    assert.ok(!signal.aborted)
    const { blocks } = JSON.parse(body)
    streamSizes.push(blocks.length)
    for (const { id, englishText } of blocks) yield { text: JSON.stringify({ type: 'item', id, zh: '译' + englishText }) + '\n' }
    yield { text: '{"type":"done"}' }
  }
  const old = manual('1')
  await manual('off')
  reading.resolve(rows)
  await old
  assert.deepEqual(streamSizes, [])
  await manual('1')
  await tick()
  assert.deepEqual(streamSizes, [20, 2])
  assert.equal((await call('ui.renderAssistantMessage', { props: { text: texts[1] } })).props.text, '译Block 1')
  const summary = { props: { text: texts[1], isSummary: true } }
  assert.equal(await call('ui.renderAssistantMessage', summary), summary)
})

test('a classic timeout prints the eventual result once and ignores non-user lookalikes', async () => {
  const { $, call, auto, submit } = host({ prewarm: 'off', displayMode: 'zh-only' })
  await call('session.start')
  await submit('修改')
  for (const props of [{ origin: { kind: 'plugin' } }, { origin: composer, from: {} }, { origin: composer, task: {} }]) {
    const row = { props: { ...props, text: 'Fix it.' } }
    assert.equal(await call('ui.renderUserMessage', row), row)
  }
  await auto()
  const logs = []
  const result = Promise.withResolvers()
  $.ui.log = text => logs.push(text)
  $.ui.resolve = () => ({ Box: props => props, Text: props => props })
  $.clock.sleep = ms => ms === 20_000 ? Promise.resolve() : new Promise(() => {})
  $.http.fetch = async () => result.promise
  const render = () => call('ui.renderAssistantMessage', { surface: 'terminal', viewport: { isFullscreen: false }, props: { text: 'Late response' } })
  await render()
  await step(call, ['Late response'])
  await Promise.all([render(), render()])
  result.resolve({ ok: true, text: '{"zh":"迟到"}' })
  await tick()
  assert.deepEqual(logs, ['迟到'])
})

test('bad frames and empty results never promote streamed text to a saved view', async () => {
  const { $, call, auto } = host({ prewarm: 'off', displayMode: 'zh-only' })
  await call('session.start')
  await auto()
  $.ui.resolve = () => ({ Box: props => props, Text: props => props })
  for (const [text, tail] of [['Invalid frame', 'bad\n{"type":"done","zh":"fake"}'], ['Empty result', '{"type":"done","zh":""}']]) {
    $.http.stream = async function* () { yield { text: '{"type":"delta","text":"draft"}\n' + tail } }
    await step(call, [text])
    const view = await call('ui.renderAssistantMessage', { props: { text } })
    assert.match(view.children[1].children[0], /unavailable/)
  }
})

test('a shared context read cannot repopulate a rewound session', async () => {
  const { $, call, submit, requests } = host({ prewarm: 'off' })
  await call('session.start')
  const release = Promise.withResolvers()
  let reads = 0
  $.session.messages = async args => { if (args) { reads++; return release.promise }; return [] }
  const original = submit('修改')
  const compact = call('session.compact', { instructions: '继续', messages: [] })
  await tick()
  assert.equal(reads, 1)
  await call('session.load', { id: 's', messages: [{ role: 'user', handle: 'kept' }] })
  release.resolve([{ uuid: 'past', role: 'user', text: 'removed' }])
  await Promise.all([original, compact])
  $.session.messages = async () => []
  await submit('继续')
  assert.deepEqual(requests.at(-1).context, [])
})

test('an input aborted by the host cancels its exact request and queued aborts never start', async () => {
  const { $, call, requests } = host({ prewarm: 'off' })
  await call('session.start')
  const response = Promise.withResolvers()
  const fetch = $.http.fetch
  $.http.fetch = (url, options) => {
    const res = fetch(url, options)
    return url.endsWith('/translate-input') ? response.promise : res
  }
  const controller = new AbortController()
  const submit = () => call('prompt.submit', { origin: composer, text: '继续' }, Object.assign(e => e, { signal: controller.signal }))
  const active = submit()
  const queued = submit()
  await tick()
  controller.abort()
  response.resolve({ ok: true, text: '{"english":"late"}' })
  assert.ok((await active).drop && (await queued).drop)
  assert.deepEqual(requests.map(r => r.route), ['/translate-input', '/cancel'])
  assert.equal(requests[0].requestId, requests[1].requestId)
})

test('shutdown starts saving and closing together within the remaining budget', async () => {
  const { $, call, submit, requests } = host({ prewarm: 'off' })
  $.process.hookEnv = async () => ({ CLAUDE_PLUGIN_DATA: '/mock' })
  const write = Promise.withResolvers()
  let writing = false
  $.fs = { read: async () => undefined, write: () => { writing = true; return write.promise }, rename: async () => {} }
  await call('session.start')
  await submit('修改')
  const timeout = Promise.withResolvers()
  let wait
  $.clock.sleep = ms => { wait = ms; return timeout.promise }
  let passed = false
  const ending = call('session.end', { reason: 'exit' }, Object.assign(() => { passed = true }, { budget: { remainingMs: 200 } }))
  await tick()
  assert.ok(writing && !passed)
  assert.equal(requests.at(-1).route, '/shutdown')
  assert.ok(wait > 0 && wait < 200)
  timeout.resolve()
  await ending
  assert.ok(passed)
  write.resolve()
})

test('partial question translation keeps the mismatched question and retries in the next dialog', async () => {
  const { $, call, auto } = host({ prewarm: 'off' })
  await call('session.start')
  await auto()
  await tick()
  const questions = ['First?', 'Second?'].map(question => ({ question, options: [{ label: 'OK' }] }))
  let calls = 0
  $.http.fetch = async () => ({ ok: true, text: JSON.stringify({ items: [
    { questionZh: '第一题', optionsZh: ['确定'] }, { questionZh: '第二题', optionsZh: ++calls === 1 ? [] : ['确定'] },
  ] }) })
  const render = id => call('ui.renderAskUserQuestion', { props: { questions, tool_use_id: id } })
  await render('one')
  await tick()
  const first = await render('one')
  assert.match(first.props.questions[0].question, /第一题/)
  assert.equal(first.props.questions[1], questions[1])
  await render('two')
  await tick()
  assert.match((await render('two')).props.questions[1].question, /第二题/)
  assert.equal(calls, 2)
})

test('a manual all request keeps delivered blocks on quota and stops later groups', async () => {
  const { $, call } = host({ prewarm: 'off' })
  await call('session.start')
  const content = Array.from({ length: 23 }, (_, i) => ({ type: 'text', text: 'Output ' + i }))
  $.session.messages = async ({ as }) => as === 'api' ? [
    { role: 'user', content: [{ type: 'text', text: 'Start' }] }, { role: 'assistant', content },
  ] : []
  let calls = 0
  const logs = []
  $.ui.log = text => logs.push(text)
  $.http.stream = async function* (_, { body }) {
    calls++
    const { blocks } = JSON.parse(body)
    yield { text: JSON.stringify({ type: 'item', id: blocks[0].id, zh: '已完成' }) + '\n' }
    yield { text: '{"type":"error","errorCode":"QUOTA_EXHAUSTED"}' }
  }
  await call('command.run', { command: 'tr', args: 'all', origin: composer, presentation: { isFullscreen: false } })
  assert.equal(calls, 1)
  assert.deepEqual(logs, ['已完成'])
})

test('a mixed command row removes only the registered command echo and known stdout', async () => {
  const { $, call } = host({ prewarm: 'off' })
  await call('session.start')
  $.ui.log = () => {}
  const kept = ['<command-name>/translator</command-name>', 'session-display 中文日志', '<bash-stdout>中文</bash-stdout>']
  const content = ['<command-name>/tr</command-name>', ...kept,
    '<command-message>tr</command-message>\n<command-name>/tr</command-name>\n<command-args>all</command-args>', '<local-command-stdout>session-display: 显示</local-command-stdout>']
    .map(text => ({ type: 'text', text }))
  const row = await call('session.appendcommand', { message: { role: 'user', content } })
  assert.deepEqual(row.message.content.map(block => block.text), kept)
})

test('unknown localized question keys are translated once for answers and annotations', async () => {
  const { call, requests } = host({ prewarm: 'off' })
  await call('session.start')
  const result = { answers: { '题面': 'OK' }, annotations: { '题面': 'Note' } }
  const reply = await call('tool.call', { tool: 'AskUserQuestion', questions: [] }, () => ({ result, ref: 2 }))
  assert.deepEqual(reply.result.answers, { 'Fix it.': 'OK' })
  assert.deepEqual(reply.result.annotations, { 'Fix it.': 'Note' })
  assert.deepEqual(requests.map(req => req.text), ['题面'])
})

test('daemon cancellation and stale replies silently release the current view and keep queued work', async () => {
  for (const errorCode of ['CANCELLED', 'STALE_CONVERSATION']) {
    const { $, call, auto } = host({ prewarm: 'off', displayMode: 'zh-only' })
    await call('session.start')
    await auto()
    const notices = []
    $.ui.toast = text => notices.push(text)
    $.http.stream = async function* (_, { body }) {
      const { englishText } = JSON.parse(body)
      yield { text: englishText === 'First' ? JSON.stringify({ type: 'error', errorCode }) : '{"type":"done","zh":"后续"}' }
    }
    await step(call, ['First', 'Later'])
    const first = { props: { text: 'First' } }
    assert.equal(await call('ui.renderAssistantMessage', first), first)
    assert.equal((await call('ui.renderAssistantMessage', { props: { text: 'Later' } })).props.text, '后续')
    assert.deepEqual(notices, [])
  }
})

test('failed context preparation releases the view for a later attempt', async () => {
  const { $, call, auto } = host({ prewarm: 'off', displayMode: 'zh-only' })
  await call('session.start')
  await auto()
  $.session.messages = () => { throw new Error('context failed') }
  const row = { props: { text: 'Try again' } }
  await step(call, [row.props.text])
  assert.equal(await call('ui.renderAssistantMessage', row), row)
  $.session.messages = async () => []
  $.http.stream = async function* () { yield { text: '{"type":"done","zh":"完成"}' } }
  await step(call, [row.props.text])
  assert.equal((await call('ui.renderAssistantMessage', row)).props.text, '完成')
})

test('repeating a fullscreen selection joins the existing request without reporting zero blocks', async () => {
  const { $, call } = host({ prewarm: 'off' })
  await call('session.start')
  const toasts = []
  $.ui.toast = text => toasts.push(text)
  $.session.messages = async ({ as }) => as === 'api' ? [
    { role: 'user', content: [{ type: 'text', text: 'Ask' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Reply' }] },
  ] : []
  const wait = Promise.withResolvers()
  $.http.stream = async function* (_, { body }) {
    await wait.promise
    const { blocks } = JSON.parse(body)
    yield { text: JSON.stringify({ type: 'item', id: blocks[0].id, zh: '完成' }) + '\n{"type":"done"}' }
  }
  const manual = () => call('command.run', { command: 'tr', args: '1', origin: composer, presentation: { isFullscreen: true } })
  await manual()
  await manual()
  assert.match(toasts.at(-1), /already being prepared/)
  wait.resolve()
  await tick()
})
