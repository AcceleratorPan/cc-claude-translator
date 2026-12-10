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
  onFailover?: (info: FailoverInfo) => void
}

export function createDaemonState(
  options: TranslatorOptions,
  callbacks?: {
    onFailover?: (info: FailoverInfo) => void
  },
): DaemonState {
  return {
    options,
    stopped: false,
    lastStderr: '',
    onFailover: callbacks?.onFailover,
  }
}

async function allocateSocketPath($: $): Promise<string> {
  const runtime = await $.env.get('XDG_RUNTIME_DIR').catch(() => undefined)
  const suffix = `/cctr-${crypto.randomUUID().slice(0, 12)}/ctl.sock`
  // macOS sun_path is 104 bytes including trailing NUL.
  const candidate = `${runtime}${suffix}`
  return runtime && new TextEncoder().encode(candidate).length <= 103 ? candidate : `/tmp${suffix}`
}

async function daemonEnsureStarted($: $, daemon: DaemonState) {
  if (daemon.stopped) throw new DaemonRequestError('Translator daemon is stopped', 503, 'DAEMON_STOPPED')
  if (daemon.readyPromise) return daemon.readyPromise

  daemon.readyPromise = (async () => {
    const [socketPath, envApiKey] = await Promise.all([
      allocateSocketPath($),
      daemon.options.geminiApiKey || $.env.get('GEMINI_API_KEY').catch(() => undefined),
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
      if (settled) return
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
            } else if (ev.type === 'failover') {
              daemon.onFailover?.({
                from: 'agy',
                to: 'gemini-api',
                reason: String(ev.reason ?? 'AGY quota exhausted'),
                at: Number(ev.at ?? Date.now()),
              })
            }
          }
        }
      } catch (err) {
        settleErr(err instanceof Error ? err : new Error(String(err)))
      } finally {
        if (daemon.stream === proc) {
          daemon.stream = undefined
          daemon.socket = undefined
          daemon.readyPromise = undefined
        }
        settleErr(
          new DaemonRequestError(
            `translator daemon exited unexpectedly${daemon.lastStderr ? `: ${daemon.lastStderr.trim()}` : ''}`,
            503,
            'DAEMON_EXITED',
          ),
        )
      }
    })()

    return readyGate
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
  params: {
    text: string
    kind: InputKind
    englishPolicy: EnglishPolicy
    context?: ContextEntry[]
  },
): Promise<TranslateInputResponse> {
  return daemonRequestJson<TranslateInputResponse>($, daemon, 'POST', '/translate-input', params, 95_000)
}

export function daemonTranslateOutput(
  $: $,
  daemon: DaemonState,
  params: {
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
  params: {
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
  params: { questions: unknown[] },
): Promise<TranslateQuestionsResponse> {
  return daemonRequestJson<TranslateQuestionsResponse>($, daemon, 'POST', '/translate-questions', params, 45_000)
}

export async function daemonPushConfig(
  $: $,
  daemon: DaemonState,
  patch: Pick<TranslatorOptions, 'backend'>,
): Promise<DaemonStatus | undefined> {
  daemon.options = { ...daemon.options, ...patch }
  if (!daemon.readyPromise) return undefined
  const res = await daemonRequestJson<{ ok: true; status: DaemonStatus }>($, daemon, 'POST', '/config', patch, 15_000)
  return res.status
}

export async function daemonCancel($: $, daemon: DaemonState) {
  const socket = daemon.socket
  if (!socket) return
  await $.http
    .fetch('http://translator/cancel', {
      method: 'POST',
      headers: { authorization: socket.authorization },
      socketPath: socket.path,
      timeoutMs: 2_000,
    })
    .catch(() => undefined)
}

export async function daemonStatus($: $, daemon: DaemonState): Promise<DaemonStatus> {
  const res = await daemonRequestJson<{ ok: true; status: DaemonStatus }>($, daemon, 'GET', '/status', undefined, 10_000)
  return res.status
}

export async function daemonShutdown($: $, daemon: DaemonState, timeoutMs = 1_200) {
  daemon.stopped = true
  const sock = daemon.socket
  const stream = daemon.stream
  daemon.socket = undefined
  daemon.readyPromise = undefined
  daemon.stream = undefined
  if (sock) {
    await $.http
      .fetch('http://translator/shutdown', {
        method: 'POST',
        headers: { authorization: sock.authorization },
        socketPath: sock.path,
        timeoutMs: Math.max(300, Math.min(timeoutMs, 1_000)),
      })
      .catch(() => undefined)
  }
  if (stream) {
    await (stream as unknown as AsyncGenerator<unknown, unknown, unknown>).return(undefined).catch(() => undefined)
  }
}
