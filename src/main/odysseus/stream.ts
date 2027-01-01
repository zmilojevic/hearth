// One `POST /api/chat_stream` response: server-sent events -> parsed objects (docs/odysseus.md).
export interface StreamError {
  error: string
}

/** Calls `onEvent` for every `data:` object; an `event: error` frame (or an untyped `error`) is passed as `{type:'error'}`. */
export async function readStream(body: ReadableStream<Uint8Array>, onEvent: (e: any) => void): Promise<void> {
  const reader = body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  let eventName = ''
  const line = (raw: string): void => {
    const l = raw.replace(/\r$/, '')
    if (!l) {
      eventName = ''
      return
    }
    if (l.startsWith('event:')) {
      eventName = l.slice(6).trim()
      return
    }
    if (!l.startsWith('data:')) return
    const data = l.slice(5).trim()
    if (!data || data === '[DONE]') return
    let j: any
    try {
      j = JSON.parse(data)
    } catch {
      return
    }
    if (eventName === 'error' || (!j.type && j.error && j.delta === undefined)) {
      const d = j.error ?? j.text ?? j.detail
      onEvent({ type: 'error', error: typeof d === 'string' ? d : JSON.stringify(d ?? j) })
    } else onEvent(j)
  }
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      line(buf.slice(0, nl))
      buf = buf.slice(nl + 1)
    }
  }
  if (buf) line(buf)
}
