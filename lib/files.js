import fs from 'node:fs/promises'
import path from 'node:path'

/** 把相对路径限制在 root 内，越界抛 403 */
export function resolveInRoot(root, p = '') {
  const base = path.resolve(root)
  const target = path.resolve(base, p || '.')
  // base 自带分隔符结尾（如 root:'/' 解析为 '/'，Windows 盘符 'C:\'）时不能再拼一层，
  // 否则 base+'/' 变成 '//'，任何子路径都会被误判为越界（403 path outside root）。
  const prefix = base.endsWith(path.sep) ? base : base + path.sep
  if (target !== base && !target.startsWith(prefix)) {
    const err = new Error('path outside root')
    err.status = 403
    err.code = 'outside_root'
    throw err
  }
  return target
}

export async function readText(root, p, maxBytes = 200_000) {
  const target = resolveInRoot(root, p)
  const st = await fs.stat(target)
  if (!st.isFile()) {
    const err = new Error('not a file'); err.status = 400; throw err
  }
  const limit = Math.max(1, Math.min(Number(maxBytes) || 200_000, 1_000_000))
  const fh = await fs.open(target, 'r')
  try {
    const buf = Buffer.alloc(Math.min(st.size, limit))
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    return {
      path: target,
      size: st.size,
      truncated: st.size > bytesRead,
      content: buf.subarray(0, bytesRead).toString('utf8'),
    }
  } finally {
    await fh.close()
  }
}

export async function writeText(root, p, content) {
  const target = resolveInRoot(root, p)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, String(content ?? ''), 'utf8')
  const st = await fs.stat(target)
  return { path: target, bytes: st.size }
}

export async function listDir(root, p = '', limit = 200) {
  const target = resolveInRoot(root, p)
  const entries = await fs.readdir(target, { withFileTypes: true })
  const rows = []
  for (const e of entries.slice(0, Math.max(1, Math.min(Number(limit) || 200, 1000)))) {
    const full = path.join(target, e.name)
    let size = 0
    let mtime = 0
    try {
      const st = await fs.stat(full)
      size = st.size
      mtime = st.mtimeMs
    } catch {}
    rows.push({ name: e.name, dir: e.isDirectory(), size, mtime })
  }
  rows.sort((a, b) => b.mtime - a.mtime)
  return { path: target, entries: rows }
}
