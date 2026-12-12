import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanStaleDirectories, listenUnixSocket } from '../worker/lib/socket-server.mjs'

test('cleanup preserves live sockets, paired workspaces and recent directories', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sd-'))
  const live = join(root, '.rt/aaaaaaaa/s')
  const server = listenUnixSocket(live, 'token', () => {})
  t.after(async () => {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  })
  await server.ready
  for (const parent of ['.rt', 'w']) {
    for (const id of ['aaaaaaaa', 'bbbbbbbb', 'cccccccc']) {
      const dir = join(root, parent, id)
      mkdirSync(dir, { recursive: true })
      if (id === 'bbbbbbbb') writeFileSync(join(dir, 'leftover'), '')
      if (id !== 'cccccccc') utimesSync(dir, 1, 1)
    }
  }
  await cleanStaleDirectories(join(root, '.rt/dddddddd/s'), join(root, 'w/dddddddd'))
  for (const parent of ['.rt', 'w']) {
    assert.ok(existsSync(join(root, parent, 'aaaaaaaa')))
    assert.ok(!existsSync(join(root, parent, 'bbbbbbbb')))
    assert.ok(existsSync(join(root, parent, 'cccccccc')))
  }
})
