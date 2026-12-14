#!/usr/bin/env node
// Fake `agy acp --stdio` server for deterministic automated tests.
// Behavior is controlled via FAKE_AGY_SCENARIO env var (JSON) or defaults.

import fs from 'node:fs'
import { createInterface } from 'node:readline'

const scenario = (() => {
  try {
    return JSON.parse(process.env.FAKE_AGY_SCENARIO || '{}')
  } catch {
    return {}
  }
})()

const logFile = scenario.logFile || process.env.FAKE_AGY_LOG || ''
function record(entry) {
  if (!logFile) return
  fs.appendFileSync(logFile, JSON.stringify(entry) + '\n')
}

record({ type: 'spawn', inherited: scenario.keys?.filter(key => key in process.env), pid: process.pid, argv: process.argv.slice(2), cwd: process.cwd() })

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

let sessionSeq = 0
let promptCount = 0
const sessions = new Set()
const pendingPrompts = new Map()
let activeModel = 'gemini-4-carbon-low'
let activeEffort = 'low'
let activeMode = 'default'
let nextReqId = 1000
const pendingReplies = new Map()

async function pausePrompt(sessionId, delay) {
  const completed = await new Promise(resolve => {
    const timer = setTimeout(() => resolve(true), delay)
    pendingPrompts.set(sessionId, () => {
      clearTimeout(timer)
      resolve(false)
    })
  })
  pendingPrompts.delete(sessionId)
  return completed
}

function requestClient(method, params) {
  const id = nextReqId++
  return new Promise(resolve => {
    pendingReplies.set(id, resolve)
    send({ jsonrpc: '2.0', id, method, params })
  })
}

