#!/usr/bin/env node
// Persistent per-Claude-Code-window Gemini translator daemon.
// Reads one JSON init config object from stdin (so API keys never appear in argv),
// binds a private 0600 Unix domain socket, emits `{ type: "ready", socket }` on stdout,
// and serves translation, streaming, context sync, failover, and cancellation requests.

import { TranslatorCoordinator } from './lib/daemon-core.mjs'
import { listenUnixSocket } from './lib/socket-server.mjs'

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
  const init = await readInitConfig()
  const socketPath = init.socketPath
  if (!socketPath || typeof socketPath !== 'string') {
    emit({ type: 'error', message: 'translator-daemon requires socketPath in stdin init payload' })
    process.exit(2)
  }

  const coordinator = new TranslatorCoordinator(init.config ?? {}, {
    onEvent: event => emit(event),
  })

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

  server = listenUnixSocket(socketPath, async ({ method, url, data, reply, stream }) => {
    if (url === '/status' && method === 'GET') {
      return reply(200, { ok: true, status: coordinator.getStatus() })
    }

    if (url === '/cancel' && method === 'POST') {
      coordinator.cancel()
      return reply(200, { ok: true })
    }

    if (url === '/shutdown' && method === 'POST') {
      reply(200, { ok: true })
      setImmediate(() => {
        void shutdown(0)
      })
      return
    }

    if (url === '/config' && method === 'POST') {
      const result = await coordinator.updateConfig(data ?? {})
      return reply(200, result)
    }

    if (url === '/sync' && method === 'POST') {
      const result = await coordinator.syncContext(data ?? {})
      return reply(200, result)
    }

    if (url === '/translate-input' && method === 'POST') {
      try {
        const result = await coordinator.translateInput(data ?? {})
        return reply(200, { ok: true, ...result })
      } catch (err) {
        return reply(err?.httpStatus ?? 500, {
          ok: false,
          errorCode: err?.errorCode ?? 'TRANSLATION_FAILED',
          message: err instanceof Error ? err.message : String(err),
        })
      }
    }

    if (url === '/translate-questions' && method === 'POST') {
      try {
        const result = await coordinator.translateQuestions(data ?? {})
        return reply(200, { ok: true, ...result })
      } catch (err) {
        return reply(err?.httpStatus ?? 500, {
          ok: false,
          errorCode: err?.errorCode ?? 'TRANSLATION_FAILED',
          message: err instanceof Error ? err.message : String(err),
        })
      }
    }

    if (url === '/translate-output' && method === 'POST') {
      if (data?.stream) {
        stream.start(200)
        try {
          const result = await coordinator.translateOutput(data ?? {}, delta => {
            if (!stream.closed) stream.write({ type: 'delta', text: delta })
          })
          stream.end({ type: 'done', ok: true, ...result })
        } catch (err) {
          stream.end({
            type: 'error',
            ok: false,
            errorCode: err?.errorCode ?? 'TRANSLATION_FAILED',
            message: err instanceof Error ? err.message : String(err),
          })
        }
        return
      }
      try {
        const result = await coordinator.translateOutput(data ?? {})
        return reply(200, { ok: true, ...result })
      } catch (err) {
        return reply(err?.httpStatus ?? 500, {
          ok: false,
          errorCode: err?.errorCode ?? 'TRANSLATION_FAILED',
          message: err instanceof Error ? err.message : String(err),
        })
      }
    }

    reply(404, { ok: false, errorCode: 'NOT_FOUND', message: `unknown route ${method} ${url}` })
  })

  await server.ready
  emit({ type: 'ready', socket: socketPath, status: coordinator.getStatus() })

  if (init.warmup !== false) {
    void coordinator.warmup()
  }
}

main().catch(err => {
  emit({ type: 'error', message: err instanceof Error ? err.message : String(err) })
  process.exit(1)
})
