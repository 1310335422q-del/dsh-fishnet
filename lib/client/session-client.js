/**
 * 会话模式客户端（0.18.x Windows 会话大厅）：拿到房间码后自动完成
 *   认领席位 → 等待激活 → ZeroTier 虚拟局域网 → fishnet 大厅凭证采纳 → 在线显示。
 *
 * 与服务端（session-broker）的契约：
 *   POST {server}/v1/session/claim  body { roomCode, name, publicKey }
 *     → { ok, seatId, activated, memberCount, seat?, lobby? }（重复认领返回原席位）
 *   GET {server}/v1/session/wait?code=<roomCode>&version=<v>&seatId=<seatId>
 *     → 长轮询 25s：{ version, activated, members, seat:{peerKey,myKey,scopes,expiresAt,zts}, lobby:{hostId,name} }；无变化 204
 *   POST {server}/v1/session/leave  body { roomCode, seatId, key }（服务器无此路由/404 时忽略）
 *
 * 安全约束：凭证（peerKey/myKey）只进 RAM 与本机 daemon 的 RAM 大厅
 * （lib/lobby.js 的 joined 表），绝不写磁盘；退出时释放席位并 zerotier-cli leave。
 * 依赖全部显式注入（fetchImpl / execImpl / 信号 / 节拍），bin 入口与测试共用同一实现。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'

/** 会话服务器默认地址（可用 --server 覆盖）。 */
export const DEFAULT_SERVER = 'https://fishnet.idealcity.site'

/** Windows 下 zerotier-cli 的默认安装路径（PATH 里找不到时兜底；两个 Program Files 都试）。 */
const WIN_ZT_CLIS = [
  'C:\\Program Files (x86)\\ZeroTier\\One\\zerotier-cli.exe',
  'C:\\Program Files\\ZeroTier\\One\\zerotier-cli.exe',
]

const joinUrl = (base, p) => `${String(base || DEFAULT_SERVER).replace(/\/+$/, '')}${p}`

const waitUrl = (base, code, version, seatId) =>
  `${joinUrl(base, '/v1/session/wait')}?code=${encodeURIComponent(code)}&version=${version}&seatId=${encodeURIComponent(seatId || '')}`

/** 可中断 sleep：signal 触发 abort 时立刻返回。 */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(t)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const t = setTimeout(finish, Math.max(0, Number(ms) || 0))
    signal?.addEventListener('abort', finish, { once: true })
  })
}

/** 出错信息压短；fetch 网络层失败翻译成中文。 */
const shortErr = (err) => {
  const msg = String((err && err.message) || err || '')
  if (err instanceof TypeError && /fetch/i.test(msg)) return '网络不可达（fetch failed）'
  return (msg || '未知错误').slice(0, 160)
}

/** 业务错误码中文转换：常见码给中文提示，未知码原样带回。 */
const bizError = (code) => {
  const map = {
    room_not_found: '房间码不存在或已过期',
    bad_code: '房间码格式不正确',
    full: '会话成员已满',
    closed: '会话已结束（房主已散场）',
    seat_gone: '席位已被释放（请重新认领）',
  }
  const c = String(code || '')
  return map[c] || `会话服务器拒绝: ${c || '未知错误'}`
}

const isAbort = (err) => err?.name === 'AbortError'

/**
 * 第一步 claim：认领席位。网络错（fetch 抛出 / HTTP>=500）按指数退避重试
 * （默认 2s/4s/8s，共 4 次尝试）；业务错（ok:false / 4xx）直接失败并中文报错。
 */
