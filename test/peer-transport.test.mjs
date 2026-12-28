import test from 'node:test'
import assert from 'node:assert/strict'
import { createPeerTransport } from '../lib/peer-transport.js'

function deps(overrides = {}) {
  const calls = []
  const base = {
    registry: { get: (id) => id === 'lan' ? { id } : null },
    sshPeers: {
      handles: (id) => id === 'ssh',
      request: async (...args) => { calls.push(['ssh', ...args]); return { via: 'ssh' } },
    },
    relay: {
      handles: (id) => id === 'relay',
      request: async (...args) => { calls.push(['relay', ...args]); return { via: 'relay' } },
    },
    peerUrl: (id, path) => `http://${id}${path}`,
    signHeaders: () => ({ 'x-fishnet-key-v2': 'test' }),
    httpRequest: async (...args) => { calls.push(['direct', ...args]); return { via: 'direct' } },
    markPeer: () => {},
    calls,
  }
  return { ...base, ...overrides }
}

test('routes LAN peers through direct transport', async () => {
  const d = deps()
  const transport = createPeerTransport(d)
  assert.equal(transport.route('lan'), 'direct')
  assert.deepEqual(await transport.request('lan', '/fishnet/hello'), { via: 'direct' })
})

test('routes configured SSH peers through SSH transport', async () => {
  const d = deps()
  const transport = createPeerTransport(d)
  assert.equal(transport.route('ssh'), 'ssh')
  assert.deepEqual(await transport.request('ssh', '/fishnet/hello'), { via: 'ssh' })
  assert.deepEqual(d.calls[0].slice(0, 4), ['ssh', 'ssh', '/fishnet/hello', {}])
  assert.equal(d.calls[0][4], 'POST')
  assert.equal(d.calls[0][5], 30000)
})

test('routes relay-only peers through relay transport', async () => {
  const d = deps()
  const transport = createPeerTransport(d)
  assert.equal(transport.route('relay'), 'relay')
  assert.deepEqual(await transport.request('relay', '/fishnet/hello'), { via: 'relay' })
})

test('supports relay preference without changing default direct preference', () => {
  const d = deps({
    registry: { get: () => ({ id: 'both' }) },
    relay: { handles: (id) => id === 'both', request: async () => ({}) },
  })
  const transport = createPeerTransport(d)
  assert.equal(transport.route('both'), 'direct')
  assert.equal(transport.route('both', { preferDirect: false }), 'relay')
})

test('reports unknown peers as unavailable', () => {
  const transport = createPeerTransport(deps())
  assert.equal(transport.handles('missing'), false)
  assert.throws(() => transport.route('missing'), /没有可用传输/)
})
