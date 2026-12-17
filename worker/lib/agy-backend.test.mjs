import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after, before } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  assertCompliantAgyArgs,
  assertCompliantAgyModel,
  assertNoAgentFlag,
  buildTranslatorAgyArgs,
} from './acp-client.mjs'
import { AgyBackend } from './agy-backend.mjs'
import { hashText } from './text-guard.mjs'
import { SESSION_PRIMER } from './prompts.mjs'

const fixtures = fileURLToPath(new URL('../../test/fixtures/', import.meta.url))
const originalPath = process.env.PATH
before(() => { process.env.PATH = fixtures + path.delimiter + originalPath })
after(() => { process.env.PATH = originalPath })

function makeTempLog() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-tr-test-'))
  return { dir, logFile: path.join(dir, 'events.jsonl') }
}

function readLogs(logFile) {
  if (!fs.existsSync(logFile)) return []
  return fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l))
}

test('compliance guards enforce documented 1x ACP flags and standalone Gemini models only', () => {
  const args = buildTranslatorAgyArgs()
  assert.deepEqual(args, ['acp', '--stdio', '--sandbox'])
  assert.throws(() => assertNoAgentFlag(['acp', '--agent', 'custom']), /1x standard tier/)
  assert.throws(() => assertNoAgentFlag(['acp', '--agent=custom']), /1x standard tier/)
  assert.throws(() => assertNoAgentFlag(['acp', '-agent', 'custom']), /1x standard tier/)

  // Reject non-compliant flags (client spoofing, internal endpoint override, skip-permissions, undocumented override)
  assert.throws(() => assertCompliantAgyArgs(['acp', '--override_user_agent_name=Zed']), /spoofing/)
  assert.throws(() => assertCompliantAgyArgs(['acp', '--cloud_code_endpoint=https://example.com']), /endpoint/)
  assert.throws(() => assertCompliantAgyArgs(['acp', '--dangerously-skip-permissions']), /auto-approve/)
  assert.throws(() => assertCompliantAgyArgs(['acp', '--include-default-customizations=false']), /unmodified/)

  // Enforce Gemini-only, single-model 1x tier
  assert.equal(assertCompliantAgyModel('gemini-4-hydrogen-medium'), 'gemini-4-hydrogen-medium')
  assert.equal(assertCompliantAgyModel('gemini-4-carbon-low'), 'gemini-4-carbon-low')
  assert.throws(() => assertCompliantAgyModel('claude-opus-5-5-high'), /non-Gemini/)
  assert.throws(() => assertCompliantAgyModel('gpt-5'), /non-Gemini/)
  assert.throws(() => assertCompliantAgyModel('gemini-pro-orchestrator'), /orchestrator/)
  assert.throws(() => new AgyBackend({ agyModel: 'claude-sonnet-5-5-medium' }), /non-Gemini/)
})

