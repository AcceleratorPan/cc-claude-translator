import { hashTextCached } from './cjk'
import type { $, ContextEntry, OutputRecord, PromptRecord, QuestionRecord } from './types'

export function outputKey(hash: string, isSummary?: boolean) {
  return isSummary ? 's:' + hash : hash
}

const MAX_RECORDS = 400
const MAX_WRITE_BYTES = 4 * 1024 * 1024

type SerializedStore = {
  version: 2
  opening?: ContextEntry[]
  summary?: string
  inputs: PromptRecord[]
  outputs: OutputRecord[]
  questions: QuestionRecord[]
}

async function resolveDataDir($: $): Promise<string | undefined> {
  return (await $.process.hookEnv().catch(() => undefined))?.CLAUDE_PLUGIN_DATA
}

async function replaceFile($: $, filePath: string, text: string) {
  const temp = `${filePath}.${crypto.randomUUID()}.tmp`
  try {
    // The host creates the sessions directory on first write.
    await $.fs.write(temp, text)
    await $.fs.rename(temp, filePath)
  } catch (err) {
    try {
      await $.fs.remove(temp)
    } catch {}
    throw err
  }
}

/**
 * Bilingual cache under CLAUDE_PLUGIN_DATA, separate from Claude Code's transcript and the workspace.
 */
export class BilingualStore {
  readonly inputs = new Map<string, PromptRecord>()
  readonly active = new Map<string, OutputRecord>()
  readonly outputs = new Map<string, OutputRecord>()
  readonly questions = new Map<string, QuestionRecord>()
  saveTimer?: AbortController
  sessionId = ''
  cursor?: string
  truncated = false
  recent: ContextEntry[] = []
  opening: ContextEntry[] = []
  summary?: string
  dataDirPromise?: Promise<string | undefined>
  dirty = false
  saving?: Promise<void>

  setInput(record: PromptRecord) {
    this.inputs.set(record.hash, record)
    this.trim()
    this.dirty = true
  }

  getInputByText(englishText: string): PromptRecord | undefined {
    return this.inputs.get(hashTextCached(englishText))
  }

  getOutput(hash: string, isSummary?: boolean) {
    const key = outputKey(hash, isSummary)
    return this.active.get(key) ?? this.outputs.get(key)
  }

  setOutput(record: OutputRecord) {
    if (record.model === 'skip') return
    const key = outputKey(record.hash, record.isSummary)
    if (record.status !== 'done') {
      this.active.set(key, record)
      return
    }
    this.active.delete(key)
    this.outputs.delete(key)
    this.outputs.set(key, record)
    this.trim()
    this.dirty = true
  }

  setQuestions(record: QuestionRecord) {
    this.questions.set(record.hash, record)
    this.trim()
    if (record.status === 'done') this.dirty = true
  }

  getQuestionsByKey(key: string): QuestionRecord | undefined {
    return this.questions.get(key)
  }

  private trim() {
    while (this.inputs.size > MAX_RECORDS) {
      const oldest = this.inputs.keys().next().value
      if (oldest === undefined) break
      this.inputs.delete(oldest)
    }
    while (this.outputs.size > MAX_RECORDS) this.outputs.delete(this.outputs.keys().next().value!)
    while (this.questions.size > 100) {
      const oldest = this.questions.keys().next().value
      if (oldest === undefined) break
      this.questions.delete(oldest)
    }
  }

  pruneToMessages(messages: readonly { role: string; text: string }[]) {
    const liveUserHashes = new Set<string>()
    const userTexts: string[] = []
    const liveAssistantHashes = new Set<string>()
    for (const msg of messages) {
      if (!msg.text?.trim()) continue
      const h = hashTextCached(msg.text)
      if (msg.role === 'user') {
        liveUserHashes.add(h)
        userTexts.push(msg.text)
      } else if (msg.role === 'assistant') liveAssistantHashes.add(h)
    }
    for (const [hash, record] of this.inputs) {
      if (!liveUserHashes.has(hash) && !userTexts.some(text => text.includes(record.refinedEnglish))) {
        this.inputs.delete(hash)
      }
    }
    for (const [key, record] of this.outputs) {
      if (!liveAssistantHashes.has(record.hash)) this.outputs.delete(key)
    }
    this.dirty = true
  }

  serialize(): SerializedStore {
    return {
      version: 2,
      opening: this.opening,
      summary: this.summary,
      inputs: [...this.inputs.values()],
      outputs: [...this.outputs.values()].filter(o => o.status === 'done' && o.model !== 'skip'),
      questions: [...this.questions.values()].filter(q => q.status === 'done'),
    }
  }

