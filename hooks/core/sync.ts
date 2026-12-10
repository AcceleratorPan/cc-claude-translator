import { hashText } from './cjk'
import type { BilingualStore } from './store'
import type { ContextEntry, ContextSyncPayload } from './types'

export type TranscriptRow = {
  role: 'user' | 'assistant'
  text: string
  toolUses?: readonly {
    tool_use_id?: string
    tool: string
    input?: Record<string, unknown>
    text?: string
    isError?: boolean
  }[]
}

const MAX_MESSAGE_CHARS = 8_000
const MAX_TOOL_DIGEST_CHARS = 450

function clipMiddle(text: string, limit: number): string {
  const clean = text.trim()
  if (clean.length <= limit) return clean
  const head = Math.floor(limit * 0.7)
  const tail = limit - head - 32
  return `${clean.slice(0, head)}\n...[truncated ${clean.length - limit} chars]...\n${clean.slice(-Math.max(0, tail))}`
}

function summarizeToolCall(use: NonNullable<TranscriptRow['toolUses']>[number]): string {
  const input = use.input ?? {}
  const target =
    typeof input.file_path === 'string'
      ? input.file_path
      : typeof input.path === 'string'
        ? input.path
        : typeof input.pattern === 'string'
          ? input.pattern
          : typeof input.command === 'string'
            ? input.command.slice(0, 60)
            : ''
  const outcome = use.isError ? 'err' : use.text !== undefined ? 'ok' : ''
  const label = target ? `${use.tool}(${target})` : use.tool
  return outcome ? `${label}->${outcome}` : label
}

function summarizeTools(uses: TranscriptRow['toolUses']): string | undefined {
  if (!uses?.length) return undefined
  const parts = uses.map(summarizeToolCall)
  const joined = parts.join(', ')
  return joined.length > MAX_TOOL_DIGEST_CHARS ? `${joined.slice(0, MAX_TOOL_DIGEST_CHARS - 3)}...` : joined
}

export function rowToContextEntry(row: TranscriptRow, store: BilingualStore): ContextEntry | null {
  const text = row.text ? clipMiddle(row.text, MAX_MESSAGE_CHARS) : ''
  const tools = row.role === 'assistant' ? summarizeTools(row.toolUses) : undefined
  if (!text && !tools) return null
  if (row.role === 'user') {
    const saved = row.text ? store.getInputByText(row.text) : undefined
    return {
      role: 'user',
      text,
      ...(saved && saved.rawInput && saved.rawInput !== saved.refinedEnglish ? { rawZh: clipMiddle(saved.rawInput, 3_000) } : {}),
    }
  }
  return {
    role: 'assistant',
    text,
    ...(tools ? { tools } : {}),
  }
}

function fingerprintRow(row: TranscriptRow): string {
  const toolSig = row.toolUses?.map(u => `${u.tool}:${u.isError ? 'e' : 'o'}`).join(',') ?? ''
  return `${row.role}:${hashText(`${row.text ?? ''}|${toolSig}`)}`
}

/**
 * Single-Source-of-Truth synchronizer against Claude Code's $.session.messages().
 * Emits minimal incremental deltas on linear turns, and clean reset seeds whenever
 * /compact, /rewind, /branch, /clear, or /resume changes the prefix.
 */
export class ContextSynchronizer {
  private sessionId = ''
  private syncedFingerprints: string[] = []
  private initialized = false

  reset(sessionId = '') {
    this.sessionId = sessionId
    this.syncedFingerprints = []
    this.initialized = false
  }

  /**
   * Computes either a minimal delta or a full reset seed relative to the authoritative
   * Claude Code transcript rows.
   */
  computeSync(sessionId: string, rows: readonly TranscriptRow[], store: BilingualStore, forcedReason?: string): ContextSyncPayload {
    const currentFps = rows.map(fingerprintRow)
    const sessionChanged = Boolean(this.sessionId && sessionId && this.sessionId !== sessionId)

    let prefixMatches = this.initialized && !sessionChanged && !forcedReason && currentFps.length >= this.syncedFingerprints.length
    if (prefixMatches) {
      for (let i = 0; i < this.syncedFingerprints.length; i++) {
        if (currentFps[i] !== this.syncedFingerprints[i]) {
          prefixMatches = false
          break
        }
      }
    }

    if (prefixMatches) {
      const addedRows = rows.slice(this.syncedFingerprints.length)
      this.syncedFingerprints = currentFps
      this.sessionId = sessionId
      const entries = addedRows.map(r => rowToContextEntry(r, store)).filter((e): e is ContextEntry => e !== null)
      return entries.length > 0 ? { syncDelta: { entries } } : {}
    }

    // Divergence detected (first turn, /compact, /rewind, /branch, /resume, or /clear).
    const reason = forcedReason ?? (!this.initialized ? 'session-start' : sessionChanged ? 'session-switch' : 'history-diverged')
    this.sessionId = sessionId
    this.syncedFingerprints = currentFps
    this.initialized = true
    const entries = rows.map(r => rowToContextEntry(r, store)).filter((e): e is ContextEntry => e !== null)
    return { resetSeed: { reason, entries } }
  }

  buildExplicitReset(sessionId: string, reason: string, rows: readonly TranscriptRow[], store: BilingualStore): { mode: string; entries: ContextEntry[] } {
    this.sessionId = sessionId
    this.syncedFingerprints = rows.map(fingerprintRow)
    this.initialized = true
    const entries = rows.map(r => rowToContextEntry(r, store)).filter((e): e is ContextEntry => e !== null)
    if (reason === 'compact' && entries.length > 0 && entries[0]!.role === 'user') {
      entries[0] = { role: 'summary', text: entries[0]!.text }
    }
    return { mode: reason, entries }
  }
}
