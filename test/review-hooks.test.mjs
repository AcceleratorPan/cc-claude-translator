import test from 'node:test'
import assert from 'node:assert/strict'
import './load-hooks.mjs'
const { registerTranslator } = await import('../hooks/core/session-display.ts')
const tick = () => new Promise(resolve => setImmediate(resolve))
const composer = { kind: 'composer' }

function host(options = {}) {
  const handlers = {}
  const requests = []
  const placed = []
  const starts = []
  const $ = {
    plugin: { name: 'session-display', root: '/mock' },
    command: { register: async () => {} },
    session: { id: async () => 's', messages: async () => [] },
    store: { get: async () => undefined },
    ui: {
      status() {}, toast() {}, invalidate() {}, resolve: () => ({ Box: props => props, Text: props => props }),
      async place({ id }) {
        const row = call('ui.renderPlaced', { requestId: id, surface: 'terminal', props: { id, plugin: $.plugin.name } })
        placed.push(row.children[0])
        return { isPlaced: true, requestId: id }
      },
    },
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
  return { $, handlers, requests, starts, call, submit, auto, placed }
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
    return last === 80 || last === 4096 ? Array(last).fill({ role: 'assistant', content: [] }) : []
  }
  await call('session.start')
  await submit('继续')
  await call('command.run', { command: 'tr', args: '2', origin: composer })
  assert.deepEqual(reads, [32, 80, 4096, 's'])
})

