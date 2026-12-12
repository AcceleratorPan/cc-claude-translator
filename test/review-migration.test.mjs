import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('migration previews and copies session JSON without overwriting existing data', t => {
  const root = mkdtempSync(join(tmpdir(), 'migration-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const oldId = ['cc', 'gemini', 'translator'].join('-')
  const source = join(root, 'plugins/data', oldId + '-' + oldId, 'sessions')
  const target = join(root, 'plugins/data/session-display-session-display/sessions')
  mkdirSync(source, { recursive: true })
  for (const name of ['old.json', 'other.txt', 'existing.json']) writeFileSync(join(source, name), 'old')
  const run = (...args) => execFileSync(process.execPath, ['scripts/migrate-plugin-data.mjs', ...args],
    { env: { CLAUDE_CONFIG_DIR: root }, encoding: 'utf8' })
  assert.ok(run('--dry-run').includes(source + ' -> ' + target))
  assert.ok(!existsSync(target))
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'existing.json'), 'new')
  run()
  assert.deepEqual(readdirSync(target).sort(), ['existing.json', 'old.json'])
  assert.equal(readFileSync(join(target, 'existing.json'), 'utf8'), 'new')
  assert.equal(readFileSync(join(target, 'old.json'), 'utf8'), 'old')
  assert.ok(existsSync(join(source, 'old.json')))
})
