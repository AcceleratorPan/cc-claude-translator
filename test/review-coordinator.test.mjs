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
