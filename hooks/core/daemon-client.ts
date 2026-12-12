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
  failoverNotifiedAt: number
  socket?: { path: string; authorization: string }
  readyPromise?: Promise<NonNullable<DaemonState['socket']>>
  stream?: ReturnType<$['process']['spawn']>
  stopped: boolean
}

export function createDaemonState(options: TranslatorOptions): DaemonState {
  return { options, failoverNotifiedAt: 0, stopped: false }
}

export function notifyFailover($: $, daemon: DaemonState, info: FailoverInfo | null | undefined) {
  if (!info || info.at === daemon.failoverNotifiedAt) return
  daemon.failoverNotifiedAt = info.at
  $.ui.toast('AGY quota exhausted. Automatically switched to Gemini API.', { timeoutMs: 6_000 })
  $.ui.invalidate('ui.render')
}

export type ConversationRequest = {
  conversationId: string
  generation: number
  context?: ContextEntry[]
  summaryId?: string
  ephemeral?: boolean
}

function randomName(length: number) {
  return crypto.randomUUID().replace(/-/g, '').slice(0, length)
}

async function allocateSocketPath($: $) {
  const [config, home, tmp] = await Promise.all([
    $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined),
    $.env.get('HOME').catch(() => undefined),
    $.env.get('TMPDIR').catch(() => undefined),
  ])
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

  async function start() {
    const [{ socketPath, tempDir }, envApiKey, hookEnv] = await Promise.all([
      allocateSocketPath($),
      daemon.options.geminiApiKey || $.env.get('GEMINI_API_KEY').catch(() => undefined),
      $.process.hookEnv().catch(() => undefined),
    ])
    if (daemon.stopped || daemon.readyPromise !== starting) throw new DaemonRequestError('Translator daemon is stopped', 503, 'DAEMON_STOPPED')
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
        agyCwd: hookEnv?.CLAUDE_PLUGIN_DATA ? `${hookEnv.CLAUDE_PLUGIN_DATA}/w/${socketPath.split('/').at(-2)}` : `${tempDir}/${randomName(12)}`,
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
          if (chunk.stream === 'stderr') continue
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
            } else if (ev.type === 'failover' && daemon.stream === proc) {
              notifyFailover($, daemon, ev as FailoverInfo)
            } else if (ev.type === 'error') {
              settleErr(new DaemonRequestError(String(ev.message ?? 'translator daemon failed to start'), 500, 'DAEMON_START_FAILED'))
            }
          }
        }
      } catch (err) {
        settleErr(new DaemonRequestError('Could not start translator daemon', 503, 'DAEMON_START_FAILED'))
      } finally {
        if (daemon.stream === proc) daemonReset(daemon)
        settleErr(
          new DaemonRequestError(
            'Translator daemon exited unexpectedly',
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
  }

  const starting = start()
  daemon.readyPromise = starting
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
  body?: object,
  timeoutMs = 90_000,
  signal?: AbortSignal,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  const { path: socketPath, authorization } = await daemonEnsureStarted($, daemon)
  const requestId = crypto.randomUUID()
  signal?.throwIfAborted()
  const cancel = () => {
    const body = route === '/prime' ? { queuedPrimeId: requestId } : { requestId }
    void daemonControl($, daemon.socket, '/cancel', body, 2_000)
  }
  signal?.addEventListener('abort', cancel, { once: true })
  const res = await $.http.fetch(`http://translator${route}`, {
    method,
    headers: { authorization, ...(body !== undefined && { 'content-type': 'application/json' }) },
    body: body !== undefined ? JSON.stringify({ ...body, requestId }) : undefined,
    socketPath,
    timeoutMs: Math.max(1, deadline - Date.now()),
  }).catch(err => {
    if (!signal?.aborted) cancel()
    throw err
  }).finally(() => signal?.removeEventListener('abort', cancel))
  signal?.throwIfAborted()
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(res.text)
  } catch {
    throw new DaemonRequestError('Invalid daemon response', res.status, 'INVALID_RESPONSE')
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
  remaining: number | undefined,
  signal: AbortSignal,
): Promise<TranslateInputResponse> {
  return daemonRequestJson<TranslateInputResponse>($, daemon, 'POST', '/translate-input', params, remaining, signal)
}

export function daemonTranslateOutput(
  $: $,
  daemon: DaemonState,
  params: ConversationRequest & {
    englishText: string
    isSummary?: boolean
  },
  signal: AbortSignal,
): Promise<TranslateOutputResponse> {
  return daemonRequestJson<TranslateOutputResponse>($, daemon, 'POST', '/translate-output', { ...params, stream: false }, 180_000, signal)
}

async function* daemonEvents(
  $: $, daemon: DaemonState, route: string, body: object, timeoutMs: number, signal: AbortSignal,
) {
  const deadline = Date.now() + timeoutMs
  const { path: socketPath, authorization } = await daemonEnsureStarted($, daemon)
  signal.throwIfAborted()
  const feed = $.http.stream(`http://translator${route}`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, requestId: crypto.randomUUID() }),
    socketPath,
    timeoutMs: Math.max(1, deadline - Date.now()),
  }, { signal })
  const parse = (line: string) => {
    if (!line.trim()) return
    let event: Record<string, unknown>
    try {
      event = JSON.parse(line)
    } catch {
      throw new DaemonRequestError('Invalid output stream frame', 502, 'STREAM_INCOMPLETE')
    }
    if (event.type === 'error' || event.ok === false) {
      const code = String(event.errorCode || 'TRANSLATION_FAILED')
      throw new DaemonRequestError(String(event.message || 'Output translation failed'), code === 'STALE_CONVERSATION' ? 409 : 500, code)
    }
    return event
  }

  let buffer = ''
  for await (const piece of feed) {
    buffer += piece.text
    const lines = buffer.split('\n')
    buffer = lines.pop()!
    for (const line of lines) {
      const event = parse(line)
      if (event) yield event
    }
  }
  if (buffer.trim()) {
    const event = parse(buffer)
    if (event) yield event
  }
}

