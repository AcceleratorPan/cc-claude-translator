import test from 'node:test'
import assert from 'node:assert/strict'
import { AgyBackend } from '../worker/lib/agy-backend.mjs'
import { ConversationContext } from '../worker/lib/conversation.mjs'
import { hashText } from '../worker/lib/text-guard.mjs'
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

test('Gemini bounds the context and never replays unconfirmed drafts', async () => {
  const api = new GeminiApiBackend()
  const conversation = new ConversationContext('test')
  let sent
  api.callGenerate = async ({ contents }) => {
    sent = contents
    return { text: '{"english":"Canceled draft"}' }
  }
  const context = Array.from({ length: 10 }, (_, i) => ({ role: 'assistant', text: 'x'.repeat(1500) + i }))
  await api.translateInput({ conversation, context, text: '旧稿' })
  await api.translateInput({ conversation, context, text: '重来' })
  assert.equal(sent.length, 2)
  assert.ok(sent[0].parts[0].text.length <= 12_000)
  assert.doesNotMatch(JSON.stringify(sent), /Canceled draft|旧稿/)
  assert.equal(conversation.fed.size, 0)
})

test('Gemini request and stream use model defaults for Flash-Lite and its official legacy alias', async () => {
  const configs = []
  const cases = [[undefined], ['gemini-2.5-flash'], ['gemini-2.5-pro'], ['gemini-2.5-pro', 256]]
  for (const [geminiModel, geminiThinkingBudget] of cases) {
    const gemini = new GeminiApiBackend({
      geminiApiKey: 'mock', geminiModel, geminiThinkingBudget,
      async fetchImpl(_, { body }) {
        const { temperature, thinkingConfig } = JSON.parse(body).generationConfig
        configs.push([temperature, thinkingConfig?.thinkingBudget])
        const reply = '{"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"OK"}]}}]}'
        return new Response(_.includes('streamGenerateContent') ? 'data: ' + reply : reply)
      },
    })
    await gemini.callGenerate({ contents: [] })
    await gemini.callStreamGenerate({ contents: [] })
  }
  assert.deepEqual(configs, [
    [undefined, undefined], [undefined, undefined],
    [undefined, undefined], [undefined, undefined],
    [0.1, undefined], [0.2, undefined],
    [0.1, 256], [0.2, 256],
  ])
})

test('agy reuses option IDs and skips matching settings on rotated sessions', async () => {
  const agyModel = 'gemini-2.5-flash'
  const agy = new AgyBackend({ agyModel })
  const calls = []
  const client = { request: async (_, { configId }) => calls.push(configId) }
  const mode = { id: 'mode', currentValue: 'plan' }
  await agy.applySessionConfig(client, 'one', { configOptions: [
    { id: 'm', category: 'model' }, { id: 'e', category: 'thought_level' }, mode,
  ] })
  assert.deepEqual(calls, ['m'])
  await agy.applySessionConfig(client, 'two', { configOptions: [
    { id: 'm', currentValue: agyModel }, { id: 'e', currentValue: 'low' }, mode,
  ] })
  assert.deepEqual(calls, ['m'])
  const blank = new AgyBackend({ agyModel: '' })
  await blank.applySessionConfig(client, 'three', { models: { currentModelId: agyModel }, configOptions: [mode] })
  assert.equal(blank.getStatus().model, agyModel)
  assert.deepEqual(calls, ['m'])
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
    if (quota) throw Object.assign(new Error('quota'), { httpStatus: 429 })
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
  await coordinator.translateInput({ conversation, text: '继续', context: [{ role: 'user', text: 'Compare A and B.' }] })
  assert.ok(agyPrompt.startsWith(SESSION_PRIMER))
  assert.ok(agyPrompt.includes('Opening') && agyPrompt.includes('Compare A and B.'))
  quota = true
  await coordinator.translateInput({ conversation, text: '再比较一次', context: [{ role: 'user', text: 'Next step.' }] })
  assert.ok(apiPrompt.includes('Next step.'))
})

