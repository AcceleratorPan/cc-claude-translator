#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'

const file = process.argv[2]
if (process.argv.length !== 3 || !file?.endsWith('.jsonl')) {
  console.error('Usage: node mark-legacy-commands-local.mjs <closed Claude Code session.jsonl>')
  process.exit(1)
}

const original = readFileSync(file, 'utf8')
const lines = original.split('\n')
const rows = lines.map(line => line.trim() ? JSON.parse(line) : null)
const isCommand = row => row?.type === 'system' && row.subtype === 'local_command'
const isTranslatorEcho = row => isCommand(row) &&
  /^<command-name>\/(?:tr|translator)<\/command-name>/.test(row.content ?? '')
const isTranslatorOutput = row => isCommand(row) &&
  (['cc-gemini-translator', 'session-display'].includes(row.commandRun?.plugin) ||
    (typeof row.content === 'string' && /^<local-command-stdout>\s*(?:cc-gemini-translator|session-display):/.test(row.content)))
const outputs = new Set(rows.filter(isTranslatorOutput))
const echoes = new Set()
for (const row of outputs) if (row.parentUuid) echoes.add(row.parentUuid)

let changed = 0
for (const [index, row] of rows.entries()) {
  if (!outputs.has(row) && !(isTranslatorEcho(row) && row.uuid && echoes.has(row.uuid))) continue
  if (row.isDisplayOnly === true) continue
  lines[index] = JSON.stringify({ ...row, isDisplayOnly: true })
  changed++
}

if (changed) {
  const backup = `${file}.${randomUUID()}.bak`
  const temp = `${backup}.tmp`
  const mode = statSync(file).mode & 0o777
  try {
    writeFileSync(temp, lines.join('\n'), { mode, flag: 'wx' })
    if (readFileSync(file, 'utf8') !== original) throw new Error('The session changed. Close it before trying again.')
    writeFileSync(backup, original, { mode: 0o600, flag: 'wx' })
    renameSync(temp, file)
  } finally {
    rmSync(temp, { force: true })
  }
  console.log(`Marked ${changed} command records as display-only. Backup: ${backup}`)
} else {
  console.log('No legacy translation commands needed changing.')
}