export async function claimSeat({ fetchImpl, serverUrl, roomCode, name, ztMemberId = '', retries = [2000, 4000, 8000], signal, onStep } = {}) {
  const step = (m) => { try { onStep?.(m) } catch { /* 进度回调不影响主流程 */ } }
  const url = joinUrl(serverUrl, '/v1/session/claim')
  // 客户端自生成签名密钥并上送为 publicKey（房主以此校验本机签名）；
  // 密钥只保存在本次进程内存（clientKey），退出即焚，绝不落盘。
  const clientKey = randomBytes(32).toString('hex')
  const body = JSON.stringify({ roomCode, name: String(name || ''), publicKey: clientKey, ...(ztMemberId ? { ztMemberId } : {}) })
  let lastErr = null
  for (let attempt = 0; attempt <= retries.length; attempt += 1) {
    if (signal?.aborted) return { ok: false, error: '已取消', aborted: true }
    try {
      const r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal })
      if (r.status >= 500) throw Object.assign(new Error(`服务器 ${r.status}`), { network: true })
      const j = await r.json().catch(() => null)
      if (r.status !== 200 || !j) throw new Error(`服务器返回异常（HTTP ${r.status}）`)
      if (!j.ok) return { ok: false, error: bizError(j.error) }
      return { ok: true, seatId: j.seatId, roomCode: String(j.roomCode || ''), activated: !!j.activated, memberCount: Number(j.memberCount) || 0, clientKey, ztNwid: j.ztNwid || '' }
    } catch (err) {
      if (isAbort(err)) return { ok: false, error: '已取消', aborted: true }
      lastErr = err
      if (attempt < retries.length) {
        step(`认领失败（${shortErr(err)}），${Math.round(retries[attempt] / 1000)}s 后重试（第 ${attempt + 2}/${retries.length + 1} 次）…`)
        await sleep(retries[attempt], signal)
      }
    }
  }
  return { ok: false, error: `无法连接会话服务器: ${shortErr(lastErr)}` }
}

/**
 * 第二步 wait：长轮询等激活。version 递增上报；204（无变化）稍候再来；
 * 网络抖动不放弃（短退避重试）；activated 后带回 seat 凭证与 lobby 信息。
 */
export async function waitActivation({ fetchImpl, serverUrl, roomCode, seatId, signal, onStep, intervalMs = 1000, netRetryMs = 2000, knownCount = 0 } = {}) {
  const step = (m) => { try { onStep?.(m) } catch { /* 进度回调不影响主流程 */ } }
  let version = 0
  let count = knownCount
  const showWait = () => step(`等待队友加入 ${count}/2（2 人即开厅；单人保留 10 分钟）`)
  showWait()
  for (;;) {
    if (signal?.aborted) return { ok: false, error: '已取消', aborted: true }
    let r = null
    try {
      r = await fetchImpl(waitUrl(serverUrl, roomCode, version, seatId), { signal })
    } catch (err) {
      if (isAbort(err)) return { ok: false, error: '已取消', aborted: true }
      step(`会话服务器连接抖动（${shortErr(err)}），稍候重试…`)
      await sleep(netRetryMs, signal)
      continue
    }
    if (r.status === 204) { await sleep(intervalMs, signal); continue }
    if (r.status === 410 || r.status === 404) {
      // 房间过期/被关闭：等待中的单人或被散场的成员都应立即结束，而不是无限重试
      const j = await r.json().catch(() => null)
      const reason = String(j?.error || '')
      const msg = reason === 'room_expired' ? '单人等待超时，大厅已关闭'
        : (reason === 'room_closed' ? '大厅已关闭' : '大厅不存在或已关闭')
      return { ok: false, error: msg, gone: true, reason }
    }
    if (r.status !== 200) { await sleep(intervalMs, signal); continue }
    const j = await r.json().catch(() => null)
    if (!j) { await sleep(intervalMs, signal); continue }
    if (Number(j.version) > version) version = Number(j.version)
    if (Array.isArray(j.members) && j.members.length) count = j.members.length
    if (!j.activated) { showWait(); continue }
    // 归一化：服务器规范字段优先（seat/lobby），兼容 me.credentials 的
    // 房主视角命名（key=客户端验签密钥、peerKey=客户端签名密钥）做映射。
    const creds = j.me?.credentials || null
    const seat = j.seat || (creds ? {
      peerKey: String(creds.key || ''),
      myKey: String(creds.peerKey || ''),
      scopes: Array.isArray(creds.scopes) ? creds.scopes : [],
      expiresAt: Number(creds.expiresAt) || 0,
      lobbyCode: String(creds.lobbyCode || ''),
      zts: Array.isArray(j.zts) && j.zts.length ? j.zts : (j.ztNwid ? [{ nwid: j.ztNwid }] : []),
    } : undefined)
    const lobby = j.lobby || (creds ? { hostId: String(creds.id || ''), name: String(creds.name || '') } : undefined)
    return { ok: true, version, activated: true, members: Array.isArray(j.members) ? j.members : [], seat, lobby }
  }
}

// ---------------------------------------------------------------- ZeroTier ----

