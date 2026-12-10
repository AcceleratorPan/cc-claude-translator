import type { ProcessSpawnChunk } from 'claude-code'
import type {
  $,
  BackendName,
  ContextEntry,
  DaemonStatus,
  EnglishPolicy,
  FailoverInfo,
  InputKind,
  TranslatedQuestionItem,
  TranslatorOptions,
} from './types'

export type TranslateInputResponse = {
  ok: true
  action: 'translated' | 'polished' | 'unchanged'
  english: string
  notes: string
  backend: BackendName
  model: string
  latencyMs?: number
  failover?: FailoverInfo | null
}

export type TranslateOutputResponse = {
  ok: true
  zh: string
  backend: BackendName
  model: string
  latencyMs?: number
  failover?: FailoverInfo | null
}

export type TranslateQuestionsResponse = {
  ok: true
  items: TranslatedQuestionItem[]
  backend: BackendName
  model: string
  failover?: FailoverInfo | null
}

export class DaemonRequestError extends Error {
  readonly status: number
  readonly errorCode: string
  constructor(message: string, status = 500, errorCode = 'TRANSLATION_FAILED') {
    super(message)
    this.name = 'DaemonRequestError'
    this.status = status
    this.errorCode = errorCode
  }
}

export type DaemonState = {
  options: TranslatorOptions
  socket?: { path: string; authorization: string }
  readyPromise?: Promise<NonNullable<DaemonState['socket']>>
  stream?: ReturnType<$['process']['spawn']>
  stopped: boolean
  lastStderr: string
}

export function createDaemonState(options: TranslatorOptions): DaemonState {
  return { options, stopped: false, lastStderr: '' }
}

export type ConversationRequest = {
  conversationId: string
  generation: number
  context?: ContextEntry[]
  summaryId?: string
}

function randomName(length: number) {
  return crypto.randomUUID().replace(/-/g, '').slice(0, length)
}

async function allocateSocketPath($: $) {
  const [config, home, tmp] = await Promise.all(
    ['CLAUDE_CONFIG_DIR', 'HOME', 'TMPDIR'].map(name => $.env.get(name).catch(() => undefined)),
  )
  const tempDir = tmp || '/tmp'
  const candidate = `${config || `${home}/.claude`}/.rt/${randomName(8)}/s`
  const fallback = `${tempDir}/${randomName(12)}/s`
  const socketPath = (config || home) && new TextEncoder().encode(candidate).length <= 103
    ? candidate
    : new TextEncoder().encode(fallback).length <= 103 ? fallback : `/tmp/${randomName(12)}/s`
  return { socketPath, tempDir }
}

export function daemonReset(daemon: DaemonState) {
  daemon.socket = undefined
  daemon.readyPromise = undefined
  daemon.stream = undefined
}

