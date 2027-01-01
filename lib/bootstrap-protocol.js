import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto'

export const JOIN_PROOF_PROTOCOL = 'fishnet-join-v1'

export function bootstrapTokenHash(token) {
  return createHash('sha256').update(String(token || ''), 'utf8').digest('hex')
}

/** Build the exact proof object that the server signs with its persistent Ed25519 network identity. */
export function createJoinProof({
  serverId,
  serverNetworkId,
  clientId,
  clientNonce,
  token,
  key,
  role,
  issuedAt = Date.now(),
}) {
  return {
    protocol: JOIN_PROOF_PROTOCOL,
    serverId: String(serverId || ''),
    serverNetworkId: String(serverNetworkId || ''),
    clientId: String(clientId || ''),
    clientNonce: String(clientNonce || ''),
    tokenSha256: bootstrapTokenHash(token),
    key: String(key || ''),
    role: String(role || 'operator'),
    issuedAt: Number(issuedAt),
  }
}

/**
 * Verify a join response against bootstrap-time pinned identity and request data.
 * Returns { ok: true, proof } or { ok: false, reason } and never treats an unsigned
 * server id, a returned key, or a token alone as proof of server identity.
 */
export function verifyJoinResponse(response, expected = {}, options = {}) {
  const proof = response?.proof
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) return { ok: false, reason: 'proof_missing' }
  if (proof.protocol !== JOIN_PROOF_PROTOCOL) return { ok: false, reason: 'protocol_mismatch' }
  const checks = [
    ['server_id_mismatch', String(proof.serverId || '') === String(expected.serverId || '')],
    ['server_network_id_mismatch', String(proof.serverNetworkId || '') === String(expected.serverNetworkId || '')],
    ['client_id_mismatch', String(proof.clientId || '') === String(expected.clientId || '')],
    ['nonce_mismatch', String(proof.clientNonce || '') === String(expected.clientNonce || '')],
    ['token_mismatch', String(proof.tokenSha256 || '') === bootstrapTokenHash(expected.token)],
    ['role_mismatch', !expected.role || String(proof.role || '') === String(expected.role)],
    ['response_id_mismatch', String(response?.id || '') === String(expected.serverId || '')],
    ['response_key_mismatch', String(response?.key || '') === String(proof.key || '')],
    ['response_role_mismatch', String(response?.role || '') === String(proof.role || '')],
  ]
  for (const [reason, ok] of checks) if (!ok) return { ok: false, reason }

  const issuedAt = Number(proof.issuedAt)
  const now = Number(options.now ?? Date.now())
  const maxSkewMs = Math.max(1000, Number(options.maxSkewMs) || 10 * 60 * 1000)
  if (!Number.isFinite(issuedAt) || Math.abs(now - issuedAt) > maxSkewMs) {
    return { ok: false, reason: 'proof_time_invalid' }
  }
  try {
    const publicKey = createPublicKey(String(expected.serverPublicKeyPem || ''))
    const signature = Buffer.from(String(response?.signature || ''), 'base64')
    if (!signature.length || !cryptoVerify(null, Buffer.from(JSON.stringify(proof), 'utf8'), publicKey, signature)) {
      return { ok: false, reason: 'signature_invalid' }
    }
  } catch {
    return { ok: false, reason: 'signature_invalid' }
  }
  if (!proof.key) return { ok: false, reason: 'peer_key_missing' }
  return { ok: true, proof }
}
