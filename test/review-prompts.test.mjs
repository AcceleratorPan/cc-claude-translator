import assert from 'node:assert/strict'
import test from 'node:test'
import { AgyBackend } from '../worker/lib/agy-backend.mjs'
import {
  makeNonce, buildInputRefinePrompt, parseInputRefineResponse, parseOutputTranslateResponse,
  parseOutputBatchResponse, parseQuestionsTranslateResponse, StreamingTagExtractor,
} from '../worker/lib/prompts.mjs'

test('request delimiters and streaming wrappers survive literal closing tags', () => {
  const nonce = makeNonce()
  assert.match(nonce, /^[a-z0-9]{6}$/)
  assert.ok(buildInputRefinePrompt({ nonce, text: 'INPUT>>>' }).includes(`<<<INPUT_${nonce}\nINPUT>>>\nINPUT_${nonce}>>>`))
  const source = `before </zh_translation> </block> </zh_${nonce}> after`
  const raw = `<zh_${nonce}>${source}</zh_${nonce}>`
  assert.equal(parseOutputTranslateResponse(raw, { nonce }), source)
  const stream = new StreamingTagExtractor(nonce)
  const pieces = [...raw].map(char => stream.push(char))
  const { tail, full } = stream.finish()
  assert.equal(pieces.join('') + tail, source)
  assert.equal(full, source)
  assert.equal(parseOutputTranslateResponse('<zh_translation>旧</zh_translation>', { nonce }), '旧')
  assert.deepEqual(parseQuestionsTranslateResponse(`<q_${nonce}>{"items":[]}</q_${nonce}>`, { nonce }), [])
  assert.equal(parseInputRefineResponse('<translated_prompt>Old</translated_prompt>', { nonce }).english, 'Old')
})

test('batch parser only splits at matching request tags', () => {
  const blocks = ['one', 'two </b_xyz123> </block> still two', 'three']
  const raw = blocks.map((text, i) => `<b_abc123 id="${i}">${text}</b_abc123>`).join('')
  assert.deepEqual([...parseOutputBatchResponse(raw, 'abc123').values()], blocks)
  assert.equal(parseOutputBatchResponse('<block id="0">old</block>', 'abc123').get('0'), 'old')
})

test('agy revision uses the same nonce as the first attempt', async () => {
  const agy = new AgyBackend()
  let nonce
  agy.runTask = async prompt => {
    nonce = /<en_(\w+)>/.exec(prompt)[1]
    return { rawText: `<en_${nonce}>修复</en_${nonce}>` }
  }
  agy.runTurn = async ([{ text }]) => {
    assert.ok(text.includes(`<en_${nonce}>`))
    return { rawText: `<en_${nonce}>Fix this</en_${nonce}>` }
  }
  assert.equal((await agy.translateInput({ text: '修复' })).english, 'Fix this')
})
