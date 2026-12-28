import fs from 'node:fs'
import path from 'node:path'

function safeRead(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

export function createNetworkPeerCache(file, logger) {
  const cacheFile = path.resolve(file)
  let data = safeRead(cacheFile) || { version: 1, networkId: '', peers: [] }
  if (!Array.isArray(data.peers)) data.peers = []

  const save = () => {
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true, mode: 0o700 })
      const temp = `${cacheFile}.${process.pid}.tmp`
      fs.writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600 })
      fs.renameSync(temp, cacheFile)
    } catch (err) {
      logger?.warn?.(`fishnet network peer cache write failed: ${err.message}`)
    }
  }

  return {
    file: cacheFile,
    get networkId() { return data.networkId || '' },
    setNetwork(networkId) { data.networkId = String(networkId || ''); save() },
    list() { return data.peers.map((peer) => ({ ...peer })) },
    replace(peers, networkId = data.networkId) {
      data = { version: 1, networkId: String(networkId || ''), peers: Array.isArray(peers) ? peers : [] }
      save()
      return this.list()
    },
    upsert(peer) {
      if (!peer?.id) throw new Error('network peer id required')
      const index = data.peers.findIndex((item) => item.id === peer.id)
      if (index < 0) data.peers.push({ ...peer })
      else data.peers[index] = { ...data.peers[index], ...peer }
      save()
      return { ...data.peers[index < 0 ? data.peers.length - 1 : index] }
    },
    remove(id) {
      data.peers = data.peers.filter((peer) => peer.id !== id)
      save()
    },
  }
}

