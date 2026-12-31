import assert from 'node:assert/strict'
import test from 'node:test'
import './load-hooks.mjs'
import * as worker from '../worker/lib/text-guard.mjs'
const hook = await import('../hooks/core/text-guard.ts')
const { assertZeroChineseOrThrow } = await import('../hooks/core/engine.ts')

test('hook and daemon mask the same code and check the same prose and paths', () => {
  assert.equal(hook.FORBIDDEN_CHINESE_RE.source, worker.FORBIDDEN_CHINESE_RE.source)
  const cases = [
    ['fix src/translations/en.json', false],
    ['mention Chinese users', false],
    ['修复 bug', true],
    ['open docs/说明.md', true],
    ['Fix login，timeout', true],
    ['use `const s = "你好"`', false],
    ['check `中`', false],
    ['```js\n// 注释\n```\nok', false],
    ['~~~js\n// 注释\n~~~\nok', false],
    ['Use `甲`\n~~~js\n// `嵌套`\n~~~\nthen `乙`', false],
    ['```ts\n// `片段`\n```\n中文 outside `代码`', true],
    ['```\n中文', true],
    ['Fix，keep `a，b`', true],
    ['Keep `"标题"` as is', false],
    ['````js\n中文\n```', true],
    ['~~~~js\n中文\n~~~', true],
    ['```ABC```\n中文\n```', true],
    ['``unclosed then `中`', false],
    ['``字`', true],
    ['``a`中``', false],
  ]
  for (const [text, restricted] of cases) {
    assert.equal(hook.maskCodeForGuard(text), worker.maskCodeForGuard(text))
    for (const side of [hook, worker]) {
      assert.equal(side.maskCodeForGuard(text).length, text.length)
      assert.equal(side.restrictedInput(text), restricted, text)
    }
    assert.equal(worker.analyzeForbiddenChinese(text).totalCount > 0, restricted, text)
    assert.equal(worker.analyzeForbiddenChinese(text, { skipCode: false }).totalCount > 0, hook.containsForbiddenChinese(text))
  }
  assert.equal(assertZeroChineseOrThrow('Keep `"标题"` as is'), 'Keep `"标题"` as is')
})

test('only original code exempts restricted characters and long diagnostics are bounded', async () => {
  const { parseInputRefineResponse } = await import('../worker/lib/prompts.mjs')
  for (const draft of ['Use `docs/说明.md`', 'Use ｀docs/说明.md｀', 'Use `说明`']) {
    assert.ok(parseInputRefineResponse(draft, { originalText: 'Use docs/说明.md' }).needsRevision)
  }
  for (const code of ['`说明`', '~~~js\n// 注释\n~~~']) {
    assert.ok(!parseInputRefineResponse('Keep\n' + code, { originalText: '保留\n' + code }).needsRevision)
  }
  const analysis = worker.analyzeForbiddenChinese('字'.repeat(2000))
  assert.ok(analysis.spans[0].snippet.length < 120)
  assert.match(analysis.spans[0].snippet, /2000/)
})
