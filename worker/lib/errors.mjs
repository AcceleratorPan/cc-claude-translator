export function protocolError(message = 'Incomplete translation response') {
  return Object.assign(new Error(message), { errorCode: 'INVALID_RESPONSE' })
}

export function classifyError(err, stderrTail = '', source = 'agy') {
  const code = err?.rpcError?.code ?? err?.code
  const status = err?.httpStatus === 400 ? err.status ?? 400
    : err?.httpStatus ?? err?.rpcError?.data?.status ?? err?.status ?? code
  const closed = err?.exitCode !== undefined || err?.transportClosed
  const detail = closed ? (stderrTail || err?.stderrTail || '').trim().split('\n').at(-1) : err?.rpcError?.message
  const diagnostic = /\b(retrying|will retry|recovered)\b/i.test(detail) ? '' : detail
  if (status === 429 || status === 'RESOURCE_EXHAUSTED' || code === 429) {
    return { kind: 'quota', halt: true, message: source + ' quota or rate limit reached' }
  }
  if ([401, 403, 'UNAUTHENTICATED', 'PERMISSION_DENIED', 'API_KEY_INVALID'].includes(status)) {
    return { kind: 'auth', halt: true, message: source + ' authentication failed' }
  }
  if (err?.name === 'AbortError' || status === 499 || code === -32800 || err?.errorCode === 'CANCELLED') {
    return { kind: 'cancelled', halt: false, message: 'Translation cancelled' }
  }
  if (status == null && /^(?:429|RESOURCE_EXHAUSTED)(?:$|:)/.test(err?.message)) {
    return { kind: 'quota', halt: true, message: source + ' quota or rate limit reached' }
  }
  if (!err?.httpStatus && diagnostic) {
    if (/\b(?:429|RESOURCE_EXHAUSTED)\b/i.test(diagnostic)) return { kind: 'quota', halt: true, message: source + ' quota or rate limit reached' }
    if (/\b(?:401|403|UNAUTHENTICATED|API_KEY_INVALID|not logged in|login required|authentication required)\b/i.test(diagnostic)) {
      return { kind: 'auth', halt: true, message: source + ' authentication failed' }
    }
  }
  if (err?.httpStatus === 400 || err?.httpStatus === 404) {
    return { kind: 'config', halt: true, message: 'Check the API endpoint and model settings' }
  }
  if (code === 'ENOENT') return { kind: 'config', halt: true, message: 'Check the agy executable path' }
  const message = code === 'ACP_TIMEOUT' ? 'Translation timed out' : source + ' request failed'
  return { kind: 'other', halt: false, message }
}
