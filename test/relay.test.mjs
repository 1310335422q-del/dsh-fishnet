import test from 'node:test'
import assert from 'node:assert/strict'
import { createRelayClient } from '../lib/relay-client.js'

class FakeSocket {
  static instances = []
  constructor(url) {
    this.url = url
    this.listeners = new Map()
    this.sent = []
    this.readyState = 0
    FakeSocket.instances.push(this)
    queueMicrotask(() => this.emit('open', {}))
  }
  addEventListener(name, fn) { const list = this.listeners.get(name) || []; list.push(fn); this.listeners.set(name, list) }
  emit(name, event) { for (const fn of this.listeners.get(name) || []) fn(event) }
  send(value) { this.sent.push(JSON.parse(value)) }
  close() { this.readyState = 3; this.emit('close', {}) }
}

test('relay client performs handshake and correlates responses', async () => {
  FakeSocket.instances = []
  const client = createRelayClient({
    config: { network: { enabled: true, networkId: 'n', relayUrls: ['wss://relay'], allowRelay: true } },
    identity: { deviceId: 'a' },
    membership: { token: 'secret' },
    peerCache: { list: () => [{ id: 'b', addresses: [{ type: 'relay', relay: 'r1' }] }] },
    WebSocket: FakeSocket,
  })
  const promise = client.request('b', '/fishnet/hello', { x: 1 }, 1000)
  await new Promise((resolve) => setImmediate(resolve))
  const socket = FakeSocket.instances[0]
  assert.equal(socket.sent[0].type, 'hello')
  assert.equal(socket.sent[0].token, 'secret')
  socket.emit('message', { data: JSON.stringify({ type: 'hello-ok', deviceId: 'a' }) })
  await new Promise((resolve) => setImmediate(resolve))
  const request = socket.sent.find((frame) => frame.type === 'request')
  assert.equal(request.headers['x-fishnet-key-v2'], undefined)
  socket.emit('message', { data: JSON.stringify({ requestId: request.requestId, status: 200, body: JSON.stringify({ ok: true }) }) })
  assert.deepEqual((await promise).json, { ok: true })
  await client.close()
})

test('relay client refuses peers without relay route', async () => {
  const client = createRelayClient({
    config: { network: { enabled: true, relayUrls: ['wss://relay'] } },
    identity: { deviceId: 'a' },
    peerCache: { list: () => [{ id: 'b', addresses: [] }] },
    WebSocket: FakeSocket,
  })
  await assert.rejects(() => client.request('b', '/fishnet/hello'), /没有 relay 路由/)
})
