/**
 * 二进制文件传输：截图、音频片段这类内容不能走 readText（会被 UTF-8 解码弄坏）。
 * 统一用 base64 分块，单块 256KB，整文件有 sha256 校验。
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { resolveInRoot } from './files.js'

export const CHUNK_BYTES = 256 * 1024
export const MAX_FILE_BYTES = 16 * 1024 * 1024

const fail = (message, status = 400, code = 'FILE_ERROR') => {
  const err = new Error(message)
  err.status = status
  err.code = code
  return err
}

async function hashFile(target) {
  const buf = await fs.readFile(target)
  return createHash('sha256').update(buf).digest('hex')
}

export async function statBinary(root, p) {
  const target = resolveInRoot(root, p)
  const st = await fs.stat(target)
  if (!st.isFile()) throw fail('not a file', 400, 'NOT_FILE')
  return { path: target, size: st.size, mtime: st.mtimeMs, sha256: await hashFile(target) }
}

/**
 * @param {string} root
 * @param {string} p
 * @param {{offset?:number, len?:number}} [opts]
 */
export async function readBinaryChunk(root, p, { offset = 0, len = CHUNK_BYTES } = {}) {
  const target = resolveInRoot(root, p)
  const st = await fs.stat(target)
  if (!st.isFile()) throw fail('not a file', 400, 'NOT_FILE')
  const start = Math.max(0, Math.floor(Number(offset) || 0))
  const take = Math.max(1, Math.min(Math.floor(Number(len) || CHUNK_BYTES), CHUNK_BYTES))
  if (start >= st.size) {
    return { path: target, size: st.size, offset: start, next: st.size, eof: true, base64: '', sha256: await hashFile(target) }
  }
  const fh = await fs.open(target, 'r')
  try {
    const buf = Buffer.alloc(Math.min(take, st.size - start))
    const { bytesRead } = await fh.read(buf, 0, buf.length, start)
    const body = buf.subarray(0, bytesRead)
    return {
      path: target,
      size: st.size,
      offset: start,
      next: start + bytesRead,
      eof: start + bytesRead >= st.size,
      base64: body.toString('base64'),
      sha256: await hashFile(target),
    }
  } finally {
    await fh.close()
  }
}

/**
 * 分块写入；offset=0 会截断重写，final=true 时校验 sha256 并截断到实际长度。
 * @param {string} root
 * @param {string} p
 * @param {{offset?:number, base64?:string, final?:boolean, sha256?:string, maxBytes?:number}} opts
 */
export async function writeBinaryChunk(root, p, { offset = 0, base64 = '', final = false, sha256 = '', maxBytes = MAX_FILE_BYTES } = {}) {
  const target = resolveInRoot(root, p)
  const start = Math.max(0, Math.floor(Number(offset) || 0))
  const buf = Buffer.from(String(base64 || ''), 'base64')
  if (buf.length > CHUNK_BYTES) throw fail(`chunk too large (${buf.length} > ${CHUNK_BYTES})`, 413, 'CHUNK_TOO_LARGE')
  const end = start + buf.length
  if (end > maxBytes) throw fail(`file too large (${end} > ${maxBytes})`, 413, 'FILE_TOO_LARGE')

  await fs.mkdir(path.dirname(target), { recursive: true })
  let fh
  try {
    if (start === 0) fh = await fs.open(target, 'w')
    else {
      let exists = true
      try { await fs.stat(target) } catch { exists = false }
      if (!exists) throw fail(`offset gap (${start} > 0, file missing)`, 409, 'OFFSET_GAP')
      fh = await fs.open(target, 'r+')
      const st = await fh.stat()
      if (start > st.size) throw fail(`offset gap (${start} > ${st.size})`, 409, 'OFFSET_GAP')
    }
    if (buf.length) await fh.write(buf, 0, buf.length, start)
    if (final) await fh.truncate(end)
    const st = await fh.stat()
    let digest = ''
    if (final) {
      await fh.close()
      fh = null
      digest = await hashFile(target)
      if (sha256 && String(sha256).toLowerCase() !== digest) {
        throw fail(`sha256 mismatch (${digest} != ${sha256})`, 409, 'HASH_MISMATCH')
      }
    }
    return { path: target, bytes: buf.length, size: st.size, next: end, eof: final, sha256: digest }
  } finally {
    if (fh) await fh.close()
  }
}
