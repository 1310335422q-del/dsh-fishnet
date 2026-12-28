/**
 * 统一的 fishnet 对端传输入口。
 *
 * 工具层只依赖 request()，不再关心 peer 是局域网、SSH 还是未来的 relay。
 * Relay provider 是可选的：第一阶段未启用时，现有 LAN/SSH 行为完全保持不变。
 */

function directTransport({ registry, peerUrl, signHeaders, httpRequest, markPeer }) {
  return {
    name: 'direct',
    handles: (peerId) => Boolean(registry?.get?.(peerId)),
    async request(peerId, pathname, body, timeoutMs = 30000, method = 'POST') {
      const payload = body === undefined
        ? ''
        : (typeof body === 'string' ? body : JSON.stringify(body))
      const headers = signHeaders(peerId, payload)
      if (method !== 'GET') headers['content-type'] = 'application/json'
      const out = await httpRequest(peerUrl(peerId, pathname), {
        method,
        body: payload,
        headers,
        timeoutMs,
      })
      // 收到任意 HTTP 状态都证明传输层已连通；应用错误由调用方处理。
      markPeer?.(peerId, 'out')
      return out
    },
  }
}

/**
 * @param {{
 *   sshPeers?: { handles: Function, request: Function },
 *   relay?: { handles?: Function, canHandle?: Function, request: Function },
 *   registry: object,
 *   peerUrl: Function,
 *   signHeaders: Function,
 *   httpRequest: Function,
 *   markPeer?: Function,
 *   logger?: object,
 * }} deps
 */
export function createPeerTransport(deps) {
  const direct = directTransport(deps)
  const ssh = deps.sshPeers && {
    name: 'ssh',
    handles: (peerId) => Boolean(deps.sshPeers.handles?.(peerId)),
    // 旧 ssh provider 的参数顺序是 (peer, path, body, method, timeout)。
    // 适配层统一对外暴露 (peer, path, body, timeout, method)，避免改变旧行为。
    request: (peerId, pathname, body, timeoutMs, method) => (
      deps.sshPeers.request(peerId, pathname, body ?? {}, method, timeoutMs)
    ),
  }
  const relay = deps.relay && {
    name: 'relay',
    handles: (peerId) => Boolean(
      deps.relay.canHandle?.(peerId) ?? deps.relay.handles?.(peerId),
    ),
    request: (peerId, pathname, body, timeoutMs, method) => {
      const payload = body === undefined
        ? ''
        : (typeof body === 'string' ? body : JSON.stringify(body))
      const headers = deps.signHeaders(peerId, payload)
      if (method !== 'GET') headers['content-type'] = 'application/json'
      return deps.relay.request(peerId, pathname, body, timeoutMs, method, headers)
    },
  }

  function resolve(peerId, { preferDirect = true } = {}) {
    // 保留 0.14.4 的行为：静态 SSH peer 优先于同 ID 的 LAN peer。
    // relay 只在显式偏好或没有其它候选时参与，不会意外改变现有调用路径。
    const candidates = preferDirect
      ? [ssh, direct, relay]
      : [relay, ssh, direct]
    const selected = candidates.find((candidate) => candidate?.handles(peerId))
    if (!selected) throw new Error(`peer 不存在或没有可用传输: ${peerId}`)
    return selected
  }

  return {
    resolve,
    route(peerId, options) {
      return resolve(peerId, options).name
    },
    handles(peerId, options) {
      try {
        resolve(peerId, options)
        return true
      } catch {
        return false
      }
    },
    async request(peerId, pathname, body, timeoutMs = 30000, method = 'POST', options = {}) {
      const transport = resolve(peerId, options)
      try {
        return await transport.request(peerId, pathname, body, timeoutMs, method)
      } catch (err) {
        deps.logger?.warn?.(`fishnet ${transport.name} transport ${peerId} ${pathname} failed: ${err?.message || err}`)
        // Only retry safe reads/health probes. Mutating requests must never be
        // duplicated implicitly across transports.
        if (options.fallback && transport.name !== 'relay' && relay?.handles(peerId)) {
          return relay.request(peerId, pathname, body, timeoutMs, method)
        }
        throw err
      }
    },
  }
}
