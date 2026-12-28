import test from 'node:test'
import assert from 'node:assert/strict'
import { createRelayServer } from '../lib/relay-server.js'

class Socket {
  constructor() { this.listeners = new Map(); this.sent = [] }
  on(name, fn) { const list = this.listeners.get(name) || []; list.push(fn); this.listeners.set(name, list) }
  emit(name, value) { for (const fn of this.listeners.get(name) || []) fn(value) }
  send(value) { this.sent.push(JSON.parse(value)) }
}

test('relay server authenticates peers and forwards request/response frames', () => {
  const relay = createRelayServer({ validateHello: (frame) => ({ ok: frame.token === 'ok', deviceId: frame.deviceId, networkId: frame.networkId }) })
  const a = new Socket()
  const b = new Socket()
  relay.attach(a)
  relay.attach(b)
  a.emit('message', JSON.stringify({ type: 'hello', deviceId: 'a', networkId: 'n', token: 'ok' }))
  b.emit('message', JSON.stringify({ type: 'hello', deviceId: 'b', networkId: 'n', token: 'ok' }))
  assert.equal(a.sent[0].type, 'hello-ok')
  assert.equal(b.sent[0].type, 'hello-ok')
  a.emit('message', JSON.stringify({ type: 'request', requestId: 'r1', to: 'b', route: '/fishnet/hello', body: '' }))
  assert.equal(b.sent.at(-1).requestId, 'r1')
  b.emit('message', JSON.stringify({ type: 'response', requestId: 'r1', status: 200, body: '{"ok":true}' }))
  assert.equal(a.sent.at(-1).requestId, 'r1')
  assert.equal(relay.sessions.size, 0)
})