const lines = createInterface({ input: process.stdin })
lines.on('line', async line => {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }

  if (msg.id !== undefined && msg.method === undefined) {
    const resolve = pendingReplies.get(msg.id)
    if (resolve) {
      pendingReplies.delete(msg.id)
      resolve(msg.result ?? msg.error)
    }
    return
  }

  const { id, method, params = {} } = msg
  record({ type: 'rpc', method, params })

  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'fake-agy', version: scenario.version ?? '1.5.28' },
        agentCapabilities: { sessionCapabilities: { resume: true, close: !scenario.noClose, fork: {} } },
      },
    })
  }

  if (method === 'session/fork' && params._meta?.jetbrains?.air?.fork?.messageId === 'missing') {
    return send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown fork point' } })
  }

  if (method === 'session/new' || method === 'session/fork') {
    const sessionId = `fake-acp-session-${++sessionSeq}`
    sessions.add(sessionId)
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId,
        models: {
          currentModelId: activeModel,
          availableModels: [
            { modelId: 'gemini-4-hydrogen-medium' },
            { modelId: 'gemini-4-carbon-low' },
            { modelId: 'gemini-4-neon-low' },
          ],
        },
        configOptions: [
          { id: 'model', category: 'model', currentValue: activeModel },
          { id: 'thought_level', category: 'thought_level', currentValue: activeEffort },
          { id: 'mode', category: 'mode', currentValue: activeMode },
        ],
      },
    })
  }

  if (method === 'session/set_model') {
    activeModel = params.modelId
    const m = /-(low|medium|high|xhigh)$/i.exec(activeModel)
    if (m) activeEffort = m[1].toLowerCase()
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        configOptions: [
          { id: 'model', category: 'model', currentValue: activeModel },
          { id: 'thought_level', category: 'thought_level', currentValue: activeEffort },
          { id: 'mode', category: 'mode', currentValue: activeMode },
        ],
      },
    })
  }

  if (method === 'session/set_config_option') {
    if (params.configId === 'thought_level') activeEffort = params.value
    if (params.configId === 'mode') activeMode = params.value
    if (params.configId === 'model') activeModel = params.value
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        configOptions: [
          { id: 'model', category: 'model', currentValue: activeModel },
          { id: 'thought_level', category: 'thought_level', currentValue: activeEffort },
          { id: 'mode', category: 'mode', currentValue: activeMode },
        ],
      },
    })
  }

  if (method === 'session/close') {
    sessions.delete(params.sessionId)
    return send({ jsonrpc: '2.0', id, result: {} })
  }

  if (method === 'session/cancel') {
    pendingPrompts.get(params.sessionId)?.()
    return
  }

  if (method === 'session/prompt') {
    if (!sessions.has(params.sessionId)) {
      return send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Session not found' } })
    }
    promptCount++
    const text = (params.prompt || []).map(b => b.text || '').join('\n')

    if (scenario.toolOnTurn === promptCount) {
      send({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: params.sessionId, update: { sessionUpdate: 'tool_call' },
      } })
    }
    if (scenario.quotaOnTurn && promptCount >= scenario.quotaOnTurn) {
      return send({
        jsonrpc: '2.0',
        id,
        error: { code: 429, message: 'RESOURCE_EXHAUSTED: quota exceeded', data: { status: 'RESOURCE_EXHAUSTED' } },
      })
    }

    if (scenario.attemptPermissionOnTurn === promptCount) {
      const permRes = await requestClient('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'tc-1', kind: 'read', title: 'read_file /etc/hosts' },
        options: [
          { optionId: 'do_not_reject', kind: 'allow_once' },
          { optionId: 'reject_once', kind: 'reject_once' },
        ],
      })
      record({ type: 'permission_result', result: permRes })
    }

    if (text.includes('[TASK: OUTPUT_BATCH]')) {
      if (scenario.batchDelay) {
        const completed = await pausePrompt(params.sessionId, scenario.batchDelay)
        if (!completed) return send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } })
      }
      const reply = [...text.matchAll(/<(b_[a-z0-9]{6}) id="(\d+)">[\s\S]*?<\/\1>/g)]
        .filter((_, index) => index !== scenario.omitBatchIndex)
        .map(([, tag, blockId]) => `<${tag} id="${blockId}">中文块 ${blockId}</${tag}>`).join('\n')
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } },
      })
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    }

    if (text.includes('[TASK: INPUT_REFINE]') || text.includes('[TASK: INPUT_REFINE_REVISION')) {
      if (scenario.leakSimpleSymbolsOnly) {
        const reply = `<translated_prompt>Check \`src/auth.ts\`：line ４２，and inspect the【Login】flow（v２）！</translated_prompt>\n<meta>{"action":"translated","notes":"仅含可自动替换的全角符号"}</meta>`
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } },
        })
        return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, cachedReadTokens: 0, outputTokens: 20 } } })
      }
      const leakCount = Number(scenario.leakCjkCount ?? (scenario.leakCjkOnce ? 1 : 0))
      if (scenario.alwaysLeakCjk || promptCount <= leakCount) {
        const reply =
          promptCount === 1
            ? `<translated_prompt>Fix the 登录 bug，please check【设置】.</translated_prompt>\n<meta>{"action":"translated","notes":"含汉字与全角标点测试"}</meta>`
            : `<translated_prompt>Fix the login bug for 设置，please.</translated_prompt>\n<meta>{"action":"translated","notes":"仍含汉字与全角逗号测试"}</meta>`
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } },
        })
        return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, cachedReadTokens: 0, outputTokens: 20 } } })
      }
      const isCrisp = scenario.distinctInput
        ? /<<<INPUT_[a-z0-9]{6}\nAlready crisp English/.test(text)
        : text.includes('Already crisp English')
      const reply = isCrisp
        ? `<translated_prompt>Already crisp English prompt.</translated_prompt>\n<meta>{"action":"unchanged","notes":"无需修改"}</meta>`
        : scenario.distinctInput
          ? `<translated_prompt>Refined prompt ${promptCount}.</translated_prompt>\n<meta>{"action":"translated","notes":"turn ${promptCount}"}</meta>`
          : scenario.finalReplyWithFullwidthComma
            ? `<translated_prompt>Investigate and fix the login timeout issue，cleanly.</translated_prompt>\n<meta>{"action":"translated","notes":"含全角逗号可自动修复"}</meta>`
            : `<translated_prompt>Investigate and fix the login timeout issue cleanly.</translated_prompt>\n<meta>{"action":"translated","notes":"已转为清晰英文指令"}</meta>`
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', messageId: 'step-' + promptCount, content: { type: 'text', text: reply } } },
      })
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: promptCount === 1 ? 20000 : 200, cachedReadTokens: promptCount === 1 ? 0 : 19800, outputTokens: 25 },
        },
      })
    }

    if (text.includes('[TASK: OUTPUT_TRANSLATE]')) {
      const nonce = /<\/task_([a-z0-9]{6})>$/.exec(text)?.[1] ?? 'translation'
      const chunks = ['<zh_', nonce + '>\n', '已定位到登录超时问题，', '正在修复 `auth.ts`。', '\n</zh_', nonce + '>']
      for (const [index, piece] of chunks.entries()) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: piece } } },
        })
        if (scenario.outputDelay && index === 3) {
          record({ type: 'output_streaming' })
          if (!await pausePrompt(params.sessionId, scenario.outputDelay)) {
            return send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } })
          }
        }
      }
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 150, cachedReadTokens: 20000, outputTokens: 30 },
        },
      })
    }

    if (text.includes('[TASK: QUESTIONS_TRANSLATE]')) {
      const reply = `<questions_zh>{"items":[{"questionZh":"请选择缓存策略？","optionsZh":["内存缓存","Redis 缓存"]}]}</questions_zh>`
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } },
      })
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    }

    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
  }

  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
})
