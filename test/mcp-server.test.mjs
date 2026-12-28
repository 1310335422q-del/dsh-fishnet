/**
 * MCP stdio server 测试：
 *   - in-process 起一个 stub HTTP server 模拟 fishnet 的 /fishnet/api/*；
 *   - apiBase 指向 stub（未注入 fetchImpl，走全局 fetch）；
 *   - 直接驱动 handleMessage 纯函数 + 一条真实的换行分隔 stdio 流测试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { PassThrough } from 'node:stream'
import { createMcpServer, TOOL_DEFS } from '../lib/mcp/server.mjs'

/* ------------------------------------------------------------------ *
 * stub fishnet 面板 API
 * ------------------------------------------------------------------ */

/** 起一个 stub：返回 { apiBase, seen, close }；seen 记录每次请求便于断言。 */
async function startStub() {
  const seen = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const url = String(req.url || '')
      seen.push({ method: req.method, url, body: raw })
      const send = (code, obj) => {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(obj))
      }
      if (req.method === 'GET' && url === '/fishnet/api/status') {
        return send(200, { ok: true, version: 'stub-1.0', port: 39700 })
      }
      if (req.method === 'GET' && url === '/fishnet/api/peers') {
        return send(200, { ok: true, peers: [
          { id: 'peer-a', name: '设备A', addr: '10.0.0.2:40001' },
          { id: 'peer-b', name: '设备B', addr: '10.0.0.3:40002' },
        ] })
      }
      if (req.method === 'POST' && url === '/fishnet/api/exec') {
        const body = JSON.parse(raw || '{}')
        return send(200, { ok: true, peer: body.peer, cmd: body.cmd, stdout: 'hello-from-stub', exit: 0 })
      }
      if (req.method === 'POST' && url === '/fishnet/api/read') {
        return send(200, { ok: true, content: 'file-content-line1' })
      }
      if (req.method === 'POST' && url === '/fishnet/api/write') {
        return send(200, { ok: true, written: true })
      }
      // 故意的错误路径：list 返回 404 + error 字段
      if (req.method === 'POST' && url === '/fishnet/api/list') {
        return send(404, { ok: false, error: 'peer 不存在' })
      }
      if (req.method === 'POST' && url === '/fishnet/api/unpair') {
        return send(200, { ok: true, removed: true })
      }
      if (req.method === 'POST' && url === '/fishnet/api/invite-create') {
        return send(200, { ok: true, invite: { svg: '<svg><path/></svg>', ascii: '█', url: 'http://127.0.0.1:40000/fishnet/invite/tok', uri: 'fishnet://join?host=127.0.0.1&port=40000&token=tok' } })
      }
      if (req.method === 'POST' && url === '/fishnet/api/pair-join') {
        return send(200, { ok: true, peerId: 'peer-a', name: '设备A' })
      }
      return send(404, { ok: false, error: 'not_found' })
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  return {
    server,
    seen,
    apiBase: `http://127.0.0.1:${port}/fishnet/api`,
    close: () => new Promise((r) => server.close(r)),
  }
}

/** 组合一个接 stub 的 server 实例。 */
async function withStub(fn) {
  const stub = await startStub()
  try {
    return await fn(createMcpServer({ apiBase: stub.apiBase }), stub)
  } finally {
    await stub.close()
  }
}

const callTool = (mcp, name, args) => mcp.handleMessage({
  jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
})

const parseContent = (reply) => JSON.parse(reply.result.content[0].text)

/* ------------------------------------------------------------------ *
 * 用例
 * ------------------------------------------------------------------ */

test('initialize 握手：协议版本、capabilities、serverInfo 版本来自 package.json', async () => {
  await withStub(async (mcp) => {
    const r = await mcp.handleMessage({
      jsonrpc: '2.0', id: 'init-1', method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    })
    assert.equal(r.jsonrpc, '2.0')
    assert.equal(r.id, 'init-1')
    assert.equal(r.result.protocolVersion, '2024-11-05')
    assert.deepEqual(r.result.capabilities, { tools: {} })
    assert.equal(r.result.serverInfo.name, 'dsh-fishnet-mcp')
    // 版本应与本包 package.json 一致
    const { readFileSync } = await import('node:fs')
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    assert.equal(r.result.serverInfo.version, pkg.version)
  })
})

