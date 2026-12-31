import assert from 'node:assert/strict'
import test from 'node:test'
import {
  analyzeForbiddenChinese,
  containsForbiddenChinese,
  formatForbiddenDiagnostics,
  normalizeEnglishAsciiTypography,
  replaceSimpleForbiddenSymbols,
} from './text-guard.mjs'
import {
  buildInputRefinePrompt,
  buildOutputBatchPrompt,
  buildRedlineRejectionPrompt,
  MAX_REDLINE_RETRIES,
  parseInputRefineResponse,
  parseOutputBatchResponse,
  parseOutputTranslateResponse,
  parseQuestionsTranslateResponse,
  StreamingTagExtractor,
} from './prompts.mjs'

test('cjk-guard catches Han, supplementary CJK Ext-B, fullwidth symbols, CJK punctuation, and Bopomofo', () => {
  assert.equal(containsForbiddenChinese('Investigate auth.ts and fix the timeout.'), false)
  assert.equal(containsForbiddenChinese('Fix login timeout'), false)

  // Han characters
  assert.equal(containsForbiddenChinese('Fix 登录 bug'), true)
  // Supplementary plane CJK Ext-B (U+20000)
  assert.equal(containsForbiddenChinese('test \u{20000} char'), true)
  // Fullwidth punctuation, CJK symbols, small form variants, enclosed ideographic, & Bopomofo
  for (const bad of ['a，b', 'a。b', 'a（b）', 'a！', 'a？', 'a：b', 'a；b', '【tag】', '《book》', 'ＡＢＣ', 'a\u3000b', 'ㄅㄆ', 'a﹐b', '🈲']) {
    assert.equal(containsForbiddenChinese(bad), true, `expected forbidden: ${bad}`)
  }

  assert.deepEqual(analyzeForbiddenChinese('a，b。c').matches.map(m => m.codePoint), ['U+FF0C', 'U+3002'])
  const found = analyzeForbiddenChinese('hello，世界！').matches
  assert.equal(found.length, 4)
  assert.equal(found[0].codePoint, 'U+FF0C')
  assert.equal(found[0].asciiHint, ',')
  assert.match(found[0].snippet, />>>，<<</)
})

test('analyzeForbiddenChinese and buildRedlineRejectionPrompt pinpoint offending characters, codepoints, hints, and draft', () => {
  assert.equal(MAX_REDLINE_RETRIES, 2)
  const draft = 'Fix the 登录 bug，please check【设置】.'
  const analysis = analyzeForbiddenChinese(draft)
  assert.equal(analysis.totalCount, 7)
  assert.equal(analysis.spans.length, 3)
  assert.equal(analysis.spans[0].text, '登录')
  assert.equal(analysis.spans[1].text, '，')
  assert.equal(analysis.spans[2].text, '【设置】')

  const diag = formatForbiddenDiagnostics(analysis)
  assert.match(diag, /'，' \(U\+FF0C, Fullwidth\/halfwidth CJK form; replace with ASCII ','\)/)
  assert.match(diag, /'登' \(U\+767B, Han\/CJK ideograph; translate or describe in natural ASCII English\)/)
  assert.match(diag, />>>登录<<</)
  assert.match(diag, />>>【设置】<<</)

  const tagRejection = buildRedlineRejectionPrompt({
    originalInput: '修一下登录和设置的问题',
    previousEnglish: draft,
    analysis,
    attempt: 1,
    maxRetries: 2,
    kind: 'prompt',
    format: 'tags',
  })
  assert.match(tagRejection, /\[TASK: INPUT_REFINE_REVISION \(Retry 1\/2\)\]/)
  assert.doesNotMatch(tagRejection, /ORIGINAL_USER_INPUT|REJECTED_ENGLISH_DRAFT|修一下登录/)
  assert.match(tagRejection, /U\+767B/)
  assert.match(tagRejection, /<en_[a-z0-9]{6}>/)

  const jsonRejection = buildRedlineRejectionPrompt({
    originalInput: '修一下登录',
    previousEnglish: draft,
    analysis,
    attempt: 2,
    maxRetries: 2,
    kind: 'prompt',
    format: 'json',
  })
  assert.match(jsonRejection, /\[TASK: INPUT_REFINE_REVISION \(Retry 2\/2\)\]/)
  assert.match(jsonRejection, /Return valid JSON matching/)
})

