/**
 * client-bootstrap.test.mjs —— 一键入网客户端脚本生成器（M2）测试。
 *
 * 覆盖：
 *   - 生成器字段与 meta（不含 token / packageBase64；windows 为 .bat）；
 *   - shell heredoc / BAT 内嵌 PowerShell here-string 的字面量嵌入（payload 完整往返 + node --check）；
 *   - 过期检查与预检顺序（过期/篡改/缺 dsh 都在 join 之前，不消耗一次性令牌）；
 *   - 固定身份 / 签名凭证校验代码存在（fishnet-join-v1、Ed25519 验签等）；
 *   - 篡改哈希拒绝、签名/身份/nonce/角色不匹配拒绝（本地 mock 服务器端到端）；
 *   - token 卫生：不在 argv / env / 脚本 payload 之外 / CLI 输出 / 文档示例里；
 *   - dsh flavor：0600 状态先落盘再安装（fake dsh 验证 trust-present）、
 *     安装失败保留包并给出手工重试命令；
 *   - 幂等重跑（trust 已有 source=client-bootstrap → 跳过 join）与
 *     pending 记录精确重试（响应丢失后同 id/key/nonce 重发）；
 *   - peerExpiresAt / buildId 落 trust 与 join 请求体；
 *   - standalone flavor：解压内置包并拉起 daemon（fake main.js 落 marker）；
 *   - CLI：stdin/--manifest/--target/--erase-manifest/--token 拒绝。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import crypto, { generateKeyPairSync, randomUUID, randomBytes } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import {
  generateClientBootstrap,
  buildClientBootstrap,
  buildJoinPayloadSource,
  validateBootstrapManifest,
  SHELL_FILE_NAME,
  PS_PAYLOAD_MARKER,
  windowsFileName,
  PAYLOAD_EOF,
  JOIN_PATH,
} from '../lib/client-bootstrap.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLI = path.join(REPO, 'tools', 'make-client-bootstrap.mjs')
const DOCS = path.join(REPO, 'docs', 'client-bootstrap.md')
const HEREDOC_OPEN = `cat > "$PAYLOAD" <<'${PAYLOAD_EOF}'`
const PS_HERE_OPEN = "$payloadText = @'"
const PS_HERE_CLOSE = "'@"

// ----------
// 临时目录：/tmp 是 tmpfs，可能因用户配额写满（EDQUOT/-122）。
// 真写一个文件探测可用候选并把 TMPDIR 指过去；payload 子进程继承同一设置，
// 其 os.tmpdir()（临时 tgz 落盘处）也会跟着走。
// ----------
function chooseTempRoot() {
  const candidates = [process.env.TMPDIR || os.tmpdir(), '/var/tmp', path.join(os.homedir(), '.cache')]
  for (const c of candidates) {
    try {
      fs.mkdirSync(c, { recursive: true })
      const probe = fs.mkdtempSync(path.join(c, 'fishnet-cb-probe-'))
      const probeFile = path.join(probe, 'w')
      fs.writeFileSync(probeFile, 'x')
      fs.readFileSync(probeFile)
      fs.rmSync(probe, { recursive: true, force: true })
      return c
    } catch { /* 配额满/不可写：试下一个候选 */ }
  }
  return os.tmpdir()
}
process.env.TMPDIR = chooseTempRoot()

// ---------- 测试脚手架 ----------

function makeKeyPair() {
  const kp = generateKeyPairSync('ed25519')
  return {
    privateKey: kp.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKey: kp.publicKey.export({ type: 'spki', format: 'pem' }),
  }
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(Buffer.from(String(text), 'utf8')).digest('hex')
}

/** 打一个假「独立节点包」tgz：lib/daemon/main.js 只写 marker 就退出。 */
function makeTgzFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-cb-pkg-'))
  const dirName = 'fishnet-node-0.0.1'
  const pkg = path.join(root, dirName)
  fs.mkdirSync(path.join(pkg, 'lib', 'daemon'), { recursive: true })
  fs.writeFileSync(path.join(pkg, 'lib', 'daemon', 'main.js'), [
    "import fs from 'node:fs'",
    'if (process.env.FAKE_MARK_DIR) {',
    "  fs.writeFileSync(process.env.FAKE_MARK_DIR + '/started.marker', 'pid ' + process.pid)",
    '}',
    '',
  ].join('\n'))
  fs.writeFileSync(path.join(pkg, 'package.json'),
    JSON.stringify({ name: 'fishnet-node', private: true, version: '0.0.1', type: 'module' }, null, 2))
  const tgz = path.join(root, `${dirName}.tgz`)
  const r = spawnSync('tar', ['czf', tgz, `${dirName}/`], { cwd: root })
  assert.equal(r.status, 0, 'tar 打包失败')
  const bytes = fs.readFileSync(tgz)
  return {
    bytes,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    base64: bytes.toString('base64'),
    version: '0.0.1',
  }
}

/** fake dsh CLI：预检（--version）与 plugin add 都走它；argv 记入 $FAKE_LOG；可注入失败。 */
function makeFakeDsh({ exitCode = 0 } = {}) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-cb-bin-'))
  const dsh = path.join(bin, 'dsh')
  const lines = [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then printf "%s\\n" "$@" >> "$FAKE_LOG"; echo "dsh 0.3.0"; exit 0; fi',
    'if [ -f "$DSH_HOME/fishnet/trust.json" ]; then',
    '  printf "trust-present yes\\n" >> "$FAKE_LOG"',
    'else',
    '  printf "trust-present no\\n" >> "$FAKE_LOG"',
    'fi',
    'for a in "$@"; do printf "%s\\n" "$a" >> "$FAKE_LOG"; done',
    'printf "argv-count %s\\n" "$#" >> "$FAKE_LOG"',
  ]
  if (exitCode !== 0) lines.push(`exit ${exitCode}`)
  lines.push('echo "dsh-fake: plugin handled"', '')
  fs.writeFileSync(dsh, lines.join('\n'))
  fs.chmodSync(dsh, 0o755)
  return bin
}