test('ping 与 initialized 通知', async () => {
  await withStub(async (mcp) => {
    const p = await mcp.handleMessage({ jsonrpc: '2.0', id: 7, method: 'ping' })
    assert.deepEqual(p.result, {})
    // 通知（无 id）：不产生应答
    const n1 = await mcp.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' })
    assert.equal(n1, null)
    const n2 = await mcp.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })
    assert.equal(n2, null)
  })
})

test('tools/list：9 个工具，schema 结构与必填字段正确', async () => {
  await withStub(async (mcp) => {
    const r = await mcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const tools = r.result.tools
    assert.equal(tools.length, 9)
    assert.deepEqual(tools.map((t) => t.name), [
      'fishnet_status', 'fishnet_peers', 'fishnet_exec', 'fishnet_read_file',
      'fishnet_write_file', 'fishnet_list_dir', 'fishnet_unpair',
      'fishnet_create_invite', 'fishnet_join_invite',
    ])
    for (const t of tools) {
      assert.equal(typeof t.description, 'string', `${t.name} 应有中文描述`)
      assert.ok(t.description.length > 8, `${t.name} 描述不应是空话`)
      assert.equal(t.inputSchema.type, 'object')
      assert.equal(typeof t.inputSchema.properties, 'object')
    }
    const byName = new Map(tools.map((t) => [t.name, t]))
    assert.deepEqual(byName.get('fishnet_exec').inputSchema.required, ['peer', 'cmd'])
    assert.deepEqual(byName.get('fishnet_write_file').inputSchema.required, ['peer', 'path', 'content'])
    assert.deepEqual(byName.get('fishnet_join_invite').inputSchema.required, ['urlOrUri'])
    assert.deepEqual(byName.get('fishnet_status').inputSchema.required, undefined)
    // 与内部清单一致（防止两份定义漂移）
    assert.deepEqual(TOOL_DEFS.map((t) => t.name), tools.map((t) => t.name))
  })
})

test('tools/call exec 成功：回传 stub 输出，且透传 peer/cmd/timeout', async () => {
  await withStub(async (mcp, stub) => {
    const r = await callTool(mcp, 'fishnet_exec', { peer: 'peer-a', cmd: 'uptime', timeout: 30 })
    assert.equal(r.result.isError, undefined)
    const out = parseContent(r)
    assert.equal(out.ok, true)
    assert.equal(out.stdout, 'hello-from-stub')
    assert.equal(out.exit, 0)
    const hit = stub.seen.find((s) => s.url === '/fishnet/api/exec')
    assert.equal(hit.method, 'POST')
    const body = JSON.parse(hit.body)
    assert.equal(body.peer, 'peer-a')
    assert.equal(body.cmd, 'uptime')
    assert.equal(body.timeout, 30)
  })
})

test('tools/call 其余工具：read/write/peers/unpair/invite-create/pair-join', async () => {
  await withStub(async (mcp) => {
    const peers = parseContent(await callTool(mcp, 'fishnet_peers', {}))
    assert.equal(peers.ok, true)
    assert.equal(peers.peers.length, 2)
    assert.equal(peers.peers[0].id, 'peer-a')

    const st = parseContent(await callTool(mcp, 'fishnet_status', {}))
    assert.equal(st.version, 'stub-1.0')

    const rd = parseContent(await callTool(mcp, 'fishnet_read_file', { peer: 'peer-a', path: 'a.txt' }))
    assert.equal(rd.content, 'file-content-line1')

    const wr = parseContent(await callTool(mcp, 'fishnet_write_file', { peer: 'peer-a', path: 'a.txt', content: 'hi' }))
    assert.equal(wr.ok, true)

    const up = parseContent(await callTool(mcp, 'fishnet_unpair', { peer: 'peer-b' }))
    assert.equal(up.ok, true)

    const inv = parseContent(await callTool(mcp, 'fishnet_create_invite', { minutes: 10 }))
    assert.ok(inv.invite.svg.includes('<svg'))
    assert.ok(inv.invite.ascii.includes('█'))

    const join = parseContent(await callTool(mcp, 'fishnet_join_invite', { urlOrUri: 'fishnet://join?token=tok' }))
    assert.equal(join.peerId, 'peer-a')
  })
})

