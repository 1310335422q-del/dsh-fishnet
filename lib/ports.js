import fs from 'node:fs'
import net from 'node:net'

/** 端口号是否在可用的普通端口范围（避开 1024 以下的特权端口）。 */
export function validPort(n) {
  const v = Number(n)
  return Number.isInteger(v) && v >= 1024 && v <= 65535
}

/**
 * 端口是否空闲：真的去 bind 一下再关掉。
 * 注意：本机正在监听的端口会被判为占用，所以「改成当前端口」要由调用方单独放行。
 */
export function portFree(port, host = '0.0.0.0', timeoutMs = 700) {
  return new Promise((resolve) => {
    const srv = net.createServer()
    let done = false
    const finish = (ok) => {
      if (done) return
      done = true
      try { srv.close() } catch { /* ignore */ }
      resolve(ok)
    }
    srv.once('error', (err) => finish(!(err && err.code === 'EADDRINUSE')))
    const t = setTimeout(() => finish(true), timeoutMs)
    t.unref?.()
    srv.listen(port, host, () => {
      clearTimeout(t)
      finish(true)
    })
  })
}

/** 读 <stateDir>/ports.json：用户改过的端口，下次启动沿用。 */
export function readPorts(file, fallbackService, fallbackDiscovery) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    return {
      servicePort: validPort(raw.servicePort) ? Number(raw.servicePort) : fallbackService,
      discoveryPort: validPort(raw.discoveryPort) ? Number(raw.discoveryPort) : fallbackDiscovery,
    }
  } catch {
    return { servicePort: fallbackService, discoveryPort: fallbackDiscovery }
  }
}

/** 落盘：tmp + rename，避免半截 JSON 让下次启动读不出来。 */
export function writePorts(file, ports) {
  const tmp = `${file}.tmp`
  fs.mkdirSync(file.replace(/[\\/][^\\/]+$/, ''), { recursive: true })
  fs.writeFileSync(tmp, JSON.stringify(ports, null, 2))
  fs.renameSync(tmp, file)
}
