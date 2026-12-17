import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import './load-hooks.mjs'
import { AgyBackend } from '../worker/lib/agy-backend.mjs'
import { hashText } from '../worker/lib/text-guard.mjs'
import { ConversationContext } from '../worker/lib/conversation.mjs'
import { SESSION_PRIMER } from '../worker/lib/prompts.mjs'

const { registerTranslator } = await import('../hooks/core/session-display.ts')

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url))
const TEST_PATH = FIXTURES + path.delimiter + process.env.PATH
const composer = { kind: 'composer' }
const tick = () => new Promise(resolve => setImmediate(resolve))

function readJsonl(file) {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}

function unixFetch(socketPath, route, { method = 'POST', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath,
      path: route,
      method,
      headers: {
        ...headers,
        ...(body ? { 'content-length': Buffer.byteLength(body) } : {}),
      },
    }, res => {
      res.setEncoding('utf8')
      let text = ''
      res.on('data', chunk => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, text }))
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

async function* unixStream(socketPath, route, { method = 'POST', headers = {}, body } = {}, signal) {
  const res = await new Promise((resolve, reject) => {
    const req = http.request({
      socketPath,
      path: route,
      method,
      headers: {
        ...headers,
        ...(body ? { 'content-length': Buffer.byteLength(body) } : {}),
      },
    }, resolve)
    req.on('error', reject)
    const onAbort = () => { req.destroy(signal.reason ?? new Error('aborted')) }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (body) req.write(body)
    req.end()
  })
  res.setEncoding('utf8')
  for await (const chunk of res) {
    yield { text: chunk }
  }
}

async function until(check, timeout = 3_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = check()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.fail('Timed out waiting for condition')
}

