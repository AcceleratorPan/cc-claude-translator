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
