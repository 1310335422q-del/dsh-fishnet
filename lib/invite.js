/**
 * 一次性邀请令牌 + 扫码配对：邀请数据与路由。
 *
 * 设计要点：
 *  - token 一次性：verify() 成功即删除，第二次 join 必然失败；
 *  - TTL 默认 5 分钟、上限 60，测试可注入 now() 时钟；
 *  - 内存 Map 上限 32 条，满了先清过期、再删最旧；
 *  - 二维码用 vendored qrcode-generator（lib/vendor/qrcode.js，MIT），
 *    不新增任何 npm 依赖。
 */
import { randomBytes } from 'node:crypto'
import os from 'node:os'
import { qrMatrix } from './vendor/qrcode.js'

const ROLES = new Set(['operator', 'admin'])
const MAX_INVITES = 32
const QUIET = 2 // 二维码四周静区（模块数）

/** 本机第一个非 internal 的 IPv4；取不到就退回回环地址。 */
function firstLanHost() {
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const ni of list || []) {
        if (ni && ni.family === 'IPv4' && !ni.internal && ni.address) return ni.address
      }
    }
  } catch { /* 网络接口读不出来就用回环 */ }
  return '127.0.0.1'
}

/** HTML 转义：设备名可能含 <>&，邀请页要能安全 innerHTML。 */
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]))
}

/** boolean[][] → 终端块字符二维码：每两行合并一行，四周留 QUIET 模块静区。 */
function asciiOf(matrix) {
  const n = matrix.length
  const at = (r, c) => r >= 0 && r < n && c >= 0 && c < n && !!matrix[r][c]
  const lines = []
  for (let r = -QUIET; r < n + QUIET; r += 2) {
    let line = ''
    for (let c = -QUIET; c < n + QUIET; c += 1) {
      const top = at(r, c)
      const bottom = at(r + 1, c)
      line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' '
    }
    lines.push(line)
  }
  return lines.join('\n')
}

/** boolean[][] → 可 innerHTML 的 <svg> 字符串（黑块用 path 合并，白底 rect）。 */
function svgOf(matrix) {
  const n = matrix.length
  const size = n + QUIET * 2
  const parts = []
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      if (matrix[r][c]) parts.push(`M${c + QUIET} ${r + QUIET}h1v1h-1z`)
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="192" height="192" shape-rendering="crispEdges">`
    + `<rect width="${size}" height="${size}" fill="#ffffff"/>`
    + `<path d="${parts.join('')}" fill="#000000"/></svg>`
}

/**
 * 邀请表工厂。deps：
 *   id / name（字符串或 () => string）/ getPort / makeKey / logger / now（可注入时钟）
 */
export function createInvites({ id, name, getPort, makeKey, logger, now = () => Date.now() }) {
  void makeKey // 按契约保留在签名里；密钥生成发生在 join 路由侧
  const map = new Map()
  const nameOf = () => (typeof name === 'function' ? String(name() || '') : String(name || ''))

  const pruneExpired = () => {
    const t = now()
    for (const [k, v] of map) {
      if (t >= Number(v.expiresAt)) map.delete(k)
    }
  }

  /**
   * 生成一次性邀请。minutes 默认 5、上限 60（下限留到 1.2s 供测试用）；
   * role 只认 operator/admin；host 缺省取本机局域网 IPv4。
   */
  const create = ({ minutes, role, host } = {}) => {
    const ttlMin = Math.min(60, Math.max(0.02, Number(minutes) || 5))
    const finalRole = ROLES.has(role) ? role : 'operator'
    const token = randomBytes(16).toString('hex')
    const hostName = String(host || '').trim() || firstLanHost()
    const port = Number(getPort?.()) || 0
    const url = `http://${hostName}:${port}/fishnet/invite/${token}`
    const uri = `fishnet://join?host=${hostName}&port=${port}&token=${token}&name=${encodeURIComponent(nameOf())}&id=${id}`
    const rec = {
      token, id, name: nameOf(), role: finalRole,
      host: hostName, port, url, uri, expiresAt: now() + Math.round(ttlMin * 60000), createdAt: now(),
    }
    rec.svg = svgOf(qrMatrix(url))
    rec.ascii = asciiOf(qrMatrix(url))
    map.set(token, rec)
    pruneExpired()
    while (map.size > MAX_INVITES) {
      // 容量上限：删最旧的一条，保证 Map 不可能无限增长
      let oldest = null
      let oldestKey = null
      for (const [k, v] of map) {
        if (!oldest || (Number(v.createdAt) || 0) < oldest) { oldest = Number(v.createdAt) || 0; oldestKey = k }
      }
      if (!oldestKey) break
      map.delete(oldestKey)
    }
    logger?.info?.(`fishnet: 生成一次性配对邀请 role=${finalRole} 有效期 ${ttlMin} 分钟`)
    return rec
  }

  /**
   * 校验并消费：存在且未过期 → 删除并返回邀请记录（单次有效）；
   * 不存在或已过期 → null（过期项顺手删除）。
   */
  const verify = (token) => {
    const t = String(token || '')
    const rec = map.get(t)
    if (!rec) return null
    if (now() >= Number(rec.expiresAt)) { map.delete(t); return null }
    map.delete(t)
    return rec
  }

  /** 只读查询（不删除）：给邀请页展示用；过期与否由调用方按 expiresAt 判断。 */
  const get = (token) => map.get(String(token || '')) || null

  return { create, verify, get }
}

