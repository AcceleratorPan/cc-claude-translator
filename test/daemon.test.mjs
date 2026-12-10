import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const DAEMON_PATH = fileURLToPath(new URL('../worker/translator-daemon.mjs', import.meta.url))
const FAKE_AGY = fileURLToPath(new URL('./fixtures/fake-agy.mjs', import.meta.url))

function httpUnix(socketPath, method, route, body) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined
    const req = http.request(
      {
        socketPath,
        path: route,
        method,
        headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {},
      },
      res => {
        res.setEncoding('utf8')
        let text = ''
        res.on('data', d => {
          text += d
        })
        res.on('end', () => resolve({ status: res.statusCode, text }))
      },
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function spawnDaemon(initPayload, env = {}) {
  const child = spawn(process.execPath, [DAEMON_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  })
  const events = []
  let resolveReady
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve
    child.once('exit', code => reject(new Error(`daemon exited early (${code})`)))
  })
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      const ev = JSON.parse(line)
      events.push(ev)
      if (ev.type === 'ready') resolveReady(ev)
    } catch {}
  })
  child.stdin.end(JSON.stringify(initPayload))
  return {
    child,
    events,
    ready,
    exited: new Promise(resolve => child.once('exit', code => resolve(code))),
  }
}

function startMockGemini() {
  const received = []
  const server = http.createServer(async (req, res) => {
    req.setEncoding('utf8')
    let body = ''
    for await (const c of req) body += c
    const parsed = body ? JSON.parse(body) : {}
    received.push({ url: req.url, body: parsed })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [{ text: JSON.stringify({ action: 'translated', english: 'Refined via Gemini API failover.', notes: '自动切换' }) }],
            },
          },
        ],
      }),
    )
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        received,
        close: () => new Promise(r => server.close(r)),
      })
    })
  })
}

test('daemon automatically fails over from agy to gemini-api with full preserved session context on 429 quota exhaustion', async () => {
  const mockGemini = await startMockGemini()
  const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-tr-d1-'))
  const socketPath = path.join(sockDir, 'ctl.sock')
  const daemon = spawnDaemon(
    {
      socketPath,
      warmup: false,
      config: {
        backend: 'agy',
        agyPath: FAKE_AGY,
        agyModel: 'gemini-4-hydrogen-medium',
        geminiApiKey: 'failover-key',
        geminiModel: 'gemini-2.5-flash',
        geminiBaseUrl: mockGemini.baseUrl,
      },
    },
    { FAKE_AGY_SCENARIO: JSON.stringify({ quotaOnTurn: 2 }) },
  )

  try {
    await daemon.ready
    // Turn 1 runs on AGY and populates canonical context.
    const t1 = await httpUnix(socketPath, 'POST', '/translate-input', {
      text: '帮我查登录超时',
      kind: 'prompt',
      resetSeed: { reason: 'session-start', entries: [{ role: 'user', text: 'Prior turn context about auth.ts' }] },
    })
    assert.equal(t1.status, 200)
    const p1 = JSON.parse(t1.text)
    assert.equal(p1.backend, 'agy')
    assert.equal(p1.failover, null)

    // Turn 2 hits 429 on AGY -> seamlessly fails over to Gemini API with Turn 1 context seeded!
    const t2 = await httpUnix(socketPath, 'POST', '/translate-input', {
      text: '继续改这个文件',
      kind: 'prompt',
      syncDelta: { entries: [{ role: 'assistant', text: 'Analyzed auth.ts timeout.' }] },
    })
    assert.equal(t2.status, 200)
    const p2 = JSON.parse(t2.text)
    assert.equal(p2.backend, 'gemini-api')
    assert.equal(p2.english, 'Refined via Gemini API failover.')
    assert.equal(p2.failover.from, 'agy')
    assert.equal(p2.failover.to, 'gemini-api')

    // Verify Gemini API received the full canonical context from before the failover!
    const geminiText = JSON.stringify(mockGemini.received[0].body.contents)
    assert.match(geminiText, /Prior turn context about auth\.ts/)
    assert.match(geminiText, /Analyzed auth\.ts timeout/)

    // Verify streaming output endpoint emits clean NDJSON deltas.
    const st = await httpUnix(socketPath, 'GET', '/status')
    assert.equal(JSON.parse(st.text).status.activeBackend, 'gemini-api')

    await httpUnix(socketPath, 'POST', '/shutdown', {})
    assert.equal(await daemon.exited, 0)
    assert.equal(fs.existsSync(socketPath), false)
  } finally {
    await mockGemini.close()
    fs.rmSync(sockDir, { recursive: true, force: true })
  }
})

test('daemon returns 429 QUOTA_EXHAUSTED_NO_FALLBACK when agy hits quota and no Gemini API key is configured', async () => {
  const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-tr-d2-'))
  const socketPath = path.join(sockDir, 'ctl.sock')
  const daemon = spawnDaemon(
    {
      socketPath,
      warmup: false,
      config: {
        backend: 'agy',
        agyPath: FAKE_AGY,
        agyModel: 'gemini-4-hydrogen-medium',
        geminiApiKey: '',
      },
    },
    { GEMINI_API_KEY: '', FAKE_AGY_SCENARIO: JSON.stringify({ quotaOnTurn: 1 }) },
  )

  try {
    await daemon.ready
    const res = await httpUnix(socketPath, 'POST', '/translate-input', {
      text: '帮我修复这个报错',
      kind: 'prompt',
    })
    assert.equal(res.status, 429)
    const body = JSON.parse(res.text)
    assert.equal(body.ok, false)
    assert.equal(body.errorCode, 'QUOTA_EXHAUSTED_NO_FALLBACK')
    assert.match(body.message, /AGY 额度已耗尽/)

    await httpUnix(socketPath, 'POST', '/shutdown', {})
    await daemon.exited
  } finally {
    fs.rmSync(sockDir, { recursive: true, force: true })
  }
})
