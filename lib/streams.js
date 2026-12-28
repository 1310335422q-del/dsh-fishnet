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
        .filter(([, s]) => s.waiters.size === 0)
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

  function stats() {
    return [...streams.values()].map((s) => ({ name: s.name, seq: s.seq, oldestSeq: s.oldestSeq, floorSeq: s.floorSeq, cached: s.events.length, waiters: s.waiters.size }))
  }

  function dispose() {
    for (const st of streams.values()) {
      for (const fn of [...st.waiters]) { try { fn() } catch { /* ignore */ } }
      st.waiters.clear()
    }
    streams.clear()
  }

  return { append, read, latest, stats, dispose, dir }
}
