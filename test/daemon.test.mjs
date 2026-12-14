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
const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url))
const TEST_PATH = FIXTURES + path.delimiter + process.env.PATH

const TOKEN = 'test-translator-token'

function httpUnix(socketPath, method, route, body, authorization = `Bearer ${TOKEN}`) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined
    const req = http.request(
      {
        socketPath,
        path: route,
        method,
        headers: {
          authorization,
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        },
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

function spawnDaemon(initPayload, env = {}, nodeArgs = []) {
  const child = spawn(process.execPath, [...nodeArgs, DAEMON_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PATH: TEST_PATH, ...env },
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
  child.stdin.end(JSON.stringify({ token: TOKEN, ...initPayload }))
  return {
    child,
    events,
    ready,
    exited: new Promise(resolve => child.once('exit', code => resolve(code))),
  }
}

test('daemon automatically fails over from agy to gemini-api with freshly seeded conversation context on 429 quota exhaustion', async () => {
  const mockGemini = new URL('./fixtures/fake-gemini.mjs', import.meta.url).href
  const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-tr-d1-'))
  const socketPath = path.join(sockDir, 'private', 'ctl.sock')
  const daemon = spawnDaemon(
    {
      socketPath,
      config: {
        backend: 'agy',
        agyModel: 'gemini-4-hydrogen-medium',
        geminiApiKey: 'failover-key',
      },
    },
    { FAKE_AGY_SCENARIO: JSON.stringify({ quotaOnTurn: 2 }) },
    ['--import', mockGemini],
  )

  try {
    await daemon.ready
    assert.equal((await httpUnix(socketPath, 'POST', '/prime', {}, 'Bearer wrong')).status, 401)
    const t1 = await httpUnix(socketPath, 'POST', '/translate-input', {
      conversationId: 'claude-1',
      text: '帮我查登录超时',
      kind: 'prompt',
      context: [{ role: 'user', text: 'Old context from the first request.' }],
    })
    assert.equal(t1.status, 200)
    const p1 = JSON.parse(t1.text)
    assert.equal(p1.backend, 'agy')
    assert.equal(p1.failover, null)

    // The API starts with a seed assembled from the conversation ring.
    const t2 = await httpUnix(socketPath, 'POST', '/translate-input', {
      conversationId: 'claude-1',
      text: '继续改这个文件',
      kind: 'prompt',
      context: [{ role: 'user', text: 'Opening task about auth.ts.' }, { role: 'assistant', text: 'Analyzed auth.ts timeout.' }],
    })
    assert.equal(t2.status, 200)
    const p2 = JSON.parse(t2.text)
    assert.equal(p2.backend, 'gemini-api')
    assert.equal(p2.english, 'Refined via Gemini API failover.')
    assert.equal(p2.failover.from, 'agy')
    assert.equal(p2.failover.to, 'gemini-api')

    const geminiRequest = await until(() => daemon.events.find(event => event.type === 'geminiRequest'))
    assert.equal(geminiRequest.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent')
    const geminiText = JSON.stringify(geminiRequest.body.contents)
    assert.match(geminiText, /Opening task about auth\.ts/)
    assert.match(geminiText, /Old context from the first request/)
    assert.match(geminiText, /Analyzed auth\.ts timeout/)

    const st = await httpUnix(socketPath, 'GET', '/status')
    assert.equal(JSON.parse(st.text).status.activeBackend, 'gemini-api')

    await httpUnix(socketPath, 'POST', '/shutdown', {})
    assert.equal(await daemon.exited, 0)
    assert.equal(fs.existsSync(socketPath), false)
  } finally {
    daemon.child.kill()
    fs.rmSync(sockDir, { recursive: true, force: true })
  }
})

test('daemon returns 429 QUOTA_EXHAUSTED_NO_FALLBACK when agy hits quota and no Gemini API key is configured', async () => {
  const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-tr-d2-'))
  const socketPath = path.join(sockDir, 'private', 'ctl.sock')
  const daemon = spawnDaemon(
    {
      socketPath,
      config: {
        backend: 'agy',
        agyModel: 'gemini-4-hydrogen-medium',
        geminiApiKey: '',
      },
    },
    { GEMINI_API_KEY: '', FAKE_AGY_SCENARIO: JSON.stringify({ quotaOnTurn: 1 }) },
  )

  try {
    await daemon.ready
    const res = await httpUnix(socketPath, 'POST', '/translate-input', {
      conversationId: 'claude-1',
      text: '帮我修复这个报错',
      kind: 'prompt',
    })
    assert.equal(res.status, 429)
    const body = JSON.parse(res.text)
    assert.equal(body.ok, false)
    assert.equal(body.errorCode, 'QUOTA_EXHAUSTED_NO_FALLBACK')
    assert.match(body.message, /AGY quota exhausted and no Gemini API key is configured/)

    await httpUnix(socketPath, 'POST', '/shutdown', {})
    await daemon.exited
  } finally {
    daemon.child.kill()
    fs.rmSync(sockDir, { recursive: true, force: true })
  }
})

async function until(check, timeout = 2_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const result = check()
    if (result) return result
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.fail('Timed out waiting for daemon activity')
}

function readEvents(file) {
  return fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : []
}

const readBatch = response => response.text.trim().split('\n').map(line => JSON.parse(line))

test('daemon warms up without a prompt, overlaps input with batch and streaming output, and switches conversations', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-tr-session-'))
  const socketPath = path.join(dir, '.rt', 'one', 's')
  const agyCwd = path.join(dir, 'w', 'one')
  const logFile = path.join(dir, 'events.jsonl')
  const old = { conversationId: 'claude-1', generation: 1 }
  const fresh = { conversationId: 'claude-2', generation: 3 }
  const daemon = spawnDaemon({ socketPath, config: { agyCwd } }, {
    FAKE_AGY_SCENARIO: JSON.stringify({ logFile, batchDelay: 350, omitBatchIndex: 1, outputDelay: 350 }),
  })
  const rpc = (route, body) => httpUnix(socketPath, 'POST', route, body)
  const batch = () => rpc('/translate-output-batch', {
    ...old,
    blocks: [{ id: 'a', englishText: 'First' }, { id: 'b', englishText: 'Second' }],
  })
  const batchCount = () => readEvents(logFile).filter(event =>
    event.method === 'session/prompt' && event.params.prompt[0].text.includes('[TASK: OUTPUT_BATCH]')).length

  try {
    await daemon.ready
    assert.equal(fs.statSync(path.dirname(socketPath)).mode & 0o777, 0o700)
    assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600)
    assert.equal((await rpc('/config', {})).status, 404)
    assert.equal((await rpc('/prime', {})).status, 400)
    assert.equal((await rpc('/prime', { ...old, context: [{ role: 'assistant', text: 'Reference only' }] })).status, 200)
    assert.equal(fs.statSync(agyCwd).mode & 0o777, 0o700)

    assert.equal(readEvents(logFile).some(event => event.method === 'session/prompt'), false)
    const first = batch()
    await until(() => batchCount() === 1)
    const input = await rpc('/translate-input', { ...old, text: '继续' })
    assert.equal(input.status, 200)
    assert.equal(JSON.parse(input.text).english, 'Investigate and fix the login timeout issue cleanly.')
    assert.deepEqual(readBatch(await first).map(event => event.id ?? event.type), ['a', 'b', 'done'])
    const prompts = readEvents(logFile).filter(event => event.method === 'session/prompt').map(event => event.params.prompt[0].text)
    assert.deepEqual(prompts.map(prompt => /\[TASK: (\w+)\]/.exec(prompt)[1]), ['OUTPUT_BATCH', 'INPUT_REFINE', 'OUTPUT_TRANSLATE'])
    assert.doesNotMatch(prompts[1], /Reference only/)
    assert.equal(readEvents(logFile).some(event => event.method === 'session/cancel'), false)
    assert.equal(readEvents(logFile).filter(event => event.type === 'spawn').length, 2)

    const streamCount = () => readEvents(logFile).filter(event => event.type === 'output_streaming').length
    const previousStreams = streamCount()
    const streaming = rpc('/translate-output', { ...old, englishText: 'Streaming output', stream: true })
    await until(() => streamCount() > previousStreams)
    const overlap = await rpc('/translate-input', { ...old, text: '继续', context: [{ role: 'assistant', text: 'Latest reply' }] })
    assert.equal(overlap.status, 200)
    const completed = readBatch(await streaming)
    assert.equal(completed.at(-1).type, 'done')
    assert.equal(completed.some(event => event.type === 'reset'), false)
    assert.equal(completed.filter(event => event.type === 'delta').map(event => event.text).join('').trim(), completed.at(-1).zh)
    const again = rpc('/translate-output', { ...old, englishText: 'Another reply', stream: true })
    await until(() => streamCount() > previousStreams + 1)
    await rpc('/cancel', { scope: 'output' })
    const events = readBatch(await again)
    assert.ok(events.some(event => event.type === 'delta'))
    assert.equal(events.at(-1).errorCode, 'CANCELLED')
    assert.equal(readEvents(logFile).filter(event => event.method === 'session/cancel').length, 1)

    const cancelled = batch()
    await until(() => batchCount() === 2)
    const started = Date.now()
    await rpc('/conversation/close', old)
    assert.equal((await rpc('/translate-input', { ...fresh, text: '你好' })).status, 200)
    assert.ok(Date.now() - started < 1_000)
    assert.equal(readBatch(await cancelled).at(-1).errorCode, 'CANCELLED')
    assert.equal((await rpc('/translate-output-batch', { ...old, blocks: [] })).status, 409)
    const lifecycle = readEvents(logFile).filter(event => ['session/new', 'session/close'].includes(event.method))
    assert.equal(lifecycle.filter(event => event.method === 'session/new').length, 3)
    assert.equal(lifecycle.filter(event => event.method === 'session/close').length, 2)

    const resumed = { ...old, generation: 5 }
    const earlier = { id: 'u:early', role: 'user', text: 'Earlier request' }
    const retained = await rpc('/translate-input', { ...resumed, text: '继续', context: [earlier] })
    assert.equal(retained.status, 200)
    const { agyCheckpoint } = JSON.parse(retained.text)
    assert.deepEqual(agyCheckpoint.fedIds, [earlier.id])
    assert.match(agyCheckpoint.messageId, /^step-/)
    assert.equal((await rpc('/prime', old)).status, 409)
    await rpc('/conversation/close', old)
    assert.equal((await rpc('/prime', resumed)).status, 200)

    const rewound = { ...resumed, generation: 6, agyCheckpoint }
    await rpc('/translate-input', { ...resumed, text: '修改', context: [{ role: 'user', text: 'Discard this turn' }] })
    await rpc('/conversation/close', resumed)
    await rpc('/prime', rewound)
    assert.equal((await rpc('/translate-input', {
      ...rewound, text: '继续', context: [earlier, { role: 'user', text: 'Retained turn' }],
    })).status, 200)
    const [before, after] = readEvents(logFile).filter(e => e.method === 'session/prompt').slice(-2)
    assert.equal(before.params.sessionId, agyCheckpoint.sessionId)
    assert.notEqual(before.params.sessionId, after.params.sessionId)
    assert.match(before.params.prompt[0].text, /Discard this turn/)
    assert.match(after.params.prompt[0].text, /Retained turn/)
    assert.doesNotMatch(after.params.prompt[0].text, /Discard this turn|Earlier request|kind="seed"/)
    await rpc('/translate-input', { ...rewound, text: '下一步' })
    const forks = readEvents(logFile).filter(e => e.method === 'session/fork')
    assert.equal(forks.length, 1)
    assert.equal(forks[0].params.sessionId, agyCheckpoint.sessionId)
    assert.deepEqual(forks[0].params._meta.jetbrains.air.fork, { version: 1, messageId: agyCheckpoint.messageId })

    const missing = { ...rewound, generation: 7, agyCheckpoint: { ...agyCheckpoint, messageId: 'missing' } }
    assert.equal((await rpc('/translate-input', { ...missing, text: '继续', context: [earlier] })).status, 200)
    const fallback = readEvents(logFile).filter(e => e.method === 'session/prompt').at(-1)
    assert.match(fallback.params.prompt[0].text, /kind="seed"[\s\S]*Earlier request/)

    await rpc('/shutdown', {})
    assert.equal(await daemon.exited, 0)
    assert.equal(fs.existsSync(path.dirname(socketPath)), false)
    assert.equal(fs.existsSync(agyCwd), false)
  } finally {
    daemon.child.kill()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('daemon stops its ACP process and removes private directories when the parent is killed', { timeout: 11_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-tr-orphan-'))
  const socketPath = path.join(dir, 'runtime', 's')
  const agyCwd = path.join(dir, 'work')
  const logFile = path.join(dir, 'events.jsonl')
  const config = { token: TOKEN, socketPath, config: { agyCwd } }
  const pidFile = path.join(dir, 'pid')
  const parent = spawn(process.execPath, ['-e', `
    const { spawn } = require('node:child_process')
    const child = spawn(process.execPath, [process.argv[1]], { stdio: ['pipe', 'pipe', 'ignore'] })
    require('node:fs').writeFileSync(process.argv[3], String(child.pid))
    child.stdout.pipe(process.stdout)
    child.stdin.end(process.argv[2])
  `, DAEMON_PATH, JSON.stringify(config), pidFile], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, PATH: TEST_PATH, FAKE_AGY_SCENARIO: JSON.stringify({ logFile }) },
  })
  let agyPid
  try {
    await until(() => fs.existsSync(socketPath))
    const response = await httpUnix(socketPath, 'POST', '/prime', { conversationId: 'orphan' })
    assert.equal(response.status, 200)
    agyPid = readEvents(logFile).find(event => event.type === 'spawn').pid
    const daemonPid = Number(fs.readFileSync(pidFile, 'utf8'))
    const exited = pid => {
      try {
        process.kill(pid, 0)
        return false
      } catch (err) {
        return err.code === 'ESRCH'
      }
    }
    parent.kill('SIGKILL')
    await until(() => exited(daemonPid) && exited(agyPid) &&
      !fs.existsSync(path.dirname(socketPath)) && !fs.existsSync(agyCwd), 9_500)
  } finally {
    parent.kill()
    if (agyPid) {
      try { process.kill(agyPid, 'SIGTERM') } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
