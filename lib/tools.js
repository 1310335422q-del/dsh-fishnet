/**
 * 工具注册表。所有依赖显式注入，不在模块里做隐式闭包捕获。
 */
import { createFanout } from './fanout.js'
import { renderDirsText, checkAlias } from './peer-dirs.js'
import { createDoctor, formatDoctorText } from './doctor.js'

export function registerTools(ctx, deps) {
  const {
    defineTool, textOut, registry, trust, id, selfInfo, config, VERSION,
    audit, peerRequest, makeCode, makeKey, sha256, outgoing, acceptCode, acceptRequest, declineRequest, pendingRequests,
    pushPlugin, installPlugin, servicePort, timeZone, ready, bootStatus, wsSync, jobs, fileCopy,
    sshPeers, release,
    // 设备目录台账（0.22）：学习层实例 + 本机声明（旧调用方缺省时全部可选用）
    dirLedger, declaredDirs, resolveDirAlias,
    networkRuntime,
    invites, createClientBuild,
    // 临时大厅：四个 agent 工具共用 index.js 里的同一套核心动作
    lobbyCreate, lobbyJoin, lobbyStatus, lobbyClose, lobbyLeave,
  } = deps

  // 容器里常常是 UTC；时区由面板上报后落盘，工具输出才能跟用户手机上的时间一致。
  const localTimeZone = () => {
    try { return typeof timeZone === 'function' ? String(timeZone() || '') : '' } catch { return '' }
  }
  const fmtAt = (value) => {
    const d = new Date(value)
    if (!Number.isFinite(d.getTime())) return String(value ?? '')
    const tz = localTimeZone()
    try {
      return d.toLocaleString('zh-CN', { hour12: false, ...(tz ? { timeZone: tz } : {}) })
    } catch {
      return d.toLocaleString('zh-CN', { hour12: false })
    }
  }

  // ---- 设备目录台账（0.22）辅助 ----
  // 控制端解析：命中本机台账就展开成绝对路径；未命中时把候选直接回给调用方（不裸报错）。
  const peerHasDirs = (peer) => {
    try {
      const p = typeof registry?.get === 'function' ? registry.get(peer) : null
      if (!p || !Array.isArray(p.caps)) return null // 离线/未知：按"可能支持"处理
      return p.caps.includes('dirs')
    } catch { return null }
  }
  const dirsResolve = (peer, value) => {
    const raw = String(value || '')
    if (!dirLedger || !/^[@~]/.test(raw)) return { ok: true, value: raw, expanded: false }
    let r = null
    try { r = dirLedger.resolve(peer, raw) } catch { r = null }
    if (r && r.ok) return r
    // 台账里没有：0.22+ 对端会自己把 ~alias 换算成绝对路径（路径不出机器，Syncthing/rsync 同构），
    // 所以原样透传；只有确认对端不支持 dirs（老版本）才在本机报错给候选。
    if (peerHasDirs(peer) !== false) return { ok: true, value: raw, expanded: false, passthrough: true }
    return r || { ok: false, reason: '台账不可用', candidates: [] }
  }
  // 对端回 alias_unknown 时给可读候选（对端只回别名，不含绝对路径）
  const aliasErrorHint = (json) => {
    if (!json) return null
    const err = String(json.error || '')
    const isAlias = err === 'alias_unknown' || /别名未知|alias_unknown/.test(err)
    if (!isAlias) return null
    const c = (json.candidates || []).map((x) => (typeof x === 'string' ? `~${x}` : `~${x.alias}(${x.kind || 'unknown'})`)).join('、')
    return `对端别名未知：${json.reason || err}\n${c ? `对端已声明：${c}` : '对端没有声明目录（config.dirs 或 <root>/.fishnet/dirs.json）；也可以直接给相对 root 的路径'}`
  }
  const candText = (r) => (r.candidates || []).length
    ? `\n已知候选：${r.candidates.map((c) => `~${c.alias}=${c.path || c.kind || ''}${c.state && c.state !== 'ok' ? `(${c.state})` : ''}`).join('、')}\n（用 ~别名/子路径、@latest，或直接给绝对路径；台账可用 fishnet_dirs 查）`
    : '\n该设备台账为空：先跑一次 fishnet_list/fishnet_exec 会自动记录，或用 fishnet_dirs action=remember 手动登记。'
  // 被动收割：工具返回值里已经带着对端解析后的绝对路径，以前只是打印出来，现在顺手记进台账。
  const dirsLearn = (peer, o = {}, source = 'exec', entries = null) => {
    if (!dirLedger) return
    try { dirLedger.record(peer, { path: o.cwd || o.path, source, entries, root: o.root || '' }) } catch { /* 记账失败绝不影响本次调用 */ }
  }

  // 需要真正连网的工具：服务没起来时，直接给出可读原因，
  // 而不是让调用方去猜 ECONNREFUSED。
  const NEEDS_NET = new Set([
    'fishnet_peers', 'fishnet_pair', 'fishnet_pair_accept', 'fishnet_exec', 'fishnet_run',
    'fishnet_job', 'fishnet_stream_append', 'fishnet_stream_read', 'fishnet_file_get',
    'fishnet_file_put', 'fishnet_http', 'fishnet_read', 'fishnet_write', 'fishnet_list',
    'fishnet_file_copy',
    'fishnet_push_plugin', 'fishnet_install_plugin', 'fishnet_unpair', 'fishnet_ws_sync',
    'fishnet_pair_invite', 'fishnet_client_build', 'fishnet_fanout',
    // 临时大厅里只有「输码加入」真正需要联网扫描；建/看/散场是本机 RAM 操作
    'fishnet_lobby_join',
  ])
  const tools = {
    register(def) {
      if (!def || !NEEDS_NET.has(def.name)) return ctx.tools.register(def)
      const inner = def.execute
      return ctx.tools.register({
        ...def,
        execute: async (args, extra) => {
          const st = typeof ready === 'function' ? ready() : { ok: true }
          if (st && st.ok === false) {
            return { text: `fishnet 未就绪：${st.reason}\n（在 fishnet 面板「端口」里换一个端口并重启监听，或先运行 fishnet_status 看启动阶段）` }
          }
          return inner(args, extra)
        },
      })
    },
  }

  const capsOf = (peerId) => {
    // 静态 SSH 对端不在发现注册表里，能力按配置里的 allow 推导。
    if (sshPeers?.handles?.(peerId)) {
      const p = sshPeers.get(peerId)
      const allow = p?.allow || ['read', 'write', 'list', 'file']
      const caps = ['fs']
      if (allow.includes('exec')) caps.push('exec')
      if (allow.includes('file')) caps.push('file')
      if (allow.includes('job') || allow.includes('exec')) caps.push('job')
      return caps
    }
    return registry.get(peerId)?.caps || []
  }
  const need = (peerId, feature) => {
    if (capsOf(peerId).includes(feature)) return
    const p = registry.get(peerId)
    throw new Error(`对端不支持 ${feature}（版本 ${p?.version || '未知'}）。请把两端都升级到 0.9+`)
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const clip = (s, n = 4000) => {
    const t = String(s ?? '')
    return t.length <= n ? t : `${t.slice(0, n / 2)}\n...[truncated]...\n${t.slice(-n / 2)}`
  }
  // Job 列表默认只列运行中的任务，避免重启次数多时被 exited 历史刷屏。
  const JOB_ENDED = new Set(['exited', 'killed', 'failed'])
  const jobListText = (list, all) => {
    const ended = list.filter((j) => JOB_ENDED.has(String(j.state)))
    const shown = all ? list.slice(0, 30) : list.filter((j) => !JOB_ENDED.has(String(j.state)))
    const body = shown.length
      ? shown.map((j) => `${j.jobId} ${j.state} ${j.name || ''} pid=${j.pid} ${j.startedAt}`).join('\n')
      : '没有正在运行的 Job'
    const tail = !all && ended.length ? `\n（另有 ${ended.length} 个已结束任务，传 all:true 查看）`
      : all && list.length > 30 ? '\n（仅显示最近 30 条，传 all:false 看运行中）' : ''
    return body + tail
  }

  // ===== 批量 fan-out（fishnet_fanout）专用辅助，其余工具不共用 =====

  // fanout 的设备清单：合并 registry（发现）与 trust（已配对），按 id 去重。
  // online 简化判断：最近一次心跳 ageMs < 30s 视为在线；trust-only（如刚重启、
  // 发现还没播到）的设备按离线处理，但 exec/ping 仍会照常尝试。
  const fanoutListPeers = () => {
    const byId = new Map()
    for (const p of registry.list()) {
      byId.set(String(p.id), {
        id: String(p.id), name: p.name || '', host: p.host || '', port: p.port || 0,
        online: p.ageMs != null && p.ageMs < 30000, ageMs: p.ageMs,
      })
    }
    for (const t of trust.list()) {
      const prev = byId.get(String(t.id))
      byId.set(String(t.id), prev
        ? { ...prev, name: prev.name || t.name || '' }
        : { id: String(t.id), name: t.name || '', host: '', port: 0, online: false })
    }
    return [...byId.values()]
  }
  const fanout = createFanout({ peerRequest, listPeers: fanoutListPeers, logger: ctx?.logger })

  // ===== 网络自检（fishnet_doctor）：只读体检，全部检查项可注入（测试友好） =====
  const doctor = createDoctor({ config, id, registry, trust, logger: ctx?.logger })

  // 输出用的短 id：只留前 4 位加省略号。
  const fanoutShortId = (pid) => {
    const s = String(pid || '')
    return s.length <= 5 ? s : `${s.slice(0, 4)}…`
  }
  // 单台 stdout/stderr 的展示尾巴：缩进两行，超长时丢头留尾。
  const fanoutOutputTail = (s, keep = 400) => {
    const t = String(s ?? '').replace(/\s+$/, '')
    if (!t) return ''
    const cut = t.length > keep ? `…${t.slice(-keep)}` : t
    return cut.split('\n').map((l) => `  ${l}`).join('\n')
  }
  // peers 参数：字符串（逗号分隔）或数组都收，去空去重。
  const fanoutParsePeers = (peers) => {
    if (peers === undefined || peers === null || String(peers).trim() === '') return undefined
    const ids = Array.isArray(peers) ? peers : String(peers).split(',')
    const seen = new Set()
    const out = []
    for (const raw of ids) {
      const id = String(raw ?? '').trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      out.push(id)
    }
    return out.length === 0 ? undefined : (out.length === 1 ? out[0] : out)
  }
  // exec 聚合结果的文本化：成功 ■ / 失败 ✘ 逐台一行，成功附 stdout 尾部。
  const fanoutExecText = (r, wallMs) => {
    const lines = [`fan-out exec → ${r.total} 台，成功 ${r.succeeded} 失败 ${r.failed}，总耗时 ${wallMs}ms`]
    for (const it of r.results) {
      const label = `${it.name || it.peer} (${fanoutShortId(it.peer)})`
      if (it.error) {
        lines.push(`✘ ${label}  失败: ${it.error}`)
        continue
      }
      const mark = it.ok ? '■' : '✘'
      const head = `${mark} ${label}  exit=${it.exitCode}${it.timedOut ? ' TIMEOUT' : ''}  ${it.ms}ms`
      lines.push(head)
      const tail = fanoutOutputTail(it.stdout)
      if (tail) lines.push(tail + (it.stdoutTruncated ? '\n  …(stdout 截断，保留尾部 2000 字符)' : ''))
      if (it.stderr) {
        const errTail = fanoutOutputTail(it.stderr, 500)
        lines.push(`  --- stderr ---${errTail ? '\n' + errTail : ''}`)
      }
    }
    return lines.join('\n')
  }
  // ping 聚合结果的文本化：每台 name id version rtt ok 一行。
  const fanoutPingText = (r, wallMs) => {
    const lines = [`fan-out ping → ${r.total} 台，在线 ${r.succeeded} 离线 ${r.failed}，总耗时 ${wallMs}ms`]
    for (const it of r.results) {
      const label = `${it.name || it.peer} ${fanoutShortId(it.peer)}`
      lines.push(it.ok
        ? `■ ${label} ${it.version || '-'} ${it.rttMs}ms ok`
        : `✘ ${label} - ${it.rttMs}ms 离线: ${it.error || '无响应'}`)
    }
    return lines.join('\n')
  }

  tools.register(defineTool({
    name: 'fishnet_peers',
    description: '列出同一局域网内已发现的 DSH 设备（名称、地址、端口、能力、是否已配对）。',
    parameters: {},
    output: textOut,
    execute() {
      const lan = registry.list()
      const ssh = sshPeers?.list?.() || []
      const lines = [
        ...lan.map((p) => `- ${p.name} ${p.host}:${p.port} ${trust.get(p.id) ? '已配对' : '未配对'} 能力=${p.caps.join(',')} 延迟=${p.rttMs == null ? '-' : p.rttMs + 'ms'} 心跳=${p.ageMs}ms id=${p.id}`),
        ...ssh.map((p) => `- ${p.name} ${p.host}:${p.port} 静态SSH 角色=${p.role} 能力=${capsOf(p.id).join(',')} id=${p.id}`),
      ]
      const text = lines.length === 0
        ? '未发现在线 DSH 设备（确认两端在同一网段、都装了 dsh-fishnet）。'
        : lines.join('\n')
      const pend = [...pendingRequests.entries()].map(([pid, v]) => `- ${v.name || pid} (${pid}) 等待接受配对申请`)
      const text2 = pend.length ? `${text}\n待处理的配对申请：\n${pend.join('\n')}` : text
      return Promise.resolve({ text: text2 })
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_pair',
    description: '向一台未配对设备直接发送配对申请，对端接受后即完成配对（无需配对码）。',
    parameters: { peer: { type: 'string', required: true, description: 'fishnet_peers 里的设备 id' } },
    output: textOut,
    async execute(args) {
      const key = makeKey()
      const requestToken = makeKey()
      const endpoint = {
        ...(selfInfo().host ? { host: selfInfo().host } : {}),
        ...((typeof servicePort === 'function' ? servicePort() : servicePort) > 0
          ? { port: typeof servicePort === 'function' ? servicePort() : servicePort }
          : {}),
      }
      outgoing.set(args.peer, { at: Date.now(), myKey: key, request: true, requestToken })
      const r = await peerRequest(args.peer, '/fishnet/pair/request', { id, name: selfInfo().name, key, requestToken, ...endpoint })
      if (r.status === 404) {
        // 对端是旧版本，退回 6 位配对码流程
        outgoing.delete(args.peer)
        const code = makeCode()
        const key2 = makeKey()
        outgoing.set(args.peer, { codeHash: sha256(code), at: Date.now(), myKey: key2 })
        const r2 = await peerRequest(args.peer, '/fishnet/pair/begin', { id, name: selfInfo().name, codeHash: sha256(code), key: key2, ...endpoint })
        if (r2.status !== 200) { outgoing.delete(args.peer); throw new Error(`对端拒绝配对: ${r2.status} ${r2.text.slice(0, 120)}`) }
        return { text: `对端版本较旧，已改发配对码 ${code}。请在对端执行 fishnet_pair_accept({"code":"${code}"})` }
      }
      if (r.status !== 200) { outgoing.delete(args.peer); throw new Error(`对端拒绝配对申请: ${r.status} ${r.text.slice(0, 120)}`) }
      return { text: `配对申请已发送给 ${args.peer}，对端 10 分钟内有效；请对端在面板或用 fishnet_pair_accept peer=${args.peer} 接受，超时请重发。` }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_pair_accept',
    description: '接受对端的配对申请（传 peer，来自待处理申请）；也兼容旧流程的 6 位配对码（传 code）。',
    parameters: {
      code: { type: 'string', description: '对端显示的 6 位配对码（旧流程）' },
      peer: { type: 'string', description: '待配对申请的设备 id' },
    },
    output: textOut,
    async execute(args) {
      if (args.peer) {
        const r = await acceptRequest(String(args.peer).trim())
        return { text: `已接受 ${r.name} (${r.peerId}) 的配对申请。` }
      }
      const r = await acceptCode(String(args.code || '').trim())
      return { text: `已与 ${r.name} (${r.peerId}) 完成配对。` }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_pair_invite',
    description: '生成一次性扫码配对邀请（默认 5 分钟、单次有效）。把二维码/链接/邀请串交给对端 DSH 的 fishnet 面板完成配对。',
    parameters: {
      minutes: { type: 'number', description: '有效期分钟数，默认 5，上限 60' },
      role: { type: 'string', enum: ['operator', 'admin'], description: '对端获得的角色，默认 operator' },
      host: { type: 'string', description: '邀请里的主机地址，默认取本机第一个局域网 IPv4' },
    },
    output: textOut,
    async execute(args) {
      if (!invites) throw new Error('邀请服务未启用（插件版本过旧）')
      const inv = await invites.create({ minutes: args.minutes, role: args.role, host: args.host })
      return {
        text: [
          inv.ascii,
          '',
          `链接: ${inv.url}`,
          `邀请串: ${inv.uri}`,
          `过期时间: ${fmtAt(inv.expiresAt)}（单次有效，默认 operator 角色，本次为 ${inv.role}）`,
        ].join('\n'),
      }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_client_build',
    description: '生成一次性 fishnet 客户端安装包：目标机运行后自动校验服务端身份、安装并完成配对。Linux 与 Windows 下载链接共用一个单次 token，只运行其中一个。',
    parameters: {
      flavor: { type: 'string', enum: ['dsh', 'standalone'], description: '目标形态：有 DSH 的 profile，或独立 fishnet 节点；默认 dsh' },
      role: { type: 'string', enum: ['operator', 'admin'], description: '目标设备权限，默认 operator；admin 可执行更广泛的管理操作' },
      minutes: { type: 'number', description: '客户端包有效期分钟数，默认 30，范围 1–60；下载后也只能成功配对一次' },
      deviceTtlDays: { type: 'integer', description: '可选：设备权限存续天数（1–365）；不填或 0 表示长期信任，过期后自动解除配对' },
      profile: { type: 'string', description: '目标 DSH profile 名，默认 web；standalone 忽略' },
      host: { type: 'string', description: '客户端连接本服务的地址；默认取本机 LAN IPv4，跨网/隧道时应填客户端可达地址' },
      baseUrl: { type: 'string', description: '可选 HTTP(S) origin（例如 https://fishnet.example.com），用于通过 TLS 反向代理生成安全下载与 join URL；必须是 origin，不带路径/凭据' },
    },
    output: textOut,
    async execute(args) {
      if (typeof createClientBuild !== 'function') throw new Error('客户端生成器未启用')
      const result = await createClientBuild(args || {})
      return {
        text: [
          `客户端已生成：${result.flavor} / ${result.role}，版本 ${result.packageVersion}，有效至 ${fmtAt(result.expiresAt)}。`,
          `Linux/macOS: ${result.downloads.linux}`,
          `Windows: ${result.downloads.windows}`,
          result.deviceTtlDays ? `设备信任有效 ${result.deviceTtlDays} 天（${fmtAt(result.peerExpiresAt)} 自动解除）` : '设备信任长期有效，可随时手动解除配对。',
          '两个链接共用同一单次邀请，请只下载并运行一个平台版本；目标机完成安装/配对后，此 token 失效。',
        ].join('\n'),
      }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_exec',
    description: '在已配对的局域网设备上执行一条短命令，返回 stdout/stderr/exit。长任务请用 fishnet_run。',
    parameters: {
      peer: { type: 'string', required: true, description: '已配对设备 id' },
      cmd: { type: 'string', required: true, description: '要执行的命令行' },
      cwd: { type: 'string', description: '工作目录，相对对方沙箱根' },
      timeout: { type: 'integer', description: '超时秒数，默认 60，上限 900' },
      encoding: { type: 'string', enum: ['auto', 'utf8', 'gbk'], description: '输出编码，默认 auto' },
    },
    output: textOut,
    async execute(args) {
      const cwdIn = dirsResolve(args.peer, args.cwd || '')
      if (!cwdIn.ok) return { text: `cwd 无法解析：${cwdIn.reason}${candText(cwdIn)}` }
      const payload = { cmd: args.cmd, cwd: cwdIn.value, timeout: args.timeout || 60, encoding: args.encoding || 'auto' }
      const r = await peerRequest(args.peer, '/fishnet/exec', payload, ((Number(args.timeout) || 60) + 10) * 1000)
      if (r.status !== 200) {
        const hint = aliasErrorHint(r.json)
        if (hint) return { text: hint }
        throw new Error(`远端拒绝: ${r.status} ${r.text.slice(0, 160)}`)
      }
      const o = r.json || {}
      dirsLearn(args.peer, o, 'exec')
      const head = `peer=${args.peer} cwd=${o.cwd} exit=${o.code}${o.timedOut ? ' TIMEOUT' : ''} encoding=${o.encoding || '?'}`
      const parts = []
      if (o.stdout) parts.push(`--- stdout ---\n${o.stdout}`)
      if (o.stderr) parts.push(`--- stderr ---\n${o.stderr}`)
      return { text: head + (parts.length ? `\n${parts.join('\n')}` : '') }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_run',
    description: '在对端起一个长任务（Job），立即返回 jobId；可等待最多 25 秒看首段输出。适合起守护进程、服务、脚本。',
    parameters: {
      peer: { type: 'string', required: true, description: '已配对设备 id' },
      cmd: { type: 'string', description: '命令行；与 name 二选一' },
      name: { type: 'string', description: '对端 jobs 目录里的名字（如 myjob）' },
      cwd: { type: 'string', description: '工作目录，相对对端沙箱根' },
      waitSec: { type: 'integer', description: '启动后等待秒数，0-25，默认 3' },
      timeoutSec: { type: 'integer', description: '任务超时秒数，0 表示不超时' },
      encoding: { type: 'string', enum: ['utf8', 'gbk', 'auto'], description: '输出编码，默认 utf8' },
    },
    output: textOut,
    async execute(args) {
      need(args.peer, 'job')
      if (!args.cmd && !args.name) throw new Error('cmd 或 name 必须提供一个')
      const runCwd = dirsResolve(args.peer, args.cwd || '')
      if (!runCwd.ok) return { text: `cwd 无法解析：${runCwd.reason}${candText(runCwd)}` }
      const r = await peerRequest(args.peer, '/fishnet/job/start', {
        cmd: args.cmd || '', name: args.name || '', cwd: runCwd.value,
        timeoutSec: Number(args.timeoutSec) || 0, encoding: args.encoding || 'utf8',
      }, 30000)
      if (r.status !== 200) {
        const hint = aliasErrorHint(r.json)
        if (hint) return { text: hint }
        throw new Error(`启动失败: ${r.status} ${r.text.slice(0, 200)}`)
      }
      const job = r.json?.job || r.json || {}
      const jobId = job.jobId
      if (!jobId) throw new Error(`对端没有返回 jobId: ${r.text.slice(0, 200)}`)
      const wait = Math.max(0, Math.min(Number(args.waitSec ?? 3), 25))
      let tail = ''
      let state = job.state || 'running'
      const deadline = Date.now() + wait * 1000
      while (wait > 0 && Date.now() < deadline) {
        await sleep(300)
        const st = await peerRequest(args.peer, `/fishnet/job/status?jobId=${encodeURIComponent(jobId)}`, undefined, 10000, 'GET')
        state = st.json?.state || state
        const lg = await peerRequest(args.peer, `/fishnet/job/logs?jobId=${encodeURIComponent(jobId)}&cursor=0&maxBytes=32768`, undefined, 10000, 'GET')
        tail = lg.json?.chunk || tail
        if (['exited', 'killed', 'failed'].includes(state)) break
      }
      return { text: `jobId=${jobId} state=${state} pid=${job.pid || '?'}\n${clip(tail)}` }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_job',
    description: '查看/停止/列出 Job（对端或本机）：status、logs（游标增量）、stop、list。省略 peer = 本机 Job。',
    parameters: {
      peer: { type: 'string', description: '已配对设备 id；省略=本机 Job' },
      op: { type: 'string', enum: ['status', 'logs', 'stop', 'list'], required: true, description: '操作' },
      all: { type: 'boolean', description: 'op=list 时含已结束任务（默认只列运行中）' },
      jobId: { type: 'string', description: 'op=status/logs/stop 时必填' },
      cursor: { type: 'integer', description: 'op=logs 的字节游标' },
      maxBytes: { type: 'integer', description: 'op=logs 单次最多字节，默认 32768' },
      stream: { type: 'string', enum: ['out', 'err'], description: 'op=logs 看哪路输出' },
    },
    output: textOut,
    async execute(args) {
      const local = !String(args.peer || '').trim()
      if (!local) need(args.peer, 'job')
      const op = String(args.op || '')
      if (local) {
        if (!jobs) throw new Error('本机 Job 服务不可用')
        if (op === 'list') {
          return { text: jobListText(jobs.list(), !!args.all) }
        }
        if (!args.jobId) throw new Error('jobId 必填')
        if (op === 'status') {
          const j = jobs.status(args.jobId)
          return { text: `jobId=${j.jobId} state=${j.state} code=${j.code} pid=${j.pid} out=${j.outBytes}B err=${j.errBytes}B timedOut=${!!j.timedOut} truncated=${!!j.truncated}` }
        }
        if (op === 'logs') {
          const o = jobs.logs(args.jobId, { cursor: Number(args.cursor) || 0, maxBytes: Number(args.maxBytes) || 32768, stream: args.stream === 'err' ? 'err' : 'out' })
          const head = `jobId=${o.jobId} stream=${o.stream} next=${o.next} eof=${!!o.eof}${o.truncated ? ' TRUNCATED' : ''}`
          return { text: `${head}\n${o.chunk || ''}` }
        }
        if (op === 'stop') {
          const j = jobs.stop(args.jobId, true)
          return { text: `已请求停止 ${args.jobId}: ${j.state || 'killing'}` }
        }
        throw new Error(`未知 op: ${op}`)
      }
      if (op === 'list') {
        const r = await peerRequest(args.peer, '/fishnet/job/list', undefined, 10000, 'GET')
        if (r.status !== 200) throw new Error(`list 失败: ${r.status}`)
        return { text: jobListText(r.json?.jobs || [], !!args.all) }
      }
      if (!args.jobId) throw new Error('jobId 必填')
      const qs = `jobId=${encodeURIComponent(args.jobId)}`
      if (op === 'status') {
        const r = await peerRequest(args.peer, `/fishnet/job/status?${qs}`, undefined, 10000, 'GET')
        if (r.status !== 200) throw new Error(`status 失败: ${r.status} ${r.text.slice(0, 200)}`)
        const j = r.json || {}
        return { text: `jobId=${j.jobId} state=${j.state} code=${j.code} pid=${j.pid} out=${j.outBytes}B err=${j.errBytes}B timedOut=${!!j.timedOut} truncated=${!!j.truncated}` }
      }
      if (op === 'logs') {
        const cursor = Number(args.cursor) || 0
        const maxBytes = Number(args.maxBytes) || 32768
        const stream = args.stream === 'err' ? 'err' : 'out'
        const r = await peerRequest(args.peer, `/fishnet/job/logs?${qs}&cursor=${cursor}&maxBytes=${maxBytes}&stream=${stream}`, undefined, 15000, 'GET')
        if (r.status !== 200) throw new Error(`logs 失败: ${r.status} ${r.text.slice(0, 200)}`)
        const o = r.json || {}
        const head = `jobId=${o.jobId} stream=${o.stream} next=${o.next} eof=${!!o.eof}${o.truncated ? ' TRUNCATED' : ''}`
        return { text: `${head}\n${o.chunk || ''}` }
      }
      if (op === 'stop') {
        const r = await peerRequest(args.peer, '/fishnet/job/stop', { jobId: args.jobId, tree: true }, 15000)
        if (r.status !== 200) throw new Error(`stop 失败: ${r.status} ${r.text.slice(0, 200)}`)
        return { text: `已请求停止 ${args.jobId}: ${r.json?.state || 'killing'}` }
      }
      throw new Error(`未知 op: ${op}`)
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_stream_append',
    description: '往对端事件流追加一条或多条事件（JSON 数组，≤100 条/64KB）。',
    parameters: {
      peer: { type: 'string', required: true, description: '已配对设备 id' },
      stream: { type: 'string', required: true, description: '流名，如 watch' },
      events: { type: 'string', required: true, description: 'JSON 数组字符串，如 [{"kind":"item","title":"..."}]' },
    },
    output: textOut,
    async execute(args) {
      need(args.peer, 'stream')
      let events
      try { events = JSON.parse(String(args.events || '')) } catch { throw new Error('events 不是合法 JSON') }
      if (!Array.isArray(events)) events = [events]
      const r = await peerRequest(args.peer, '/fishnet/stream/append', { stream: args.stream, events }, 15000)
      if (r.status !== 200) throw new Error(`append 失败: ${r.status} ${r.text.slice(0, 200)}`)
      return { text: `stream=${args.stream} seq=${r.json?.seq} count=${r.json?.count}${r.json?.rotated ? ' rotated' : ''}` }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_stream_read',
    description: '按游标读对端事件流；waitMs 可长轮询等新事件（最多 25 秒）。',
    parameters: {
      peer: { type: 'string', required: true, description: '已配对设备 id' },
      stream: { type: 'string', required: true, description: '流名，如 watch' },
      cursor: { type: 'integer', description: '上次返回的 cursor，默认 0' },
      limit: { type: 'integer', description: '最多条数，默认 50' },
      waitMs: { type: 'integer', description: '没有新事件时最多等多久，默认 0' },
    },
    output: textOut,
    async execute(args) {
      need(args.peer, 'stream')
      const cursor = Number(args.cursor) || 0
      const limit = Number(args.limit) || 50
      const waitMs = Math.max(0, Math.min(Number(args.waitMs) || 0, 25000))
      const r = await peerRequest(args.peer, `/fishnet/stream/read?stream=${encodeURIComponent(args.stream)}&cursor=${cursor}&limit=${limit}&waitMs=${waitMs}`, undefined, waitMs + 8000, 'GET')
      if (r.status !== 200) throw new Error(`read 失败: ${r.status} ${r.text.slice(0, 200)}`)
      const o = r.json || {}
      return { text: `stream=${args.stream} cursor=${o.cursor} latest=${o.latest}${o.expired ? ' EXPIRED' : ''}\n${JSON.stringify(o.events || [])}` }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_file_get',
    description: '分块读取对端二进制文件（base64），默认 64KB；返回 sha256 与 next 游标。',
    parameters: {
      peer: { type: 'string', required: true, description: '已配对设备 id' },
      path: { type: 'string', required: true, description: '相对对端沙箱根的路径' },
      offset: { type: 'integer', description: '字节偏移，默认 0' },
      len: { type: 'integer', description: '本块字节数，默认 65536，上限 262144' },
    },
    output: textOut,
    async execute(args) {
      need(args.peer, 'file')
      const offset = Number(args.offset) || 0
      const len = Math.max(1, Math.min(Number(args.len) || 65536, 262144))
      const r = await peerRequest(args.peer, `/fishnet/file/get?path=${encodeURIComponent(args.path)}&offset=${offset}&len=${len}`, undefined, 30000, 'GET')
      if (r.status !== 200) throw new Error(`get 失败: ${r.status} ${r.text.slice(0, 200)}`)
      const o = r.json || {}
      return { text: `path=${o.path} size=${o.size} offset=${o.offset} next=${o.next} eof=${!!o.eof} sha256=${o.sha256}\n${o.base64 || ''}` }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_file_put',
    description: '分块写入对端二进制文件（base64）；final=true 时校验 sha256 并截断收尾。',
    parameters: {
      peer: { type: 'string', required: true, description: '已配对设备 id' },
      path: { type: 'string', required: true, description: '相对对端沙箱根的路径' },
      offset: { type: 'integer', description: '字节偏移，默认 0' },
      base64: { type: 'string', required: true, description: '本块 base64 内容' },
      final: { type: 'boolean', description: '是否最后一块' },
      sha256: { type: 'string', description: 'final 时的整文件 sha256（可选）' },
    },
    output: textOut,
    async execute(args) {
      need(args.peer, 'file')
      const r = await peerRequest(args.peer, '/fishnet/file/put', {
        path: args.path, offset: Number(args.offset) || 0,
        base64: args.base64 || '', final: !!args.final, sha256: args.sha256 || '',
      }, 30000)
      if (r.status !== 200) throw new Error(`put 失败: ${r.status} ${r.text.slice(0, 200)}`)
      const o = r.json || {}
      return { text: `path=${o.path} bytes=${o.bytes} size=${o.size} next=${o.next} eof=${!!o.eof} sha256=${o.sha256 || ''}` }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_file_copy',
    description: '按路径复制单个文件，最多 16 MiB；不覆盖，只返回字节数和 SHA-256。',
    parameters: {
      peer: { type: 'string', required: true, description: '已配对且支持按路径复制的 Fishnet 设备 id' },
      direction: { type: 'string', enum: ['push', 'pull'], required: true, description: 'push 本机→对端，pull 对端→本机' },
      localPath: { type: 'string', required: true, description: '本机 Fishnet 根内的绝对文件路径' },
      remotePath: { type: 'string', required: true, description: '相对对端 Fishnet 根的文件路径' },
    },
    output: textOut,
    async execute(args) {
      const { bytes, sha256 } = await fileCopy.runCopy(args)
      return { text: `复制成功 bytes=${bytes} sha256=${sha256}` }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_http',
    description: '通过 fishnet 访问对端本机白名单 HTTP 服务（如 8795 端口），不用开 LAN 端口。',
    parameters: {
      peer: { type: 'string', required: true, description: '已配对设备 id' },
      url: { type: 'string', required: true, description: '形如 http://127.0.0.1:8795/health' },
      method: { type: 'string', enum: ['GET', 'POST'], description: '默认 GET' },
      bodyBase64: { type: 'string', description: 'POST 的 base64 body' },
      timeoutMs: { type: 'integer', description: '超时毫秒，默认 5000' },
    },
    output: textOut,
    async execute(args) {
      need(args.peer, 'http')
      const r = await peerRequest(args.peer, '/fishnet/http', {
        method: args.method || 'GET', url: args.url, bodyBase64: args.bodyBase64 || '', timeoutMs: Number(args.timeoutMs) || 5000,
      }, 30000)
      if (r.status !== 200) throw new Error(`http 失败: ${r.status} ${r.text.slice(0, 200)}`)
      const o = r.json || {}
      const body = o.bodyText || o.bodyBase64 || ''
      return { text: `status=${o.status} type=${o.contentType || ''} bytes=${o.bytes || 0}${o.truncated ? ' TRUNCATED' : ''}\n${clip(body, 8000)}` }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_ws_sync',
    description: '同步一个工作区目录（本机绝对路径 ⇄ 对端 root 内路径）。direction=both 双向（默认）：单边有则复制；两边哈希不同比 mtime，输的一边留 .conflict-* 备份。direction=push/pull 单向：只补缺失，内容冲突只记数不覆盖不备份，方向外文件原样保留，不支持 deleteMissing。dry 显示逐文件计划。',
    parameters: {
      peer: { type: 'string', required: true, description: '已配对设备 id' },
      localRoot: { type: 'string', required: true, description: '本机目录绝对路径，如 C:/work/sync' },
      remoteDir: { type: 'string', description: '对端 root 内的目录，如 /root/work/sync（缺省为对端 root）' },
      direction: { type: 'string', description: '同步方向枚举 both|push|pull，缺省 both 等价旧行为；push 只本地→远端，pull 只远端→本地', enum: ['both', 'push', 'pull'] },
      dry: { type: 'boolean', description: '只算计划，不传文件' },
      deleteMissing: { type: 'boolean', description: '删掉远端多出来的文件（默认关）' },
      skipDirs: { type: 'string', description: '额外跳过的目录名，逗号分隔' },
    },
    output: textOut,
    async execute(args) {
      need(args.peer, 'file')
      if (!wsSync) throw new Error('工作区同步未启用（插件版本过旧）')
      const direction = ['both', 'push', 'pull'].includes(args.direction) ? args.direction : 'both'
      if (args.direction && !['both', 'push', 'pull'].includes(args.direction)) {
        throw new Error(`direction 非法，只支持 both|push|pull: ${String(args.direction)}`)
      }
      if (direction !== 'both' && args.deleteMissing) {
        throw new Error('单向同步（push/pull）不支持 deleteMissing')
      }
      const wsIn = dirsResolve(args.peer, args.remoteDir || '')
      if (!wsIn.ok) return { text: `remoteDir 无法解析：${wsIn.reason}${candText(wsIn)}` }
      const r = await wsSync.runSync({
        peer: args.peer,
        localRoot: args.localRoot,
        remoteDir: wsIn.value,
        direction,
        dry: !!args.dry,
        deleteMissing: !!args.deleteMissing,
        skipDirs: args.skipDirs ? String(args.skipDirs).split(',').filter(Boolean) : undefined,
      })
      try { dirLedger?.record(args.peer, { path: r.remoteDir || wsIn.value, source: 'sync', kind: 'workspace' }) } catch {}
      const lines = [
        `direction=${r.direction || 'both'} ↑${r.up} ↓${r.down} 跳过${r.skip} 冲突${r.conflict} 删除${r.del}${r.outDir ? ` 方向外${r.outDir}` : ''}${r.dry ? '（dry-run）' : ''}`,
        `本地 ${r.localCount} / 远端 ${r.remoteCount} 文件`,
        `字节 ↑${r.bytesUp} ↓${r.bytesDown}`,
      ]
      if (r.direction && r.direction !== 'both' && r.conflict > 0) {
        lines.push(`⚠ 冲突跳过 ${r.conflict} 个文件（${r.direction} 单向不覆盖、不备份）`)
      }
      if (r.plans && r.plans.length && (r.dry || r.up + r.down + r.conflict + r.del > 0)) {
        const shown = r.plans.slice(0, 50)
        lines.push(`计划（前 ${shown.length}/${r.plans.length}${r.plans.length >= 200 ? '+，已截断' : ''}）:`)
        for (const p of shown) lines.push(`  ${p.action} ${p.path} (${p.size}B)`)
      }
      if (r.localTruncated || r.remoteTruncated) lines.push('⚠ 清单被 maxFiles 截断，调大 maxFiles 再试')
      if (r.errors && r.errors.length) lines.push('错误:\n' + r.errors.slice(0, 10).join('\n'))
      return { text: lines.join('\n') }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_read',
    description: '读取已配对设备上的文本文件（限制在对方沙箱根内）。',
    parameters: {
      peer: { type: 'string', required: true, description: '已配对设备 id' },
      path: { type: 'string', required: true, description: '相对对方沙箱根的路径' },
      maxBytes: { type: 'integer', description: '最多读取字节数，默认 200000' },
    },
    output: textOut,
    async execute(args) {
      const rdIn = dirsResolve(args.peer, args.path)
      if (!rdIn.ok) return { text: `path 无法解析：${rdIn.reason}${candText(rdIn)}` }
      const r = await peerRequest(args.peer, '/fishnet/read', { path: rdIn.value, maxBytes: args.maxBytes || 200000 })
      if (r.status !== 200) {
        const hint = aliasErrorHint(r.json)
        if (hint) return { text: hint }
        if (dirLedger && /outside_root|enoent|no such file/i.test(String(r.text || ''))) { try { dirLedger.markStale(args.peer, rdIn.value) } catch {} }
        throw new Error(`读取失败: ${r.status} ${String(r.text || '').slice(0, 200)}`)
      }
      const o = r.json || {}
      audit.write({ dir: 'out', op: 'read', peer: args.peer, path: args.path, size: o.size })
      dirsLearn(args.peer, o, 'read')
      return { text: `path=${o.path} size=${o.size}${o.truncated ? ' (truncated)' : ''}\n${o.content}` }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_write',
    description: '在已配对设备上写文本文件（自动建目录，限制在对方沙箱根内）。',
    parameters: {
      peer: { type: 'string', required: true, description: '已配对设备 id' },
      path: { type: 'string', required: true, description: '相对对方沙箱根的路径' },
      content: { type: 'string', required: true, description: '文件内容' },
    },
    output: textOut,
    async execute(args) {
      const wrIn = dirsResolve(args.peer, args.path)
      if (!wrIn.ok) return { text: `path 无法解析：${wrIn.reason}${candText(wrIn)}` }
      const r = await peerRequest(args.peer, '/fishnet/write', { path: wrIn.value, content: args.content })
      if (r.status !== 200) {
        const hint = aliasErrorHint(r.json)
        if (hint) return { text: hint }
        throw new Error(`写入失败: ${r.status} ${String(r.text || '').slice(0, 200)}`)
      }
      const o = r.json || {}
      audit.write({ dir: 'out', op: 'write', peer: args.peer, path: args.path, bytes: o.bytes })
      dirsLearn(args.peer, o, 'write')
      return { text: `已写入 ${o.path}（${o.bytes} 字节）` }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_list',
    description: '列出已配对设备上某个目录的内容（限制在对方沙箱根内）。',
    parameters: {
      peer: { type: 'string', required: true, description: '已配对设备 id' },
      path: { type: 'string', description: '相对对方沙箱根的目录，默认根' },
    },
    output: textOut,
    async execute(args) {
      const lsIn = dirsResolve(args.peer, args.path || '')
      if (!lsIn.ok) return { text: `path 无法解析：${lsIn.reason}${candText(lsIn)}` }
      const r = await peerRequest(args.peer, '/fishnet/list', { path: lsIn.value })
      if (r.status !== 200) {
        const hint = aliasErrorHint(r.json)
        if (hint) return { text: hint }
        if (dirLedger && /outside_root|enoent|no such file/i.test(String(r.text || ''))) { try { dirLedger.markStale(args.peer, lsIn.value) } catch {} }
        throw new Error(`列目录失败: ${r.status} ${String(r.text || '').slice(0, 200)}`)
      }
      const o = r.json || {}
      audit.write({ dir: 'out', op: 'list', peer: args.peer, path: args.path || '', count: (o.entries || []).length })
      // list 的回流自带子项名：命中 marker（.git/package.json/…）就判定 project，零额外探测
      dirsLearn(args.peer, o, 'list', o.entries || null)
      const lines = (o.entries || []).map((e) => `${e.dir ? 'd' : 'f'} ${String(e.size).padStart(9)} ${e.name}`)
      return { text: `${o.path}\n${lines.join('\n')}` }
    },
  }))

  // ---- 设备目录台账（0.22）：查表入口，替代"每轮先 pwd/ls/find 找路" ----
  tools.register(defineTool({
    name: 'fishnet_dirs',
    description: '查看/维护已配对设备的工作目录台账（省去重复的目录探测）。action=list 列出台账（本机被动学习 + 对端声明，默认）；refresh 拉取对端 /fishnet/dirs 声明并并入；remember 手动登记一条（path 必填，可给 alias/kind/note/scope）；forget 删除并按"别再推荐"抑制；reset 清空某台或全部。工具里的 cwd/path 可直接写 ~别名/子路径 或 @latest。',
    parameters: {
      peer: { type: 'string', description: '已配对设备 id；省略=列出所有已配对设备的台账' },
      action: { type: 'string', description: '默认 list', enum: ['list', 'refresh', 'remember', 'forget', 'reset'] },
      alias: { type: 'string', description: '别名（remember 用；小写字母数字与 . _ - 空格，≤32 字符）' },
      path: { type: 'string', description: 'remember/forget 的目录（对端 root 内的绝对或相对路径）' },
      kind: { type: 'string', description: 'remember 的语义类型，默认 project', enum: ['project', 'workspace', 'state', 'release', 'tmp'] },
      scope: { type: 'string', description: 'remember 的读写域，默认 rw（本机登记只影响候选与建议）', enum: ['ro', 'rw'] },
      note: { type: 'string', description: 'remember 的备注（≤200 字）' },
    },
    output: textOut,
    async execute(args) {
      const action = args.action || 'list'
      if (!dirLedger) return { text: '目录台账未启用（dirLedger=off 或当前运行模式未注入台账）' }
      const peerIds = () => {
        try { return (trust.list() || []).map((p) => p.id).filter((x) => x && x !== id) } catch { return [] }
      }
      const nameOf = (pid) => { try { return (trust.get(pid)?.name) || pid } catch { return pid } }
      if (action === 'refresh') {
        const targets = args.peer ? [args.peer] : peerIds()
        const lines = []
        for (const pid of targets) {
          try {
            const r = await peerRequest(pid, '/fishnet/dirs', undefined, 10000, 'GET')
            if (r.status === 404) { lines.push(`${nameOf(pid)}: 对端版本不支持目录声明（<0.22），只能用本机学习台账`); continue }
            if (r.status !== 200 || !r.json?.ok) { lines.push(`${nameOf(pid)}: 拉取失败 ${r.status} ${String(r.text || '').slice(0, 120)}`); continue }
            const m = dirLedger.mergeDeclared(pid, r.json)
            lines.push(`${nameOf(pid)}: 并入声明 ${m.added} 条（root=${r.json.root || '?'} os=${r.json.os || '?'}），共 ${dirLedger.list(pid).dirs.length} 条`)
            if (r.json.warnings?.length) lines.push(`  对端告警：${r.json.warnings.join('；')}`)
          } catch (err) { lines.push(`${nameOf(pid)}: ${err?.message || err}`) }
        }
        audit.write({ dir: 'out', op: 'dirs-refresh', peers: targets.length })
        return { text: lines.join('\n') || '没有可刷新的设备' }
      }
      if (action === 'remember') {
        if (!args.peer) return { text: 'remember 需要 peer' }
        if (!args.path) return { text: 'remember 需要 path（对端 root 内的目录）' }
        const chk = checkAlias(args.alias || '')
        if (args.alias && !chk.ok) return { text: chk.error }
        const r = dirLedger.remember(args.peer, { path: args.path, alias: args.alias || '', kind: args.kind || 'project', note: args.note || '', scope: args.scope || 'rw' })
        return { text: r.ok ? `已登记 ~${r.entry.alias} → ${r.entry.path}（${r.entry.kind}）\n之后 fishnet_exec 的 cwd 可直接写 ~${r.entry.alias}/子路径` : `登记失败：${r.error}` }
      }
      if (action === 'forget') {
        if (!args.peer) return { text: 'forget 需要 peer' }
        if (!args.alias && !args.path) return { text: 'forget 需要 alias 或 path' }
        const r = dirLedger.forget(args.peer, args.alias || args.path)
        return { text: r.removed ? `已删除 ${r.removed} 条（并进入 90 天抑制表，不再作为候选推荐）` : '没找到匹配条目' }
      }
      if (action === 'reset') {
        dirLedger.reset(args.peer || '')
        return { text: args.peer ? `已清空 ${nameOf(args.peer)} 的本机台账（对端声明不受影响，refresh 可重取）` : '已清空全部本机台账' }
      }
      // list（默认）
      const targets = args.peer ? [args.peer] : peerIds()
      const peers = targets.map((pid) => {
        const row = dirLedger.list(pid)
        return { id: pid, name: nameOf(pid), root: row.root, os: row.os, dirs: row.dirs }
      })
      const text = renderDirsText({ peers, currentPeer: id, tz: localTimeZone() })
      const self = typeof declaredDirs === 'function' ? declaredDirs() : { dirs: [] }
      const selfLine = self.dirs?.length
        ? `\n本机声明（config.dirs / .fishnet/dirs.json）：${self.dirs.map((d) => `~${d.alias}=${d.kind}`).join('、')}`
        : '\n本机未声明目录：如需让别的设备直接 ~别名 寻址，在 config 写 dirs 或在 <root>/.fishnet/dirs.json 放清单'
      return { text: `${text}${selfLine}\n\n用法：cwd="~别名/子路径"、cwd="@latest"；命中失败会返回候选而不是硬报错。` }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_push_plugin',
    description: '把本机插件包（.tgz）推到已配对 Linux 设备并安装：base64 写过去 → 解包 → pnpm add → 补 bundles。',
    parameters: {
      peer: { type: 'string', required: true, description: '已配对设备 id' },
      file: { type: 'string', required: true, description: '本机 .tgz 路径' },
      profile: { type: 'string', description: '对端 profile 名，默认 web' },
    },
    output: textOut,
    async execute(args) {
      const out = await pushPlugin(args.peer, args.file, args.profile || 'web')
      return {
        text: [
          `已推送 ${out.name}@${out.version} → ${args.peer}`,
          `落点: ${out.reconstituted}（写入 ${out.written} 字节 base64）`,
          `安装 exit=${out.installExit}`,
          out.installOut || '',
        ].join('\n').trim(),
      }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_install_plugin',
    description: '在已配对设备上安装插件包：可推本机 .tgz（分块 16MB）或让对方装它自己的包；跨 Linux/Windows，装后对比版本，失败按保留的旧包回滚。',
    parameters: {
      peer: { type: 'string', required: true, description: '已配对设备 id' },
      sourceKind: { type: 'string', description: 'local（推本机包）或 remote（对端已有）', default: 'local' },
      path: { type: 'string', required: true, description: 'local: 本机 .tgz 路径；remote: 对端上的路径' },
      profile: { type: 'string', description: '对端 profile 名，默认 web' },
      restart: { type: 'boolean', description: '装完是否尝试重启对端 DSH（Windows 跳过）' },
      rollback: { type: 'boolean', description: '失败时回滚到旧版本（默认 true）' },
    },
    output: textOut,
    async execute(args) {
      const out = await installPlugin(args.peer, {
        source: { kind: args.sourceKind === 'remote' ? 'remote' : 'local', path: args.path },
        profile: args.profile || 'web',
        restart: Boolean(args.restart),
        rollback: args.rollback !== false,
      })
      return {
        text: [
          out.name + ' ' + (out.from || '(未装)') + ' → ' + out.installedVersion + '（' + out.status + '）',
          'profile=' + out.profile + ' transport=' + out.transport + (out.bytes ? ' bytes=' + out.bytes : ''),
          out.needsRestart ? '需要重启对端 DSH 才生效' : '版本未变，无需重启',
          out.rolledBack ? '已回滚到旧版本' : '',
          out.restart ? 'restart=' + out.restart : '',
        ].filter(Boolean).join('\n'),
      }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_network_status',
    description: '查看统一 fishnet 网络控制平面、设备身份、注册状态和网络 peer 缓存。',
    parameters: {},
    output: textOut,
    execute() {
      if (!networkRuntime) return Promise.resolve({ text: '统一网络模式未加载' })
      const st = networkRuntime.state()
      return Promise.resolve({ text: [
        `network=${st.networkId} enabled=${st.enabled ? 'on' : 'off'} configured=${st.configured ? 'yes' : 'no'}`,
        `device=${st.deviceId} enrolled=${st.enrolled ? 'yes' : 'no'}`,
        `controllerLastSuccess=${st.lastSuccessAt || '-'} error=${st.lastError || st.lastRefreshError || '-'}`,
        `cachedPeers=${st.peers.length} identityFile=${st.identity.file}`,
        ...st.peers.map((peer) => `- ${peer.name} (${peer.id}) version=${peer.version || '-'} caps=${peer.caps.join(',') || '-'} addresses=${peer.addresses.length}`),
      ].join('\n') })
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_network_join',
    description: '使用一次性加入码向 fishnet 控制平面申请加入统一网络。',
    parameters: {
      code: { type: 'string', required: true, description: '控制平面生成的一次性加入码' },
      name: { type: 'string', description: '本机在网络中的显示名' },
    },
    output: textOut,
    async execute(args) {
      if (!networkRuntime) throw new Error('统一网络模式未加载')
      const out = await networkRuntime.enroll({ code: args.code, name: args.name, capabilities: selfInfo().caps })
      return { text: `网络加入申请已发送\n${JSON.stringify({ deviceId: networkRuntime.identity.deviceId, result: out }, null, 2)}` }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_network_peers',
    description: '列出控制平面下发的统一网络设备。',
    parameters: {},
    output: textOut,
    execute() {
      if (!networkRuntime) return Promise.resolve({ text: '统一网络模式未加载' })
      const peers = networkRuntime.state().peers
      return Promise.resolve({ text: peers.length
        ? peers.map((peer) => `- ${peer.name} (${peer.id}) version=${peer.version || '-'} caps=${peer.caps.join(',') || '-'} addresses=${JSON.stringify(peer.addresses)}`).join('\n')
        : '控制平面尚未下发网络 peer（请先完成 network join，或检查 controller URL）' })
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_network_refresh',
    description: '从 fishnet 控制平面刷新网络 peer 缓存。',
    parameters: {},
    output: textOut,
    async execute() {
      if (!networkRuntime) return { text: '统一网络模式未加载' }
      const peers = await networkRuntime.refreshPeers()
      return { text: `已刷新 ${peers.length} 个网络 peer` }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_network_enroll_status',
    description: '查询待管理员批准的 fishnet 网络加入申请；批准后自动写入 peer 凭据。',
    parameters: {},
    output: textOut,
    async execute() {
      if (!networkRuntime) return { text: '统一网络模式未加载' }
      const result = await networkRuntime.enrollmentStatus()
      return { text: JSON.stringify(result, null, 2) }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_status',
    description: '本机 fishnet 状态：端口、版本、能力、已配对设备、审计开关。',
    parameters: {},
    output: textOut,
    execute() {
      const peers = registry.list()
      const paired = trust.list()
      const tz = localTimeZone()
      const onlineById = new Set(peers.filter((p) => p.ageMs <= Math.max(5000, Number(config.peerTimeoutMs) || 15000)).map((p) => p.id))
      const lines = [
        `本机 id=${id}`,
        `服务端口=${servicePort()} 发现端口=${config.discoveryPort} 版本=${VERSION()}`,
        `在线设备=${onlineById.size} 已配对=${paired.length} 审计=${config.auditLog ? 'on' : 'off'} 时区=${tz || '系统'}`,
        ...paired.map((p) => {
          let dirs = ''
          try { dirs = dirLedger ? dirLedger.summary(p.id) : '' } catch { dirs = '' }
          return `- ${p.name} (${p.id}) 角色=${p.role || 'admin'} 状态=${onlineById.has(p.id) ? '在线' : '离线'} 配对于 ${fmtAt(p.pairedAt)}${dirs ? `\n    目录: ${dirs}（fishnet_dirs 可查/登记）` : ''}`
        }),
      ]
      // 启动阶段有失败时把它摆到最上面：这才是"为什么连不上"的第一现场。
      const stages = bootStatus && typeof bootStatus === 'object' ? Object.entries(bootStatus) : []
      const bad = stages.filter(([, v]) => v && v.ok === false)
      if (bad.length > 0) {
        lines.unshift(`启动异常：${bad.map(([k, v]) => `${k}(${v.error})`).join('；')}`)
      }
      return Promise.resolve({ text: lines.join('\n') })
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_unpair',
    description: '解除与某台设备的配对（删除本地信任记录）。',
    parameters: { peer: { type: 'string', required: true, description: '要解除的设备 id' } },
    output: textOut,
    execute(args) {
      const rec = trust.get(args.peer)
      if (!rec) return Promise.resolve({ text: `没有与 ${args.peer} 的配对记录` })
      trust.remove(args.peer)
      audit.write({ dir: 'local', op: 'unpair', peer: args.peer })
      return Promise.resolve({ text: `已解除与 ${rec.name || args.peer} 的配对` })
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_audit',
    description: '查看最近的 fishnet 审计记录（进出调用逐条）。',
    parameters: { limit: { type: 'integer', description: '返回条数，默认 20' } },
    output: textOut,
    execute(args) {
      const rows = audit.tail(args.limit || 20)
      const text = rows.length === 0
        ? '暂无审计记录'
        : rows.map((r) => `${r.at} ${r.dir || ''} ${r.op || ''} ${r.peer ? `peer=${r.peer}` : ''} ${r.path || ''} ${r.cmd || ''} ${r.error ? `error=${r.error}` : ''}`.trim()).join('\n')
      return Promise.resolve({ text })
    },
  }))


  tools.register(defineTool({
    name: 'fishnet_versions',
    description: '查看本机与各对端的 fishnet 版本：对端读它自己 release 目录里的 manifest，报最新发布版本。',
    parameters: {},
    output: textOut,
    async execute() {
      const peers = [...(sshPeers?.list?.() || []), ...registry.list().map((p) => ({ id: p.id, transport: 'lan' }))]
      const v = await release.versions(peers)
      const lines = v.rows.map((r) => `${r.peer === 'local' ? '本机' : r.peer}\t${r.version}\t${r.transport || 'self'}${r.note ? `\t${r.note}` : ''}`)
      const st = v.state || {}
      lines.push('', `本机已装 ${v.local}${st.needsRestart ? `（已装 ${st.installed}，待重启生效）` : ''}`)
      return { text: lines.join('\n') }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_release_apply',
    description: '安全执行单设备 Fishnet 升级：读取发布清单、校验 sha256/签名、安装；可选重启并等待新版本生效。默认不降级、不重启。',
    parameters: {
      peer: { type: 'string', required: true, description: '发布端 peer id' },
      restart: { type: 'boolean', description: '安装后是否重启本机 DSH' },
      allowDowngrade: { type: 'boolean', description: '允许降级，默认 false' },
      rollbackOnHealthFailure: { type: 'boolean', description: '健康检查失败时记录回滚请求；默认 false（不自动安装旧包）' },
      healthTimeoutSec: { type: 'integer', description: '重启后等待版本健康检查的秒数，默认 60' },
    },
    output: textOut,
    async execute(args) {
      need(args.peer, 'fs')
      const result = await release.orchestrate(args.peer, {
        restart: Boolean(args.restart),
        allowDowngrade: Boolean(args.allowDowngrade),
        rollbackOnHealthFailure: Boolean(args.rollbackOnHealthFailure),
        healthTimeoutMs: Math.max(5, Number(args.healthTimeoutSec) || 60) * 1000,
      })
      return { text: [
        result.installed ? `已安装 ${result.latest}（sha256 ${result.sha256}）` : `未安装：${result.reason || '无需安装'}`,
        `restart=${result.restarted ? 'done' : 'not-requested'} health=${result.health}`,
        result.observedVersion ? `observed=${result.observedVersion}` : '',
      ].filter(Boolean).join('\n') }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_update',
    description: '从对端的 release 目录检查或安装新版本：check 只报告，apply 下载→校验 sha256/签名→装进本机 profile（不自动重启）。',
    parameters: {
      peer: { type: 'string', required: true, description: '发布端对端 id，如 srv' },
      mode: { type: 'string', enum: ['check', 'apply'], description: '默认 check' },
      allowDowngrade: { type: 'boolean', description: '允许装比本机旧的版本，默认 false' },
    },
    output: textOut,
    async execute(args) {
      need(args.peer, 'fs')
      if ((args.mode || 'check') === 'check') {
        const i = await release.check(args.peer)
        return {
          text: [
            `本机 ${i.local}  ⇄  ${args.peer} 最新 ${i.latest}`,
            `状态：${i.state}`,
            `签名：${i.signature}`,
            i.manifest?.changelog ? `变更：${String(i.manifest.changelog).slice(0, 500)}` : '',
          ].filter(Boolean).join('\n'),
        }
      }
      const r = await release.apply(args.peer, { allowDowngrade: !!args.allowDowngrade })
      return {
        text: [
          r.installed ? `已安装 ${r.latest}（sha256 ${r.sha256}）` : `未安装：${r.reason}`,
          r.installed ? '需要重启本机引擎才生效；重启会打断正在进行的回复。' : '',
        ].filter(Boolean).join('\n'),
      }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_fanout',
    description: '批量 fan-out：一条命令并发操作 N 台已配对设备并聚合结果。op=exec 在每台执行同一命令；op=ping 探活并回报版本。单台失败不影响整体。',
    parameters: {
      op: { type: 'string', enum: ['exec', 'ping'], description: '默认 exec' },
      peers: { type: 'string', description: '设备 id 或逗号分隔多个 id；省略=全部已配对设备' },
      cmd: { type: 'string', description: 'op=exec 必填：每台执行的命令行' },
      cwd: { type: 'string', description: '工作目录，相对对方沙箱根' },
      timeout: { type: 'integer', description: 'exec 超时秒数，默认 60，上限 900' },
      encoding: { type: 'string', enum: ['auto', 'utf8', 'gbk'], description: '输出编码，默认 auto' },
      concurrency: { type: 'integer', description: '并发上限 1-16，默认 4' },
    },
    output: textOut,
    async execute(args) {
      const peers = fanoutParsePeers(args.peers)
      const wall = { ms: 0 }
      if ((args.op || 'exec') === 'ping') {
        const t0 = Date.now()
        const r = await fanout.ping({ peers, timeoutMs: args.timeoutMs || (Number(args.timeout) ? Number(args.timeout) * 1000 : undefined), concurrency: args.concurrency })
        wall.ms = Date.now() - t0
        return { text: fanoutPingText(r, wall.ms) }
      }
      if (!args.cmd) throw new Error('op=exec 需要 cmd 参数（op=ping 则探活并回报版本）')
      const t0 = Date.now()
      const r = await fanout.exec({
        peers, cmd: args.cmd, cwd: args.cwd,
        timeout: args.timeout, encoding: args.encoding, concurrency: args.concurrency,
      })
      wall.ms = Date.now() - t0
      audit.write({ dir: 'out', op: 'fanout-exec', peer: r.total + ' 台', cmd: args.cmd, count: r.total })
      return { text: fanoutExecText(r, wall.ms) }
    },
  }))

  // ===== 网络自检：只读体检 + 中文报告（不改系统、不自动修复） =====
  tools.register(defineTool({
    name: 'fishnet_doctor',
    description: '网络自检：对 fishnet 本机环境做一轮只读体检（网卡/服务探活/UDP 广播自环/对端可达/时钟偏移/信任表/ZeroTier 控制器），输出中文体检报告与修复建议。不改任何系统配置。',
    parameters: {},
    output: textOut,
    async execute() {
      const report = await doctor.run()
      audit.write({ dir: 'local', op: 'doctor', fail: report.summary.fail, warn: report.summary.warn })
      return { text: formatDoctorText(report) }
    },
  }))

  // ===== 临时大厅（fishnet_lobby_*）：临时短码联机，散场即焚、磁盘零残留 =====

  // 大厅码大字号 ASCII 框：终端/聊天里一眼可见
  const lobbyBox = (code) => {
    const inner = ` 大厅码  ${code} `
    const bar = '━'.repeat(inner.length + 4)
    return ['┏' + bar + '┓', '┃  ' + inner + '  ┃', '┗' + bar + '┛'].join('\n')
  }
  const memberNames = (list) => (list || []).map((m) => m.name || m.id).join('、') || '暂无'

  tools.register(defineTool({
    name: 'fishnet_lobby_create',
    description: '创建临时大厅（临时、短码、散场即焚的受限联机）。返回 6 位大厅码；把码告诉朋友，他们输入即可加入。',
    parameters: {
      name: { type: 'string', description: '大厅名（可选，如「周五桌游夜」）' },
      ttlMin: { type: 'integer', description: '有效期分钟数，默认 240，范围 10–720' },
      scopes: { type: 'string', description: '逗号分隔的权限，只能含 status/http/stream，默认 status,http' },
    },
    output: textOut,
    async execute(args) {
      if (!lobbyCreate) throw new Error('大厅功能未启用（插件版本过旧）')
      const scopes = String(args.scopes || '').split(',').map((s) => s.trim()).filter(Boolean)
      const cur = await lobbyCreate({ name: args.name, ttlMin: args.ttlMin, scopes: scopes.length ? scopes : undefined })
      return {
        text: [
          lobbyBox(cur.code),
          `名称：${cur.name} · 有效期至 ${fmtAt(cur.expiresAt)}（${cur.ttlMin} 分钟）`,
          `权限：${(cur.scopes || []).join(',')}（exec/文件/Job 永不可用；散场即焚、磁盘零残留）`,
          `成员（${(cur.members || []).length}）：${memberNames(cur.members)}`,
          '把码告诉朋友，他们输入即可加入（同网段自动找主机；跨网段让对方手动填 host=IP:端口）。',
        ].join('\n'),
      }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_lobby_join',
    description: '用 6 位大厅码加入局域网临时大厅（临时凭证、散场即焚；跨网段可传 host=IP:端口 直连）。',
    parameters: {
      code: { type: 'string', required: true, description: '6 位大厅码' },
      host: { type: 'string', description: '可选：房主地址 IP:端口 或发现列表里的设备 id；缺省自动扫描同网段' },
    },
    output: textOut,
    async execute(args) {
      if (!lobbyJoin) throw new Error('大厅功能未启用（插件版本过旧）')
      const steps = []
      const r = await lobbyJoin({ code: args.code, host: args.host, onStep: (s) => steps.push(s) })
      const head = steps.map((s) => `· ${s}`).join('\n')
      if (!r.ok) return { text: [head, `✘ 加入失败：${r.error}`].filter(Boolean).join('\n') }
      return {
        text: [
          head,
          `■ 已加入「${r.name}」（主机 ${r.host}${r.addr ? ` @ ${r.addr}` : ''}）`,
          `权限：${(r.scopes || []).join(',')} · 有效期至 ${fmtAt(r.expiresAt)}`,
          `成员（${(r.members || []).length}）：${memberNames(r.members)}`,
        ].filter(Boolean).join('\n'),
      }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_lobby_status',
    description: '查看临时大厅状态：房主视角返回大厅码/有效期/成员表，加入方视角返回所在大厅信息。',
    parameters: {},
    output: textOut,
    async execute() {
      if (!lobbyStatus) throw new Error('大厅功能未启用（插件版本过旧）')
      const s = lobbyStatus()
      if (!s.ok) return { text: '当前不在任何大厅（既没开厅也没加入）。' }
      if (s.lobby) {
        const l = s.lobby
        return {
          text: [
            `【房主视角】「${l.name}」 大厅码 ${l.code}`,
            `有效期至 ${fmtAt(l.expiresAt)} · 权限 ${(l.scopes || []).join(',')}`,
            `成员（${(l.members || []).length}）：`,
            ...(l.members || []).map((m) => `- ${m.name || m.id}（${fmtAt(m.joinedAt)} 加入）`),
          ].join('\n'),
        }
      }
      const j = s.joined
      return {
        text: [
          `【成员视角】已加入「${j.name}」（主机 ${j.host}${j.addr ? ` @ ${j.addr}` : ''}）`,
          `权限 ${(j.scopes || []).join(',')} · 有效期至 ${fmtAt(j.expiresAt)}`,
          `成员（${(j.members || []).length}）：${memberNames(j.members)}`,
        ].join('\n'),
      }
    },
  }))

  tools.register(defineTool({
    name: 'fishnet_lobby_close',
    description: '散场：关闭本机临时大厅并通知所有成员；所有临时凭证即刻蒸发，磁盘零残留。',
    parameters: {},
    output: textOut,
    async execute() {
      if (!lobbyClose) throw new Error('大厅功能未启用（插件版本过旧）')
      const r = await lobbyClose()
      if (!r.ok) return { text: `散场失败：${r.error}` }
      return { text: `已散场，${r.notified} 名成员已收到通知；所有临时凭证即刻蒸发，磁盘零残留。` }
    },
  }))

  return {}
}