async function daemonEnsureStarted($: $, daemon: DaemonState) {
  if (daemon.stopped) throw new DaemonRequestError('Translator daemon is stopped', 503, 'DAEMON_STOPPED')
  if (daemon.readyPromise) return daemon.readyPromise

  daemon.readyPromise = (async () => {
    const [{ socketPath, tempDir }, envApiKey, hookEnv] = await Promise.all([
      allocateSocketPath($),
      daemon.options.geminiApiKey || $.env.get('GEMINI_API_KEY').catch(() => undefined),
      $.process.hookEnv().catch(() => undefined),
    ])
    if (daemon.stopped) throw new DaemonRequestError('Translator daemon is stopped', 503, 'DAEMON_STOPPED')
    const token = crypto.randomUUID()
    const socket = { path: socketPath, authorization: `Bearer ${token}` }
    const initPayload = {
      socketPath,
      token,
      config: {
        backend: daemon.options.backend,
        englishPolicy: daemon.options.englishPolicy,
        agyModel: daemon.options.agyModel,
        agyEffort: daemon.options.agyEffort,
        agyPath: daemon.options.agyPath,
        agyCwd: hookEnv?.CLAUDE_PLUGIN_DATA ? `${hookEnv.CLAUDE_PLUGIN_DATA}/w/${randomName(8)}` : `${tempDir}/${randomName(12)}`,
        geminiApiKey: daemon.options.geminiApiKey || envApiKey || '',
        geminiModel: daemon.options.geminiModel,
        geminiBaseUrl: daemon.options.geminiBaseUrl,
      },
    }

    const daemonScript = `${$.plugin.root}/worker/translator-daemon.mjs`
    const proc = $.process.spawn({
      argv: ['node', daemonScript],
      cwd: $.plugin.root,
      env: { GEMINI_API_KEY: '' },
      input: JSON.stringify(initPayload),
    })
    daemon.stream = proc
    daemon.lastStderr = ''

    let resolveReady!: (sock: typeof socket) => void
    let rejectReady!: (err: Error) => void
    const readyGate = new Promise<typeof socket>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    let settled = false
    const settleOk = () => {
      if (settled || daemon.stream !== proc) return
      settled = true
      daemon.socket = socket
      resolveReady(socket)
    }
    const settleErr = (err: Error) => {
      if (settled) return
      settled = true
      rejectReady(err)
    }

    void (async () => {
      let buffer = ''
      try {
        for await (const chunk of proc as AsyncIterable<ProcessSpawnChunk>) {
          if (chunk.stream === 'stderr') {
            daemon.lastStderr = (daemon.lastStderr + chunk.text).slice(-1500)
            continue
          }
          buffer += chunk.text
          let nl: number
          while ((nl = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, nl).trim()
            buffer = buffer.slice(nl + 1)
            if (!line) continue
            let ev: Record<string, unknown>
            try {
              ev = JSON.parse(line)
            } catch {
              continue
            }
            if (ev.type === 'ready') {
              settleOk()
            } else if (ev.type === 'error') {
              settleErr(new DaemonRequestError(String(ev.message ?? 'translator daemon failed to start'), 500, 'DAEMON_START_FAILED'))
            }
          }
        }
      } catch (err) {
        settleErr(err instanceof Error ? err : new Error(String(err)))
      } finally {
        if (daemon.stream === proc) daemonReset(daemon)
        settleErr(
          new DaemonRequestError(
            `translator daemon exited unexpectedly${daemon.lastStderr ? `: ${daemon.lastStderr.trim()}` : ''}`,
            503,
            'DAEMON_EXITED',
          ),
        )
      }
    })()

    const timer = new AbortController()
    const timeout = $.clock.sleep(15_000, { signal: timer.signal }).then(() => {
      throw new DaemonRequestError('Translator daemon did not become ready within 15 seconds', 503, 'DAEMON_READY_TIMEOUT')
    })
    try {
      return await Promise.race([readyGate, timeout])
    } catch (err) {
      if (daemon.stream === proc) daemonReset(daemon)
      void proc.return(undefined as never).catch(() => undefined)
      throw err
    } finally {
      timer.abort()
    }
  })()

  const starting = daemon.readyPromise
  try {
    return await starting
  } catch (err) {
    if (daemon.readyPromise === starting) daemon.readyPromise = undefined
    throw err
  }
}

