#!/usr/bin/env node
// Persistent per-Claude-Code-window Gemini translator daemon.
// Reads one JSON init config object from stdin (so API keys never appear in argv),
// binds a private 0600 Unix domain socket, emits `{ type: "ready", socket }` on stdout,
// and serves translation, streaming, incremental context, failover, and cancellation requests.

import { TranslatorCoordinator } from './lib/daemon-core.mjs'
import { cleanStaleDirectories, listenUnixSocket } from './lib/socket-server.mjs'

process.title = 'node'
const POST_ROUTES = new Set(['/translate-input', '/translate-questions', '/translate-output', '/translate-output-batch', '/prime'])

function errorBody(err) {
  return {
    ok: false,
    errorCode: err?.errorCode ?? 'TRANSLATION_FAILED',
    message: err instanceof Error ? err.message : String(err),
  }
}

function emit(event) {
  try {
    process.stdout.write(JSON.stringify(event) + '\n')
  } catch {}
}

async function readInitConfig() {
  process.stdin.setEncoding('utf8')
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  return text.trim() ? JSON.parse(text) : {}
}

async function main() {
  const ppid0 = process.ppid
  const init = await readInitConfig()
  const socketPath = init.socketPath
  if (!socketPath || typeof socketPath !== 'string' || typeof init.token !== 'string' || !init.token) {
    emit({ type: 'error', message: 'translator-daemon requires socketPath and token in stdin init payload' })
    process.exit(2)
  }

  void cleanStaleDirectories(socketPath, init.config?.agyCwd)
  const coordinator = new TranslatorCoordinator({ ...init.config, socketPath }, {
    onEvent: event => emit(event),
  })

  const requests = new Map()
  let server
  let shuttingDown = false
  const shutdown = async (exitCode = 0) => {
    if (shuttingDown) return
    shuttingDown = true
    try {
      if (server) await server.close(() => coordinator.close())
      else await coordinator.close()
    } finally {
      process.exit(exitCode)
    }
  }

  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(sig, () => {
      void shutdown(0)
    })
  }
  process.stdout.on('error', () => {
    void shutdown(0)
  })

  server = listenUnixSocket(socketPath, init.token, async ({ method, url, data, reply, stream, controller, signal }) => {
    if (url === '/status' && method === 'GET') {
      return reply(200, { ok: true, status: coordinator.getStatus() })
    }

    if (url === '/cancel' && method === 'POST') {
      if (data?.queuedPrimeId) coordinator.cancel('output', data.queuedPrimeId)
      else if (data?.requestId) requests.get(data.requestId)?.abort()
      else coordinator.cancel(data?.scope === 'all' ? 'all' : 'output')
      return reply(200, { ok: true })
    }

    if (url === '/shutdown' && method === 'POST') {
      reply(200, { ok: true })
      setImmediate(() => {
        void shutdown(0)
      })
      return
    }

    if (url === '/conversation/close' && method === 'POST') {
      if (typeof data?.conversationId !== 'string' || !data.conversationId) {
        return reply(400, { ok: false, errorCode: 'CONVERSATION_REQUIRED', message: 'conversationId is required' })
      }
      coordinator.closeConversation(data.conversationId, data.generation)
      return reply(200, { ok: true })
    }

    if (method !== 'POST' || !POST_ROUTES.has(url)) {
      return reply(404, { ok: false, errorCode: 'NOT_FOUND', message: `unknown route ${method} ${url}` })
    }

    let req
    try {
      const conversation = coordinator.conversationFor(data ?? {})
      req = { ...data, conversation }
      if (url === '/translate-output-batch' && (!Array.isArray(req.blocks) ||
          req.blocks.some(block => typeof block?.id !== 'string' || typeof block?.englishText !== 'string'))) {
        return reply(400, { ok: false, errorCode: 'INVALID_BLOCKS', message: 'blocks must contain id and englishText' })
      }
    } catch (err) {
      return reply(err?.httpStatus ?? 500, errorBody(err))
    }

    const { requestId } = req
    if (requestId) requests.set(requestId, controller)
    try {
      if (url === '/translate-output-batch' || (url === '/translate-output' && req.stream)) {
        stream.start(200)
        try {
          if (url === '/translate-output-batch') {
            await coordinator.translateBatch(req, signal, item => stream.write({ type: 'item', ...item }))
            stream.end({ type: 'done' })
          } else {
            const result = await coordinator.translateOutput(req, signal, delta => {
              stream.write(delta === null ? { type: 'reset' } : { type: 'delta', text: delta })
            })
            stream.end({ type: 'done', ok: true, ...result })
          }
        } catch (err) {
          stream.end({ type: 'error', ...errorBody(err) })
        }
        return
      }

      try {
        const result = url === '/translate-input' ? await coordinator.translateInput(req, signal)
          : url === '/translate-questions' ? await coordinator.translateQuestions(req, signal)
          : url === '/prime' ? await coordinator.prime(req, signal)
          : await coordinator.translateOutput(req, signal)
        return reply(200, { ok: true, ...result })
      } catch (err) {
        return reply(err?.httpStatus ?? 500, errorBody(err))
      }
    } finally {
      if (requestId) requests.delete(requestId)
    }
  })

  await server.ready
  emit({ type: 'ready', socket: socketPath, status: coordinator.getStatus() })
  setInterval(() => {
    if (process.ppid !== ppid0) return void shutdown(0)
    try { process.kill(ppid0, 0) } catch { void shutdown(0) }
  }, 5000).unref()

}

main().catch(() => {
  emit({ type: 'error', message: 'Translator daemon failed to start. Check the provider settings.' })
  process.exit(1)
})