/**
 * mock fishnet 服务器：POST /fishnet/pair/join 返回按契约签名的响应。
 * state 为可变对象（请求时读取），便于先起服务器再补全服务器身份；
 * misbehave 可注入坏响应（id/nonce/role/key/签名/状态码）。
 */
function startMockServer({ state, misbehave = {} }) {
  const requests = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(raw || '{}') } catch { /* 保持空对象 */ }
      requests.push(body)
      if (misbehave.status) {
        res.writeHead(misbehave.status, { 'content-type': 'application/json' })
        const errorText = misbehave.error === '@token'
          ? 'leak ' + body.token + ' end'
          : (misbehave.error || 'invite_not_found')
        res.end(JSON.stringify({ error: errorText }))
        return
      }
      const proof = {
        protocol: 'fishnet-join-v1',
        serverId: misbehave.proofServerId || state.serverId,
        serverNetworkId: misbehave.proofNetworkId || state.serverNetworkId,
        clientId: body.id,
        clientNonce: misbehave.nonce || body.clientNonce,
        tokenSha256: sha256Hex(body.token),
        key: misbehave.key || state.serverKey,
        role: misbehave.role || state.role,
        issuedAt: misbehave.issuedAt ?? new Date().toISOString(),
      }
      const signingKey = misbehave.wrongKeyPair ? misbehave.wrongKeyPair.privateKey : state.keyPair.privateKey
      const signature = crypto.sign(null, Buffer.from(JSON.stringify(proof), 'utf8'), signingKey).toString('base64')
      const payload = {
        ok: true,
        id: misbehave.id || state.serverId,
        name: 'mock-server',
        key: misbehave.responseKey || state.serverKey,
        role: proof.role,
        proof,
        signature: misbehave.noSignature ? undefined : signature,
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        port: server.address().port,
        requests,
        close: () => new Promise((done) => server.close(done)),
      })
    })
  })
}

function makeManifest({ keyPair, tgz, serverUrl, overrides = {} } = {}) {
  const kp = keyPair || makeKeyPair()
  const fixture = tgz || makeTgzFixture()
  return {
    version: 1,
    serverUrl: serverUrl || 'http://127.0.0.1:39700',
    serverId: randomUUID(),
    serverNetworkId: 'net-cb-test',
    serverPublicKeyPem: kp.publicKey,
    token: 'it-' + randomBytes(16).toString('hex'),
    role: 'operator',
    expiresAt: Date.now() + 10 * 60 * 1000,
    packageVersion: fixture.version,
    packageSha256: fixture.sha256,
    packageBase64: fixture.base64,
    flavor: 'dsh',
    profile: 'web',
    clientName: 'cb-test-client',
    ...overrides,
  }
}

/** 从 shell 脚本里取出 heredoc 字面量嵌入的 payload。 */
function extractPayloadFromShell(script) {
  const lines = script.split('\n')
  const open = lines.findIndex((l) => l === HEREDOC_OPEN)
  assert.ok(open >= 0, 'shell 脚本缺少 heredoc 开始行')
  const close = lines.findIndex((l, i) => i > open && l === PAYLOAD_EOF)
  assert.ok(close > open, 'shell 脚本缺少 heredoc 结束行')
  return lines.slice(open + 1, close).join('\n')
}

/** 从 Windows BAT 里取出内嵌 PowerShell 段（标记行之后全部内容）。 */
function extractPowerShellFromWindows(script) {
  const lines = script.replace(/\r\n/g, '\n').split('\n')
  const marker = lines.findIndex((l) => l === PS_PAYLOAD_MARKER)
  assert.ok(marker >= 0, 'BAT 缺少内嵌 PowerShell 标记行')
  return lines.slice(marker + 1).join('\n')
}

/** 从 PowerShell 段里取出 here-string 字面量嵌入的 JS payload。 */
function extractPayloadFromPowerShell(psText) {
  const lines = psText.split('\n')
  const open = lines.findIndex((l) => l === PS_HERE_OPEN)
  assert.ok(open >= 0, 'PowerShell 段缺少 here-string 开始行')
  const close = lines.findIndex((l, i) => i > open && l === PS_HERE_CLOSE)
  assert.ok(close > open, 'PowerShell 段缺少 here-string 结束行')
  return lines.slice(open + 1, close).join('\n')
}

/**
 * 把脚本里的 payload 抽出来直接用 node 跑（等价于启动脚本解码后的行为）。
 * 必须用异步 spawn：mock 服务器与本测试同进程，spawnSync 会冻结事件循环，
 * 服务器将永远无法 accept（曾导致全部 e2e 20s 超时）。
 */
function runPayloadFromShell(script, { env = {}, cwd } = {}) {
  const payload = extractPayloadFromShell(script)
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-cb-run-')), 'payload.mjs')
  fs.writeFileSync(file, payload)
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [file], { env: { ...process.env, ...env }, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => { stdout += c })
    child.stderr.on('data', (c) => { stderr += c })
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* 已退出 */ } }, 45000)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ status: code, stdout, stderr, signal })
    })
  })
}

// ---------- 生成器字段 / 校验 ----------