test('API 404（/list 返回 error）→ isError:true 的 content，不抛异常', async () => {
  await withStub(async (mcp) => {
    const r = await callTool(mcp, 'fishnet_list_dir', { peer: 'ghost' })
    assert.equal(r.result.isError, true)
    const out = parseContent(r)
    assert.equal(out.ok, false)
    assert.equal(out.error, 'peer 不存在')
    assert.equal(out.status, 404)
  })
})

test('缺必填参数 → isError，且不发 HTTP 请求', async () => {
  await withStub(async (mcp, stub) => {
    const before = stub.seen.length
    const r = await callTool(mcp, 'fishnet_exec', { cmd: 'uptime' })
    assert.equal(r.result.isError, true)
    assert.match(r.result.content[0].text, /peer/)
    assert.equal(stub.seen.length, before, '不应产生额外 HTTP 调用')
  })
})

test('未知工具名 → 结果级 isError；未知 method → -32601', async () => {
  await withStub(async (mcp) => {
    const t = await callTool(mcp, 'fishnet_nope', {})
    assert.equal(t.result.isError, true)
    assert.match(t.result.content[0].text, /未知工具/)

    const m = await mcp.handleMessage({ jsonrpc: '2.0', id: 9, method: 'resources/list' })
    assert.equal(m.error.code, -32601)
    assert.equal(m.id, 9)
  })
})

test('坏 JSON 帧 → -32700（id 为 null）；畸形消息带 id → -32600', async () => {
  await withStub(async (mcp) => {
    // 直接走行处理路径验证 -32700：用注入流的方式做
    const input = new PassThrough()
    const output = new PassThrough()
    const runPromise = mcp.run({ input, output })
    input.write('not-json-at-all\n')
    input.end()
    await runPromise
    const out = output.read().toString()
    assert.match(out, /-32700/)
    assert.match(out, /Parse error/)

    // 畸形但带 id 的消息 → -32600
    const bad = await mcp.handleMessage({ jsonrpc: '2.0', id: 3 })
    assert.equal(bad.error.code, -32600)
  })
})

test('stdio 换行传输：initialize → tools/list → tools/call 全链路', async () => {
  await withStub(async (mcp) => {
    const input = new PassThrough()
    const output = new PassThrough()
    const runPromise = mcp.run({ input, output })
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) + '\n')
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n')
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'fishnet_exec', arguments: { peer: 'peer-a', cmd: 'ls' } } }) + '\n')
    input.end()
    await runPromise
    const lines = output.read().toString().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    // 通知不应产生应答：只有 3 条
    assert.equal(lines.length, 3)
    assert.equal(lines[0].id, 1)
    assert.equal(lines[0].result.protocolVersion, '2024-11-05')
    assert.equal(lines[1].id, 2)
    assert.equal(lines[1].result.tools.length, 9)
    assert.equal(lines[2].id, 3)
    assert.match(lines[2].result.content[0].text, /hello-from-stub/)
  })
})

test('bin/mcp-server.mjs 通过 node --check 语法检查', async () => {
  const { execFile } = await import('node:child_process')
  await new Promise((resolve, reject) => {
    execFile(process.execPath, ['--check', new URL('../bin/mcp-server.mjs', import.meta.url).pathname], (err) => {
      if (err) reject(err)
      else resolve()
    })
  })
})
