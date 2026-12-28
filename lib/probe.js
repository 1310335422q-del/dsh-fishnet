import net from 'node:net'

/**
 * 量一次 TCP 建连耗时。局域网里这就是"网络往返"的量级：
 * 不涉及 TLS/HTTP/签名，也不会被对端业务逻辑拖慢，适合做持续的延迟指标。
 * 失败返回 -1（超时或拒连）。
 */
function connectMs(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint()
    const sock = net.connect({ host, port })
    let done = false
    const finish = (ms) => {
      if (done) return
      done = true
      try { sock.destroy() } catch { /* ignore */ }
      resolve(ms)
    }
    sock.setTimeout(timeoutMs, () => finish(-1))
    sock.once('connect', () => finish(Number(process.hrtime.bigint() - t0) / 1e6))
    sock.once('error', () => finish(-1))
  })
}

/**
 * 探活校验：只做 TCP 建连会被本机 ssh -L 端口转发骗过——监听还在、上游已断，
 * connect 照样成功，于是对端永远显示“在线”。必须真拿到该对端的 /fishnet/hello
 * 并核对 id 才算活着。
 */
async function helloOk(p, timeoutMs) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(`http://${p.host}:${p.port}/fishnet/hello`, { signal: ac.signal })
    if (!res.ok) return false
    const body = await res.json()
    return body?.id === p.id
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 周期性测量已配对对端的 RTT，写回 registry。
 * 之前面板里那个「延迟」其实是 `Date.now() - lastSeen`（上一次 UDP 广播距今多久），
 * 广播间隔 5 秒 → 显示值天生在 0~5000ms 之间跳，跟真实延迟没关系。
 * @param {object} opts
 * @param {object} opts.registry
 * @param {object} [opts.trust]
 * @param {number} [opts.intervalMs]
 * @param {number} [opts.timeoutMs]
 */
export function startProbe({ registry, trust, intervalMs = 5000, timeoutMs = 1500, logger }) {
  let timer = null
  let running = false

  async function tick() {
    if (running) return
    running = true
    try {
      const targets = registry.list().filter((p) => p.host && p.port && (!trust || trust.get(p.id)))
      await Promise.all(targets.map(async (p) => {
        const ms = await connectMs(p.host, p.port, timeoutMs)
        if (ms >= 0) {
          registry.setRtt(p.id, ms)
          // 只有 /fishnet/hello 真回话且 id 对得上才刷新心跳；
          // 隧道上游断了时本机监听仍在，单看 connect 会造成“假在线”。
          if (await helloOk(p, timeoutMs)) registry.touch?.(p.id)
        }
      }))
    } catch (err) {
      logger?.warn?.(`fishnet probe: ${err.message}`)
    } finally {
      running = false
    }
  }

  timer = setInterval(tick, intervalMs)
  timer.unref?.()
  tick()

  return {
    tick,
    close() {
      if (timer) clearInterval(timer)
      timer = null
    },
  }
}
