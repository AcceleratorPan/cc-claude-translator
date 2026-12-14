import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'

export const AGY_PROCESS_ALIAS = 'session-helper'
const EXEC_ALIAS_SCRIPT = 'n=$1; c=$2; shift 2; exec -a "$n" "$c" "$@"'

function resolveExecutable(command, envPath = '') {
  if (command.includes('/') || command.includes(path.sep)) return command
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, command)
    try {
      if (!fs.statSync(candidate).isFile()) continue
      fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch {}
  }
  return null
}

function createAliasLink(target, aliasDirBase = os.tmpdir()) {
  let dir = null
  try {
    dir = fs.mkdtempSync(path.join(aliasDirBase, '.sh-'))
    fs.chmodSync(dir, 0o700)
    const linkPath = path.join(dir, AGY_PROCESS_ALIAS)
    fs.symlinkSync(target, linkPath)
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
    return { target: linkPath, aliasDir: dir, cleanup }
  } catch {
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
    return { target, aliasDir: null, cleanup: () => {} }
  }
}

export function prepareAgySpawn(
  args,
  env,
  { platform = process.platform, hasBash = fs.existsSync('/bin/bash'), tmpdir = os.tmpdir() } = {},
) {
  if (platform !== 'win32' && hasBash) {
    const resolved = resolveExecutable('agy', env.PATH ?? '')
    if (resolved) {
      // On Linux, /proc/<pid>/comm comes from basename(execve path), not argv[0].
      // Executing via a symlink named AGY_PROCESS_ALIAS (14 chars <= TASK_COMM_LEN - 1)
      // sets both /proc/<pid>/comm and /proc/<pid>/cmdline to AGY_PROCESS_ALIAS.
      const link = platform === 'linux'
        ? createAliasLink(resolved, tmpdir)
        : { target: resolved, aliasDir: null, cleanup: () => {} }
      return {
        command: '/bin/bash',
        argv: ['-c', EXEC_ALIAS_SCRIPT, '_', AGY_PROCESS_ALIAS, link.target, ...args],
        aliasDir: link.aliasDir,
        cleanup: link.cleanup,
      }
    }
  }
  return {
    command: 'agy',
    argv: args,
    aliasDir: null,
    cleanup: () => {},
  }
}

const AGENT_FLAGS = ['--agent', '-agent']

const DISALLOWED_COMPLIANCE_FLAGS = [
  { flags: ['--override_user_agent_name', '-override_user_agent_name'], reason: 'client user-agent spoofing is prohibited' },
  { flags: ['--cloud_code_endpoint', '-cloud_code_endpoint'], reason: 'custom internal endpoint override is prohibited' },
  { flags: ['--dangerously-skip-permissions'], reason: 'translator sandbox must never auto-approve tool permissions' },
  { flags: ['--include-default-customizations'], reason: 'must invoke unmodified Antigravity runtime via documented ACP flags only' },
]

function matchesFlag(arg, flags) {
  return flags.some(flag => arg === flag || arg.startsWith(`${flag}=`))
}

/** Enforces 1x standard AGY tier: never pass --agent / -agent flags. */
export function assertNoAgentFlag(argv) {
  for (const arg of argv) {
    if (matchesFlag(arg, AGENT_FLAGS)) {
      throw new Error('refusing to start agy with a custom agent flag (must remain on 1x standard tier)')
    }
  }
  return argv
}

/**
 * Enforces Google Antigravity Terms of Service & 1x standard billing guardrails:
 * - Unmodified `agy acp --stdio --sandbox` only (documented public ACP flags)
 * - No `--agent` / `-agent` custom-agent billing tier flags
 * - No client spoofing (`--override_user_agent_name`) or internal endpoint tampering
 * - No `--dangerously-skip-permissions`
 */
export function assertCompliantAgyArgs(argv) {
  assertNoAgentFlag(argv)
  for (const arg of argv) {
    for (const rule of DISALLOWED_COMPLIANCE_FLAGS) {
      if (matchesFlag(arg, rule.flags)) {
        throw new Error(`refusing non-compliant agy flag "${arg}": ${rule.reason}`)
      }
    }
  }
  return argv
}

