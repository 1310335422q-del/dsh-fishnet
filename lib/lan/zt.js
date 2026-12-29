/**
 * zt.js —— 自建 ZeroTier 控制器的最小封装（供会话代理层使用）。
 *
 * 背景：控制器模式已启用（zerotier-one 1.14+），本地 REST API 默认
 * `http://127.0.0.1:9993`，鉴权头 `X-ZT1-Auth: <authtoken.secret 内容>`，
 * token 文件 `/var/lib/zerotier-one/authtoken.secret`（root 0600）。
 *
 * 设计：与 tools/make-standalone.mjs / lib/network-client.js 同风格——
 * 全部依赖注入（fetchImpl / 随机源 / token 文件路径），不用任何 npm 依赖，
 * Node 20+ 内建 fetch + AbortController 即可运行。
 *
 * 错误约定：
 *   - code `zt_auth_failed`    401/403（token 错或权限不足）
 *   - code `zt_unreachable`    网络错误 / 超时（带 retryable: true，可安全重试）
 *   - code `zt_token_missing`  authtoken 文件读不到
 *   - code `zt_http_<status>`  其它非 2xx 状态（404 由调用方按需幂等处理）
 */
import fs from 'node:fs'
import { randomBytes } from 'node:crypto'

/** 统一日志：可传函数或 console 风格 logger。 */
const asLogger = (logger) => {
  if (typeof logger === 'function') return logger
  const fn = (logger && (logger.info || logger.log)) || (() => {})
  return fn
}

