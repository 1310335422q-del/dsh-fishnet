/**
 * 轻量事件流：append-only JSONL + 单调 seq + 长轮询游标。
 *
 * 语义是 best-effort（至多一次），适合“看了什么/兴趣点”这类活动事件；
 * 可靠命令走 Job，不走 Stream。
 */
import fs from 'node:fs'
import path from 'node:path'

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const MAX_EVENTS = 10000
const MAX_CACHED_STREAMS = 16

export function createStreamStore({ stateDir, maxBytes = 8 * 1024 * 1024, allowed = null }) {
  const dir = path.join(stateDir, 'streams')
  fs.mkdirSync(dir, { recursive: true })
  const streams = new Map()
  // 常驻订阅者（SSE 用）：按名字存在 store 级，不跟单条 stream 的缓存走，
  // 这样缓存被淘汰也不会弄丢订阅者；断开时必须显式退订（见 subscribe 返回的函数）。
  const subsByName = new Map()

  const fileOf = (name) => path.join(dir, `${name}.jsonl`)
  const oldFileOf = (name) => path.join(dir, `${name}.1.jsonl`)

  function assertName(name) {
    if (!NAME_RE.test(String(name || ''))) {
      const err = new Error('invalid stream name')
      err.status = 400
      err.code = 'BAD_STREAM'
      throw err
    }
    if (Array.isArray(allowed) && allowed.length && !allowed.includes(name)) {
      const err = new Error(`stream not allowed: ${name}`)
      err.status = 403
      err.code = 'STREAM_DENIED'
      throw err
    }
  }

  function parseFile(file) {
    let raw = ''
    try { raw = fs.readFileSync(file, 'utf8') } catch { return [] }
    const rows = []
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      try {
        const ev = JSON.parse(line)
        if (Number.isFinite(Number(ev?.seq)) && Number(ev.seq) > 0) rows.push(ev)
      } catch { /* 跳过坏行 */ }
    }
    return rows
  }

  function load(name) {
    let st = streams.get(name)
    if (st) { st.usedAt = Date.now(); return st }
    const events = [...parseFile(oldFileOf(name)), ...parseFile(fileOf(name))]
    events.sort((a, b) => Number(a.seq) - Number(b.seq))
    const trimmed = events.slice(-MAX_EVENTS)
    const current = parseFile(fileOf(name))
    const floorSeq = current.length ? Number(current[0].seq) : (trimmed.length ? Number(trimmed[trimmed.length - 1].seq) + 1 : 1)
    st = {
      name,
      seq: trimmed.length ? Number(trimmed[trimmed.length - 1].seq) : 0,
      oldestSeq: trimmed.length ? Number(trimmed[0].seq) : 0,
      floorSeq,
      events: trimmed,
      waiters: new Set(),
      rotated: fs.existsSync(oldFileOf(name)),
      usedAt: Date.now(),
    }
    // 每个 stream 最多缓存 1 万条事件；名字由对端请求决定，必须限缓存名数，
    // 否则对端可以不断新建 stream 名把内存撑大。
    if (streams.size >= MAX_CACHED_STREAMS) {
      const evictable = [...streams.entries()]
        // 有常驻订阅者（SSE）的 stream 不能被淘汰，否则订阅会静默失效。
        .filter(([, s]) => s.waiters.size === 0 && !(subsByName.get(s.name)?.size > 0))
        .sort((a, b) => (a[1].usedAt || 0) - (b[1].usedAt || 0))
      while (streams.size >= MAX_CACHED_STREAMS && evictable.length) {
        streams.delete(evictable.shift()[0])
      }
    }
    if (streams.size < MAX_CACHED_STREAMS) streams.set(name, st)
    return st
  }

  function notify(st) {
    for (const fn of [...st.waiters]) {
      try { fn() } catch { /* ignore */ }
    }
    st.waiters.clear()
  }

  /** append 后通知常驻订阅者（SSE）；参数是本次写入的事件行数组。 */
  function notifySubs(name, rows) {
    const set = subsByName.get(name)
    if (!set || set.size === 0) return
    for (const fn of [...set]) {
      try { fn(rows) } catch { /* 订阅者自己负责容错 */ }
    }
  }

  function waitFor(st, timeoutMs) {
    if (timeoutMs <= 0) return Promise.resolve(false)
    return new Promise((resolve) => {
      let done = false
      const finish = (hit) => {
        if (done) return
        done = true
        st.waiters.delete(onHit)
        clearTimeout(timer)
        resolve(hit)
      }
      const onHit = () => finish(true)
      const timer = setTimeout(() => finish(false), Math.max(1, timeoutMs))
      timer.unref?.()
      st.waiters.add(onHit)
    })
  }

  /**
   * @param {string} name
   * @param {object[]} events
   * @returns {{ seq:number, count:number, rotated:boolean }}
   */
  function append(name, events) {
    assertName(name)
    const list = Array.isArray(events) ? events : [events]
    if (list.length === 0) return { seq: load(name).seq, count: 0, rotated: false }
    if (list.length > 100) {
      const err = new Error('too many events (max 100)')
      err.status = 413
      err.code = 'TOO_MANY_EVENTS'
      throw err
    }
    const st = load(name)
    const rows = list.map((ev) => {
      st.seq += 1
      return { ...(ev && typeof ev === 'object' ? ev : { value: ev }), seq: st.seq, at: Number(ev?.at) || Date.now() }
    })
    const payload = rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
    if (Buffer.byteLength(payload) > 64 * 1024) {
      const err = new Error('append too large (max 64KB)')
      err.status = 413
      err.code = 'TOO_LARGE'
      throw err
    }

    let rotated = false
    try {
      const size = fs.existsSync(fileOf(name)) ? fs.statSync(fileOf(name)).size : 0
      if (size > 0 && size + Buffer.byteLength(payload) > maxBytes) {
        // 旧文件保留一份 .1；seq 不回退，旧游标会由 oldestSeq 判定为过期。
        try { fs.rmSync(oldFileOf(name), { force: true }) } catch { /* ignore */ }
        fs.renameSync(fileOf(name), oldFileOf(name))
        rotated = true
        st.floorSeq = rows[0].seq
      }
      fs.appendFileSync(fileOf(name), payload, 'utf8')
    } catch (err) {
      const e = new Error(`stream write failed: ${err.message}`)
      e.status = 500
      e.code = 'STREAM_WRITE_FAILED'
      throw e
    }

    st.events.push(...rows)
    while (st.events.length > MAX_EVENTS) st.events.shift()
    st.oldestSeq = st.events.length ? Number(st.events[0].seq) : st.seq
    if (rotated) st.rotated = true
    notify(st)
    notifySubs(name, rows)
    return { seq: st.seq, count: rows.length, rotated }
  }

  /**
   * @param {string} name
   * @param {{cursor?:number, limit?:number, waitMs?:number}} [opts]
   */
  async function read(name, { cursor = 0, limit = 50, waitMs = 0 } = {}) {
    assertName(name)
    const st = load(name)
    const from = Math.max(0, Math.floor(Number(cursor) || 0))
    const take = Math.max(1, Math.min(Math.floor(Number(limit) || 50), 200))

    if (from > 0 && from < (st.floorSeq || st.oldestSeq || 1)) {
      return { stream: name, events: [], cursor: st.seq, next: st.seq, latest: st.seq, expired: true }
    }

    const collect = () => st.events.filter((ev) => Number(ev.seq) > from).slice(0, take)
    let events = collect()
    if (events.length === 0 && waitMs > 0) {
      await waitFor(st, Math.min(Number(waitMs) || 0, 25000))
      events = collect()
    }
    const next = events.length ? Number(events[events.length - 1].seq) : Math.max(from, st.seq)
    return { stream: name, events, cursor: next, next, latest: st.seq, expired: false }
  }

  function latest(name) {
    assertName(name)
    return load(name).seq
  }

  /** 该流是否真实存在（落过盘）；从未 append 过的名字返回 false，供 SSE 404 判定。 */
  function exists(name) {
    try { assertName(name) } catch { return false }
    const st = streams.get(name)
    if (st && st.events.length > 0) return true
    return fs.existsSync(fileOf(name)) || fs.existsSync(oldFileOf(name))
  }

  /**
   * 常驻订阅：每次 append 都会收到（rows）回调，直到调用返回的退订函数。
   * 长轮询的 waiter 是一次性的；SSE 需要持续监听，所以单独一套。
   */
  function subscribe(name, cb) {
    assertName(name)
    if (typeof cb !== 'function') return () => {}
    load(name)
    let set = subsByName.get(name)
    if (!set) { set = new Set(); subsByName.set(name, set) }
    set.add(cb)
    return () => {
      const cur = subsByName.get(name)
      if (!cur) return
      cur.delete(cb)
      if (cur.size === 0) subsByName.delete(name)
    }
  }

  /** 当前某条流的常驻订阅者数量（测试与诊断用，断言“断开后无残留”）。 */
  function subscriberCount(name) {
    return subsByName.get(String(name || ''))?.size || 0
  }

  function stats() {
    return [...streams.values()].map((s) => ({ name: s.name, seq: s.seq, oldestSeq: s.oldestSeq, floorSeq: s.floorSeq, cached: s.events.length, waiters: s.waiters.size, subs: subsByName.get(s.name)?.size || 0 }))
  }

  function dispose() {
    for (const st of streams.values()) {
      for (const fn of [...st.waiters]) { try { fn() } catch { /* ignore */ } }
      st.waiters.clear()
    }
    streams.clear()
    subsByName.clear()
  }

  /**
   * SSE 输出：把一条 stream 以 text/event-stream 持续推给客户端。
   *
   * 帧格式（与 EventSource 原生语义对齐）：
   *   id: <seq>\n data: <单行JSON>\n\n   —— 事件帧，id 供断线重连带 Last-Event-ID 续传
   *   : ping\n\n                        —— 心跳注释行，防中间层空闲超时
   *   retry: <ms>\n\n                   —— 首帧，告诉客户端断线后多久重连
   *
   * 关键行为：本函数在客户端断开前不会 resolve——transport（lib/transport.js）的
   * keep-alive 分支在 handler 返回后会清掉 currentReq，此后 socket 断开不再触发
   * req 'close'，若提前返回，订阅与心跳定时器就永远清不掉（监听者泄漏）。
   */
  function sse(req, res) {
    return new Promise((resolveSSE) => {
      const q = new URL(req.url || '/', 'http://localhost').searchParams
      const name = String(q.get('stream') || '')
      const fail = (status, body) => {
        if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, ...body }))
        resolveSSE()
      }
      // 名字/白名单校验复用 store 的断言：400 = 名字非法，403 = 不在 streamAllow。
      try { latest(name) } catch (err) {
        return fail(err.status || 400, { error: err.code || String(err?.message || err) })
      }
      if (!exists(name)) return fail(404, { error: 'stream_not_found', stream: name })
      // EventSource 断线自动重连会带 Last-Event-ID 头，优先于 query 里的 cursor。
      const lei = Number(req.headers?.['last-event-id'])
      const rawCursor = q.get('cursor')
      const qCursor = rawCursor == null || rawCursor === '' ? 0 : Number(rawCursor)
      const cursor = Number.isInteger(lei) && lei >= 0 ? lei : qCursor
      if (!Number.isInteger(cursor) || cursor < 0) return fail(400, { error: 'bad_cursor' })
      // 心跳间隔：默认 15s，query 可调（测试用），钳在 1~60s。
      const pingMs = Math.min(Math.max(Math.round(Number(q.get('pingSec')) * 1000) || 15000, 1000), 60000)

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.write('retry: 3000\n\n')

      let closed = false
      let last = cursor
      const send = (ev) => {
        if (closed) return false
        const seq = Number(ev && ev.seq)
        if (!Number.isFinite(seq) || seq <= last) return true // seq 去重：订阅与补发重叠区不重发
        last = seq
        try { return res.write(`id: ${seq}\ndata: ${JSON.stringify(ev)}\n\n`) !== false } catch { return false }
      }

      let ping = null
      const bye = () => {
        if (closed) return
        closed = true
        clearInterval(ping)
        off()
        resolveSSE()
        try { res.end() } catch { /* 客户端已断 */ }
      }
      // 先订阅再补存量：订阅到补发之间新到的事件靠 seq 去重，不漏也不重。
      const off = subscribe(name, (rows) => {
        for (const ev of rows) {
          if (!send(ev)) { bye(); return }
        }
      })
      ping = setInterval(() => {
        try { res.write(': ping\n\n') } catch { bye() }
      }, pingMs)
      ping.unref?.()
      req.on('close', bye)
      req.on('error', bye)

      // 存量只补最近 200 条：cursor=0 首连时避免把 1 万条历史一次灌给客户端。
      // cursor>0（断线重连）则从 Last-Event-ID 严格续传。
      const from = cursor > 0 ? cursor : Math.max(0, (latest(name) || 0) - 199)
      read(name, { cursor: from, limit: 200 }).then((out) => {
        if (closed) return
        if (out.expired) return // 游标早于滚动下限：存量已不可靠，只推新事件
        for (const ev of out.events) {
          if (!send(ev)) { bye(); return }
        }
      }).catch(() => { /* 流文件刚好被清了也无所谓，继续等新事件 */ })
    })
  }

  return { append, read, latest, exists, subscribe, subscriberCount, sse, stats, dispose, dir }
}
