globalThis.fetch = async (url, { body }) => {
  process.stdout.write(JSON.stringify({ type: 'geminiRequest', url, body: JSON.parse(body) }) + '\n')
  const reply = { action: 'translated', english: 'Refined via Gemini API failover.', notes: '自动切换' }
  return Response.json({
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(reply) }] } }],
  })
}