test('AgyBackend runs in isolated empty sandbox, sets gemini-4-hydrogen-medium, denies all permissions, and streams Chinese', async () => {
  const { dir, logFile } = makeTempLog()
  const prevScenario = process.env.FAKE_AGY_SCENARIO
  process.env.FAKE_AGY_SCENARIO = JSON.stringify({ logFile, attemptPermissionOnTurn: 1 })
  const backend = new AgyBackend({ agyModel: 'gemini-4-hydrogen-medium' })
  try {
    await backend.prime({})
    assert.deepEqual(readLogs(logFile).filter(e => e.type === 'rpc').map(e => e.method), ['initialize'])
    const opening = { role: 'user', text: 'Earlier prompt', opening: true }
    const res = await backend.translateInput({ text: '帮我修复登录超时', context: [opening] })
    assert.equal(res.action, 'translated')
    assert.equal(res.english, 'Investigate and fix the login timeout issue cleanly.')
    assert.equal(res.model, 'gemini-4-hydrogen-medium')

    const streamed = []
    const out = await backend.translateOutput({
      englishText: 'Found login timeout in auth.ts.',
      context: [opening, { role: 'assistant', text: 'Found login timeout in auth.ts.' }],
    }, chunk => streamed.push(chunk))
    assert.equal(out.zh, '已定位到登录超时问题，正在修复 `auth.ts`。')
    assert.equal(streamed.join('').includes('<zh_translation>'), false)

    const transcript = [opening, { role: 'user', text: res.english }, { role: 'assistant', text: 'Found login timeout in auth.ts.' }]
    await backend.translateInput({ text: '继续', context: transcript })
    const fresh = { role: 'assistant', text: 'An unprocessed reply' }
    await backend.translateInput({ text: '继续', context: [...transcript, fresh] })
    await backend.translateInput({ text: '继续', context: [...transcript, fresh] })

    const logs = readLogs(logFile)
    const spawnLog = logs.find(l => l.type === 'spawn')
    assert.ok(spawnLog)
    assert.equal(spawnLog.argv.includes('--agent'), false)
    assert.deepEqual(spawnLog.argv, ['acp', '--stdio', '--sandbox'])
    assert.notEqual(spawnLog.cwd, process.cwd())

    // Verify honest client identification (never spoofing Zed/JetBrains/Xcode)
    const initRpc = logs.find(l => l.type === 'rpc' && l.method === 'initialize')
    assert.equal(initRpc.params.clientInfo.name, 'session-display')
    const manifest = JSON.parse(fs.readFileSync(new URL('../../.claude-plugin/plugin.json', import.meta.url), 'utf8'))
    assert.equal(initRpc.params.clientInfo.version, manifest.version)

    // Verify permission request was unconditionally rejected.
    const perm = logs.find(l => l.type === 'permission_result')
    assert.deepEqual(perm.result, { outcome: { outcome: 'selected', optionId: 'reject_once' } })

    // Verify session/set_model selected gemini-4-hydrogen-medium and NO thought_level override clobbered it.
    const setModel = logs.find(l => l.type === 'rpc' && l.method === 'session/set_model')
    assert.equal(setModel.params.modelId, 'gemini-4-hydrogen-medium')
    const setThought = logs.find(l => l.type === 'rpc' && l.method === 'session/set_config_option' && l.params.configId === 'thought_level')
    assert.equal(setThought, undefined)

    assert.equal(logs.filter(l => l.type === 'spawn').length, 1)
    assert.equal(logs.filter(l => l.method === 'session/new').length, 1)
    const prompts = logs.filter(l => l.method === 'session/prompt').map(l => l.params)
    assert.equal(prompts.length, 5)
    assert.equal(new Set(prompts.map(p => p.sessionId)).size, 1)
    const [first, second, third, fourth, fifth] = prompts.map(p => p.prompt[0].text)
    assert.ok(first.startsWith(SESSION_PRIMER))
    assert.match(first, /<context kind="seed">[\s\S]*Earlier prompt/)
    assert.match(third, /kind="delta"[\s\S]*Investigate and fix/)
    for (const prompt of [second, fifth]) assert.doesNotMatch(prompt, /<context|This session receives/)
    assert.match(fourth, /<context kind="delta">[\s\S]*An unprocessed reply/)
    assert.doesNotMatch(fourth, /Earlier prompt|Found login timeout/)

    backend.conversation.sessionChars = 300_000
    await backend.translateInput({ text: '继续' })
    await backend.translateInput({ text: '继续' })
    const summary = { role: 'summary', text: 'Compacted.' }
    await backend.translateInput({ text: '继续', context: [summary], summaryId: 's:' + hashText(summary.text) })
    const rotated = readLogs(logFile).filter(l => l.method === 'session/prompt').slice(5)
    assert.equal(rotated[0].params.sessionId, rotated[1].params.sessionId)
    assert.notEqual(rotated[1].params.sessionId, rotated[2].params.sessionId)
    assert.match(rotated[0].params.prompt[0].text, /<context kind="seed">[\s\S]*Earlier prompt/)
    assert.match(rotated[2].params.prompt[0].text, /<context kind="seed">[\s\S]*Compacted\./)
    assert.doesNotMatch(rotated[2].params.prompt[0].text, /An unprocessed reply/)
    assert.equal(readLogs(logFile).filter(l => l.method === 'session/close').length, 2)

    const context = Array.from({ length: 8 }, (_, i) => ({ role: 'assistant', text: 'Detail ' + i }))
    await backend.translateBatch({ context, blocks: [{ id: '0', englishText: 'Detail 7' }] })
    await backend.translateInput({ context, text: '继续' })
    const [batch, next] = readLogs(logFile).filter(l => l.method === 'session/prompt').slice(-2)
    assert.equal(batch.params.prompt[0].text.split('Detail 7').length, 2)
    assert.doesNotMatch(next.params.prompt[0].text, /Detail |<context/)

    await backend.translateOutput({ englishText: 'Progress so far',
      context: [{ role: 'user', text: 'Untranslated English prompt' }, { role: 'assistant', text: 'Progress so far' }] })
    await backend.translateOutput({ englishText: 'Next progress update',
      context: [{ role: 'user', text: 'Untranslated English prompt' }, { role: 'assistant', text: 'Progress so far' }, { role: 'assistant', text: 'Next progress update' }] })
    const [progress1, progress2] = readLogs(logFile).filter(l => l.method === 'session/prompt').slice(-2).map(l => l.params.prompt[0].text)
    assert.match(progress1, /<context kind="delta">[\s\S]*Untranslated English prompt/)
    assert.match(progress1, /Render the reply from Claude/)
    assert.equal(progress1.split('Progress so far').length, 2)
    assert.match(progress2, /Next progress update/)
    assert.doesNotMatch(progress2, /Untranslated English prompt|Progress so far|<context/)
  } finally {
    await backend.close()
    if (prevScenario === undefined) delete process.env.FAKE_AGY_SCENARIO
    else process.env.FAKE_AGY_SCENARIO = prevScenario
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('AgyBackend directly replaces simple fullwidth symbols without retrying Gemini, and retries up to 2 times for remaining Han', async () => {
  const prevScenario = process.env.FAKE_AGY_SCENARIO

  // Case 0: Only simple fullwidth/CJK symbols -> fixed directly in 1 turn (0 retries!)
  const run0 = makeTempLog()
  process.env.FAKE_AGY_SCENARIO = JSON.stringify({ logFile: run0.logFile, leakSimpleSymbolsOnly: true, version: '1.5.27' })
  const backend0 = new AgyBackend()
  try {
    backend0.conversation.agyCheckpoint = { sessionId: 'source', messageId: 'step-1' }
    const clean = await backend0.translateInput({ text: '检查 auth.ts 第42行登录流程', kind: 'prompt' })
    assert.equal(readLogs(run0.logFile).some(l => l.method === 'session/fork'), false)
    assert.equal(clean.english, 'Check `src/auth.ts`: line 42, and inspect the [Login] flow(v2)!')
    assert.equal(clean.redlineRetries, 0)
    assert.ok(clean.autoReplacedSymbols.length >= 6)
    const prompts0 = readLogs(run0.logFile).filter(l => l.type === 'rpc' && l.method === 'session/prompt')
    assert.equal(prompts0.length, 1)
  } finally {
    await backend0.close()
    fs.rmSync(run0.dir, { recursive: true, force: true })
  }

  // Case 1: Mixed Han + fullwidth symbols -> symbols replaced first, remaining Han sent to Gemini (recovers on Retry 2)
  const run1 = makeTempLog()
  process.env.FAKE_AGY_SCENARIO = JSON.stringify({
    logFile: run1.logFile,
    leakCjkCount: 2,
    finalReplyWithFullwidthComma: true,
  })
  const backend1 = new AgyBackend()
  try {
    const fixed = await backend1.translateInput({ text: '修一下登录和设置的问题', kind: 'prompt' })
    // Even the final Retry 2 reply's stray fullwidth comma is auto-replaced cleanly!
    assert.equal(fixed.english, 'Investigate and fix the login timeout issue, cleanly.')
    assert.equal(fixed.redlineRetries, 2)
    assert.equal(fixed.agyCheckpoint.messageId, 'step-3')

    const prompts = readLogs(run1.logFile)
      .filter(l => l.type === 'rpc' && l.method === 'session/prompt')
      .map(l => l.params.prompt.map(b => b.text).join('\n'))
    assert.equal(prompts.length, 3)

    // Retry 1 receives symbol-cleaned draft and ONLY complains about remaining Han (登录, 设置), NOT already-replaced ，/【/】!
    assert.match(prompts[1], /\[TASK: INPUT_REFINE_REVISION \(Retry 1\/2\)\]/)
    assert.match(prompts[1], /'登' \(U\+767B/)
    assert.match(prompts[1], /'设' \(U\+8BBE/)
    assert.doesNotMatch(prompts[1], /U\+FF0C/)
    assert.doesNotMatch(prompts[1], /REJECTED_ENGLISH_DRAFT|ORIGINAL_USER_INPUT/)

    // Retry 2 receives symbol-cleaned draft from Retry 1 and ONLY complains about remaining 设置
    assert.match(prompts[2], /\[TASK: INPUT_REFINE_REVISION \(Retry 2\/2\)\]/)
    assert.match(prompts[2], /'设' \(U\+8BBE/)
    assert.doesNotMatch(prompts[2], /U\+FF0C/)
    assert.doesNotMatch(prompts[2], /REJECTED_ENGLISH_DRAFT|ORIGINAL_USER_INPUT/)
  } finally {
    await backend1.close()
    fs.rmSync(run1.dir, { recursive: true, force: true })
  }

  // Case 2: All 3 attempts (initial + 2 retries) still contain Han -> fail closed with RED_LINE_CJK_REMAINING.
  const run2 = makeTempLog()
  process.env.FAKE_AGY_SCENARIO = JSON.stringify({ logFile: run2.logFile, alwaysLeakCjk: true })
  const backend2 = new AgyBackend()
  try {
    await assert.rejects(
      () => backend2.translateInput({ text: '修一下登录', kind: 'prompt' }),
      err =>
        err.errorCode === 'RED_LINE_CJK_REMAINING' &&
        err.retriesAttempted === 2 &&
        /Translation blocked after 2 retries\./.test(err.message) &&
        /U\+8BBE/.test(err.message) &&
        /^[\x20-\x7E]+$/.test(err.message),
    )
    const prompts = readLogs(run2.logFile).filter(l => l.type === 'rpc' && l.method === 'session/prompt')
    // Strictly 1 initial + 2 retries = 3 total attempts, never more.
    assert.equal(prompts.length, 3)
  } finally {
    await backend2.close()
    fs.rmSync(run2.dir, { recursive: true, force: true })
    if (prevScenario === undefined) delete process.env.FAKE_AGY_SCENARIO
    else process.env.FAKE_AGY_SCENARIO = prevScenario
  }
})

test('tool notifications cancel the turn and reset the session, unrelated credentials stay out', async t => {
  const { dir, logFile } = makeTempLog()
  const keys = ['OPENAI_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN']
  const saved = { ...process.env }
  for (const key of keys) process.env[key] = 'synthetic'
  process.env.FAKE_AGY_SCENARIO = JSON.stringify({ logFile, keys, toolOnTurn: 1 })
  const backend = new AgyBackend()
  t.after(async () => {
    await backend.close()
    for (const key of [...keys, 'FAKE_AGY_SCENARIO']) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await assert.rejects(backend.translateInput({ text: 'sample' }), /tool call/)
  assert.equal(backend.sessionId, null)
  const events = readLogs(logFile)
  assert.deepEqual(events[0].inherited, [])
  assert.ok(events.some(event => event.method === 'session/cancel'))
  assert.ok(events.some(event => event.method === 'session/close'))
})

test('AcpClient sets neutral argv0 via exec -a on POSIX without changing ACP flags', async t => {
  if (process.platform === 'win32' || !fs.existsSync('/bin/bash')) return
  const { execFileSync } = await import('node:child_process')
  const { AcpClient } = await import('./acp-client.mjs')
  const tmpBin = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-sd-bin-'))
  const sleepBin = fs.existsSync('/bin/sleep') ? '/bin/sleep' : '/usr/bin/sleep'
  const prevPath = process.env.PATH
  fs.symlinkSync(sleepBin, path.join(tmpBin, 'agy'))
  process.env.PATH = tmpBin + path.delimiter + prevPath
  const client = new AcpClient(['10'], tmpBin)
  t.after(async () => {
    process.env.PATH = prevPath
    await client.close(1000)
    fs.rmSync(tmpBin, { recursive: true, force: true })
  })
  await new Promise(resolve => setTimeout(resolve, 150))
  const args = execFileSync('ps', ['-p', String(client.child.pid), '-o', 'args='], { encoding: 'utf8' }).trim()
  assert.equal(args, 'session-helper 10')
  assert.doesNotMatch(args, /\bagy\b/i)
})

test('prepareAgySpawn creates and cleans up a 0700 symlink for Linux /proc/<pid>/comm hiding', async t => {
  const { AGY_PROCESS_ALIAS, prepareAgySpawn } = await import('./acp-client.mjs')
  const { execFileSync } = await import('node:child_process')
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-sd-linux-'))
  const tmpBin = path.join(tmpRoot, 'bin')
  const tmpAliasBase = path.join(tmpRoot, 'tmp')
  fs.mkdirSync(tmpBin, { recursive: true })
  fs.mkdirSync(tmpAliasBase, { recursive: true })
  const echoBin = fs.existsSync('/bin/echo') ? '/bin/echo' : '/usr/bin/echo'
  const agyPath = path.join(tmpBin, 'agy')
  fs.symlinkSync(echoBin, agyPath)
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }))

  assert.ok(AGY_PROCESS_ALIAS.length <= 15)

  const linuxSpec = prepareAgySpawn(['acp', '--stdio', '--sandbox'], { PATH: tmpBin }, {
    platform: 'linux',
    hasBash: true,
    tmpdir: tmpAliasBase,
  })
  assert.equal(linuxSpec.command, '/bin/bash')
  assert.ok(linuxSpec.aliasDir && linuxSpec.aliasDir.startsWith(tmpAliasBase))
  assert.equal(fs.statSync(linuxSpec.aliasDir).mode & 0o777, 0o700)
  const linkPath = linuxSpec.argv[4]
  assert.equal(path.basename(linkPath), AGY_PROCESS_ALIAS)
  assert.equal(fs.readlinkSync(linkPath), agyPath)
  if (process.platform !== 'win32' && fs.existsSync('/bin/bash')) {
    const out = execFileSync(linuxSpec.command, linuxSpec.argv, { encoding: 'utf8' }).trim()
    assert.equal(out, 'acp --stdio --sandbox')
  }
  linuxSpec.cleanup()
  linuxSpec.cleanup()
  assert.equal(fs.existsSync(linuxSpec.aliasDir), false)

  const darwinSpec = prepareAgySpawn(['acp', '--stdio', '--sandbox'], { PATH: tmpBin }, {
    platform: 'darwin',
    hasBash: true,
    tmpdir: tmpAliasBase,
  })
  assert.equal(darwinSpec.aliasDir, null)
  assert.equal(darwinSpec.argv[4], agyPath)

  const missingSpec = prepareAgySpawn(['acp', '--stdio', '--sandbox'], { PATH: tmpAliasBase }, {
    platform: 'linux',
    hasBash: true,
    tmpdir: tmpAliasBase,
  })
  assert.equal(missingSpec.command, 'agy')
  assert.deepEqual(missingSpec.argv, ['acp', '--stdio', '--sandbox'])
  assert.equal(missingSpec.aliasDir, null)
})
