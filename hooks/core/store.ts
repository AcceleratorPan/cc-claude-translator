import type { SessionMessage } from 'claude-code'
import { hashTextCached } from './text-guard'
import type { $, ContextEntry, OutputRecord, PromptRecord, QuestionRecord } from './types'

export function outputKey(hash: string, isSummary?: boolean) {
  return isSummary ? 's:' + hash : hash
}

export function questionKey(questions: unknown[]) {
  return hashTextCached(`multiline:${JSON.stringify(questions)}`)
}

function inputKey(record: PromptRecord) {
  return record.uuid ?? record.hash
}

const MAX_RECORDS = 400
const MAX_WRITE_BYTES = 4 * 1024 * 1024
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function trimMap<K, V>(map: Map<K, V>, max: number) {
  while (map.size > max) map.delete(map.keys().next().value!)
}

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
  pendingInput?: PromptRecord
  readonly active = new Map<string, OutputRecord>()
  readonly outputs = new Map<string, OutputRecord>()
  readonly questions = new Map<string, QuestionRecord>()
  saveTimer?: AbortController
  sessionId = ''
  contextEpoch = 0
  cursor?: string
  truncated = false
  recent: Array<ContextEntry & { uuid?: string }> = []
  opening: ContextEntry[] = []
  summary?: string
  dataDirPromise?: Promise<string | undefined>
  dirty = false
  saving?: Promise<void>

  setInput(record: PromptRecord) {
    this.inputs.set(inputKey(record), record)
    trimMap(this.inputs, MAX_RECORDS)
    this.dirty = true
  }

  // A queued row can be appended after prompt.submit has already returned.
  bindInput(text: string, uuid: string) {
    if (this.pendingInput?.refinedEnglish === text) {
      this.pendingInput.uuid = uuid
    } else {
      const record = this.getInputByText(text)
      if (!record) return
      this.inputs.delete(record.hash)
      this.setInput({ ...record, uuid })
    }
  }

  getInputByText(englishText: string, uuid?: string): PromptRecord | undefined {
    if (!this.inputs.size) return undefined
    return (uuid ? this.inputs.get(uuid) : undefined) ?? this.inputs.get(hashTextCached(englishText))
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
    trimMap(this.outputs, MAX_RECORDS)
    this.dirty = true
  }

  setQuestions(record: QuestionRecord) {
    this.questions.set(record.hash, record)
    trimMap(this.questions, 100)
    if (record.status === 'done') this.dirty = true
  }

  pruneToMessages(messages: readonly SessionMessage[], summaryHashes?: Set<string>) {
    const liveUsers = new Set<string>()
    const userTexts: string[] = []
    const liveAssistantHashes = new Set<string>()
    const multiline: string[] = []
    const liveQuestions = new Set<string>()
    for (const msg of messages) {
      if (msg.role === 'user') {
        if (msg.handle) liveUsers.add(msg.handle)
        if (msg.text) userTexts.push(msg.text)
      } else {
        if (msg.text) {
          liveAssistantHashes.add(hashTextCached(msg.text))
          if (msg.text.includes('\n')) multiline.push('\n' + msg.text + '\n')
        }
        for (const use of msg.toolUses ?? []) {
          if (use.tool === 'AskUserQuestion' && Array.isArray(use.input.questions)) {
            liveQuestions.add(questionKey(use.input.questions))
          }
        }
      }
    }
    for (const [key, record] of this.inputs) {
      const kept = record.uuid ? liveUsers.has(record.uuid) : userTexts.some(text => text.includes(record.refinedEnglish))
      if (!kept) this.inputs.delete(key)
    }
    for (const [key, record] of this.outputs) {
      if (liveAssistantHashes.has(record.hash) || (record.isSummary && summaryHashes?.has(record.hash))) continue
      // SessionMessage joins text blocks, but each block has its own translation.
      const block = '\n' + record.english + '\n'
      if (!multiline.some(text => text.includes(block))) this.outputs.delete(key)
    }
    for (const key of this.questions.keys()) if (!liveQuestions.has(key)) this.questions.delete(key)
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
      const fresh = map.size ? [...map.values()] : []
      if (fresh.length) map.clear()
      for (const rec of records ?? []) if (rec?.hash) map.set(key(rec), rec)
      for (const rec of fresh) {
        const k = key(rec)
        map.delete(k)
        map.set(k, rec)
      }
    }
    merge(this.inputs, data.inputs, inputKey)
    merge(this.outputs, data.outputs, rec => outputKey(rec.hash, rec.isSummary))
    merge(this.questions, data.questions)
    trimMap(this.inputs, MAX_RECORDS)
    trimMap(this.outputs, MAX_RECORDS)
    trimMap(this.questions, 100)
  }
}

