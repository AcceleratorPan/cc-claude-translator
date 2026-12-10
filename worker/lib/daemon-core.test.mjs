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

test('input preempts a streaming output at most twice and the stream resets on retry', async () => {
  const runs = []
  const deltas = []
  let finishThird
  const third = new Promise(resolve => { finishThird = resolve })
  const coordinator = new TranslatorCoordinator({}, {
    agyBackend: {
      cancel() { runs.push('cancel') },
      async translateOutput({ signal }, onDelta) {
        runs.push('output')
        onDelta('partial')
        if (runs.filter(run => run === 'output').length === 3) {
          await third
          return { zh: 'complete' }
        }
        return waitForAbort(signal)
      },
      async translateInput() {
        runs.push('input')
        return { english: 'translated' }
      },
    },
  })

  const output = coordinator.translateOutput({ englishText: 'test' }, undefined, delta => deltas.push(delta))
  await coordinator.translateInput({ text: '第一次' })
  await coordinator.translateInput({ text: '第二次' })
  const queuedInput = coordinator.translateInput({ text: '第三次' })
  assert.deepEqual(runs, ['output', 'cancel', 'input', 'output', 'cancel', 'input', 'output'])
  finishThird()
  assert.equal((await output).zh, 'complete')
  assert.equal((await queuedInput).english, 'translated')
  assert.deepEqual(deltas, ['partial', null, 'partial', null, 'partial'])
})
