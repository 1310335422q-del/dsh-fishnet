/**
 * 同步引擎：思考链的建立、增量推送、接管（handoff）。
 *
 * 不变式：任何时刻，一条链只有一个 writer；只有 writer 本机存在"可输入的会话"，
 * 另一侧只有只读镜像（<stateDir>/sync/mirror/<chainId>.json），因此不会出现两份模型思考。
 */
import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { DEFAULT_LEASE_MS, SyncError, ERR, PROTO, MAX_PUSH_EVENTS, titleOf, contentView } from './protocol.js'
import { splitTurns, hashChain, commonPrefix, isPrefix } from './turns.js'
import { claimable, nextLease } from './chain.js'
import { createFrameBus } from './frames.js'


/** 按条数 + 字节双上限切一块，避免把整条链塞进一个 POST。 */
function takeChunk(events, start, maxEvents = MAX_PUSH_EVENTS, maxBytes = 512 * 1024) {
  const out = []
  let bytes = 0
  for (let i = start; i < events.length && out.length < maxEvents; i += 1) {
    const size = JSON.stringify(events[i]).length
    if (out.length > 0 && bytes + size > maxBytes) break
    out.push(events[i])
    bytes += size
  }
  return out
}

export function createEngine({ ctx, config, logger, fishnet, chains, store, stateDir, metrics }) {
  const mirrorDir = path.join(stateDir, 'sync', 'mirror')
  fs.mkdirSync(mirrorDir, { recursive: true })
  const me = fishnet.id
  /** 变更广播：面板用 SSE 订阅它，聊天视图才能像 QQ 一样即时刷新。 */
  const bus = new EventEmitter()
  bus.setMaxListeners(32)
  /** 逐字帧总线：writer 的 assistant 文本按小段直传，reader 侧逐字回放（方案 B）。 */
  const frames = createFrameBus()
  /** 已经降级归档过的会话，避免每次推送都重复 archive。 */
  const demotedOnce = new Map()
  const emit = (chainId, kind, events) => bus.emit('change', { chainId, kind, events: Number(events) || 0, at: Date.now() })
  /** 宿主 session/event 观察器：每次 append 都会广播，比轮询快一个量级。 */
  const observed = { on: false, error: null, seen: [] }
  let scanTimer = null
  function scheduleScan(delay = 120) {
    if (scanTimer !== null) return
    scanTimer = setTimeout(() => {
      scanTimer = null
      scan().catch((err) => logger?.warn?.(`fishnet sync: 事件驱动的 scan 失败: ${err.message}`))
    }, delay)
    if (typeof scanTimer.unref === 'function') scanTimer.unref()
  }

  /** 能推的对端：在线 + 已配对 + 对端声明了 sync 能力（老版本没有这条路由，推过去只会 404）。 */
  const peersWithSync = () => fishnet.registry.list().filter((p) => !!fishnet.trust.get(p.id)
    && Array.isArray(p.caps) && p.caps.includes('sync'))

  // ---------- 镜像读写 ----------
  const mirrorPath = (chainId) => path.join(mirrorDir, chainId + '.json')
  function readMirror(chainId) {
    try {
      const raw = fs.readFileSync(mirrorPath(chainId), 'utf8')
      const snap = JSON.parse(raw)
      if (!snap || !Array.isArray(snap.events)) return null
      return snap
    } catch {
      return null
    }
  }
  function writeMirror(chainId, snap) {
    fs.mkdirSync(mirrorDir, { recursive: true })
    const file = mirrorPath(chainId)
    const tmp = file + '.' + process.pid + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(snap))
    fs.renameSync(tmp, file)
  }

  // ---------- 链的建立 ----------
  /** 把本机某个会话登记成一条思考链（writer = 我）。 */
  const maxSessionBytes = () => Number(config.syncMaxSessionBytes) || 0
  const tooLarge = (st) => {
    const limit = maxSessionBytes()
    return !!(limit > 0 && st && Number(st.sizeBytes) > limit)
  }
  async function adopt(sessionId) {
    if (tooLarge(await store.statSession(sessionId))) {
      throw new SyncError(ERR.BAD_REQUEST, `会话体积超过同步上限（${config.syncMaxSessionBytes} 字节），已跳过`)
    }
    const { header, cut, events } = await store.readSession(sessionId)
    const chainId = header?.syncChainId || 'chain-' + String(sessionId).replace(/^session-/, '')
    const snap = { version: 1, chainId, header, cut, events, updatedAt: Date.now() }
    writeMirror(chainId, snap)
    const rec = chains.patch(chainId, {
      chainId,
      title: titleOf(events, header) || sessionId,
      writer: me,
      leaseUntil: nextLease(Date.now(), config.syncLeaseMs || DEFAULT_LEASE_MS),
      ownerSessionId: sessionId,
      sentEvents: events.length,
      sentTurns: hashChain(events).length,
      header,
      cut,
      dev: { [me]: { events: events.length, at: Date.now() } },
    })
    logger?.info?.(`fishnet sync: 登记思考链 ${chainId}（writer=本机，${events.length} 事件）`)
    // 登记即全量推一次：对端此刻还没有这条链，必须拿到完整基线才能只收增量。
    await pushDelta(chainId, snap, {}).catch(() => {})
    emit(chainId, 'adopt', events.length)
    return rec
  }

  /** 新建一条同步会话并当场登记（writer = 本机）。 */
  async function startChain(title) {
    const wanted = typeof title === 'string' ? title.trim() : ''
    const { id } = await store.createSession({ title: wanted })
    // 标题要写成 session/title 事件：投影里的 title 单元只认事件，不认 header 字段。
    if (wanted !== '') {
      try {
        await store.appendEvents(id, [{ type: 'session/title', time: Date.now(), data: { title: wanted, messageSeqs: [], source: { kind: 'user' } } }])
      } catch (err) {
        logger?.warn?.(`fishnet sync: 写标题失败 ${id}: ${err.message}`)
      }
    }
    const rec = await adopt(id)
    // 用户给了名字就用它，别让面板里全是裸 session id。
    if (wanted !== '' && rec.title !== wanted) {
      chains.patch(rec.chainId, { title: wanted })
      rec.title = wanted
    }
    return { chainId: rec.chainId, sessionId: id, title: rec.title }
  }

  /**
   * 探测「用宿主 agents 服务建会话」需要的材料：服务形状 + 一个可用的 provider/model。
   * roost 的经验：不传 provider/model 时，第一轮会在 session/event 观察者里抛错，
   * 那个错误会冒泡成 dsh: fatal load failure 把宿主带崩，所以必须先拿到真实选择。
   */
  async function modelHint() {
    const out = { agents: null, create: null, selection: null, source: null, error: null }
    try {
      const agents = ctx.get ? ctx.get('agents') : null
      out.agents = agents ? Object.keys(agents).slice(0, 40) : null
      out.create = agents ? typeof agents.create : null
    } catch (err) {
      out.error = String((err && err.message) || err)
    }
    // 再探几个可能持有「默认模型」的服务：名字在不同版本里不一样，全都试一遍。
    out.services = {}
    for (const name of ['agentDefaultModel', 'models', 'modelRegistry', 'providers', 'agentModel']) {
      try {
        const svc = ctx.get ? ctx.get(name) : null
        if (!svc) continue
        const shape = {}
        for (const k of Object.keys(svc)) shape[k] = typeof svc[k]
        out.services[name] = shape
      } catch { /* 没有这个服务 */ }
    }
    try {
      const dm = ctx.get ? ctx.get('agentDefaultModel') : null
      if (dm) {
        let sel = null
        try { sel = await dm.currentSelection() } catch (err2) { sel = { error: String((err2 && err2.message) || err2) } }
        out.defaultModel = {
          selection: JSON.parse(JSON.stringify(sel ?? null)),
          config: JSON.parse(JSON.stringify(dm.config ?? null)),
          proto: Object.getOwnPropertyNames(Object.getPrototypeOf(dm)).filter((k) => k !== 'constructor'),
        }
      }
    } catch (err) {
      out.defaultModelError = String((err && err.message) || err)
    }
    const rows = await store.listSessions().catch(() => [])
    for (const r of rows.slice(0, 60)) {
      try {
        if (tooLarge(await store.statSession(r.id))) continue
        const snap = await store.readSession(r.id)
        const ev = (snap.events || []).filter((e) => e && e.type === 'model/selection').pop()
        if (ev && ev.data && ev.data.provider && ev.data.model) {
          out.selection = { provider: ev.data.provider, model: ev.data.model }
          out.source = r.id
          break
        }
      } catch { /* 单条坏会话跳过 */ }
    }
    return out
  }

  /** 列出本机同步工作区里还没登记的会话，供面板一键登记。 */
  async function candidates() {
    const rows = await store.listSessions().catch(() => [])
    const known = new Set(chains.list().map((c) => c.ownerSessionId).filter(Boolean))
    const root = path.resolve(store.syncRoot)
    return rows
      .filter((r) => r.cwd && path.resolve(r.cwd) === root && !known.has(r.id))
      .map((r) => ({ id: r.id, title: titleOf([], r.header) }))
  }

  // ---------- 增量扫描 + 推送 ----------
  let scanning = false
  async function scan() {
    if (scanning) return
    scanning = true
    const t0 = Date.now()
    metrics?.inc('scan.runs')
    try {
      for (const rec of chains.list()) {
        if (rec.writer !== me || !rec.ownerSessionId) continue
        // 便宜的变更探测：revision 没变、也没有落后的对端，就整轮跳过。
        // 不加这一层的话，每 3 秒都会把整份会话日志解压一遍再算 hash（手机上很贵）。
        const st = await store.statSession(rec.ownerSessionId)
        if (tooLarge(st)) {
          const msg = `会话体积 ${st.sizeBytes} 字节超过同步上限 ${config.syncMaxSessionBytes}，跳过同步`
          if (rec.lastError !== msg) {
            chains.patch(rec.chainId, { lastError: msg })
            logger?.warn?.(`fishnet sync: ${msg}`)
          }
          continue
        }
        const devNow = rec.dev || {}
        const pending = peersWithSync().some((p) => (Number(devNow[p.id]?.events) || 0) < (Number(rec.sentEvents) || 0))
        if (st && rec.statRevision && st.revision === rec.statRevision && !pending) {
          metrics?.inc('scan.skipped')
          continue
        }
        let snap = readMirror(rec.chainId)
        let events
        let header
        let cut = 0
        try {
          const read = await store.readSession(rec.ownerSessionId)
          events = read.events
          header = read.header
          cut = read.cut
        } catch (err) {
          chains.patch(rec.chainId, { orphanAt: Date.now(), lastError: err.message })
          continue
        }
        const peersNow = peersWithSync()
        const dev = rec.dev || {}
        const behind = peersNow.some((p) => (Number(dev[p.id]?.events) || 0) < events.length)
        // 判断“要不要动”不能只看本机镜像：镜像是本地缓存，写过就不再变，会漏掉没推成功的增量。
        const grew = !snap || events.length > snap.events.length || behind
        if (!grew) continue
        snap = { version: 1, chainId: rec.chainId, header, cut, events, updatedAt: Date.now() }
        writeMirror(rec.chainId, snap)
        const turns = hashChain(events)
        const named = titleOf(events, header)
        chains.patch(rec.chainId, {
          title: named || rec.title,
          header,
          cut,
          leaseUntil: nextLease(Date.now(), config.syncLeaseMs || DEFAULT_LEASE_MS),
          dev: { ...dev, [me]: { events: events.length, at: Date.now() } },
          statRevision: st ? st.revision : rec.statRevision,
        })
        if (peersNow.length === 0) {
          chains.patch(rec.chainId, { lastError: '没有在线的 sync 对端，稍后重试' })
          continue
        }
        const pushT0 = Date.now()
        const out = await pushDelta(rec.chainId, snap, dev)
        metrics?.observe('push.ms', Date.now() - pushT0)
        metrics?.inc('push.rounds')
        const trace = out.map((r) => (r && r.error ? 'err:' + r.error : 's' + r.status)).join(',') || 'no-peer'
        // 204 是 pushDelta 内部的「已追平、没发空包」标记，不是失败。
        const ok = (r) => !!r && (r.status === 200 || r.status === 204) && !r.error
        const bad = out.filter((r) => !ok(r))
        const devPatch = { ...dev }
        for (const r of out) {
          if (ok(r)) devPatch[r.peer] = { events: r.accepted, at: Date.now() }
        }
        if (bad.length === 0) {
          // 只有真的推成功才把“已推到哪里”往前挪；失败就留着，下一轮接着重试。
          const floor = Math.min(...out.map((r) => Number(r?.accepted) || 0))
          chains.patch(rec.chainId, {
            sentEvents: Number.isFinite(floor) ? floor : events.length,
            sentTurns: turns.length,
            lastPush: trace,
            lastError: null,
            dev: devPatch,
          })
          emit(rec.chainId, 'grow', events.length)
        } else {
          const why = bad.map((b) => b.error || ('HTTP ' + b.status + (b.body && b.body.error ? ' ' + b.body.error : ''))).join('; ')
          chains.patch(rec.chainId, { lastPush: trace, lastError: 'push failed: ' + why, dev: devPatch })
          logger?.warn?.(`fishnet sync: 推送 ${rec.chainId} 失败: ${why}`)
        }
      }
    } catch (err) {
      logger?.warn?.(`fishnet sync: 扫描失败: ${err.message}`)
    } finally {
      scanning = false
      metrics?.observe('scan.ms', Date.now() - t0)
    }
  }

  /**
   * 手动触发一次推送：跑一轮 scan，再把每条链此刻的推送状态摊平返回。
   * 面板/脚本用它做「现在就推」和「为什么没推上去」的确定性入口。
   */
  async function pushNow() {
    await scan()
    const peers = peersWithSync().map((p) => ({ id: p.id, name: p.name, host: p.host, port: p.port }))
    return {
      peers,
      results: chains.list().map((r) => {
        const dev = r.dev || {}
        return {
          chainId: r.chainId,
          title: r.title,
          mine: r.writer === me,
          events: (readMirror(r.chainId)?.events || []).length,
          peers: Object.keys(dev)
            .filter((k) => k !== me)
            .map((k) => ({ id: k, events: Number(dev[k]?.events) || 0 })),
          lastPush: r.lastPush || null,
          lastError: r.lastError || null,
        }
      }),
    }
  }

  /**
   * 全量重推：把这条链对所有对端的进度清零，再从 0 推一遍。
   * 用于「对端镜像被删/被改坏，增量前缀对不上」的修复场景。
   */
  async function repush(chainId) {
    const rec = chains.get(chainId)
    if (!rec) throw new SyncError(ERR.BAD_REQUEST, `没有这条链：${chainId}`)
    const snap = readMirror(chainId)
    if (!snap || !Array.isArray(snap.events) || snap.events.length === 0) {
      throw new SyncError(ERR.NO_CHAIN, '镜像为空，先跑一轮 scan 再重推')
    }
    chains.patch(chainId, { dev: {}, sentEvents: 0, sentTurns: 0, lastError: null })
    const out = await pushDelta(chainId, snap, {})
    const bad = out.filter((r) => !!r && (r.status !== 200 && r.status !== 204 || r.error))
    const detail = bad
      .map((r) => `${String(r.peer || 'peer').slice(0, 8)}:${r.status}${r.error ? ' ' + r.error : ''}${r.body && r.body.error ? ' ' + r.body.error : ''}`)
      .join('; ')
    chains.patch(chainId, {
      lastPush: out.length === 0 ? 'nopeer' : bad.length === 0 ? 's200' : `s${bad[0].status}`,
      lastError: out.length === 0 ? '没有在线的 sync 对端，稍后重试' : bad.length === 0 ? null : detail || null,
    })
    return {
      ok: out.length > 0 && bad.length === 0,
      chainId,
      pushed: snap.events.length,
      peers: out.map((r) => ({ id: r.peer, status: r.status, error: r.error || (r.body && r.body.error) || null })),
    }
  }

  /**
   * 把增量推给所有配对且声明 sync 能力的对端。
   * from 是"对端已有的最后一条事件下标 + 1"，接收端会再做前缀校验，重复也无害。
   */
  async function pushDelta(chainId, snap, dev) {
    if (!snap || !Array.isArray(snap.events)) return []
    const peers = peersWithSync()
    const out = []
    const serial = process.env.FISHNET_PUSH_SERIAL === '1'
    const post = (peer, events, start) => {
      const body = {
        proto: PROTO,
        chainId,
        header: snap.header,
        cut: snap.cut,
        from: start,
        events,
        turns: chainHash(),
        deviceId: me,
      }
      return fishnet.httpJson(fishnet.peerUrl(peer.id, '/fishnet/sync/push'), body, fishnet.signHeaders(peer.id, JSON.stringify(body)), 20000)
    }
    // 整链 hash 对同一份快照是常量：原来在 post() 里按 peer × 分片重复计算，
    // 1000 条事件的链推 3 台设备要算 3 次以上，纯浪费。
    let turnsHash = null
    const chainHash = () => {
      if (turnsHash === null) turnsHash = hashChain(snap.events)
      return turnsHash
    }

    const worker = async (peer) => {
      if (!fishnet.trust.get(peer.id)) return
      // 每台对端记自己的进度：多端时不能拿一个全局 sentEvents 当所有人的位置。
      // 没有记录（第一次推、或老版本对端）就先 pull 一次，问清它到底有几条再决定从哪推。
      let start = Number(dev?.[peer.id]?.events)
      if (!Number.isFinite(start)) {
        start = 0
        try {
          const payload = { proto: PROTO, chainId }
          const pulled = await fishnet.httpJson(fishnet.peerUrl(peer.id, '/fishnet/sync/pull'), payload, fishnet.signHeaders(peer.id, JSON.stringify(payload)), 20000)
          if (pulled.status === 200) {
            const body = safeJson(pulled.text)
            if (body && Array.isArray(body.events)) start = body.events.length
          }
        } catch (e) {
          start = 0
        }
      }
      let accepted = start
      if (start >= snap.events.length) {
        // 已经追平：不发空包，避免每轮扫描都白跑一次 HTTP。
        out.push({ peer: peer.id, status: 204, accepted: start })
        return
      }
      // 分片推送：一次 POST 最多 MAX_PUSH_EVENTS 条 / 512KB，长会话也能推完。
      let failed = null
      while (start < snap.events.length) {
        const chunk = takeChunk(snap.events, start)
        try {
          const r = await post(peer, chunk, start)
          const err = safeJson(r.text)
          if (r.status === 200) {
            accepted = start + chunk.length
            start = accepted
            continue
          }
          if (r.status === 409 && err && err.code === ERR.MIRROR_LOSSY) {
            let known = -1
            try {
              const payload = { proto: PROTO, chainId }
              const pulled = await fishnet.httpJson(fishnet.peerUrl(peer.id, '/fishnet/sync/pull'), payload, fishnet.signHeaders(peer.id, JSON.stringify(payload)), 20000)
              if (pulled.status === 200) {
                const body = safeJson(pulled.text)
                if (body && Array.isArray(body.events)) known = body.events.length
              }
            } catch (e) {
              known = -1
            }
            if (known >= 0 && known < snap.events.length) { start = known; continue }
            if (start > 0) { start = 0; continue }
          }
          failed = { status: r.status, body: err, accepted }
        } catch (err) {
          failed = { error: err.message, accepted }
        }
        break
      }
      if (!failed) out.push({ peer: peer.id, status: 200, accepted })
      else out.push({ peer: peer.id, ...failed })
    }

    // 多台对端并行推：串行时总耗时是各台之和，一台手机慢就拖住另一台。
    // 单台情况下行为与原来一致（FISHNET_PUSH_SERIAL=1 可强制串行回退）。
    if (serial) {
      for (const peer of peers) await worker(peer)
    } else {
      const settled = await Promise.allSettled(peers.map((peer) => worker(peer)))
      for (const r of settled) {
        if (r.status === 'rejected') out.push({ peer: '?', error: r.reason?.message || String(r.reason) })
      }
    }
    return out
  }

  // ---------- 接收 ----------
  /** 处理对端 push：保留全量镜像；如果我在写且对方也在写，拒收（单写者不变式）。 */
  async function acceptPush(fromDevice, body) {
    if (Number(body?.proto) !== PROTO) throw new SyncError(ERR.PROTO, '协议版本不一致', 409)
    const chainId = String(body?.chainId || '')
    if (!chainId) throw new SyncError(ERR.BAD_REQUEST, 'chainId 缺失')
    const rec = chains.get(chainId)
    if (rec && rec.writer && rec.writer !== fromDevice && rec.writer === me) {
      // 我在执笔，对方也在写 —— 说明租约没生效或对方强制写。拒绝，并让对端走接管流程。
      throw new SyncError(ERR.NOT_WRITER, '本机正在执笔该链，拒绝远端写入', 409)
    }
    const local = readMirror(chainId)
    const incoming = Array.isArray(body?.events) ? body.events : []
    const known = local?.events ? local.events.length : 0
    const from = Math.max(0, Number(body?.from) || 0)
    // from=0 且发送方就是这条链的执笔人时，它的日志是唯一权威版本：
    // 本地镜像只是派生副本，历史对不上就直接覆盖（否则一次早期试验留下的旧镜像
    // 会让这条链永远推不上去，只能人工去对端删文件）。
    const authoritative = from === 0 && (!rec || !rec.writer || rec.writer === fromDevice)
    let merged
    if (from === 0) {
      const head = local?.events || []
      if (head.length > 0 && !authoritative) {
        // 对方不是执笔人却要全量覆盖：只接受「我们是它的前缀」的情况。
        if (incoming.length < head.length || !isPrefix(hashChain(head), hashChain(incoming))) {
          throw new SyncError(ERR.MIRROR_LOSSY, `全量推送与本地镜像不兼容（本地 ${head.length}，对端 ${incoming.length}）`, 409)
        }
      } else if (head.length > 0 && authoritative) {
        logger?.warn?.(`fishnet sync: 覆盖分叉镜像 ${chainId}（本地 ${head.length} → 权威 ${incoming.length}）`)
      }
      merged = incoming
    } else if (from < known) {
      // 只允许"从已知位置往后追加"：from 落后于本地长度，说明对端要改写历史 —— 拒绝。
      throw new SyncError(ERR.BAD_REQUEST, `push from=${from} 落后于本地 ${known}（拒绝改写历史）`, 409)
    } else if (from > known) {
      // 幂等：from 超前（对端已含我们没见过的部分）说明本地丢了数据，要求全量 pull。
      throw new SyncError(ERR.MIRROR_LOSSY, `push from=${from} 超前于本地 ${known}（需要重新拉全量）`, 409)
    } else {
      merged = (local?.events || []).concat(incoming)
    }
    const snap = { version: 1, chainId, header: body.header || local?.header, cut: Number(body?.cut) || 0, events: merged, updatedAt: Date.now() }
    // 前缀自检：增量追加必须保持旧链为前缀（防御性）。全量重发已在上面的分叉判定里处理过。
    if (from !== 0 && local?.events?.length) {
      const a = hashChain(local.events)
      const b = hashChain(merged)
      if (!isPrefix(a, b)) throw new SyncError(ERR.BAD_REQUEST, '镜像前缀不一致，拒绝写入', 409)
    }
    writeMirror(chainId, snap)
    emit(chainId, 'recv', merged.length)
    chains.patch(chainId, {
      chainId,
      title: titleOf(merged, snap.header) || rec?.title || chainId,
      writer: fromDevice,
      leaseUntil: nextLease(Date.now(), config.syncLeaseMs || DEFAULT_LEASE_MS),
      header: snap.header,
      cut: snap.cut,
      dev: { ...(rec?.dev || {}), [fromDevice]: { events: merged.length, at: Date.now() } },
    })
    // 我是 reader：本地不能留可输入的会话，防止两边都跑模型
    if (rec?.ownerSessionId && demotedOnce.get(chainId) !== rec.ownerSessionId) {
      demotedOnce.set(chainId, rec.ownerSessionId)
      await demote(rec.ownerSessionId)
    }
    return { ok: true, events: merged.length, turns: hashChain(merged).length }
  }

  /** 降级：把本机那条会话归档隐藏，用户点不到、也就发不出去。 */
  async function demote(sessionId) {
    const ok = await store.archive(sessionId)
    if (ok) logger?.info?.(`fishnet sync: 已归档本机会话 ${sessionId}（转为只读镜像）`)
    return ok
  }

  // ---------- 接管 ----------
  /**
   * 接管一条链：先从对端拉全量 → 本地建会话 → 归档对端无法控制（由对端收到 claim 后自行降级）。
   * 返回新会话 id。
   */
  async function takeover(peerId, chainId, opts = {}) {
    const rec = chains.get(chainId)
    if (rec && rec.writer && rec.writer !== me && !claimable(rec, Date.now()) && !opts.force) {
      throw new SyncError(ERR.BUSY, '对方仍在执笔（租约未过期）。确认对方已停手的话，再点一次「强制接管」', 409)
    }
    // 1) 拉全量
    const body = { proto: PROTO, chainId, deviceId: me }
    const r = await fishnet.httpJson(fishnet.peerUrl(peerId, '/fishnet/sync/pull'), body, fishnet.signHeaders(peerId, JSON.stringify(body)), 60000)
    if (r.status !== 200) throw new SyncError(ERR.NO_CHAIN, `拉取失败: ${r.status} ${String(r.text).slice(0, 160)}`, 502)
    const remote = safeJson(r.text)
    if (!remote || !Array.isArray(remote.events)) throw new SyncError(ERR.NO_CHAIN, '对端没有这条链的数据', 502)
    // 2) 建本地会话
    const local = await store.createFromMirror({ header: remote.header, cut: remote.cut || 0, events: remote.events })
    writeMirror(chainId, { version: 1, chainId, header: remote.header, cut: remote.cut || 0, events: remote.events, updatedAt: Date.now() })
    // 3) 通知对端降级
    try {
      const claimBody = { proto: PROTO, chainId, deviceId: me, ttl: config.syncLeaseMs || DEFAULT_LEASE_MS }
      await fishnet.httpJson(fishnet.peerUrl(peerId, '/fishnet/sync/claim'), claimBody, fishnet.signHeaders(peerId, JSON.stringify(claimBody)), 15000)
    } catch (err) {
      logger?.warn?.(`fishnet sync: 接管通告失败（对端可能离线）: ${err.message}`)
    }
    chains.patch(chainId, {
      chainId,
      title: titleOf(remote.events, remote.header),
      writer: me,
      leaseUntil: nextLease(Date.now(), config.syncLeaseMs || DEFAULT_LEASE_MS),
      ownerSessionId: local.id,
      sentEvents: remote.events.length,
      sentTurns: hashChain(remote.events).length,
      header: remote.header,
      cut: remote.cut || 0,
      dev: { ...(rec?.dev || {}), [me]: { events: remote.events.length, at: Date.now() } },
    })
    logger?.info?.(`fishnet sync: 接管 ${chainId} → 本地会话 ${local.id}`)
    emit(chainId, 'takeover', remote.events.length)
    return { chainId, sessionId: local.id, events: remote.events.length }
  }

  /** 对端 claim：对方接管，我降级。 */
  async function acceptClaim(fromDevice, body) {
    const chainId = String(body?.chainId || '')
    const rec = chains.get(chainId)
    if (!rec) throw new SyncError(ERR.NO_CHAIN, '没有这条链', 404)
    const ttl = Number(body?.ttl) || config.syncLeaseMs || DEFAULT_LEASE_MS
    chains.patch(chainId, { writer: fromDevice, leaseUntil: Date.now() + ttl, ownerSessionId: rec.ownerSessionId })
    if (rec.ownerSessionId) await demote(rec.ownerSessionId)
    emit(chainId, 'handoff', 0)
    return { ok: true, chainId, writer: fromDevice }
  }

  /** 对外提供：链摘要（给对端 hello 与面板）。 */
  function summary() {
    return chains.list().map((c) => {
      const snap = readMirror(c.chainId)
      return {
        chainId: c.chainId,
        title: c.title || '未命名',
        writer: c.writer || '',
        mine: c.writer === me,
        events: snap?.events?.length || 0,
        turns: snap ? hashChain(snap.events).length : 0,
        updatedAt: c.updatedAt || 0,
        ownerSessionId: c.ownerSessionId || null,
        leaseUntil: c.leaseUntil || 0,
      }
    })
  }

  /** 面板用：某条链的内容视图（只读渲染源，裁掉工具大参数）。 */
  // 丢弃一条链：账本删掉、镜像文件删掉（会话本身不动，避免误删用户的对话）。
  function drop(chainId) {
    const rec = chains.get(chainId)
    if (!rec) throw new SyncError(ERR.NO_CHAIN, '没有这条思考链', 404)
    chains.remove(chainId)
    try { fs.rmSync(mirrorPath(chainId), { force: true }) } catch { /* ignore */ }
    return { chainId }
  }

  function preview(chainId, limit = 80) {
    const snap = readMirror(chainId)
    if (!snap) return null
    const events = contentView(snap.events.slice(-limit))
    return { chainId, title: titleOf(snap.events, snap.header), total: snap.events.length, events }
  }

  // ---------- 方案 B：逐字帧转发 ----------
  // 每个 chain 只保留一个待发缓冲，120ms 合流一次，避免每个 token 都打一次 HTTP。
  const relayPending = new Map()
  const relayTimers = new Map()

  async function relayFrame(chainId, frame) {
    const body = { chainId, frame }
    for (const peer of peersWithSync()) {
      try {
        await fishnet.httpJson(fishnet.peerUrl(peer.id, '/fishnet/sync/frames'), body, fishnet.signHeaders(peer.id, JSON.stringify(body)), 8000)
      } catch (err) {
        logger?.warn?.(`fishnet sync: 帧转发失败 ${String(peer.id).slice(0, 8)}: ${err.message}`)
      }
    }
  }

  function flushRelay(chainId, kind) {
    const cur = relayPending.get(chainId)
    relayPending.delete(chainId)
    const timer = relayTimers.get(chainId)
    if (timer !== undefined) {
      clearTimeout(timer)
      relayTimers.delete(chainId)
    }
    if (kind === 'end') {
      if (cur && cur.attemptId) void relayFrame(chainId, { kind: 'end', attemptId: cur.attemptId })
      return
    }
    if (!cur || !cur.attemptId || cur.text === '') return
    void relayFrame(chainId, { kind: 'chunk', attemptId: cur.attemptId, text: cur.text })
  }

  function queueRelay(chainId, attemptId, text) {
    const cur = relayPending.get(chainId)
    if (cur && cur.attemptId === attemptId) {
      cur.text += text
    } else {
      relayPending.set(chainId, { attemptId, text })
    }
    if (relayTimers.has(chainId)) return
    const timer = setTimeout(() => flushRelay(chainId, 'chunk'), 120)
    if (typeof timer.unref === 'function') timer.unref()
    relayTimers.set(chainId, timer)
  }

  /** writer 本机的面板调用：校验执笔权 → 本机广播 → 合流转发给对端。 */
  function publishFrame(chainId, frame) {
    const rec = chains.get(chainId)
    if (!rec) throw new SyncError(ERR.NO_CHAIN, `没有这条链: ${chainId}`, 404)
    if (rec.writer !== me) throw new SyncError(ERR.NOT_WRITER, '本机不是这条链的执笔人，不能推帧', 409)
    const kind = frame && frame.kind
    const attemptId = String((frame && frame.attemptId) || '')
    const row = frames.publish(chainId, { kind, attemptId, text: frame && frame.text })
    if (!row) return null
    if (kind === 'start') {
      relayPending.set(chainId, { attemptId, text: '' })
      void relayFrame(chainId, { kind: 'start', attemptId })
    } else if (kind === 'chunk') {
      queueRelay(chainId, attemptId, String((frame && frame.text) || ''))
    } else if (kind === 'end') {
      flushRelay(chainId, 'end')
    }
    return row
  }

  /** 对端推来的帧：只有该链的执笔人才能推。 */
  function acceptFrame(peerId, chainId, frame) {
    const rec = chains.get(chainId)
    if (!rec) throw new SyncError(ERR.NO_CHAIN, `没有这条链: ${chainId}`, 404)
    if (rec.writer !== peerId) throw new SyncError(ERR.NOT_WRITER, '对端不是这条链的执笔人，拒绝推帧', 409)
    return frames.publish(chainId, frame)
  }

  /**
   * 往本机执笔的链里补一段对话（用于验证“同步对话在工作区里可见”）。
   * 只写本机会话日志；镜像与推送交给下一轮 scan，避免两条写入路径打架。
   */
  /** 改会话标题：追加一条 session/title（source.kind=user，messageSeqs 必须为空）。 */
  async function rename(sessionId, title) {
    const wanted = typeof title === 'string' ? title.trim() : ''
    if (!sessionId || wanted === '') throw new SyncError(ERR.BAD_REQUEST, '需要 sessionId 和 title', 400)
    const rec = chains.list().find((r) => r.ownerSessionId === sessionId)
    const events = [{ type: 'session/title', time: Date.now(), data: { title: wanted, messageSeqs: [], source: { kind: 'user' } } }]
    const live = await store.appendLive(sessionId, events)
    if (!live) {
      await store.appendEvents(sessionId, events)
      await store.refresh(sessionId)
    }
    if (rec) chains.patch(rec.chainId, { title: wanted })
    return { sessionId, title: wanted }
  }


  /** 当前默认模型：优先 agentDefaultModel，其次最近一条 model/selection 事件，最后保守默认。 */
  async function currentModel() {
    try {
      const dm = ctx.get ? ctx.get('agentDefaultModel') : null
      if (dm && typeof dm.currentSelection === 'function') {
        const sel = await dm.currentSelection()
        if (sel && sel.provider && sel.model) return { provider: String(sel.provider), model: String(sel.model) }
      }
    } catch { /* 探测失败就往下退 */ }
    try {
      const rows = await store.listSessions()
      for (const r of rows.slice(0, 40)) {
        const snap = await store.readSession(r.id).catch(() => null)
        const ev = (snap?.events || []).filter((e) => e && e.type === 'model/selection').pop()
        if (ev?.data?.provider && ev?.data?.model) return { provider: String(ev.data.provider), model: String(ev.data.model) }
      }
    } catch { /* 探测失败就往下退 */ }
    return { provider: 'deepseek-account', model: 'deepseek-flash' }
  }

  async function seed(chainId, turns) {
    const rec = chains.get(chainId)
    if (!rec) throw new SyncError(ERR.NO_CHAIN, '没有这条思考链', 404)
    if (rec.writer !== me) throw new SyncError(ERR.NOT_WRITER, '本机不是这条链的执笔人，不能写内容', 409)
    if (!rec.ownerSessionId) throw new SyncError(ERR.NO_CHAIN, '这条链在本机没有对应会话', 409)
    const sel = await currentModel()
    const list = Array.isArray(turns) ? turns : []
    const events = []
    // 轮次号必须续着日志里已有的最大值，否则读路径会判 “turn/start does not open the expected turn”。
    let index = 0
    try {
      const prev = await store.readSession(rec.ownerSessionId)
      index = (prev.events || []).reduce((max, ev) => Math.max(max, Number(ev?.data?.turn) || 0), 0)
    } catch {
      index = 0
    }
    const msgId = () => 'seed-' + Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6)
    // 真实会话必须按 turn/start → step/start → 消息 → step/end → turn/end 成对出现，
    // 否则读路径会判 “assistant/message does not match an open turn and step”。
    for (const turn of list) {
      const hasUser = !!(turn && typeof turn.user === 'string' && turn.user !== '')
      const hasReply = !!(turn && typeof turn.assistant === 'string' && turn.assistant !== '')
      if (!hasUser && !hasReply) continue
      index += 1
      const now = Date.now()
      events.push({ type: 'turn/start', time: now, data: { turn: index } })
      events.push({ type: 'step/start', time: now + 1, data: { turn: index, step: 1 } })
      if (hasUser) {
        events.push({
          type: 'user/message',
          time: now + 2,
          data: { content: [{ type: 'text', text: turn.user }], source: { kind: 'user-approval' }, role: 'user', id: msgId() },
          surfaceOp: 'append',
        })
      }
      if (hasReply) {
        events.push({
          type: 'assistant/message',
          time: now + 3,
          data: {
            turn: index,
            step: 1,
            stream: [],
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: turn.assistant }],
              id: msgId(),
              source: { kind: 'model', provider: sel.provider, model: sel.model, replayState: { stream: [] } },
            },
          },
          surfaceOp: 'append',
        })
      }
      events.push({ type: 'step/end', time: now + 4, data: { turn: index, step: 1 } })
      events.push({ type: 'turn/end', time: now + 5, data: { turn: index, reason: { kind: 'completed' } } })
    }
    if (events.length === 0) return { added: 0 }
    // 宿主活会话必须走 Session.append（commit → 投影 + session/event 广播）；
    // 直接写持久层会让内存日志与磁盘分叉。
    const liveEvents = events.map(({ seq, ...rest }) => rest)
    const liveCount = await store.appendLive(rec.ownerSessionId, liveEvents)
    if (typeof liveCount === 'number' && liveCount > 0) {
      scheduleScan(0)
      return { added: liveCount, chainId, sessionId: rec.ownerSessionId, live: true }
    }
    await store.appendEvents(rec.ownerSessionId, events)
    return { added: events.length, chainId, sessionId: rec.ownerSessionId }
  }

  /**
   * 订阅宿主的 `session/event`：每条事件（用户消息、assistant 整条、工具调用/结果）都会走
   * dsh-session 的 commit() → invokeContainedSessionObservers('session/event', …)。
   * 只在“这条会话是我执笔的链”时才触发一次防抖 scan，其它会话只记账不做事。
   */
  function observe() {
    if (observed.on) return observed
    try {
      ctx.on('session/event', (session, event) => {
        const id = session && session.id
        if (!id) return
        observed.seen.push({ id, type: event && event.type, at: Date.now() })
        if (observed.seen.length > 80) observed.seen.shift()
        const rec = chains.list().find((r) => r.ownerSessionId === id)
        if (!rec || rec.writer !== me) return
        metrics?.inc('event.triggered')
        scheduleScan()
      })
      observed.on = true
    } catch (err) {
      observed.error = String((err && err.message) || err)
    }
    return observed
  }

  function probe() {
    return { on: observed.on, error: observed.error, count: observed.seen.length, seen: observed.seen.slice(-30) }
  }

  async function reproject(chainId) {
    const rec = chains.get(chainId)
    if (!rec) throw new SyncError(ERR.NO_CHAIN, '链不存在', 404)
    const snap = await store.readSession(rec.ownerSessionId)
    const out = { id: rec.ownerSessionId, events: snap.events.length, cut: snap.cut }
    try {
      const cache = ctx.get('sessionProjectionCache')
      out.hasCache = !!cache && typeof cache.coldSnapshot === 'function'
      const opened = out.hasCache ? cache.coldSnapshot(snap.header, snap.cut, snap.events) : null
      out.kind = opened === null ? 'null' : typeof opened
      if (opened && typeof opened === 'object') {
        out.keys = Object.keys(opened)
        const rows = opened.rows || opened
        if (rows && typeof rows === 'object') {
          out.rowKeys = Object.keys(rows)
        }
      }
    } catch (err) {
      out.error = String((err && err.stack) || err)
    }
    return out
  }

  return {
    me,
    rename,
    modelHint,
    drop, adopt, startChain, candidates, scan, pushNow, repush, acceptPush, takeover, acceptClaim, summary, preview, seed, reproject,
    observe, scheduleScan, probe,
    onChange: (fn) => { bus.on('change', fn); return () => bus.off('change', fn) },
    frames, publishFrame, acceptFrame,
    frameView: (chainId) => frames.view(chainId),
    readMirror, writeMirror, chainList: () => chains.list(), store,
  }
}

function safeJson(text) {
  try { return JSON.parse(text) } catch { return null }
}
