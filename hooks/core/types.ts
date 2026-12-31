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
  agyModel: string
  geminiApiKey: string
  geminiModel: string
}

export type ContextEntry = { id?: string; blockIds?: string[]; opening?: true; role: 'user' | 'assistant' | 'summary'; text: string }

export type AgyCheckpoint = { sessionId: string; messageId: string; fedIds?: string[] }

export type PromptRecord = {
  hash: string
  uuid?: string
  agyCheckpoint?: AgyCheckpoint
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

export type FailoverInfo = {
  from: 'agy'
  to: 'gemini-api'
  reason: string
  at: number
}

export type PreparedPrompt = {
  agyCheckpoint?: AgyCheckpoint
  english: string
  action: PromptRecord['action']
  notes: string
  backend: BackendName
  model: string
  snapshot: ConversationRequest
}

export type PreviewSession = PreparedPrompt & {
  rawInput: string
  draft: string
  error?: string
  retranslating?: boolean
}
