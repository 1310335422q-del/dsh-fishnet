import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { makeKey, makeNonce, sign, signV2 } from '../lib/crypto.js'
import { createFileCopy, FILE_COPY_ROUTE as COPY_URI } from '../lib/file-copy.js'
import { createAuth } from '../lib/security.js'
import { registerTools } from '../lib/tools.js'
import { listenWithFallback } from '../lib/transport.js'
import { mountV09 } from '../lib/v09.js'

const digest = (content) => createHash('sha256').update(content).digest('hex')
const readUri = (file) => `${COPY_URI}?path=${encodeURIComponent(file)}`
const absent = (file) => assert.rejects(fs.lstat(file), { code: 'ENOENT' })

const readBody = (req) => new Promise((resolve, reject) => {
  let raw = ''
  req.on('data', (chunk) => { raw += chunk })
  req.on('end', () => resolve(raw))
  req.on('error', reject)
})

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'fishnet-copy-'))
  const localRoot = path.join(dir, 'local')
  const remoteRoot = path.join(dir, 'remote')
  let local, remote, transport
  t.after(async () => {
    try {
      await transport?.close()
      await local?.dispose()
      await remote?.dispose()
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
  await Promise.all([fs.mkdir(localRoot), fs.mkdir(remoteRoot)])

  const trust = new Map([
    ['client', { id: 'client', role: 'operator', peerKey: makeKey() }],
    ['reader', { id: 'reader', role: 'admin', scopes: ['file.read'], peerKey: makeKey() }],
    ['writer', { id: 'writer', role: 'admin', scopes: ['file.write'], peerKey: makeKey() }],
  ])
  const auditEntries = []
  const audit = { write: (entry) => auditEntries.push(entry) }
  remote = createFileCopy({ root: remoteRoot, audit })
  const routes = {}
  mountV09(routes, { auth: createAuth({ trust, requireV2ForWrite: true }), fileCopy: remote, audit, readBody })
  transport = await listenWithFallback({ start: 0, range: 1, routes })
  const origin = `http://127.0.0.1:${transport.server.address().port}`

  const request = async (endpoint, body, { sender = 'client', method = body === undefined ? 'GET' : 'POST', timeoutMs = 5000, legacy = false } = {}) => {
    const raw = body === undefined ? '' : JSON.stringify(body)
    const headers = { 'x-fishnet-id': sender, connection: 'close' }
    const key = trust.get(sender)?.peerKey
    if (key && legacy) headers['x-fishnet-key'] = sign(key, raw)
    else if (key) {
      const ts = Date.now()
      const nonce = makeNonce()
      headers['x-fishnet-ts'] = String(ts)
      headers['x-fishnet-nonce'] = nonce
      headers['x-fishnet-key-v2'] = signV2(key, ts, nonce, raw)
    }
    if (method === 'POST') headers['content-type'] = 'application/json'
    const res = await fetch(origin + endpoint, {
      method, headers, body: method === 'GET' ? undefined : raw,
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    return { status: res.status, json: JSON.parse(text), text }
  }

  // An interceptor can inject transport errors or bad bytes without replacing either copy engine.
  const wire = { request }
  local = createFileCopy({ root: localRoot, audit, peerRequest(peer, endpoint, body, timeoutMs, method = 'POST') {
    assert.equal(peer, 'remote')
    return wire.request(endpoint, body, { method, timeoutMs })
  } })
  const copy = (direction, localPath, remotePath) => local.runCopy({ peer: 'remote', direction, localPath, remotePath })
  return { dir, localRoot, remoteRoot, local, copy, request, wire, auditEntries }
}

function assertReceipt(result, content) {
  assert.equal(result.bytes, content.length)
  assert.equal(result.sha256, digest(content))
}

test('file copy pushes and pulls 1 MiB and 10 MiB over signed HTTP; empty files also work', async (t) => {
  const { localRoot, remoteRoot, copy, request, wire } = await fixture(t)
  for (const mib of [1, 10]) {
    const bytes = randomBytes(mib * 1024 * 1024)
    const localSource = path.join(localRoot, `source-${mib}.bin`)
    const remoteFile = `样本 & #${mib}.bin`
    const localTarget = path.join(localRoot, `pulled-${mib}.bin`)
    await fs.writeFile(localSource, bytes)

    let chunksWritten = 0
    let chunksRead = 0
    wire.request = async (endpoint, body, options) => {
      if (body?.action === 'chunk') chunksWritten++
      const out = await request(endpoint, body, options)
      if (options.method === 'GET' && out.json?.base64) chunksRead++
      return out
    }
    assertReceipt(await copy('push', localSource, remoteFile), bytes)
    assert.ok(chunksWritten > 1, 'binary push must use multiple chunk requests')
    assert.deepEqual(await fs.readFile(path.join(remoteRoot, remoteFile)), bytes)
    assertReceipt(await copy('pull', localTarget, remoteFile), bytes)
    assert.ok(chunksRead > 1, 'binary pull must use multiple chunk requests')
    assert.deepEqual(await fs.readFile(localTarget), bytes)
  }
  wire.request = request

  const empty = Buffer.alloc(0)
  const emptySource = path.join(localRoot, 'empty')
  const emptyTarget = path.join(localRoot, 'empty-pulled')
  await fs.writeFile(emptySource, empty)
  assertReceipt(await copy('push', emptySource, 'empty'), empty)
  assertReceipt(await copy('pull', emptyTarget, 'empty'), empty)
  assert.equal((await fs.stat(path.join(remoteRoot, 'empty'))).size, 0)
  assert.equal((await fs.stat(emptyTarget)).size, 0)
})

test('file copy routes require a trusted peer, read/write scopes and v2 for writes', async (t) => {
  const { remoteRoot, request } = await fixture(t)
  await fs.writeFile(path.join(remoteRoot, 'source'), 'fixture')
  const endpoint = readUri('source')
  const transferId = randomUUID()
  const start = { action: 'start', transferId, path: 'target', size: 0, sha256: digest(Buffer.alloc(0)) }

  assert.equal((await request(endpoint, undefined, { sender: 'unknown' })).status, 403)
  assert.equal((await request(COPY_URI, start, { sender: 'unknown' })).status, 403)
  assert.equal((await request(endpoint, undefined, { sender: 'reader' })).json.ok, true)
  assert.equal((await request(endpoint, undefined, { sender: 'writer' })).status, 403)
  assert.equal((await request(COPY_URI, start, { sender: 'reader' })).status, 403)
  assert.equal((await request(COPY_URI, start, { sender: 'writer', legacy: true })).status, 401)
  assert.equal((await request(COPY_URI, start, { sender: 'writer' })).json.ok, true)
  // Having file.write does not grant access to a different peer's pending transfer.
  const commit = { action: 'commit', transferId }
  assert.equal((await request(COPY_URI, commit)).status, 404)
  assert.deepEqual(await fs.readdir(remoteRoot), ['source'])
  assert.equal((await request(COPY_URI, commit, { sender: 'writer' })).json.ok, true)
  assert.equal((await fs.stat(path.join(remoteRoot, 'target'))).size, 0)
})

test('file copy never overwrites existing targets in either direction', async (t) => {
  const { localRoot, remoteRoot, copy, request, wire } = await fixture(t)
  const localFile = path.join(localRoot, 'local')
  const remoteFile = path.join(remoteRoot, 'remote')
  const localOriginal = Buffer.from('local contents')
  const remoteOriginal = Buffer.from('different remote contents')
  await fs.writeFile(localFile, localOriginal)
  await fs.writeFile(remoteFile, remoteOriginal)

  await assert.rejects(copy('push', localFile, 'remote'), { code: 'DEST_EXISTS' })
  await assert.rejects(copy('pull', localFile, 'remote'), { code: 'DEST_EXISTS' })
  assert.deepEqual(await fs.readFile(localFile), localOriginal)
  assert.deepEqual(await fs.readFile(remoteFile), remoteOriginal)
  assert.deepEqual(await fs.readdir(localRoot), ['local'])
  assert.deepEqual(await fs.readdir(remoteRoot), ['remote'])

  // Another writer can claim the destination while a transfer is in flight.
  const competingTarget = path.join(remoteRoot, 'competing')
  wire.request = async (endpoint, body, options) => {
    if (body?.action === 'commit') await fs.writeFile(competingTarget, remoteOriginal, { flag: 'wx' })
    return request(endpoint, body, options)
  }
  await assert.rejects(copy('push', localFile, 'competing'), { code: 'DEST_EXISTS' })
  assert.deepEqual(await fs.readFile(competingTarget), remoteOriginal)
  assert.deepEqual((await fs.readdir(remoteRoot)).sort(), ['competing', 'remote'])
})

test('file copy rejects over-limit files and inbound size declarations', async (t) => {
  const { localRoot, remoteRoot, copy, request } = await fixture(t)
  const size = 16 * 1024 * 1024 + 1
  const localSource = path.join(localRoot, 'local-source')
  const remoteSource = path.join(remoteRoot, 'remote-source')
  for (const file of [localSource, remoteSource]) {
    await fs.writeFile(file, '')
    await fs.truncate(file, size)
  }
  await assert.rejects(copy('push', localSource, 'over-limit-push'), { code: 'FILE_TOO_LARGE' })
  await assert.rejects(copy('pull', path.join(localRoot, 'over-limit-pull'), 'remote-source'), { code: 'FILE_TOO_LARGE' })
  const out = await request(COPY_URI, {
    action: 'start', transferId: randomUUID(), path: 'over-limit-start', size, sha256: digest(Buffer.alloc(0)),
  })
  assert.equal(out.status, 413)
  assert.deepEqual(await fs.readdir(localRoot), ['local-source'])
  assert.deepEqual(await fs.readdir(remoteRoot), ['remote-source'])
})

test('a dropped push response does not publish a partial target and is cleaned up', async (t) => {
  const { localRoot, remoteRoot, copy, request, wire } = await fixture(t)
  const localSource = path.join(localRoot, 'source')
  const remoteTarget = path.join(remoteRoot, 'interrupted')
  const bytes = randomBytes(350 * 1024)
  await fs.writeFile(localSource, bytes)
  let dropped = false
  let aborted = false
  wire.request = async (endpoint, body, options) => {
    const out = await request(endpoint, body, options)
    if (!dropped && body?.action === 'chunk' && out.status === 200) {
      await absent(remoteTarget)
      dropped = true
      throw new Error('fixture: connection interrupted after accepting a chunk')
    }
    if (body?.action === 'abort' && out.status === 200) aborted = true
    return out
  }

  await assert.rejects(copy('push', localSource, 'interrupted'), { code: 'COPY_INTERRUPTED' })
  assert.equal(dropped, true, 'receiver accepted bytes before the connection was interrupted')
  assert.equal(aborted, true, 'sender notified the receiver to release the staged transfer')
  await absent(remoteTarget)
  assert.deepEqual(await fs.readdir(remoteRoot), [])
  wire.request = request
  assertReceipt(await copy('push', localSource, 'interrupted'), bytes)
  assert.deepEqual(await fs.readFile(remoteTarget), bytes)
})

test('a lost commit receipt reports an unknown result rather than retrying or claiming success', async (t) => {
  const { localRoot, remoteRoot, copy, request, wire, auditEntries } = await fixture(t)
  const localSource = path.join(localRoot, 'source')
  const bytes = Buffer.from('fixture: transport error must not expose copied bytes')
  await fs.writeFile(localSource, bytes)
  const actions = []
  wire.request = async (endpoint, body, options) => {
    actions.push(body.action)
    const out = await request(endpoint, body, options)
    if (body.action === 'commit' && out.status === 200) throw new Error(bytes.toString())
    return out
  }

  await assert.rejects(copy('push', localSource, 'unconfirmed'), (error) => {
    assert.equal(error.code, 'COPY_RESULT_UNKNOWN')
    assert.ok(!error.message.includes(bytes.toString()))
    return true
  })
  assert.deepEqual(actions, ['start', 'chunk', 'commit'])
  assert.deepEqual(await fs.readFile(path.join(remoteRoot, 'unconfirmed')), bytes)
  assert.equal(auditEntries.some((entry) => entry.dir === 'out' && entry.op === 'file.copy'), false)
})

function corruptBase64(base64) {
  const bytes = Buffer.from(base64, 'base64')
  assert.ok(bytes.length > 0)
  bytes[0] ^= 0xff
  return bytes.toString('base64')
}

test('same-length corruption rejects push and pull without publishing corrupt files', async (t) => {
  const { localRoot, remoteRoot, copy, request, wire } = await fixture(t)
  const localSource = path.join(localRoot, 'local-source')
  const localTarget = path.join(localRoot, 'bad-pull')
  await fs.writeFile(localSource, randomBytes(257))
  await fs.writeFile(path.join(remoteRoot, 'remote-source'), randomBytes(257))
  let pushCorrupted = false
  let pullCorrupted = false
  wire.request = async (endpoint, body, options) => {
    if (!pushCorrupted && body?.action === 'chunk') {
      pushCorrupted = true
      body = { ...body, base64: corruptBase64(body.base64) }
    }
    const out = await request(endpoint, body, options)
    if (!pullCorrupted && options.method === 'GET' && out.json?.base64) {
      pullCorrupted = true
      const json = { ...out.json, base64: corruptBase64(out.json.base64) }
      return { ...out, json, text: JSON.stringify(json) }
    }
    return out
  }

  await assert.rejects(copy('push', localSource, 'bad-push'), { code: 'COPY_INTEGRITY' })
  await assert.rejects(copy('pull', localTarget, 'remote-source'), { code: 'COPY_INTEGRITY' })
  assert.equal(pushCorrupted, true)
  assert.equal(pullCorrupted, true)
  assert.deepEqual(await fs.readdir(localRoot), ['local-source'])
  assert.deepEqual(await fs.readdir(remoteRoot), ['remote-source'])
})

test('file copy rejects paths outside either configured root', async (t) => {
  const { dir, localRoot, remoteRoot, copy, request } = await fixture(t)
  const outside = path.join(dir, 'outside-source')
  const outsideTarget = path.join(dir, 'outside-target')
  const localSource = path.join(localRoot, 'fixture')
  await fs.writeFile(outside, 'outside')
  await fs.writeFile(localSource, 'inside')
  await fs.writeFile(path.join(remoteRoot, 'fixture'), 'remote')

  await assert.rejects(copy('push', outside, 'outside-push'))
  await assert.rejects(copy('pull', outsideTarget, 'fixture'))
  for (const invalid of ['../outside-source', outside]) {
    const out = await request(readUri(invalid))
    assert.ok(out.status >= 400 && out.status < 500, `unexpected response: ${out.status}`)
  }
  await assert.rejects(copy('push', localSource, '../outside-target'))
  await absent(outsideTarget)
  assert.deepEqual(await fs.readdir(localRoot), ['fixture'])
  assert.deepEqual(await fs.readdir(remoteRoot), ['fixture'])
  assert.equal(await fs.readFile(outside, 'utf8'), 'outside')
})

test('file copy does not follow symlinks escaping either root', async (t) => {
  const { dir, localRoot, remoteRoot, copy } = await fixture(t)
  const outside = path.join(dir, 'outside')
  await fs.mkdir(outside)
  for (const root of [localRoot, remoteRoot]) {
    try {
      await fs.symlink(outside, path.join(root, 'escaped'), 'dir')
    } catch (error) {
      if (process.platform !== 'win32' || error.code !== 'EPERM') throw error
      t.skip('creating directory symlinks requires Windows developer mode or elevation')
      return
    }
    await fs.writeFile(path.join(root, 'fixture'), 'inside')
  }
  await fs.writeFile(path.join(outside, 'source'), 'outside')

  await assert.rejects(copy('push', path.join(localRoot, 'escaped', 'source'), 'bad-push'))
  await assert.rejects(copy('push', path.join(localRoot, 'fixture'), 'escaped/bad-push'))
  await assert.rejects(copy('pull', path.join(localRoot, 'bad-pull'), 'escaped/source'))
  await assert.rejects(copy('pull', path.join(localRoot, 'escaped', 'bad-pull'), 'fixture'))
  assert.deepEqual(await fs.readdir(outside), ['source'])
  await absent(path.join(remoteRoot, 'bad-push'))
  await absent(path.join(localRoot, 'bad-pull'))
})

test('registered file-copy tool returns a receipt, not file contents or base64', async (t) => {
  const { local, localRoot, remoteRoot, auditEntries } = await fixture(t)
  const tools = new Map()
  registerTools({ tools: { register: (tool) => tools.set(tool.name, tool) } }, {
    defineTool: (def) => def,
    fileCopy: local,
  })
  const tool = tools.get('fishnet_file_copy')
  assert.ok(tool, 'file copy must be registered')
  assert.equal(Object.hasOwn(tool.parameters, 'base64'), false)

  const marker = 'fishnet-test-payload-do-not-include-in-receipt'
  const bytes = Buffer.from(marker)
  const localPath = path.join(localRoot, 'source')
  await fs.writeFile(localPath, bytes)
  const out = await tool.execute({ peer: 'remote', direction: 'push', localPath, remotePath: 'target' })
  assert.equal(typeof out.text, 'string')
  assert.match(out.text, new RegExp(digest(bytes)))
  assert.match(out.text, new RegExp(`\\b${bytes.length}\\b`))
  const visible = JSON.stringify({ out, auditEntries })
  assert.ok(!visible.includes(marker))
  assert.ok(!visible.includes(bytes.toString('base64')))
  assert.deepEqual(await fs.readFile(path.join(remoteRoot, 'target')), bytes)
})
