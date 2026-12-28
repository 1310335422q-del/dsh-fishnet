/**
 * 思考链账本：每条链的执笔人（writer）、租约、镜像进度。
 *
 * 落盘一个 JSON（<DSH_HOME>/fishnet/sync/chains.json），写入走临时文件 + rename，
 * 避免半截文件把整个同步子系统带崩。
 */
import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_LEASE_MS } from './protocol.js'

export function createChainStore(dir, logger) {
  const file = path.join(dir, 'chains.json')
  let data = { chains: {} }
  try {
    fs.mkdirSync(dir, { recursive: true })
    if (fs.existsSync(file)) data = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!data.chains || typeof data.chains !== 'object') data = { chains: {} }
  } catch (err) {
    logger?.warn?.(`fishnet sync: 账本读取失败（按空账本启动）: ${err.message}`)
    data = { chains: {} }
  }

  let timer = null
  const flush = () => {
    timer = null
    try {
      fs.mkdirSync(dir, { recursive: true })
      const tmp = file + '.' + process.pid + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
      fs.renameSync(tmp, file)
    } catch (err) {
      logger?.warn?.(`fishnet sync: 账本写入失败: ${err.message}`)
    }
  }
  const save = () => {
    if (timer) return
    timer = setTimeout(flush, 300)
    timer.unref?.()
  }

  return {
    get: (id) => data.chains[id] || null,
    list: () => Object.values(data.chains),
    patch(id, patch) {
      const prev = data.chains[id] || { chainId: id, createdAt: Date.now() }
      data.chains[id] = { ...prev, ...patch, updatedAt: Date.now() }
      save()
      return data.chains[id]
    },
    remove(id) {
      delete data.chains[id]
      save()
    },
    flushNow: () => { if (timer) { clearTimeout(timer); flush() } },
  }
}

/** 当前是否可写：我是 writer，且租约没过期（过期视为可被接管，但本机仍可续写）。 */
export function canWrite(rec, deviceId) {
  return !!rec && rec.writer === deviceId
}

/** 别人能不能接管：对方 writer 的租约已过期，或强制接管。 */
export function claimable(rec, now = Date.now()) {
  if (!rec) return true
  return !rec.writer || rec.leaseUntil <= now
}

/** 计算新的租约时间。 */
export function nextLease(now = Date.now(), ttl = DEFAULT_LEASE_MS) {
  return now + ttl
}
