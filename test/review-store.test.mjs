import assert from 'node:assert/strict'
import test from 'node:test'
import './load-hooks.mjs'
const { BilingualStore, scheduleSave } = await import('../hooks/core/store.ts')

test('outputs retain the latest 400 completions and ignore v1 timelines', () => {
  const store = new BilingualStore()
  store.hydrate({ version: 1, outputs: [{ hash: 'old', status: 'done' }], timeline: [{}] })
  assert.ok(store.outputs.has('old'))
  for (let i = 0; i < 500; i++) store.setOutput({ hash: String(i), status: 'done' })
  assert.equal(store.outputs.size, 400)
  store.setOutput({ hash: '100', status: 'done' })
  store.setOutput({ hash: '500', status: 'done' })
  assert.ok(store.outputs.has('100') && !store.outputs.has('101'))
  assert.equal(store.serialize().version, 2)
  assert.ok(!('timeline' in store.serialize()))
})

test('a burst of saves writes one snapshot after 800ms', async () => {
  const store = new BilingualStore()
  store.sessionId = 's'
  store.dataDirPromise = Promise.resolve('/mock')
  const sleeps = []
  const writes = []
  const $ = {
    clock: { sleep: ms => new Promise(resolve => sleeps.push({ ms, resolve })) },
    fs: { write: async (_, text) => writes.push(JSON.parse(text)), rename: async () => {} },
  }
  for (let i = 0; i < 10; i++) {
    store.setOutput({ hash: String(i), status: 'done' })
    scheduleSave($, store)
  }
  for (const { ms, resolve } of sleeps) {
    assert.equal(ms, 800)
    resolve()
    await Promise.resolve()
    await store.saving
  }
  assert.equal(writes.length, 1)
  assert.equal(writes[0].outputs.length, 10)
})

test('rewind retains English prompts inside user rows with attachments', () => {
  const store = new BilingualStore()
  store.setInput({ hash: 'kept', refinedEnglish: 'Inspect the screenshot.' })
  store.setInput({ hash: 'gone', refinedEnglish: 'Different prompt' })
  store.pruneToMessages([
    { role: 'user', text: '[image]\nInspect the screenshot.\n[attachment]' },
    { role: 'assistant', text: 'Different prompt' },
  ])
  assert.deepEqual([...store.inputs.keys()], ['kept'])
})

test('rewind retains individual assistant blocks and only the surviving question translations', async () => {
  const { questionKey } = await import('../hooks/core/store.ts')
  const { hashText } = await import('../hooks/core/text-guard.ts')
  const store = new BilingualStore()
  for (const english of ['First', 'Second', 'Gone']) {
    store.setOutput({ english, hash: hashText(english), status: 'done' })
  }
  const questions = [{ question: 'Which one?' }]
  for (const hash of [questionKey(questions), 'removed']) store.setQuestions({ hash, status: 'done' })
  store.pruneToMessages([{ role: 'assistant', text: 'First\nSecond',
    toolUses: [{ tool: 'AskUserQuestion', input: { questions } }] }])
  assert.deepEqual([...store.outputs.keys()], ['First', 'Second'].map(hashText))
  assert.deepEqual([...store.questions.keys()], [questionKey(questions)])
})

test('large snapshots stay within the host UTF-8 write limit and retain drafts and newest views', async () => {
  const { saveBilingualStore } = await import('../hooks/core/store.ts')
  const store = new BilingualStore()
  store.sessionId = 's'
  store.dataDirPromise = Promise.resolve('/mock')
  store.setInput({ hash: 'draft', rawInput: '输入' })
  for (let i = 0; i < 200; i++) {
    store.setOutput({ hash: String(i), status: 'done', zh: '字'.repeat(8000) })
  }
  store.setOutput({ hash: 'skip', status: 'done', model: 'skip', zh: 'OK' })
  let saved
  await saveBilingualStore({ fs: {
    write: async (_, text) => { saved = text },
    rename: async () => {},
  } }, store)
  assert.ok(Buffer.byteLength(saved) <= 4 * 1024 * 1024)
  const { inputs, outputs } = JSON.parse(saved)
  assert.equal(inputs[0].rawInput, '输入')
  assert.equal(outputs.at(-1).hash, '199')
  assert.equal(store.outputs.size, 200)
})

test('a returning session waits for its save and merges writes made during restore', async () => {
  const { saveBilingualStore, loadBilingualStore } = await import('../hooks/core/store.ts')
  const previous = new BilingualStore()
  previous.sessionId = 'same'
  previous.setInput({ hash: 'old' })
  const write = Promise.withResolvers()
  let saved
  const $ = { process: { hookEnv: async () => ({ CLAUDE_PLUGIN_DATA: '/mock' }) },
    fs: { write: async (_, data) => { await write.promise; saved = data }, rename: async () => {}, read: async () => saved } }
  const saving = saveBilingualStore($, previous)
  const current = new BilingualStore()
  const loading = loadBilingualStore($, current, 'same')
  current.setInput({ hash: 'new' })
  write.resolve()
  await Promise.all([saving, loading])
  assert.deepEqual([...current.inputs.keys()], ['old', 'new'])
  assert.ok(current.dirty)
})

test('pending views cannot evict completed views or dirty the snapshot', () => {
  const store = new BilingualStore()
  store.setOutput({ hash: 'kept', status: 'done' })
  store.dirty = false
  for (let i = 0; i < 500; i++) store.setOutput({ hash: String(i), status: 'pending' })
  store.setOutput({ hash: 'skip', status: 'done', model: 'skip' })
  assert.deepEqual([...store.outputs.keys()], ['kept'])
  assert.equal(store.dirty, false)
})

test('summary and body views remain independent during translation, restore and rewind', async () => {
  const { hashText } = await import('../hooks/core/text-guard.ts')
  const hash = hashText('same')
  const store = new BilingualStore()
  store.setOutput({ hash, status: 'done', zh: '正文' })
  store.setOutput({ hash, status: 'pending', isSummary: true })
  assert.equal(store.getOutput(hash).zh, '正文')
  assert.equal(store.getOutput(hash, true).status, 'pending')
  store.setOutput({ hash, status: 'done', isSummary: true, zh: '摘要' })
  const restored = new BilingualStore()
  restored.hydrate(store.serialize())
  restored.pruneToMessages([{ role: 'assistant', text: 'same' }])
  assert.equal(restored.getOutput(hash).zh, '正文')
  assert.equal(restored.getOutput(hash, true).zh, '摘要')
})
