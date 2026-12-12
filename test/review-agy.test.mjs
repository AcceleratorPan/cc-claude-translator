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

test('a failed session configuration closes the new session before any prompt', async () => {
  const backend = new AgyBackend()
  const calls = []
  backend.ensureSandboxDir = () => '/mock'
  backend.canCloseSession = true
  backend.ensureClient = async () => backend.client = {
    async request(method) {
      calls.push(method)
      if (method === 'session/new') return { sessionId: 'new' }
      if (method !== 'session/close') throw Object.assign(new Error(), { httpStatus: 429 })
    },
  }
  await assert.rejects(backend.ensureSession())
  assert.deepEqual(calls, ['session/new', 'session/set_config_option', 'session/close'])
})

test('mode quota stops fallback and errors exclude provider diagnostics', async () => {
  const { classifyError } = await import('../worker/lib/errors.mjs')
  const calls = []
  const error = Object.assign(new Error('SECRET'), { rpcError: { code: 429, message: 'SECRET' } })
  const backend = new AgyBackend({ agyModel: '' })
  await assert.rejects(backend.applySessionConfig({ request(method) { calls.push(method); throw error } }, 's', {}))
  assert.deepEqual(calls, ['session/set_config_option'])
  assert.doesNotMatch(classifyError(error, 'SECRET').message, /SECRET/)
  assert.equal(classifyError(new Error('invalid draft quota 429')).kind, 'other')
})

test('a late prompt RPC rejection after a tool cancellation stays handled', async () => {
  const backend = new AgyBackend()
  const prompt = Promise.withResolvers()
  backend.ensureSession = async () => ({
    client: { request() { queueMicrotask(() => backend.stopForTool()); return prompt.promise } },
    sessionId: 'test',
  })
  await assert.rejects(backend.runTurn([{ type: 'text', text: 'sample' }]), /tool call/)
  prompt.reject(new Error('late RPC error'))
  await new Promise(resolve => setImmediate(resolve))
})
