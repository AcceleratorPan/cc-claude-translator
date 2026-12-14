const AUTH_STATUSES = new Set([401, 403, 'UNAUTHENTICATED', 'PERMISSION_DENIED', 'API_KEY_INVALID'])
const RETRY_DETAIL_RE = /\b(retrying|will retry|recovered)\b/i
const QUOTA_MSG_RE = /^(?:429|RESOURCE_EXHAUSTED)(?:$|:)/
const QUOTA_DIAG_RE = /\b(?:429|RESOURCE_EXHAUSTED)\b/i
const AUTH_DIAG_RE = /\b(?:401|403|UNAUTHENTICATED|API_KEY_INVALID|not logged in|login required|authentication required)\b/i

export function protocolError(message = 'Incomplete translation response') {
  return Object.assign(new Error(message), { errorCode: 'INVALID_RESPONSE' })
}

export function classifiedError(classified, cause) {
  return Object.assign(new Error(classified.message), cause === undefined ? { classified } : { classified, cause })
}

export function httpError(message, httpStatus, errorCode, extra) {
  return Object.assign(new Error(message), { httpStatus, errorCode, ...extra })
}

export function classifyError(err, stderrTail = '', source = 'agy') {
  const code = err?.rpcError?.code ?? err?.code
  const status = err?.httpStatus === 400 ? err.status ?? 400
    : err?.httpStatus ?? err?.rpcError?.data?.status ?? err?.status ?? code
  const closed = err?.exitCode !== undefined || err?.transportClosed
  const detail = closed ? (stderrTail || err?.stderrTail || '').trim().split('\n').at(-1) : err?.rpcError?.message
  const diagnostic = RETRY_DETAIL_RE.test(detail) ? '' : detail
  if (status === 429 || status === 'RESOURCE_EXHAUSTED' || code === 429) {
    return { kind: 'quota', halt: true, message: source + ' quota or rate limit reached' }
  }
  if (AUTH_STATUSES.has(status)) {
    return { kind: 'auth', halt: true, message: source + ' authentication failed' }
  }
  if (err?.name === 'AbortError' || status === 499 || code === -32800 || err?.errorCode === 'CANCELLED') {
    return { kind: 'cancelled', halt: false, message: 'Translation cancelled' }
  }
  if (status == null && QUOTA_MSG_RE.test(err?.message)) {
    return { kind: 'quota', halt: true, message: source + ' quota or rate limit reached' }
  }
  if (!err?.httpStatus && diagnostic) {
    if (QUOTA_DIAG_RE.test(diagnostic)) return { kind: 'quota', halt: true, message: source + ' quota or rate limit reached' }
    if (AUTH_DIAG_RE.test(diagnostic)) {
      return { kind: 'auth', halt: true, message: source + ' authentication failed' }
    }
  }
  if (err?.httpStatus === 400 || err?.httpStatus === 404) {
    return { kind: 'config', halt: true, message: 'Check the API model setting' }
  }
  if (code === 'ENOENT') return { kind: 'config', halt: true, message: 'Make sure agy is installed and on PATH' }
  if (code === 'ACP_TIMEOUT' || err?.errorCode === 'TRANSLATION_TIMEOUT') {
    return { kind: 'timeout', halt: false, message: 'Translation timed out' }
  }
  return { kind: 'other', halt: false, message: source + ' request failed' }
}
