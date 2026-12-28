import http from 'node:http'
import { randomUUID } from 'node:crypto'

function parseFrame(data) {
  try { return JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8')) } catch { return null }
}

/**
 * Dependency-free relay core. It exposes a WebSocket-like connection adapter;
 * a production deployment can bind it to `ws`, uWebSockets, or a reverse proxy.
 * The core itself never parses fishnet request bodies beyond routing metadata.
 */
export function createRelayServer({ validateHello, allowRequest, logger, maxPeers = 10000, maxFrameBytes = 4 * 1024 * 1024, maxSessions = 2048, maxSessionsPerPeer = 128 } = {}) {
  const peers = new Map()
  const sessions = new Map()
  const sessionTtlMs = 120000

  function attach(socket) {
    let peer = null
    const send = (frame) => {
      try { socket.send(JSON.stringify(frame)) } catch { /* connection gone */ }
    }
    const close = () => {
      const ownsPeerSlot = peer && peers.get(peer.deviceId)?.socket === socket
      if (!ownsPeerSlot) return
      peers.delete(peer.deviceId)
      for (const [id, session] of sessions) {
        if (session.from === peer?.deviceId || session.to === peer?.deviceId) {
          const other = peers.get(session.from === peer?.deviceId ? session.to : session.from)
          other?.send({ type: 'error', requestId: id, code: 'UNAVAILABLE', error: 'relay peer disconnected' })
          clearTimeout(session.timer)
          sessions.delete(id)
        }
      }
    }
    const message = (raw) => {
      const frameBytes = Buffer.isBuffer(raw) ? raw.length : Buffer.byteLength(String(raw || ''))
      if (frameBytes > maxFrameBytes) {
        send({ type: 'error', code: 'PROTOCOL', error: 'frame too large' })
        try { socket.close?.(1009, 'frame too large') } catch { /* ignore */ }
        return
      }
      const frame = parseFrame(raw)
      if (!frame) return send({ type: 'error', code: 'PROTOCOL', error: 'invalid frame' })
      if (frame.type === 'hello') {
        if (peer) return send({ type: 'error', code: 'PROTOCOL', error: 'hello already completed' })
        const accepted = validateHello ? validateHello(frame) : { ok: false, error: 'relay validator required' }
        if (!accepted?.ok || !frame.deviceId || peers.size >= maxPeers) {
          return send({ type: 'error', code: 'AUTH', error: accepted?.error || 'relay hello rejected' })
        }
        const acceptedId = String(accepted.deviceId || frame.deviceId)
        const acceptedNetwork = String(accepted.networkId || frame.networkId || '')
        const previous = peers.get(acceptedId)
        if (previous && previous.socket !== socket) {
          try { previous.socket.close?.(4001, 'replaced by a newer connection') } catch { /* ignore */ }
        }
        peer = { deviceId: acceptedId, networkId: acceptedNetwork, socket, send, connectedAt: Date.now() }
        peers.set(peer.deviceId, peer)
        return send({ type: 'hello-ok', deviceId: peer.deviceId, relayId: randomUUID() })
      }
      if (!peer) return send({ type: 'error', code: 'AUTH', error: 'hello required' })
      if (frame.type === 'response' || frame.type === 'error') {
        return forwardResponse(frame, peer.deviceId)
      }
      if (frame.type !== 'request' || !frame.requestId || !frame.to) return send({ type: 'error', code: 'PROTOCOL', error: 'request fields required' })
      if (allowRequest && !allowRequest(frame)) return send({ type: 'error', requestId: frame.requestId, code: 'SCOPE_DENIED', error: 'relay route not enabled' })
      const target = peers.get(frame.to)
      if (!target || target.networkId !== peer.networkId) return send({ type: 'error', requestId: frame.requestId, code: 'UNAVAILABLE', error: 'target offline' })
      if (sessions.has(frame.requestId)) {
        return send({ type: 'error', requestId: frame.requestId, code: 'PROTOCOL', error: 'duplicate requestId' })
      }
      if (sessions.size >= maxSessions) return send({ type: 'error', requestId: frame.requestId, code: 'RATE_LIMITED', error: 'relay session capacity reached' })
      let peerSessions = 0
      for (const session of sessions.values()) if (session.from === peer.deviceId) peerSessions += 1
      if (peerSessions >= maxSessionsPerPeer) return send({ type: 'error', requestId: frame.requestId, code: 'RATE_LIMITED', error: 'peer relay session limit reached' })
      const timer = setTimeout(() => {
        const session = sessions.get(frame.requestId)
        if (!session) return
        peers.get(session.from)?.send({ type: 'error', requestId: frame.requestId, code: 'TIMEOUT', error: 'relay session expired' })
        sessions.delete(frame.requestId)
      }, sessionTtlMs)
      timer.unref?.()
      sessions.set(frame.requestId, { from: peer.deviceId, to: target.deviceId, timer })
      target.send({ ...frame, from: peer.deviceId })
    }
    socket.on?.('message', message)
    socket.on?.('close', close)
    socket.on?.('error', close)
    return { message, close }
  }

  function forwardResponse(frame, senderDeviceId) {
    const session = sessions.get(frame.requestId)
    if (!session) return false
    if (session.to !== senderDeviceId) return false
    const origin = peers.get(session.from)
    origin?.send(frame)
    clearTimeout(session.timer)
    sessions.delete(frame.requestId)
    return true
  }

  return { peers, sessions, attach, forwardResponse, createHttpServer: () => http.createServer((_, res) => { res.writeHead(426); res.end('WebSocket required') }) }
}
