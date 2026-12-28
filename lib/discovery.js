import dgram from 'node:dgram'
import os from 'node:os'

const PROTO = 1
const MAX_PACKET = 512

/** 本机所有 IPv4 非回环地址 */
export function localAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address)
}

/** 只信任内网来源，公网/回环一律忽略 */
export function isLAN(ip) {
  return /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip || '')
}

/**
 * UDP 广播发现：周期性广播自身信息，同时接收同网段其它实例。
 * @param {object} opts
 * @param {() => object} opts.selfInfo 返回当前自身信息（id/name/port/version/caps）
 * @param {number} opts.port 发现端口
 * @param {number} opts.intervalMs 广播间隔
 * @param {(info: object, host: string) => void} opts.onPeer 收到对端信息
 * @returns {{ close: () => void }}
 */
export function startDiscovery({ selfInfo, port, intervalMs, onPeer, logger, reply = true, sweepIntervalMs = 30000, idleIntervalMs = 60000, isConnected = null }) {
  const seenAt = new Map()
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
  let timer = null
  let closed = false
  let replies = 0

  const payloadOf = () => Buffer.from(JSON.stringify({ proto: PROTO, ...selfInfo() }))

  /** 收到陌生广播后单播回一次：让对端不用等下一个 5s 周期才发现我们。 */
  const replyTo = (addr) => {
    if (!reply) return
    const delay = 120 + Math.floor(Math.random() * 280)
    setTimeout(() => {
      if (closed) return
      try { sock.send(payloadOf(), port, addr, () => { replies += 1 }) } catch {}
    }, delay).unref?.()
  }

  sock.on('error', (err) => logger?.warn?.(`fishnet discovery: ${err.message}`))
  sock.on('message', (buf, rinfo) => {
    if (buf.length > MAX_PACKET) return
    if (!isLAN(rinfo.address)) return
    let info
    try { info = JSON.parse(buf.toString('utf8')) } catch { return }
    if (!info || info.proto !== PROTO) return
    const self = selfInfo()
    if (info.id === self.id) return
    try { onPeer(info, rinfo.address) } catch (e) { logger?.warn?.(`fishnet peer: ${e.message}`) }
    // 只在「第一次见到」或「隔了很久又见到」时回播，避免两台机器互相无限对拍。
    const now = Date.now()
    const last = seenAt.get(info.id) || 0
    // 只用来做回播去重；陌生设备/伪造 id 可能无限多，超过上限就清掉过期的。
    if (seenAt.size > 512) {
      const cutoff = now - 10 * 60 * 1000
      for (const [pid, at] of seenAt) if (at < cutoff) seenAt.delete(pid)
      if (seenAt.size > 1024) {
        const rows = [...seenAt.entries()].sort((a, b) => a[1] - b[1])
        for (let i = 0; i < rows.length - 1024; i += 1) seenAt.delete(rows[i][0])
      }
    }
    seenAt.set(info.id, now)
    if (now - last > Math.max(3000, intervalMs)) replyTo(rinfo.address)
  })

  sock.bind(port, () => {
    try { sock.setBroadcast(true) } catch {}
  })

  const broadcast = () => {
    const payload = payloadOf()
    for (const addr of localAddresses()) {
      const parts = addr.split('.')
      const bcast = `${parts[0]}.${parts[1]}.${parts[2]}.255`
      sock.send(payload, port, bcast, () => {})
    }
    sock.send(payload, port, '255.255.255.255', () => {})
  }

  // 单播兜底：部分 Android 热点/路由器会丢弃 UDP 广播，广播收不到时主动逐台单播一遍，
  // 对方收到陌生 payload 会走 replyTo 回单播（见 sock.on('message')）。
  let sweepTimer = null
  let sweepBusy = false
  const sweep = () => {
    if (closed || sweepBusy) return
    if (typeof isConnected === 'function' && isConnected()) return
    sweepBusy = true
    const payload = payloadOf()
    const hosts = new Set()
    for (const list of Object.values(os.networkInterfaces())) {
      for (const info of list || []) {
        if (!info || info.family !== 'IPv4' || info.internal) continue
        if (info.netmask === '255.255.255.255') continue
        if (!isLAN(info.address)) continue
        const base = info.address.split('.').slice(0, 3).join('.')
        for (let i = 1; i < 255; i += 1) {
          const h = `${base}.${i}`
          if (h !== info.address) hosts.add(h)
        }
      }
    }
    const list = [...hosts]
    let i = 0
    const step = () => {
      if (closed || i >= list.length) { sweepBusy = false; return }
      const host = list[i]
      i += 1
      try { sock.send(payload, port, host, () => {}) } catch {}
      sweepTimer = setTimeout(step, 6)
      sweepTimer.unref?.()
    }
    step()
  }
  const scheduleSweep = () => {
    if (closed || !sweepIntervalMs) return
    const connected = typeof isConnected === 'function' && isConnected()
    const base = connected ? Math.max(sweepIntervalMs * 10, 300000) : sweepIntervalMs
    const jitter = base * (0.9 + Math.random() * 0.2)
    sweepTimer = setTimeout(() => { sweep(); scheduleSweep() }, jitter)
    sweepTimer.unref?.()
  }
  if (sweepIntervalMs) { setTimeout(() => { sweep(); scheduleSweep() }, 3000).unref?.() }

  // 定时广播加 ±15% 抖动：同网段多台机器同时打点会互相顶掉。
  // 已有在线已配对对端时进入「已连接」模式：广播降到 idleIntervalMs，省电。
  const schedule = () => {
    if (closed) return
    const connected = typeof isConnected === 'function' && isConnected()
    const base = connected ? Math.max(idleIntervalMs, intervalMs) : intervalMs
    const jitter = base * (0.85 + Math.random() * 0.3)
    timer = setTimeout(() => { broadcast(); schedule() }, jitter)
    timer.unref?.()
  }
  schedule()
  broadcast()

  return {
    close() {
      closed = true
      if (timer) clearTimeout(timer)
      timer = null
      if (sweepTimer) clearTimeout(sweepTimer)
      sweepTimer = null
      try { sock.close() } catch {}
    },
    stats: () => ({ replies, peersSeen: seenAt.size }),
  }
}

export { PROTO }
