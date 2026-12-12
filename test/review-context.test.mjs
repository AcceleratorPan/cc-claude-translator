import test from 'node:test'
import assert from 'node:assert/strict'
import { AgyBackend } from '../worker/lib/agy-backend.mjs'
import { ConversationContext } from '../worker/lib/conversation.mjs'
import { SESSION_PRIMER } from '../worker/lib/prompts.mjs'

test('rotation closes the old agy session and seeds the next prompt', async () => {
  const agy = new AgyBackend()
  agy.conversation.delivered([])
  agy.conversation.account('x'.repeat(61_000), '', null)
  assert.equal(agy.conversation.rotate, true)
  const calls = []
  agy.closeSession = async () => calls.push('close')
  agy.runTurn = async ([{ text }]) => calls.push(text)
  await agy.runTask('task', {})
  assert.equal(calls[0], 'close')
  assert.ok(calls[1].startsWith(SESSION_PRIMER))
  const custom = new ConversationContext('s', { rotateInputTokens: 2 })
  custom.account('', '', { inputTokens: 3 })
  assert.ok(custom.rotate)
})

import { GeminiApiBackend } from '../worker/lib/gemini-api-backend.mjs'

test('Gemini keeps large outputs out of history and resets short-task history as a unit', async () => {
  const gemini = new GeminiApiBackend()
  let size
  gemini.callGenerate = async ({ contents }) => {
    size = JSON.stringify(contents).length
    return { text: '译'.repeat(10_000) }
  }
  for (let i = 0; i < 10; i++) await gemini.translateOutput({ englishText: 'x'.repeat(10_000) + i })
  assert.ok(size < 25_000)
  assert.equal(gemini.history.length, 0)
  assert.ok(gemini.conversation.ring.length)
  gemini.callGenerate = async () => ({ text: JSON.stringify({ english: 'y'.repeat(2000) }) })
  for (let i = 0; i < 4; i++) await gemini.translateInput({ text: 'x'.repeat(2000) })
  assert.equal(gemini.history.length, 8)
  assert.ok(gemini.history.every(entry => entry.parts[0].text.length === 1500))
  await gemini.translateInput({ text: 'x'.repeat(2000) })
  assert.equal(gemini.history.length, 0)
  assert.equal(gemini.seed, null)
})

test('Gemini request and stream honor the thinking budget including the Pro exception', async () => {
  const configs = []
  for (const [geminiModel, geminiThinkingBudget] of [[undefined], ['gemini-2.5-pro'], ['gemini-2.5-pro', 256]]) {
    const gemini = new GeminiApiBackend({
      geminiApiKey: 'mock', geminiModel, geminiThinkingBudget,
      async fetchImpl(_, { body }) {
        configs.push(JSON.parse(body).generationConfig.thinkingConfig?.thinkingBudget)
        return new Response('{}')
      },
    })
    await gemini.callGenerate({ contents: [] })
    await gemini.callStreamGenerate({ contents: [] })
  }
  assert.deepEqual(configs, [0, 0, undefined, undefined, 256, 256])
})

test('Gemini rejects insecure remote URLs before transmitting the API key', async () => {
  for (const geminiBaseUrl of ['http://remote.test', 'http://localhost.example', 'not a URL']) {
    const gemini = new GeminiApiBackend({ geminiBaseUrl, geminiApiKey: 'key', fetchImpl: () => assert.fail() })
    assert.equal(gemini.isConfigured(), false)
    assert.match(gemini.getStatus().lastError, /HTTPS/)
    await assert.rejects(gemini.callGenerate({ contents: [] }), /HTTPS/)
  }
  for (const geminiBaseUrl of ['https://remote.test', 'http://localhost:8080', 'http://127.0.0.1']) {
    assert.ok(new GeminiApiBackend({ geminiBaseUrl, geminiApiKey: 'key' }).isConfigured())
  }
})

test('agy reuses option IDs and skips matching settings on rotated sessions', async () => {
  const agyModel = 'gemini-2.5-flash'
  const agy = new AgyBackend({ agyModel, agyEffort: 'low' })
  const calls = []
  const client = { request: async (_, { configId }) => calls.push(configId) }
  const mode = { id: 'mode', currentValue: 'plan' }
  await agy.applySessionConfig(client, 'one', { configOptions: [
    { id: 'm', category: 'model' }, { id: 'e', category: 'thought_level' }, mode,
  ] })
  assert.deepEqual(calls, ['m', 'e'])
  await agy.applySessionConfig(client, 'two', { configOptions: [
    { id: 'm', currentValue: agyModel }, { id: 'e', currentValue: 'low' }, mode,
  ] })
  assert.deepEqual(calls, ['m', 'e'])
  const blank = new AgyBackend({ agyModel: '' })
  await blank.applySessionConfig(client, 'three', { models: { currentModelId: agyModel }, configOptions: [mode] })
  assert.equal(blank.getStatus().model, agyModel)
  assert.deepEqual(calls, ['m', 'e'])
})
