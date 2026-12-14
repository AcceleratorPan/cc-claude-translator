import { expect, test } from 'claude-code/testing'
import {
  containsForbiddenChinese,
  extractUserRejectionFeedback,
  findForbiddenChinese,
  hashText,
  isLocalNonPromptCommand,
  normalizeEnglishAsciiTypography,
  parseRawPrefix,
} from './text-guard'

test('strict zero-Chinese guard catches Han, CJK Ext-B, fullwidth symbols, and CJK punctuation', () => {
  expect(containsForbiddenChinese('Refactor hooks/core/translator.ts cleanly.')).toBe(false)
  expect(containsForbiddenChinese('检查一下 auth.ts')).toBe(true)
  expect(containsForbiddenChinese('Fix login，timeout')).toBe(true)
  expect(containsForbiddenChinese('Check (auth）')).toBe(true)
  expect(containsForbiddenChinese('Check 【tag】')).toBe(true)
  expect(containsForbiddenChinese('Check 《doc》')).toBe(true)
  expect(containsForbiddenChinese('Check ＡＢＣ')).toBe(true)
  expect(containsForbiddenChinese('Check\u3000space')).toBe(true)
  expect(containsForbiddenChinese('ExtB \u{20000}')).toBe(true)
  expect(findForbiddenChinese('a，b。c').map(m => m.codePoint)).toEqual(['U+FF0C', 'U+3002'])
  for (const text of ['かな', 'カナ', '한글']) expect(containsForbiddenChinese(text)).toBe(true)
})

test('parseRawPrefix and normalizeEnglishAsciiTypography behave deterministically', () => {
  expect(parseRawPrefix('::raw Check auth.ts')).toEqual({ isRaw: true, body: 'Check auth.ts' })
  expect(parseRawPrefix('!raw Check auth.ts')).toEqual({ isRaw: true, body: 'Check auth.ts' })
  expect(parseRawPrefix('!raw\nLine 1\nLine 2')).toEqual({ isRaw: true, body: 'Line 1\nLine 2' })
  expect(parseRawPrefix('Normal prompt')).toEqual({ isRaw: false, body: 'Normal prompt' })
  expect(normalizeEnglishAsciiTypography('Don’t use “old” — use new…')).toBe('Don\'t use "old"  -  use new...')
  expect(hashText('hello\r\nworld ')).toBe(hashText('hello\nworld'))
})

test('local non-prompt commands and user rejection templates are accurately classified', () => {
  expect(isLocalNonPromptCommand('tr')).toBe(false)
  expect(isLocalNonPromptCommand('model')).toBe(true)
  expect(isLocalNonPromptCommand('plan')).toBe(false)
  expect(isLocalNonPromptCommand('review')).toBe(false)

  // Must match Claude Code user-rejection feedback containing Chinese
  const rej = extractUserRejectionFeedback(
    "The user doesn't want to proceed with this tool use. The user provided the following reason: 不要改这个文件，先加测试",
  )
  expect(rej).toEqual({
    prefix: "The user doesn't want to proceed with this tool use. The user provided the following reason: ",
    feedback: '不要改这个文件，先加测试',
  })

  // Must NEVER match normal code/file contents containing Chinese comments
  expect(extractUserRejectionFeedback('// 中文注释\nexport const title = "提交订单"')).toBeNull()
})
