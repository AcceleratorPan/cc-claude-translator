import assert from 'node:assert/strict'
import test from 'node:test'
import { TranslatorCoordinator } from '../worker/lib/daemon-core.mjs'

test('inputs then questions precede queued outputs in stable order', async () => {
  const busy = Promise.withResolvers()
  const order = []
  const agyBackend = {
    translateInput: async ({ text }) => order.push(text),
    translateQuestions: async () => order.push('question'),
    translateOutput: async ({ englishText }) => order.push(englishText),
  }
  const coordinator = new TranslatorCoordinator({}, { agyBackend })
  const active = coordinator.enqueue(() => busy.promise, { priority: 0 })
  const outputs = [1, 2, 3].map(englishText => coordinator.translateOutput({ englishText }))
  const question = coordinator.translateQuestions({})
  const input = coordinator.translateInput({ text: 'input' })
  busy.resolve()
  await Promise.all([active, ...outputs, input, question])
  assert.deepEqual(order, ['input', 'question', 1, 2, 3])
})

test('a quota error during revision does not replay a paid agy request on Gemini', async () => {
  const coordinator = new TranslatorCoordinator({}, {
    agyBackend: { turns: 0, async translateInput() { this.turns++; throw new Error('quota') } },
    geminiBackend: { isConfigured: () => true, translateInput: () => assert.fail('replayed') },
  })
  await assert.rejects(coordinator.translateInput({ text: 'test' }), { errorCode: 'QUOTA_EXHAUSTED' })
  assert.equal(coordinator.activeBackendName, 'gemini-api')
})

test('quota failure retries agy only on a fresh request after each cooldown', async t => {
  let now = 0
  t.mock.method(Date, 'now', () => now)
  const events = []
  const calls = []
  const coordinator = new TranslatorCoordinator({}, {
    onEvent: event => events.push(event.type),
    agyBackend: { async translateInput({ text }) {
      calls.push('agy ' + text)
      if (text !== 'recover') throw new Error('quota')
      return {}
    } },
    geminiBackend: { isConfigured: () => true, async translateInput({ text }) { calls.push('api ' + text) } },
  })
  await coordinator.translateInput({ text: 'initial' })
  now += 16 * 60_000
  await coordinator.translateInput({ text: 'retry' })
  await coordinator.translateInput({ text: 'wait' })
  now += 16 * 60_000
  await coordinator.translateInput({ text: 'recover' })
  assert.deepEqual(calls, ['agy initial', 'api initial', 'agy retry', 'api retry', 'api wait', 'agy recover'])
  assert.deepEqual(events, ['failover', 'recovered'])
  assert.equal(coordinator.activeBackendName, 'agy')
  assert.equal(coordinator.failoverInfo, null)
})

test('parallel lane closes after five idle minutes, restarting its timer on use', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const coordinator = new TranslatorCoordinator()
  const busy = Promise.withResolvers()
  const active = coordinator.enqueue(() => busy.promise)
  let closed = 0
  const use = () => coordinator.enqueue(async (_, lane) => {
    lane.agy.close = async () => { closed++ }
    lane.agy.turns++
    lane.agy.usageTotals.inputTokens += 50
  }, { priority: 1 })
  await use()
  t.mock.timers.tick(240_000)
  await use()
  t.mock.timers.tick(60_000)
  assert.ok(coordinator.parallel)
  t.mock.timers.tick(240_000)
  assert.equal(coordinator.parallel, null)
  assert.equal(closed, 1)
  assert.equal(coordinator.getStatus().agy.turns, 2)
  assert.equal(coordinator.getStatus().agy.usage.inputTokens, 100)
  assert.equal(coordinator.main.agy.turns, 0)
  busy.resolve()
  await active
})

test('an individually cancelled input leaves the queue before the active input finishes', async () => {
  const coordinator = new TranslatorCoordinator()
  const busy = Promise.withResolvers()
  const active = coordinator.enqueue(() => busy.promise, { priority: 0 })
  const cancel = new AbortController()
  const aborted = coordinator.enqueue(() => assert.fail(), { priority: 0, signal: cancel.signal })
  const kept = coordinator.enqueue(() => 'kept', { priority: 0 })
  cancel.abort()
  assert.equal(coordinator.main.queue.length, 1)
  await assert.rejects(aborted, { errorCode: 'CANCELLED' })
  busy.resolve()
  await active
  assert.equal(await kept, 'kept')
})

test('failover resumes a streaming batch at undelivered IDs without replaying completed work', async () => {
  const calls = []
  const coordinator = new TranslatorCoordinator({}, {
    agyBackend: { async translateBatch(_, emit) {
      emit('0', '一')
      throw new Error('quota')
    } },
    geminiBackend: {
      isConfigured: () => true,
      async translateBatch({ blocks }) {
        calls.push(blocks)
        return { items: new Map([['1', '二']]) }
      },
    },
  })
  const items = []
  const blocks = [{ id: 'x', englishText: 'first' }, { id: 'y', englishText: 'second' }]
  await coordinator.translateBatch({ blocks }, undefined, item => items.push(item))
  assert.deepEqual(calls, [[{ id: '1', englishText: 'second' }]])
  assert.deepEqual(items, [{ id: 'x', zh: '一' }, { id: 'y', zh: '二' }])
})