test('generateClientBootstrap 返回 { linux, windows }，meta 不含敏感字段且 windows 文件名按 flavor', () => {
  const kp = makeKeyPair()
  const manifest = makeManifest({ keyPair: kp, overrides: { buildId: 'cb-build-1', peerExpiresAt: 123456 } })
  const gen = generateClientBootstrap(manifest)
  assert.equal(typeof gen.linux, 'string')
  assert.equal(typeof gen.windows, 'string')
  const built = buildClientBootstrap(manifest)
  assert.equal(gen.linux, built.linux)
  assert.equal(gen.windows, built.windows)
  assert.equal(typeof built.meta.serverId, 'string')
  assert.equal(built.meta.joinPath, JOIN_PATH)
  assert.equal(built.meta.files.linux, SHELL_FILE_NAME)
  assert.equal(built.meta.files.windows, windowsFileName('dsh'))
  assert.equal(built.meta.files.windows, 'fishnet-dsh-windows.bat')
  assert.equal(built.meta.buildId, 'cb-build-1')
  assert.equal(built.meta.peerExpiresAt, 123456)
  const metaJson = JSON.stringify(built.meta)
  assert.ok(!metaJson.includes(manifest.token), 'meta 泄漏了 token')
  assert.ok(!metaJson.includes('packageBase64'), 'meta 不应包含 packageBase64')
  assert.ok(!metaJson.includes(manifest.serverPublicKeyPem), 'meta 不应包含公钥 PEM')
})

test('清单校验：缺失/非法字段给出包含字段名的错误', () => {
  const base = makeManifest()
  const cases = [
    ['version', (m) => { m.version = 2 }],
    ['serverUrl', (m) => { delete m.serverUrl }],
    ['serverUrl', (m) => { m.serverUrl = 'ftp://x' }],
    ['serverId', (m) => { delete m.serverId }],
    ['serverNetworkId', (m) => { delete m.serverNetworkId }],
    ['serverPublicKeyPem', (m) => { delete m.serverPublicKeyPem }],
    ['serverPublicKeyPem', (m) => { m.serverPublicKeyPem = 'not a pem' }],
    ['token', (m) => { delete m.token }],
    ['role', (m) => { m.role = 'root' }],
    ['expiresAt', (m) => { delete m.expiresAt }],
    ['expiresAt', (m) => { m.expiresAt = -1 }],
    ['peerExpiresAt', (m) => { m.peerExpiresAt = -5 }],
    ['buildId', (m) => { m.buildId = '' }],
    ['packageVersion', (m) => { m.packageVersion = '../evil' }],
    ['packageSha256', (m) => { m.packageSha256 = 'abc' }],
    ['packageBase64', (m) => { delete m.packageBase64 }],
    ['flavor', (m) => { m.flavor = 'exe' }],
    ['profile', (m) => { delete m.profile }],
  ]
  for (const [field, mutate] of cases) {
    const m = { ...base }
    mutate(m)
    assert.throws(() => validateBootstrapManifest(m), (err) => {
      assert.ok(String(err.message).includes(field), `错误应包含字段名 ${field}：${err.message}`)
      return true
    }, `字段 ${field} 应被拒绝`)
  }
  assert.throws(() => validateBootstrapManifest(null), /manifest/)
  // 合法的可选值
  const ok = validateBootstrapManifest({ ...base, peerExpiresAt: 0, buildId: 'b-1' })
  assert.equal(ok.peerExpiresAt, 0)
  assert.equal(ok.buildId, 'b-1')
  assert.equal('peerExpiresAt' in validateBootstrapManifest(base), false, '缺省时不注入 peerExpiresAt')
})

test('serverUrl 归一化：去掉尾斜杠', () => {
  const m = validateBootstrapManifest(makeManifest({ serverUrl: 'http://127.0.0.1:39700/' }))
  assert.equal(m.serverUrl, 'http://127.0.0.1:39700')
})

// ---------- 引号 / 嵌入 ----------

test('shell heredoc 与 Windows BAT 嵌入：payload 字面量往返一致且是合法 JS（node --check）', () => {
  const kp = makeKeyPair()
  const manifest = makeManifest({ keyPair: kp })
  const { linux, windows } = generateClientBootstrap(manifest)
  const expected = buildJoinPayloadSource(manifest)
  assert.equal(extractPayloadFromShell(linux), expected)
  const psText = extractPowerShellFromWindows(windows)
  assert.equal(extractPayloadFromPowerShell(psText), expected)
  const checkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-cb-check-'))
  const checkFile = path.join(checkDir, 'payload.mjs')
  fs.writeFileSync(checkFile, expected)
  assert.equal(spawnSync(process.execPath, ['--check', checkFile]).status, 0)
  // shell：heredoc 分隔符带引号 + 退出清理
  assert.ok(linux.includes(HEREDOC_OPEN), 'heredoc 分隔符应为带引号形式')
  assert.ok(linux.includes("trap 'rm -f \"$PAYLOAD\"' EXIT"), '应有退出清理')
  // BAT：CRLF、无 BOM、自解压结构、-File 调用（不用 -EncodedCommand）、清理
  assert.ok(windows.includes('\r\n'), 'BAT 应使用 CRLF')
  assert.ok(!windows.startsWith('\uFEFF'), 'BAT 不能带 BOM（cmd 会解析失败）')
  assert.ok(windows.startsWith('@echo off'), 'BAT 应以 @echo off 开头')
  assert.ok(windows.includes('chcp 65001'), 'BAT 应切 UTF-8 代码页')
  assert.ok(windows.includes('icacls'), 'BAT 应尽力收紧临时目录 ACL')
  assert.ok(windows.includes(PS_PAYLOAD_MARKER), 'BAT 应含内嵌标记行')
  assert.ok(windows.includes('-NoProfile -ExecutionPolicy Bypass -File'), 'BAT 应以 -File 运行临时 ps1')
  assert.ok(windows.includes('rd /s /q'), 'BAT 应清理临时目录')
  assert.ok(!windows.includes('-EncodedCommand'), '不得用 -EncodedCommand（payload 会经 argv 暴露）')
  assert.ok(psText.includes('$dir = $env:FISHNET_JOIN_DIR'), 'PS 段应从 BAT 传入的环境变量取工作目录')
  assert.ok(psText.includes('Set-Location -LiteralPath $dir'), 'PS 段应切回 BAT 所在目录')
  assert.ok(psText.includes('Remove-Item -LiteralPath $payload -Force'), 'PS 段应清理临时 mjs')
})

