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
