import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { CHUNK_BYTES, MAX_FILE_BYTES } from './binary.js'
import { resolveInRoot } from './files.js'

export const FILE_COPY_ROUTE = '/fishnet/file/copy'
const SHA256 = /^[a-f0-9]{64}$/
const TRANSFER_ID = /^[a-f0-9-]{36}$/
const MAX_PENDING = 4
const IDLE_MS = 120_000
const hash = (buffer) => createHash('sha256').update(buffer).digest('hex')

function fail(code, status = 400, message = code) {
  return Object.assign(new Error(message), { code, status })
}

function relative(p) {
  if (typeof p !== 'string' || !p || p.includes('\0') || path.posix.isAbsolute(p) || /^[a-z]:|^\\/i.test(p)) {
    throw fail('RELATIVE_PATH_REQUIRED')
  }
  return p
}

function checkSize(size) {
  if (!Number.isSafeInteger(size) || size < 0) throw fail('INVALID_SIZE')
  if (size > MAX_FILE_BYTES) throw fail('FILE_TOO_LARGE', 413)
}

function decodeChunk(base64, length) {
  if (typeof base64 !== 'string' || base64.length !== Math.ceil(length / 3) * 4) throw fail('BAD_CHUNK')
  const buf = Buffer.from(base64, 'base64')
  if (buf.length !== length || buf.toString('base64') !== base64) throw fail('BAD_CHUNK')
  return buf
}

async function checkedPath(root, p, destination = false) {
  const target = resolveInRoot(root, p)
  const realRoot = await fs.realpath(root)
  const real = await fs.realpath(destination ? path.dirname(target) : target)
  return resolveInRoot(realRoot, destination ? path.join(real, path.basename(target)) : real)
}

async function absent(target) {
  try { await fs.lstat(target) } catch (err) {
    if (err.code === 'ENOENT') return
    throw err
  }
  throw fail('DEST_EXISTS', 409)
}

async function readSource(root, p, offset) {
  const target = await checkedPath(root, p)
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0)
  const file = await fs.open(target, flags)
  try {
    const before = await file.stat()
    if (!before.isFile()) throw fail('NOT_FILE')
    checkSize(before.size)
    const start = offset ?? 0
    if (!Number.isSafeInteger(start) || start < 0 || start > before.size) throw fail('BAD_OFFSET')
    const size = offset === undefined ? before.size : Math.min(CHUNK_BYTES, before.size - start)
    const buf = Buffer.alloc(size)
    for (let read = 0; read < size;) {
      const { bytesRead } = await file.read(buf, read, size - read, start + read)
      if (!bytesRead) throw fail('SOURCE_CHANGED', 409)
      read += bytesRead
    }
    const after = await file.stat()
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
      throw fail('SOURCE_CHANGED', 409)
    }
    return { buf, size: before.size }
  } finally {
    await file.close()
  }
}

async function publish(root, p, expectedTarget, buf) {
  const target = await checkedPath(root, p, true)
  if (target !== expectedTarget) throw fail('DEST_CHANGED', 409)
  await absent(target)
  const temp = path.join(path.dirname(target), `.fishnet-copy-${randomUUID()}.part`)
  const file = await fs.open(temp, 'wx', 0o600)
  try {
    try { await file.writeFile(buf) } finally { await file.close() }
    if (await checkedPath(root, p, true) !== target) throw fail('DEST_CHANGED', 409)
    // link 不会覆盖已有名字；不能用先检查再 rename，否则并发创建时会覆盖。
    try { await fs.link(temp, target) } catch (err) {
      if (err.code === 'EEXIST') throw fail('DEST_EXISTS', 409)
      throw err
    }
  } finally {
    await fs.unlink(temp).catch(() => {})
  }
}