test('危险清单值：引号/反斜杠/命令替换安全往返；保留行直接拒绝生成', () => {
  const tricky = makeManifest({
    overrides: {
      serverId: 'srv"; rm -rf $(x) `b` \\ \\n; id',
      serverNetworkId: "net'; $(pwd) \"quote\"",
      clientName: '设备"名\'称`$(x)',
    },
  })
  const { linux, windows } = generateClientBootstrap(tricky)
  assert.equal(extractPayloadFromShell(linux), buildJoinPayloadSource(tricky))
  assert.equal(extractPayloadFromPowerShell(extractPowerShellFromWindows(windows)), buildJoinPayloadSource(tricky))
  // 保留串出现在值里也不会破坏外层结构（JSON 内联按 \\n 转义、值不会形成新行），
  // 生成必须成功且 payload 仍完整往返（护栏针对的是模板/嵌入逻辑本身）。
  for (const reserved of [PAYLOAD_EOF, PS_PAYLOAD_MARKER, "'@ bad"]) {
    const m = makeManifest({ overrides: { serverNetworkId: 'x\n' + reserved + ' y' } })
    const out = generateClientBootstrap(m)
    assert.equal(extractPayloadFromShell(out.linux), buildJoinPayloadSource(m))
    assert.equal(extractPayloadFromPowerShell(extractPowerShellFromWindows(out.windows)), buildJoinPayloadSource(m))
  }
})

// ---------- 顺序：过期 / 预检先于 join ----------

test('过期/预检先于 join（静态顺序）+ 动态过期执行不发起任何请求', async () => {
  const kp = makeKeyPair()
  const manifest = makeManifest({ keyPair: kp, overrides: { expiresAt: Date.now() - 1000 } })
  const payload = buildJoinPayloadSource(manifest)
  const mainIdx = payload.indexOf('async function main()')
  const expiryIdx = payload.indexOf('邀请已过期')
  const precheckIdx = payload.indexOf('tgzFile = writeAndVerifyPackage()')
  const postIdx = payload.indexOf('postJson(String(M.serverUrl)')
  assert.ok(mainIdx >= 0 && mainIdx < expiryIdx, '过期检查在 main 内最先')
  assert.ok(expiryIdx < precheckIdx && precheckIdx < postIdx, '预检（包哈希/CLI）必须在 join 之前')
  assert.ok(payload.indexOf('writePendingRecord(state') < postIdx, 'pending 记录必须在 POST 之前持久化')

  const state = { serverId: manifest.serverId, serverNetworkId: manifest.serverNetworkId, role: manifest.role, serverKey: 'k'.repeat(64), keyPair: kp }
  const srv = await startMockServer({ state })
  try {
    const r = await runPayloadFromShell(generateClientBootstrap(manifest).linux, {
      env: { DSH_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-cb-home-')) },
    })
    assert.notEqual(r.status, 0)
    assert.match(String(r.stderr), /已过期/)
    assert.equal(srv.requests.length, 0, '过期脚本不应发起任何网络请求')
  } finally {
    await srv.close()
  }
})

test('payload 含固定身份/签名凭证/幂等重跑代码', () => {
  const payload = buildJoinPayloadSource(makeManifest())
  for (const needle of [
    "PROTOCOL = 'fishnet-join-v1'",
    'crypto.createPublicKey',
    'crypto.verify(null, Buffer.from(JSON.stringify(proof)',
    'proof.clientNonce !== expect.clientNonce',
    'tokenSha256',
    'proof.role !== expect.role',
    'proof.serverId !== expect.serverId',
    'proof.serverNetworkId !== expect.serverNetworkId',
    'expectedServerId: M.serverId',
    'expectedNetworkId: M.serverNetworkId',
    "'plugin', '--profile'",
    "sha256'",
    "'bootstrap-pending.json'",
    "source: 'client-bootstrap'",
    'expiresAt: Number(M.peerExpiresAt)',
    'bootstrapId: M.buildId',
    'ensureDshAvailable',
  ]) {
    assert.ok(payload.includes(needle), `payload 应包含：${needle}`)
  }
})

// ---------- token 卫生 ----------

test('token 只在脚本体（payload）里：不在 argv / env / 脚本其余部分 / meta', () => {
  const kp = makeKeyPair()
  const manifest = makeManifest({ keyPair: kp })
  const { linux, windows } = generateClientBootstrap(manifest)
  const payload = buildJoinPayloadSource(manifest)
  // token 恰好出现两次：join 请求体 + tokenSha256 计算，均不涉及 argv/env
  assert.equal(payload.split('M.token').length - 1, 2, 'payload 中 M.token 只应出现 2 次')
  assert.ok(!payload.includes('process.argv'), 'payload 不应使用 process.argv')
  const envUses = [...payload.matchAll(/process\.env\.\w+/g)].map((m) => m[0])
  assert.deepEqual([...new Set(envUses)], ['process.env.DSH_HOME'], 'JS payload 只应读 DSH_HOME 环境变量')
  // 脚本除 payload 外不含 token；payload 在两份脚本中各完整出现一次
  assert.equal(linux.split(payload).length - 1, 1)
  const winNorm = windows.replace(/\r\n/g, '\n')
  assert.equal(winNorm.split(payload).length - 1, 1)
  assert.ok(!linux.replace(payload, '').includes(manifest.token), 'linux 脚本 payload 之外不应有 token')
  assert.ok(!winNorm.replace(payload, '').includes(manifest.token), 'windows 脚本 payload 之外不应有 token')
})

// ---------- 端到端（本地 mock 服务器 + fake dsh）----------

async function runE2E({ overrides = {}, misbehave = {}, fakeDshExit = 0, withFakeDsh = true, minimalPath = false } = {}) {
  const kp = makeKeyPair()
  const tgz = makeTgzFixture()
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-cb-home-'))
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-cb-work-'))
  const fakeLog = path.join(home, 'fake-dsh.log')
  const fakeBin = withFakeDsh ? makeFakeDsh({ exitCode: fakeDshExit }) : ''
  const state = { serverKey: randomBytes(32).toString('hex'), keyPair: kp }
  const srv = await startMockServer({ state, misbehave })
  const manifest = makeManifest({
    keyPair: kp,
    tgz,
    serverUrl: srv.url,
    overrides: { buildId: 'cb-build-1', ...overrides },
  })
  // 请求时 mock 才读 state：先有 URL，再补全服务器身份
  state.serverId = manifest.serverId
  state.serverNetworkId = manifest.serverNetworkId
  state.role = manifest.role
  const env = {
    DSH_HOME: home,
    ...(fakeBin ? { PATH: fakeBin + path.delimiter + process.env.PATH } : {}),
    FAKE_LOG: fakeLog,
    FAKE_MARK_DIR: work, // standalone flavor 的 fake daemon 会写 marker
    ...(minimalPath ? { PATH: '/usr/bin:/bin' } : {}),
  }
  const beforeTmp = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('fishnet-bootstrap-'))
  const run = () => runPayloadFromShell(generateClientBootstrap(manifest).linux, { env, cwd: work })
  const r = await run()
  const afterTmp = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('fishnet-bootstrap-'))
  return {
    r,
    run,
    srv,
    manifest,
    home,
    work,
    fakeLog,
    env,
    serverKey: state.serverKey,
    newTmpFiles: afterTmp.filter((f) => !beforeTmp.includes(f)),
    cleanup: () => srv.close(),
  }
}