function encodeSnapshot(snapshot: SerializedStore) {
  const json = JSON.stringify(snapshot)
  if (json.length * 3 <= MAX_WRITE_BYTES) return json
  let excess = textEncoder.encode(json).length - MAX_WRITE_BYTES
  if (excess <= 0) return json
  // Drop older views from the disk copy first, preserving original drafts where possible.
  for (const records of [snapshot.outputs, snapshot.questions, snapshot.inputs]) {
    let drop = 0
    while (excess > 0 && drop < records.length) {
      const item = records[drop++]
      excess -= textEncoder.encode(JSON.stringify(item)).length + (drop < records.length ? 1 : 0)
    }
    if (drop) records.splice(0, drop)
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
      const bin = atob(base64)
      for (let i = 0; i < bin.length; i++) bytes[offset + i] = bin.charCodeAt(i)
    }
    return textDecoder.decode(bytes)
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

// Older snapshots used temporary queue IDs. Verify the final row in both transcripts.
async function repairQueueIds($: $, parentId: string, inputs: PromptRecord[], users: Map<string, string>) {
  const texts = new Set(users.values())
  const candidates = inputs.filter(input => input.uuid && !users.has(input.uuid) && texts.has(input.refinedEnglish))
  if (!candidates.length) return
  const parent = await $.session.messages({ id: parentId }).catch(() => undefined)
  if (!Array.isArray(parent)) return
  for (const input of candidates) {
    if (inputs.some(other => other !== input && other.refinedEnglish === input.refinedEnglish)) continue
    const matches = parent.filter(row => row.role === 'user' && !row.toolResults?.length && row.text === input.refinedEnglish)
    const uuid = matches.length === 1 && matches[0]?.handle
    if (uuid && users.get(uuid) === input.refinedEnglish) input.uuid = uuid
  }
}

async function readStore($: $, store: BilingualStore, sessionId: string) {
  const dir = await (store.dataDirPromise ??= resolveDataDir($))
  try {
    const name = encodeURIComponent(sessionId) + '.json'
    const raw = dir && await readSnapshot($, `${dir}/sessions/${name}`)
    const snapshot = raw ? JSON.parse(raw) : await $.store.get(`session:${sessionId}`).catch(() => undefined)
    store.hydrate(snapshot)
    if (!dir || store.inputs.size) return

    // --fork-session preserves message UUIDs but starts with a new session ID.
    const files = (await $.fs.list(dir + '/sessions'))
      .filter(file => file.name !== name && file.name.endsWith('.json'))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    if (!files.length) return
    const rows = await $.session.messages({ id: sessionId })
    if (!Array.isArray(rows)) return
    const users = new Map<string, string>()
    for (const row of rows) {
      if (row.role === 'user' && row.handle && !row.toolResults?.length) users.set(row.handle, row.text)
    }
    if (!users.size) return
    for (const file of files) {
      let data: SerializedStore
      try {
        const source = await readSnapshot($, `${dir}/sessions/${file.name}`)
        if (!source) continue
        data = JSON.parse(source)
      } catch {
        continue
      }
      if (!data.inputs?.some(input => input.uuid && users.get(input.uuid) === input.refinedEnglish)) continue

      let parentId = file.name.slice(0, -5)
      try { parentId = decodeURIComponent(parentId) } catch {}
      await repairQueueIds($, parentId, data.inputs, users)
      const inherited = new BilingualStore()
      inherited.hydrate({ ...data, opening: [], summary: undefined })
      inherited.pruneToMessages(rows)
      store.hydrate(inherited.serialize())
      store.dirty = true
      break
    }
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
