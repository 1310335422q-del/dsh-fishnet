/**
 * 事件流 SSE：in-process 起真实 transport（listenWithFallback）做端到端验证。
 *
 * 覆盖：
 *   1. cursor 续传：先 append 存量，连接先收到存量帧，再 append 立刻推新帧；
 *   2. 心跳注释行（: ping）按 pingSec 出现；
 *   3. 客户端断开后服务端无残留监听者（subscriberCount 归零）；
 *   4. 未配置流 404 / 非法 cursor 400 / streamAllow 白名单外 403；
 *   5. 对端入口（/fishnet/stream/events）需要签名，签名通过后可正常收流。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { listenWithFallback } from '../lib/transport.js'
import { createStreamStore } from '../lib/streams.js'
import { createTrustStore } from '../lib/trust.js'
import { createAuth } from '../lib/security.js'
import { makeKey, makeNonce, signV2 } from '../lib/crypto.js'

/** 与 index.js/v09.js 相同的回环判定。 */
const isLoopback = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress || '')

/**
 * 起一个最小 fishnet 节点：真实 transport + 真实 stream store / trust / auth，
 * 挂与 index.js 相同的两条 SSE 路由（对端签名入口 + 面板回环入口）。
 */
async function startNode({ streamAllow = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-sse-'))
  const store = createStreamStore({ stateDir: dir, allowed: streamAllow })
  const trust = createTrustStore(path.join(dir, 'trust.json'))
  const auth = createAuth({ trust })
  const peerKey = makeKey() // 对端用来签名的那把（存进它的 trust 记录）
  const peerId = randomUUID()
  trust.put(peerId, { name: '对端A', peerKey, myKey: makeKey(), role: 'operator' })
  const routes = {
    // 与 lib/index.js 保持同形：对端入口走签名 + stream 角色
    'GET /fishnet/stream/events': (req, res) => {
      const a = auth.verify(req, '')
      if (!a.ok) return res.writeHead(a.status || 403).end(JSON.stringify({ error: a.code || 'untrusted_peer' }))
      return store.sse(req, res)
    },
    // 面板入口：transport 层已挡非回环，这里不再验签
    'GET /fishnet/api/stream/events': (req, res) => store.sse(req, res),
  }
  const transport = await listenWithFallback({ start: 0, range: 1, routes })
  const port = transport.server.address().port
  return {
    port, store, trust, peerId, peerKey, dir,
    close: () => transport.close(),
  }
}

/** 对端 GET 签名头：与 transport.signHeaders 同构（GET 签空 body）。 */
function signedHeaders(node) {
  const ts = Date.now()
  const nonce = makeNonce()
  return {
    'x-fishnet-id': node.peerId,
    'x-fishnet-ts': String(ts),
    'x-fishnet-nonce': nonce,
    'x-fishnet-key-v2': signV2(node.peerKey, ts, nonce, ''),
  }
}

/** 把已收到的 SSE 文本切成完整帧（\n\n 结尾）；返回帧数组与未完结的尾巴。 */
function splitFrames(text) {
  const parts = text.split('\n\n')
  const tail = parts.pop() || ''
  const frames = []
  for (const block of parts) {
    if (!block.trim()) continue
    const lines = block.split('\n')
    const idLine = lines.find((l) => l.startsWith('id: '))
    const dataLine = lines.find((l) => l.startsWith('data: '))
    frames.push({
      id: idLine ? Number(idLine.slice(4)) : null,
      data: dataLine ? dataLine.slice(6) : null,
      comment: lines.every((l) => l.startsWith(':')),
    })
  }
  return { frames, tail }
}

/** SSE 流式读客户端：共享同一个 body 迭代器，按帧谓词等待。 */
class SSEClient {
  constructor(res) {
    this.iter = res.body[Symbol.asyncIterator]()
    this.text = ''
  }

  /** 等到谓词满足为止；超时抛错（带已收内容，方便定位）。 */
  async readUntil(pred, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const { frames } = splitFrames(this.text)
      if (pred(frames)) return frames
      const left = deadline - Date.now()
      if (left <= 0) throw new Error(`等待 SSE 帧超时，已收到: ${JSON.stringify(this.text.slice(-400))}`)
      const loser = new Promise((resolve) => setTimeout(() => resolve(null), left))
      const step = await Promise.race([this.iter.next(), loser])
      if (step === null) throw new Error(`等待 SSE 帧超时，已收到: ${JSON.stringify(this.text.slice(-400))}`)
      if (step.done) throw new Error(`SSE 连接提前结束，已收到: ${JSON.stringify(this.text.slice(-400))}`)
      this.text += Buffer.from(step.value).toString()
    }
  }
}