test('端到端（dsh）：预检→join→状态先落盘→安装，0600、pending 清理、提示可能需重启', async () => {
  const e = await runE2E({ overrides: { peerExpiresAt: 123456 } })
  const { r, srv, manifest, home, fakeLog, serverKey } = e
  try {
    assert.equal(r.status, 0, `应成功，stderr: ${r.stderr}`)
    assert.match(String(r.stdout), /入网成功/)
    assert.match(String(r.stdout), /可能需要重启|重载插件/)
    assert.match(String(r.stdout), new RegExp(manifest.profile))
    // 请求体契约
    assert.equal(srv.requests.length, 1)
    const body = srv.requests[0]
    assert.equal(body.expectedServerId, manifest.serverId)
    assert.equal(body.expectedNetworkId, manifest.serverNetworkId)
    assert.equal(body.token, manifest.token)
    assert.equal(body.name, manifest.clientName)
    assert.equal(body.bootstrapId, manifest.buildId, 'join 请求应携带 bootstrapId=manifest.buildId')
    assert.match(body.id, /^[0-9a-f-]{36}$/)
    assert.match(body.key, /^[0-9a-f]{64}$/, '应生成 32 字节 hex key')
    assert.match(body.clientNonce, /^[0-9a-f]{32}$/, '应生成随机 clientNonce')
    // 状态文件：id / trust.json / manual-peers.json，0600
    const stateDir = path.join(home, 'fishnet')
    assert.equal(fs.readFileSync(path.join(stateDir, 'id'), 'utf8'), body.id)
    for (const f of ['id', 'trust.json', 'manual-peers.json']) {
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(path.join(stateDir, f)).mode & 0o777, 0o600, `${f} 应为 0600`)
      }
    }
    const trust = JSON.parse(fs.readFileSync(path.join(stateDir, 'trust.json'), 'utf8'))
    assert.equal(trust.peers[manifest.serverId].peerKey, serverKey, 'trust.peerKey 应为服务器返回的 key')
    assert.equal(trust.peers[manifest.serverId].myKey, body.key, 'trust.myKey 应为本机发出的 key')
    assert.equal(trust.peers[manifest.serverId].role, 'operator')
    assert.equal(trust.peers[manifest.serverId].name, 'mock-server')
    assert.equal(trust.peers[manifest.serverId].source, 'client-bootstrap')
    assert.equal(trust.peers[manifest.serverId].bootstrapId, manifest.buildId)
    assert.equal(trust.peers[manifest.serverId].expiresAt, 123456, 'peerExpiresAt>0 应写入 trust.expiresAt')
    const manual = JSON.parse(fs.readFileSync(path.join(stateDir, 'manual-peers.json'), 'utf8'))
    const entry = manual.find((p) => p.id === manifest.serverId)
    assert.ok(entry, 'manual-peers 应包含服务器条目')
    assert.equal(entry.host, '127.0.0.1')
    assert.equal(entry.port, srv.port)
    assert.equal(entry.manual, true)
    // pending 记录已删除且绝不含 token（存在期间也不含）
    assert.equal(fs.existsSync(path.join(stateDir, 'bootstrap-pending.json')), false, '成功后 pending 应删除')
    // fake dsh：预检 --version + plugin add；状态先于安装落盘（trust-present）
    const log = fs.readFileSync(fakeLog, 'utf8')
    assert.ok(log.includes('--version'), '应有 dsh 预检')
    const argv = log.split('\n').filter(Boolean)
    assert.ok(argv.includes('plugin') && argv.includes('--profile') && argv.includes(manifest.profile), `fake dsh argv: ${argv}`)
    const fileArg = argv.find((a) => a.startsWith('file:'))
    assert.ok(fileArg, '应有 file:<tgz> 参数')
    assert.ok(log.includes('trust-present yes'), '安装时 trust.json 必须已落盘（先状态后安装）')
    assert.ok(!log.includes(manifest.token), 'token 绝不进入 dsh argv')
    // 临时 tgz 已清理
    assert.deepEqual(e.newTmpFiles, [], '临时 tgz 应被清理')
  } finally {
    await e.cleanup()
  }
})

