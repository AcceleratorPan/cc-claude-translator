const QUOTA_RE = /\b429\b|RESOURCE_EXHAUSTED|quota|rate[- ]?limit|too many requests|exhausted/i
const AUTH_RE = /\bauth(?:entication)?[ _-](?:required|failed)\b|UNAUTHENTICATED|API_KEY_INVALID|invalid api key|not authenticated|not logged in|please sign in|login required|\b401\b|\b403\b/i
const CANCEL_RE = /\bcancell?ed\b|\baborted?\b|AbortError/i

export function classifyError(err, stderrTail = '', source = 'agy') {
  const code = err?.rpcError?.code ?? err?.code
  const status = err?.rpcError?.data?.status ?? err?.status ?? err?.httpStatus
  const rawMsg = String(err?.rpcError?.message ?? err?.message ?? err ?? 'unknown error')
  const capturedTail = err?.stderrTail?.trim() ?? ''
  const tail = String(stderrTail ?? '').trim() || capturedTail

  if (err?.name === 'AbortError' || CANCEL_RE.test(rawMsg)) {
    return { kind: 'cancelled', halt: false, message: rawMsg }
  }

  const classifyText = text => (QUOTA_RE.test(text) ? 'quota' : AUTH_RE.test(text) ? 'auth' : undefined)
  const classifyLastLine = stderr => {
    const line = stderr.slice(stderr.lastIndexOf('\n') + 1)
    if (!/\b(?:retrying|will retry|recovered)\b/i.test(line)) return classifyText(line)
  }

  const currentKind =
    code === 429 || status === 429 || status === 'RESOURCE_EXHAUSTED'
      ? 'quota'
      : status === 401 || status === 403 || status === 'UNAUTHENTICATED'
        ? 'auth'
        : classifyText(rawMsg)

  const transportClosed = err?.exitCode !== undefined || err?.transportClosed
  const kind =
    currentKind ??
    (transportClosed ? classifyLastLine(tail) ?? classifyLastLine(capturedTail) : undefined)

  const detail = tail.slice(-500)
  const withTail = detail && !rawMsg.includes(detail) ? `${rawMsg}\n${detail}` : rawMsg
  const haltDetail = transportClosed ? withTail : rawMsg

  if (kind === 'quota') {
    return {
      kind: 'quota',
      halt: true,
      message: `${source} quota or rate limit reached (${haltDetail})`,
    }
  }

  if (kind === 'auth') {
    return {
      kind: 'auth',
      halt: true,
      message: `${source} authentication failed (${haltDetail})`,
    }
  }

  return {
    kind: 'other',
    halt: false,
    message: withTail,
  }
}