const getUrl = (node, query) => `http://127.0.0.1:${node.port}/fishnet/api/stream/events?${query}`

/**
 * 打开一条 SSE 连接（AbortController 版）。
 * 注意：断开必须用 ac.abort() —— body.cancel() 在 keep-alive 连接上可能只是
 * 丢弃数据而不关 socket，服务端就看不到断开，退订测试也就无从谈起。
 */
async function openSSE(node, query) {
  const ac = new AbortController()
  const res = await fetch(getUrl(node, query), { signal: ac.signal })
  return { res, ac, client: new SSEClient(res) }
}

/** 断开连接并等服务端处理 socket close（退订是异步的）。 */
async function dropConn(ac) {
  ac.abort()
  await new Promise((r) => setTimeout(r, 400))
}

test('SSE：先补存量再推增量（cursor 续传）', async () => {
  const node = await startNode()
  try {
    // 先落三条存量，再连接
    node.store.append('watch', [
      { kind: 'a', title: 'one' },
      { kind: 'b', title: 'two' },
      { kind: 'c', title: 'three' },
    ])
    const { res, ac, client } = await openSSE(node, 'stream=watch&cursor=0')
    assert.equal(res.status, 200)
    assert.match(String(res.headers.get('content-type')), /text\/event-stream/)
    // 存量：seq 1..3（retry 首帧没有 id，事件断言只看带 id 的帧）
    const first = await client.readUntil((f) => f.filter((x) => x.id !== null).length >= 3)
    const firstEvents = first.filter((x) => x.id !== null)
    assert.deepEqual(firstEvents.map((f) => f.id), [1, 2, 3])
    assert.equal(JSON.parse(firstEvents[0].data).title, 'one')
    // 连接保持期间 append：应立刻推过来（不经过长轮询）
    node.store.append('watch', [
      { kind: 'd', title: 'four' },
      { kind: 'e', title: 'five' },
    ])
    const more = await client.readUntil((f) => f.filter((x) => x.id !== null).length >= 5)
    const moreEvents = more.filter((x) => x.id !== null)
    assert.deepEqual(moreEvents.slice(3).map((f) => f.id), [4, 5])
    assert.equal(JSON.parse(moreEvents[4].data).title, 'five')
    // 存量补发与实时推送之间没有重号/漏号
    assert.deepEqual(moreEvents.map((f) => f.id), [1, 2, 3, 4, 5])
    await dropConn(ac)
  } finally {
    node.close()
  }
})

test('SSE：心跳注释行按 pingSec 出现', async () => {
  const node = await startNode()
  try {
    node.store.append('watch', [{ kind: 'x', title: 'hello' }])
    // pingSec=1 加快心跳（默认 15s，测试等不起）
    const { res, ac, client } = await openSSE(node, 'stream=watch&cursor=0&pingSec=1')
    await client.readUntil((f) => f.some((x) => x.id === 1))
    const frames = await client.readUntil((f) => f.some((x) => x.comment), 8000)
    assert.ok(frames.some((x) => x.comment), '应出现 ": ping" 心跳注释帧')
    await dropConn(ac)
  } finally {
    node.close()
  }
})