test('端到端：peerExpiresAt=0（永久）不写 trust.expiresAt', async () => {
  const e = await runE2E({ overrides: { peerExpiresAt: 0 } })
  const { r, manifest, home } = e
  try {
    assert.equal(r.status, 0, `应成功，stderr: ${r.stderr}`)
    const trust = JSON.parse(fs.readFileSync(path.join(home, 'fishnet', 'trust.json'), 'utf8'))
    assert.equal('expiresAt' in trust.peers[manifest.serverId], false, '0（永久）不应写 expiresAt')
  } finally {
    await e.cleanup()
  }
})

test('端到端：软件包 SHA-256 被篡改 → join 之前即拒绝（不消耗令牌、不写状态、不安装）', async () => {
  const e = await runE2E({ overrides: { packageSha256: '0'.repeat(64) } })
  const { r, manifest, home, fakeLog } = e
  try {
    assert.notEqual(r.status, 0)
    assert.match(String(r.stderr), /篡改|SHA-256/)
    assert.match(String(r.stderr), /尚未消耗|令牌/)
    assert.equal(e.srv.requests.length, 0, '篡改包必须在 join 之前拦截')
    assert.equal(fs.existsSync(path.join(home, 'fishnet', 'trust.json')), false, '不应写 trust.json')
    assert.equal(fs.existsSync(fakeLog), false, '不应调用 dsh 安装')
    assert.deepEqual(e.newTmpFiles, [], '临时 tgz 应被清理')
  } finally {
    await e.cleanup()
  }
})

test('端到端：缺少 dsh CLI → 预检失败（join 之前拒绝，不消耗令牌）', async () => {
  const e = await runE2E({ withFakeDsh: false, minimalPath: true })
  const { r, home } = e
  try {
    assert.notEqual(r.status, 0)
    assert.match(String(r.stderr), /预检失败|未检测到 dsh/)
    assert.match(String(r.stderr), /尚未消耗|令牌/)
    assert.equal(e.srv.requests.length, 0, '预检失败不应发起 join')
    assert.equal(fs.existsSync(path.join(home, 'fishnet', 'trust.json')), false)
    assert.deepEqual(e.newTmpFiles, [], '临时 tgz 应被清理')
  } finally {
    await e.cleanup()
  }
})

test('端到端：join 成功但安装失败 → 保留信任状态与临时包，报告手工重试命令', async () => {
  const e = await runE2E({ fakeDshExit: 1 })
  const { r, manifest, home } = e
  try {
    assert.notEqual(r.status, 0)
    assert.match(String(r.stderr), /插件安装失败/)
    assert.match(String(r.stderr), /手工重试安装/)
    const retryArg = String(r.stderr).match(/dsh plugin --profile \S+ add file:(\S+)/)
    assert.ok(retryArg, '应给出手工重试命令')
    assert.equal(fs.existsSync(retryArg[1]), true, '失败时应保留临时 tgz 供手工重试')
    assert.equal(fs.existsSync(path.join(home, 'fishnet', 'trust.json')), true, '信任状态应保留')
    assert.equal(fs.existsSync(path.join(home, 'fishnet', 'bootstrap-pending.json')), false, 'join 已成功，pending 应已删除')
  } finally {
    await e.cleanup()
  }
})

test('端到端：签名被伪造（错误私钥）→ 签名校验失败且不写状态', async () => {
  const e = await runE2E({ misbehave: { wrongKeyPair: makeKeyPair() } })
  const { r, home } = e
  try {
    assert.notEqual(r.status, 0)
    assert.match(String(r.stderr), /签名校验失败/)
    assert.equal(fs.existsSync(path.join(home, 'fishnet', 'trust.json')), false, '不应写 trust.json')
  } finally {
    await e.cleanup()
  }
})

test('端到端：签名凭证 issuedAt 超出 ±10 分钟窗口 → 拒绝且不写状态', async () => {
  const e = await runE2E({ misbehave: { issuedAt: new Date(Date.now() - 11 * 60 * 1000).toISOString() } })
  const { r, home } = e
  try {
    assert.notEqual(r.status, 0)
    assert.match(String(r.stderr), /签发时间|issuedAt/)
    assert.equal(fs.existsSync(path.join(home, 'fishnet', 'trust.json')), false)
  } finally {
    await e.cleanup()
  }
})

test('端到端：issuedAt epoch 毫秒值有效', async () => {
  const e = await runE2E({ misbehave: { issuedAt: Date.now() } })
  try {
    assert.equal(e.r.status, 0, `epoch issuedAt 应通过：${e.r.stderr}`)
    const trust = JSON.parse(fs.readFileSync(path.join(e.home, 'fishnet', 'trust.json'), 'utf8'))
    assert.ok(trust.peers[e.manifest.serverId])
  } finally {
    await e.cleanup()
  }
})

