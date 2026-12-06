export type DeviceTokens = {
  device_id: string
  access_token: string
  refresh_token: string
  access_expires_at: string
  refresh_expires_at: string
}
export type ApprovalLine = {
  approval_id: string
  state: 'waiting' | 'approved' | 'declined' | 'executed'
  operation_id: string
  connection_id: string
  idempotency_key: string
  decided_at: string | null
  line: string
}
export type DevicePair = {
  pairing_id: string
  device_code: string
  user_code: string
  verification_url: string
  interval_seconds: number
  expires_at: string
}
// The broker says why it refused in `detail`, and names some refusals with a `code`. Only a detail it marks
// public is passed on, as one short line of printable text. The read is bounded; anything else leaves the status alone.
async function explanation(r: Response): Promise<{ detail: string; code?: string }> {
  const nothing = { detail: '' }
  const reader = r.body?.getReader()
  if (!reader) return nothing
  const stop = () => void reader.cancel().catch(() => {})
  const timer = setTimeout(stop, 2000)
  try {
    const decoder = new TextDecoder()
    let text = '',
      size = 0
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.length
      if (size > 4096) return nothing
      text += decoder.decode(part.value, { stream: true })
    }
    const body = JSON.parse(text + decoder.decode()) as {
      detail?: unknown
      public?: unknown
      code?: unknown
    } | null
    const code = typeof body?.code === 'string' && /^[a-z_]{1,64}$/.test(body.code) ? body.code : undefined
    if (body?.public !== true || typeof body.detail !== 'string') return { detail: '', code }
    return {
      detail: body.detail
        .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
        .trim()
        .slice(0, 200),
      code,
    }
  } catch {
    return nothing
  } finally {
    clearTimeout(timer)
    stop()
  }
}
async function refusal(r: Response) {
  const { detail, code } = await explanation(r)
  const message = 'Broker returned ' + r.status + (detail ? ': ' + detail : '')
  return Object.assign(Error(message), { status: r.status, ...(code ? { code } : {}) })
}
// A broker that is being updated answers `broker_updating` before it does anything: nothing was sent to a provider and
// nothing is billed, so the same request is sent again, with a fresh host proof. New attempts start for up to half a
// minute; each keeps its own time limit. No other refusal is repeated. In particular `broker_update_interrupted`
// may be billed and is left to the caller.
async function throughUpdate<T>(send: () => Promise<T>): Promise<T> {
  const until = Date.now() + 30000
  for (;;)
    try {
      return await send()
    } catch (error) {
      const { status, code } = error as { status?: number; code?: string }
      if (status !== 503 || code !== 'broker_updating' || Date.now() + 1000 > until) throw error
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
}
export class OpenPassword {
  readonly origin: string
  constructor(
    origin: string,
    private token?: string,
    private hostProof?: (
      origin: string,
      method: string,
      path: string,
      authorization: string,
      body: string | Uint8Array,
    ) => Promise<Record<string, string>>,
  ) {
    const u = new URL(origin)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
    if (
      u.username ||
      u.password ||
      u.pathname !== '/' ||
      u.search ||
      u.hash ||
      !(u.protocol === 'https:' || (local && u.protocol === 'http:'))
    )
      throw Error('Use a secure broker origin')
    this.origin = u.origin
  }
  async request<T>(path: string, body?: unknown, idempotencyKey?: string): Promise<T> {
    if (!path.startsWith('/v1/') || path.includes('..') || path.includes('\\'))
      throw Error('Invalid broker path')
    return throughUpdate(() => this.once<T>(path, body, idempotencyKey))
  }
  private async once<T>(path: string, body?: unknown, idempotencyKey?: string): Promise<T> {
    const r = await fetch(this.origin + path, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(90000),
      headers: {
        ...(await this.hostProof?.(
          this.origin,
          body ? 'POST' : 'GET',
          path,
          this.token ? 'Bearer ' + this.token : '',
          body ? JSON.stringify(body) : '',
        )),
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        'Content-Type': 'application/json',
        'OpenPassword-Protocol-Version': '1',
        'OpenPassword-Capabilities': 'expected-binding',
        ...(this.token ? { Authorization: 'Bearer ' + this.token } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    })
    if (r.headers.get('openpassword-protocol-version') !== '1')
      throw Object.assign(Error('Broker protocol unavailable'), { status: r.status })
    if (!r.ok) {
      const error = await refusal(r)
      // A pairing that ran out gets its own instruction.
      if (path === '/v1/device/token' && error.message === 'Broker returned 400: Expired pairing')
        error.message = 'Pairing expired. Start a new pairing request.'
      throw error
    }
    return r.status === 204 ? (undefined as T) : ((await r.json()) as T)
  }
  /** Fetch an artifact's exact bytes (not re-serialized, so a content digest can be checked). */
  async artifact(id: string): Promise<Uint8Array> {
    if (!/^art_[0-9a-f-]{36}$/.test(id)) throw Error('Invalid artifact id')
    const path = '/v1/artifacts/' + id
    return throughUpdate(() => this.bytes(path))
  }
  private async bytes(path: string): Promise<Uint8Array> {
    const r = await fetch(this.origin + path, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(90000),
      headers: {
        ...(await this.hostProof?.(
          this.origin,
          'GET',
          path,
          this.token ? 'Bearer ' + this.token : '',
          '',
        )),
        'OpenPassword-Protocol-Version': '1',
        ...(this.token ? { Authorization: 'Bearer ' + this.token } : {}),
      },
    })
    if (r.headers.get('openpassword-protocol-version') !== '1')
      throw Object.assign(Error('Broker protocol unavailable'), { status: r.status })
    if (!r.ok) throw await refusal(r)
    return new Uint8Array(await r.arrayBuffer())
  }
  chat(model: string, prompt: string, maxTokens: number, key: string) {
    if (!key.trim() || !Number.isSafeInteger(maxTokens) || maxTokens < 1)
      throw Error('Provide an idempotency key and a positive output token limit')
    return this.request(
      '/v1/chat/completions',
      {
        model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
        stream: false,
      },
      key,
    )
  }
  pair(device_name: string) {
    return this.request<DevicePair>('/v1/device/authorizations', { device_name })
  }
  async redeem(device_code: string, attempt = crypto.randomUUID()) {
    const send = () => this.request<DeviceTokens>('/v1/device/token', { device_code }, attempt)
    try {
      return await send()
    } catch (error) {
      if (
        !(error instanceof TypeError) &&
        !(error instanceof DOMException && error.name === 'TimeoutError')
      )
        throw error
      return send()
    }
  }
  refresh(refresh_token: string) {
    return this.request<DeviceTokens>('/v1/device/token/refresh', { refresh_token })
  }
  connections() {
    return this.request<unknown[]>('/v1/connections')
  }
  /** The approvals this grant asked for, newest first; with a key, only that request's. */
  approvals(key?: string) {
    // Dots are escaped too, so a key holding two of them is not mistaken for a parent path.
    const query = key === undefined ? '' : '?key=' + encodeURIComponent(key).replace(/\./g, '%2E')
    return this.request<ApprovalLine[]>('/v1/approvals' + query)
  }
  invoke(
    connection_id: string,
    operation_id: string,
    args: Record<string, unknown>,
    idempotency_key: string,
    expect?: { external_identity: string; connection_revision: string },
  ) {
    return this.request('/v1/operations/' + encodeURIComponent(operation_id) + ':invoke', {
      connection_id,
      operation_id,
      arguments: args,
      idempotency_key,
      ...(expect ? { expect } : {}),
    })
  }

  /** Resume an approved YouTube relay session with the original immutable media. */
  async uploadYouTube(
    session: {
      connection_id: string
      upload_url: string
      relay_seal: string
      mime_type: string
      size_bytes: number
      content_sha256: string
    },
    media: Blob,
    signal?: AbortSignal,
  ) {
    if (!this.token || !session.relay_seal || !media.size || media.size !== session.size_bytes)
      throw Error('Missing relay authorization or incorrect media size')
    const chunkSize = 4 * 1024 * 1024
    const { createHash } = await import('node:crypto')
    const hash = createHash('sha256')
    for (let i = 0; i < media.size; i += chunkSize) {
      signal?.throwIfAborted()
      hash.update(new Uint8Array(await media.slice(i, i + chunkSize).arrayBuffer()))
    }
    if (hash.digest('hex') !== session.content_sha256.replace(/^sha256:/, ''))
      throw Error('Media digest differs from the approved digest')
    const probe = 'bytes */' + media.size
    const exchange = async (range: string, chunk?: Blob) => {
      const timeout = AbortSignal.timeout(150000)
      const r = await fetch(this.origin + '/v1/youtube/uploads:relay', {
        method: 'POST',
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: {
          ...(await this.hostProof?.(
            this.origin,
            'PUT',
            '/v1/youtube/uploads:relay',
            'Bearer ' + this.token,
            chunk ? new Uint8Array(await chunk.arrayBuffer()) : '',
          )),
          'Content-Type': 'application/octet-stream',
          'OpenPassword-Protocol-Version': '1',
          Authorization: 'Bearer ' + this.token,
          'openpassword-upload-link': session.upload_url,
          'openpassword-relay-seal': session.relay_seal,
          'openpassword-connection': session.connection_id,
          'openpassword-content-type': session.mime_type,
          'openpassword-content-range': range,
        },
        body: chunk,
      })
      if (!r.ok || r.headers.get('openpassword-protocol-version') !== '1')
        throw Error('Broker relay refused transfer (' + r.status + ')')
      return (await r.json()) as {
        status: number
        range: string | null
        resource: { id: string | null; status: { privacyStatus: string | null } } | null
      }
    }
    let response = await exchange(probe),
      offset = 0,
      lastEnd = media.size - 1,
      stalls = 0
    for (;;) {
      if ([200, 201].includes(response.status) && response.resource) return response.resource
      if (response.status !== 308)
        throw Error('Upload outcome requires reconciliation (' + response.status + ')')
      const match = response.range === null ? null : /^bytes=0-(\d+)$/.exec(response.range)
      if (response.range !== null && !match) throw Error('Invalid provider acknowledgement')
      const next = match ? Number(match[1]) + 1 : 0
      if (!Number.isSafeInteger(next) || next < offset || next > lastEnd + 1 || next >= media.size)
        throw Error('Inconsistent provider acknowledgement')
      stalls = next === offset ? stalls + 1 : 0
      if (stalls > 3) throw Error('Provider acknowledged no progress')
      offset = next
      lastEnd = Math.min(media.size, offset + chunkSize) - 1
      try {
        response = await exchange(
          'bytes ' + offset + '-' + lastEnd + '/' + media.size,
          media.slice(offset, lastEnd + 1),
        )
        if (response.status >= 500 || response.status === 429) response = await exchange(probe)
      } catch {
        signal?.throwIfAborted()
        response = await exchange(probe)
      }
    }
  }
}
