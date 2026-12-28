/**
 * DSH 会话适配层。
 *
 * 这层只做四件事，全部走官方服务，不碰文件格式：
 *   - 读：sessionPersistence.open(id,'read').read()
 *   - 写：open(id,'write').append(events) + flush()
 *   - 新建：sessionPersistence.create(header)（接管时用）
 *   - 让 UI 看见：sessionProjectionCache.coldSnapshot(...) + workspace.attachSession(id)
 *
 * 之所以不自己写 jsonl：会话目录布局与校验规则属于 DSH 内部契约（storage-contract），
 * 自己拼容易在升级后静默坏掉。
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export function createSessionStore(ctx, { syncRoot, logger }) {
  const get = (name) => {
    try { return ctx.get ? ctx.get(name) : null } catch { return null }
  }
  const persistence = () => {
    const svc = get('sessionPersistence')
    if (!svc) throw new Error('sessionPersistence 服务不可用')
    return svc
  }
  const workspaces = () => get('workspaceRegistry') || null
  const projections = () => get('sessionProjectionCache') || null
  // 宿主自己的活会话表：走它建的会话才有 projection / session/event / 侧栏可见。
  const liveSessions = () => get('sessions') || null
  // 宿主 sessions.create 需要在 persistence 里已有日志文件；它把 enter/announce 丢进 ctx.effect，
  // 时序不稳（flush 报 not live、随后 open 报 not found）。默认走持久层建会话 + 手工刷投影，
  // 这条路已经稳定；留开关给以后接 agents.resume 的接管路径。
  const USE_LIVE_CREATE = false

  async function ensureWorkspace() {
    const reg = workspaces()
    if (!reg) throw new Error('workspaceRegistry 服务不可用')
    fs.mkdirSync(syncRoot, { recursive: true })
    const found = await reg.resolveByPath(syncRoot)
    if (found) return found
    return reg.create(syncRoot, '同步工作区')
  }

  /**
   * 便宜的变更探测：只读元数据（revision/eventCount/sizeBytes），不解压日志。
   * scan 每 3 秒跑一轮，靠它跳过"什么都没变"的链，避免在手机上反复解压整份会话。
   */
  async function statSession(id) {
    try {
      const st = await persistence().stat(id)
      if (!st) return null
      return { revision: JSON.stringify(st.revision ?? null), eventCount: st.eventCount ?? null, sizeBytes: st.sizeBytes ?? null }
    } catch {
      return null
    }
  }

  async function readSession(id) {
    const h = await persistence().open(id, 'read')
    try {
      const { events } = await h.read()
      return { header: h.header, cut: h.inheritedEventCount || 0, events: events || [] }
    } finally {
      try { await h.close() } catch { /* 关不掉也不影响读取结果 */ }
    }
  }

  async function listSessions() {
    const rows = await persistence().list()
    return rows.map((row) => ({ id: row.header?.id || row.id, header: row.header, cwd: row.header?.cwd }))
  }

  // create 把 enter/announce 放进 ctx.effect；effect 是异步推进的，立刻 flush 会报 "not live"。
  // 这里把宏任务让出去几轮，等它落地。
  const settle = async (times = 3) => {
    for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve))
  }

  async function flushLive(live, session) {
    for (let i = 0; i < 5; i += 1) {
      try {
        await live.flush(session)
        return true
      } catch (err) {
        if (!/not live|not found/i.test(String(err && err.message))) throw err
        await settle(2)
      }
    }
    return false
  }

  async function attach(id) {
    try {
      const ws = await ensureWorkspace()
      if (ws && typeof ws.attachSession === 'function') await ws.attachSession(id)
    } catch (err) {
      logger?.warn?.(`fishnet sync: attachSession 失败 ${id}: ${err.message}`)
    }
  }

  async function refresh(id, header, cut, events) {
    try {
      const cache = projections()
      if (cache && typeof cache.coldSnapshot === 'function') cache.coldSnapshot(header, cut, events)
    } catch (err) {
      logger?.warn?.(`fishnet sync: 投影刷新失败 ${id}: ${err.message}`)
    }
    // 注意：attachSession 挂在 Workspace 实体上，不在 workspaceRegistry 门面上。
    // 之前写成 reg.attachSession?.() 时它是 undefined，可选链静默跳过 ——
    // 结果会话写进了 sync-workspace 目录，却没进 workspace.json 的 sessionIds，
    // 侧栏的「同步工作区」永远是空的。
    try {
      const ws = await ensureWorkspace()
      if (ws && typeof ws.attachSession === 'function') await ws.attachSession(id)
    } catch (err) {
      logger?.warn?.(`fishnet sync: attachSession 失败 ${id}: ${err.message}`)
    }
  }

  // 插件启动时把已有链的会话重新挂回工作区（修历史遗留：只写了文件没进 sessionIds）。
  async function reconcile(chains) {
    const list = typeof chains === 'function' ? await chains() : chains
    let fixed = 0
    for (const rec of Array.isArray(list) ? list : []) {
      const id = rec && rec.ownerSessionId
      if (!id) continue
      try {
        const ws = await ensureWorkspace()
        if (!ws || typeof ws.attachSession !== 'function') continue
        await ws.attachSession(id)
        fixed += 1
      } catch (err) {
        logger?.warn?.(`fishnet sync: reconcile 失败 ${id}: ${err.message}`)
      }
    }
    return fixed
  }

  /** 在本地把一条链变成可继续的会话：header.cwd 换成本机的同步工作区。 */
  async function createFromMirror({ header, cut, events }) {
    const ws = await ensureWorkspace()
    const id = 'session-' + randomUUID()
    const local = await buildHeader(header, { id, cwd: ws.path || syncRoot })
    // 事件里带的是原会话 id，直接搬过来会让投影把两条会话认成同一条，逐个改写。
    const rekeyed = renumber(events.map((ev) => {
      if (ev?.type === 'session/created' && ev?.data && typeof ev.data === 'object') {
        return { ...ev, data: { ...ev.data, id } }
      }
      return ev
    }))
    const live = liveSessions()
    if (USE_LIVE_CREATE && live && typeof live.create === 'function') {
      try {
        const session = live.create(id, { seed: rekeyed, meta: { cwd: local.cwd } })
        await settle()
        await flushLive(live, session)
        await attach(session.id)
        return { id: session.id, header: session.header, cut: 0, events: rekeyed, live: true }
      } catch (err) {
        logger?.warn?.(`fishnet sync: 宿主恢复镜像会话失败，回退持久层: ${err.message}`)
      }
    }
    const h = await persistence().create(local)
    try {
      if (rekeyed.length) await h.append(rekeyed)
      await h.flush?.()
    } finally {
      try { await h.close() } catch { /* ignore */ }
    }
    await refresh(id, local, 0, rekeyed)
    return { id, header: local, cut: 0, events: rekeyed }
  }

  /**
   * 拼一个合法的 SessionHeader：只保留 storage-contract 允许的键。
   * 注意 title 不是 header 字段（它住在 session/title 事件里），多出来会被读路径拒收。
   */
  async function buildHeader(src, { id, cwd, title }) {
    let version = Number(src?.version)
    if (!Number.isSafeInteger(version) || version < 0) {
      // 从任意一个已有会话借格式版本号，借不到就用当前 v4。
      const rows = await persistence().list().catch(() => [])
      version = Number(rows?.[0]?.header?.version)
      if (!Number.isSafeInteger(version) || version < 0) version = 4
    }
    const header = {
      version,
      id,
      createdAt: Date.now(),
      cwd,
      isSeeded: false,
      delegationDepth: 0,
    }
    if (src?.agentPreset) header.agentPreset = src.agentPreset
    return header
  }

  const titleEvent = (title) => (title
    ? [{ type: 'session/title', at: Date.now(), data: { title: String(title).slice(0, 200) } }]
    : [])

  /** 持久层要求每条事件带连续 seq：新会话从 0 开始重新编号。 */
  const renumber = (events, offset = 0) => events.map((ev, i) => ({ ...ev, seq: offset + i }))

  /** 在同步工作区里新建一条空会话（"新建同步会话"用）。 */
  /**
   * 新建一条空会话（标题交给 DSH 自己按首条消息生成）。
   *
   * 不在这里 append 任何事件：真实宿主上实测手写 `session/title` 会被读路径判成
   * "complete frame contains a torn JSONL record"，而空会话 + flush 是干净的。
   */
  /**
   * roost 的做法：不往持久层写头，而是让宿主用 `agents.create()` 起一个**活会话**。
   * 好处是这条会话从出生起就在宿主的会话表里，投影/侧栏/事件广播全部由宿主自己完成，
   * 面板之外的地方也能立刻看到、也能直接在里面打字（模型在执笔端跑）。
   *
   * 代价与红线（roost 的 crash log 记过一次）：
   *   - 必须带 provider/model，否则第一轮在 session/event 观察者里抛错，冒泡成
   *     `dsh: fatal load failure` 把整个宿主带崩；
   *   - 因此这里拿不到 currentSelection() 就**不建**，回退持久层，绝不猜。
   */
  /** 活会话句柄：agents.create 出来的 session 对象，seed 直接往它里面 append。 */
  const liveMap = new Map()
  const liveSession = (id) => liveMap.get(id) || null

  /** 用活会话自己的 append 写事件（走 commit → 投影 + session/event 广播）。 */
  async function appendLive(id, events) {
    let session = liveMap.get(id) || null
    if (!session) {
      const svc = liveSessions()
      if (svc && typeof svc.get === 'function') {
        try { session = svc.get(id) || null } catch { session = null }
      }
    }
    if (!session || typeof session.append !== 'function') return null
    let n = 0
    for (const ev of events) {
      if (!ev || !ev.type) continue
      const opts = ev.surfaceOp ? { surfaceOp: ev.surfaceOp } : undefined
      if (opts) session.append(ev.type, ev.data, opts)
      else session.append(ev.type, ev.data)
      n += 1
    }
    return n
  }

  async function createWithAgent({ title } = {}) {
    const agents = get('agents')
    if (!agents || typeof agents.create !== 'function') return null
    const dm = get('agentDefaultModel')
    let sel = null
    try { sel = dm && typeof dm.currentSelection === 'function' ? await dm.currentSelection() : null } catch { sel = null }
    if (!sel || !sel.provider || !sel.model) return null

    const ws = await ensureWorkspace()
    const cwd = ws.path || syncRoot
    const id = 'session-' + randomUUID()
    const handle = await agents.create({
      sessionId: id,
      persist: true,
      preset: 'standard',
      provider: String(sel.provider),
      model: String(sel.model),
      // cwd 必须走 meta：createAgent 只把 options.meta 转给 sessions.prepare()，
      // 顶层的 cwd 会被忽略，会话就落进 sessions\_no-cwd\，之后 open() 报 session/not-found。
      meta: { cwd },
    })
    const agent = (handle && handle.agent) || handle
    const session = agent && agent.session
    if (!session) throw new Error('agents.create() 没有返回可用的 session')
    const wanted = typeof title === 'string' ? title.trim() : ''
    if (wanted !== '' && typeof session.append === 'function') {
      session.append('session/title', { title: wanted, messageSeqs: [], source: { kind: 'user' } })
    }
    liveMap.set(id, session)
    await attach(id)
    return { id, header: session.header, live: true, provider: sel.provider, model: sel.model }
  }

  async function createSession({ title } = {}) {
    try {
      const viaAgent = await createWithAgent({ title })
      if (viaAgent) return viaAgent
    } catch (err) {
      logger?.warn?.(`fishnet sync: agents.create 不可用，回退: ${err && err.message}`)
    }
    const ws = await ensureWorkspace()
    const cwd = ws.path || syncRoot
    const live = liveSessions()
    if (USE_LIVE_CREATE && live && typeof live.create === 'function') {
      try {
        // 不能直接用 live.create：它把 enter/announce 放进 ctx.effect，effect 未跑完时
        // flush(session) 会因 "not live" 抛错，磁盘上就一条都没有。
        const session = live.create('session-' + randomUUID(), { meta: { cwd } })
        await settle()
        const wanted = typeof title === 'string' ? title.trim() : ''
        if (wanted !== '') {
          // 走 Session.append 才会触发 commit() → 投影单元 + session/event 广播。
          session.append('session/title', { title: wanted, messageSeqs: [], source: { kind: 'user' } })
        }
        const flushed = await flushLive(live, session)
        if (flushed) {
          await attach(session.id)
          return { id: session.id, header: session.header, live: true }
        }
        // 宿主没把日志落盘：这条活会话用不了（adopt 会 open 失败）。丢弃，走持久层。
        logger?.warn?.(`fishnet sync: 宿主会话 ${session.id} 未能落盘，回退持久层`)
      } catch (err) {
        logger?.warn?.(`fishnet sync: 宿主建会话失败，回退持久层: ${err.message}`)
      }
    }
    const id = 'session-' + randomUUID()
    let stage = 'buildHeader'
    try {
      const header = await buildHeader(null, { id, cwd, title })
      stage = 'persistence.create'
      const h = await persistence().create(header)
      stage = 'flush'
      await h.flush?.()
      try { await h.close() } catch { /* ignore */ }
      stage = 'refresh'
      await refresh(id, header, 0, [])
      return { id, header }
    } catch (err) {
      logger?.warn?.(`fishnet sync: createSession 失败于 ${stage}: ${err && err.message}`)
      const wrapped = new Error(`createSession 失败于 ${stage}: ${err && err.message}`)
      wrapped.stage = stage
      throw wrapped
    }
  }

  async function appendEvents(id, events) {
    if (!events.length) return 0
    // seq 必须是日志里的绝对序号：先读一遍现有长度，再从那个偏移往后编号。
    let base = 0
    const reader = await persistence().open(id, 'read')
    try { base = ((await reader.read()).events || []).length } finally {
      try { await reader.close() } catch { /* ignore */ }
    }
    const h = await persistence().open(id, 'write')
    try {
      await h.append(renumber(events, base))
      await h.flush?.()
      const header = h.header
      const { events: all } = await h.read()
      await refresh(id, header, h.inheritedEventCount || 0, all)
      return all.length
    } finally {
      try { await h.close() } catch { /* ignore */ }
    }
  }

  async function archive(id) {
    try { await workspaces()?.archiveSession?.(id); return true } catch (err) {
      logger?.warn?.(`fishnet sync: 归档失败 ${id}: ${err.message}`)
      return false
    }
  }

  async function unarchive(id) {
    try { await workspaces()?.unarchiveSession?.(id); return true } catch (err) {
      logger?.warn?.(`fishnet sync: 解档失败 ${id}: ${err.message}`)
      return false
    }
  }

  return { ensureWorkspace, listSessions, readSession, statSession, createFromMirror, createSession, createWithAgent, appendEvents, appendLive, liveSession, refresh, reconcile, archive, unarchive, syncRoot }
}