/** 默认命令执行器：超时保护，不向子进程暴露控制台窗口。 */
const defaultExec = (file, args, timeoutMs = 8000) => new Promise((resolve) => {
  try {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => resolve({
      ok: !err,
      code: err ? (err.code == null ? -1 : err.code) : 0,
      stdout: String(stdout || ''),
      stderr: String(stderr || ''),
    }))
  } catch (err) {
    resolve({ ok: false, code: -1, stdout: '', stderr: String(err?.message || err) })
  }
})

/** 探测本机 zerotier-cli：PATH 优先，Windows 再试默认安装路径；都不可用返回 ''。 */
export async function detectZtCli({ execImpl, cliPath } = {}) {
  const run = execImpl || defaultExec
  const candidates = [cliPath, 'zerotier-cli', ...(process.platform === 'win32' ? WIN_ZT_CLIS : [])].filter(Boolean)
  for (const c of candidates) {
    const r = await run(c, ['listnetworks'], 5000)
    if (r && (r.ok || r.code === 0)) return c
  }
  return ''
}

/**
 * 第三步 ZeroTier：对服务器下发的每个 nwid 执行 join，然后轮询 listnetworks
 * 确认 OK（授权由服务器端 activate 完成，客户端只确认，最多 waitMs）。
 * cli 缺失 / join 失败 / 超时都只警告跳过，不阻塞大厅。
 */
export async function joinZeroTier({ zts, execImpl, cliPath, onStep, signal, waitMs = 60000, pollMs = 2000 } = {}) {
  const step = (m) => { try { onStep?.(m) } catch { /* 进度回调不影响主流程 */ } }
  const networks = (Array.isArray(zts) ? zts : []).map((z) => String(z?.nwid || '').trim()).filter(Boolean)
  if (!networks.length) { step('服务器未下发 ZeroTier 网络，跳过虚拟局域网'); return { joined: [], confirmed: [], skipped: true } }
  const cli = cliPath || await detectZtCli({ execImpl, cliPath })
  if (!cli) {
    step('未找到 zerotier-cli：跳过虚拟局域网加入（仅影响局域网互通，大厅继续）')
    return { joined: [], confirmed: [], skipped: true }
  }
  const run = execImpl || defaultExec
  const joined = []
  for (const nwid of networks) {
    step(`加入 ZeroTier 网络 ${nwid}…`)
    const r = await run(cli, ['join', nwid], 15000)
    if (r && (r.ok || r.code === 0)) joined.push(nwid)
    else step(`zerotier-cli join ${nwid} 失败（${String(r?.stderr || r?.stdout || '无输出').trim().slice(0, 120) || '无输出'}），继续后续步骤`)
  }
  // 授权由服务器端 activate 时做，客户端轮询确认 OK
  const confirmed = []
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    if (signal?.aborted) break
    const r = await run(cli, ['listnetworks'], 8000)
    const out = String((r && r.stdout) || '')
    for (const nwid of networks) {
      if (!confirmed.includes(nwid) && out.split(/\r?\n/).some((l) => l.includes(nwid) && /\bOK\b/.test(l))) {
        confirmed.push(nwid)
        step(`ZeroTier 网络 ${nwid} 已授权入网`)
      }
    }
    if (confirmed.length >= networks.length) break
    await sleep(pollMs, signal)
  }
  const pending = networks.filter((n) => !confirmed.includes(n))
  if (pending.length) step(`ZeroTier 网络 ${pending.join('、')} 未在时限内确认 OK（继续大厅流程，授权可能稍后生效）`)
  return { joined, confirmed, cli, skipped: false }
}

/** 退出时逐个 leave 已加入的 ZeroTier 网络（尽力而为，失败忽略）。 */
export async function leaveZeroTier({ networks, execImpl, cliPath, onStep } = {}) {
  const nets = (Array.isArray(networks) ? networks : []).filter(Boolean)
  if (!nets.length) return
  const cli = cliPath || await detectZtCli({ execImpl, cliPath })
  if (!cli) return
  const run = execImpl || defaultExec
  for (const nwid of nets) {
    try {
      await run(cli, ['leave', nwid], 10000)
      onStep?.(`已退出 ZeroTier 网络 ${nwid}`)
    } catch { /* 离网失败无所谓 */ }
  }
}