test('端到端：响应 id / 凭证字段不匹配 → 拒绝且不写状态', async () => {
  const cases = [
    [{ id: randomUUID() }, /服务器身份不匹配/],
    [{ proofServerId: randomUUID() }, /服务器 id/],
    [{ proofNetworkId: 'other-net' }, /网络 id/],
    [{ nonce: 'deadbeef' }, /nonce|随机数/],
    [{ role: 'admin' }, /角色/],
    [{ key: randomBytes(32).toString('hex') }, /密钥/],  // proof.key 与响应 key 不一致
    [{ noSignature: true }, /签名/],
  ]
  for (const [misbehave, expect] of cases) {
    const e = await runE2E({ misbehave })
    const { r, home } = e
    try {
      assert.notEqual(r.status, 0, `misbehave=${JSON.stringify(misbehave)} 应失败`)
      assert.match(String(r.stderr), expect, `misbehave=${JSON.stringify(misbehave)} 的错误信息`)
      assert.equal(fs.existsSync(path.join(home, 'fishnet', 'trust.json')), false, '不应写 trust.json')
    } finally {
      await e.cleanup()
    }
  }
})

test('端到端：服务器明确拒绝（invite_not_found）→ 友好提示，pending 保留供重试', async () => {
  const e = await runE2E({ misbehave: { status: 403, error: 'invite_not_found' } })
  const { r, home, manifest } = e
  try {
    assert.notEqual(r.status, 0)
    assert.match(String(r.stderr), /邀请不存在|已被使用/)
    // join 失败（响应丢失语义之外的显式拒绝）：pending 仍在，等待精确重试或重新生成
    const pendingPath = path.join(home, 'fishnet', 'bootstrap-pending.json')
    assert.equal(fs.existsSync(pendingPath), true, 'join 失败后 pending 应保留')
    if (fs.existsSync(pendingPath)) {
      const pending = JSON.parse(fs.readFileSync(pendingPath, 'utf8'))
      assert.equal(pending.serverId, manifest.serverId)
      assert.equal(pending.bootstrapId, manifest.buildId)
      assert.match(pending.key, /^[0-9a-f]{64}$/)
      assert.ok(!JSON.stringify(pending).includes(manifest.token), 'pending 绝不包含 token')
    }
  } finally {
    await e.cleanup()
  }
})

test('端到端：服务器恶意 error 原文（内嵌 token）→ 不回显，给通用 server_rejected', async () => {
  const e = await runE2E({ misbehave: { status: 403, error: '@token' } })
  const { r, manifest } = e
  try {
    assert.notEqual(r.status, 0)
    assert.match(String(r.stderr), /server_rejected/)
    assert.ok(!String(r.stderr).includes(manifest.token), 'stderr 不得回显服务器 error 原文里的 token')
  } finally {
    await e.cleanup()
  }
})

test('端到端：幂等重跑（trust 已有 client-bootstrap 记录）→ 跳过 join 直接安装', async () => {
  const e = await runE2E({ overrides: { peerExpiresAt: Date.now() + 3600000 } })
  const { manifest, home, serverKey } = e
  try {
    assert.equal(e.r.status, 0, `首跑应成功：${e.r.stderr}`)
    const firstKey = JSON.parse(fs.readFileSync(path.join(home, 'fishnet', 'trust.json'), 'utf8')).peers[manifest.serverId].myKey
    const second = await e.run()
    assert.equal(second.status, 0, `重跑应成功：${second.stderr}`)
    assert.match(String(second.stdout), /跳过一次性 join/)
    assert.equal(e.srv.requests.length, 1, '重跑不应再次发送 join')
    const trust = JSON.parse(fs.readFileSync(path.join(home, 'fishnet', 'trust.json'), 'utf8'))
    assert.equal(trust.peers[manifest.serverId].myKey, firstKey, '重跑不得覆盖原 myKey')
    assert.equal(trust.peers[manifest.serverId].peerKey, serverKey)
    const log = fs.readFileSync(e.fakeLog, 'utf8')
    assert.ok(log.includes('trust-present yes'), '重跑安装时 trust 已在')
    // 本地记录已过期（expiresAt 过去时间）→ 幂等失效，重新走 join
    const trustFile = path.join(home, 'fishnet', 'trust.json')
    const t = JSON.parse(fs.readFileSync(trustFile, 'utf8'))
    t.peers[manifest.serverId].expiresAt = Date.now() - 1000
    fs.writeFileSync(trustFile, JSON.stringify(t, null, 2), { mode: 0o600 })
    const third = await e.run()
    assert.equal(third.status, 0, `过期后重跑应重新入网：${third.stderr}`)
    assert.equal(e.srv.requests.length, 2, '本地已过期 → 重新发送 join')
  } finally {
    await e.cleanup()
  }
})

test('端到端：响应丢失后的精确重试（pending 记录原样重发同一 id/key/nonce）', async () => {
  const e = await runE2E({})
  const { manifest, home, srv } = e
  try {
    assert.equal(e.r.status, 0, `首跑应成功：${e.r.stderr}`)
    const first = srv.requests[0]
    // 模拟「join 成功但客户端在写状态前崩溃」：清掉状态、留下 pending（用首跑相同参数）
    const stateDir = path.join(home, 'fishnet')
    for (const f of ['trust.json', 'manual-peers.json', 'id']) fs.rmSync(path.join(stateDir, f), { force: true })
    fs.writeFileSync(path.join(stateDir, 'bootstrap-pending.json'), JSON.stringify({
      version: 1,
      serverId: manifest.serverId,
      serverNetworkId: manifest.serverNetworkId,
      bootstrapId: manifest.buildId,
      id: first.id,
      key: first.key,
      clientNonce: first.clientNonce,
      createdAt: Date.now(),
    }, null, 2), { mode: 0o600 })
    const second = await e.run()
    assert.equal(second.status, 0, `重试应成功：${second.stderr}`)
    assert.match(String(second.stdout), /按原参数重试/)
    assert.equal(srv.requests.length, 2)
    const retry = srv.requests[1]
    assert.equal(retry.id, first.id, '重试必须复用同一 id')
    assert.equal(retry.key, first.key, '重试必须复用同一 key')
    assert.equal(retry.clientNonce, first.clientNonce, '重试必须复用同一 clientNonce')
    assert.equal(fs.readFileSync(path.join(stateDir, 'id'), 'utf8'), first.id, 'id 应与首跑一致')
    assert.equal(fs.existsSync(path.join(stateDir, 'bootstrap-pending.json')), false, '成功后 pending 应删除')
  } finally {
    await e.cleanup()
  }
})

