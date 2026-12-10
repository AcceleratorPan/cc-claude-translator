import { hashText } from './cjk'
import type { $, OutputRecord, PromptRecord, QuestionRecord, TimelineItem } from './types'

const MAX_RECORDS = 400

type SerializedStore = {
  version: 1
  inputs: PromptRecord[]
  outputs: OutputRecord[]
  questions: QuestionRecord[]
  timeline: TimelineItem[]
}

function ignoreMissingFile(err: unknown) {
  if (!(err instanceof Error) || (!('code' in err && err.code === 'ENOENT') && !err.message.endsWith(' failed: ENOENT'))) {
    throw err
  }
}

async function resolveDataDir($: $): Promise<string | undefined> {
  try {
    const dir = (await $.process.hookEnv()).CLAUDE_PLUGIN_DATA
    if (!dir) return undefined
    const probe = `${dir}/sessions/.probe-${crypto.randomUUID()}`
    await $.fs.rename(probe, `${probe}.dst`).catch(ignoreMissingFile)
    await $.fs.remove(probe).catch(ignoreMissingFile)
    return dir
  } catch (err) {
    if (err instanceof TypeError && /^\$\.(?:process\.hookEnv|fs\.(?:rename|remove)) is not a function(?:\.|$)/.test(err.message)) {
      return undefined
    }
    return undefined
  }
}

async function replaceFile($: $, filePath: string, text: string) {
  const temp = `${filePath}.${crypto.randomUUID()}.tmp`
  try {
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
 * Isolated bilingual translation cache stored strictly under CLAUDE_PLUGIN_DATA (or $.store),
 * completely outside Claude Code's .jsonl transcript and workspace.
 */
export class BilingualStore {
  readonly inputs = new Map<string, PromptRecord>()
  readonly outputs = new Map<string, OutputRecord>()
  readonly questions = new Map<string, QuestionRecord>()
  timeline: TimelineItem[] = []
  sessionId = ''
  dataDirPromise?: Promise<string | undefined>
  dirty = false
  saveChain: Promise<void> = Promise.resolve()

  setInput(record: PromptRecord) {
    this.inputs.set(record.hash, record)
    this.pushTimeline({ id: `u:${record.hash}`, kind: 'user', hash: record.hash, ts: record.ts })
    this.trim()
    this.dirty = true
  }

  getInputByText(englishText: string): PromptRecord | undefined {
    return this.inputs.get(hashText(englishText))
  }

  setOutput(record: OutputRecord) {
    const existed = this.outputs.has(record.hash)
    this.outputs.set(record.hash, record)
    if (!existed) {
      this.pushTimeline({ id: `a:${record.hash}`, kind: 'assistant', hash: record.hash, ts: record.ts })
    }
    this.trim()
    if (record.status === 'done') this.dirty = true
  }

  getOutputByText(englishText: string): OutputRecord | undefined {
    return this.outputs.get(hashText(englishText))
  }

  setQuestions(record: QuestionRecord) {
    this.questions.set(record.hash, record)
    this.trim()
    if (record.status === 'done') this.dirty = true
  }

  getQuestionsByKey(key: string): QuestionRecord | undefined {
    return this.questions.get(key)
  }

  private pushTimeline(item: TimelineItem) {
    const idx = this.timeline.findIndex(existing => existing.id === item.id)
    if (idx >= 0) this.timeline[idx] = item
    else this.timeline.push(item)
  }

  private trim() {
    while (this.inputs.size > MAX_RECORDS) {
      const oldest = this.inputs.keys().next().value
      if (oldest === undefined) break
      this.inputs.delete(oldest)
    }
    while (this.outputs.size > MAX_RECORDS) {
      const oldest = this.outputs.keys().next().value
      if (oldest === undefined) break
      this.outputs.delete(oldest)
    }
    while (this.questions.size > 100) {
      const oldest = this.questions.keys().next().value
      if (oldest === undefined) break
      this.questions.delete(oldest)
    }
    if (this.timeline.length > MAX_RECORDS * 2) {
      this.timeline = this.timeline.slice(-MAX_RECORDS * 2)
    }
  }

  clearMemory() {
    this.inputs.clear()
    this.outputs.clear()
    this.questions.clear()
    this.timeline = []
    this.dirty = true
  }

  pruneToMessages(messages: readonly { role: string; text: string }[]) {
    const liveUserHashes = new Set<string>()
    const liveAssistantHashes = new Set<string>()
    for (const msg of messages) {
      if (!msg.text?.trim()) continue
      const h = hashText(msg.text)
      if (msg.role === 'user') liveUserHashes.add(h)
      else if (msg.role === 'assistant') liveAssistantHashes.add(h)
    }
    for (const hash of [...this.inputs.keys()]) {
      if (!liveUserHashes.has(hash)) this.inputs.delete(hash)
    }
    for (const hash of [...this.outputs.keys()]) {
      if (!liveAssistantHashes.has(hash)) this.outputs.delete(hash)
    }
    this.timeline = this.timeline.filter(item =>
      item.kind === 'user' ? liveUserHashes.has(item.hash) : liveAssistantHashes.has(item.hash),
    )
    this.dirty = true
  }

  serialize(): SerializedStore {
    return {
      version: 1,
      inputs: [...this.inputs.values()],
      outputs: [...this.outputs.values()].filter(o => o.status === 'done'),
      questions: [...this.questions.values()].filter(q => q.status === 'done'),
      timeline: this.timeline.filter(item =>
        item.kind === 'user' ? this.inputs.has(item.hash) : this.outputs.get(item.hash)?.status === 'done',
      ),
    }
  }

  hydrate(data: SerializedStore | undefined) {
    this.inputs.clear()
    this.outputs.clear()
    this.questions.clear()
    this.timeline = []
    if (!data || data.version !== 1) return
    for (const rec of data.inputs ?? []) {
      if (rec?.hash) this.inputs.set(rec.hash, rec)
    }
    for (const rec of data.outputs ?? []) {
      if (rec?.hash) this.outputs.set(rec.hash, rec)
    }
    for (const rec of data.questions ?? []) {
      if (rec?.hash) this.questions.set(rec.hash, rec)
    }
    if (Array.isArray(data.timeline)) {
      this.timeline = data.timeline
    }
    this.dirty = false
  }
}

export async function loadBilingualStore($: $, store: BilingualStore, sessionId: string) {
  store.sessionId = sessionId
  const dir = await (store.dataDirPromise ??= resolveDataDir($))
  try {
    if (dir) {
      const file = `${dir}/sessions/${encodeURIComponent(sessionId)}.json`
      const raw = await $.fs.read(file).catch(err => {
        ignoreMissingFile(err)
        return undefined
      })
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

export async function saveBilingualStore($: $, store: BilingualStore) {
  if (!store.dirty || !store.sessionId) return
  const sessionId = store.sessionId
  const snapshot = store.serialize()
  store.dirty = false
  store.saveChain = store.saveChain
    .then(async () => {
      const dir = await (store.dataDirPromise ??= resolveDataDir($))
      if (dir) {
        const file = `${dir}/sessions/${encodeURIComponent(sessionId)}.json`
        await replaceFile($, file, JSON.stringify(snapshot))
        return
      }
      await $.store.set(`session:${sessionId}`, snapshot)
    })
    .catch(() => {
      // Persistence errors must never interrupt Claude Code.
    })
  await store.saveChain
}
