import path from 'node:path'
import { resolveInRoot } from './files.js'

/**
 * 共享目录声明（网络邻居入口清单）。
 * 语义定位：这只是「可见性声明层」——声明的目录表示愿意让配对设备在邻居页浏览；
 * 真正的读写权限仍由现有 roleAllows('file.read'/'file.write') + root 沙箱执行。
 * 本模块是纯函数集合，fs 仅通过参数注入（默认 node:fs），便于测试。
 */

/**
 * 归一化 shares 配置：
 * - path trim，空 path 项直接丢弃
 * - 相对路径解析为绝对路径；root 非空时必须落在 resolveInRoot(root, path) 内，越界项丢弃并记 warning
 * - name 空则取目录 basename；read/write 布尔默认 true/false
 * - 每项附 exists（fs.existsSync && isDirectory 判定；目录不存在保留 exists:false）
 * 返回 { shares, warnings }。
 */
export async function normalizeShares(config, { root = '', fs } = {}) {
  // fs 可注入（测试用假 existsSync）；未注入时默认 node:fs
  const fsMod = fs ?? await import('node:fs')
  const fso = fsMod?.default ?? fsMod
  const raw = Array.isArray(config) ? config : []
  const shares = []
  const warnings = []
  for (const item of raw) {
    const p = typeof item?.path === 'string' ? item.path.trim() : ''
    if (!p) continue // 空 path 声明丢弃
    let abs
    try {
      abs = root ? resolveInRoot(root, p) : path.resolve(p)
    } catch (err) {
      if (err?.code === 'outside_root') {
        warnings.push(`共享目录越界丢弃：${p}（不在 root 沙箱内）`)
        continue
      }
      throw err
    }
    if (root && path.resolve(root) === abs) {
      // 共享 root 本身视为整根入口，允许保留（与 resolveInRoot 语义一致）
    }
    let exists = false
    try {
      exists = fso.existsSync(abs) && fso.statSync(abs).isDirectory()
    } catch { exists = false }
    const read = item?.read === undefined ? true : Boolean(item.read)
    const write = item?.write === undefined ? false : Boolean(item.write)
    const name = typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : path.basename(abs) || abs
    shares.push({ path: abs, name, read, write, exists })
  }
  return { shares, warnings }
}

/**
 * 对外 JSON 清单：只含 {name, path, read, write, exists}，按 name 排序。
 * 声明为空返回 []（向后兼容：不声明=和旧版完全一致）。
 */
export function sharesManifest(shares) {
  const list = Array.isArray(shares) ? shares : []
  if (list.length === 0) return []
  return list
    .map((s) => ({
      name: String(s?.name ?? ''),
      path: String(s?.path ?? ''),
      read: Boolean(s?.read),
      write: Boolean(s?.write),
      exists: Boolean(s?.exists),
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * 判断 absPath 是否落在某个 read=true 的共享目录内。
 * 前缀匹配 + 路径边界校验（共享目录 path 本身算命中；'dir' + 'base' 必须以分隔符衔接，
 * 防 /data 与 /database 误配）。返回命中项或 null。
 */
export function matchShare(shares, absPath) {
  const list = Array.isArray(shares) ? shares : []
  if (!absPath) return null
  const target = path.resolve(absPath)
  for (const s of list) {
    if (!s?.read) continue
    const base = path.resolve(s.path)
    if (target === base) return s
    const prefix = base.endsWith(path.sep) ? base : base + path.sep
    if (target.startsWith(prefix)) return s
  }
  return null
}