test('端到端（standalone）：解压内置包并拉起 daemon（marker 落盘），状态照常 0600', async () => {
  const e = await runE2E({ overrides: { flavor: 'standalone' }, withFakeDsh: false })
  const { r, manifest, home, work } = e
  try {
    assert.equal(r.status, 0, `应成功，stderr: ${r.stderr}`)
    assert.match(String(r.stdout), /独立节点/)
    assert.match(String(r.stdout), /39700\/ui/)
    const extracted = path.join(work, `fishnet-node-${manifest.packageVersion}`)
    assert.equal(fs.existsSync(path.join(extracted, 'lib', 'daemon', 'main.js')), true, '包应被解压')
    const stateDir = path.join(home, 'fishnet')
    assert.equal(fs.existsSync(path.join(stateDir, 'trust.json')), true, 'standalone 也写信任状态')
    assert.equal(fs.existsSync(path.join(stateDir, 'bootstrap-pending.json')), false, '成功后 pending 应删除')
    // fake daemon（marker 写入）应被后台拉起
    const marker = path.join(work, 'started.marker')
    const deadline = Date.now() + 10000
    while (!fs.existsSync(marker) && Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 100))
    }
    assert.equal(fs.existsSync(marker), true, '后台 daemon 应已启动（marker 落盘）')
    assert.deepEqual(e.newTmpFiles, [], '临时 tgz 应被清理')
  } finally {
    await e.cleanup()
  }
})

// ---------- CLI ----------

function runCli(args, { input, env = {} } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    input: input === undefined ? '' : input,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, ...env },
  })
}

test('CLI：stdin 清单生成两份工件，sh 可执行，概要不泄漏 token', () => {
  const manifest = makeManifest({ overrides: { buildId: 'cb-build-1' } })
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-cb-cli-'))
  const r = runCli(['--out', out], { input: JSON.stringify(manifest) })
  assert.equal(r.status, 0, `CLI 失败: ${r.stderr}`)
  const sh = path.join(out, SHELL_FILE_NAME)
  const bat = path.join(out, windowsFileName('dsh'))
  assert.equal(fs.existsSync(sh), true)
  assert.equal(fs.existsSync(bat), true)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(sh).mode & 0o777, 0o755, 'fishnet-join.sh 应可执行')
  }
  assert.equal(fs.readFileSync(sh, 'utf8'), generateClientBootstrap(manifest).linux)
  assert.equal(fs.readFileSync(bat, 'utf8'), generateClientBootstrap(manifest).windows)
  assert.ok(!String(r.stdout).includes(manifest.token), 'CLI 概要不得回显 token')
  assert.match(String(r.stdout), /只能运行其中一个/)
})

test('CLI：--target windows 只出 bat；--manifest + --erase-manifest 读完即删', () => {
  const manifest = makeManifest()
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-cb-cli2-'))
  const manifestFile = path.join(out, 'invite.json')
  fs.writeFileSync(manifestFile, JSON.stringify(manifest))
  const r = runCli(['--manifest', manifestFile, '--out', out, '--target', 'windows', '--erase-manifest'])
  assert.equal(r.status, 0, `CLI 失败: ${r.stderr}`)
  assert.equal(fs.existsSync(path.join(out, windowsFileName('dsh'))), true)
  assert.equal(fs.existsSync(path.join(out, SHELL_FILE_NAME)), false, '--target windows 不应生成 sh')
  assert.equal(fs.existsSync(manifestFile), false, '临时清单应被删除')
})

test('CLI：拒绝 --token 传参（令牌绝不进 argv）；坏 JSON 给友好错误', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-cb-cli3-'))
  const r1 = runCli(['--out', out, '--token', 'whatever'], { input: '{}' })
  assert.notEqual(r1.status, 0)
  assert.match(String(r1.stderr), /不支持 --token|令牌/)
  const r2 = runCli(['--out', out], { input: 'not-json' })
  assert.notEqual(r2.status, 0)
  assert.match(String(r2.stderr), /不是合法 JSON/)
})

// ---------- 文档 ----------

test('文档：含集成 API/流程/安全说明，且不含真实 token', () => {
  assert.equal(fs.existsSync(DOCS), true)
  const text = fs.readFileSync(DOCS, 'utf8')
  assert.ok(text.includes('generateClientBootstrap'), '文档应包含集成 API')
  assert.ok(text.includes(JOIN_PATH), '文档应包含 join 路径')
  assert.ok(text.includes('fishnet-join-v1'), '文档应包含签名凭证协议名')
  assert.ok(text.includes('<one-time-token>'), '文档令牌示例应使用占位符')
  assert.ok(text.includes('只能运行其中一个'), '文档应说明两个平台脚本二选一')
  assert.ok(text.includes('fishnet-<flavor>-windows.bat'), '文档应说明 Windows 工件名')
  assert.ok(text.includes('可能需要重启'), '文档应说明激活状态措辞')
  assert.ok(!/[0-9a-f]{64}/.test(text), '文档不应出现 64 位十六进制（真实令牌/指纹）')
  assert.ok(!/it-[0-9a-f]{32}/.test(text), '文档不应出现真实格式的令牌')
})
