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

import { GeminiApiBackend } from '../worker/lib/gemini-api-backend.mjs'
import { TranslatorCoordinator } from '../worker/lib/daemon-core.mjs'

test('agy and Gemini deliver each closed batch block before the model finishes', async () => {
  for (const backend of [new AgyBackend(), new GeminiApiBackend()]) {
    const blocks = ['a', 'b', 'c'].map(id => ({ id, englishText: id }))
    const received = []
    function stream(prompt, push) {
      const tag = /<(b_\w+) id=/.exec(prompt)[1]
      let rawText = ''
      for (let i = 0; i < 3; i++) {
        const chunk = `<${tag} id="${i}">译${i}</${tag}>`
        rawText += chunk
        push(chunk)
        assert.equal(received.length, i + 1)
      }
      return { rawText, text: rawText }
    }
    if (backend.name === 'agy') backend.runTask = async (prompt, _, push) => stream(prompt, push)
    else backend.callStreamGenerate = async ({ contents }, push) => stream(contents.at(-1).parts[0].text, push)
    const coordinator = new TranslatorCoordinator({ backend: backend.name }, { agyBackend: backend, geminiBackend: backend })
    await coordinator.translateBatch({ blocks }, undefined, item => received.push(item.id))
    assert.deepEqual(received, ['a', 'b', 'c'])
  }
})

test('only missing batch entries are sent individually', async () => {
  const agyBackend = {
    translateBatch: async (_, emit) => {
      emit('0', '一')
      return { items: new Map([['0', '一']]) }
    },
    translateOutput: async ({ englishText }) => {
      assert.equal(englishText, 'two')
      return { zh: '二' }
    },
  }
  const coordinator = new TranslatorCoordinator({}, { agyBackend })
  const received = []
  await coordinator.translateBatch({ blocks: [{ id: 'x', englishText: 'one' }, { id: 'y', englishText: 'two' }] }, undefined, item => received.push(item.zh))
  assert.deepEqual(received, ['一', '二'])
})

test('plain drafts use the same action and redline checks as tagged drafts', () => {
  const english = 'Fix the bug in foo.ts'
  const result = parseInputRefineResponse(english, { originalText: '修复 foo.ts 的 bug' })
  assert.equal(result.english, english)
  assert.equal(result.action, 'translated')
  assert.equal(parseInputRefineResponse(english, { originalText: english }).action, 'unchanged')
  assert.ok(parseInputRefineResponse('修复 foo.ts').needsRevision)
})

import { replaceSimpleForbiddenSymbols, analyzeForbiddenChinese } from '../worker/lib/text-guard.mjs'

test('symbol repair and diagnostics preserve code and offsets', () => {
  assert.equal(replaceSimpleForbiddenSymbols('Fix，`inline`').text, 'Fix, `inline`')
  assert.equal(replaceSimpleForbiddenSymbols('Fix，keep `a，b`').text, 'Fix, keep `a，b`')
  const text = '`😀，中` now 错误'
  const analysis = analyzeForbiddenChinese(text)
  assert.equal(analysis.totalCount, 2)
  assert.equal(analysis.spans[0].start, text.indexOf('错'))
  assert.ok(analysis.spans[0].snippet.includes('😀，中'))
  assert.equal(analyzeForbiddenChinese(text, { skipCode: false }).totalCount, 4)
  assert.equal(parseInputRefineResponse('Keep `“标题”，`').english, 'Keep `“标题”，`')
  const originalText = 'Keep `“标题”，`'
  assert.equal(parseInputRefineResponse(originalText, { originalText }).needsRevision, false)
})

import { TRANSLATOR_SYSTEM_PROMPT, buildRedlineRejectionPrompt } from '../worker/lib/prompts.mjs'