/**
 * 邀请相关 HTTP 路由。deps 全部显式注入（index.js 传真实实现，测试传同形替身）：
 *   invites, id, selfInfo, trust, makeKey, audit, isLoopback, readJson, httpJson,
 *   pendingRequests, prunePairMap, acceptRequest, declineRequest
 * 返回 { routes, match }：routes 是精确路由表；match(key) 处理带 token 的
 * 动态路径 GET /fishnet/invite/<token>（transport 只做精确匹配，index.js 用
 * Proxy 把该前缀转到这里）。
 */
export function createInviteRoutes(deps) {
  const {
    invites, id, selfInfo, trust, makeKey, audit, isLoopback, readJson, httpJson,
    pendingRequests, prunePairMap, acceptRequest, declineRequest,
  } = deps
  // 与 createInvites 同一个时钟：测试可注入，生产走 Date.now()
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()

  const json = (res, status, obj) => {
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.writeHead(status).end(JSON.stringify(obj))
  }
  const html = (res, status, body) => {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.writeHead(status).end(body)
  }

  const pageHtml = (rec) => {
    const remainMs = Math.max(0, Number(rec.expiresAt) - Date.now())
    const remain = remainMs > 60000 ? `${Math.ceil(remainMs / 60000)} 分钟` : `${Math.ceil(remainMs / 1000)} 秒`
    return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>fishnet 配对邀请</title><style>body{font-family:system-ui,sans-serif;max-width:560px;margin:24px auto;padding:0 16px;color:#222}
pre{background:#f4f4f4;padding:10px;border-radius:8px;overflow:auto;white-space:pre-wrap;word-break:break-all}
.warn{color:#a00}</style></head><body>
<h2>fishnet 配对邀请</h2>
<p>发起方：<b>${escapeHtml(rec.name || rec.id)}</b>（id <code>${escapeHtml(String(rec.id || '').slice(0, 8))}…</code>）</p>
<p>剩余有效期：<b>${escapeHtml(remain)}</b>（${new Date(Number(rec.expiresAt)).toLocaleString('zh-CN', { hour12: false })} 过期，单次有效）</p>
<p>邀请串：<pre id="uri">${escapeHtml(rec.uri)}</pre></p>
<p>链接：<pre id="url">${escapeHtml(rec.url)}</pre></p>
<p class="warn">⚠ 请勿转发给陌生设备：接受本邀请的设备将获得 ${escapeHtml(rec.role || 'operator')} 角色访问权。</p>
<p>在对端 DSH 的 fishnet 面板「扫码或粘贴加入」输入框粘贴以上邀请，或用面板摄像头扫码。</p>
</body></html>`
  }

  // GET /fishnet/invite/<token>：公开路由（无签名），只展示邀请信息
  const invitePage = (req, res, token) => {
    if (req?.viaRelay) return json(res, 403, { error: 'relay_route_denied' })
    const rec = invites.get(String(token || ''))
    if (!rec || now() >= Number(rec.expiresAt)) {
      return html(res, 410, '<!doctype html><meta charset="utf-8"><title>fishnet 邀请</title><p>邀请不存在或已过期（单次有效）。</p>')
    }
    return html(res, 200, pageHtml(rec))
  }

  // 创建邀请：两个入口同参数 { minutes?, role?, host? }
  const createInvite = async (req, res) => {
    if (typeof isLoopback === 'function' && !isLoopback(req)) {
      return json(res, 403, { error: 'loopback_only' })
    }
    try {
      const body = await readJson(req)
      const invite = invites.create({
        minutes: body?.minutes, role: body?.role, host: body?.host,
      })
      return json(res, 200, { ok: true, invite })
    } catch (err) {
      return json(res, 500, { ok: false, error: String(err?.message || err) })
    }
  }

  // 公开 join：未配对前的明文身份交换（与 /fishnet/pair/begin 同一信任模式）
  const join = async (req, res) => {
    try {
      const body = await readJson(req)
      if (!body?.token || !body?.id || !body?.key) {
        return json(res, 400, { error: 'bad_request' })
      }
      const peek = invites.get(String(body.token))
      if (!peek) return json(res, 403, { error: 'invite_not_found' })
      // verify 成功即消费（单次有效）；到这里仍失败说明是过期项
      const used = invites.verify(body.token)
      if (!used) return json(res, 403, { error: 'invite_expired' })
      const myKey = makeKey()
      trust.put(body.id, { name: body.name || body.id, peerKey: body.key, myKey, role: used.role })
      audit.write({ dir: 'local', op: 'join', peer: body.id })
      return json(res, 200, { ok: true, id, name: selfInfo().name, key: myKey, role: used.role })
    } catch (err) {
      return json(res, 500, { ok: false, error: String(err?.message || err) })
    }
  }

  // 用邀请串/链接加入对端：解析出 host/port/token 后向对端 /fishnet/pair/join 发起 join
  const uiJoin = async (req, res) => {
    if (typeof isLoopback === 'function' && !isLoopback(req)) {
      return json(res, 403, { error: 'loopback_only' })
    }
    try {
      const body = await readJson(req)
      const raw = String(body?.urlOrUri || '').trim()
      let host = ''
      let port = 0
      let token = ''
      if (/^fishnet:\/\//i.test(raw)) {
        const u = new URL(raw)
        host = u.searchParams.get('host') || ''
        port = Number(u.searchParams.get('port')) || 0
        token = u.searchParams.get('token') || ''
      } else if (/^https?:\/\//i.test(raw)) {
        const u = new URL(raw)
        host = u.hostname
        port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80)
        const m = u.pathname.match(/^\/fishnet\/invite\/([^/]+)$/)
        if (m) token = decodeURIComponent(m[1])
      }
      if (!host || !(port > 0 && port < 65536) || !token) {
        return json(res, 400, { ok: false, error: '无法从输入解析出 host/port/token' })
      }
      const key = makeKey()
      const r = await httpJson(`http://${host}:${port}/fishnet/pair/join`,
        { token, id, name: selfInfo().name, key }, {}, 15000)
      if (r.status !== 200 || !r.json?.ok) {
        const detail = r.json?.error || `${r.status} ${String(r.text || '').slice(0, 160)}`
        return json(res, 200, { ok: false, error: `对端拒绝 join: ${detail}` })
      }
      // myKey 是本次 join 发出去的 key，之后用它给这个对端签名
      trust.put(r.json.id, { name: r.json.name || r.json.id, peerKey: r.json.key, myKey: key, role: r.json.role || 'operator' })
      audit.write({ dir: 'out', op: 'join', peer: r.json.id })
      return json(res, 200, { ok: true, peerId: r.json.id, name: r.json.name })
    } catch (err) {
      return json(res, 200, { ok: false, error: String(err?.message || err) })
    }
  }

  const loopbackGuarded = (fn) => async (req, res) => {
    if (typeof isLoopback === 'function' && !isLoopback(req)) {
      return json(res, 403, { error: 'loopback_only' })
    }
    return fn(req, res)
  }

  return {
    routes: {
      'POST /fishnet/api/invite-create': createInvite,
      'POST /ui/invite-create': createInvite,
      'POST /fishnet/pair/join': join,
      // DSH 面板「扫码/粘贴加入」走 panel-api 同源转发到这条路由（uiJoin 自带 loopback 门控）
      'POST /fishnet/api/pair-join': uiJoin,
      'GET /ui/pending': loopbackGuarded(async (req, res) => {
        if (prunePairMap) prunePairMap(pendingRequests)
        return json(res, 200, { requests: [...pendingRequests.entries()].map(([pid, v]) => ({ id: pid, name: v?.name, at: v?.at })) })
      }),
      'POST /ui/pending-accept': loopbackGuarded(async (req, res) => {
        const body = await readJson(req)
        try {
          const r = await acceptRequest(String(body?.peer || ''))
          return json(res, 200, { ok: true, ...r })
        } catch (err) {
          return json(res, 400, { ok: false, error: String(err?.message || err) })
        }
      }),
      'POST /ui/pending-decline': loopbackGuarded(async (req, res) => {
        const body = await readJson(req)
        try {
          const r = await declineRequest(String(body?.peer || ''))
          return json(res, 200, { ok: true, ...r })
        } catch (err) {
          return json(res, 400, { ok: false, error: String(err?.message || err) })
        }
      }),
      'POST /ui/join': uiJoin,
    },
    match(key) {
      const m = typeof key === 'string' ? key.match(/^GET \/fishnet\/invite\/([^/?#]+)$/) : null
      if (!m) return null
      return (req, res) => invitePage(req, res, decodeURIComponent(m[1]))
    },
  }
}
