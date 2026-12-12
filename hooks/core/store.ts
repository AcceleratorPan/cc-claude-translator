import { hashTextCached } from './cjk'
import type { $, ContextEntry, OutputRecord, PromptRecord, QuestionRecord } from './types'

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
  readonly outputs = new Map<string, OutputRecord>()
  readonly questions = new Map<string, QuestionRecord>()
  saveGeneration = 0
  sessionId = ''
  cursor?: string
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

  setOutput(record: OutputRecord) {
    if (record.status === 'done') this.outputs.delete(record.hash)
    this.outputs.set(record.hash, record)
    this.trim()
    if (record.status === 'done') this.dirty = true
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
    for (const hash of [...this.outputs.keys()]) {
      if (!liveAssistantHashes.has(hash)) this.outputs.delete(hash)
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
    this.inputs.clear()
    this.outputs.clear()
    this.questions.clear()
    this.opening = []
    this.summary = undefined
    if (!data || (data.version !== 1 && data.version !== 2)) return
    this.opening = data.opening ?? []
    this.summary = data.summary
    for (const rec of data.inputs ?? []) {
      if (rec?.hash) this.inputs.set(rec.hash, rec)
    }
    for (const rec of data.outputs ?? []) {
      if (rec?.hash) this.outputs.set(rec.hash, rec)
    }
    for (const rec of data.questions ?? []) {
      if (rec?.hash) this.questions.set(rec.hash, rec)
    }
    this.trim()
    this.dirty = false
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

export async function loadBilingualStore($: $, store: BilingualStore, sessionId: string) {
  store.sessionId = sessionId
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
    store.hydrate(undefined)
  }
}

export function scheduleSave($: $, store: BilingualStore, delayMs = 800) {
  const generation = ++store.saveGeneration
  void $.clock.sleep(delayMs).then(() => {
    if (generation === store.saveGeneration) return saveBilingualStore($, store)
  }).catch(() => undefined)
}

export function saveBilingualStore($: $, store: BilingualStore): Promise<void> {
  store.saveGeneration++
  if (store.saving) return store.saving
  if (!store.dirty || !store.sessionId) return Promise.resolve()

  const sessionId = store.sessionId
  store.saving = (async () => {
    const dir = await (store.dataDirPromise ??= resolveDataDir($))
    if (!dir) return
    const file = `${dir}/sessions/${encodeURIComponent(sessionId)}.json`
    while (store.dirty) {
      store.dirty = false
      await replaceFile($, file, encodeSnapshot(store.serialize()))
    }
  })().catch(() => {
    store.dirty = true
  }).finally(() => {
    store.saving = undefined
  })
  return store.saving
}
