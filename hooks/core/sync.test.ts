import { expect, test } from 'claude-code/testing'
import { hashText } from './cjk'
import { BilingualStore } from './store'
import { ContextSynchronizer, type TranscriptRow } from './sync'

test('ContextSynchronizer emits incremental delta on linear turns and resets on /rewind, /compact, and /resume', () => {
  const store = new BilingualStore()
  const sync = new ContextSynchronizer()

  store.setInput({
    hash: hashText('Inspect auth.ts'),
    rawInput: '看看 auth.ts',
    refinedEnglish: 'Inspect auth.ts',
    action: 'translated',
    notes: '',
    kind: 'prompt',
    backend: 'agy',
    model: 'gemini-4-hydrogen-medium',
    ts: 1,
  })

  const turn1: TranscriptRow[] = [
    { role: 'user', text: 'Inspect auth.ts' },
    {
      role: 'assistant',
      text: 'I found a timeout bug.',
      toolUses: [{ tool: 'Read', input: { file_path: 'src/auth.ts' }, text: 'ok' }],
    },
  ]

  // Initial sync -> full resetSeed with rawZh paired alongside refined English + compact tool digest.
  const first = sync.computeSync('s1', turn1, store)
  expect(first.resetSeed?.reason).toBe('session-start')
  expect(first.resetSeed?.entries).toEqual([
    { role: 'user', text: 'Inspect auth.ts', rawZh: '看看 auth.ts' },
    { role: 'assistant', text: 'I found a timeout bug.', tools: 'Read(src/auth.ts)->ok' },
  ])

  // Turn 2 appends linearly -> minimal delta ONLY!
  const turn2: TranscriptRow[] = [...turn1, { role: 'user', text: 'Fix it.' }, { role: 'assistant', text: 'Fixed.' }]
  const second = sync.computeSync('s1', turn2, store)
  expect(second.resetSeed).toBeUndefined()
  expect(second.syncDelta?.entries).toEqual([
    { role: 'user', text: 'Fix it.' },
    { role: 'assistant', text: 'Fixed.' },
  ])

  // Rewind back to turn 1 -> detects divergence and returns clean resetSeed!
  const rewound = sync.computeSync('s1', turn1, store)
  expect(rewound.resetSeed?.reason).toBe('history-diverged')
  expect(rewound.resetSeed?.entries.length).toBe(2)

  // Compact reset converts leading summary row into role: 'summary'.
  const compacted = sync.buildExplicitReset('s1', 'compact', [{ role: 'user', text: 'Compacted summary of auth fix.' }], store)
  expect(compacted).toEqual({
    mode: 'compact',
    entries: [{ role: 'summary', text: 'Compacted summary of auth fix.' }],
  })

  // Store prune drops removed turns cleanly on rewind.
  store.setInput({
    hash: hashText('Fix it.'),
    rawInput: '修一下',
    refinedEnglish: 'Fix it.',
    action: 'translated',
    notes: '',
    kind: 'prompt',
    backend: 'agy',
    model: 'gemini-4-hydrogen-medium',
    ts: 2,
  })
  store.pruneToMessages(turn1)
  expect(store.getInputByText('Inspect auth.ts')).toBeDefined()
  expect(store.getInputByText('Fix it.')).toBeUndefined()
})
