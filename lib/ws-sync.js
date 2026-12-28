/**
 * 工作区文件同步（0.11.0）。
 *
 * 目标：把「两端各有一个 Sync 目录、谁都能发起同步」做进 fishnet 本身，
 * 不再依赖外部脚本自建监听端口。能力分两半：
 *   - 服务端：manifest() 递归列目录并给每个文件算 sha256，挂成 GET /fishnet/ws/manifest
 *   - 发起端：runSync() 拉远端 manifest + 本地遍历，比较后走已有的 /fishnet/file/{get,put} 搬字节
 *
 * 为什么复用 /fishnet/file/*：那条链路 0.9.0 就有，带 256KB 分块与整文件 sha256 校验；
 * 这里只需要补「一次拿到整棵树 + 哈希」的清单接口，避免逐文件 stat 的往返风暴。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { resolveInRoot } from './files.js'

export const WS_CHUNK = 256 * 1024
export const WS_MAX_FILE = 16 * 1024 * 1024
const DEFAULT_MAX_FILES = 20000

/** 这些目录默认不同步：都是可重建产物，同步它们只会拖慢且互相污染。 */
const DEFAULT_SKIP = ['node_modules', '.git', '__pycache__', '.venv', 'dist', 'build', '.next', 'target', '.cache']

/** 传输中的临时文件、冲突备份、系统垃圾不参与同步。 */
const IGNORED = /(^\.part$|^\.conflict-|^\.sync-state\.json$|^Thumbs\.db$|^\.DS_Store$|~$)/

const fail = (message, status = 400, code = 'WS_ERROR') => {
  const err = new Error(message)
  err.status = status
  err.code = code
  return err
}

const sha256Buf = (buf) => createHash('sha256').update(buf).digest('hex')
const hashFile = async (file) => sha256Buf(await fs.readFile(file))
const isIgnored = (name) => IGNORED.test(name)