export function createFileCopy({ root, peerRequest, audit }) {
  const pending = new Map()
  let disposed = false

  function clear(id) {
    clearTimeout(pending.get(id)?.timer)
    pending.delete(id)
  }

  function refresh(id, entry) {
    clearTimeout(entry.timer)
    entry.timer = setTimeout(() => clear(id), IDLE_MS)
    entry.timer.unref()
  }

  async function read({ path: p, offset }) {
    const { buf, size } = await readSource(root, relative(p), offset)
    return offset === undefined ? { size, sha256: hash(buf) } : { size, offset, base64: buf.toString('base64') }
  }

  async function receive(peer, body) {
    const { action, transferId } = body || {}
    if (!peer || typeof transferId !== 'string' || !TRANSFER_ID.test(transferId)) throw fail('BAD_TRANSFER_ID')
    if (disposed) throw fail('COPY_UNAVAILABLE', 503)
    const id = `${peer}:${transferId}`
    if (action === 'start') {
      const p = relative(body.path)
      checkSize(body.size)
      if (typeof body.sha256 !== 'string' || !SHA256.test(body.sha256)) throw fail('BAD_SHA256')
      const target = await checkedPath(root, p, true)
      await absent(target)
      if (disposed) throw fail('COPY_UNAVAILABLE', 503)
      if (pending.has(id)) throw fail('TRANSFER_EXISTS', 409)
      if (pending.size >= MAX_PENDING) throw fail('COPY_BUSY', 429)
      const entry = { path: p, target, sha256: body.sha256, buf: Buffer.alloc(body.size), next: 0 }
      pending.set(id, entry)
      refresh(id, entry)
      return { next: 0 }
    }
    const entry = pending.get(id)
    if (entry?.committing) throw fail('COMMIT_IN_PROGRESS', 409)
    if (action === 'abort') {
      clear(id)
      return {}
    }
    if (!entry) throw fail('TRANSFER_MISSING', 404)
    if (action === 'chunk') {
      if (entry.next >= entry.buf.length || body.offset !== entry.next) throw fail('BAD_OFFSET', 409)
      const length = Math.min(CHUNK_BYTES, entry.buf.length - entry.next)
      decodeChunk(body.base64, length).copy(entry.buf, entry.next)
      entry.next += length
      refresh(id, entry)
      return { next: entry.next }
    }
    if (action !== 'commit') throw fail('BAD_COPY_ACTION')
    entry.committing = true
    clearTimeout(entry.timer)
    try {
      if (entry.next !== entry.buf.length || hash(entry.buf) !== entry.sha256) throw fail('COPY_INTEGRITY', 409)
      await publish(root, entry.path, entry.target, entry.buf)
      const result = { bytes: entry.buf.length, sha256: entry.sha256 }
      audit?.write?.({ dir: 'in', op: 'file.copy', peer, path: entry.path, bytes: result.bytes })
      return result
    } finally {
      clear(id)
    }
  }

  async function runCopy({ peer, direction, localPath, remotePath }) {
    if (typeof peer !== 'string' || !peer.trim()) throw fail('PEER_REQUIRED')
    if (direction !== 'push' && direction !== 'pull') throw fail('BAD_DIRECTION')
    if (typeof localPath !== 'string' || !path.isAbsolute(localPath)) throw fail('ABSOLUTE_LOCAL_PATH_REQUIRED')
    resolveInRoot(root, localPath)
    const p = relative(remotePath)
    const query = `${FILE_COPY_ROUTE}?path=${encodeURIComponent(p)}`

    async function request(route, body, method = 'POST') {
      let reply
      try { reply = await peerRequest(peer, route, body, 30_000, method) } catch {
        // Transport errors may include request bodies; never propagate them to the model.
        throw fail('COPY_LINK_ERROR')
      }
      if (reply.status === 200 && reply.json?.ok === true) return reply.json
      const code = reply.json?.error
      if (reply.status === 404 && (code === 'not_found' || !code)) {
        throw fail('COPY_UNSUPPORTED', 404, '对端不支持按路径复制，请升级对端 Fishnet')
      }
      const safeCode = typeof code === 'string' && /^[a-z_]{1,48}$/i.test(code) ? code : 'REMOTE_COPY_ERROR'
      throw fail(safeCode, reply.status, `对端文件复制失败 (${reply.status} ${safeCode})`)
    }

    let result
    if (direction === 'push') {
      const { buf } = await readSource(root, localPath)
      const transferId = randomUUID()
      const sha256 = hash(buf)
      const send = (action, data) => request(FILE_COPY_ROUTE, { action, transferId, ...data })
      let commitRequested = false
      try {
        const start = await send('start', { path: p, size: buf.length, sha256 })
        if (start.next !== 0) throw fail('BAD_OFFSET')
        for (let offset = 0; offset < buf.length; offset += CHUNK_BYTES) {
          const chunk = buf.subarray(offset, offset + CHUNK_BYTES)
          const reply = await send('chunk', { offset, base64: chunk.toString('base64') })
          if (reply.next !== offset + chunk.length) throw fail('BAD_OFFSET')
        }
        commitRequested = true
        const done = await send('commit')
        if (done.bytes !== buf.length || done.sha256 !== sha256) throw fail('COPY_INTEGRITY', 409, '对端回执不一致，请先核对目标')
        result = { bytes: done.bytes, sha256 }
      } catch (err) {
        if (!commitRequested && err.code !== 'COPY_UNSUPPORTED') await send('abort').catch(() => {})
        if (err.code === 'COPY_LINK_ERROR') {
          if (commitRequested) throw fail('COPY_RESULT_UNKNOWN', 502, '未收到提交回执；请先核对目标，不要直接重试')
          throw fail('COPY_INTERRUPTED', 502, '文件复制中断，尚未提交')
        }
        throw err
      }
    } else {
      const target = await checkedPath(root, localPath, true)
      await absent(target)
      const get = async (route) => {
        try { return await request(route, undefined, 'GET') } catch (err) {
          if (err.code !== 'COPY_LINK_ERROR') throw err
          throw fail('COPY_INTERRUPTED', 502, '文件复制中断，尚未写入目标')
        }
      }
      const { size, sha256 } = await get(query)
      checkSize(size)
      if (typeof sha256 !== 'string' || !SHA256.test(sha256)) throw fail('BAD_SHA256')
      const buf = Buffer.alloc(size)
      for (let offset = 0; offset < size; offset += CHUNK_BYTES) {
        const reply = await get(`${query}&offset=${offset}`)
        if (reply.size !== size || reply.offset !== offset) throw fail('SOURCE_CHANGED', 409)
        decodeChunk(reply.base64, Math.min(CHUNK_BYTES, size - offset)).copy(buf, offset)
      }
      if (hash(buf) !== sha256) throw fail('COPY_INTEGRITY', 409)
      await publish(root, localPath, target, buf)
      result = { bytes: size, sha256 }
    }
    audit?.write?.({ dir: 'out', op: 'file.copy', peer, direction, localPath, remotePath, bytes: result.bytes })
    return result
  }

  function dispose() {
    disposed = true
    for (const id of pending.keys()) clear(id)
  }

  return { runCopy, read, receive, dispose }
}