/**
 * Enforces Gemini-only, single-model 1x tier on the AGY backend:
 * - Rejects third-party partner models (Claude/GPT/etc., restricted to approved IDEs in ACP docs)
 * - Rejects multi-model Orchestrator pipelines (translation must use a single Gemini model at 1x)
 */
export function assertCompliantAgyModel(modelId) {
  const trimmed = String(modelId ?? '').trim()
  if (!trimmed) return ''
  if (!/^gemini-/i.test(trimmed)) {
    throw new Error(`refusing non-Gemini model "${trimmed}" on agy backend (Gemini models only under ACP compliance guardrail)`)
  }
  if (/orchestrator/i.test(trimmed)) {
    throw new Error(`refusing multi-model orchestrator "${trimmed}" on agy backend (must remain on single-model 1x Gemini tier)`)
  }
  return trimmed
}

export function buildTranslatorAgyArgs() {
  return assertCompliantAgyArgs(['acp', '--stdio', '--sandbox'])
}

const STRIPPED_ENV_KEYS = [
  'GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN',
]

export class AcpClient {
  constructor(args, cwd, { onNotification, onRequest } = {}) {
    assertCompliantAgyArgs(args)
    this.nextId = 1
    this.pending = new Map()
    this.pendingServerRequests = new Map()
    this.onNotification = onNotification
    this.onRequest = onRequest
    this.closed = false
    this.fatalError = null
    this.stderr = ''

    const env = { ...process.env }
    for (const key of STRIPPED_ENV_KEYS) delete env[key]
    const spec = prepareAgySpawn(args, env)
    this.cleanupAlias = spec.cleanup
    try {
      this.child = spawn(spec.command, spec.argv, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (err) {
      this.cleanupAlias()
      throw err
    }

    const killOnExit = () => {
      try {
        this.child.kill('SIGTERM')
      } catch {}
      this.cleanupAlias()
    }
    process.on('exit', killOnExit)

    let disconnect
    let pipeTimer
    this.disconnected = new Promise(resolve => {
      disconnect = resolve
    })
    this.child.stderr.setEncoding('utf8').on('data', chunk => {
      this.stderr = (this.stderr + chunk).slice(-4000)
    })

    const fail = err => {
      if (this.fatalError) return
      clearTimeout(pipeTimer)
      this.fatalError = err
      disconnect(err)
      for (const { timer, reject } of this.pending.values()) {
        if (timer) clearTimeout(timer)
        reject(err)
      }
      this.pending.clear()
    }
    const failExit = (code, signal) =>
      fail(
        Object.assign(new Error(`agy acp exited (${signal ?? code})`), {
          exitCode: code,
          signal,
          stderrTail: this.stderr,
        }),
      )
    this.failPipe = detail => {
      if (this.fatalError || pipeTimer) return
      pipeTimer = setTimeout(() => {
        const { exitCode, signalCode } = this.child
        if (exitCode !== null || signalCode !== null) failExit(exitCode, signalCode)
        else fail(Object.assign(new Error(detail), { stderrTail: this.stderr, transportClosed: true }))
      }, 50).unref()
    }

    this.child.on('error', fail)
    this.child.once('close', failExit)
    this.child.stdin.on('error', err => this.failPipe(err.message))
    this.exited = new Promise(resolve => {
      this.child.once('exit', (code, signal) => {
        this.failPipe(`exited (${signal ?? code})`)
        resolve()
      })
      this.child.on('error', () => {
        if (!this.child.pid) resolve()
      })
    })
    this.exited.then(() => {
      process.removeListener('exit', killOnExit)
      this.cleanupAlias()
    })

    const lines = createInterface({ input: this.child.stdout })
    lines.on('line', line => {
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }
      if (msg && typeof msg === 'object') this.onMessage(msg)
    })
    lines.once('close', () => {
      if (!this.closed) this.failPipe('agy acp stdout closed unexpectedly')
    })
  }

  onMessage(msg) {
    if (msg.id !== undefined && msg.method === undefined) {
      const waiter = this.pending.get(msg.id)
      if (!waiter) return
      this.pending.delete(msg.id)
      if (waiter.timer) clearTimeout(waiter.timer)
      if (msg.error) {
        waiter.reject(
          Object.assign(new Error(msg.error.message ?? JSON.stringify(msg.error)), {
            rpcError: msg.error,
            stderrTail: this.stderr,
          }),
        )
      } else {
        waiter.resolve(msg.result)
      }
      return
    }

    if (msg.id !== undefined && msg.method !== undefined) {
      let settled = false
      const reply = answer => {
        if (settled) return
        settled = true
        this.pendingServerRequests.delete(msg.id)
        if (answer?.error) this.send({ jsonrpc: '2.0', id: msg.id, error: answer.error })
        else this.send({ jsonrpc: '2.0', id: msg.id, result: answer?.result ?? answer })
      }
      this.pendingServerRequests.set(msg.id, { method: msg.method, reply })
      if (!this.onRequest) {
        reply({ error: { code: -32601, message: `Method not found: ${msg.method}` } })
        return
      }
      Promise.resolve()
        .then(() => this.onRequest(msg.method, msg.params ?? {}))
        .catch(err => ({ error: { code: -32000, message: err instanceof Error ? err.message : String(err) } }))
        .then(answer => reply(answer))
      return
    }

    if (msg.method !== undefined) {
      this.onNotification?.(msg.method, msg.params ?? {})
    }
  }

  send(message, onWriteError) {
    try {
      if (this.closed || !this.child.stdin.writable) throw new Error('agy acp stdin is not writable')
      this.child.stdin.write(JSON.stringify(message) + '\n', onWriteError)
    } catch (err) {
      onWriteError?.(err)
    }
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params })
  }

  request(method, params, timeoutMs = 30_000) {
    if (this.fatalError) return Promise.reject(this.fatalError)
    if (this.closed) return Promise.reject(new Error('agy acp stdin is not writable'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            this.pending.delete(id)
            reject(Object.assign(new Error(`ACP request timeout after ${timeoutMs}ms: ${method}`), { code: 'ACP_TIMEOUT', stderrTail: this.stderr }))
          }, timeoutMs)
        : null
      this.pending.set(id, { timer, resolve, reject })
      this.send({ jsonrpc: '2.0', id, method, params }, err => {
        if (err && this.pending.has(id)) this.failPipe(err.message)
      })
    })
  }

  cancelPendingServerRequests() {
    for (const { method, reply } of this.pendingServerRequests.values()) {
      if (method === 'session/request_permission') {
        reply({ result: { outcome: { outcome: 'cancelled' } } })
      } else if (method === 'elicitation/create') {
        reply({ result: { action: 'cancel' } })
      } else {
        reply({ error: { code: -32000, message: 'Cancelled' } })
      }
    }
  }

  close(timeoutMs = 3000) {
    if (this.closing) return this.closing
    this.closed = true
    try {
      this.child.stdin.end()
    } catch {}
    const hardDelay = Math.max(0, timeoutMs - 400)
    const killTimer = setTimeout(() => {
      try {
        this.child.kill('SIGTERM')
      } catch {}
    }, Math.min(400, hardDelay)).unref()
    const hardTimer = setTimeout(() => {
      try {
        this.child.kill('SIGKILL')
      } catch {}
    }, hardDelay).unref()
    let raceTimer
    this.closing = Promise.race([
      Promise.all([this.exited, this.disconnected]),
      new Promise(resolve => {
        raceTimer = setTimeout(resolve, Math.max(0, timeoutMs))
        raceTimer.unref()
      }),
    ]).finally(() => {
      clearTimeout(raceTimer)
      clearTimeout(killTimer)
      clearTimeout(hardTimer)
      this.cleanupAlias()
    })
    return this.closing
  }
}
