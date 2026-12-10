import { hashText } from './cjk-guard.mjs'

function excerpt(text) {
  if (text.length <= 1500) return text
  return text.slice(0, 1050) + '\n…\n' + text.slice(-447)
}

function contextBlock(kind, entries, omitted = 0) {
  const lines = entries.map(({ role, text }) => `[${role}]: ${text}`)
  if (omitted) lines.unshift(`[${omitted} earlier messages omitted]`)
  return lines.length || kind === 'seed' ? `<context kind="${kind}">\n${lines.join('\n\n')}\n</context>` : ''
}

export class ConversationContext {
  constructor(id) {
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
    this.ring = this.ring.filter(row => row.id !== entry.id)
    this.ring.push(entry)
    if (this.ring.length > 40) this.ring.shift()
  }

  observe(context = [], summaryId) {
    const entries = new Map()
    for (const row of context) {
      if (!['user', 'assistant', 'summary'].includes(row?.role) || typeof row.text !== 'string' || !row.text.trim()) continue
      const id = row.id || (row.role === 'summary' ? 's:' : '') + hashText(row.text)
      const entry = { id, role: row.role, text: excerpt(row.text) }
      if (row.role === 'summary') {
        summaryId ??= id
        this.summary = entry
        continue
      }
      if (row.opening && !this.opening.some(opening => opening.id === id) && this.opening.length < 2) {
        this.opening.push(entry)
      }
      entries.set(id, entry)
      this.remember(entry)
    }
    if (summaryId !== undefined && summaryId !== this.summaryId) {
      this.rotate ||= this.seeded
      this.summaryId = summaryId
    }
    return [...entries.values()]
  }

  prepare(entries) {
    if (!this.seeded) {
      const openingIds = new Set(this.opening.map(entry => entry.id))
      const selected = [
        ...(this.summary ? [this.summary] : []),
        ...this.opening,
        ...this.ring.filter(entry => !openingIds.has(entry.id)).slice(-4),
      ]
      return { seed: contextBlock('seed', selected), delta: '', ids: selected.map(entry => entry.id) }
    }
    const fresh = entries.filter(entry => !this.fed.has(entry.id))
    const selected = fresh.slice(-6)
    return { seed: '', delta: contextBlock('delta', selected, fresh.length - selected.length), ids: selected.map(entry => entry.id) }
  }

  account(prompt, response, usage) {
    this.sessionChars += prompt.length + response.length
    this.rotate ||= this.sessionChars > 300_000 || usage?.inputTokens > 120_000
  }

  delivered(ids) {
    this.seeded = true
    for (const id of ids) this.fed.add(id)
  }

  deliveredText(role, text) {
    const id = hashText(text)
    this.fed.add(id)
    this.remember({ id, role, text: excerpt(text) })
    return id
  }
}
