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
