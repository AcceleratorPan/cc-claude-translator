import assert from 'node:assert/strict'
import test from 'node:test'
import { TranslatorCoordinator } from './daemon-core.mjs'

const waitForAbort = signal => new Promise((_, reject) => {
  signal.addEventListener('abort', () => reject(signal.reason), { once: true })
})

test('output cancellation preserves active and queued priority work', async () => {
  let finishInput
  let backendCancels = 0
  const coordinator = new TranslatorCoordinator({}, { agyBackend: { cancel: () => backendCancels++ } })
  const input = coordinator.enqueue(() => new Promise(resolve => { finishInput = resolve }), { priority: true })
  const output = coordinator.enqueue(() => assert.fail('cancelled output started'))
  const nextInput = coordinator.enqueue(() => 'queued input', { priority: true })
  coordinator.cancel('output')
  await assert.rejects(output, { errorCode: 'CANCELLED' })
  finishInput('active input')
  assert.deepEqual(await Promise.all([input, nextInput]), ['active input', 'queued input'])
  assert.equal(backendCancels, 0)

  const activeOutput = coordinator.enqueue(waitForAbort)
  coordinator.cancel('output')
  await assert.rejects(activeOutput, { errorCode: 'CANCELLED' })
  assert.equal(backendCancels, 1)
})

test('inputs run in order alongside a single uninterrupted output', async () => {
  const runs = []
  const deltas = []
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  const coordinator = new TranslatorCoordinator({}, {
    agyBackend: {
      cancel() { assert.fail('unexpected cancellation') },
      async translateOutput(req, onDelta) {
        runs.push('output')
        onDelta('partial')
        await pending
        onDelta('end')
        return { zh: 'complete' }
      },
    },
  })
  const conversation = coordinator.conversationFor({ conversationId: 'one' })
  const output = coordinator.translateOutput({ englishText: 'test', conversation }, undefined, delta => deltas.push(delta))
  const inputs = [1, 2, 3].map(i => coordinator.enqueue(async (signal, lane, other) => {
    assert.notEqual(other, conversation)
    assert.equal(other, conversation.parallel)
    runs.push(i)
    await Promise.resolve()
    runs.push(-i)
  }, { priority: true, conversation }))
  await Promise.all(inputs)
  assert.deepEqual(runs, ['output', 1, -1, 2, -2, 3, -3])
  finish()
  assert.equal((await output).zh, 'complete')
  assert.deepEqual(deltas, ['partial', 'end'])
})
