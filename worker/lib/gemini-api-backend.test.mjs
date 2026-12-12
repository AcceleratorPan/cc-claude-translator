import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { SESSION_PRIMER } from './prompts.mjs'
import { GeminiApiBackend } from './gemini-api-backend.mjs'

function startMockGeminiServer(handler) {
  const requests = []
  const server = http.createServer(async (req, res) => {
    req.setEncoding('utf8')
    let body = ''
    for await (const chunk of req) body += chunk
    const parsed = body ? JSON.parse(body) : {}
    requests.push({ url: req.url, headers: req.headers, body: parsed })
    await handler(req, res, parsed, requests.length)
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise(r => server.close(r)),
      })
    })
  })
}

test('GeminiApiBackend uses only confirmed context and omits old tasks', async () => {
  const mock = await startMockGeminiServer(async (req, res) => {
    if (req.url.includes('streamGenerateContent')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: 'private' }, { text: '第一部分，' }] } }] })}\n\n`)
      res.write(
        `data: ${JSON.stringify({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '第二部分。' }] } }],
          usageMetadata: { promptTokenCount: 500, cachedContentTokenCount: 400, candidatesTokenCount: 15 },
        })}\n\n`,
      )
      res.end()
      return
    }
    const jsonReply = { action: 'translated', english: 'Check login timeout in auth.ts.', notes: '已精翻' }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ thought: true, text: 'private' }, { text: JSON.stringify(jsonReply) }] } }],
        usageMetadata: { promptTokenCount: 300, cachedContentTokenCount: 200, candidatesTokenCount: 20 },
      }),
    )
  })

  try {
    const backend = new GeminiApiBackend({
      geminiApiKey: 'test-key-123',
      geminiModel: 'gemini-2.5-flash',
      geminiBaseUrl: mock.baseUrl,
    })

    const r1 = await backend.translateInput({
      text: '检查登录超时',
      kind: 'prompt',
      context: [{ role: 'user', text: 'Previous English prompt' }],
    })
    assert.equal(r1.english, 'Check login timeout in auth.ts.')
    assert.equal(mock.requests[0].headers['x-goog-api-key'], 'test-key-123')
    assert.equal(mock.requests[0].body.generationConfig.responseMimeType, 'application/json')

    const deltas = []
    const out = await backend.translateOutput(
      {
        englishText: 'Found root cause.',
      },
      chunk => deltas.push(chunk),
    )
    assert.equal(out.zh, '第一部分，第二部分。')
    assert.deepEqual(deltas, ['第一部分，', '第二部分。'])
    const seed = mock.requests[0].body.contents[0]
    assert.match(seed.parts[0].text, /Previous English prompt/)
    assert.equal(mock.requests[1].body.contents.length, 1)
    assert.doesNotMatch(JSON.stringify(mock.requests[1].body.contents), /检查登录|auth.ts|Previous English/)
    assert.equal(mock.requests[1].body.systemInstruction.parts[0].text, SESSION_PRIMER)
    await backend.translateInput({ text: '继续', context: [{ role: 'summary', text: 'Summary of auth work.' }] })
    const afterCompaction = mock.requests.at(-1).body.contents
    assert.equal(afterCompaction.length, 2)
    assert.match(afterCompaction[0].parts[0].text, /Summary of auth work/)
  } finally {
    await mock.close()
  }
})

test('GeminiApiBackend preserves Markdown in sync and streamed output', async () => {
  const code = '    echo example\n\n'
  const table = '| 项目 | 状态 |\n| --- | --- |\n| 登录 | 已修复 |'
  const payload = text => JSON.stringify({ candidates: [{ finishReason: text === code ? undefined : 'STOP', content: { parts: [{ text }] } }] })
  const backend = new GeminiApiBackend({
    geminiApiKey: 'test-key',
    fetchImpl: async url => new Response(
      url.includes('streamGenerateContent')
        ? `data: ${payload(code)}\n\ndata: ${payload(table)}\n\n`
        : payload(code + table),
    ),
  })

  const request = { englishText: 'Found root cause.' }
  const deltas = []
  assert.equal((await backend.translateOutput(request)).zh, code + table)
  assert.equal((await backend.translateOutput(request, chunk => deltas.push(chunk))).zh, code + table)
  assert.deepEqual(deltas, [code, table])
})

test('GeminiApiBackend replaces simple symbols directly, retries up to 2 times for remaining Han, and fails closed after 2 retries', async () => {
  let mode = 'simple-symbols-only'
  let callCount = 0
  const mock = await startMockGeminiServer(async (_req, res) => {
    callCount++
    let jsonReply
    if (mode === 'simple-symbols-only') {
      jsonReply = { action: 'translated', english: 'Fix the login bug，please check【auth.ts】！', notes: '仅含全角标点' }
    } else if (mode === 'recover-on-second-retry') {
      if (callCount === 1) {
        jsonReply = { action: 'translated', english: 'Fix the 登录 bug，please check【设置】.', notes: '初次含汉字与全角标点' }
      } else if (callCount === 2) {
        jsonReply = { action: 'translated', english: 'Fix the login bug for 设置，please.', notes: '重试1仍含汉字与全角逗号' }
      } else {
        jsonReply = { action: 'translated', english: 'Fix the login bug for settings，please.', notes: '重试2仅剩全角逗号可自动替换' }
      }
    } else {
      jsonReply = { action: 'translated', english: 'Still broken，登录.', notes: '持续含汉字' }
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ thought: true, text: 'private' }, { text: JSON.stringify(jsonReply) }] } }],
        usageMetadata: { promptTokenCount: 200, cachedContentTokenCount: 150, candidatesTokenCount: 20 },
      }),
    )
  })

  try {
    const backend = new GeminiApiBackend({
      geminiApiKey: 'test-key-retry',
      geminiModel: 'gemini-2.5-flash',
      geminiBaseUrl: mock.baseUrl,
    })

    // Case 0: only simple fullwidth/CJK symbols -> resolved mechanically in 1 HTTP call (0 retries!)
    const direct = await backend.translateInput({ text: '帮我修登录 bug', kind: 'prompt' })
    assert.equal(direct.english, 'Fix the login bug, please check [auth.ts]!')
    assert.equal(direct.redlineRetries, 0)
    assert.equal(mock.requests.length, 1)

    // Case 1: mixed symbols + Han -> symbols fixed before rejection, recovers on Retry 2 (3 calls)
    mode = 'recover-on-second-retry'
    callCount = 0
    const startIdx = mock.requests.length
    const ok = await backend.translateInput({ text: '帮我修登录和设置 bug', kind: 'prompt' })
    assert.equal(ok.english, 'Fix the login bug for settings, please.')
    assert.equal(ok.redlineRetries, 2)
    assert.equal(mock.requests.length - startIdx, 3)

    const retry1Text = mock.requests[startIdx + 1].body.contents.at(-1).parts[0].text
    assert.match(retry1Text, /\[TASK: INPUT_REFINE_REVISION \(Retry 1\/2\)\]/)
    assert.match(retry1Text, /'登' \(U\+767B/)
    assert.match(retry1Text, /'设' \(U\+8BBE/)
    assert.doesNotMatch(retry1Text, /U\+FF0C/)
    assert.doesNotMatch(retry1Text, /REJECTED_ENGLISH_DRAFT|ORIGINAL_USER_INPUT/)
    assert.equal(mock.requests[startIdx + 1].body.generationConfig.temperature, 0)

    const retry2Text = mock.requests[startIdx + 2].body.contents.at(-1).parts[0].text
    assert.match(retry2Text, /\[TASK: INPUT_REFINE_REVISION \(Retry 2\/2\)\]/)
    assert.match(retry2Text, /'设' \(U\+8BBE/)
    assert.doesNotMatch(retry2Text, /U\+FF0C/)
    assert.doesNotMatch(retry2Text, /REJECTED_ENGLISH_DRAFT|ORIGINAL_USER_INPUT/)
    assert.equal(mock.requests[startIdx + 1].body.contents.length, 3)
    assert.equal(ok.usage.inputTokens, 600)
    assert.equal(mock.requests[startIdx + 2].body.contents.length, 5)

    // Case 2: fails 3 consecutive attempts -> throws RED_LINE_CJK_REMAINING after exactly 3 calls
    mode = 'always-fail'
    callCount = 0
    const beforeLen = mock.requests.length
    await assert.rejects(
      () => backend.translateInput({ text: '再修一次登录', kind: 'prompt' }),
      err =>
        err.errorCode === 'RED_LINE_CJK_REMAINING' &&
        err.retriesAttempted === 2 &&
        /Translation blocked after 2 retries\./.test(err.message) &&
        /U\+767B/.test(err.message) &&
        /^[\x20-\x7E]+$/.test(err.message),
    )
    assert.equal(mock.requests.length - beforeLen, 3)
  } finally {
    await mock.close()
  }
})

test('Gemini refuses blocked, truncated and broken responses and propagates stream callbacks', async () => {
  let raw
  const api = new GeminiApiBackend({ geminiApiKey: 'mock', fetchImpl: async () => new Response(raw) })
  for (const payload of [{ promptFeedback: { blockReason: 'SAFETY' } }, { error: { code: 429 } },
    { candidates: [{ finishReason: 'MAX_TOKENS' }] }, { candidates: [{ content: { parts: [{ text: 'unfinished' }] } }] }]) {
    raw = JSON.stringify(payload)
    await assert.rejects(api.callGenerate({ contents: [] }))
    raw = 'data: ' + raw
    await assert.rejects(api.callStreamGenerate({ contents: [] }))
  }
  const stop = 'data: {"candidates":[{"finishReason":"STOP","content":{"parts":[{"text":"ok"}]}}]}'
  raw = 'data: {broken\n' + stop
  await assert.rejects(api.callStreamGenerate({ contents: [] }))
  raw = ': ping\n\n' + stop
  await assert.rejects(api.callStreamGenerate({ contents: [] }, () => { throw new Error('callback') }))
})

test('Gemini HTTP errors never return raw bodies or credentials', async () => {
  const api = new GeminiApiBackend({ geminiApiKey: 'SECRET', fetchImpl: async () => new Response('SECRET', { status: 403 }) })
  await assert.rejects(api.callGenerate({ contents: [] }), /authentication/)
  assert.doesNotMatch(api.getStatus().lastError, /SECRET/)
})

test('SSE accepts proxy fields and intermediate reasons but still requires STOP', async () => {
  const frame = finishReason => 'data: ' + JSON.stringify({ candidates: [{ finishReason, content: { parts: [{ text: 'x' }] } }] })
  const start = ['event: message', 'id: 1', 'retry: 500', 'data:', ...[null, '', 'FINISH_REASON_UNSPECIFIED'].map(frame)]
  let body = [...start, frame('STOP'), 'data: [DONE]'].join('\r\n')
  const api = new GeminiApiBackend({ geminiApiKey: 'mock', fetchImpl: async () => new Response(body) })
  assert.equal((await api.callStreamGenerate({ contents: [] })).text, 'xxxx')
  body = [...start, 'data: [DONE]'].join('\n')
  await assert.rejects(api.callStreamGenerate({ contents: [] }), /ended early/)
  body = frame(null).slice(6)
  await assert.rejects(api.callGenerate({ contents: [] }), /did not complete/)
})

test('HTTP 400 distinguishes invalid keys from configuration errors without leaking the body', async () => {
  for (const method of ['callGenerate', 'callStreamGenerate']) {
    let error = { message: 'SECRET', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] }
    const api = new GeminiApiBackend({
      geminiApiKey: 'mock',
      fetchImpl: async () => new Response(JSON.stringify({ error }), { status: 400 }),
    })
    await assert.rejects(api[method]({ contents: [] }), err => err.classified?.kind === 'auth')
    assert.doesNotMatch(api.getStatus().lastError, /SECRET/)
    error = { status: 'INVALID_ARGUMENT' }
    await assert.rejects(api[method]({ contents: [] }), err => err.classified?.kind === 'config')
  }
})

test('external abort stops active Gemini requests and streams', async () => {
  for (const method of ['callGenerate', 'callStreamGenerate']) {
    const external = new AbortController()
    const api = new GeminiApiBackend({
      geminiApiKey: 'mock',
      fetchImpl: async (_, { signal }) => {
        external.abort()
        signal.throwIfAborted()
        throw new Error('not cancelled')
      },
    })
    await assert.rejects(api[method]({ contents: [], signal: external.signal }), err => err.classified?.kind === 'cancelled')
  }
})
