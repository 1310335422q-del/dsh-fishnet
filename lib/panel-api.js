/**
 * 面板 API：把 DSH 同源的 /fishnet/api/* 转发给本机 fishnet 服务。
 *
 * 为什么要这一层：
 *   浏览器里的面板和后端不是同一个源，直接 fetch http://127.0.0.1:39700 会被 CORS 和
 *   DSH 的 WebView 源校验挡掉。走 DSH 自己的 webServer 注册一条同源路由，面板就只
 *   需要 fetch('/fishnet/api/peers')，既不用暴露端口也不用处理跨域。
 */
import http from 'node:http'

const API = '/fishnet/api'

/** 面板会用到的子路径（同路径只能注册一次，方法在 handler 里判断）。 */
const ROUTES = [
  ['/status', ['GET']],
  ['/tunnels/restart', ['POST']],
  ['/job/stop', ['POST']],
  ['/peers', ['GET']],
  ['/peers/seed', ['POST']],
  ['/audit', ['GET']],
  ['/exec', ['POST']],
  ['/pair', ['POST']],
  ['/accept', ['POST']],
  ['/unpair', ['POST']],
  // ---- 邀请配对：面板创建二维码邀请 / 扫码或粘贴加入 ----
  ['/invite-create', ['POST']],
  ['/pair-join', ['POST']],
  ['/push', ['POST']],
  ['/read', ['POST']],
  ['/write', ['POST']],
  ['/list', ['POST']],
  ['/ports', ['GET', 'POST']],
  // ---- 工作区文件同步（0.11.0）----
  ['/ws/manifest', ['GET']],
  ['/ws/sync', ['POST']],
  // ---- 同步子系统的面板接口：不转发的话浏览器只能直连 fishnet 端口，会被 CORS 挡掉 ----
  ['/sync', ['GET']],
  ['/sync/stream', ['GET']],
  // ---- 事件流 SSE：面板 EventSource 的同源入口（fishnet 0.17.0）----
  ['/stream/events', ['GET']],
  ['/sync/model', ['GET']],
  ['/sync/probe', ['GET']],
  ['/sync/debug', ['GET']],
  ['/sync/services', ['GET']],
  ['/sync/new', ['POST']],
  ['/sync/adopt', ['POST']],
  ['/sync/takeover', ['POST']],
  ['/sync/preview', ['POST']],
  ['/sync/push', ['POST']],
  ['/sync/repush', ['POST']],
  ['/sync/drop', ['POST']],
  ['/sync/rename', ['POST']],
  ['/sync/seed', ['POST']],
  ['/sync/frames', ['POST']],
  ['/sync/reproject', ['POST']],
  // ---- 临时大厅（0.18.0）：面板卡片走同源转发 ----
  ['/lobby-create', ['POST']],
  ['/lobby-join', ['POST']],
  ['/lobby-status', ['GET']],
  ['/lobby-close', ['POST']],
  ['/lobby-leave', ['POST']],
  // ---- 网络邻居 + 网络自检（0.21.0 人类视图）----
  ['/shares', ['GET']],
  ['/dirs', ['GET']],
  ['/doctor', ['GET']],
]

function forward(port, sub, method, req, res) {
  // SSE 路由（同步链路 / 事件流）不能设 20s 超时，也不能走缓存/压缩缓冲，
  // 否则推流会被中间层攒住，浏览器收不到实时帧。
  const isSSE = sub.includes('/sync/stream') || sub.includes('/stream/events')
  const up = http.request({
    hostname: '127.0.0.1',
    port,
    path: sub,
    method,
    headers: {
      'content-type': req.headers['content-type'] || 'application/json',
      accept: 'application/json',
    },
    timeout: isSSE ? 0 : 20000,
  }, (answer) => {
    res.writeHead(answer.statusCode || 502, {
      'content-type': answer.headers['content-type'] || 'application/json; charset=utf-8',
      'cache-control': isSSE ? 'no-cache, no-transform' : 'no-store',
      ...(isSSE ? { 'x-accel-buffering': 'no' } : {}),
    })
    answer.pipe(res)
  })
  if (!isSSE) up.on('timeout', () => up.destroy(new Error('fishnet 响应超时（20s）')))
  // 客户端断开时一定要销毁上游：SSE 的 answer 不会自己结束，否则每次刷新/关面板
  // 都会在 fishnet 服务里留下一条永远挂着的 SSE 连接和事件订阅。
  res.on('close', () => { try { up.destroy() } catch { /* 已结束 */ } })
  up.on('error', (err) => {
    if (res.headersSent) {
      try { res.end() } catch { /* 已经断了 */ }
      return
    }
    res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({
      ok: false,
      reason: 'fishnet_offline',
      error: String(err && err.message ? err.message : err),
    }))
  })
  if (method === 'POST' || method === 'PUT' || method === 'PATCH') req.pipe(up)
  else up.end()
}

/**
 * 挂上 /fishnet/api/*。
 * @param {object} ctx cordis 上下文
 * @param {() => number} getPort 取当前 fishnet 服务端口（启动后才有值）
 * @param {object} [logger]
 * @returns {() => void} 卸载函数
 */
export function mountPanelApi(ctx, getPort, logger) {
  let web = null
  try {
    web = ctx.webServer ?? (ctx.get ? ctx.get('webServer') : null)
  } catch {
    web = null
  }
  if (!web || typeof web.register !== 'function') {
    logger?.warn?.('fishnet: 没有 webServer 服务，面板 API 未挂载（侧栏 UI 会显示离线）')
    return () => {}
  }
  const offs = []
  for (const [sub, methods] of ROUTES) {
    let off = null
    try {
      off = web.register({
        kind: 'exact',
        path: API + sub,
        handler: (req, res) => {
          const ask = String(req.url || '')
          const query = ask.includes('?') ? ask.slice(ask.indexOf('?')) : ''
          const real = String(req.method || 'GET').toUpperCase()
          if (real === 'OPTIONS') {
            res.writeHead(204, {
              'access-control-allow-methods': 'GET,POST',
              'access-control-allow-headers': 'content-type',
            })
            res.end()
            return
          }
          const allowed = methods.concat(methods.includes('GET') ? ['HEAD'] : [])
          if (!allowed.includes(real)) {
            res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: false, error: '只接受 ' + methods.join(' / ') }))
            return
          }
          const port = Number(getPort() || 0)
          if (!port) {
            res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: false, reason: 'fishnet_booting' }))
            return
          }
          forward(port, API + sub + query, real, req, res)
        },
      })
    } catch (err) {
      if (!/duplicate/i.test(String((err && err.message) || err))) throw err
    }
    if (typeof off === 'function') offs.push(off)
  }
  logger?.info?.(`fishnet: 面板 API 已注册 ${offs.length}/${ROUTES.length} 条 /fishnet/api/*`)
  return () => {
    for (const off of offs) {
      try { off() } catch { /* 卸载失败无所谓 */ }
    }
  }
}