test('normalizeEnglishAsciiTypography cleans smart quotes and dashes without hiding Chinese', () => {
  assert.equal(normalizeEnglishAsciiTypography('Don’t use “old” — use new…'), 'Don\'t use "old"  -  use new...')
  assert.equal(normalizeEnglishAsciiTypography('Don’t touch “auth.ts”… keep it—clean'), 'Don\'t touch "auth.ts"... keep it - clean')
  const withCjk = normalizeEnglishAsciiTypography('Don’t touch 中文，ok')
  assert.equal(containsForbiddenChinese(withCjk), true)
})

test('replaceSimpleForbiddenSymbols resolves simple fullwidth/halfwidth/CJK symbols while leaving Han and ambiguous chars for Gemini', () => {
  // Pure symbol issues -> 100% resolved mechanically with clean English spacing
  const pure = replaceSimpleForbiddenSymbols('Check `src/auth.ts`：42，and inspect 1，000 items in【Login】and《Settings》（v２）！｡')
  assert.equal(pure.text, 'Check `src/auth.ts`:42, and inspect 1,000 items in [Login] and "Settings"(v2)!.')
  assert.equal(containsForbiddenChinese(pure.text), false)
  assert.ok(pure.replacedCount >= 10)

  // Halfwidth CJK punctuation (｡｢｣､･) + fullwidth letters + Chinese small forms (﹐﹒)
  const half = replaceSimpleForbiddenSymbols('Run ｢test｣､check ＡＢＣ﹐done｡')
  assert.equal(half.text, 'Run "test", check ABC, done.')
  assert.equal(containsForbiddenChinese(half.text), false)

  // Mixed: symbols replaced first, Han/Katakana/currency left untouched for Gemini revision
  const mixed = replaceSimpleForbiddenSymbols('Fix the 登录 bug，pay ￥100，check【设置】and ｱｲｳ.')
  assert.equal(mixed.text, 'Fix the 登录 bug, pay ￥100, check [设置] and ｱｲｳ.')
  assert.equal(containsForbiddenChinese(mixed.text), true)
  const remaining = analyzeForbiddenChinese(mixed.text)
  assert.deepEqual(
    remaining.uniqueChars.map(c => c.char),
    ['登', '录', '￥', '设', '置', 'ｱ', 'ｲ', 'ｳ'],
  )
})