function createE2EHarness(t, { options = {}, scenario = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-tr-rewind-'))
  const dataDir = path.join(dir, 'data')
  const logFile = path.join(dir, 'agy-events.jsonl')
  const files = new Map()
  const children = new Set()
  const handlers = {}
  const daemonRequests = []
  const toasts = []
  const scheduledTimers = []
  let rows = []
  let draft = ''
  let openedPane = null
  let sessionId = 'sess-e2e'
  let agyScenario = { logFile, distinctInput: true, ...scenario }

  const $ = {
    plugin: { root: PLUGIN_ROOT },
    command: {
      register: async () => {},
      run: async () => {},
    },
    env: {
      get: async name => name === 'TMPDIR' ? dir : name === 'CLAUDE_CONFIG_DIR' ? dir : undefined,
    },
    store: { get: async () => undefined },
    fs: {
      read: async file => files.get(file),
      write: async (file, text) => { files.set(file, text) },
      rename: async (from, to) => { files.set(to, files.get(from)); files.delete(from) },
      remove: async file => { files.delete(file) },
    },
    prompt: {
      read: async () => ({ text: draft, cursor: draft.length }),
      fill: async ({ text }) => { draft = text },
    },
    session: {
      id: async () => sessionId,
      messages: async args => {
        if (args?.after) {
          const idx = rows.findIndex(r => r.uuid === args.after)
          return idx >= 0 ? rows.slice(idx + 1) : rows
        }
        if (args?.id) return rows.map(r => ({ role: r.role, handle: r.uuid, text: r.text, toolUses: r.toolUses }))
        if (args?.last) return rows.slice(-args.last)
        return rows
      },
      load: async ({ id, messages }) => {
        const keep = new Set(messages.map(m => m.handle))
        rows = rows.filter(r => keep.has(r.uuid))
        return { id }
      },
    },
    ui: {
      status() {},
      toast(text) { toasts.push(text) },
      invalidate() {},
      log() {},
      open: async args => { openedPane = args.id; return { isPlaced: true } },
      close: async () => {},
      resolve: () => ({ Box: p => p, Button: p => p, Text: p => p, Markdown: p => p }),
    },
    clock: {
      after: (ms, fn) => {
        scheduledTimers.push({ ms, fn })
        return { cancel() {} }
      },
      sleep: (ms, opts) => new Promise((resolve, reject) => {
        if (ms <= 200) {
          const timer = setTimeout(resolve, ms)
          opts?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')) }, { once: true })
          return
        }
        opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      }),
      now: async () => Date.now(),
    },
    process: {
      hookEnv: async () => ({ CLAUDE_PLUGIN_DATA: dataDir }),
      spawn({ argv, cwd, env, input }) {
        const child = spawn(argv[0], argv.slice(1), {
          cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: {
            ...process.env,
            ...env,
            PATH: TEST_PATH,
            FAKE_AGY_SCENARIO: JSON.stringify(agyScenario),
          },
        })
        children.add(child)
        child.once('exit', () => children.delete(child))
        child.stdin.end(input)
        return {
          async *[Symbol.asyncIterator]() {
            child.stdout.setEncoding('utf8')
            for await (const text of child.stdout) {
              yield { stream: 'stdout', text }
            }
          },
          return: async () => {
            child.kill()
          },
        }
      },
    },
    http: {
      async fetch(url, init) {
        const route = new URL(url).pathname
        daemonRequests.push({ route, body: init?.body ? JSON.parse(init.body) : {} })
        return unixFetch(init.socketPath, route, init)
      },
      stream(url, init, { signal }) {
        const route = new URL(url).pathname
        daemonRequests.push({ route, body: init?.body ? JSON.parse(init.body) : {} })
        return unixStream(init.socketPath, route, init, signal)
      },
    },
  }

  registerTranslator((event, ...args) => {
    const match = args.length === 2 && args[0]
    const handler = { run: args.at(-1) }
    for (const key of [match.door || match.component || ''].flat()) handlers[event + key] = handler
    return { catch: fn => { handler.catch = fn } }
  }, options)

  const call = (name, event = {}, next = value => value) => handlers[name].run($, event, next)

  async function submitUser(rawText, uuid) {
    let sentText
    const res = await call('prompt.submit', { text: rawText, origin: composer }, async e => {
      sentText = e.text
      await call('session.appendprompt', {
        door: 'prompt',
        uuid,
        origin: composer,
        message: { role: 'user', content: [{ type: 'text', text: e.text }] },
      })
      rows.push({ role: 'user', uuid, handle: uuid, text: e.text })
      return { text: e.text }
    })
    assert.equal(res.drop, undefined, `unexpected drop: ${res.drop}`)
    return sentText
  }

  async function assistantReply(text, uuid, { waitTranslated = false } = {}) {
    rows.push({ role: 'assistant', uuid, handle: uuid, text })
    const beforeStreams = daemonRequests.filter(r => r.route === '/translate-output').length
    const gen = call('turn.step', { turnId: uuid, index: 0 }, async function* () {
      yield { kind: 'text', index: 0, text }
      yield { kind: 'stop', stopReason: 'end_turn', usage: null }
    })
    for await (const _ of gen) {}
    await call('ui.renderAssistantMessage', { requestId: uuid, props: { text } })
    if (waitTranslated) {
      await until(() => daemonRequests.filter(r => r.route === '/translate-output').length > beforeStreams)
      let translated = false
      const deadline = Date.now() + 3_000
      while (Date.now() < deadline && !translated) {
        const view = await call('ui.renderAssistantMessage', { props: { text } })
        if ((view?.props?.text && view.props.text !== text) || JSON.stringify(view).includes('已定位到登录超时问题')) {
          translated = true
        } else {
          await new Promise(r => setTimeout(r, 15))
        }
      }
      assert.ok(translated, `expected assistant output "${text}" to finish translating`)
    }
  }

  async function nativeRewind(keepCount, restoredEnglishText = '') {
    rows = rows.slice(0, keepCount)
    draft = restoredEnglishText
    await call('session.load', { id: sessionId, messages: rows.map(r => ({ role: r.role, handle: r.uuid })) })
  }

  t.after(async () => {
    await call('session.end', { reason: 'exit' }).catch(() => {})
    for (const child of children) child.kill('SIGKILL')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  return {
    $,
    call,
    submitUser,
    assistantReply,
    nativeRewind,
    daemonRequests,
    toasts,
    scheduledTimers,
    files,
    getRows: () => rows,
    setRows: next => { rows = next },
    getDraft: () => draft,
    getOpenedPane: () => openedPane,
    setSessionId: id => { sessionId = id },
    setAgyScenario: next => { agyScenario = { logFile, distinctInput: true, ...next } },
    killDaemons: async () => {
      const exits = [...children].map(child => new Promise(resolve => {
        child.once('exit', resolve)
        child.kill('SIGKILL')
      }))
      await Promise.all(exits)
      await new Promise(resolve => setTimeout(resolve, 30))
    },
    readAgyLogs: () => readJsonl(logFile),
    agyPrompts: () => readJsonl(logFile).filter(e => e.method === 'session/prompt'),
  }
}

test('E2E rewind syncs agy via session/fork with zero duplicate context, primer, seed, or discarded turns', async t => {
  const h = createE2EHarness(t, { options: { displayMode: 'zh-only' } })
  await h.call('session.start')
  await h.call('command.run', { command: 'tr', args: 'on', origin: composer })

  // Turn 1
  const u1 = await h.submitUser('帮我修复登录超时', 'u1')
  await h.assistantReply('Assistant reply one about auth.ts.', 'a1', { waitTranslated: true })

  // Turn 2
  const u2 = await h.submitUser('把重试次数改成三次', 'u2')
  await h.assistantReply('Assistant reply two about retry logic.', 'a2', { waitTranslated: true })

  // Turn 3 (will be discarded by rewind)
  const u3 = await h.submitUser('顺便删掉旧日志', 'u3')
  await h.assistantReply('Assistant reply three that must be discarded.', 'a3', { waitTranslated: true })

  const logsBeforeRewind = h.readAgyLogs()
  assert.equal(logsBeforeRewind.filter(e => e.type === 'spawn').length, 1)
  assert.equal(logsBeforeRewind.filter(e => e.method === 'session/new').length, 1)
  assert.equal(logsBeforeRewind.filter(e => e.method === 'session/fork').length, 0)

  // Native rewind back to Turn 3 (keeping u1, a1, u2, a2; discarding u3, a3)
  await h.nativeRewind(4, u3)

  // 1. Draft restoration timer restores u3's original Chinese input
  assert.equal(h.scheduledTimers.length, 1)
  await h.scheduledTimers[0].fn()
  assert.equal(h.getDraft(), '顺便删掉旧日志')

  // 2. Cached surviving assistant outputs render immediately without triggering new translations
  const outputCallsBeforeRender = h.daemonRequests.filter(r => r.route === '/translate-output').length
  const cachedA1 = await h.call('ui.renderAssistantMessage', { props: { text: 'Assistant reply one about auth.ts.' } })
  const cachedA2 = await h.call('ui.renderAssistantMessage', { props: { text: 'Assistant reply two about retry logic.' } })
  const prunedA3 = await h.call('ui.renderAssistantMessage', { props: { text: 'Assistant reply three that must be discarded.' } })
  assert.match(cachedA1.props.text, /已定位到登录超时问题/)
  assert.match(cachedA2.props.text, /已定位到登录超时问题/)
  assert.equal(prunedA3.props.text, 'Assistant reply three that must be discarded.')
  assert.equal(h.daemonRequests.filter(r => r.route === '/translate-output').length, outputCallsBeforeRender)

  // 3. Submit Turn 3_new after rewind
  const u3New = await h.submitUser('给重试逻辑补单元测试', 'u3-new')

  const logsAfterFork = h.readAgyLogs()
  // No agy respawn, no new session/new, exactly one session/fork, and no redundant model/mode RPCs on the forked session
  assert.equal(logsAfterFork.filter(e => e.type === 'spawn').length, 1)
  assert.equal(logsAfterFork.filter(e => e.method === 'session/new').length, 1)
  const forks = logsAfterFork.filter(e => e.method === 'session/fork')
  assert.equal(forks.length, 1)
  assert.equal(forks[0].params.sessionId, 'fake-acp-session-1')
  assert.equal(forks[0].params._meta.jetbrains.air.fork.messageId, 'step-3')
  assert.equal(logsAfterFork.filter(e => e.method === 'session/set_model').length, 1)
  assert.equal(logsAfterFork.filter(e => e.method === 'session/set_config_option').length, 1)

  const promptAfterRewind = h.agyPrompts().at(-1)
  const promptText = promptAfterRewind.params.prompt[0].text
  assert.equal(promptAfterRewind.params.sessionId, 'fake-acp-session-2')
  // Zero SESSION_PRIMER or seed re-injection
  assert.equal(promptText.includes(SESSION_PRIMER), false)
  assert.doesNotMatch(promptText, /<context kind="seed">/)
  // Zero duplicate Turn 1 context (already in u2's checkpoint fedIds) and zero discarded Turn 3 context
  assert.equal(promptText.includes(u1), false)
  assert.equal(promptText.includes('Assistant reply one about auth.ts.'), false)
  assert.equal(promptText.includes(u3), false)
  assert.equal(promptText.includes('Assistant reply three that must be discarded.'), false)
  // Contains ONLY delta for u2 + a2 (the messages after u2's agy checkpoint step-3)
  assert.match(promptText, /<context kind="delta">/)
  assert.ok(promptText.includes(u2))
  assert.ok(promptText.includes('Assistant reply two about retry logic.'))

  // 4. Subsequent assistant reply + Turn 4_new have ZERO duplicate context and do NOT re-send agyCheckpoint
  await h.assistantReply('Assistant reply three-new with unit tests.', 'a3-new', { waitTranslated: true })
  const a3NewPrompt = h.agyPrompts().at(-1).params.prompt[0].text
  assert.equal(a3NewPrompt.includes(SESSION_PRIMER), false)
  assert.ok(a3NewPrompt.includes(u3New))
  assert.equal(a3NewPrompt.includes(u1), false)
  assert.equal(a3NewPrompt.includes(u2), false)
  assert.equal(a3NewPrompt.includes('Assistant reply two about retry logic.'), false)

  await h.submitUser('跑一下全部测试', 'u4-new')
  const u4Prompt = h.agyPrompts().at(-1).params.prompt[0].text
  // u3New and a3New were already delivered -> ZERO <context> block injected!
  assert.doesNotMatch(u4Prompt, /<context/)
  assert.equal(u4Prompt.includes(SESSION_PRIMER), false)

  // Verify agyCheckpoint was sent ONLY on the first post-rewind request (u3-new), then cleared
  const postRewindInputs = h.daemonRequests.filter(r => r.route === '/translate-input').slice(-2)
  assert.ok(postRewindInputs[0].body.agyCheckpoint)
  assert.equal(postRewindInputs[1].body.agyCheckpoint, undefined)
})

test('E2E double rewind and rewind across untranslated !raw turns fork from nearest surviving checkpoint', async t => {
  const h = createE2EHarness(t)
  await h.call('session.start')

  // Turn 1 (agy step-1)
  const u1 = await h.submitUser('先看登录模块', 'u1')
  await h.assistantReply('Inspected login module.', 'a1')

  // Turn 2 (agy step-2)
  const u2 = await h.submitUser('优化错误处理', 'u2')
  await h.assistantReply('Improved error handling.', 'a2')

  // Turn 3 (will be discarded by first rewind)
  const u3 = await h.submitUser('先改数据库', 'u3')
  await h.assistantReply('Changed database.', 'a3')

  // First rewind to Turn 3 -> forks session-1 at step-2 -> session-2
  await h.nativeRewind(4, u3)
  const u3b = await h.submitUser('改为加缓存', 'u3b')
  await h.assistantReply('Added caching.', 'a3b')

  // Turn 4 via !raw (no agy call, no agyCheckpoint on u4)
  await h.submitUser('!raw Run npm test now', 'u4-raw')
  await h.assistantReply('All tests passed after raw command.', 'a4')

  // Turn 5 (agy on session-2)
  const u5 = await h.submitUser('补充文档', 'u5')
  await h.assistantReply('Updated docs.', 'a5')

  // Turn 6 (discarded by second rewind)
  await h.submitUser('删掉配置文件', 'u6')
  await h.assistantReply('Deleted config.', 'a6')

  // Second rewind to Turn 6 (keeping up to u5, a5) -> forks session-2 at u5's checkpoint -> session-3
  await h.nativeRewind(10, 'Refined prompt 6.')
  await h.submitUser('再检查一下边界条件', 'u6b')
  const secondFork = h.readAgyLogs().filter(e => e.method === 'session/fork').at(-1)
  assert.equal(secondFork.params.sessionId, 'fake-acp-session-2')
  const pAfterSecondFork = h.agyPrompts().at(-1).params.prompt[0].text
  assert.equal(pAfterSecondFork.includes(SESSION_PRIMER), false)
  assert.doesNotMatch(pAfterSecondFork, /<context kind="seed">/)
  assert.equal(pAfterSecondFork.includes(u1), false)
  assert.equal(pAfterSecondFork.includes(u2), false)
  assert.equal(pAfterSecondFork.includes('Run npm test now'), false)
  assert.equal(pAfterSecondFork.includes('Deleted config.'), false)
  assert.ok(pAfterSecondFork.includes(u5))
  assert.ok(pAfterSecondFork.includes('Updated docs.'))

  // Third rewind back to Turn 5 (keeping up to u4-raw, a4 — where u4-raw has NO checkpoint!)
  // Must fall back to u3b's checkpoint on session-2 and inject ONLY [u3b, a3b, u4-raw, a4] as delta!
  await h.nativeRewind(8, u5)
  await h.submitUser('把测试覆盖率提上来', 'u5c')
  const thirdFork = h.readAgyLogs().filter(e => e.method === 'session/fork').at(-1)
  assert.equal(thirdFork.params.sessionId, 'fake-acp-session-2')
  const pAfterThirdFork = h.agyPrompts().at(-1).params.prompt[0].text
  assert.equal(pAfterThirdFork.includes(SESSION_PRIMER), false)
  assert.doesNotMatch(pAfterThirdFork, /<context kind="seed">/)
  assert.equal(pAfterThirdFork.includes(u1), false)
  assert.equal(pAfterThirdFork.includes('Inspected login module.'), false)
  assert.equal(pAfterThirdFork.includes(u2), false)
  assert.equal(pAfterThirdFork.includes('Updated docs.'), false)
  assert.ok(pAfterThirdFork.includes(u3b))
  assert.ok(pAfterThirdFork.includes('Added caching.'))
  assert.ok(pAfterThirdFork.includes('Run npm test now'))
  assert.ok(pAfterThirdFork.includes('All tests passed after raw command.'))
})

test('E2E compacted session rewind + ephemeral subagent request preserves fork without rotation or summary duplication', async t => {
  const h = createE2EHarness(t)
  await h.call('session.start')

  const u1 = await h.submitUser('第一个需求：重构鉴权模块', 'u1')
  await h.assistantReply('Auth refactor plan.', 'a1')
  const u2 = await h.submitUser('第二个需求：保持接口兼容', 'u2')
  await h.assistantReply('Compatibility notes.', 'a2')

  // Compact conversation into summary S1
  const summaryText = 'Compacted summary: auth refactor while keeping API compatibility.'
  await h.call('session.compact', {
    trigger: 'manual',
    messages: h.getRows(),
  }, async () => ({
    messages: [{ role: 'user', text: summaryText }],
  }))
  h.setRows([{ role: 'user', uuid: 'sum-1', handle: 'sum-1', text: summaryText }])

  // Turn 4 (post-compaction: agy rotates to session-2 and seeds summary + opening)
  const u4 = await h.submitUser('开始实现 JWT 校验', 'u4')
  await h.assistantReply('Implemented JWT verification.', 'a4')

  // Turn 5 (will be rewound)
  const u5 = await h.submitUser('删掉刷新令牌', 'u5')
  await h.assistantReply('Removed refresh token.', 'a5')

  const newSessionsBeforeRewind = h.readAgyLogs().filter(e => e.method === 'session/new').length
  assert.equal(newSessionsBeforeRewind, 2)

  // Rewind to Turn 5 (keeping [sum-1, u4, a4])
  await h.nativeRewind(3, u5)

  // Trigger an ephemeral subagent translation BEFORE the next main prompt!
  await h.call('tool.call', {
    tool: 'AskUserQuestion',
    agentId: 'sub-agent-1',
    questions: [],
  }, () => ({ result: { answers: { q: '确认继续' } } }))

  // Ephemeral request must NOT have sent agyCheckpoint or triggered session/fork
  const ephReq = h.daemonRequests.filter(r => r.route === '/translate-input').at(-1)
  assert.equal(ephReq.body.ephemeral, true)
  assert.equal(ephReq.body.agyCheckpoint, undefined)
  assert.equal(h.readAgyLogs().filter(e => e.method === 'session/fork').length, 0)

  // Now submit main Turn 5_new: MUST fork at u4's post-compaction checkpoint, NOT rotate or re-send summary/opening!
  await h.submitUser('补充 JWT 过期测试', 'u5-new')
  const forks = h.readAgyLogs().filter(e => e.method === 'session/fork')
  assert.equal(forks.length, 1)
  assert.equal(forks[0].params.sessionId, 'fake-acp-session-2')

  const mainPrompt = h.agyPrompts().at(-1)
  const text = mainPrompt.params.prompt[0].text
  assert.equal(text.includes(SESSION_PRIMER), false)
  assert.doesNotMatch(text, /<context kind="seed">/)
  assert.equal(text.includes(summaryText), false)
  assert.equal(text.includes(u1), false)
  assert.equal(text.includes(u2), false)
  assert.equal(text.includes(u5), false)
  assert.ok(text.includes(u4))
  assert.ok(text.includes('Implemented JWT verification.'))

  // Verify ConversationContext.observe also never rotates if summaryId is already in fed (restored from fedIds)
  const conv = new ConversationContext('s')
  const sumId = 's:' + hashText(summaryText)
  conv.delivered([sumId])
  conv.observe([{ id: sumId, role: 'summary', text: summaryText }], sumId, 'agy')
  assert.equal(conv.rotate, false)
  assert.equal(conv.summaryId, sumId)
})

test('E2E prime after rewind preserves checkpoint, and clearing checkpoint prevents stale fork on daemon respawn', async t => {
  const h = createE2EHarness(t)
  await h.call('session.start')

  await h.submitUser('第一轮输入', 'u1')
  await h.assistantReply('First answer.', 'a1')
  await h.submitUser('第二轮输入', 'u2')
  await h.assistantReply('Second answer.', 'a2')

  // Rewind to Turn 2 (keep u1, a1)
  await h.nativeRewind(2, 'Refined prompt 2.')

  // Run `/tr on` (triggers /prime with agyCheckpoint) BEFORE submitting a prompt
  await h.call('command.run', { command: 'tr', args: 'on', origin: composer })
  await until(() => h.daemonRequests.filter(r => r.route === '/prime').length >= 2)
  // /prime must NOT eagerly fork or open a session
  assert.equal(h.readAgyLogs().filter(e => e.method === 'session/fork').length, 0)

  // First prompt after rewind consumes checkpoint and forks
  await h.submitUser('重新做第二轮', 'u2-new')
  assert.equal(h.readAgyLogs().filter(e => e.method === 'session/fork').length, 1)

  // Continue several turns
  await h.assistantReply('Second-new answer.', 'a2-new', { waitTranslated: true })
  await h.submitUser('第三轮输入', 'u3-new')
  await h.assistantReply('Third-new answer.', 'a3-new', { waitTranslated: true })

  // Simulate daemon crash/restart mid-conversation (same generation)
  await h.killDaemons()

  // Turn 4 after daemon respawn MUST NOT re-fork back to Turn 1's stale rewind checkpoint!
  const forksBeforeCrash = h.readAgyLogs().filter(e => e.method === 'session/fork').length
  await h.submitUser('第四轮输入', 'u4-new')
  assert.equal(h.readAgyLogs().filter(e => e.method === 'session/fork').length, forksBeforeCrash)
  assert.equal(h.daemonRequests.filter(r => r.route === '/translate-input').at(-1).body.agyCheckpoint, undefined)
})

test('AgyBackend fedSnapshot normalizes context entries without explicit id and survives omitted context turns', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-tr-fed-'))
  const logFile = path.join(dir, 'events.jsonl')
  const prevPath = process.env.PATH
  const prevScenario = process.env.FAKE_AGY_SCENARIO
  process.env.PATH = FIXTURES + path.delimiter + prevPath
  process.env.FAKE_AGY_SCENARIO = JSON.stringify({ logFile, distinctInput: true })
  const backend = new AgyBackend()
  t.after(async () => {
    await backend.close()
    process.env.PATH = prevPath
    if (prevScenario === undefined) delete process.env.FAKE_AGY_SCENARIO
    else process.env.FAKE_AGY_SCENARIO = prevScenario
    fs.rmSync(dir, { recursive: true, force: true })
  })

  // Context entry WITHOUT an explicit `.id` field
  const opening = { role: 'user', text: 'Original task without explicit id', opening: true }
  const t1 = await backend.translateInput({ text: '第一步', context: [opening] })
  assert.ok(t1.agyCheckpoint.fedIds.includes('u:' + hashText(opening.text)))

  // Follow-up turn WITHOUT context still retains earlier fedIds in checkpoint
  const t2 = await backend.translateInput({ text: '第二步' })
  assert.ok(t2.agyCheckpoint.fedIds.includes('u:' + hashText(opening.text)))

  // Rewind to t2 checkpoint in a new ConversationContext
  const rewoundConv = new ConversationContext('rewound')
  rewoundConv.agyCheckpoint = t2.agyCheckpoint
  await backend.translateInput({
    conversation: rewoundConv,
    text: '回退后的新指令',
    context: [opening, { role: 'assistant', text: 'New reply since t2' }],
  })

  const prompts = readJsonl(logFile).filter(e => e.method === 'session/prompt')
  const afterFork = prompts.at(-1).params.prompt[0].text
  assert.equal(afterFork.includes(SESSION_PRIMER), false)
  assert.doesNotMatch(afterFork, /<context kind="seed">/)
  // Opening without explicit id was properly tracked in fedIds -> NOT re-injected!
  assert.equal(afterFork.includes('Original task without explicit id'), false)
  assert.ok(afterFork.includes('New reply since t2'))
})

test('E2E unchanged English prompt anchors rewind without duplicate UI or redundant prompt fill, and 0-row rewind resets cleanly', async t => {
  const h = createE2EHarness(t)
  await h.call('session.start')

  // Turn 1: unchanged English prompt (rawInput === refinedEnglish)
  const u1 = await h.submitUser('Already crisp English prompt.', 'u1')
  assert.equal(u1, 'Already crisp English prompt.')
  await h.assistantReply('Done with step one.', 'a1')

  // Unchanged English prompt renders cleanly without duplicate bilingual line
  const renderedU1 = await h.call('ui.renderUserMessage', {
    requestId: 'u1',
    props: { origin: composer, text: u1 },
  })
  assert.equal(renderedU1.props.text, u1)

  // Turn 2: Chinese prompt (discarded by rewind)
  const u2 = await h.submitUser('继续第二步', 'u2')
  await h.assistantReply('Done with step two.', 'a2')

  // Rewind to Turn 2 (keeping unchanged English Turn 1) -> STILL forks at Turn 1's checkpoint!
  await h.nativeRewind(2, u2)
  await h.submitUser('改做另一件事', 'u2b')
  const forks = h.readAgyLogs().filter(e => e.method === 'session/fork')
  assert.equal(forks.length, 1)
  assert.equal(forks[0].params._meta.jetbrains.air.fork.messageId, 'step-1')

  // Rewind all the way to Turn 1 (0 surviving rows, draft === unchanged English prompt)
  const timersBefore = h.scheduledTimers.length
  await h.nativeRewind(0, u1)
  // Since rawInput === refinedEnglish === draft, no redundant 50ms prompt.fill timer is scheduled
  assert.equal(h.scheduledTimers.length, timersBefore)

  // Next prompt starts a clean session/new with SESSION_PRIMER and zero stale context
  await h.submitUser('全新开始', 'u1-fresh')
  const lastPrompt = h.agyPrompts().at(-1)
  assert.equal(h.readAgyLogs().filter(e => e.method === 'session/new').length, 2)
  assert.equal(h.readAgyLogs().filter(e => e.method === 'session/fork').length, 1)
  assert.ok(lastPrompt.params.prompt[0].text.startsWith(SESSION_PRIMER))
  assert.doesNotMatch(lastPrompt.params.prompt[0].text, /Done with step one|Already crisp English/)
})

test('E2E bilingual /tr rewind aborts safely if session switches before selection finishes', async t => {
  const h = createE2EHarness(t)
  await h.call('session.start')
  await h.submitUser('第一句', 'u1')
  await h.assistantReply('First reply.', 'a1')
  await h.submitUser('第二句', 'u2')
  await h.assistantReply('Second reply.', 'a2')

  await h.call('command.run', { command: 'tr', args: 'rewind', origin: composer })
  const view = await h.call('ui.renderPane', { requestId: h.getOpenedPane(), props: { scroll: { bodyRows: 8 } } })
  const pick = view.children.find(child => child.autoFocus)

  const releaseRead = Promise.withResolvers()
  const origMessages = h.$.session.messages
  let loadCalls = 0
  h.$.session.messages = async args => {
    if (args?.id) return releaseRead.promise
    return origMessages(args)
  }
  h.$.session.load = async () => { loadCalls++; return { id: 'sess-e2e' } }

  const pressing = pick.onPress()
  await tick()
  // Session switches while /tr rewind is awaiting session.messages
  await h.call('session.load', { id: 'other-session' })
  releaseRead.resolve(h.getRows())
  await pressing
  assert.equal(loadCalls, 0)
})

test('fresh-daemon session/fork without availableModels falls back to session/set_model for compound models', async () => {
  const agy = new AgyBackend({ agyModel: 'gemini-4-hydrogen-medium' })
  const calls = []
  const client = {
    request: async (method, params) => {
      calls.push([method, params])
      if (method === 'session/set_config_option' && params.configId === 'model') {
        throw Object.assign(new Error('Unknown model ID'), { rpcError: { code: -32602, message: 'Unknown model ID: gemini-4-hydrogen-medium' } })
      }
      return {}
    },
  }
  await agy.applySessionConfig(client, 'forked-1', { configOptions: [{ id: 'mode', currentValue: 'default' }] })
  assert.deepEqual(calls.map(([method]) => method), ['session/set_config_option', 'session/set_model', 'session/set_config_option'])
  assert.equal(calls[1][1].modelId, 'gemini-4-hydrogen-medium')
  assert.equal(calls[2][1].value, 'plan')
  assert.equal(agy.effectiveModel, 'gemini-4-hydrogen-medium')
})
