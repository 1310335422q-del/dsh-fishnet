/**
 * 批量 fan-out 核心：一条命令并发操作 N 台配对设备并聚合结果。
 *
 * 纯函数设计：依赖（peerRequest / listPeers / logger）全部由调用方注入，
 * 不做任何网络或注册表的全局捕获，方便在测试里用假 peerRequest 驱动。
 */

/** 默认并发上限；可在 exec/ping 的 concurrency 参数里调（1-16）。 */
const DEFAULT_CONCURRENCY = 4
const MAX_CONCURRENCY = 16
/** exec/ping 单台结果里 stdout / stderr 的保留上限（保留尾部）。 */
const STDOUT_KEEP = 2000
const STDERR_KEEP = 500

/**
 * 有界并发映射：worker 池模式，始终同时最多 limit 个任务在飞。
 * fn 预期不会抛（调用方内部兜底）；若仍抛出，则记录为该下标的失败结果。
 */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length)
  let next = 0
  const workerCount = Math.max(1, Math.min(limit, items.length))
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      try {
        results[i] = await fn(items[i], i)
      } catch (err) {
        results[i] = { ok: false, error: err?.message || String(err) }
      }
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * 保留尾部的截断：长输出通常末尾才是最新日志，所以丢头留尾。
 */
function keepTail(value, keep) {
  const s = String(value ?? '')
  if (s.length <= keep) return { text: s, truncated: false }
  return { text: s.slice(-keep), truncated: true }
}

function clampConcurrency(v) {
  const n = Math.floor(Number(v) || DEFAULT_CONCURRENCY)
  return Math.max(1, Math.min(MAX_CONCURRENCY, n))
}

/**
 * 把 peers 参数（undefined / 单个 id / id 数组）规整成目标清单。
 * 缺省 = 全部已配对设备（listPeers 结果）；找不到的 id 也保留在清单里，
 * 请求阶段会以「peer 不存在或没有可用传输」之类的错误单台标记失败。
 */
function resolveTargets(listPeers, peers) {
  const all = listPeers ? listPeers() : []
  const byId = new Map(all.map((p) => [String(p.id), p]))
  if (peers === undefined || peers === null || String(peers).trim() === '') return all
  const ids = Array.isArray(peers) ? peers : String(peers).split(',')
  const seen = new Set()
  const targets = []
  for (const raw of ids) {
    const id = String(raw ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const hit = byId.get(id)
    targets.push(hit
      ? { id, name: hit.name || '', host: hit.host || '', port: hit.port || 0, online: !!hit.online }
      : { id, name: '', host: '', port: 0, online: false, unknown: true })
  }
  return targets
}

/**
 * 创建 fan-out 门面。
 * @param {{
 *   peerRequest: (peerId, pathname, body, timeoutMs, method) => Promise<{status, json, text}>,
 *   listPeers?: () => Array<{id, name, host, port, online}>,
 *   logger?: { warn?: Function },
 * }} deps
 */
export function createFanout({ peerRequest, listPeers, logger }) {
  const warn = (msg) => { try { logger?.warn?.(msg) } catch { /* 日志失败不影响聚合 */ } }

  /**
   * 批量执行：对每台并发调 peerRequest(id, '/fishnet/exec', ...)。
   * 单台失败（网络错 / 403 / 未配对）不算整体失败，只在该台标记 ok:false。
   * @returns {Promise<{total, succeeded, failed, results, totalMs}>}
   */
  async function exec({ peers, cmd, cwd, timeout, encoding, concurrency } = {}) {
    const targets = resolveTargets(listPeers, peers)
    const limit = clampConcurrency(concurrency)
    const timeoutSec = Math.max(1, Math.min(Number(timeout) || 60, 900))
    const started = Date.now()
    const payload = { cmd: cmd || '', cwd: cwd || '', timeout: timeoutSec, encoding: encoding || 'auto' }
    const results = await mapLimit(targets, limit, async (t) => {
      const base = { peer: t.id, name: t.name, host: t.host, port: t.port, online: t.online }
      const t0 = Date.now()
      try {
        const r = await peerRequest(t.id, '/fishnet/exec', payload, (timeoutSec + 10) * 1000)
        const ms = Date.now() - t0
        if (r.status !== 200) {
          const error = `远端拒绝: ${r.status} ${String(r.text || '').slice(0, 160)}`
          warn(`fishnet fanout exec ${t.id}: ${error}`)
          return { ...base, ok: false, exitCode: null, stdout: '', stderr: '', error, ms }
        }
        const o = r.json || {}
        const out = keepTail(o.stdout, STDOUT_KEEP)
        const err = keepTail(o.stderr, STDERR_KEEP)
        return {
          ...base,
          ok: Number(o.code) === 0 && !o.timedOut,
          exitCode: o.code ?? null,
          timedOut: !!o.timedOut,
          stdout: out.text,
          stdoutTruncated: out.truncated,
          stderr: err.text,
          stderrTruncated: err.truncated,
          ms,
        }
      } catch (e) {
        const ms = Date.now() - t0
        const error = e?.message || String(e)
        warn(`fishnet fanout exec ${t.id}: ${error}`)
        return { ...base, ok: false, exitCode: null, stdout: '', stderr: '', error, ms }
      }
    })
    const total = results.length
    const succeeded = results.filter((x) => x.ok).length
    return { total, succeeded, failed: total - succeeded, results, totalMs: Date.now() - started }
  }

  /**
   * 批量探活：对每台并发 GET /fishnet/healthz，回报版本与 RTT。
   * @returns {Promise<{total, succeeded, failed, results, totalMs}>}
   */
  async function ping({ peers, timeoutMs, concurrency } = {}) {
    const targets = resolveTargets(listPeers, peers)
    const limit = clampConcurrency(concurrency)
    const wait = Math.max(200, Math.min(Number(timeoutMs) || 5000, 30000))
    const started = Date.now()
    const results = await mapLimit(targets, limit, async (t) => {
      const base = { peer: t.id, name: t.name, host: t.host, port: t.port, online: t.online }
      const t0 = Date.now()
      try {
        const r = await peerRequest(t.id, '/fishnet/healthz', undefined, wait, 'GET')
        const ms = Date.now() - t0
        if (r.status !== 200) {
          const error = `远端拒绝: ${r.status} ${String(r.text || '').slice(0, 160)}`
          warn(`fishnet fanout ping ${t.id}: ${error}`)
          return { ...base, ok: false, version: '', rttMs: ms, error }
        }
        return { ...base, ok: true, version: r.json?.version || '', rttMs: ms }
      } catch (e) {
        const ms = Date.now() - t0
        const error = e?.message || String(e)
        warn(`fishnet fanout ping ${t.id}: ${error}`)
        return { ...base, ok: false, version: '', rttMs: ms, error }
      }
    })
    const total = results.length
    const succeeded = results.filter((x) => x.ok).length
    return { total, succeeded, failed: total - succeeded, results, totalMs: Date.now() - started }
  }

  return { exec, ping }
}