test('parseInputRefineResponse handles XML tags, JSON, unchanged verbatim, auto symbol fix, and remaining Han detection', () => {
  const tagRes = parseInputRefineResponse(
    `<translated_prompt>Check \`src/auth.ts\` and fix the timeout.</translated_prompt>\n<meta>{"action":"translated","notes":"已转为清晰英文"}</meta>`,
    { format: 'tags' },
  )
  assert.equal(tagRes.action, 'translated')
  assert.equal(tagRes.english, 'Check `src/auth.ts` and fix the timeout.')
  assert.equal(tagRes.notes, '已转为清晰英文')
  assert.equal(tagRes.forbidden.length, 0)

  const preamble = parseInputRefineResponse('<translated_prompt>Here is the English translation: Check auth.</translated_prompt>')
  assert.equal(preamble.english, 'Check auth.')
  for (const wording of ['CHINESE', 'translated', 'translator', 'Translation', 'Ｔｒａｎｓｌａｔｅ']) {
    const parsed = parseInputRefineResponse(JSON.stringify({ action: 'unchanged', english: wording }), { format: 'json' })
    assert.equal(parsed.needsRevision, false)
  }

  const unchanged = parseInputRefineResponse(
    JSON.stringify({ action: 'unchanged', english: 'List files in src/.', notes: '' }),
    { originalText: 'List files in src/.', format: 'json' },
  )
  assert.equal(unchanged.action, 'unchanged')
  assert.equal(unchanged.english, 'List files in src/.')

  // Simple fullwidth comma is mechanically replaced in Stage 1 -> zero forbidden chars left!
  const autoFixed = parseInputRefineResponse(
    `<translated_prompt>Fix the bug，now！</translated_prompt>`,
    { format: 'tags' },
  )
  assert.equal(autoFixed.english, 'Fix the bug, now!')
  assert.equal(autoFixed.forbidden.length, 0)
  assert.equal(autoFixed.autoReplacedSymbols.length, 2)

  // Mixed fullwidth comma + Han -> comma fixed, Han remains for Gemini rejection loop!
  const mixedLeaked = parseInputRefineResponse(
    `<translated_prompt>Fix the 登录 bug，now.</translated_prompt>`,
    { format: 'tags' },
  )
  assert.equal(mixedLeaked.english, 'Fix the 登录 bug, now.')
  assert.equal(mixedLeaked.autoReplacedSymbols.length, 1)
  assert.equal(mixedLeaked.forbidden.length, 2)
  assert.match(mixedLeaked.forbiddenSummary, /U\+767B/)
  assert.doesNotMatch(mixedLeaked.forbiddenSummary, /U\+FF0C/)
  assert.equal(parseInputRefineResponse('Plain text').english, 'Plain text')
  assert.equal(parseInputRefineResponse('{"english":"Clean structured response."}').english, 'Clean structured response.')
})

test('StreamingTagExtractor strips split open/close tags without flashing wrapper tags', () => {
  const extractor = new StreamingTagExtractor()
  const markdown = '    echo example\n\n| 项目 | 说明 |\n| :--- | ---: |\n| 检查 | `auth.ts` |'
  const pieces = ['<zh_tr', 'anslation>', '\n', markdown, '\n</zh_', 'translation>']
  let out = ''
  for (const p of pieces) out += extractor.push(p)
  const fin = extractor.finish()
  out += fin.tail
  assert.equal(out, `\n${markdown}\n`)
  assert.equal(fin.full, markdown)
  assert.equal(parseOutputTranslateResponse(pieces.join('')), markdown)
  assert.equal(out.includes('<zh_translation>'), false)
  assert.equal(out.includes('</zh_translation>'), false)
})

test('parseOutputTranslateResponse and parseQuestionsTranslateResponse parse structured outputs', () => {
  assert.equal(parseOutputTranslateResponse('<zh_translation>\n中文内容\n</zh_translation>'), '中文内容')
  const items = [{ questionZh: '  选哪个？\n\n请确认。', optionsZh: ['选项A\n第一段。\n\n  - 细节', '选项B'] }]
  const reply = JSON.stringify({ items })
  assert.deepEqual(parseQuestionsTranslateResponse(`<questions_zh>${reply}</questions_zh>`), items)
  assert.deepEqual(parseQuestionsTranslateResponse(reply, { format: 'json' }), items)
})

test('task builders keep context separate and batch parsing preserves block IDs and Markdown', () => {
  const prompt = buildInputRefinePrompt({ text: 'Translate me', context: [{ text: 'Prior text' }] })
  assert.match(prompt, /^<task_([a-z0-9]{6})>[\s\S]*Translate me[\s\S]*<\/task_\1>$/)
  assert.doesNotMatch(prompt, /Prior text/)
  const batch = buildOutputBatchPrompt([{ id: '0', englishText: 'An example' }])
  assert.match(batch, /<(b_[a-z0-9]{6}) id="0">\nAn example\n<\/\1>/)
  assert.deepEqual([...parseOutputBatchResponse('<block id="0">\n    例子\n<\/block><block id="1"> </block>')], [['0', '    例子']])
})
