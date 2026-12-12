import assert from 'node:assert/strict'
import test from 'node:test'
import './load-hooks.mjs'
import * as worker from '../worker/lib/cjk-guard.mjs'
const hook = await import('../hooks/core/cjk.ts')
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
      assert.equal(!!side.findForbiddenChinese(text).length, restricted, text)
      assert.equal(!!side.findForbiddenChinese(text, 8, { skipCode: false }).length, side.containsForbiddenChinese(text))
    }
  }
  assert.equal(assertZeroChineseOrThrow('Keep `"标题"` as is'), 'Keep `"标题"` as is')
})
