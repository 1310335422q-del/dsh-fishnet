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
    if (fs.existsSync(file)) data = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    logger?.warn?.(`fishnet 信任表读取失败: ${e.message}`)
  }

  const save = () => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 })
    } catch (e) {
      logger?.warn?.(`fishnet 信任表写入失败: ${e.message}`)
    }
  }

  return {
    get(id) { return data.peers[id] || null },
    list() { return Object.entries(data.peers).map(([id, v]) => ({ id, ...v })) },
    put(id, patch) {
      data.peers[id] = { ...(data.peers[id] || {}), ...patch, pairedAt: Date.now() }
      save()
    },
    remove(id) { delete data.peers[id]; save() },
  }
}