export async function daemonTranslateOutputStream(
  $: $,
  daemon: DaemonState,
  params: ConversationRequest & { englishText: string; isSummary?: boolean },
  signal: AbortSignal,
  onDelta: (chunk: string | null) => void,
): Promise<TranslateOutputResponse> {
  let result: TranslateOutputResponse | undefined
  for await (const event of daemonEvents($, daemon, '/translate-output', { ...params, stream: true }, 180_000, signal)) {
    if (event.type === 'delta' && typeof event.text === 'string') onDelta(event.text)
    else if (event.type === 'reset') onDelta(null)
    else if (event.type === 'done') result = event as unknown as TranslateOutputResponse
  }
  if (!result) throw new DaemonRequestError('Output translation stream ended without final result', 502, 'STREAM_INCOMPLETE')
  return result
}

export type BatchBlock = { id: string; englishText: string; isSummary?: boolean }

export async function daemonTranslateOutputBatch(
  $: $,
  daemon: DaemonState,
  params: ConversationRequest & { blocks: BatchBlock[] },
  signal: AbortSignal,
  onItem: (id: string, zh: string) => void,
) {
  let done = false
  for await (const event of daemonEvents($, daemon, '/translate-output-batch', params, 180_000, signal)) {
    if (event.type === 'item' && typeof event.id === 'string' && typeof event.zh === 'string') onItem(event.id, event.zh)
    else if (event.type === 'done') done = true
  }
  if (!done) throw new DaemonRequestError('Batch translation stream ended without final result', 502, 'STREAM_INCOMPLETE')
}

export function daemonPrime($: $, daemon: DaemonState, request: ConversationRequest, signal?: AbortSignal) {
  return daemonRequestJson<{ failover?: FailoverInfo | null }>($, daemon, 'POST', '/prime', { ...request, displayOnly: !!signal }, 95_000, signal)
}

export function daemonTranslateQuestions(
  $: $,
  daemon: DaemonState,
  params: ConversationRequest & { questions: unknown[] },
  signal: AbortSignal,
): Promise<TranslateQuestionsResponse> {
  return daemonRequestJson<TranslateQuestionsResponse>($, daemon, 'POST', '/translate-questions', params, 45_000, signal)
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