/** 判断一个 fetch 抛出的错误是否属于「网络层失败/超时」（可安全重试）。 */
const isTransportError = (err) => {
  if (!err) return false
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return true
  if (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET' || err.code === 'EHOSTUNREACH' || err.code === 'ENOTFOUND' || err.code === 'ETIMEDOUT') return true
  return err.name === 'TypeError' || err.name === 'FetchError' || err.name === 'RangeError'
}

/**
 * 创建 ZeroTier 控制器客户端。
 * @param {object} opts
 * @param {string} opts.authtokenFile   authtoken.secret 的路径（懒读 + mtime 缓存）
 * @param {string} [opts.apiBase]       控制器 API 根地址，默认 http://127.0.0.1:9993
 * @param {Function} [opts.fetchImpl]   注入的 fetch（测试用），默认 globalThis.fetch
 * @param {number}   [opts.timeoutMs]   单请求超时，默认 15000（统一 15s）
 * @param {Function} [opts.randomBytesImpl] 注入的随机源（测试用），默认 crypto.randomBytes
 * @param {object|Function} [opts.logger] 日志器
 */
export function createZt({
  authtokenFile,
  apiBase = 'http://127.0.0.1:9993',
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
  randomBytesImpl = randomBytes,
  logger,
} = {}) {
  const log = asLogger(logger)
  const base = String(apiBase || '').replace(/\/$/, '')

  if (typeof fetchImpl !== 'function') {
    throw Object.assign(new Error('当前 Node 运行时没有 fetch，且未注入 fetchImpl'), { code: 'CONFIG' })
  }

  // ---------- authtoken 懒读（缓存；mtime 变化时重读） ----------
  let tokenCache = null
  let tokenMtimeMs = -1

  function readToken() {
    let st
    try {
      st = fs.statSync(authtokenFile)
    } catch {
      throw Object.assign(new Error(`读不到 authtoken 文件：${authtokenFile}`), { code: 'zt_token_missing' })
    }
    if (!tokenCache || st.mtimeMs !== tokenMtimeMs) {
      tokenCache = fs.readFileSync(authtokenFile, 'utf8').trim()
      tokenMtimeMs = st.mtimeMs
      log(`zt: 已加载控制器 token（mtime=${new Date(st.mtimeMs).toISOString()}）`)
    }
    return tokenCache
  }

  /**
   * 统一请求入口。返回 { status, json }。
   * - 统一 15s 超时（AbortController）
   * - 401/403 → zt_auth_failed
   * - 网络错误/超时 → zt_unreachable（retryable: true）
   */
  async function request(method, pathname, body) {
    let res
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const headers = { 'X-ZT1-Auth': readToken() }
      let raw
      if (body !== undefined) {
        raw = JSON.stringify(body)
        headers['content-type'] = 'application/json'
      }
      res = await fetchImpl(`${base}${pathname}`, {
        method,
        headers,
        body: raw,
        signal: controller.signal,
      })
    } catch (err) {
      if (isTransportError(err)) {
        throw Object.assign(new Error(`ZeroTier 控制器不可达（${base}）：${err.message || err}`), { code: 'zt_unreachable', retryable: true })
      }
      throw err
    } finally {
      clearTimeout(timer)
    }

    if (res.status === 401 || res.status === 403) {
      throw Object.assign(new Error(`ZeroTier 控制器鉴权失败（HTTP ${res.status}），检查 authtoken`), { code: 'zt_auth_failed', status: res.status })
    }
    if (!res.ok) {
      throw Object.assign(new Error(`ZeroTier 控制器 HTTP ${res.status}：${method} ${pathname}`), { code: `zt_http_${res.status}`, status: res.status })
    }
    // 正常响应：解析 JSON（空 body 容错为 {}）
    let json = {}
    try {
      const text = await res.text()
      json = text ? JSON.parse(text) : {}
    } catch { /* 非JSON响应按空对象处理 */ }
    return { status: res.status, json }
  }

  // ---------- nwid 生成：控制器地址(10位hex) + 6位随机hex ----------
  /**
   * 关键约束（实测踩坑）：ZeroTier 网络号的前 40 bit 是「承载该网络的控制器
   * 节点的 ZT 地址」。自造 nwid 若不以控制器自身地址开头，客户端 JOIN 后
   * 会把请求发给一个不存在的节点，永远停在 REQUESTING_CONFIGURATION。
   * 因此这里先从本地服务 /status 读控制器地址，再拼随机网络号。
   */
  let controllerAddrCache = ''
  async function controllerAddr() {
    if (controllerAddrCache) return controllerAddrCache
    const res = await fetchImpl(`${base}/status`, { method: 'GET', headers: { 'X-ZT1-Auth': readToken() }, signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) throw Object.assign(new Error(`读取控制器 /status 失败（HTTP ${res.status}）`), { code: 'zt_addr_unknown' })
    const j = await res.json().catch(() => null)
    const addr = String(j?.address || '')
    if (!/^[0-9a-f]{10}$/.test(addr)) throw Object.assign(new Error('无法读取控制器 ZT 地址（/status.address）'), { code: 'zt_addr_unknown' })
    controllerAddrCache = addr
    return addr
  }
  /** 生成一个候选 nwid：控制器地址 + 6 位随机 hex（16 位 hex 合法形态）。 */
  function genNwid(addr) {
    return `${addr}${randomBytesImpl(3).toString('hex')}`
  }

  // ---------- cidr：默认自动选一个未被占用的 10.147.X.0/24 ----------
  /**
   * 从单个网络配置里收集已占用的 10.147.X.0/24 网段（routes 与地址池都算）。
   */
  function usedCidrs(conf) {
    const used = new Set()
    for (const r of conf?.routes || []) {
      if (typeof r?.target === 'string' && /^10\.147\.\d+\.0\/24$/.test(r.target)) used.add(r.target)
    }
    for (const p of conf?.ipAssignmentPools || []) {
      const m = typeof p?.rangeStart === 'string' && /^10\.147\.(\d+)\./.exec(p.rangeStart)
      if (m) used.add(`10.147.${m[1]}.0/24`)
    }
    return used
  }

  /** 自动挑一个未占用的 10.147.X.0/24，X 从 20 起随机（撞车则重挑）。 */
  function pickCidr(used) {
    for (let i = 0; i < 32; i += 1) {
      const byte = randomBytesImpl(1)[0]
      const x = 20 + (byte % 236) // 20..255
      const cidr = `10.147.${x}.0/24`
      if (!used.has(cidr)) return cidr
    }
    throw Object.assign(new Error('10.147.0.0/16 内找不到空闲的 /24 网段'), { code: 'zt_cidr_exhausted' })
  }

  /**
   * 由 cidr（10.147.X.0/24）推导地址池：分配 .10 - .200（.1-.9 留给网关/特殊用途）。
   */
  function poolOf(cidr) {
    const third = cidr.split('.')[2]
    return {
      ipAssignmentPools: [{ rangeStart: `10.147.${third}.10`, rangeEnd: `10.147.${third}.200` }],
      routes: [{ target: cidr, via: null }],
    }
  }

  // ============================================================
  //  对外方法（每个方法注释标明对应的 ZeroTier 控制器 API）
  // ============================================================

  /**
   * 创建会话网络并写入完整配置。返回 { nwid, cidr }。
   *
   * ZeroTier API 序列：
   *   1. GET  /controller/network                 —— 列出全部 nwid（用于查重）
   *   2. POST /controller/network/{nwid}          —— 创建（body 可空，控制器默认私有）
   *   3. PUT  /controller/network/{nwid}          —— 立刻写完整配置：
   *        private / name / v4AssignMode{zt:true} / ipAssignmentPools / routes
   *      （multicastRecipientLimit 不写，保持控制器默认值，广播可用）
   *
   * nwid 自造：控制器允许 POST 到自选 64bit nwid；这里用随机 'ff'+14hex，
   * 并先 GET 全网络查重，撞车则重新生成（最多 8 次）。
   * cidr 占用检查：逐个 GET /controller/network/{nwid} 读配置（routes/地址池）。
   * cidr 缺省自动选一个未被占用的 10.147.X.0/24（X 从 20 起随机）。
   */
  async function createNetwork({ name = 'fishnet-session', private: isPrivate = true, cidr } = {}) {
    // 1) 查重：GET /controller/network 返回 nwid 数组
    const existing = await listNetworks()
    // 收集已占用的 10.147.X.0/24（逐个读配置；读不到的网络跳过）
    const used = new Set()
    for (const id of existing) {
      try {
        for (const c of usedCidrs(await network(id))) used.add(c)
      } catch { /* 单个网络读失败不影响选段 */ }
    }
    const finalCidr = cidr || pickCidr(used)

    // 2) 生成不冲突的 nwid（控制器地址前缀 + 随机网络号；撞上既有网络就重挑）
    const addr = await controllerAddr()
    let nwid = genNwid(addr)
    for (let i = 0; i < 8 && existing.includes(nwid); i += 1) nwid = genNwid(addr)
    if (existing.includes(nwid)) throw Object.assign(new Error('生成 nwid 连续冲突，请重试'), { code: 'zt_nwid_conflict' })

    // 3) POST /controller/network/{nwid}：创建（实测控制器对零长度 POST 会挂起，
    //    传 `{}` 即可——默认私有网络）
    await request('POST', `/controller/network/${nwid}`, {})

    // 4) PUT 完整配置（private/name/ipAssignmentPools/routes/v4AssignMode）
    const config = {
      name,
      private: isPrivate !== false,
      v4AssignMode: { zt: true },
      ...poolOf(finalCidr),
    }
    await request('PUT', `/controller/network/${nwid}`, config)
    log(`zt: 已创建网络 ${nwid}（${name}，${finalCidr}${isPrivate === false ? '，公开' : ''}）`)
    return { nwid, cidr: finalCidr }
  }

  /**
   * 授权成员（可选指定 IP）。对应：
   *   POST /controller/network/{nwid}/member/{memberId}
   *   body { authorized: true, ipAssignments?: [ip] }
   * ip 缺省时不传 ipAssignments，由控制器从地址池自动分配。
   */
  async function authorize(nwid, memberId, ip) {
    const body = { authorized: true }
    if (ip) body.ipAssignments = [ip]
    return request('POST', `/controller/network/${nwid}/member/${memberId}`, body)
  }

  /**
   * 取消授权成员。对应：
   *   POST /controller/network/{nwid}/member/{memberId}
   *   body { authorized: false }（保留成员记录但立即断开）
   */
  async function deauthorize(nwid, memberId) {
    return request('POST', `/controller/network/${nwid}/member/${memberId}`, { authorized: false })
  }

  /**
   * 删除网络（幂等：404 视为已删除，不报错）。对应：
   *   DELETE /controller/network/{nwid}
   */
  async function deleteNetwork(nwid) {
    try {
      await request('DELETE', `/controller/network/${nwid}`)
    } catch (err) {
      if (err?.code === 'zt_http_404') return // 幂等
      throw err
    }
    log(`zt: 已删除网络 ${nwid}`)
  }

  /**
   * 列出网络成员。对应：
   *   GET /controller/network/{nwid}/member
   * 返回 { memberId: {...} } 映射，这里整理成数组：
   *   [{ id, authorized, ipAssignments, ...原字段 }]
   */
  async function listMembers(nwid) {
    const { json } = await request('GET', `/controller/network/${nwid}/member`)
    return Object.entries(json || {}).map(([id, conf]) => ({
      id,
      authorized: Boolean(conf?.authorized),
      ipAssignments: Array.isArray(conf?.ipAssignments) ? conf.ipAssignments : [],
      ...conf,
    }))
  }

  /**
   * 取成员的第一个分配 IP（没有则 null）。对应：
   *   GET /controller/network/{nwid}/member/{memberId}
   */
  async function getMemberIp(nwid, memberId) {
    const { json } = await request('GET', `/controller/network/${nwid}/member/${memberId}`)
    const ips = Array.isArray(json?.ipAssignments) ? json.ipAssignments : []
    return ips[0] || null
  }

  /**
   * 读网络配置（诊断用）。对应：
   *   GET /controller/network/{nwid}
   */
  async function network(nwid) {
    const { json } = await request('GET', `/controller/network/${nwid}`)
    return json
  }

  /**
   * 列出控制器上的全部网络。对应：
   *   GET /controller/network
   * 实测 1.14 返回 nwid 字符串数组（如 ["ff1122…"]），原样返回数组。
   */
  async function listNetworks() {
    const { json } = await request('GET', `/controller/network`)
    if (Array.isArray(json)) return json
    return Object.keys(json || {}) // 兼容旧版返回 {nwid:...} 映射的形态
  }

  return {
    createNetwork,
    authorize,
    deauthorize,
    deleteNetwork,
    listMembers,
    getMemberIp,
    network,
    listNetworks,
  }
}
