import path from 'node:path'
import fs from 'node:fs'
import { sign as cryptoSign } from 'node:crypto'
import { loadNetworkIdentity, publicIdentity } from './network-identity.js'
import { createNetworkPeerCache } from './network-peer-cache.js'
import { createNetworkClient } from './network-client.js'
import { createRelayClient } from './relay-client.js'

function advertisedPeers(result) {
  if (!Array.isArray(result)) return []
  return result.filter((peer) => peer && peer.id).map((peer) => ({
    id: String(peer.id),
    name: String(peer.name || peer.id),
    version: String(peer.version || ''),
    proto: Number(peer.proto || 0),
    caps: Array.isArray(peer.caps) ? peer.caps : [],
    addresses: Array.isArray(peer.addresses) ? peer.addresses : [],
    network: true,
  }))
}

export function createNetworkRuntime({ config, stateDir, logger, registry, trust, selfInfo, version } = {}) {
  const network = config?.network || {}
  const identityFile = network.identityFile
    ? (path.isAbsolute(network.identityFile) ? network.identityFile : path.join(stateDir, network.identityFile))
    : path.join(stateDir, 'network-identity.json')
  const membershipFile = path.join(stateDir, 'network-membership.json')
  const cache = createNetworkPeerCache(path.join(stateDir, 'network-peers.json'), logger)
  const identity = loadNetworkIdentity(identityFile, logger)
  let membership = null
  try { membership = JSON.parse(fs.readFileSync(membershipFile, 'utf8')) } catch { /* not enrolled yet */ }
  const client = createNetworkClient({
    config: { ...config, version },
    identity,
    stateDir,
    logger,
  })
  if (membership && typeof membership === 'object') client.restoreMembership?.(membership)
  const relay = createRelayClient({
    config,
    identity,
    membership: () => client.state().membership,
    peerCache: cache,
    logger,
  })
  let timer = null
  let lastRefreshError = ''
  let enrollment = null
  const enrollmentFile = path.join(stateDir, 'network-enrollment.json')
  try { enrollment = JSON.parse(fs.readFileSync(enrollmentFile, 'utf8')) } catch { /* no pending request */ }

  function persistEnrollment(value) {
    enrollment = value || null
    try {
      if (!enrollment) return fs.rmSync(enrollmentFile, { force: true })
      fs.mkdirSync(path.dirname(enrollmentFile), { recursive: true, mode: 0o700 })
      fs.writeFileSync(enrollmentFile, JSON.stringify(enrollment, null, 2), { mode: 0o600 })
    } catch (err) { logger?.warn?.(`fishnet network enrollment write failed: ${err.message}`) }
  }

  function persistMembership(value) {
    membership = value || null
    try {
      if (!membership) {
        fs.rmSync(membershipFile, { force: true })
        return
      }
      fs.mkdirSync(path.dirname(membershipFile), { recursive: true, mode: 0o700 })
      fs.writeFileSync(membershipFile, JSON.stringify(membership, null, 2), { mode: 0o600 })
    } catch (err) { logger?.warn?.(`fishnet network membership write failed: ${err.message}`) }
  }

  function applyCredentials(credentials = {}) {
    for (const [peerId, item] of Object.entries(credentials || {})) {
      const peerKey = item?.peerKey || item?.key
      const myKey = item?.myKey || item?.key
      if (!peerKey || !myKey || !trust?.put) continue
      trust.put(peerId, {
        name: item.name || peerId,
        peerKey,
        myKey,
        role: item.role || 'operator',
        scopes: Array.isArray(item.scopes) ? item.scopes : [],
        source: 'network-controller',
      })
    }
  }

  function applyPeerSnapshot(peerRows, credentials = {}) {
    const peers = advertisedPeers(peerRows)
    cache.replace(peers, network.networkId || 'default')
    applyCredentials(credentials)
    const ids = new Set(peers.map((peer) => peer.id))
    for (const rec of trust?.list?.() || []) {
      if (rec.source === 'network-controller' && !ids.has(rec.id)) trust.remove(rec.id)
    }
    for (const peer of peers) {
      const direct = peer.addresses.find((address) => address?.type !== 'relay' && address?.host && Number(address.port))
      if (direct) registry?.upsert({ ...peer, host: direct.host, port: Number(direct.port), manual: true }, direct.host)
    }
    return peers
  }

  async function refreshPeers() {
    if (!client.state().enrolled) return []
    const peers = applyPeerSnapshot(await client.peers())
    lastRefreshError = ''
    return peers
  }

  function state() {
    return {
      ...client.state(),
      relay: relay.state(),
      enrollment,
      identity: publicIdentity(identity),
      cacheFile: cache.file,
      peers: cache.list(),
      lastRefreshError,
    }
  }

  async function enroll(args = {}) {
    const result = await client.enroll(args)
    if (result?.membership) persistMembership(result.membership)
    applyCredentials(result?.credentials)
    if (result?.requestId && !result.membership) persistEnrollment({ requestId: result.requestId, requestToken: result.requestToken || '', createdAt: Date.now() })
    if (result?.membership) persistEnrollment(null)
    if (Array.isArray(result?.peers)) {
      applyPeerSnapshot(result.peers, result.credentials)
    }
    return result
  }

  async function enrollmentStatus() {
    if (!enrollment?.requestId) return { pending: false, reason: 'no_pending_request' }
    const result = await client.enrollStatus({ requestId: enrollment.requestId, requestToken: enrollment.requestToken })
    if (result?.membership) {
      persistMembership(result.membership)
      applyPeerSnapshot(result.peers, result.credentials)
      persistEnrollment(null)
    }
    return result
  }

  async function heartbeat() {
    if (!client.state().enrolled) return
    try {
      const result = await client.heartbeat({
        capabilities: selfInfo?.().caps || [],
        addresses: selfInfo?.().host && selfInfo?.().port
          ? [{ type: 'direct', host: selfInfo().host, port: selfInfo().port }]
          : undefined,
      })
      if (result?.membership) persistMembership(result.membership)
      applyCredentials(result?.credentials)
      if (Array.isArray(result?.peers)) {
        applyPeerSnapshot(result.peers, result.credentials)
      }
      if (network.relayUrls?.length) void relay.connect().catch((error) => {
        lastRefreshError = String(error?.message || error)
      })
      lastRefreshError = ''
    } catch (err) {
      lastRefreshError = String(err?.message || err)
      if (err?.code === 'HTTP_401' || err?.code === 'HTTP_403') {
        persistMembership(null)
        cache.replace([], network.networkId || 'default')
        for (const rec of trust?.list?.() || []) {
          if (rec.source === 'network-controller') trust.remove(rec.id)
        }
      }
      logger?.warn?.(`fishnet network heartbeat failed: ${lastRefreshError}`)
    }
  }

  if (network.enabled && client.enabled) {
    const interval = Math.max(5000, Number(network.heartbeatMs) || 10000)
    timer = setInterval(() => { void heartbeat() }, interval)
    timer.unref?.()
    if (client.state().enrolled && network.relayUrls?.length) void relay.connect().catch((error) => {
      lastRefreshError = String(error?.message || error)
    })
  }

  return {
    identity,
    publicIdentity: () => publicIdentity(identity),
    signIdentity(payload) {
      return cryptoSign(null, Buffer.from(String(payload), 'utf8'), identity.privateKey).toString('base64')
    },
    cache,
    client,
    state,
    enroll,
    enrollmentStatus,
    refreshPeers,
    heartbeat,
    relay,
    dispose() { if (timer) clearInterval(timer); timer = null; void relay.close() },
  }
}