// ------------------------------------------------------------------ adopt ----

/** 从本机 daemon 状态目录读 servicePort：daemon.json 优先（面板改过端口后有值），其次 ports.json。 */
export function readServicePort(stateDir) {
  for (const name of ['daemon.json', 'ports.json']) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(stateDir, name), 'utf8'))
      const p = Number(j.servicePort)
      if (Number.isInteger(p) && p > 0) return p
    } catch { /* 文件不存在或还没写出来 */ }
  }
  return 0
}

/** 探测某端口是否是本机 fishnet 服务（/ui/lobby-status 任何 fishnet 节点都回 200 JSON）。 */
async function probeFishnetPort(fetchImpl, port) {
  try {
    const r = await fetchImpl(`http://127.0.0.1:${port}/ui/lobby-status`, { signal: AbortSignal.timeout(1500) })
    if (r.status !== 200) return false
    return !!(await r.json().catch(() => null))
  } catch { return false }
}

/**
 * 第四步 adopt：把 seat 凭证 POST 进本机 fishnet daemon 的 RAM 大厅
 * （lib/index.js 的 /ui/lobby-adopt 与 /fishnet/api/lobby-adopt 回环路由，
 * 内部调 lib/lobby.js 的 setJoined，行为与 lobby-join 成功后一致，绝不落盘）。
 * 服务端口优先 daemon.json/ports.json 记录，退化用 daemon-config.json 的配置端口并向下扫描。
 */
