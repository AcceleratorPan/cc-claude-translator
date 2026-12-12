import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'

function socketActive(file) {
  return new Promise(resolve => {
    const socket = net.createConnection(file)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', err => resolve(!['ENOENT', 'ECONNREFUSED'].includes(err.code)))
  })
}

export async function cleanStaleDirectories(socketPath, agyCwd) {
  const runtime = path.dirname(path.dirname(socketPath))
  const work = agyCwd && path.dirname(agyCwd)
  const cutoff = Date.now() - 24 * 60 * 60_000
  for (const [root, name] of [[runtime, '.rt'], [work, 'w']]) {
    if (!root || path.basename(root) !== name) continue
    const entries = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-f0-9]{8}(?:[a-f0-9]{4})?$/.test(entry.name)) continue
      const dir = path.join(root, entry.name)
      try {
        if ((await fs.promises.stat(dir)).mtimeMs >= cutoff) continue
        const link = root === work && entry.name.length === 12 ? dir + '.socket' : undefined
        if (root === work) {
          if (!link && path.basename(runtime) !== '.rt') continue
          const paired = link ? await fs.promises.readlink(link) : path.join(runtime, entry.name, 's')
          if (!paired.endsWith('/' + entry.name + '/s') || await socketActive(paired)) continue
        }
        const files = await fs.promises.readdir(dir, { withFileTypes: true })
        const sockets = files.filter(file => file.isSocket())
        if ((await Promise.all(sockets.map(file => socketActive(path.join(dir, file.name))))).some(Boolean)) continue
        if (root === runtime) {
          if (sockets.some(file => file.name === 's')) await fs.promises.unlink(path.join(dir, 's'))
          await fs.promises.rmdir(dir)
        } else await fs.promises.rm(dir, { recursive: true, force: true })
        if (link) await fs.promises.unlink(link)
      } catch {
        // Cleanup must not prevent a new daemon from starting.
      }
    }
  }
}

export function listenUnixSocket(socketPath, token, onRequest) {
  const dir = path.dirname(socketPath)
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 })
  fs.mkdirSync(dir, { mode: 0o700 })
  const authorization = `Bearer ${token}`

  const connections = new Set()
  const server = http.createServer(async (request, response) => {
    let started = false
    const reply = (status, payload) => {
      if (response.destroyed || response.writableEnded) return
      started = true
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify(payload))
    }
    const stream = {
      start(status = 200) {
        if (started || response.destroyed || response.writableEnded) return
        started = true
        response.writeHead(status, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-cache',
        })
      },
      write(obj) {
        if (response.destroyed || response.writableEnded) return false
        if (!started) this.start(200)
        return response.write(JSON.stringify(obj) + '\n')
      },
      end(finalObj) {
        if (response.destroyed || response.writableEnded) return
        if (finalObj !== undefined) this.write(finalObj)
        if (!started) this.start(200)
        response.end()
      },
      get closed() {
        return response.destroyed || response.writableEnded
      },
    }

    if (request.headers.authorization !== authorization) {
      return reply(401, { ok: false, errorCode: 'UNAUTHORIZED' })
    }

    const controller = new AbortController()
    response.once('close', () => {
      if (!response.writableEnded) controller.abort()
    })
    try {
      request.setEncoding('utf8')
      let body = ''
      for await (const chunk of request) body += chunk
      if (response.destroyed) return
      const data = body ? JSON.parse(body) : {}
      const url = request.url?.split('?')[0] ?? '/'
      await onRequest({ method: request.method ?? 'GET', url, data, reply, stream, controller, signal: controller.signal })
    } catch (err) {
      if (!started) {
        reply(500, { ok: false, errorCode: 'INTERNAL_ERROR', message: 'Invalid translator request' })
      } else if (!response.destroyed && !response.writableEnded) {
        stream.end({ type: 'error', message: 'Invalid translator request' })
      }
    }
  })

  server.on('connection', conn => {
    connections.add(conn)
    conn.once('close', () => connections.delete(conn))
  })

  const ready = (async () => {
    try {
      await once(server.listen(socketPath), 'listening')
      fs.chmodSync(socketPath, 0o600)
    } catch (error) {
      if (server.listening) await new Promise(resolve => server.close(resolve))
      fs.rmdirSync(dir)
      throw error
    }
  })()

  return {
    ready,
    async close(onClose) {
      const closed = new Promise(resolve => server.close(resolve))
      try {
        if (onClose) await onClose()
      } finally {
        for (const conn of connections) conn.destroy()
        await closed
        try {
          fs.rmdirSync(dir)
        } catch {}
      }
    },
  }
}