async function walk(base, rel, out, ctx) {
  if (out.length >= ctx.maxFiles) { ctx.truncated = true; return }
  let entries
  try {
    entries = await fs.readdir(path.join(base, rel), { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    if (out.length >= ctx.maxFiles) { ctx.truncated = true; return }
    const childRel = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) {
      if (ctx.skipDirs.has(e.name)) continue
      await walk(base, childRel, out, ctx)
      continue
    }
    if (!e.isFile() || isIgnored(e.name)) continue
    let st
    try { st = await fs.stat(path.join(base, childRel)) } catch { continue }
    out.push({ path: childRel, size: st.size, mtime: Math.round(st.mtimeMs), sha256: await hashFile(path.join(base, childRel)) })
  }
}

/**
 * @param {{root:string, peerRequest:Function, audit?:object, logger?:object}} deps
 */
export function createWsSync({ root, peerRequest, audit, logger }) {
  /** 远端（对端）可调：列出本机某目录下全部文件及其 sha256。 */
  async function manifest(sub = '', opts = {}) {
    const skipDirs = new Set([...DEFAULT_SKIP, ...(Array.isArray(opts.skipDirs) ? opts.skipDirs : [])])
    const maxFiles = Math.max(1, Math.min(Number(opts.maxFiles) || DEFAULT_MAX_FILES, 100000))
    const base = resolveInRoot(root, sub)
    const st = await fs.stat(base).catch(() => null)
    if (!st) throw fail(`目录不存在: ${sub || '.'}`, 404, 'NO_DIR')
    if (!st.isDirectory()) throw fail(`不是目录: ${sub}`, 400, 'NOT_DIR')
    const out = []
    const ctx = { skipDirs, maxFiles, truncated: false }
    await walk(base, '', out, ctx)
    out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    return { path: base, sub: sub || '.', files: out, count: out.length, truncated: ctx.truncated }
  }

  const enc = (v) => encodeURIComponent(v)

  async function remoteManifest(peer, dir, maxFiles) {
    const r = await peerRequest(peer, `/fishnet/ws/manifest?path=${enc(dir)}&maxFiles=${maxFiles}`, undefined, 120000, 'GET')
    if (r.status !== 200) throw fail(`远端清单失败: ${r.status} ${String(r.text || '').slice(0, 200)}`, 502, 'REMOTE_MANIFEST')
    const j = r.json || {}
    if (!Array.isArray(j.files)) throw fail('远端清单格式不对', 502, 'REMOTE_MANIFEST')
    return j
  }

  async function putRemote(peer, remoteRel, buf) {
    const digest = sha256Buf(buf)
    let offset = 0
    do {
      const chunk = buf.subarray(offset, offset + WS_CHUNK)
      const final = offset + chunk.length >= buf.length
      const r = await peerRequest(peer, '/fishnet/file/put', {
        path: remoteRel,
        offset,
        base64: chunk.toString('base64'),
        final,
        sha256: final ? digest : '',
      }, 180000)
      if (r.status !== 200) throw fail(`写入 ${remoteRel} 失败: ${r.status} ${String(r.text || '').slice(0, 160)}`, 502, 'WS_PUT')
      offset += chunk.length
      if (chunk.length === 0) break
    } while (offset < buf.length)
  }

  async function getRemote(peer, remoteRel, size) {
    const buf = Buffer.alloc(size)
    let offset = 0
    do {
      const len = Math.min(WS_CHUNK, Math.max(0, size - offset)) || WS_CHUNK
      const r = await peerRequest(peer, `/fishnet/file/get?path=${enc(remoteRel)}&offset=${offset}&len=${len}`, undefined, 180000, 'GET')
      if (r.status !== 200) throw fail(`读取 ${remoteRel} 失败: ${r.status}`, 502, 'WS_GET')
      const chunk = Buffer.from(String(r.json?.base64 || ''), 'base64')
      if (!chunk.length) break
      chunk.copy(buf, offset)
      offset += chunk.length
    } while (offset < size)
    return buf.subarray(0, offset)
  }

  /**
   * 双向同步。localRoot 是本机绝对路径；remoteDir 是对端 root 内的相对路径。
   * 规则：单边有 → 复制；两边有且 sha 相同 → 跳过；不同 → 比 mtime，新者覆盖，旧者存 <name>.conflict-<local|remote>-<ts>。
   * deleteMissing 默认 false —— 不做删除同步，避免一边误删把另一边也清掉。
   */
  async function runSync(opts = {}) {
    const peer = String(opts.peer || '')
    if (!peer) throw fail('peer 必填', 400, 'PEER_REQUIRED')
    const localRoot = path.resolve(String(opts.localRoot || opts.localDir || ''))
    const remoteDir = String(opts.remoteDir || opts.remoteRoot || '')
    const dry = !!opts.dry
    const deleteMissing = !!opts.deleteMissing
    const maxFiles = Math.max(1, Math.min(Number(opts.maxFiles) || DEFAULT_MAX_FILES, 100000))
    const skipDirs = new Set([...DEFAULT_SKIP, ...(Array.isArray(opts.skipDirs) ? opts.skipDirs : [])])

    const lst = await fs.stat(localRoot).catch(() => null)
    if (!lst || !lst.isDirectory()) throw fail(`本地目录不存在: ${localRoot}`, 400, 'LOCAL_DIR_MISSING')
    await fs.mkdir(localRoot, { recursive: true })

    const stats = { up: 0, down: 0, skip: 0, conflict: 0, del: 0, bytesUp: 0, bytesDown: 0, errors: [] }
    const localOut = []
    const lctx = { skipDirs, maxFiles, truncated: false }
    await walk(localRoot, '', localOut, lctx)
    const remote = await remoteManifest(peer, remoteDir, maxFiles)

    const L = new Map(localOut.map((f) => [f.path, f]))
    const R = new Map(remote.files.map((f) => [f.path, f]))
    const ts = Date.now()
    const all = new Set([...L.keys(), ...R.keys()])

    for (const rel of [...all].sort()) {
      const l = L.get(rel)
      const r = R.get(rel)
      try {
        // 只在本地：推上去
        if (l && !r) {
          if (l.size > WS_MAX_FILE) { stats.errors.push(`${rel}: 超过 16MB 上限`); continue }
          if (!dry) {
            const buf = await fs.readFile(path.join(localRoot, rel))
            await putRemote(peer, path.posix.join(remoteDir || '.', rel), buf)
            stats.bytesUp += buf.length
          }
          stats.up += 1
          logger?.info?.(`[ws-sync] ↑ ${rel} (${l.size}B)`)
          continue
        }
        // 只在远端：拉下来
        if (!l && r) {
          if (r.size > WS_MAX_FILE) { stats.errors.push(`${rel}: 超过 16MB 上限`); continue }
          if (!dry) {
            const buf = await getRemote(peer, path.posix.join(remoteDir || '.', rel), r.size)
            if (sha256Buf(buf) !== r.sha256) throw fail(`${rel}: 下载校验失败`, 502, 'WS_HASH')
            const dst = path.join(localRoot, rel)
            await fs.mkdir(path.dirname(dst), { recursive: true })
            await fs.writeFile(dst, buf)
            stats.bytesDown += buf.length
          }
          stats.down += 1
          logger?.info?.(`[ws-sync] ↓ ${rel} (${r.size}B)`)
          continue
        }
        // 两边都有：先比大小，再比哈希（大小不同必不同，省一次读）
        if (l.size === r.size && l.sha256 === r.sha256) { stats.skip += 1; continue }

        const localNewer = Number(l.mtime) >= Number(r.mtime)
        stats.conflict += 1
        if (dry) continue

        if (localNewer) {
          // 远端内容先落地成冲突备份，再覆盖
          const bufR = await getRemote(peer, path.posix.join(remoteDir || '.', rel), r.size)
          const bak = path.join(localRoot, `${rel}.conflict-remote-${ts}`)
          await fs.mkdir(path.dirname(bak), { recursive: true })
          await fs.writeFile(bak, bufR)
          const buf = await fs.readFile(path.join(localRoot, rel))
          await putRemote(peer, path.posix.join(remoteDir || '.', rel), buf)
          stats.bytesUp += buf.length
          stats.up += 1
          logger?.info?.(`[ws-sync] ↑ 冲突(本地新) ${rel}`)
        } else {
          const dst = path.join(localRoot, rel)
          const bak = `${dst}.conflict-local-${ts}`
          await fs.mkdir(path.dirname(bak), { recursive: true })
          await fs.copyFile(dst, bak)
          const buf = await getRemote(peer, path.posix.join(remoteDir || '.', rel), r.size)
          await fs.writeFile(dst, buf)
          stats.bytesDown += buf.length
          stats.down += 1
          logger?.info?.(`[ws-sync] ↓ 冲突(远端新) ${rel}`)
        }
      } catch (err) {
        stats.errors.push(`${rel}: ${err?.message || err}`)
      }
    }

    if (deleteMissing) {
      for (const rel of R.keys()) {
        if (L.has(rel)) continue
        if (dry) { stats.del += 1; continue }
        try {
          const r = await peerRequest(peer, '/fishnet/ws/remove', { path: path.posix.join(remoteDir || '.', rel) }, 30000)
          if (r.status === 200) stats.del += 1
          else stats.errors.push(`${rel}: 删除失败 ${r.status}`)
        } catch (err) {
          stats.errors.push(`${rel}: ${err?.message || err}`)
        }
      }
    }

    audit?.write?.({ dir: 'out', op: 'ws-sync', peer, localRoot, remoteDir, dry, ...stats, errors: undefined })
    return {
      ok: stats.errors.length === 0,
      peer,
      localRoot,
      remoteDir: remoteDir || '.',
      dry,
      localCount: localOut.length,
      remoteCount: remote.files.length,
      localTruncated: lctx.truncated,
      remoteTruncated: !!remote.truncated,
      ...stats,
    }
  }

  /** 删除对端单个文件（deleteMissing 用；不开放目录级删除，避免误删整树）。 */
  async function remove(sub) {
    const target = resolveInRoot(root, sub)
    const st = await fs.stat(target).catch(() => null)
    if (!st) throw fail(`文件不存在: ${sub}`, 404, 'NO_FILE')
    if (!st.isFile()) throw fail('只允许删文件', 400, 'NOT_FILE')
    await fs.unlink(target)
    return { path: target, removed: true }
  }

  return { manifest, runSync, remove }
}
