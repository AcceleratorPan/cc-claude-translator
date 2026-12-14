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
    agyBackend: { turns: 0, async translateInput() { this.turns++; throw Object.assign(new Error('quota'), { httpStatus: 429 }) } },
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
      if (text !== 'recover') throw Object.assign(new Error('quota'), { httpStatus: 429 })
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
  const active = coordinator.enqueue(() => busy.promise, { method: 'translateOutput' })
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
      throw Object.assign(new Error('quota'), { httpStatus: 429 })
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

test('Gemini-only startup ignores stale agy settings', async () => {
  const config = { backend: 'gemini-api', agyModel: 'invalid' }
  const api = new TranslatorCoordinator(config)
  assert.equal(api.getStatus().agy, null)
  await api.close()
  assert.throws(() => new TranslatorCoordinator({ ...config, backend: 'agy' }))
})

test('input joins a running warmup and output cancellation stops questions', async () => {
  const ready = Promise.withResolvers()
  const calls = []
  const coordinator = new TranslatorCoordinator({}, { agyBackend: {
    prime() { calls.push('warm'); return ready.promise },
    translateInput() { calls.push('input'); return {} },
    translateQuestions({ signal }) { return new Promise(resolve => signal.addEventListener('abort', () => resolve({}))) },
    cancel() {},
  } })
  const warm = coordinator.prime({})
  const input = coordinator.translateInput({})
  assert.equal(coordinator.parallel, null)
  coordinator.cancel('output')
  ready.resolve({})
  await Promise.all([warm, input])
  assert.deepEqual(calls, ['warm', 'input'])
  const question = coordinator.translateQuestions({})
  coordinator.cancel('output')
  await assert.rejects(question, { errorCode: 'CANCELLED' })
})

test('no-key cooldown blocks repeated agy calls and warmup cannot announce recovery', async () => {
  let calls = 0
  const events = []
  const coordinator = new TranslatorCoordinator({}, {
    agyBackend: { translateInput() {
      if (++calls === 1) throw Object.assign(new Error('SECRET'), { httpStatus: 429 })
      return {}
    } },
    geminiBackend: { isConfigured: () => false },
    onEvent: event => events.push(event),
  })
  const expected = { errorCode: 'QUOTA_EXHAUSTED_NO_FALLBACK' }
  await assert.rejects(coordinator.translateInput({}), expected)
  await assert.rejects(coordinator.translateInput({}), expected)
  coordinator.retryAgyAt = 1
  await assert.rejects(coordinator.prime({}), expected)
  assert.equal(calls, 1)
  assert.deepEqual(events, [])
  await coordinator.translateInput({})
  assert.equal(calls, 2)
  assert.equal(events[0].type, 'recovered')
})

test('batch repair has at most one request and never replays delivered items', async () => {
  const blocks = Array.from({ length: 20 }, (_, i) => ({ id: 'b' + i, englishText: 'block ' + i }))
  for (const missing of [20, 3]) {
    const sizes = []
    const coordinator = new TranslatorCoordinator({}, { agyBackend: {
      translateBatch({ blocks }) {
        sizes.push(blocks.length)
        return { items: new Map(blocks.slice(missing).map(block => [block.id, '译文'])) }
      },
    } })
    const delivered = []
    await assert.rejects(coordinator.translateBatch({ blocks }, undefined, item => delivered.push(item)), { errorCode: 'INVALID_RESPONSE' })
    assert.deepEqual(sizes, missing === 20 ? [20] : [20, 3])
    assert.equal(delivered.length, 20 - missing)
  }
})

test('ACP and Gemini timeouts map to 504 while Gemini cancellation leaves lastError alone', async t => {
  const timeout = { httpStatus: 504, errorCode: 'TRANSLATION_TIMEOUT' }
  const agy = new TranslatorCoordinator()
  agy.main.agy.ensureSession = async () => {
    throw Object.assign(new Error('ACP timeout'), { code: 'ACP_TIMEOUT' })
  }
  await assert.rejects(agy.translateInput({ text: '继续' }), timeout)

  t.mock.timers.enable({ apis: ['setTimeout'] })
  const coordinator = new TranslatorCoordinator({ backend: 'gemini-api', geminiApiKey: 'mock' })
  const api = coordinator.main.gemini
  for (const cancel of [true, false]) {
    const started = Promise.withResolvers()
    api.fetchImpl = (_, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason))
      started.resolve()
    })
    const pending = coordinator.translateInput({ text: '继续' })
    await started.promise
    if (cancel) api.cancel()
    else t.mock.timers.tick(60_000)
    await assert.rejects(pending, cancel ? { httpStatus: 499, errorCode: 'CANCELLED' } : timeout)
    if (cancel) assert.equal(api.lastError, null)
  }
})
