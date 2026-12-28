import { randomUUID } from 'node:crypto'

function wsCtor(factory) {
  if (typeof factory === 'function') return factory
  if (typeof globalThis.WebSocket === 'function') return globalThis.WebSocket
  return null
}

function peerHasRelay(peer) {
  return Array.isArray(peer?.addresses) && peer.addresses.some((address) => address?.type === 'relay' || address?.relay)
}

/**
 * Minimal multiplexed relay client. The relay only forwards frames; fishnet
 * request authentication remains in the frame headers and is verified by the
 * destination node. A WebSocket constructor can be injected for tests or for
 * runtimes that provide a different WebSocket implementation.
 */
export function createRelayClient({ config, identity, membership, peerCache, WebSocket: WebSocketFactory, logger } = {}) {
  const network = config?.network || {}
  const urls = Array.isArray(network.relayUrls) ? network.relayUrls.filter(Boolean) : []
  const pending = new Map()
  let socket = null
  let connecting = null
  let closed = false
  let lastError = ''
  let connectedAt = 0
  let requestHandler = null
  let helloPending = null

  const getMembership = () => typeof membership === 'function' ? membership() : membership
  const canHandle = (peerId) => Boolean(network.enabled && network.allowRelay !== false && urls.length && peerHasRelay(peerCache?.list?.().find((peer) => peer.id === peerId)))
  const invalidRelayUrl = urls.find((url) => !/^wss:\/\//i.test(String(url)))

  function failPending(error) {
    for (const [requestId, entry] of pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
      pending.delete(requestId)
    }
  }

  function onMessage(data) {
    let frame
    try { frame = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8')) } catch {
      logger?.warn?.('fishnet relay ignored invalid frame')
      return
    }
    if (frame.type === 'hello-ok') {
      if (helloPending) {
        clearTimeout(helloPending.timer)
        const resolve = helloPending.resolve
        helloPending = null
        resolve(socket)
      }
      return
    }
    if (frame.type === 'error' && !frame.requestId) {
      lastError = String(frame.error || frame.code || 'relay authentication failed')
      if (helloPending) {
        clearTimeout(helloPending.timer)
        const reject = helloPending.reject
        helloPending = null
        try { socket?.close?.() } catch { /* ignore */ }
        reject(Object.assign(new Error(lastError), { code: frame.code || 'AUTH', retryable: false }))
      }
      return
    }
    if (frame.type === 'request') {
      if (!requestHandler) return
      Promise.resolve(requestHandler(frame)).then((result) => {
        const output = result || {}
        const raw = output.text !== undefined
          ? String(output.text)
          : JSON.stringify(output.json ?? output.body ?? {})
        try {
          socket?.send(JSON.stringify({
            type: 'response',
            requestId: frame.requestId,
            status: Number(output.status || 200),
            headers: output.headers || {},
            body: raw,
          }))
        } catch { /* relay disappeared */ }
      }).catch((err) => {
        try {
          socket?.send(JSON.stringify({ type: 'error', requestId: frame.requestId, code: err.code || 'INTERNAL', error: String(err.message || err) }))
        } catch { /* relay disappeared */ }
      })
      return
    }
    const entry = pending.get(frame.requestId)
    if (!entry) return
    pending.delete(frame.requestId)
    clearTimeout(entry.timer)
    if (frame.type === 'error' || frame.code) {
      entry.reject(Object.assign(new Error(frame.error || 'relay request failed'), {
        code: frame.code || 'UNAVAILABLE',
        retryable: frame.code === 'UNAVAILABLE' || frame.code === 'TIMEOUT',
      }))
      return
    }
    const raw = frame.body === undefined ? '' : (typeof frame.body === 'string' ? frame.body : JSON.stringify(frame.body))
    let json
    try { json = raw ? JSON.parse(raw) : {} } catch { json = {} }
    entry.resolve({
      status: Number(frame.status || 200),
      headers: frame.headers || {},
      text: raw,
      json,
    })
  }

  function bind(ws) {
    const closedHandler = () => {
      if (socket === ws) socket = null
      connecting = null
      const error = Object.assign(new Error('fishnet relay disconnected'), { code: 'UNAVAILABLE', retryable: true })
      failPending(error)
    }
    const errorHandler = (event) => {
      lastError = String(event?.message || event?.error?.message || 'relay error')
    }
    if (typeof ws.addEventListener === 'function') {
          ws.addEventListener('message', (event) => onMessage(event.data))
      ws.addEventListener('close', closedHandler)
      ws.addEventListener('error', errorHandler)
    } else {
      ws.onmessage = (event) => onMessage(event.data)
      ws.onclose = closedHandler
      ws.onerror = errorHandler
    }
  }

  async function connect(timeoutMs = 10000) {
    if (socket && (socket.readyState === undefined || socket.readyState === 1)) return socket
    if (connecting) return connecting
    const Ctor = wsCtor(WebSocketFactory)
    if (!Ctor || !urls.length) throw Object.assign(new Error('relay 未配置 WebSocket 或 relayUrls'), { code: 'CONFIG', retryable: false })
    if (invalidRelayUrl) throw Object.assign(new Error('relayUrls 必须使用 wss://'), { code: 'CONFIG', retryable: false })
    closed = false
    connecting = new Promise((resolve, reject) => {
      let last
      let index = 0
      const tryNext = () => {
        if (index >= urls.length) {
          connecting = null
          reject(last || Object.assign(new Error('relay unavailable'), { code: 'UNAVAILABLE', retryable: true }))
          return
        }
        const url = urls[index++]
        let ws
        try { ws = new Ctor(url) } catch (err) { last = err; tryNext(); return }
        const timer = setTimeout(() => {
          try { ws.close?.() } catch { /* ignore */ }
          last = Object.assign(new Error(`relay connect timeout: ${url}`), { code: 'TIMEOUT', retryable: true })
          tryNext()
        }, timeoutMs)
        const onOpen = () => {
          clearTimeout(timer)
          socket = ws
          bind(ws)
          connectedAt = Date.now()
          lastError = ''
          const m = getMembership() || {}
          helloPending = {
            resolve: (value) => { connecting = null; resolve(value) },
            reject: (error) => { connecting = null; reject(error) },
            timer: setTimeout(() => {
              helloPending = null
              try { ws.close?.() } catch { /* ignore */ }
              connecting = null
              reject(Object.assign(new Error('relay hello timeout'), { code: 'TIMEOUT', retryable: true }))
            }, timeoutMs),
          }
          try { ws.send(JSON.stringify({ type: 'hello', networkId: network.networkId || 'default', deviceId: identity?.deviceId, token: m.token || '', protocol: 1 })) } catch (err) {
            clearTimeout(helloPending.timer)
            helloPending = null
            connecting = null
            reject(err)
          }
        }
        const onError = (err) => {
          clearTimeout(timer)
          last = Object.assign(new Error(String(err?.message || 'relay connect failed')), { code: 'UNAVAILABLE', retryable: true })
          tryNext()
        }
        if (typeof ws.addEventListener === 'function') {
          ws.addEventListener('open', onOpen, { once: true })
          ws.addEventListener('error', onError, { once: true })
        } else {
          ws.onopen = onOpen
          ws.onerror = onError
        }
      }
      tryNext()
    })
    return connecting
  }

  return {
    canHandle,
    handles: canHandle,
    connect,
    state() { return { configured: urls.length > 0, connected: Boolean(socket), connectedAt, lastError, pending: pending.size } },
    setRequestHandler(handler) { requestHandler = typeof handler === 'function' ? handler : null },
    async request(peerId, pathname, body, timeoutMs = 30000, method = 'POST', headers = {}) {
      if (!canHandle(peerId)) throw Object.assign(new Error(`peer ${peerId} 没有 relay 路由`), { code: 'UNAVAILABLE', retryable: false })
      const ws = await connect(Math.min(timeoutMs, 10000))
      const requestId = randomUUID()
      const raw = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body))
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId)
          reject(Object.assign(new Error(`relay request timeout: ${peerId} ${pathname}`), { code: 'TIMEOUT', retryable: true }))
        }, timeoutMs)
        pending.set(requestId, { resolve, reject, timer })
        try {
          ws.send(JSON.stringify({ type: 'request', requestId, networkId: network.networkId || 'default', from: identity?.deviceId, to: peerId, route: pathname, method, headers, body: raw }))
        } catch (err) {
          clearTimeout(timer)
          pending.delete(requestId)
          reject(Object.assign(err, { code: 'UNAVAILABLE', retryable: true }))
        }
      })
    },
    async close() {
      closed = true
      failPending(Object.assign(new Error('relay client closed'), { code: 'ABORTED', retryable: false }))
      try { socket?.close?.() } catch { /* ignore */ }
      socket = null
      connecting = null
    },
  }
}
