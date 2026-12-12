#!/usr/bin/env node
import { constants, copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const root = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'plugins', 'data')
const oldId = 'cc-gemini-translator'
const dryRun = process.argv.includes('--dry-run')
let found = false
for (const entry of existsSync(root) ? readdirSync(root, { withFileTypes: true }) : []) {
  if (!entry.isDirectory() || !entry.name.startsWith(oldId)) continue
  const source = join(root, entry.name, 'sessions')
  if (!existsSync(source)) continue
  const target = join(root, entry.name.replaceAll(oldId, 'session-display'), 'sessions')
  console.log(`${source} -> ${target}`)
  found = true
  if (dryRun) continue
  mkdirSync(target, { recursive: true, mode: 0o700 })
  for (const file of readdirSync(source, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith('.json')) continue
    try {
      copyFileSync(join(source, file.name), join(target, file.name), constants.COPYFILE_EXCL)
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
    }
  }
}
if (!found) console.log(`No matching session caches under ${root}`)
