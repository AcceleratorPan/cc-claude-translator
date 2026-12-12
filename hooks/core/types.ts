import type { EngineInterface } from 'claude-code'
import type { ConversationRequest } from './daemon-client'

export type $ = EngineInterface

export type BackendName = 'agy' | 'gemini-api'
export type DisplayMode = 'bilingual' | 'zh-only'
export type ConfirmMode = 'auto' | 'preview'
export type EnglishPolicy = 'polish' | 'minimal' | 'passthrough'
export type InputKind = 'prompt' | 'compact' | 'command' | 'answer' | 'rejection'

export type TranslatorOptions = {
  backend: BackendName
  displayMode: DisplayMode
  confirmMode: ConfirmMode
  englishPolicy: EnglishPolicy
  polishMinWords: number
  prewarm: 'on' | 'off'
  agyModel: string
  agyEffort: 'inherit' | 'low' | 'medium' | 'high' | 'xhigh'
  agyPath: string
  geminiApiKey: string
  geminiModel: string
  geminiBaseUrl: string
}

export type ContextEntry = { id?: string; blockIds?: string[]; opening?: true; role: 'user' | 'assistant' | 'summary'; text: string }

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
  retryAt?: number
  attempts?: number
  isSummary?: boolean
  backend?: BackendName | 'local'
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
  instance?: string
  error?: string
  ts: number
}

export type UsageStats = {
  inputTokens: number
  cachedReadTokens: number
  cachedWriteTokens?: number
  thoughtsTokenCount?: number
  outputTokens: number
}

export type BackendStatus = {
  backend: BackendName
  model: string
  effort: string | null
  ready: boolean
  turns: number
  cacheHitPercent: number | null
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
  agy: BackendStatus | null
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
  backend: BackendName
  model: string
  snapshot: ConversationRequest
}
