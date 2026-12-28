import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadNetworkIdentity } from '../lib/network-identity.js'
import { createNetworkPeerCache } from '../lib/network-peer-cache.js'
import { createNetworkController } from '../lib/network-controller.js'

test('network identity is stable and stores a public/private key pair', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-identity-'))
  const file = path.join(dir, 'identity.json')
  const one = loadNetworkIdentity(file)
  const two = loadNetworkIdentity(file)
  assert.equal(one.deviceId, two.deviceId)
  assert.match(one.publicKey, /BEGIN PUBLIC KEY/)
  assert.match(one.privateKey, /BEGIN PRIVATE KEY/)
  assert.equal((fs.statSync(file).mode & 0o077), 0)
})

test('network peer cache replaces and upserts peers durably', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-cache-'))
  const cache = createNetworkPeerCache(path.join(dir, 'peers.json'))
  cache.setNetwork('default')
  cache.replace([{ id: 'a', name: 'A' }])
  cache.upsert({ id: 'b', name: 'B' })
  assert.deepEqual(cache.list().map((peer) => peer.id), ['a', 'b'])
  const again = createNetworkPeerCache(cache.file)
  assert.deepEqual(again.list().map((peer) => peer.id), ['a', 'b'])
})

test('controller supports code enrollment and authenticated peer listing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-controller-'))
  const controller = createNetworkController({ networkId: 'default', joinCode: 'JOIN-123', storeFile: path.join(dir, 'store.json') })
  const server = controller.createServer({ host: '127.0.0.1', port: 0 })
  await new Promise((resolve) => server.once('listening', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const pending = await fetch(`${base}/v1/enroll/request`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ networkId: 'default', deviceId: 'a', publicKey: 'pub-a', code: 'wrong' }) })
  assert.equal(pending.status, 202)
  const pendingBody = await pending.json()
  assert.equal(typeof pendingBody.requestToken, 'string')
  const status = await fetch(`${base}/v1/enroll/status?deviceId=a&requestId=${encodeURIComponent(pendingBody.requestId)}&requestToken=${encodeURIComponent(pendingBody.requestToken)}`)
  assert.equal(status.status, 202)
  const enrolled = await fetch(`${base}/v1/enroll/request`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ networkId: 'default', deviceId: 'a', publicKey: 'pub-a', code: 'JOIN-123', capabilities: ['exec'] }) })
  assert.equal(enrolled.status, 200)
  const membership = (await enrolled.json()).membership
  const peers = await fetch(`${base}/v1/peers`, { headers: { 'x-fishnet-device-id': 'a', 'x-fishnet-membership-token': membership.token } })
  assert.equal(peers.status, 200)
  assert.deepEqual((await peers.json()).peers, [])
  const second = await fetch(`${base}/v1/enroll/request`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ networkId: 'default', deviceId: 'b', publicKey: 'pub-b', code: 'JOIN-123' }) })
  assert.equal(second.status, 200)
  const secondBody = await second.json()
  assert.equal(typeof secondBody.credentials.a.peerKey, 'string')
  assert.equal(typeof secondBody.credentials.a.myKey, 'string')
  const revoke = await fetch(`${base}/v1/enroll/revoke`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-fishnet-device-id': 'a', 'x-fishnet-membership-token': membership.token }, body: JSON.stringify({ deviceId: 'a' }) })
  assert.equal(revoke.status, 200)
  const resurrect = await fetch(`${base}/v1/enroll/request`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ networkId: 'default', deviceId: 'a', publicKey: 'pub-a', code: 'JOIN-123' }) })
  assert.equal(resurrect.status, 403)
  await new Promise((resolve) => server.close(resolve))
})

test('approved enrollment survives another device registration and status polling', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-controller-'))
  const controller = createNetworkController({ networkId: 'default', adminToken: 'ADMIN', storeFile: path.join(dir, 'store.json') })
  const server = controller.createServer({ host: '127.0.0.1', port: 0 })
  await new Promise((resolve) => server.once('listening', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const enroll = async (deviceId) => fetch(`${base}/v1/enroll/request`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ networkId: 'default', deviceId, publicKey: `pub-${deviceId}`, code: 'wrong' }),
  })
  const pending = await enroll('a')
  const pendingBody = await pending.json()
  assert.equal(pending.status, 202)
  const approve = await fetch(`${base}/v1/enroll/approve`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-fishnet-admin-token': 'ADMIN' },
    body: JSON.stringify({ deviceId: 'a' }),
  })
  assert.equal(approve.status, 200)
  const second = await enroll('b')
  assert.equal(second.status, 202)
  const status = await fetch(`${base}/v1/enroll/status?deviceId=a&requestId=${encodeURIComponent(pendingBody.requestId)}`, {
    headers: { 'x-fishnet-enrollment-token': pendingBody.requestToken },
  })
  assert.equal(status.status, 200)
  assert.equal((await status.json()).membership.deviceId, 'a')
  await new Promise((resolve) => server.close(resolve))
})