test('SSE：断开后服务端无残留监听者（防泄漏）', async () => {
  const node = await startNode()
  try {
    node.store.append('watch', [{ kind: 'x', title: 'before' }])
    const ac = new AbortController()
    const res = await fetch(getUrl(node, 'stream=watch&cursor=0'), { signal: ac.signal })
    const client = new SSEClient(res)
    await client.readUntil((f) => f.some((x) => x.id === 1))
    assert.equal(node.store.subscriberCount('watch'), 1, '连接期间应有 1 个常驻订阅者')
    // 客户端断开：连接必须触发服务端退订（handler 挂住直到 close，currentReq 才保留）
    await dropConn(ac)
    assert.equal(node.store.subscriberCount('watch'), 0, '断开后必须退订，不能残留监听者')
    // 断开后再 append 不应投递给任何人（无残留）；再连一次验证流仍可用
    node.store.append('watch', [{ kind: 'y', title: 'after' }])
    // 本流只有 2 个事件（seq 1 before / seq 2 after）：从 cursor=1 续传应收到 seq 2
    const ac2 = new AbortController()
    const res2 = await fetch(getUrl(node, 'stream=watch&cursor=1'), { signal: ac2.signal })
    const client2 = new SSEClient(res2)
    const frames = await client2.readUntil((f) => f.some((x) => x.id === 2))
    assert.equal(JSON.parse(frames[frames.length - 1].data).title, 'after')
    await dropConn(ac2)
  } finally {
    node.close()
  }
})

test('SSE：未配置流 404 / 非法 cursor 400', async () => {
  const node = await startNode()
  try {
    node.store.append('watch', [{ kind: 'x' }])
    // 流从未写过 → 404（面板据此显示「事件流未启用」）
    let res = await fetch(getUrl(node, 'stream=ghost&cursor=0'))
    assert.equal(res.status, 404)
    assert.equal((await res.json()).error, 'stream_not_found')
    // cursor 非法 → 400
    res = await fetch(getUrl(node, 'stream=watch&cursor=abc'))
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error, 'bad_cursor')
    // cursor 为负 → 400
    res = await fetch(getUrl(node, 'stream=watch&cursor=-1'))
    assert.equal(res.status, 400)
  } finally {
    node.close()
  }
})

test('SSE：streamAllow 白名单外的流 403', async () => {
  const node = await startNode({ streamAllow: ['watch'] })
  try {
    node.store.append('watch', [{ kind: 'x' }])
    // 不真的写 other 流：append 本身会被 assertName 拦（403），这里直接请求验证 SSE 路径
    const res = await fetch(getUrl(node, 'stream=other&cursor=0'))
    assert.equal(res.status, 403)
    // 白名单内的照常
    const okAc = new AbortController()
    const ok = await fetch(getUrl(node, 'stream=watch&cursor=0'), { signal: okAc.signal })
    assert.equal(ok.status, 200)
    await dropConn(okAc)
  } finally {
    node.close()
  }
})

test('SSE：对端入口需要签名，签名通过后可正常收流', async () => {
  const node = await startNode()
  try {
    node.store.append('watch', [{ kind: 'x', title: 'signed' }])
    // 无签名头 → 403
    const no = await fetch(`http://127.0.0.1:${node.port}/fishnet/stream/events?stream=watch&cursor=0`)
    assert.equal(no.status, 403)
    // 带正确 v2 签名 → 200 + 存量帧
    const ac = new AbortController()
    const res = await fetch(`http://127.0.0.1:${node.port}/fishnet/stream/events?stream=watch&cursor=0`, {
      headers: signedHeaders(node),
      signal: ac.signal,
    })
    assert.equal(res.status, 200)
    const client = new SSEClient(res)
    const frames = await client.readUntil((f) => f.some((x) => x.id === 1))
    // frames[0] 是 retry 帧（无 id/data），事件帧从带 id 的里找
    const event = frames.find((x) => x.id !== null)
    assert.equal(JSON.parse(event.data).title, 'signed')
    await dropConn(ac)
  } finally {
    node.close()
  }
})
