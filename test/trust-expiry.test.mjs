import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createTrustStore } from '../lib/trust.js'

test('expired trust rows are removed from get/list and atomically persisted', (t) => {
  const root = path.join(os.homedir(), '.cache', 'fishnet-trust-expiry')
  fs.mkdirSync(root, { recursive: true })
  const dir = fs.mkdtempSync(path.join(root, 'case-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ } })
  const file = path.join(dir, 'trust.json')
  const store = createTrustStore(file)
  store.put('live', { peerKey: 'live-key', myKey: 'local-key' })
  store.put('expired', { peerKey: 'expired-key', myKey: 'local-key', expiresAt: Date.now() - 1 })
  assert.equal(store.get('expired'), null)
  assert.deepEqual(store.list().map((row) => row.id), ['live'])
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(Object.hasOwn(saved.peers, 'expired'), false)
})