async function step(call, texts, { render = true } = {}) {
  const chunks = async function* () {
    for (const [index, text] of texts.entries()) yield { kind: 'text', index, text }
  }
  for await (const _ of call('turn.step', {}, chunks)) {}
  if (render) await Promise.all(texts.map(text => call('ui.renderAssistantMessage', { props: { text } })))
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
  const label = (await render('Third')).children[1].children[0]
  assert.match(label, /Request failed\. Try again\./)
  assert.doesNotMatch(label, /offline/)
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

test('session start prewarms without a translation when input processing is active', async () => {
  for (const options of [{}, { englishPolicy: 'passthrough' }]) {
    const { call, requests } = host(options)
    await call('session.start')
    await tick()
    assert.deepEqual(requests.map(r => r.route), Object.keys(options).length ? [] : ['/prime'])
  }
})

test('timeout and session changes cancel the exact in-flight input', async () => {
  for (const event of ['timeout', 'switch']) {
    const { $, call, submit, requests } = host()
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
    const input = requests.find(request => request.route === '/translate-input')
    assert.ok(input?.requestId)
    assert.deepEqual(requests.find(request => request.route === '/cancel'), { route: '/cancel', requestId: input.requestId })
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
  const { call, placed } = host()
  await call('session.start')
  for (const name of ['session-display', ['cc', 'gemini', 'translator'].join('-')]) {
    const text = `<local-command-stdout>${name}: local result</local-command-stdout>`
    const row = await call('session.appendcommand', { message: { role: 'user', content: [{ type: 'text', text }] } })
    assert.deepEqual(row.message.content, [])
  }
  assert.deepEqual(placed, ['local result', 'local result'])
})

test('the prompt budget includes time spent reading the conversation', async t => {
  const { $, call, submit } = host()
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
  assert.match(row.children[1].children[0], /Request failed\. Try again\./)
  assert.doesNotMatch(row.children[1].children[0], /offline/)
})

test('local display keeps long multiline text in a display-only row and clears it with the session', async () => {
  const { $, call } = host()
  await call('session.start')
  const text = 'one\n\n' + 'x'.repeat(2100) + '😀\nend'
  let id
  $.ui.place = async args => {
    id = args.id
    return { isPlaced: true, requestId: id }
  }
  const stdout = '<local-command-stdout>session-display: ' + text + '</local-command-stdout>'
  const cleaned = await call('session.appendcommand', { message: { role: 'user', content: [{ type: 'text', text: stdout }] } })
  assert.deepEqual(cleaned.message.content, [])
  const render = plugin => call('ui.renderPlaced', { surface: 'terminal', props: { plugin, id } }, () => null)
  assert.deepEqual(render($.plugin.name).children, [text])
  assert.equal(render('other-plugin'), null)
  await call('session.load', { id: 'next' })
  assert.equal(render($.plugin.name), null)
})

test('dialog code exemption stays inside each answer and preserves multiline fences', async () => {
  const { call, requests } = host()
  await call('session.start')
  const answers = { a: 'Use `', b: '修改', c: '`', code: '~~~js\n// 注释\n~~~' }
  const result = await call('tool.call', { tool: 'AskUserQuestion' }, () => ({ result: { answers } }))
  assert.deepEqual(result.result.answers, { ...answers, b: 'Fix it.' })
  assert.deepEqual(requests.filter(r => r.route === '/translate-input').map(r => r.text), ['修改'])
})

test('manual translation of a recent turn cannot replace the conversation opening', async () => {
  const { $, call, submit, requests } = host()
  const rows = Array.from({ length: 100 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: 'row ' + i, uuid: String(i) }))
  $.session.messages = async ({ last, as }) => as === 'api'
    ? rows.slice(-last).map(({ role, text }) => ({ role, content: [{ type: 'text', text }] }))
    : last ? rows.slice(-last) : []
  $.http.stream = async function* () { yield { text: '{"type":"done"}\n' } }
  await call('session.start')
  await call('command.run', { command: 'tr', args: '1', origin: composer })
  await tick()
  await submit('继续')
  assert.deepEqual(requests.find(r => r.route === '/translate-input').context.filter(row => row.opening).map(row => row.text), ['row 0', 'row 2'])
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
  assert.match(toasts[0], /Switched to the backup provider/)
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
  const { $, call, auto, requests } = host()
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

test('a localized dialog never returns a host reference containing display-only option text', async () => {
  const { $, call, auto } = host()
  await call('session.start')
  await auto()
  const questions = [{ question: 'Which cache?', options: [{ label: 'Memory', description: 'Process local' }] }]
  $.http.fetch = async () => ({ ok: true, text: JSON.stringify({ items: [{ questionZh: '哪种缓存？', optionsZh: ['内存选项'] }] }) })
  const render = () => call('ui.renderAskUserQuestion', { surface: 'terminal', props: { questions, tool_use_id: 'cache' } })
  await render()
  await tick()
  const { options } = (await render()).props.questions[0]
  assert.match(options[0].description, /内存选项/)
  const answers = { 'Which cache?': 'Memory' }
  const result = { questions: [{ ...questions[0], options }], answers }
  const returned = await call('tool.call', { tool: 'AskUserQuestion', questions }, () => ({ result, ref: 42, text: '内存选项' }))
  assert.deepEqual(returned.result, { questions, answers })
  assert.equal(returned.ref, undefined)
  assert.doesNotMatch(JSON.stringify(returned), /内存选项/)
})

test('a dropped or failed submission cannot save the draft or call downstream again', async () => {
  const { call } = host()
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
  const { $, call, submit, requests } = host()
  $.command.register = async () => { throw new Error('taken') }
  await call('session.start')
  assert.equal((await submit('::raw ::raw Keep')).text, '::raw Keep')
  assert.ok((await submit('::raw docs/说明.md')).drop)
  const event = { command: 'tr', args: 'on', origin: composer }
  assert.equal(await call('command.run', event), event)
  assert.deepEqual(requests.map(r => r.route), ['/prime'])
})

test('pure code skips refinement and English around Chinese comments still translates', async () => {
  const { $, call, submit, auto, requests } = host()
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
  const { $, call } = host({ displayMode: 'zh-only' })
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
  const old = manual('23')
  await manual('off')
  reading.resolve(rows)
  await old
  assert.deepEqual(streamSizes, [])
  await manual('23')
  await tick()
  assert.deepEqual(streamSizes, [20, 2])
  assert.equal((await call('ui.renderAssistantMessage', { props: { text: texts[1] } })).props.text, '译Block 1')
  const summary = { props: { text: texts[1], isSummary: true } }
  assert.equal((await call('ui.renderAssistantMessage', summary)).props.text, '译Block 1')
})

test('a classic timeout prints the eventual result once and ignores non-user lookalikes', async () => {
  const { $, call, auto, submit, placed } = host({ displayMode: 'zh-only' })
  await call('session.start')
  await submit('修改')
  for (const props of [{ origin: { kind: 'plugin' } }, { origin: composer, from: {} }, { origin: composer, task: {} }]) {
    const row = { props: { ...props, text: 'Fix it.' } }
    assert.equal(await call('ui.renderUserMessage', row), row)
  }
  await auto()
  const result = Promise.withResolvers()
  $.ui.resolve = () => ({ Box: props => props, Text: props => props })
  $.clock.sleep = ms => ms === 20_000 ? Promise.resolve() : new Promise(() => {})
  $.http.fetch = async () => result.promise
  const render = () => call('ui.renderAssistantMessage', { surface: 'terminal', viewport: { isFullscreen: false }, props: { text: 'Late response' } })
  await render()
  await step(call, ['Late response'], { render: false })
  await Promise.all([render(), render()])
  result.resolve({ ok: true, text: '{"zh":"迟到"}' })
  await tick()
  assert.deepEqual(placed, ['迟到'])
  assert.equal((await render()).props.text, 'Late response')
})

test('classic falls back to the original row when the host cannot place a display row', async () => {
  const { $, call } = host({ displayMode: 'zh-only' })
  const text = 'A visible reply'
  const presentation = { isFullscreen: false }
  await call('session.start')
  $.session.messages = async ({ as }) => as === 'api' ? [{ role: 'assistant', content: [{ type: 'text', text }] }] : []
  $.ui.place = async () => ({ isPlaced: false, reason: 'Row limit' })
  $.http.stream = async function* (_, { body }) {
    const { id } = JSON.parse(body).blocks[0]
    yield { text: JSON.stringify({ type: 'item', id, zh: '可见回复' }) + '\n' }
    yield { text: '{"type":"done"}' }
  }
  await call('command.run', { command: 'tr', args: '', origin: composer, presentation })
  const row = await call('ui.renderAssistantMessage', { surface: 'terminal', viewport: presentation, props: { text } })
  assert.equal(row.props.text, '可见回复')
})

test('bad frames and empty results never promote streamed text to a saved view', async () => {
  const { $, call, auto } = host({ displayMode: 'zh-only' })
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

test('a resumed fork recovers only shared drafts, including an older queue ID, from an empty snapshot', async () => {
  const { $, call } = host({ englishPolicy: 'passthrough' })
  const entry = (uuid, rawInput, refinedEnglish) => ({ uuid, hash: uuid, rawInput, refinedEnglish })
  const files = new Map([
    ['s.json', { version: 2, inputs: [] }],
    ['other.json', { version: 2, inputs: [entry('different', '无关', 'One')] }],
    ['broken.json', null],
    ['parent%2Fid.json', { version: 2, inputs: [
      entry('first', '第一', 'One'), entry('queue-id', '排队', 'Two'), entry('third', '第三', 'Three'),
      entry('old-branch', '旧分支', 'Four'),
    ] }],
  ])
  $.process.hookEnv = async () => ({ CLAUDE_PLUGIN_DATA: '/mock' })
  $.fs = {
    list: async () => [...files.keys()].map(name => ({ name })),
    read: async file => file.endsWith('/broken.json') ? '{' : JSON.stringify(files.get(file.split('/').at(-1))),
    write: async (file, raw) => files.set(file, JSON.parse(raw)),
    rename: async (from, to) => files.set(to.split('/').at(-1), files.get(from)),
  }
  $.session.messages = async ({ id }) => ['s', 'parent/id'].includes(id) ? ['One', 'Two', 'Three', 'Four'].map((text, i) =>
    ({ role: 'user', handle: ['first', 'queued', 'third', id === 'parent/id' ? 'old-branch' : 'new-branch'][i], text })) : []
  let pane
  $.ui.open = async ({ id }) => { pane = id }
  $.ui.resolve = () => ({ Box: p => p, Button: p => p, Text: p => p })
  await call('session.start')
  await call('command.run', { command: 'tr', args: 'rewind', origin: composer })
  const view = JSON.stringify(await call('ui.renderPane', { requestId: pane, props: { scroll: { bodyRows: 10 } } }))
  assert.match(view, /4\/4.*第一.*排队.*第三.*Four/)
  assert.doesNotMatch(view, /无关|旧分支|双语|翻译|\[EN\]/)
  await call('session.end', { reason: 'resume' })
  assert.deepEqual(files.get('s.json').inputs.map(input => input.uuid), ['first', 'queued', 'third'])
  assert.equal(files.get('parent%2Fid.json').inputs.length, 4)
})

test('rewind includes an uncached first prompt and an unchanged draft once each', async () => {
  const { $, call } = host()
  $.store.get = async () => ({ version: 2, inputs: [{ uuid: 'b', hash: 'b', rawInput: 'Same', refinedEnglish: 'Same' }] })
  $.session.messages = async () => [
    { role: 'user', handle: 'a', text: 'First' },
    { role: 'user', handle: 'cmd', text: '<command-name>/config</command-name>' },
    { role: 'user', handle: 'output', text: '<local-command-stdout>OK</local-command-stdout>' },
    { role: 'user', handle: 'b', text: 'Same' },
  ]
  let pane, command
  $.ui.open = async ({ id }) => { pane = id }
  $.ui.close = async () => {}
  $.ui.resolve = () => ({ Box: p => p, Button: p => p, Text: p => p })
  $.command.run = async args => { command = args.command }
  await call('session.start')
  await call('command.run', { command: 'tr', args: 'rewind', origin: composer })
  const view = await call('ui.renderPane', { requestId: pane, props: { scroll: { bodyRows: 8 } } })
  const prompts = view.children.slice(1, -1)
  assert.deepEqual(prompts.map(p => p.children[0].children.map(line => line.children[0])), [['First'], ['Same']])
  await prompts[0].onPress()
  assert.equal(command, 'rewind')
})

test('the empty picker uses the default floating toast and queued prompts bind to the final row', async () => {
  const { $, call } = host()
  const notices = []
  $.ui.toast = (text, opts) => notices.push([text, opts?.place])
  await call('session.start')
  await call('command.run', { command: 'tr', origin: composer, args: 'rewind' })
  assert.deepEqual(notices, [['No prompts available to restore.', undefined]])
  const append = (door, uuid, text) => call('session.append' + door, { door, uuid, origin: composer,
    message: { role: 'user', content: [{ type: 'text', text }] } })
  await call('prompt.submit', { origin: composer, text: '排队' }, async ({ text }) => {
    await append('queue', 'temp', text)
    return { text }
  })
  await append('prompt', 'real', 'Fix it.')
  const row = await call('ui.renderUserMessage', { requestId: 'real', props: { origin: composer, text: 'Fix it.' } })
  assert.equal(row.props.text, '排队\n↳ Fix it.')
})

test('bilingual rewind scrolls at the focus edges and forks from the last retained prompt', async () => {
  const { $, call, requests, submit } = host()
  let snapshot, draft, pane
  let rows = []
  const fetch = $.http.fetch
  $.http.fetch = async (url, options) => {
    const result = await fetch(url, options)
    if (url.endsWith('/translate-input')) {
      const agyCheckpoint = { sessionId: 'agy', messageId: String(rows.length), fedIds: ['u:1'] }
      result.text = JSON.stringify({ ...JSON.parse(result.text), agyCheckpoint })
    }
    return result
  }
  $.process.hookEnv = async () => ({ CLAUDE_PLUGIN_DATA: '/mock' })
  $.fs = { read: async () => snapshot, write: async (_, text) => { snapshot = text }, rename: async () => {} }
  $.prompt = { fill: async ({ text }) => { draft = text } }
  $.ui.open = async ({ id }) => { pane = id; return { isPlaced: true } }
  $.ui.close = async () => {}
  $.ui.resolve = () => ({ Box: p => p, Button: p => p, Text: p => p })
  $.session.messages = async () => rows
  $.session.load = async ({ id, messages }) => { rows = messages; return { id } }
  await call('session.start')
  for (const uuid of 'abcdefg') {
    const raw = '修一下 ' + uuid
    await call('prompt.submit', { origin: composer, text: raw }, async ({ text }) => {
      await call('session.appendprompt', { door: 'prompt', uuid, origin: composer,
        message: { role: 'user', content: [{ type: 'text', text }] } })
      rows.push({ role: 'user', handle: uuid, text }, { role: 'assistant', text: 'reply ' + uuid })
      return { text }
    })
  }
  const native = { command: 'rewind', origin: composer, args: '' }
  assert.equal(await call('command.run', native), native)
  assert.equal(pane, undefined)
  await call('command.run', { command: 'tr', origin: composer, args: 'rewind' })
  const render = () => call('ui.renderPane', { requestId: pane, props: { scroll: { bodyRows: 8 } } })
  const initial = await render()
  assert.match(JSON.stringify(initial.children.find(child => child.autoFocus)), /修一下 g/)
  assert.match(JSON.stringify(initial), /5–7\/7/)
  const edge = element => call('ui.focusPane', { element }, () => assert.fail('focus left the list'))
  for (let i = 0; i < 5; i++) await edge('older')
  assert.match(JSON.stringify(await render()), /1–3\/7/)
  await edge('newer')
  assert.match(JSON.stringify(await render()), /2–4\/7/)
  await call('ui.scrollPane', { by: -3 })
  const pick = (await render()).children.find(child => child.key === 'rewind-1')
  assert.match(JSON.stringify(pick), /修一下 b/)
  assert.match(JSON.stringify(pick), /Fix it\./)
  await pick.onPress()
  assert.equal(draft, '修一下 b')
  assert.deepEqual(JSON.parse(snapshot).inputs.map(row => row.rawInput), ['修一下 a'])
  const old = requests.find(r => r.route === '/translate-input')
  assert.equal(requests.find(r => r.route === '/conversation/close').generation, old.generation)
  await submit('继续')
  assert.ok(requests.at(-1).generation > old.generation)
  assert.deepEqual(requests.at(-1).agyCheckpoint, { sessionId: 'agy', messageId: '0', fedIds: ['u:1'] })
  assert.deepEqual(requests.at(-1).context.map(row => row.text), ['Fix it.', 'reply a'])
  const resumed = host({ englishPolicy: 'passthrough' })
  resumed.$.fs = $.fs
  resumed.$.process.hookEnv = $.process.hookEnv
  await resumed.call('session.start')
  const row = await resumed.call('ui.renderUserMessage', { requestId: 'a', props: { origin: composer, text: 'Fix it.' } })
  assert.equal(row.props.text, '修一下 a\n↳ Fix it.')
  assert.equal(resumed.requests.length, 0)
})

test('native rewind after resume uses stored ACP anchors without overwriting an edited prompt', async () => {
  const { $, call, submit, requests } = host()
  const agyCheckpoint = { sessionId: 'old', messageId: 'first' }
  $.store.get = async () => ({ version: 2, inputs: [
    { hash: 'a', uuid: 'first', refinedEnglish: 'One', rawInput: '一', agyCheckpoint },
    { hash: 'b', uuid: 'second', refinedEnglish: 'Two', rawInput: '二', agyCheckpoint: { ...agyCheckpoint, messageId: 'second' } },
  ] })
  const kept = [{ role: 'user', handle: 'first', text: 'One' }]
  $.session.messages = async () => kept
  let afterClose, draft = 'Two'
  $.prompt = { read: async () => ({ text: draft }), fill: async ({ text }) => { draft = text } }
  $.clock.after = (_, fn) => { afterClose = fn }
  await call('session.start')
  await call('session.load', { id: 's', messages: kept })
  $.prompt.fill = async () => { throw new Error('session closed') }
  await assert.doesNotReject(afterClose)
  draft = 'edited'
  await afterClose()
  assert.equal(draft, 'edited')
  await submit('继续')
  assert.deepEqual(requests.at(-1).agyCheckpoint, agyCheckpoint)
  await call('session.load', { id: 's', messages: [] }, async () => {
    kept.length = 0
    return { id: 's' }
  })
  await submit('重新开始')
  assert.equal(requests.at(-1).agyCheckpoint, undefined)
})

test('native rewind to the first prompt clears the old context and restores the draft after the dialog closes', async () => {
  const { $, call, submit, requests } = host()
  let afterClose, draft = 'Fix it.'
  $.prompt = { read: async () => ({ text: draft }), fill: async ({ text }) => { draft = text } }
  $.clock.after = (_, fn) => { afterClose = fn }
  $.store.get = async () => ({ version: 2, opening: [{ text: 'removed' }], summary: 'removed summary' })
  await call('session.start')
  await submit('原始输入')
  await call('session.load', { id: 's', messages: [] })
  await afterClose()
  assert.equal(draft, '原始输入')
  await submit('继续')
  assert.deepEqual(requests.at(-1).context, [])
})

test('a shared context read cannot repopulate a rewound session', async () => {
  const { $, call, submit, requests } = host()
  await call('session.start')
  const release = Promise.withResolvers()
  let reads = 0
  $.session.messages = async args => { if (args.last) { reads++; return release.promise }; return [] }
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
  const { $, call, requests } = host()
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
  assert.deepEqual(requests.map(r => r.route), ['/prime', '/translate-input', '/cancel'])
  assert.equal(requests[1].requestId, requests[2].requestId)
})

test('shutdown starts saving and closing together within the remaining budget', async () => {
  const { $, call, submit, requests } = host()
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
  const { $, call, auto } = host()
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
  const { $, call, placed } = host()
  await call('session.start')
  const content = Array.from({ length: 23 }, (_, i) => ({ type: 'text', text: 'Output ' + i }))
  $.session.messages = async ({ as }) => as === 'api' ? [
    { role: 'user', content: [{ type: 'text', text: 'Start' }] }, { role: 'assistant', content },
  ] : []
  let calls = 0
  $.http.stream = async function* (_, { body }) {
    calls++
    const { blocks } = JSON.parse(body)
    yield { text: JSON.stringify({ type: 'item', id: blocks[0].id, zh: '已完成' }) + '\n' }
    yield { text: '{"type":"error","errorCode":"QUOTA_EXHAUSTED"}' }
  }
  await call('command.run', { command: 'tr', args: 'all', origin: composer, presentation: { isFullscreen: false } })
  assert.equal(calls, 1)
  assert.deepEqual(placed, ['已完成'])
})

test('a mixed command row removes only the registered command echo and known stdout', async () => {
  const { call } = host()
  await call('session.start')
  const kept = ['<command-name>/translator</command-name>', 'session-display 中文日志', '<bash-stdout>中文</bash-stdout>']
  const content = ['<command-name>/tr</command-name>', ...kept,
    '<command-message>tr</command-message>\n<command-name>/tr</command-name>\n<command-args>all</command-args>', '<local-command-stdout>session-display: 显示</local-command-stdout>']
    .map(text => ({ type: 'text', text }))
  const row = await call('session.appendcommand', { message: { role: 'user', content } })
  assert.deepEqual(row.message.content.map(block => block.text), kept)
})

test('display controls and output cannot become ordinary or queued prompts', async () => {
  const { $, call, handlers, submit, requests } = host({ englishPolicy: 'passthrough' })
  await call('session.start')
  const hidden = ['/tr', '  /tr seen ', '/TR -2', '/tr on', '/tr rewind', '::raw /tr seen', '!raw /tr all',
    '<command-name>/tr</command-name>\n<command-args>all</command-args>',
    '<local-command-stdout>session-display: UI only</local-command-stdout>',
    '<local-command-stderr>session-display: UI error</local-command-stderr>']
  const ordinary = ['Explain /tr seen', '/tree', '/tr/path', 'The command is:\n/tr', 'Use `/tr` here']
  for (const text of hidden) {
    assert.ok((await submit(text)).drop)
    assert.ok((await call('prompt.submit', { text, origin: composer, turnId: 'running' })).drop)
    assert.deepEqual(await call('prompt.attachment', { type: 'queued_command', text }), { text: null })
    assert.deepEqual(await handlers['prompt.attachment'].catch($, { text }, value => value), { text: null })
  }
  for (const text of ordinary) assert.equal((await submit(text)).text, text)
  const content = [...hidden, ...ordinary].map(text => ({ type: 'text', text }))
  for (const door of ['command', 'prompt', 'queue', 'delivery', 'attachment']) {
    const event = { door, origin: composer, message: { role: 'user', name: 'queued_command', content } }
    const result = await call('session.append' + door, event)
    assert.deepEqual(result.message.content.map(b => b.text), ordinary)
    const fallback = await handlers['session.append' + door].catch($, event, value => value)
    assert.deepEqual(fallback.message.content, result.message.content)
  }
  for (const door of ['tool-result', 'attachment']) {
    const event = { door, origin: composer, message: { role: 'user', name: 'file', content } }
    assert.equal(await call('session.append' + door, event), event)
  }
  assert.deepEqual(requests, [])
})

test('unknown localized question keys are translated once for answers and annotations', async () => {
  const { call, requests } = host()
  await call('session.start')
  const result = { answers: { '题面': 'OK' }, annotations: { '题面': 'Note' } }
  const reply = await call('tool.call', { tool: 'AskUserQuestion', questions: [] }, () => ({ result, ref: 2 }))
  assert.deepEqual(reply.result.answers, { 'Fix it.': 'OK' })
  assert.deepEqual(reply.result.annotations, { 'Fix it.': 'Note' })
  assert.deepEqual(requests.filter(req => req.route === '/translate-input').map(req => req.text), ['题面'])
})

test('daemon cancellation and stale replies silently release the current view and keep queued work', async () => {
  for (const errorCode of ['CANCELLED', 'STALE_CONVERSATION']) {
    const { $, call, auto } = host({ displayMode: 'zh-only' })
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
  const { $, call, auto } = host({ displayMode: 'zh-only' })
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

test('/tr retries failed work with automatic display on and silently skips completed replies', async () => {
  const { $, call, auto } = host({ displayMode: 'zh-only' })
  await call('session.start')
  let calls = 0
  const notices = []
  $.ui.toast = text => notices.push(text)
  $.session.messages = async ({ as }) => as === 'api' ? [
    { role: 'user', content: [{ type: 'text', text: 'Ask' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Reply' }] },
  ] : []
  $.http.stream = async function* (_, { body }) {
    calls++
    if (calls === 1) yield { text: '{"type":"error","errorCode":"TRANSLATION_FAILED"}' }
    else {
      const { blocks } = JSON.parse(body)
      yield { text: JSON.stringify({ type: 'item', id: blocks[0].id, zh: '完成' }) + '\n{"type":"done"}' }
    }
  }
  const tr = () => call('command.run', { command: 'tr', args: '', origin: composer })
  await tr()
  await tick()
  await auto()
  await tr()
  await tick()
  assert.equal((await call('ui.renderAssistantMessage', { props: { text: 'Reply' } })).props.text, '完成')
  notices.length = 0
  await tr()
  assert.equal(calls, 2)
  assert.deepEqual(notices, [])
})

test('repeating a fullscreen selection joins the existing request without reporting zero blocks', async () => {
  const { $, call } = host()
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

test('compaction invalidates pending full and incremental reads and preserves the new cursor', async () => {
  for (const incremental of [false, true]) {
    const { $, call, submit, requests } = host()
    await call('session.start')
    if (incremental) {
      $.session.messages = async () => [{ uuid: 'old', role: 'assistant', text: 'Previous' }]
      await submit('开始')
    }
    const stale = Promise.withResolvers()
    const reads = []
    $.session.messages = async args => {
      reads.push(args)
      if (reads.length === 1) return stale.promise
      return args.after ? [] : [{ uuid: 'new', role: 'assistant', text: 'Fresh' }]
    }
    const pending = submit('继续')
    await tick()
    const messages = [{ role: 'user', text: 'Opening' }]
    await call('session.compact', { messages }, () => ({ messages: [{ text: 'Summary' }] }))
    stale.resolve([{ uuid: 'removed', role: 'assistant', text: 'Discarded' }])
    await pending
    assert.deepEqual(requests.at(-1).context.map(row => row.text), ['Opening', 'Summary', 'Fresh'])
    await submit('再继续')
    assert.equal(reads.at(-1).after, 'new')
  }
})

test('a rewind checkpoint is consumed once across feedback fields or manual batches', async () => {
  for (const manual of [false, true]) {
    const { $, call, requests } = host()
    const agyCheckpoint = { sessionId: 'past', messageId: 'm1' }
    $.store.get = async () => ({ version: 2, inputs: [
      { hash: 'a', uuid: 'first', refinedEnglish: 'Start', rawInput: '开始', agyCheckpoint },
    ] })
    const messages = [{ role: 'user', handle: 'first', text: 'Start' }]
    $.session.messages = async () => messages
    $.prompt = { read: async () => ({ text: '' }) }
    await call('session.start')
    await call('session.load', { id: 's', messages })
    const sent = []
    if (manual) {
      const content = Array.from({ length: 21 }, (_, i) => ({ type: 'text', text: 'Output ' + i }))
      $.session.messages = async ({ as }) => as === 'api' ? [
        { role: 'user', content: [{ type: 'text', text: 'Start' }] }, { role: 'assistant', content },
      ] : messages
      $.http.stream = async function* (_, { body }) {
        const request = JSON.parse(body)
        sent.push(request.agyCheckpoint)
        for (const { id } of request.blocks) yield { text: JSON.stringify({ type: 'item', id, zh: '完成' }) + '\n' }
        yield { text: '{"type":"done"}' }
      }
      await call('command.run', { command: 'tr', args: 'all', origin: composer, presentation: { isFullscreen: false } })
    } else {
      const result = { answers: { Q: '答案' }, annotations: { Q: '补充' } }
      await call('tool.call', { tool: 'AskUserQuestion', questions: [] }, () => ({ result }))
      sent.push(...requests.filter(r => r.route === '/translate-input').map(r => r.agyCheckpoint))
    }
    assert.deepEqual(sent, [agyCheckpoint, undefined])
  }
})

test('translated command arguments respect host cancellation, session changes and downstream errors', async () => {
  const { $, call, requests } = host()
  await call('session.start')
  const event = { command: 'plan', args: '继续' }
  const notices = []
  $.ui.toast = message => notices.push(message)
  await assert.rejects(call('command.run', event, e => {
    assert.equal(e.args, 'Fix it.')
    throw new Error('downstream')
  }), /downstream/)
  assert.deepEqual(notices, [])

  const controller = new AbortController()
  controller.abort()
  const next = Object.assign(() => assert.fail('cancelled command ran'), { signal: controller.signal })
  assert.ok((await call('command.run', event, next)).isTextDisplayOnly)
  assert.equal(requests.filter(r => r.route === '/translate-input').length, 1)

  const pending = Promise.withResolvers()
  $.session.messages = async () => pending.promise
  const stale = call('command.run', event)
  await tick()
  await call('session.load', { id: 'new' })
  notices.length = 0
  $.ui.status = message => notices.push(message)
  pending.resolve([])
  assert.ok((await stale).isTextDisplayOnly)
  assert.deepEqual(notices, [])
})

test('editing a preview back to the original hides duplicate lines in both display modes', async () => {
  for (const displayMode of ['bilingual', 'zh-only']) {
    const { $, call } = host({ displayMode })
    $.store.get = async () => ({ version: 2, inputs: [
      { hash: 'a', uuid: 'a', rawInput: ' Review ', refinedEnglish: 'Review', action: 'polished' },
    ] })
    await call('session.start')
    const row = await call('ui.renderUserMessage', { requestId: 'a', props: { origin: composer, text: 'Review', isExpanded: true } })
    assert.equal(row.props.text, displayMode === 'zh-only' ? ' Review ' : 'Review')
  }
})

test('prompt and /tr on wait for an in-flight mid-session start so conversationId and autoTranslate stay intact', async () => {
  const { $, call, submit, auto, requests } = host({ englishPolicy: 'passthrough' })
  const sessionIdReady = Promise.withResolvers()
  $.session.id = () => sessionIdReady.promise
  const starting = call('session.start')
  await tick()
  const pendingSubmit = submit('继续修复')
  const pendingAuto = auto()
  sessionIdReady.resolve('sess-mid')
  await starting
  assert.equal((await pendingSubmit).text, 'Fix it.')
  await pendingAuto
  const inputReq = requests.find(r => r.route === '/translate-input')
  assert.equal(inputReq?.conversationId, 'sess-mid')
  const primeReq = requests.find(r => r.route === '/prime')
  assert.equal(primeReq?.conversationId, 'sess-mid')
})

test('config.set flushes dirty store and clears status without shutting down daemon on non-disable option changes', async () => {
  const { $, call, submit, requests } = host()
  let written
  $.process.hookEnv = async () => ({ CLAUDE_PLUGIN_DATA: '/mock' })
  $.fs = { read: async () => undefined, write: async (_, raw) => { written = raw }, rename: async () => {} }
  const statuses = []
  $.ui.status = s => statuses.push(s)
  $.ui.close = async () => {}
  await call('session.start')
  await submit('修改一下')
  const res = await call('config.set', { key: 'session-display.displayMode', value: 'single', previous: 'combined' }, e => ({ value: e.value }))
  assert.deepEqual(res, { value: 'single' })
  assert.ok(written && JSON.parse(written).inputs.length === 1)
  assert.equal(statuses.at(-1), undefined)
  assert.ok(!requests.some(r => r.route === '/shutdown'))
})

test('fullscreen captures summary text outside the reply stream and shares its translation with identical body text', async () => {
  const { $, call, auto } = host({ displayMode: 'zh-only' })
  const requests = []
  $.ui.resolve = () => ({ Box: props => props, Text: props => props })
  $.http.stream = async function* (_, { body }) {
    requests.push(JSON.parse(body))
    yield { text: '{"type":"done","zh":"进度摘要"}' }
  }
  await call('session.start')
  const old = { requestId: 'old', props: { text: 'Earlier summary', isSummary: true } }
  await call('ui.renderAssistantMessage', old)
  await auto()
  assert.equal(await call('ui.renderAssistantMessage', old), old)
  const text = 'New progress summary'
  const row = { requestId: 'new', props: { text, isSummary: true } }
  await call('session.appendresponse', { uuid: 'new', message: {
    role: 'assistant', content: [{ type: 'thinking', thinking: text }],
  } })
  assert.deepEqual(requests, [])
  await call('ui.renderAssistantMessage', row)
  await tick()
  assert.equal((await call('ui.renderAssistantMessage', row)).props.text, '进度摘要')
  assert.deepEqual(requests.map(r => r.englishText), [text])
  assert.equal('isSummary' in requests[0], false)
  const body = { props: { text } }
  assert.equal((await call('ui.renderAssistantMessage', body)).props.text, '进度摘要')
})

test('fullscreen /tr advances from a clipped block and /tr seen takes the remaining screen before reflow', async () => {
  const { $, call } = host({ displayMode: 'zh-only' })
  const presentation = { isFullscreen: true, columns: 64 }
  const tr = (args = '') => call('command.run', { command: 'tr', args, origin: composer, presentation })
  const full = { first: 0, last: 2, of: 3 }
  const draw = (requestId, text, onScreen = full, isSummary = false, surface = 'terminal') =>
    call('ui.renderAssistantMessage', { requestId, surface, viewport: presentation, props: { text, onScreen, isSummary } })
  const sent = [], anchors = [], notices = []
  const release = Promise.withResolvers()
  $.ui.scroll = async ({ to }) => { anchors.push(to.requestId) }
  $.ui.toast = text => notices.push(text)
  $.session.messages = async () => [{ role: 'assistant', uuid: 'b', text: 'Hidden details' }]
  $.http.stream = async function* (_, { body }) {
    const { blocks } = JSON.parse(body)
    sent.push(blocks.map(b => b.englishText))
    await release.promise
    for (const { id } of blocks) yield { text: JSON.stringify({ type: 'item', id, zh: '译文' }) + '\n' }
    yield { text: '{"type":"done"}' }
  }
  await call('session.start')
  await draw('b', 'Progress summary', null, true)
  await draw('code', '`onlyCode`')
  await draw('c', 'Third block')
  await draw('repeat', 'Third block')
  await draw('d', 'Last visible block', { first: 0, last: 1, of: 5 })
  await draw('outside', 'Below the screen', { first: 0, last: 0, of: 3 })
  await draw('remote', 'Phone only', full, false, 'mobile')
  await draw('b', 'Progress summary', full, true)
  await draw('a', 'Complete first block', { first: 5, last: 5, of: 6 })
  await tr()
  await tr()
  const seen = tr('seen')
  await draw('c', 'Third block', null)
  await draw('new', 'Entered after submission')
  await seen
  await tick()
  assert.deepEqual(sent, [['Complete first block'], ['Progress summary'], ['Third block', 'Last visible block']])
  assert.deepEqual(anchors, ['a', 'b', 'c'])
  release.resolve()
  await tick()
  await draw('new', 'Entered after submission', null)
  await tr('seen')
  await tr()
  assert.equal(sent.length, 3)
  assert.deepEqual(notices.slice(-2), Array(2).fill('No blocks to display on this screen.'))
  assert.deepEqual(anchors.slice(-2), ['a', 'a'])
})

test('bare /tr selects only the last text block and skips trailing tool traffic without viewport reports', async () => {
  const { $, call } = host()
  const rows = [
    { role: 'user', content: [{ type: 'text', text: 'Ask' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Earlier' }, { type: 'text', text: 'Latest' }, { type: 'tool_use' }] },
    { role: 'user', content: [{ type: 'tool_result' }] },
    { role: 'assistant', content: [{ type: 'thinking', text: 'Private' }] },
  ]
  $.session.messages = async ({ as }) => as === 'api' ? rows : []
  const sent = []
  $.http.stream = async function* (_, { body }) {
    const { blocks } = JSON.parse(body)
    for (const { id, englishText } of blocks) {
      sent.push(englishText)
      yield { text: JSON.stringify({ type: 'item', id, zh: '译文' }) + '\n' }
    }
    yield { text: '{"type":"done"}' }
  }
  await call('session.start')
  const tr = () => call('command.run', { command: 'tr', args: '', origin: composer })
  await tr()
  await tick()
  assert.deepEqual(sent, ['Latest'])
  rows.at(-1).content.push({ type: 'text', text: 'OK' })
  await tr()
  await tick()
  assert.deepEqual(sent, ['Latest'])
})

test('a hidden tool-step reply and repeated summary renders cost one Gemini request in total', async () => {
  const { GeminiApiBackend } = await import('../worker/lib/gemini-api-backend.mjs')
  const { $, call, auto } = host({ backend: 'gemini-api', displayMode: 'zh-only' })
  const requests = []
  const gemini = new GeminiApiBackend({
    geminiApiKey: 'mock',
    fetchImpl: async (_, { body }) => {
      requests.push(JSON.parse(body).contents)
      return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '进度摘要' }] } }] })
    },
  })
  const original = 'Detailed hidden progress report'
  const row = { requestId: 'a1', surface: 'terminal', viewport: { isFullscreen: true },
    props: { text: 'Short progress report', isSummary: true } }
  const messages = [
    { role: 'user', uuid: 'u1', text: 'Check localization base rates' },
    { role: 'user', uuid: 't1', text: 'Tool output noise', toolResults: [{ tool_use_id: 'call_1' }] },
    { role: 'assistant', uuid: 'a1', text: original },
  ]
  $.session.messages = async ({ after } = {}) => after ? [] : messages
  $.ui.resolve = () => ({ Box: props => props, Text: props => props })
  $.http.stream = async function* (_, { body }) {
    const { zh } = await gemini.translateOutput(JSON.parse(body))
    yield { text: JSON.stringify({ type: 'done', zh }) }
  }
  await call('session.start')
  await auto()
  for await (const _ of call('turn.step', {}, async function* () {
    yield { kind: 'text', index: 0, text: original }
    yield { kind: 'tool', index: 1, name: 'Bash' }
    yield { kind: 'stop', stopReason: 'tool_use' }
  })) {}
  await tick()
  const render = () => call('ui.renderAssistantMessage', row)
  const tr = () => call('command.run', { command: 'tr', args: '', origin: composer })
  await Promise.all([render(), render(), tr()])
  await tick()
  assert.equal((await render()).props.text, '进度摘要')
  await tr()
  assert.equal(requests.length, 1)
  const firstPayload = JSON.stringify(requests[0])
  assert.match(firstPayload, /Check localization base rates/)
  assert.match(firstPayload, /Short progress report/)
  assert.doesNotMatch(firstPayload, /Tool output noise/)
  assert.doesNotMatch(firstPayload, /Detailed hidden progress report/)
  assert.equal(firstPayload.split('Short progress report').length, 2)

  // Next reply gets the concise rendered summary in context, never the hidden text or tool noise.
  const followUp = 'Final conclusion after tools'
  messages.push({ role: 'assistant', uuid: 'a2', text: followUp })
  $.session.messages = async ({ after } = {}) => after === 'a1' ? [messages.at(-1)] : messages
  for await (const _ of call('turn.step', {}, async function* () {
    yield { kind: 'text', index: 0, text: followUp }
    yield { kind: 'stop', stopReason: 'end_turn' }
  })) {}
  await call('ui.renderAssistantMessage', { requestId: 'a2', surface: 'terminal', viewport: { isFullscreen: true }, props: { text: followUp } })
  await tick()
  assert.equal(requests.length, 2)
  const secondPayload = JSON.stringify(requests[1])
  assert.match(secondPayload, /Check localization base rates/)
  assert.match(secondPayload, /Short progress report/)
  assert.doesNotMatch(secondPayload, /Detailed hidden progress report|Tool output noise/)
})

test('rewind with automatic display on does not re-translate an already seen summary', async () => {
  const { $, call, auto } = host({ displayMode: 'zh-only' })
  const streams = []
  $.http.stream = async function* (_, { body }) {
    streams.push(JSON.parse(body))
    yield { text: '{"type":"done","zh":"进度摘要"}' }
  }
  const kept = [{ role: 'user', handle: 'h1', text: 'First prompt' }, { role: 'assistant', handle: 'a1', text: 'Hidden detail' }]
  $.session.messages = async () => kept
  await call('session.start')
  const old = { requestId: 'a1', props: { text: 'Earlier summary', isSummary: true } }
  await call('ui.renderAssistantMessage', old)
  await auto()
  await call('session.load', { id: 's', messages: kept }, async () => ({ id: 's' }))
  assert.equal(await call('ui.renderAssistantMessage', old), old)
  await tick()
  assert.equal(streams.length, 0)
})

test('rewind keeps the translation of a retained summary and drops the discarded one', async () => {
  const { $, call, auto } = host({ displayMode: 'zh-only' })
  const kept = [{ role: 'assistant', handle: 'a1', text: 'Long original' }]
  $.session.messages = async () => kept
  let streams = 0
  $.http.stream = async function* () {
    streams++
    yield { text: '{"type":"done","zh":"摘要译文"}' }
  }
  const render = id => call('ui.renderAssistantMessage', { requestId: id, props: { text: 'Summary ' + id, isSummary: true } })
  await call('session.start')
  await auto()
  await render('a1')
  await render('a2')
  await tick()
  await call('session.load', { id: 's', messages: kept }, async () => ({ id: 's' }))
  await call('command.run', { command: 'tr', args: 'off', origin: composer })
  assert.equal((await render('a1')).props.text, '摘要译文')
  assert.equal((await render('a2')).props.text, 'Summary a2')
  assert.equal(streams, 2)
})

test('a response waiting for its first render cannot reach provider context as hidden text', async () => {
  const { $, call, submit, requests, auto } = host()
  const text = 'Detailed report that Claude hides'
  $.session.messages = async ({ after }) => after ? [] : [{ role: 'assistant', uuid: 'a1', text }]
  const outputs = []
  $.http.stream = async function* (_, { body }) { outputs.push(body) }
  await call('session.start')
  await call('session.appendresponse', { uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text }] } })
  await submit('检查')
  await auto()
  await call('ui.renderAssistantMessage', { requestId: 'a1', props: { text: 'Visible summary', isSummary: true } })
  await submit('继续')
  const contexts = requests.filter(r => r.route === '/translate-input').map(r => r.context)
  assert.deepEqual(contexts.map(rows => rows.map(row => row.text)), [[], ['Visible summary']])
  assert.deepEqual(outputs, [])
})

for (const [args, expected] of [
  ['', ['Summary C']],
  ['1', ['Summary C']],
  ['-1', ['Summary C']],
  ['-2', ['Summary B']],
  ['-3', ['Body A']],
  ['-4', ['Summary B']],
  ['2', ['Summary B', 'Summary C']],
  ['3', ['Body A', 'Summary B', 'Summary C']],
  ['all', ['Summary B', 'Body A', 'Summary B', 'Summary C']],
]) {
  test(('/tr ' + args).trim() + ' counts visible blocks before deduplication', async () => {
    const { $, call, placed } = host()
    const rows = [
      { role: 'user', uuid: 'u', text: 'Check' },
      { role: 'assistant', uuid: 'previous', text: 'Summary B' },
      { role: 'user', uuid: 'next', text: 'Continue' },
      { role: 'assistant', uuid: 'a', text: 'Body A' },
      { role: 'user', uuid: 'tool', text: 'Noise', toolResults: [{}] },
      { role: 'assistant', uuid: 'b', text: '' },
      { role: 'assistant', uuid: 'c', text: '' },
    ]
    $.session.messages = async () => rows
    const sent = []
    $.http.stream = async function* (url, { body }) {
      const { blocks } = JSON.parse(body)
      sent.push([new URL(url).pathname, blocks.map(block => block.englishText)])
      for (const { id, englishText } of blocks) {
        yield { text: JSON.stringify({ type: 'item', id, zh: '译' + englishText }) + '\n' }
      }
      yield { text: '{"type":"done"}' }
    }
    await call('session.start')
    await call('ui.renderAssistantMessage', { requestId: 'b', props: { text: 'Summary B', isSummary: true } })
    await call('ui.renderAssistantMessage', { requestId: 'c', props: { text: 'Summary C', isSummary: true } })
    await call('command.run', { command: 'tr', args, origin: composer, presentation: { isFullscreen: false } })
    assert.deepEqual(sent, [['/translate-output-batch', [...new Set(expected)]]])
    assert.deepEqual(placed, [expected.map(text => '译' + text).join('\n\n---\n\n')])
    const original = { surface: 'terminal', viewport: { isFullscreen: false }, props: { text: expected[0] } }
    assert.equal(await call('ui.renderAssistantMessage', original), original)
  })
}

for (const [scenario, tools, text, reads] of [
  ['expands a tool-heavy turn', 80, 'Hidden report', [{ last: 80 }, { last: 4096 }]],
  ['restores summary UUIDs after a full history read', 4096, 'Hidden report', [{ last: 80 }, { last: 4096 }, { id: 's' }]],
  ['includes a summary on an empty row', 0, '', [{ last: 80 }]],
]) {
  test('/tr 2 ' + scenario, async () => {
    const { $, call, placed } = host()
    const rows = [
      { role: 'user', uuid: 'u', text: 'Check' },
      ...Array.from({ length: tools }, (_, i) => ({ role: 'user', uuid: 't' + i, text: 'Noise', toolResults: [{}] })),
      { role: 'assistant', uuid: 'a', text },
    ]
    const calls = []
    $.session.messages = async args => {
      calls.push(args)
      if (args.id) return rows.map(({ uuid, ...row }) => ({ ...row, handle: 'handle-' + uuid }))
      return rows.slice(-args.last)
    }
    const sent = []
    $.http.stream = async function* (_, { body }) {
      const { blocks } = JSON.parse(body)
      for (const { id, englishText } of blocks) {
        sent.push(englishText)
        yield { text: JSON.stringify({ type: 'item', id, zh: '摘要' }) + '\n' }
      }
      yield { text: '{"type":"done"}' }
    }
    await call('session.start')
    await call('ui.renderAssistantMessage', { requestId: 'a', props: { text: 'Visible report', isSummary: true } })
    calls.length = 0
    await call('command.run', { command: 'tr', args: '2', origin: composer, presentation: { isFullscreen: false } })
    assert.deepEqual(calls.slice(0, reads.length), reads)
    assert.deepEqual(sent, ['Visible report'])
    assert.deepEqual(placed, ['摘要'])
  })
}

test('/tr and /tr -N preserve text block boundaries after an earlier summary and wait for the latest row to render', async () => {
  const { $, call } = host()
  const texts = ['Earlier block', 'Latest block']
  const rows = [{ role: 'assistant', uuid: 'a1', text: 'Hidden report' },
    { role: 'assistant', uuid: 'a2', text: texts.join('\n') }]
  const content = texts.map(text => ({ type: 'text', text }))
  $.session.messages = async ({ as }) => as === 'api' ? [{ role: 'assistant', content }] : rows
  const sent = []
  $.http.stream = async function* (_, { body }) {
    const req = JSON.parse(body)
    for (const block of req.blocks ?? [req]) {
      sent.push(block.englishText)
      yield { text: JSON.stringify({ type: 'item', id: block.id, zh: '译文' }) + '\n' }
    }
    yield { text: '{"type":"done"}' }
  }
  await call('session.start')
  await call('ui.renderAssistantMessage', { requestId: 'a1', props: { text: 'Short report', isSummary: true } })
  await call('session.appendresponse', { uuid: 'a2', message: { role: 'assistant', content } })
  const tr = (args = '') => call('command.run', { command: 'tr', args, origin: composer })
  await tr()
  await tr('-1')
  await tick()
  assert.deepEqual(sent, [])
  await call('ui.renderAssistantMessage', { requestId: 'a2', props: { text: texts[1] } })
  await tr('-4')
  await tr()
  await tick()
  assert.deepEqual(sent, ['Latest block'])
  await tr('-2')
  await tick()
  assert.deepEqual(sent, ['Latest block', 'Earlier block'])
})
