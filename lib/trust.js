import fs from 'node:fs'
import path from 'node:path'

/**
 * 信任表：JSON 文件，记录 { id: { name, peerKey, myKey, pairedAt } }。
 * peerKey 用来验证对方签名，myKey 用来给自己的请求签名。
 */
export function createTrustStore(file, logger) {
  let data = { peers: {} }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    // 升级/误清空恢复点（0.21.0）：主文件缺失但留有 .bak 时自动回滚上一代，
    // 避免"升级重装后密钥全丢、所有链路 UNTRUSTED_PEER"。
    if (!fs.existsSync(file) && fs.existsSync(`${file}.bak`)) {
      fs.copyFileSync(`${file}.bak`, file)
      logger?.warn?.('fishnet 信任表主文件缺失，已从 trust.json.bak 恢复上一代')
    }
    if (fs.existsSync(file)) data = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    logger?.warn?.(`fishnet 信任表读取失败: ${e.message}`)
  }
  // 只有一侧密钥的记录是配对进行中的半成品，不能算“已配对”，也无法验签。
  // 旧版本曾把申请方的 myKey 提前写进 trust，升级时清掉，避免状态假阳性。
  const complete = (rec) => Boolean(rec && rec.peerKey && rec.myKey)
  if (!data.peers || typeof data.peers !== 'object') data.peers = {}
  for (const [id, rec] of Object.entries(data.peers)) {
    if (!complete(rec)) delete data.peers[id]
  }

  const save = () => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      // 先保留上一代作恢复点，再 tmp + rename 原子落盘，进程被杀也不会留下半截 JSON。
      try { if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`) } catch { /* 备份失败不阻断 */ }
      const tmp = `${file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
      fs.renameSync(tmp, file)
    } catch (e) {
      logger?.warn?.(`fishnet 信任表写入失败: ${e.message}`)
    }
  }

  const pruneExpired = () => {
    const now = Date.now()
    let changed = false
    for (const [id, rec] of Object.entries(data.peers || {})) {
      const expiresAt = Number(rec?.expiresAt) || 0
      if (expiresAt > 0 && now >= expiresAt) {
        delete data.peers[id]
        changed = true
      }
    }
    if (changed) save()
  }

  return {
    get(id) { pruneExpired(); const rec = data.peers[id]; return complete(rec) ? rec : null },
    list() {
      pruneExpired()
      return Object.entries(data.peers).filter(([, v]) => complete(v)).map(([id, v]) => ({ id, ...v }))
    },
    put(id, patch) {
      data.peers[id] = { ...(data.peers[id] || {}), ...patch, pairedAt: Date.now() }
      save()
    },
    remove(id) { delete data.peers[id]; save() },
  }
}
