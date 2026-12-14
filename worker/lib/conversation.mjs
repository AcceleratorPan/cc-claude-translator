import { hashText } from './text-guard.mjs'

function excerpt(text) {
  if (text.length <= 1500) return text
  return text.slice(0, 1050) + '\n…\n' + text.slice(-447)
}

const VALID_ROLES = new Set(['user', 'assistant', 'summary'])
const SNAPSHOT_WRAPPER_LEN = '<context kind="snapshot">\n\n</context>'.length

function entryLength(entry) {
  return entry.role.length + 4 + entry.text.length
}

function contextBlock(kind, entries, omitted = 0) {
  const lines = entries.map(({ role, text }) => `[${role}]: ${text}`)
  if (omitted) lines.unshift(`[${omitted} earlier messages omitted]`)
  return lines.length ? `<context kind="${kind}">\n${lines.join('\n\n')}\n</context>` : ''
}

export function addTokens(total, usage) {
  if (!total || !usage) return total ?? usage
  for (const key in usage) total[key] = (total[key] ?? 0) + usage[key]
  return total
}

function suppliedIds(request) {
  const supplied = new Set(request.batchIds ?? request.blocks?.map(block => 'a:' + hashText(block.englishText)))
  if (request.englishText) supplied.add('a:' + hashText(request.englishText))
  if (request.text) supplied.add('u:' + hashText(request.text))
  return supplied
}

export class ConversationContext {
  constructor(id, { rotateChars = 60_000, rotateInputTokens = 24_000 } = {}) {
    this.rotateChars = rotateChars
    this.rotateInputTokens = rotateInputTokens
    this.id = id
    this.closed = false
    this.ring = []
    this.opening = []
    this.summary = null
    this.summaryId = null
    this.resetWindow()
  }

  resetWindow() {
    this.fed = new Set()
    this.seeded = false
    this.sessionChars = 0
    this.rotate = false
  }

  remember(entry) {
    const idx = this.ring.findIndex(row => row.id === entry.id)
    if (idx >= 0) this.ring.splice(idx, 1)
    this.ring.push(entry)
    if (this.ring.length > 40) this.ring.shift()
  }

  observe(context = [], summaryId, backend) {
    if (this.backend && this.backend !== backend) this.rotate = true
    this.backend = backend
    const entries = new Map()
    const summary = context.find(row => row?.role === 'summary' && row.text?.trim())
    if (summary) summaryId ??= summary.id?.startsWith('s:') ? summary.id : 's:' + (summary.id || hashText(summary.text))
    if (summaryId !== undefined && summaryId !== this.summaryId) {
      if (!this.fed.has(summaryId)) {
        this.rotate ||= this.seeded
        this.ring = []
        this.summary = null
      }
      this.summaryId = summaryId
    }
    for (const row of context) {
      if (!VALID_ROLES.has(row?.role) || typeof row.text !== 'string' || !row.text.trim()) continue
      const prefix = row.role[0] + ':'
      const id = row.id?.startsWith(prefix) ? row.id : prefix + (row.id || hashText(row.text))
      const entry = { id, role: row.role, text: excerpt(row.text) }
      if (row.role === 'summary') {
        this.summary = entry
        continue
      }
      if (row.opening && !this.opening.some(opening => opening.id === id) && this.opening.length < 2) {
        this.opening.push(entry)
      }
      if (row.role === 'assistant' && Array.isArray(row.blockIds) && row.blockIds.length) {
        const blocks = row.blockIds.map(hash => 'a:' + hash)
        if (blocks.every(block => this.fed.has(block))) this.fed.add(id)
        this.ring = this.ring.filter(entry => !blocks.includes(entry.id))
      }
      entries.set(id, entry)
      this.remember(entry)
    }
    return [...entries.values()]
  }

  prepare(entries, request) {
    // The task itself supplies these texts, including blocks in later batch groups.
    const supplied = suppliedIds(request)
    const needed = entry => !supplied.has(entry.id) && !this.fed.has(entry.id)
    const fresh = entries.filter(needed)
    // Advance past omitted rows too, otherwise the next turn backfills older context out of order.
    const ids = fresh.map(entry => entry.id)
    if (!this.seeded) {
      const openingIds = new Set(this.opening.map(entry => entry.id))
      const selected = [
        ...(this.summary ? [this.summary] : []),
        ...this.opening.filter(needed),
        ...this.ring.filter(entry => !openingIds.has(entry.id) && needed(entry)).slice(-4),
      ]
      return { seed: contextBlock('seed', selected), delta: '', ids: [...new Set([...ids, ...selected.map(entry => entry.id)])] }
    }
    const selected = fresh.slice(-6)
    return { seed: '', delta: contextBlock('delta', selected, fresh.length - selected.length), ids }
  }

  apiContext(request) {
    const supplied = suppliedIds(request)
    const selected = [...this.opening, ...(this.summary ? [this.summary] : [])].filter(entry => !supplied.has(entry.id))
    const ids = new Set(selected.map(entry => entry.id))
    let totalLen = selected.length ? SNAPSHOT_WRAPPER_LEN - 2 : 0
    for (const entry of selected) totalLen += 2 + entryLength(entry)
    const recent = []
    for (let i = this.ring.length - 1; i >= 0 && recent.length < 8; i--) {
      const entry = this.ring[i]
      if (ids.has(entry.id) || supplied.has(entry.id)) continue
      const len = entryLength(entry)
      const nextLen = totalLen ? totalLen + 2 + len : SNAPSHOT_WRAPPER_LEN + len
      if (nextLen > 12_000) break
      totalLen = nextLen
      recent.push(entry)
    }
    recent.reverse()
    return contextBlock('snapshot', [...selected, ...recent])
  }

  account(prompt, response, usage) {
    this.sessionChars += prompt.length + response.length
    this.rotate ||= this.sessionChars > this.rotateChars || (usage?.inputTokens ?? 0) > this.rotateInputTokens
  }

  delivered(ids) {
    this.seeded = true
    for (const id of ids) this.fed.add(id)
  }

  deliveredText(role, text) {
    const id = role[0] + ':' + hashText(text)
    this.fed.add(id)
    this.remember({ id, role, text: excerpt(text) })
    return id
  }

  fedSnapshot() {
    const ids = new Set()
    for (const entry of [...this.opening, ...(this.summary ? [this.summary] : []), ...this.ring.slice(-16)]) {
      if (this.fed.has(entry.id)) ids.add(entry.id)
    }
    return [...ids]
  }
}
