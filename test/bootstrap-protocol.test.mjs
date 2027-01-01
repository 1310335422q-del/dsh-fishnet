import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { createJoinProof, verifyJoinResponse } from '../lib/bootstrap-protocol.js'
import { makeKey, makeNonce } from '../lib/crypto.js'

function fixture() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const serverPublicKeyPem = publicKey.export({ type: 'spki', format: 'pem' })
  const token = makeKey()
  const expected = {
    serverId: 'server-device-id',
    serverNetworkId: 'server-network-id',
    serverPublicKeyPem,
    clientId: 'client-device-id',
    clientNonce: makeNonce(),
    token,
    role: 'operator',
  }
  const proof = createJoinProof({
    serverId: expected.serverId,
    serverNetworkId: expected.serverNetworkId,
    clientId: expected.clientId,
    clientNonce: expected.clientNonce,
    token,
    key: makeKey(),
    role: expected.role,
    issuedAt: 1_800_000_000_000,
  })
  const signature = sign(null, Buffer.from(JSON.stringify(proof)), privateKey).toString('base64')
  const response = {
    ok: true,
    id: expected.serverId,
    name: 'Fishnet server',
    key: proof.key,
    role: proof.role,
    proof,
    signature,
  }
  return { expected, response }
}

test('pinned Ed25519 join proof validates full identity, nonce, token, key, role and time', () => {
  const { expected, response } = fixture()
  assert.deepEqual(verifyJoinResponse(response, expected, { now: response.proof.issuedAt }), { ok: true, proof: response.proof })
})

test('join proof rejects altered server id/network identity/client nonce/token/role', () => {
  const { expected, response } = fixture()
  for (const patch of [
    { serverId: 'attacker' },
    { serverNetworkId: 'attacker-network' },
    { clientId: 'other-client' },
    { clientNonce: 'replayed-nonce' },
    { token: makeKey() },
    { role: 'admin' },
  ]) {
    assert.equal(verifyJoinResponse(response, { ...expected, ...patch }, { now: response.proof.issuedAt }).ok, false)
  }
})

test('join proof rejects signature tampering, unsigned id/key and stale proof timestamp', () => {
  const { expected, response } = fixture()
  const changedSignature = { ...response, signature: Buffer.alloc(64, 1).toString('base64') }
  assert.equal(verifyJoinResponse(changedSignature, expected, { now: response.proof.issuedAt }).reason, 'signature_invalid')
  assert.equal(verifyJoinResponse({ ...response, id: 'attacker' }, expected, { now: response.proof.issuedAt }).reason, 'response_id_mismatch')
  assert.equal(verifyJoinResponse({ ...response, key: makeKey() }, expected, { now: response.proof.issuedAt }).reason, 'response_key_mismatch')
  assert.equal(verifyJoinResponse(response, expected, { now: response.proof.issuedAt + 11 * 60 * 1000 }).reason, 'proof_time_invalid')
})
