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

test('Gemini retains assistant context and intervening deltas without replaying translations', async () => {
  const api = new GeminiApiBackend()
  let sent
  api.callGenerate = async ({ contents }) => {
    sent = JSON.stringify(contents)
    return { text: '{"english":"Use the first option."}' }
  }
  await api.translateOutput({ englishText: 'Initial message' })
  const context = [{ role: 'user', text: 'Compare both options' }]
  const reply = 'Option A: patch. Option B: revert.'
  await api.translateOutput({ englishText: reply, context })
  assert.equal(api.history.length, 0)
  await api.translateInput({ text: '选第一个', context: [...context, { role: 'assistant', text: reply }] })
  assert.ok(sent.includes(reply) && sent.includes(context[0].text))
  assert.ok(!sent.includes('Use the first option.'))
})

test('a provider change seeds the destination with recent context in both directions', async () => {
  const { TranslatorCoordinator } = await import('../worker/lib/daemon-core.mjs')
  const agy = new AgyBackend()
  const api = new GeminiApiBackend({ geminiApiKey: 'mock' })
  const coordinator = new TranslatorCoordinator({}, { agyBackend: agy, geminiBackend: api })
  const conversation = coordinator.conversationFor({ conversationId: 's' })
  let quota = true
  let agyPrompt, apiPrompt
  agy.runTurn = async blocks => {
    agy.sessionId = 'active'
    if (!blocks) return {}
    if (quota) throw new Error('quota')
    agyPrompt = blocks[0].text
    return { rawText: 'Next step.' }
  }
  api.callGenerate = async ({ contents }) => {
    apiPrompt = JSON.stringify(contents)
    return { text: '{"english":"Compare A and B."}' }
  }
  await coordinator.prime({ conversation })
  await coordinator.translateInput({ conversation, text: '比较', context: [{ role: 'user', opening: true, text: 'Opening' }] })
  quota = false
  coordinator.retryAgyAt = 1
  await coordinator.translateInput({ conversation, text: '继续' })
  assert.ok(agyPrompt.startsWith(SESSION_PRIMER))
  assert.ok(agyPrompt.includes('Opening') && agyPrompt.includes('Compare A and B.'))
  quota = true
  await coordinator.translateInput({ conversation, text: '再比较一次' })
  assert.ok(apiPrompt.includes('Next step.'))
})

test('a cached compound model respects a matching explicit effort on rotation', async () => {
  const agyModel = 'gemini-4-hydrogen-medium'
  const agy = new AgyBackend({ agyModel, agyEffort: 'low' })
  const calls = []
  const client = { request: async method => calls.push(method) }
  const configOptions = [
    { id: 'model', currentValue: agyModel },
    { id: 'thought_level', currentValue: 'low' },
    { id: 'mode', currentValue: 'plan' },
  ]
  await agy.applySessionConfig(client, 'one', {
    models: { currentModelId: agyModel, availableModels: [{ modelId: agyModel }] }, configOptions,
  })
  await agy.applySessionConfig(client, 'two', { configOptions })
  assert.deepEqual(calls, [])
  assert.equal(agy.getStatus().effort, 'low')
})
