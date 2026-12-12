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
    clock: { sleep: () => new Promise(() => {}), now: async () => Date.now() },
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

test('restored opening needs only 32 messages and sparse rounds retry at 4096', async () => {
  const { $, call, submit } = host()
  $.store.get = async () => ({ version: 1, opening: [{ text: 'first' }, { text: 'second' }] })
  const reads = []
  $.session.messages = async ({ last }) => {
    reads.push(last)
    return last === 80 ? Array(80).fill({ role: 'assistant', text: 'tool' }) : []
  }
  await call('session.start')
  await submit('继续')
  await call('command.run', { command: 'tr', args: '2', origin: composer })
  assert.deepEqual(reads, [32, 80, 4096])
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
  $.session.messages = async ({ last }) => last ? rows.slice(-last) : []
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