async function daemonRequestJson<T>(
  $: $,
  daemon: DaemonState,
  method: 'GET' | 'POST',
  route: string,
  body?: unknown,
  timeoutMs = 90_000,
): Promise<T> {
  const { path: socketPath, authorization } = await daemonEnsureStarted($, daemon)
  const res = await $.http.fetch(`http://translator${route}`, {
    method,
    headers: { authorization, ...(body !== undefined && { 'content-type': 'application/json' }) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    socketPath,
    timeoutMs,
  })
  let parsed: Record<string, unknown> = {}
  try {
    parsed = res.text ? JSON.parse(res.text) : {}
  } catch {
    if (!res.ok) throw new DaemonRequestError(`Daemon HTTP ${res.status}: ${res.text.slice(0, 300)}`, res.status)
  }
  if (!res.ok || parsed.ok === false) {
    throw new DaemonRequestError(
      String(parsed.message || `Translator request failed (HTTP ${res.status})`),
      res.status,
      String(parsed.errorCode || 'TRANSLATION_FAILED'),
    )
  }
  return parsed as T
}

export function daemonTranslateInput(
  $: $,
  daemon: DaemonState,
  params: ConversationRequest & {
    text: string
    kind: InputKind
    englishPolicy: EnglishPolicy
  },
): Promise<TranslateInputResponse> {
  return daemonRequestJson<TranslateInputResponse>($, daemon, 'POST', '/translate-input', params, 95_000)
}

export function daemonTranslateOutput(
  $: $,
  daemon: DaemonState,
  params: ConversationRequest & {
    englishText: string
    isSummary?: boolean
  },
  timeoutMs = 24_000,
): Promise<TranslateOutputResponse> {
  return daemonRequestJson<TranslateOutputResponse>($, daemon, 'POST', '/translate-output', { ...params, stream: false }, timeoutMs)
}

export async function daemonTranslateOutputStream(
  $: $,
  daemon: DaemonState,
  params: ConversationRequest & {
    englishText: string
    isSummary?: boolean
  },
  onDelta: (chunk: string | null) => void,
): Promise<TranslateOutputResponse> {
  const { path: socketPath, authorization } = await daemonEnsureStarted($, daemon)
  const feed = $.http.stream('http://translator/translate-output', {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ ...params, stream: true }),
    socketPath,
    timeoutMs: 95_000,
  })

  let buffer = ''
  let finalRes: TranslateOutputResponse | undefined
  for await (const piece of feed) {
    buffer += piece.text
    let nl: number
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (!line) continue
      let ev: Record<string, unknown>
      try {
        ev = JSON.parse(line)
      } catch {
        continue
      }
      if (ev.type === 'delta' && typeof ev.text === 'string') {
        onDelta(ev.text)
      } else if (ev.type === 'reset') {
        onDelta(null)
      } else if (ev.type === 'done') {
        finalRes = ev as unknown as TranslateOutputResponse
      } else if (ev.type === 'error') {
        throw new DaemonRequestError(
          String(ev.message || 'Output translation failed'),
          500,
          String(ev.errorCode || 'TRANSLATION_FAILED'),
        )
      }
    }
  }
  if (buffer.trim()) {
    try {
      const ev = JSON.parse(buffer.trim()) as Record<string, unknown>
      if (ev.type === 'done') finalRes = ev as unknown as TranslateOutputResponse
      else if (ev.type === 'error') {
        throw new DaemonRequestError(String(ev.message || 'Output translation failed'), 500, String(ev.errorCode || 'TRANSLATION_FAILED'))
      }
    } catch (err) {
      if (err instanceof DaemonRequestError) throw err
    }
  }
  if (!finalRes) throw new DaemonRequestError('Output translation stream ended without final result', 502, 'STREAM_INCOMPLETE')
  return finalRes
}

export function daemonTranslateQuestions(
  $: $,
  daemon: DaemonState,
  params: ConversationRequest & { questions: unknown[] },
): Promise<TranslateQuestionsResponse> {
  return daemonRequestJson<TranslateQuestionsResponse>($, daemon, 'POST', '/translate-questions', params, 45_000)
}

async function daemonControl(
  $: $,
  socket: DaemonState['socket'],
  route: string,
  body: unknown,
  timeoutMs: number,
) {
  if (!socket) return
  await $.http.fetch(`http://translator${route}`, {
    method: 'POST',
    headers: { authorization: socket.authorization, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    socketPath: socket.path,
    timeoutMs,
  }).catch(() => undefined)
}

export function daemonCancel($: $, daemon: DaemonState, scope: 'output' | 'all' = 'output') {
  return daemonControl($, daemon.socket, '/cancel', { scope }, 2_000)
}

export async function daemonCloseConversation(
  $: $, daemon: DaemonState, conversationId: string, generation: number,
) {
  const socket = daemon.socket ?? await daemon.readyPromise?.catch(() => undefined)
  await daemonControl($, socket, '/conversation/close', { conversationId, generation }, 1_000)
}

export async function daemonStatus($: $, daemon: DaemonState): Promise<DaemonStatus> {
  const res = await daemonRequestJson<{ ok: true; status: DaemonStatus }>($, daemon, 'GET', '/status', undefined, 10_000)
  return res.status
}

export async function daemonShutdown($: $, daemon: DaemonState, timeoutMs = 1_200) {
  daemon.stopped = true
  const { socket, stream } = daemon
  daemonReset(daemon)
  try {
    await daemonControl($, socket, '/shutdown', {}, timeoutMs)
  } finally {
    if (stream) void stream.return(undefined as never).catch(() => undefined)
  }
}
