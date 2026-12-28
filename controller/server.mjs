import http from 'node:http'
import process from 'node:process'
import { WebSocketServer } from 'ws'
import { createNetworkController } from '../lib/network-controller.js'
import { createRelayServer } from '../lib/relay-server.js'

const networkId = process.env.FISHNET_NETWORK_ID || 'default'
const joinCode = process.env.FISHNET_JOIN_CODE || ''
const adminToken = process.env.FISHNET_ADMIN_TOKEN || ''
const host = process.env.FISHNET_HOST || '127.0.0.1'
const port = Number(process.env.FISHNET_PORT || 39750)
const storeFile = process.env.FISHNET_STORE || './data/fishnet-controller.json'
const relayUrl = process.env.FISHNET_RELAY_URL || ''
const pilot = process.env.FISHNET_READ_ONLY_PILOT === '1'

if (process.env.NODE_ENV === 'production' && (adminToken.length < 32 || (!pilot && joinCode.length < 32))) {
  throw new Error('Production requires a strong admin token and either a strong join code or an approval-only pilot')
}

const controller = createNetworkController({
  networkId,
  joinCode,
  adminToken,
  storeFile,
  logger: console,
  relayUrl,
  pilot,
})
const relay = createRelayServer({
  validateHello: controller.validateRelayHello,
  logger: console,
  ...(pilot ? {
    allowRequest: (frame) => frame.method === 'GET' &&
      (frame.route === '/fishnet/hello' || frame.route === '/fishnet/healthz') &&
      (frame.body === undefined || frame.body === ''),
    maxPeers: 32,
    maxFrameBytes: 64 * 1024,
    maxSessions: 64,
    maxSessionsPerPeer: 4,
  } : {}),
})

const server = http.createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, networkId, peers: relay.peers.size }))
    return
  }
  controller.handler(req, res)
})

const websocket = new WebSocketServer({ server, path: '/v1/relay', maxPayload: pilot ? 64 * 1024 : 4 * 1024 * 1024 })
const alive = new WeakSet()
websocket.on('connection', (socket) => {
  alive.add(socket)
  socket.on('pong', () => alive.add(socket))
  relay.attach(socket)
})
const keepalive = setInterval(() => {
  for (const socket of websocket.clients) {
    if (!alive.delete(socket)) socket.terminate()
    else if (socket.readyState === 1) socket.ping()
  }
}, 25000)
keepalive.unref()
websocket.on('error', (error) => console.error('[fishnet relay]', error))

server.listen(port, host, () => {
  console.log(`fishnet controller listening on http://${host}:${port}`)
  console.log(`network=${networkId} relay=/v1/relay store=${storeFile}`)
})

function shutdown(signal) {
  console.log(`fishnet controller shutting down (${signal})`)
  clearInterval(keepalive)
  for (const socket of websocket.clients) socket.terminate()
  websocket.close()
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(1), 5000).unref()
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
