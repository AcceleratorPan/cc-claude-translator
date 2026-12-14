import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hashText as hookHashText } from '../../hooks/core/text-guard.ts'
import { hashText } from './text-guard.mjs'

test('worker and hook hash text identically', () => {
  for (const text of ['', 'Hello', '  A\r\nB  ', '简体、ＡＢＣ', '🙂𠀀']) {
    assert.equal(hashText(text), hookHashText(text), JSON.stringify(text))
  }
})