  hydrate(data: (Omit<SerializedStore, 'version'> & { version: 1 | 2 }) | undefined) {
    if (!data || (data.version !== 1 && data.version !== 2)) return
    if (!this.opening.length) this.opening = data.opening ?? []
    this.summary ??= data.summary
    function merge<T extends { hash: string }>(map: Map<string, T>, records: T[], key = (rec: T) => rec.hash) {
      const fresh = [...map.values()]
      map.clear()
      for (const rec of records ?? []) if (rec?.hash) map.set(key(rec), rec)
      for (const rec of fresh) {
        map.delete(key(rec))
        map.set(key(rec), rec)
      }
    }
    merge(this.inputs, data.inputs)
    merge(this.outputs, data.outputs, rec => outputKey(rec.hash, rec.isSummary))
    merge(this.questions, data.questions)
    this.trim()
  }
}

function encodeSnapshot(snapshot: SerializedStore) {
  const json = JSON.stringify(snapshot)
  if (json.length * 3 <= MAX_WRITE_BYTES) return json
  const encoder = new TextEncoder()
  let excess = encoder.encode(json).length - MAX_WRITE_BYTES
  if (excess <= 0) return json
  // Drop older views from the disk copy first, preserving original drafts where possible.
  for (const records of [snapshot.outputs, snapshot.questions, snapshot.inputs]) {
    while (excess > 0 && records.length) {
      excess -= encoder.encode(JSON.stringify(records.shift())).length + (records.length ? 1 : 0)
    }
  }
  return JSON.stringify(snapshot)
}

async function readSnapshot($: $, file: string): Promise<string | undefined> {
  try {
    return await $.fs.read(file)
  } catch {
    const chunkSize = 3 * 1024 * 1024
    const stat = await $.fs.stat(file).catch(() => undefined)
    if (!stat || stat.size <= MAX_WRITE_BYTES) return undefined
    const bytes = new Uint8Array(stat.size)
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      const { base64 } = await $.fs.read(file, { as: 'bytes', offset, length: chunkSize })
      bytes.set(Uint8Array.from(atob(base64), char => char.charCodeAt(0)), offset)
    }
    return new TextDecoder().decode(bytes)
  }
}

const sessionIO = new Map<string, Promise<void>>()

function serializeIO(id: string, work: () => Promise<void>) {
  const job = (sessionIO.get(id) ?? Promise.resolve()).then(work).finally(() => {
    if (sessionIO.get(id) === job) sessionIO.delete(id)
  })
  sessionIO.set(id, job)
  return job
}

export function loadBilingualStore($: $, store: BilingualStore, sessionId: string) {
  store.sessionId = sessionId
  return serializeIO(sessionId, () => readStore($, store, sessionId))
}

async function readStore($: $, store: BilingualStore, sessionId: string) {
  const dir = await (store.dataDirPromise ??= resolveDataDir($))
  try {
    if (dir) {
      const file = `${dir}/sessions/${encodeURIComponent(sessionId)}.json`
      const raw = await readSnapshot($, file)
      if (raw) {
        store.hydrate(JSON.parse(raw) as SerializedStore)
        return
      }
    }
    const fallback = (await $.store.get(`session:${sessionId}`).catch(() => undefined)) as SerializedStore | undefined
    store.hydrate(fallback)
  } catch {
    // No readable snapshot. Keep records written during the load.
  }
}

export function scheduleSave($: $, store: BilingualStore, delayMs = 800) {
  if (!store.dirty) return
  store.saveTimer?.abort()
  const timer = store.saveTimer = new AbortController()
  void $.clock.sleep(delayMs, { signal: timer.signal }).then(() => {
    if (!timer.signal.aborted) return saveBilingualStore($, store)
  }).catch(() => undefined)
}

export function saveBilingualStore($: $, store: BilingualStore): Promise<void> {
  store.saveTimer?.abort()
  store.saveTimer = undefined
  if (store.saving) return store.saving
  if (!store.dirty || !store.sessionId) return Promise.resolve()

  const sessionId = store.sessionId
  store.saving = serializeIO(sessionId, async () => {
    const dir = await (store.dataDirPromise ??= resolveDataDir($))
    if (!dir) return
    const file = `${dir}/sessions/${encodeURIComponent(sessionId)}.json`
    while (store.dirty) {
      store.dirty = false
      try {
        await replaceFile($, file, encodeSnapshot(store.serialize()))
      } catch {
        store.dirty = true
        break
      }
    }
  }).finally(() => {
    store.saving = undefined
  })
  return store.saving
}
