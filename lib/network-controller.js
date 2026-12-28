import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes, randomUUID, timingSafeEqual, createHash } from 'node:crypto'

function readStore(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    return {
      version: 1,
      devices: value && typeof value.devices === 'object' && !Array.isArray(value.devices) ? value.devices : {},
      requests: value && typeof value.requests === 'object' && !Array.isArray(value.requests) ? value.requests : {},
    }
  } catch { return { version: 1, devices: {}, requests: {} } }
}

function writeStore(file, store) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temp, JSON.stringify(store, null, 2), { mode: 0o600 })
  fs.renameSync(temp, file)
}

function json(res, status, value) {
  const body = Buffer.from(JSON.stringify(value))
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length })
  res.end(body)
}

function readBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) { reject(Object.assign(new Error('request body too large'), { status: 413 })); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try { resolve(Buffer.concat(chunks).length ? JSON.parse(Buffer.concat(chunks)) : {}) }
      catch { reject(Object.assign(new Error('invalid JSON'), { status: 400 })) }
    })
    req.on('error', reject)
  })
}

function header(req, name) { return String(req.headers[name] || '') }

/**
 * Minimal controller for a single fishnet network.
 * It is intentionally dependency-free and can be fronted by TLS/reverse proxy.
 * The production deployment should put it behind HTTPS and rotate the admin token.
 */
