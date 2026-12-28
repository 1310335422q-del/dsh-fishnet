import { createHash, createHmac } from 'node:crypto'

function endpoint(base, suffix) {
  const root = String(base || '').replace(/\/$/, '')
  return `${root}${suffix}`
}

function bodyHash(body) {
  return createHash('sha256').update(body).digest('hex')
}

/**
 * HTTP controller client. It intentionally has no dependency on a specific
 * server framework, so an installation can use the built-in controller or a
 * reverse-proxied deployment. The relay WebSocket is a separate transport.
 */
export function createNetworkClient({ config, identity, stateDir, logger, fetchImpl = globalThis.fetch } = {}) {
  const network = config?.network || {}
  const urls = Array.isArray(network.controllerUrls) ? network.controllerUrls.filter(Boolean).map((value) => String(value).replace(/\/$/, '')) : []
  for (const value of urls) {
    try {
      const parsed = new URL(value)
      const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1'
      if (parsed.protocol !== 'https:' && !(loopback && parsed.protocol === 'http:')) {
        throw new Error('controllerUrls must use https:// (http:// is allowed only for loopback development)')
      }
    } catch (err) {
      throw Object.assign(new Error(`invalid controller URL: ${value}; ${err.message}`), { code: 'CONFIG' })
    }
  }
  let membership = null
  let lastError = ''
  let lastSuccessAt = 0

  async function request(pathname, payload = {}, { method = 'POST', timeoutMs = 15000, extraHeaders = {} } = {}) {
    if (!urls.length) throw Object.assign(new Error('network controllerUrls 未配置'), { code: 'CONFIG' })
    if (typeof fetchImpl !== 'function') throw Object.assign(new Error('当前 Node 运行时没有 fetch'), { code: 'CONFIG' })
    const raw = method === 'GET' ? '' : JSON.stringify(payload)
    const headers = {
      accept: 'application/json',
      'x-fishnet-device-id': identity.deviceId,
      'x-fishnet-network-id': network.networkId || 'default',
      'x-fishnet-body-sha256': bodyHash(raw),
      ...extraHeaders,
    }
    if (membership?.token) headers['x-fishnet-membership-token'] = membership.token
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let last
    try {
      for (const base of urls) {
        try {
          const response = await fetchImpl(endpoint(base, pathname), {
            method,
            headers: method === 'GET' ? headers : { ...headers, 'content-type': 'application/json' },
            body: method === 'GET' ? undefined : raw,
            signal: controller.signal,
          })
          const text = await response.text()
          let json
          try { json = text ? JSON.parse(text) : {} } catch { json = { text } }
          if (!response.ok) throw Object.assign(new Error(json.error || `controller HTTP ${response.status}`), { code: `HTTP_${response.status}`, status: response.status })
          lastSuccessAt = Date.now()
          lastError = ''
          return json
        } catch (err) {
          last = err
          lastError = String(err?.message || err)
        }
      }
      throw last || new Error('controller unavailable')
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    enabled: Boolean(network.enabled && urls.length),
    state() {
      return {
        enabled: Boolean(network.enabled),
        configured: urls.length > 0,
        networkId: network.networkId || 'default',
        deviceId: identity.deviceId,
        enrolled: Boolean(membership),
        membership: membership ? { ...membership } : null,
        lastSuccessAt,
        lastError,
      }
    },
    restoreMembership(value) {
      membership = value && typeof value === 'object' && value.token && value.deviceId
        ? { ...value }
        : null
      return membership ? { ...membership } : null
    },
    async enroll({ code, name, capabilities = [] } = {}) {
      const result = await request('/v1/enroll/request', {
        networkId: network.networkId || 'default',
        deviceId: identity.deviceId,
        publicKey: identity.publicKey,
        deviceName: name || '',
        pluginVersion: config?.version || '',
        capabilities,
        code: code || '',
      })
      if (result.membership) membership = result.membership
      return result
    },
    async heartbeat({ capabilities = [], addresses } = {}) {
      const result = await request('/v1/heartbeat', {
        networkId: network.networkId || 'default',
        deviceId: identity.deviceId,
        publicKey: identity.publicKey,
        capabilities,
        ...(Array.isArray(addresses) && addresses.length ? { addresses } : {}),
      })
      if (result.membership) membership = result.membership
      return result
    },
    async enrollStatus({ requestId, requestToken } = {}) {
      const query = `?requestId=${encodeURIComponent(requestId || '')}&deviceId=${encodeURIComponent(identity.deviceId)}`
      const result = await request(`/v1/enroll/status${query}`, {}, {
        method: 'GET',
        extraHeaders: { 'x-fishnet-enrollment-token': requestToken || '' },
      })
      if (result.membership) membership = result.membership
      return result
    },
    async peers() {
      const result = await request('/v1/peers', {}, { method: 'GET' })
      if (Array.isArray(result.peers)) return result.peers
      return []
    },
    async revokeSelf() {
      return request('/v1/enroll/revoke', { networkId: network.networkId || 'default', deviceId: identity.deviceId })
    },
    // Kept for future controller implementations that use an HMAC bootstrap secret.
    signBody(body) {
      const secret = membership?.sessionKey
      if (!secret) return ''
      return createHmac('sha256', secret).update(JSON.stringify(body)).digest('hex')
    },
  }
}