test('a cached compound model keeps the matching model effort on rotation', async () => {
  const agyModel = 'gemini-4-hydrogen-medium'
  const agy = new AgyBackend({ agyModel })
  const calls = []
  const client = { request: async method => calls.push(method) }
  const configOptions = [
    { id: 'model', currentValue: agyModel },
    { id: 'thought_level', currentValue: 'medium' },
    { id: 'mode', currentValue: 'plan' },
  ]
  await agy.applySessionConfig(client, 'one', {
    models: { currentModelId: agyModel, availableModels: [{ modelId: agyModel }] }, configOptions,
  })
  await agy.applySessionConfig(client, 'two', { configOptions })
  assert.deepEqual(calls, [])
  assert.equal(agy.getStatus().effort, 'medium')
})

test('same text keeps both roles and ephemeral feedback cannot seed the main ring', async () => {
  const agy = new AgyBackend()
  const context = ['user', 'assistant'].map(role => ({ role, text: 'same' }))
  const sent = []
  agy.runTurn = async ([block]) => { sent.push(block.text); agy.sessionId = 's'; return { rawText: 'Draft' } }
  await agy.translateInput({ text: 'current', context })
  assert.equal(agy.conversation.ring.length, 2)
  await agy.translateInput({ text: 'child', context: [{ role: 'user', text: 'child note' }], ephemeral: true })
  assert.ok(!sent[1].includes(SESSION_PRIMER))
  assert.doesNotMatch(sent[1], /child note|\[user\]: same/)
  assert.equal(agy.conversation.ring.length, 2)
  agy.conversation.sessionChars = 59_999
  let closed = 0
  agy.closeSession = async () => { closed++ }
  await agy.translateInput({ text: 'current', context })
  assert.equal(closed, 1)
})

test('merged assistant rows replace their blocks in snapshots and only skip fully delivered deltas', () => {
  const conversation = new ConversationContext('s')
  const parts = ['First part', 'Second part']
  const row = { role: 'assistant', text: parts.join('\n'), blockIds: parts.map(hashText) }
  const merged = 'a:' + hashText(row.text)
  const observe = () => conversation.prepare(conversation.observe([row], undefined, 'agy'), {})
  conversation.delivered([])
  const other = conversation.deliveredText('assistant', 'Other reply')
  conversation.deliveredText('assistant', parts[0])
  assert.match(observe().delta, /Second part/)
  conversation.deliveredText('assistant', parts[1])
  assert.equal(observe().delta, '')
  assert.deepEqual(conversation.fedSnapshot(), [other, merged])
  assert.deepEqual(conversation.ring.map(entry => entry.id), [other, merged])
  assert.equal(conversation.apiContext({}).split('Second part').length, 2)
  const fork = new ConversationContext('fork')
  fork.delivered(conversation.fedSnapshot())
  assert.equal(fork.prepare(fork.observe([row], undefined, 'agy'), {}).delta, '')
  conversation.resetWindow()
  assert.equal(observe().seed.split('Second part').length, 2)
})

test('empty history finishes seeding without a wrapper and the next row is a delta', async () => {
  const agy = new AgyBackend()
  agy.runTurn = async ([block]) => { agy.sessionId = 'live'; return block.text }
  assert.equal(await agy.runTask('first', {}), SESSION_PRIMER + '\n\nfirst')
  assert.equal(agy.conversation.seeded, true)
  assert.match(await agy.runTask('next', { context: [{ role: 'user', text: 'Confirmed' }] }), /^<context kind="delta">/)
})

test('ephemeral turns prime a live session once without consuming the main seed', async () => {
  const agy = new AgyBackend()
  const child = { ephemeral: true }
  agy.runTurn = async () => { agy.sessionId = 'live'; throw new Error('failed') }
  await assert.rejects(agy.runTask('child', child), /failed/)
  agy.runTurn = async ([block]) => { agy.sessionId = 'live'; return block.text }
  assert.equal(await agy.runTask('child', child), SESSION_PRIMER + '\n\nchild')
  assert.equal(await agy.runTask('child', child), 'child')
  assert.equal(agy.conversation.seeded, false)
  const main = await agy.runTask('main', { context: [{ role: 'user', text: 'Opening' }] })
  assert.match(main, /^<context kind="seed">\n\[user\]: Opening/)
  await agy.closeSession()
  assert.equal(agy.primedSessionId, null)
  assert.equal(await agy.runTask('child', child), SESSION_PRIMER + '\n\nchild')
  await agy.closeClientOnly()
  assert.equal(agy.primedSessionId, null)
})