export function createNetworkController({
  networkId = 'default',
  joinCode = '',
  adminToken = '',
  storeFile,
  logger,
  peerTtlMs = 45000,
  relayUrl = '',
  enrollmentTtlMs = 10 * 60 * 1000,
  maxPending = 128,
  pilot = false,
} = {}) {
  if (!storeFile) throw new Error('controller storeFile required')
  const store = readStore(storeFile)

  function persist() { writeStore(storeFile, store) }
  function cleanupRequests() {
    const now = Date.now()
    for (const [id, request] of Object.entries(store.requests)) {
      if (!request || now - Number(request.createdAt || 0) > enrollmentTtlMs) delete store.requests[id]
    }
  }
  function deviceId(req, body) { return String(body?.deviceId || header(req, 'x-fishnet-device-id') || '') }
  function token(req, body) { return String(body?.token || header(req, 'x-fishnet-membership-token') || '') }
  function getDevice(id) { return id ? store.devices[id] || null : null }
  function authenticate(req, body) {
    const device = getDevice(deviceId(req, body))
    if (!device || !device.token || !constantTimeToken(token(req, body), device.token) || device.revokedAt) return null
    return device
  }
  function publicPeer(device) {
    const addresses = !pilot && Array.isArray(device.addresses) ? [...device.addresses] : []
    if (relayUrl && !addresses.some((address) => address?.type === 'relay')) {
      addresses.push({ type: 'relay', relay: relayUrl })
    }
    return {
      id: device.id,
      name: device.name,
      version: device.version,
      proto: device.proto,
      caps: device.caps,
      addresses,
      role: device.role,
      scopes: device.scopes,
      online: Date.now() - device.lastSeenAt <= peerTtlMs,
      lastSeenAt: device.lastSeenAt,
    }
  }
  function issuePeerCredentials(device, peers) {
    const credentials = {}
    for (const peer of peers) {
      const key = device.peerKeys?.[peer.id]
      if (!key) continue
      credentials[peer.id] = {
        peerKey: key.peerKey || key,
        myKey: key.myKey || key,
        name: peer.name,
        role: peer.role || 'operator',
        scopes: peer.scopes || [],
      }
    }
    return credentials
  }
  function peerList(exclude = '') {
    return Object.values(store.devices)
      .filter((device) => device.networkId === networkId && !device.revokedAt && device.id !== exclude)
      .map(publicPeer)
  }
  function constantTimeToken(expected, actual) {
    const a = Buffer.from(String(expected || ''))
    const b = Buffer.from(String(actual || ''))
    return a.length === b.length && a.length > 0 && timingSafeEqual(a, b)
  }
  function validateRelayHello(frame) {
    const device = store.devices[String(frame?.deviceId || '')]
    if (!device || device.revokedAt || device.networkId !== String(frame?.networkId || '') || !constantTimeToken(device.token, frame?.token)) {
      return { ok: false, error: 'relay_auth_failed' }
    }
    device.lastSeenAt = Date.now()
    persist()
    return { ok: true, deviceId: device.id, networkId: device.networkId }
  }

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://fishnet-controller')
    let body = {}
    try { if (req.method !== 'GET') body = await readBody(req) } catch (err) { return json(res, err.status || 400, { error: err.message }) }
    try {
      if (url.pathname === '/v1/enroll/request' && req.method === 'POST') {
        cleanupRequests()
        if (String(body.networkId || '') !== networkId) return json(res, 404, { error: 'network_not_found' })
        if (!/^[A-Za-z0-9._-]{1,128}$/.test(String(body.deviceId || '')) || !body.publicKey) return json(res, 400, { error: 'deviceId/publicKey invalid' })
        if (!joinCode && !adminToken) return json(res, 503, { error: 'enrollment_not_configured' })
        const existing = store.devices[body.deviceId]
        if (existing?.revokedAt) return json(res, 403, { error: 'device_revoked' })
        if (existing) {
          return json(res, 409, { error: 'device_exists_requires_existing_token' })
        }
        const suppliedJoinHash = createHash('sha256').update(String(body.code || '')).digest()
        const expectedJoinHash = createHash('sha256').update(String(joinCode || '')).digest()
        if (!joinCode || !timingSafeEqual(suppliedJoinHash, expectedJoinHash)) {
          if (store.requests[body.deviceId]?.status === 'pending') return json(res, 409, { error: 'enrollment_already_pending' })
          const pendingCount = Object.values(store.requests).filter((request) => request?.status === 'pending').length
          if (pendingCount >= maxPending) return json(res, 429, { error: 'too_many_enrollment_requests' })
          const requestToken = randomBytes(24).toString('hex')
          store.requests[body.deviceId] = {
            id: randomUUID(), deviceId: body.deviceId, networkId,
            publicKey: body.publicKey, name: body.deviceName || body.deviceId,
            version: body.pluginVersion || '', proto: Number(body.proto || 2),
            caps: Array.isArray(body.capabilities) ? body.capabilities : [],
            createdAt: Date.now(), status: 'pending', requestTokenHash: createHash('sha256').update(requestToken).digest('hex'),
          }
          persist()
          return json(res, 202, { pending: true, requestId: store.requests[body.deviceId].id, requestToken })
        }
        const device = existing || {
          id: String(body.deviceId), token: randomBytes(32).toString('hex'), createdAt: Date.now(), peerKeys: {},
        }
        Object.assign(device, {
          networkId, publicKey: String(body.publicKey), name: String(body.deviceName || body.deviceId),
          version: String(body.pluginVersion || ''), proto: Number(body.proto || 2),
          caps: Array.isArray(body.capabilities) ? body.capabilities : [], role: device.role || 'operator',
          scopes: device.scopes || ['status', 'job', 'file.read', 'sync.read'], revokedAt: existing?.revokedAt || null, lastSeenAt: Date.now(),
          addresses: Array.isArray(body.addresses) ? body.addresses : [],
        })
        device.peerKeys ||= {}
        for (const peer of Object.values(store.devices)) {
          if (peer.id === device.id || peer.revokedAt || peer.networkId !== networkId) continue
          peer.peerKeys ||= {}
          const pair = peer.peerKeys[device.id] || {
            peerKey: randomBytes(32).toString('hex'),
            myKey: randomBytes(32).toString('hex'),
          }
          peer.peerKeys[device.id] = pair
          device.peerKeys[peer.id] = { peerKey: pair.myKey, myKey: pair.peerKey }
        }
        store.devices[device.id] = device
        persist()
        const peers = peerList(device.id)
        return json(res, 200, { membership: { networkId, deviceId: device.id, role: device.role, scopes: device.scopes, token: device.token }, peers, credentials: issuePeerCredentials(device, peers) })
      }

      if (url.pathname === '/v1/enroll/approve' && req.method === 'POST') {
        cleanupRequests()
        if (!adminToken || !constantTimeToken(header(req, 'x-fishnet-admin-token'), adminToken)) return json(res, 403, { error: 'admin_required' })
        const pending = store.requests[String(body.deviceId || '')]
        if (!pending || pending.status !== 'pending') return json(res, 404, { error: 'enrollment_not_found' })
        const existing = store.devices[pending.deviceId]
        if (existing) return json(res, 409, { error: existing.revokedAt ? 'device_revoked' : 'device_exists' })
        const role = !pilot && body.role === 'admin' ? 'admin' : 'operator'
        const scopes = pilot ? ['status'] : (Array.isArray(body.scopes) ? body.scopes : ['status', 'job', 'file.read', 'sync.read'])
        const device = { id: pending.deviceId, token: randomBytes(32).toString('hex'), networkId, publicKey: pending.publicKey, name: pending.name, version: pending.version, proto: pending.proto, caps: pending.caps, role, scopes, createdAt: Date.now(), lastSeenAt: Date.now(), addresses: [], revokedAt: null, peerKeys: {} }
        for (const peer of Object.values(store.devices)) {
          if (peer.revokedAt || peer.networkId !== networkId) continue
          peer.peerKeys ||= {}
          const pair = { peerKey: randomBytes(32).toString('hex'), myKey: randomBytes(32).toString('hex') }
          peer.peerKeys[device.id] = pair
          device.peerKeys[peer.id] = { peerKey: pair.myKey, myKey: pair.peerKey }
        }
        store.devices[device.id] = device
        pending.status = 'approved'
        persist()
        const peers = peerList(device.id)
        return json(res, 200, { membership: { networkId, deviceId: device.id, role: device.role, scopes: device.scopes, token: device.token }, peers, credentials: issuePeerCredentials(device, peers) })
      }

      if (url.pathname === '/v1/heartbeat' && req.method === 'POST') {
        const device = authenticate(req, body)
        if (!device) return json(res, 401, { error: 'not_enrolled' })
        Object.assign(device, { lastSeenAt: Date.now(), caps: Array.isArray(body.capabilities) ? body.capabilities : device.caps })
        if (!pilot && Array.isArray(body.addresses) && body.addresses.length) device.addresses = body.addresses
        persist()
        const peers = peerList(device.id)
        return json(res, 200, { ok: true, membership: { networkId, deviceId: device.id, role: device.role, scopes: device.scopes, token: device.token }, peers, credentials: issuePeerCredentials(device, peers) })
      }

      if (url.pathname === '/v1/enroll/status' && req.method === 'GET') {
        cleanupRequests()
        const id = String(url.searchParams.get('deviceId') || header(req, 'x-fishnet-device-id') || '')
        const pending = store.requests[id]
        if (!pending || (url.searchParams.get('requestId') && pending.id !== url.searchParams.get('requestId'))) return json(res, 404, { error: 'enrollment_not_found' })
        const requestToken = String(header(req, 'x-fishnet-enrollment-token') || (!pilot && url.searchParams.get('requestToken')) || '')
        const requestHash = createHash('sha256').update(requestToken).digest('hex')
        if (!pending.requestTokenHash || !constantTimeToken(pending.requestTokenHash, requestHash)) return json(res, 403, { error: 'enrollment_token_invalid' })
        if (pending.status !== 'approved') return json(res, 202, { pending: true, status: pending.status })
        const device = store.devices[id]
        const peers = peerList(id)
        const response = { membership: { networkId, deviceId: device.id, role: device.role, scopes: device.scopes, token: device.token }, peers, credentials: issuePeerCredentials(device, peers) }
        // The opaque request token is a one-time credential delivery capability.
        delete store.requests[id]
        persist()
        return json(res, 200, response)
      }

      if (url.pathname === '/v1/peers' && req.method === 'GET') {
        const device = authenticate(req, {})
        if (!device) return json(res, 401, { error: 'not_enrolled' })
        return json(res, 200, { networkId, peers: peerList(device.id) })
      }

      if (url.pathname === '/v1/enroll/revoke' && req.method === 'POST') {
        const device = authenticate(req, body)
        if (!device) return json(res, 401, { error: 'not_enrolled' })
        device.revokedAt = Date.now()
        delete store.requests[device.id]
        for (const peer of Object.values(store.devices)) {
          if (peer.peerKeys) delete peer.peerKeys[device.id]
        }
        persist()
        return json(res, 200, { ok: true })
      }

      if (url.pathname === '/v1/admin/revoke' && req.method === 'POST') {
        if (!adminToken || !constantTimeToken(header(req, 'x-fishnet-admin-token'), adminToken)) return json(res, 403, { error: 'admin_required' })
        const id = String(body.deviceId || '')
        if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) return json(res, 400, { error: 'deviceId invalid' })
        const device = store.devices[id]
        if (!device) return json(res, 404, { error: 'device_not_found' })
        device.revokedAt = Date.now()
        delete store.requests[id]
        for (const peer of Object.values(store.devices)) {
          if (peer.peerKeys) delete peer.peerKeys[id]
          if (peer.id === id) peer.peerKeys = {}
        }
        persist()
        return json(res, 200, { ok: true, deviceId: id, revokedAt: device.revokedAt })
      }

      if (url.pathname === '/v1/admin/devices' && req.method === 'GET') {
        if (!adminToken || !constantTimeToken(header(req, 'x-fishnet-admin-token'), adminToken)) return json(res, 403, { error: 'admin_required' })
        return json(res, 200, { networkId, devices: Object.values(store.devices).map(publicPeer), requests: Object.values(store.requests) })
      }
      return json(res, 404, { error: 'not_found' })
    } catch (err) {
      logger?.warn?.(`fishnet controller error: ${err.message}`)
      return json(res, err.status || 500, { error: err.message || 'internal_error' })
    }
  }

  return {
    handler: handle,
    createServer(options) { return http.createServer(handle).listen(options) },
    peerList,
    validateRelayHello,
    close() {},
  }
}
