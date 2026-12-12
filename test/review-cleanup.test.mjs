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
    assert.equal(existsSync(join(root, parent, 'bbbbbbbb/leftover')), parent === '.rt')
    assert.ok(existsSync(join(root, parent, 'cccccccc')))
  }
})

test('fallback cleanup checks the owning window socket even across different temp roots', async t => {
  const { AgyBackend } = await import('../worker/lib/agy-backend.mjs')
  const root = mkdtempSync(join(tmpdir(), 'sd-'))
  const socketPath = join(root, 'tmp1/12345678abcd/s')
  const agyCwd = join(root, 'w/12345678abcd')
  const server = listenUnixSocket(socketPath, 'token', () => {})
  const backend = new AgyBackend({ agyCwd, socketPath })
  t.after(async () => {
    await backend.close()
    rmSync(root, { recursive: true, force: true })
  })
  await server.ready
  const cleanup = () => cleanStaleDirectories(join(root, 'tmp2/98765432dcba/s'), join(root, 'w/98765432dcba'))
  try {
    backend.ensureSandboxDir()
    utimesSync(agyCwd, 1, 1)
    await cleanup()
    assert.ok(existsSync(agyCwd))
  } finally {
    await server.close()
  }
  await cleanup()
  assert.ok(!existsSync(agyCwd))
})
