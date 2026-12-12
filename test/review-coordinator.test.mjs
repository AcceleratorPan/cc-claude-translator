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