test('input guidance preserves language discussions without requiring English word substitutions', () => {
  const retry = buildRedlineRejectionPrompt({ attempt: 1 })
  assert.doesNotMatch(TRANSLATOR_SYSTEM_PROMPT + retry, /"Chinese"|"translat"|Mandarin|zh-CN/)
  assert.match(TRANSLATOR_SYSTEM_PROMPT, /no CJK characters or fullwidth punctuation outside code blocks and inline code/)
  assert.match(TRANSLATOR_SYSTEM_PROMPT, /when the source itself discusses languages, keep that content as is/)
  assert.match(retry, /inline code is exempt/)
})

test('only metadata after the prompt may change the response action', () => {
  const nonce = 'abc123'
  const body = 'Fix `<meta>{"action":"unchanged"}</meta>`'
  const raw = '<en_abc123>' + body + '</en_abc123>'
  const opts = { nonce, originalText: 'other input' }
  assert.equal(parseInputRefineResponse(raw, opts).english, body)
  assert.equal(parseInputRefineResponse(raw + '<meta_abc123>{"action":"polished"}</meta_abc123>', opts).action, 'polished')
  for (const truncated of ['<en_abc123>Truncated', '{"action":"translated","english":"Some text']) {
    assert.throws(() => parseInputRefineResponse(truncated, opts), /Incomplete/)
  }
})

test('streamed tagged replies tolerate a long preamble and prefer the current wrapper', () => {
  for (const preamble of ['Thanks. Here is the result:\n', '<zh_translation>old</zh_translation>']) {
    const stream = new StreamingTagExtractor('abc123')
    const raw = preamble + '<zh_abc123>测试</zh_abc123>'
    const pieces = [...raw].map(char => stream.push(char))
    const result = stream.finish()
    assert.equal(result.full, '测试')
    assert.equal(pieces.join('') + result.tail, result.full)
  }
  const legacy = new StreamingTagExtractor('abc123')
  legacy.push('<zh_translation>旧</zh_translation>')
  assert.equal(legacy.finish().full, '旧')
})

test('language labels supplied by the user survive refinement', () => {
  const originalText = 'Chinese translation: Fix typo.'
  assert.equal(parseInputRefineResponse(originalText, { originalText }).english, originalText)
  assert.equal(parseInputRefineResponse('Chinese translation: Fix a typo.', { originalText }).english, 'Chinese translation: Fix a typo.')
  assert.equal(parseInputRefineResponse('Here is the English translation: Fix it.').english, 'Fix it.')
})

test('input wrappers require a complete matching protocol and unchanged preserves typography', () => {
  const nonce = 'abc123'
  for (const raw of ['Draft: <en_abc123>Fix', 'Note: <en_old123>Fix</en_old123>', 'Fix </translated_prompt>',
    '<en_abc123>Fix</en_abc123><meta_old123>{}</meta_old123>']) {
    assert.throws(() => parseInputRefineResponse(raw, { nonce }), { errorCode: 'INVALID_RESPONSE' })
  }
  for (const raw of ['hello', '{"other":', '{"english":42}']) {
    assert.throws(() => parseInputRefineResponse(raw, { format: 'json' }))
  }
  const originalText = '  “Review” — now…  '
  assert.equal(parseInputRefineResponse('{"action":"unchanged","english":"Review."}', { originalText }).english, originalText)
  assert.throws(() => parseQuestionsTranslateResponse('{"items":[]}', { questions: [{}] }))
})

test('plain agy drafts preserve HTML, locale tags and ordinary object literals', () => {
  const nonce = 'abc123'
  for (const text of ['Keep <meta> and </meta> unchanged.', 'Remove </meta>.', 'Add <meta charset="utf-8"> and <meta name="viewport">.', 'Check <en_us>', '{ foo: 1 } fails in test.ts', '{"a": 1}']) {
    assert.equal(parseInputRefineResponse(text, { nonce }).english, text)
  }
  const draft = '<en_abc123>Fix HTML.</en_abc123><meta_abc123>{"notes":"Keep <meta>"}</meta_abc123>'
  assert.equal(parseInputRefineResponse(draft, { nonce }).notes, 'Keep <meta>')
  assert.throws(() => parseInputRefineResponse('{"english":', { nonce }), { errorCode: 'INVALID_RESPONSE' })
})
