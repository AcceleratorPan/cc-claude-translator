import assert from 'node:assert/strict'
import test from 'node:test'
import { AgyBackend } from '../worker/lib/agy-backend.mjs'

test('blank model leaves the ACP default untouched', async () => {
  const backend = new AgyBackend({ agyModel: '' })
  const calls = []
  await backend.applySessionConfig({ request: (...args) => calls.push(args) }, 's', {
    models: { currentModelId: 'gemini-default' },
    configOptions: [{ id: 'mode', currentValue: 'plan' }],
  })
  assert.deepEqual(calls, [])
  assert.equal(backend.getStatus().model, 'gemini-default')
})