export async function adoptSeat({ seat, lobbyInfo, members, ctlPort, stateDir, fetchImpl, onStep } = {}) {
  const step = (m) => { try { onStep?.(m) } catch { /* 进度回调不影响主流程 */ } }
  const body = JSON.stringify({
    hostId: lobbyInfo?.hostId || '',
    name: lobbyInfo?.name || '',
    peerKey: seat?.peerKey || '',
    myKey: seat?.myKey || '',
    scopes: Array.isArray(seat?.scopes) ? seat.scopes : undefined,
    expiresAt: Number(seat?.expiresAt) || undefined,
    members: Array.isArray(members) ? members : [],
  })
  // 候选端口：daemon 记录端口 → 配置端口及其顺延（listen 被占时自动 +1）
  const known = [readServicePort(stateDir)]
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(stateDir, 'daemon-config.json'), 'utf8'))
    const base = Number(cfg.servicePort)
    if (Number.isInteger(base) && base > 0) {
      known.push(base)
      const range = Math.min(Number(cfg.servicePortRange) || 0, 30)
      for (let i = 1; i <= range; i += 1) known.push(base + i)
    }
  } catch { /* 没有配置文件就用记录端口 */ }
  const candidates = []
  for (const p of known) {
    if (Number.isInteger(p) && p > 0 && !candidates.includes(p)) candidates.push(p)
  }
  // 先用 GET 探测确认哪个端口真的是 fishnet 服务，避免把凭证 POST 给无关端口
  let port = 0
  for (const p of candidates) {
    if (await probeFishnetPort(fetchImpl, p)) { port = p; break }
  }
  if (!port) port = Number(ctlPort) || 0
  if (!port) return { ok: false, error: '找不到本机 fishnet 服务端口（请确认 daemon 已启动或指定 --ctl-port/--state-dir）' }

  for (const sub of ['/ui/lobby-adopt', '/fishnet/api/lobby-adopt']) {
    try {
      const r = await fetchImpl(`http://127.0.0.1:${port}${sub}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(5000),
      })
      const j = await r.json().catch(() => null)
      if (r.status === 200 && j?.ok) {
        step(`已采纳服务器下发的大厅凭证（本机 fishnet 大厅 ${Number(j.memberCount) || '?'} 名成员）`)
        return { ok: true, port, memberCount: Number(j.memberCount) || 0 }
      }
    } catch { /* 换下一条候选路由再试 */ }
  }
  return { ok: false, error: `本机 fishnet daemon（127.0.0.1:${port}）无法采纳大厅凭证（确认 daemon 版本支持 lobby-adopt）` }
}

// -------------------------------------------------------------- runSession ----

/**
 * 会话模式主流程（步骤状态机，每步经 onStep 报中文进度）。
 * 返回 { ok, seatId, hostId, name, members, zt, memberCount, aborted } 或 { ok:false, error, phase }。
 * 退出路径（signal abort / onlineLoops 轮询结束）统一走 cleanup：服务器 leave + 本机
 * /ui/lobby-leave 清 RAM 记录 + zerotier-cli leave——leave 路由 404 一律忽略。
 */
export async function runSession(options = {}) {
  const {
    serverUrl = DEFAULT_SERVER,
    roomCode,
    name = '',
    ctlPort = 39799,
    stateDir = '',
    logger = console,
    onStep,
    fetchImpl,
    execImpl,
    ztCliPath,
    signal,
    intervals = {},
    // 测试/无人值守用：在线轮询循环的轮数上限（默认无限）
    onlineLoops = Number.POSITIVE_INFINITY,
  } = options
  const iv = {
    claimBackoffMs: [2000, 4000, 8000],
    waitIdleMs: 1000,
    netRetryMs: 2000,
    onlineMs: 15000,
    ztWaitMs: 60000,
    ztPollMs: 2000,
    ...intervals,
  }
  const step = (msg) => { try { onStep?.(msg) } catch { /* 进度回调不影响主流程 */ } logger?.info?.(`fishnet-session: ${msg}`) }

  // fetch 缺省回退到全局 fetch（Node 18+ 自带；bin 入口不显式注入也能跑）
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch
  if (typeof doFetch !== 'function') return { ok: false, error: '缺少可用的 fetch 实现（请传 fetchImpl 或运行于 Node 18+）' }
  // 房间码可省略：省略时加入服务器的常设大厅（同一个包谁都能用）
  let code = String(roomCode || '').trim().toUpperCase()
  if (code && !/^[A-Z0-9]{6}$/.test(code)) return { ok: false, error: '房间码需为 6 位（--code=XXXXXX），或省略以加入常设大厅' }

  let seatId = ''
  let clientKey = '' // 本次会话的签名密钥（claim 生成，清理时用于证明席位归属）
  let adoptPort = 0
  let ztCli = '' // 预探测到的 zerotier-cli 路径（后续 join 复用，避免二次探测）
  let zt = { joined: [], confirmed: [], skipped: true }

  /** 退出清理：服务器 leave（404 忽略）→ 本机 RAM 大厅记录清掉 → ZeroTier leave。 */
  const cleanup = async () => {
    if (seatId) {
      try {
        await doFetch(joinUrl(serverUrl, '/v1/session/leave'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ roomCode: code, seatId, key: clientKey }),
        })
      } catch { /* 服务器没这条路由（404）或网络错误都忽略 */ }
    }
    if (adoptPort) {
      try {
        await doFetch(`http://127.0.0.1:${adoptPort}/ui/lobby-leave`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
      } catch { /* 本机 daemon 不在线也无所谓（RAM 凭证随进程蒸发） */ }
    }
    if (zt.joined.length) {
      await leaveZeroTier({ networks: zt.joined, execImpl, cliPath: ztCliPath || zt.cli, onStep: step })
    }
  }

  try {
    // —— 1/5 认领席位 ——
    // 预探测本机 ZeroTier：节点 ID 随 claim 上送，激活时服务器即可授权本机，
    // 客户端 join 后不用苦等下一轮 sweep 才拿到 OK。
    let ztMemberId = ''
    try {
      ztCli = await detectZtCli({ execImpl, cliPath: ztCliPath })
      if (ztCli) {
        const info = await (execImpl || defaultExec)(ztCli, ['info'], 5000)
        const parts = String(info.stdout || '').trim().split(/\s+/)
        if (info.ok && parts[0] === '200' && parts[1] === 'info' && /^[0-9a-f]{10}$/.test(parts[2] || '')) {
          ztMemberId = parts[2]
          step(`本机 ZeroTier 节点 ${ztMemberId}（将随认领上报，激活时自动授权）`)
        }
      }
    } catch { /* 探测失败按无 ZT 处理，不阻塞大厅 */ }
    step(code ? `1/5 正在向会话服务器认领席位（房间码 ${code}）…` : '1/5 正在连接会话服务器，加入常设大厅…')
    const claim = await claimSeat({ fetchImpl: doFetch, serverUrl, roomCode: code, name, ztMemberId, retries: iv.claimBackoffMs, signal, onStep: step })
    if (!claim.ok) return { ok: false, error: claim.error, phase: 'claim' }
    seatId = String(claim.seatId || '')
    clientKey = String(claim.clientKey || '')
    // 常设大厅由服务器按需创建并回传房间码，后续 wait/leave 都用它
    if (claim.roomCode) code = String(claim.roomCode).trim().toUpperCase()
    step(`2/5 席位认领成功（seat ${seatId}，当前 ${claim.memberCount || 0} 人在线）…`)

    // —— 2/5 长轮询等激活 ——
    const wait = await waitActivation({
      fetchImpl: doFetch, serverUrl, roomCode: code, seatId, signal, onStep: step,
      intervalMs: iv.waitIdleMs, netRetryMs: iv.netRetryMs, knownCount: claim.memberCount || 0,
    })
    if (!wait.ok) {
      await cleanup()
      return { ok: false, error: wait.error, phase: 'wait' }
    }
    const seat = { ...(wait.seat || {}) }
    // 签名密钥以客户端 claim 时自生成的为准（服务器回显仅作校验）
    if (claim.clientKey) seat.myKey = claim.clientKey
    const lobbyInfo = wait.lobby || {}
    step(`激活成功：大厅「${lobbyInfo.name || lobbyInfo.hostId || ''}」，共 ${wait.members.length} 名成员`)

    // —— 3/5 ZeroTier 虚拟局域网 ——
    step('3/5 处理 ZeroTier 虚拟局域网…')
    zt = await joinZeroTier({
      zts: Array.isArray(seat.zts) ? seat.zts : [],
      execImpl, cliPath: ztCli || ztCliPath, onStep: step, signal,
      waitMs: iv.ztWaitMs, pollMs: iv.ztPollMs,
    })

    // —— 4/5 采纳本机大厅凭证（只进 RAM，绝不写盘）——
    step('4/5 正在向本机 fishnet 采纳大厅凭证…')
    const members = wait.members.map((m) => ({ id: m?.seatId ?? m?.id, name: m?.name }))
    const ad = await adoptSeat({ seat, lobbyInfo, members, ctlPort, stateDir, fetchImpl: doFetch, onStep: step })
    if (!ad.ok) return { ok: false, error: ad.error, phase: 'adopt' }
    adoptPort = ad.port
    step('凭证已采纳（仅保存在本机 daemon 内存，绝不写入磁盘）')

    // —— 5/5 在线状态轮询 ——
    step('5/5 会话模式已就绪，进入在线状态（Ctrl+C 退出）…')
    let version = wait.version || 0
    let lastMembers = wait.members
    for (let i = 0; i < onlineLoops; i += 1) {
      if (signal?.aborted) break
      try {
        const r = await doFetch(waitUrl(serverUrl, code, version, seatId), { signal })
        if (r.status === 410 || r.status === 404) {
          step('大厅已关闭或过期，准备退出…')
          break
        }
        if (r.status === 200) {
          const j = await r.json().catch(() => null)
          if (j && Number(j.version) > version) version = Number(j.version)
          if (Array.isArray(j?.members) && j.members.length) lastMembers = j.members
        }
      } catch (err) {
        if (isAbort(err)) break
        // 偶发网络抖动：这一轮先跳过，下一轮接着报
      }
      const roster = lastMembers.map((m, idx) => `${idx + 1}. ${m?.name || m?.seatId || '成员'}`).join('  ')
      step(`在线成员（${lastMembers.length}）：${roster || '（暂无）'}`)
      if (i + 1 < onlineLoops) await sleep(iv.onlineMs, signal)
    }

    step(signal?.aborted ? '收到退出信号：正在释放席位并退出虚拟局域网…' : '会话结束：正在释放席位并退出虚拟局域网…')
    await cleanup()
    step('会话已退出：席位已释放，大厅凭证与虚拟局域网记录即焚')
    return {
      ok: true,
      aborted: !!signal?.aborted,
      seatId,
      hostId: lobbyInfo.hostId || '',
      name: lobbyInfo.name || '',
      members: lastMembers,
      memberCount: ad.memberCount,
      zt: { joined: zt.joined, confirmed: zt.confirmed, skipped: !!zt.skipped },
    }
  } catch (err) {
    if (isAbort(err)) {
      await cleanup()
      return { ok: true, aborted: true, seatId }
    }
    await cleanup()
    return { ok: false, error: `会话流程异常: ${shortErr(err)}` }
  }
}
