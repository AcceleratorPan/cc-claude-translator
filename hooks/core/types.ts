import type { EngineInterface } from 'claude-code'

export type $ = EngineInterface

export type BackendName = 'agy' | 'gemini-api'
export type DisplayMode = 'bilingual' | 'zh-only' | 'pane' | 'off'
export type ConfirmMode = 'auto' | 'preview'
export type EnglishPolicy = 'polish' | 'minimal' | 'passthrough'
export type InputKind = 'prompt' | 'compact' | 'command' | 'answer' | 'rejection'

export type TranslatorOptions = {
  backend: BackendName
  displayMode: DisplayMode
  confirmMode: ConfirmMode
  englishPolicy: EnglishPolicy
  agyModel: string
  agyEffort: 'inherit' | 'low' | 'medium' | 'high' | 'xhigh'
  agyPath: string
  geminiApiKey: string
  geminiModel: string
  geminiBaseUrl: string
}

export type ContextEntry = {
  role: 'summary' | 'user' | 'assistant'
  text: string
  rawZh?: string
  tools?: string
}

export type ContextSyncPayload = {
  syncDelta?: { entries: ContextEntry[] }
  resetSeed?: { reason: string; entries: ContextEntry[] }
}

export type PromptRecord = {
  hash: string
  rawInput: string
  refinedEnglish: string
  action: 'translated' | 'polished' | 'unchanged'
  notes: string
  kind: InputKind
  backend: BackendName
  model: string
  ts: number
}

export type OutputRecord = {
  hash: string
  english: string
  zh: string
  status: 'pending' | 'streaming' | 'done' | 'error'
  error?: string
  isSummary?: boolean
  backend?: BackendName
  model?: string
  ts: number
}

export type TranslatedQuestionItem = {
  questionZh: string
  optionsZh: string[]
}

export type QuestionRecord = {
  hash: string
  status: 'pending' | 'done' | 'error'
  items: TranslatedQuestionItem[]
  error?: string
  ts: number
}

export type TimelineItem =
  | { id: string; kind: 'user'; hash: string; ts: number }
  | { id: string; kind: 'assistant'; hash: string; ts: number }

export type UsageStats = {
  inputTokens: number
  cachedReadTokens: number
  outputTokens: number
}

export type BackendStatus = {
  backend: BackendName
  model: string
  effort: string | null
  ready: boolean
  turns: number
  cacheHitPercent: number
  usage: UsageStats
  lastLatencyMs: number
  lastError: string | null
}

export type FailoverInfo = {
  from: 'agy'
  to: 'gemini-api'
  reason: string
  at: number
}

export type DaemonStatus = {
  activeBackend: BackendName
  configuredBackend: BackendName
  failover: FailoverInfo | null
  geminiApiConfigured: boolean
  canonicalEntries: number
  agy: BackendStatus
  geminiApi: BackendStatus
}

export type PreviewSession = {
  rawInput: string
  english: string
  draft: string
  action: 'translated' | 'polished' | 'unchanged'
  notes: string
  error?: string
  retranslating?: boolean
  resolve: (decision: { action: 'send'; text: string } | { action: 'cancel' }) => void
  onRetranslate: ($: $) => Promise<void>
}
