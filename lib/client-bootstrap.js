/**
 * client-bootstrap.js —— 一键入网客户端脚本生成器（M2 / m2-client-builders）。
 *
 * 输入一次性邀请清单（manifest，含 token / 服务器公钥 / 内嵌插件包 base64），
 * 生成两份「自包含」的入网脚本字符串：
 *   - linux:   POSIX sh 脚本（Linux / macOS）
 *   - windows: 双击即可运行的自解压 BAT（fishnet-<flavor>-windows.bat），
 *              内嵌 PowerShell 段（运行时提取到随机临时目录再执行）
 *
 * 安全契约（与 Lead task-1 rev3 起的历次更新一致，勿改协议）：
 *   - token 只存在于生成的脚本体（嵌入 payload 源码）与 HTTP 请求体里；
 *     绝不进入 argv、环境变量、shell history、日志或任何持久化 manifest；
 *   - manifest 是服务器侧的临时对象：本模块只消费内存对象，不落盘、不回显 token；
 *   - 脚本流程：过期检查 → 预检（内嵌 tgz SHA-256、dsh CLI 可用性；不消耗令牌）→
 *     本机身份（优先复用 pending 记录里的 id）→ POST /fishnet/pair/join →
 *     校验签名凭证（Ed25519，pinned PEM）→ 写本机状态（id / trust.json /
 *     manual-peers.json，0600；先于安装：CLI bundle reconcile 可能立即加载插件）→
 *     按 flavor 安装（dsh: `dsh plugin --profile <p> add file:<tgz>`；
 *     standalone: 解压并拉起内置 node 包）→ 清理临时文件；
 *   - 幂等重跑：同一服务器已有 source=client-bootstrap 且 bootstrapId 匹配的
 *     信任记录 → 跳过已消费的一次性 join；响应丢失的重试靠本地 pending 记录
 *     （0600，仅 id/key/nonce/bootstrapId/serverId，绝不含 token）在 POST 前
 *     持久化，重跑时原样重发，成功写完状态后删除；
 *   - join 成功但安装失败：保留已写入的信任状态与临时 tgz，并给出手工重试命令；
 *   - 两个平台脚本共享同一个一次性令牌：只能运行其中一个（UI 需提示二选一）。
 *
 * 集成 API：generateClientBootstrap(manifest) → { linux, windows }（纯字符串，
 * 由服务器作为短时效下载工件保存）；buildClientBootstrap 另带不含 token 的 meta。
 */
export const JOIN_PROTOCOL = 'fishnet-join-v1'
export const JOIN_PATH = '/fishnet/pair/join'
export const PAYLOAD_EOF = 'FISHNET_JOIN_PAYLOAD_EOF'
export const SHELL_FILE_NAME = 'fishnet-join.sh'
export const PS_PAYLOAD_MARKER = '::FISHNET_PS_PAYLOAD_BEGIN'
/** Windows 工件文件名（服务器按 flavor 提供下载）：fishnet-<flavor>-windows.bat */
export function windowsFileName(flavor) {
  return 'fishnet-' + String(flavor) + '-windows.bat'
}
export const SUPPORTED_ROLES = ['operator', 'admin']
export const SUPPORTED_FLAVORS = ['dsh', 'standalone']

const STATE_FILE_MODE = 0o600

// ---------------------------------------------------------------------------
// 内嵌 payload（node 源码）：shell heredoc 与 PowerShell here-string 都按字面量
// 嵌入，因此 payload 内不得使用反引号模板串与 ${} 插值，统一用字符串拼接。
// ---------------------------------------------------------------------------

const PAYLOAD_HEAD = `#!/usr/bin/env node
// ============================================================
// fishnet 一键入网客户端（本文件由服务器生成，内含一次性令牌）
//  - 令牌一次性：本脚本只能成功运行一次；请勿转发给他人。
//  - 运行结束后外层启动脚本会自动删除本文件；请勿提交进版本库。
//  - 由 fishnet 的 lib/client-bootstrap.js 生成，请勿手改。
// ============================================================
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import { spawn, spawnSync } from 'node:child_process'
`

const PAYLOAD_TAIL = `

const PROTOCOL = 'fishnet-join-v1'
const JOIN_PATH = '/fishnet/pair/join'
const PENDING_FILE = 'bootstrap-pending.json'

function die(msg, flags) {
  const err = new Error(String(msg || '入网失败'))
  err.friendly = true
  if (flags && flags.preservePackage) err.preservePackage = true
  throw err
}

function friendly(err) {
  if (err && err.friendly) return err.message
  return '发生未预期的错误：' + String((err && err.message) || err)
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(Buffer.from(String(text), 'utf8')).digest('hex')
}

function stateDir() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'fishnet')
}

/** 原子写敏感状态文件：临时文件 + rename，权限 0600。 */
function writePrivateFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = file + '.tmp-' + crypto.randomBytes(4).toString('hex')
  fs.writeFileSync(tmp, content, { mode: 0o600 })
  fs.renameSync(tmp, file)
  try { fs.chmodSync(file, 0o600) } catch { /* Windows 上尽力而为 */ }
}

/** 复用已有设备 id（与 fishnet loadDeviceId 同规则），保证重启后身份稳定。 */
function localIdentity(state) {
  const idFile = path.join(state, 'id')
  try {
    const saved = fs.readFileSync(idFile, 'utf8').trim()
    if (/^[0-9a-fA-F-]{36}$/.test(saved)) return saved
  } catch { /* 首次运行：新建 */ }
  return crypto.randomUUID()
}

function postJson(base, pathName, body, timeoutMs) {
  const url = new URL(base + pathName)
  const mod = url.protocol === 'https:' ? https : http
  const data = Buffer.from(JSON.stringify(body), 'utf8')
  return new Promise((resolve, reject) => {
    const req = mod.request({
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search,
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8', 'content-length': data.length },
      timeout: timeoutMs,
    }, (res) => {
      let raw = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { raw += c })
      res.on('end', () => resolve({ status: res.statusCode, text: raw }))
    })
    req.on('timeout', () => req.destroy(new Error('连接服务器超时')))
    req.on('error', reject)
    req.end(data)
  })
}

/**
 * 校验服务器响应与签名凭证（pinned 公钥，任何一项不符立即中止）。
 * 签名：Ed25519，对 UTF-8 的 JSON.stringify(proof) 验签，签名为 base64。
 */
function validateProof(json, expect) {
  if (!json || json.ok !== true || !json.id) die('服务器响应异常（缺少 ok/id），已中止。')
  if (json.id !== expect.serverId) {
    die('服务器身份不匹配：响应 id 与邀请中的服务器 id 不一致，已中止（请勿在不信任的网络里继续）。')
  }
  const proof = json.proof
  if (!proof || typeof proof !== 'object') die('服务器未返回签名凭证（proof），已中止。')
  if (proof.protocol !== PROTOCOL) die('签名凭证协议不匹配（应为 ' + PROTOCOL + '），已中止。')
  if (proof.serverId !== expect.serverId) die('签名凭证里的服务器 id 与邀请不一致，已中止。')
  if (proof.serverNetworkId !== expect.serverNetworkId) die('签名凭证里的网络 id 与邀请不一致，已中止。')
  if (proof.clientId !== expect.clientId) die('签名凭证里的本机 id 与本次请求不一致，已中止。')
  if (proof.clientNonce !== expect.clientNonce) {
    die('签名凭证里的随机数（nonce）与本次请求不一致，可能遭到重放，已中止。')
  }
  if (String(proof.tokenSha256 || '').toLowerCase() !== expect.tokenSha256) {
    die('签名凭证里的令牌指纹（tokenSha256）与本次邀请不一致，已中止。')
  }
  if (!proof.key || typeof proof.key !== 'string') die('签名凭证缺少服务器密钥，已中止。')
  if (json.key !== proof.key) die('服务器响应密钥与签名凭证不一致，已中止。')
  if (proof.role !== expect.role) die('签名凭证里的角色与邀请不一致，已中止。')
  // issuedAt 时间窗（±10 分钟钟差容忍）：与共享 verifyJoinResponse 同口径。
  // 服务器发 epoch 毫秒数字，也接受 ISO 时间戳；缺失/不可解析/超出窗口都拒绝，
  // 防止旧凭证（响应丢失后的延迟重放）被当成有效响应。
  if (proof.issuedAt === undefined || proof.issuedAt === null || proof.issuedAt === '') {
    die('签名凭证缺少签发时间（issuedAt），已中止。')
  }
  const issuedAtMs = typeof proof.issuedAt === 'number'
    ? proof.issuedAt
    : Date.parse(String(proof.issuedAt))
  if (!Number.isFinite(issuedAtMs)) {
    die('签名凭证的签发时间（issuedAt）无法解析，已中止。')
  }
  if (Math.abs(Date.now() - issuedAtMs) > 10 * 60 * 1000) {
    die('签名凭证已过期：签发时间（issuedAt）超出 ±10 分钟窗口，可能遭到重放，已中止。')
  }
  if (!json.signature || typeof json.signature !== 'string') die('服务器响应缺少签名，已中止。')
  let verified = false
  try {
    const publicKey = crypto.createPublicKey(expect.serverPublicKeyPem)
    verified = crypto.verify(null, Buffer.from(JSON.stringify(proof), 'utf8'), publicKey,
      Buffer.from(json.signature, 'base64'))
  } catch (err) {
    die('签名校验失败（公钥或签名格式无效）：' + String((err && err.message) || err))
  }
  if (!verified) {
    die('服务器签名校验失败：响应签名与邀请内固定的服务器公钥不匹配，已中止（请勿继续，联系服务器管理员确认）。')
  }
  return proof
}

/** 内嵌软件包落盘并校验 SHA-256；不匹配即视为被篡改，立即中止（在 join 之前调用）。 */
function writeAndVerifyPackage() {
  const bytes = Buffer.from(String(M.packageBase64).replace(/\\s+/g, ''), 'base64')
  const digest = crypto.createHash('sha256').update(bytes).digest('hex')
  if (digest !== String(M.packageSha256 || '').trim().toLowerCase()) {
    die('软件包校验失败：SHA-256 与邀请清单不一致，文件可能被篡改，已中止（一次性令牌尚未消耗）。')
  }
  const file = path.join(os.tmpdir(), 'fishnet-bootstrap-' + crypto.randomBytes(6).toString('hex') + '.tgz')
  fs.writeFileSync(file, bytes, { mode: 0o600 })
  return file
}

/**
 * Run the DSH CLI without putting the invite token in argv/env. Windows installs
 * expose dsh.cmd; invoke it through a quoted PowerShell call rather than trying
 * to spawn a .cmd file directly (which fails with EINVAL on supported Node LTS).
 */
function runDsh(args) {
  if (process.platform !== 'win32') return spawnSync('dsh', args, { encoding: 'utf8' })
  const psQuote = (value) => "'" + String(value).replace(/'/g, "''") + "'"
  const command = '& dsh ' + args.map(psQuote).join(' ') + '; exit $LASTEXITCODE'
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8' })
}

/** 预检：dsh CLI 是否可用（join 会消费一次性令牌，必须先确认环境）。 */
function ensureDshAvailable() {
  const r = runDsh(['--version'])
  if (r.error && r.error.code === 'ENOENT') {
    die('预检失败：未检测到 dsh 命令行。请先安装 DSH CLI 再运行本脚本（一次性令牌尚未消耗）。')
  }
  if (r.status !== 0) {
    die('预检失败：dsh --version 未能成功运行（退出码 ' + String(r.status) + '）；请检查 DSH 安装。')
  }
  return 'dsh'
}

/**
 * 本地 pending 记录（0600）：id / key / clientNonce / bootstrapId / serverId，
 * 绝不含 token。POST 之前持久化；响应丢失后重跑时原样重发同一请求，
 * 服务器按 bootstrapId + token 哈希 + 客户端 id/key/nonce 返回同一签名凭证；
 * trust / manual-peers 写完即删。
 */
function pendingFile(state) {
  return path.join(state, PENDING_FILE)
}

function readPendingRecord(state) {
  try {
    const p = JSON.parse(fs.readFileSync(pendingFile(state), 'utf8'))
    if (!p || p.version !== 1 || !p.id || !p.key || !p.clientNonce) return null
    if (p.serverId !== M.serverId) return null
    if ((p.bootstrapId || null) !== (M.buildId || null)) return null
    return p
  } catch { /* 无记录：全新入网 */ }
  return null
}

function writePendingRecord(state, rec) {
  writePrivateFile(pendingFile(state), JSON.stringify({
    version: 1,
    serverId: M.serverId,
    serverNetworkId: M.serverNetworkId,
    bootstrapId: M.buildId || null,
    id: rec.id,
    key: rec.key,
    clientNonce: rec.clientNonce,
    createdAt: Date.now(),
  }, null, 2) + '\\n')
}

function removePendingRecord(state) {
  try { fs.rmSync(pendingFile(state), { force: true }) } catch { /* 尽力清理 */ }
}

/**
 * 幂等重跑判定：同一服务器已有本流程写入的信任记录（source=client-bootstrap，
 * 且 bootstrapId 匹配）→ 视为重跑，跳过已消费的一次性 join。
 */
function readBootstrapTrustRecord(state) {
  try {
    const t = JSON.parse(fs.readFileSync(path.join(state, 'trust.json'), 'utf8'))
    const rec = t && t.peers ? t.peers[M.serverId] : null
    if (rec && rec.source === 'client-bootstrap' && rec.peerKey && rec.role) {
      // 幂等仅限本地未过期：expiresAt 缺省/0/未来时间才可跳过 join；已过期走重新入网
      const expiresAt = Number(rec.expiresAt || 0)
      if (expiresAt > 0 && expiresAt <= Date.now()) return null
      if (M.buildId !== undefined && rec.bootstrapId !== M.buildId) return null
      return rec
    }
  } catch { /* 无记录或损坏：按首次入网处理 */ }
  return null
}

/** 幂等确保 id 与 manual-peers（0600 原子写；重跑路径不改 trust，避免覆盖原 myKey）。 */
function ensureIdAndManualPeers(state, localId, serverName) {
  writePrivateFile(path.join(state, 'id'), localId)
  const manualFile = path.join(state, 'manual-peers.json')
  let manual = []
  try {
    const prev = JSON.parse(fs.readFileSync(manualFile, 'utf8'))
    if (Array.isArray(prev)) manual = prev
  } catch { /* 全新设备：从零开始 */ }
  const u = new URL(M.serverUrl)
  const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80)
  const entry = {
    id: M.serverId,
    name: String(serverName || M.serverId),
    host: u.hostname,
    port,
    manual: true,
  }
  const next = manual.filter((p) => p && p.id !== M.serverId).concat([entry])
  writePrivateFile(manualFile, JSON.stringify(next, null, 2) + '\\n')
}

/** 配对状态落盘：trust.json + id + manual-peers.json（均为 0600，原子写）。 */
function writePairState(state, localId, serverJson, proof, myKey) {
  const trustFile = path.join(state, 'trust.json')
  let peers = {}
  try {
    const prev = JSON.parse(fs.readFileSync(trustFile, 'utf8'))
    if (prev && prev.peers && typeof prev.peers === 'object') peers = prev.peers
  } catch { /* 全新设备：从零开始 */ }
  peers[M.serverId] = {
    name: String(serverJson.name || M.serverId),
    peerKey: proof.key,
    myKey,
    role: proof.role,
    pairedAt: Date.now(),
    source: 'client-bootstrap',
    ...(M.buildId !== undefined ? { bootstrapId: M.buildId } : {}),
    ...(Number(M.peerExpiresAt) > 0 ? { expiresAt: Number(M.peerExpiresAt) } : {}),
  }
  writePrivateFile(trustFile, JSON.stringify({ peers }, null, 2) + '\\n')
  ensureIdAndManualPeers(state, localId, String(serverJson.name || M.serverId))
}

/** dsh flavor：用 dsh CLI 把插件包装进指定 profile（令牌不出现在任何 argv）。 */
function installDshPlugin(tgzFile) {
  const args = ['plugin', '--profile', M.profile, 'add', 'file:' + tgzFile]
  const r = runDsh(args)
  if (r.error && r.error.code === 'ENOENT') {
    die('未检测到 dsh 命令行。请先安装 DSH CLI 后重新运行本脚本（配对状态已保留）。', { preservePackage: true })
  }
  if (r.status === 0) return { bin: 'dsh', output: String(r.stdout || '') }
  const detail = String((r.stderr || '') + (r.stdout || '')).trim().slice(0, 400)
  const err = new Error('fishnet 插件安装失败（dsh）：' + (detail || '退出码 ' + r.status) +
    '。配对状态已保留在本机。')
  err.friendly = true
  err.preservePackage = true
  throw err
}

/** standalone flavor：解压内置 node 包并后台拉起 daemon。 */
function extractAndLaunch(tgzFile) {
  const dirName = 'fishnet-node-' + M.packageVersion
  const target = path.join(process.cwd(), dirName)
  const r = spawnSync('tar', ['xzf', tgzFile, '-C', '.'], { encoding: 'utf8' })
  if (r.status !== 0 || !fs.existsSync(target)) {
    die('软件包解压失败：' + String((r.stderr || '')).trim().slice(0, 300) + '（本机需要自带 tar，Windows 10+ 已内置）。')
  }
  const entry = path.join(target, 'lib', 'daemon', 'main.js')
  if (!fs.existsSync(entry)) die('软件包内容不完整（缺少 lib/daemon/main.js），已中止。')
  const child = spawn(process.execPath, ['lib/daemon/main.js'], {
    cwd: target,
    detached: true,
    stdio: 'ignore',
  })
  child.unref()
  return target
}

async function main() {
  let tgzFile = null
  let keptPackage = false
  try {
    if (!M || Number(M.version) !== 1) die('生成的脚本清单版本不受支持，请让服务器重新生成。')
    // (1) 先做过期检查，再谈别的
    const now = Date.now()
    if (!M.expiresAt || now >= Number(M.expiresAt)) {
      die('邀请已过期（有效期截止 ' + new Date(Number(M.expiresAt) || 0).toLocaleString() +
        '）。请让服务器重新生成邀请脚本。')
    }
    const state = stateDir()

    // (2) 预检（不消耗一次性令牌）：内嵌软件包完整性 + dsh CLI 可用性
    tgzFile = writeAndVerifyPackage()
    if (M.flavor !== 'standalone') ensureDshAvailable()

    // (3) 幂等重跑：同一服务器的既有入网状态 → 跳过 join（令牌已消费）
    const prior = readBootstrapTrustRecord(state)
    let proof
    let localId
    let myKey
    if (prior) {
      proof = { key: prior.peerKey, role: prior.role }
      localId = localIdentity(state)
      myKey = prior.myKey
      console.log('检测到同一服务器的既有入网状态，跳过一次性 join，直接进入安装/校验。')
      ensureIdAndManualPeers(state, localId, String(prior.name || M.serverId))
      removePendingRecord(state)
    } else {
      // (4) 本机身份：优先复用 pending 记录（响应丢失后的精确重试）
      const pending = readPendingRecord(state)
      let reused = false
      if (pending) {
        localId = pending.id
        myKey = pending.key
        reused = true
        console.log('检测到上次未完成的入网记录，按原参数重试（服务器将返回同一签名凭证）。')
      } else {
        localId = localIdentity(state)
        myKey = crypto.randomBytes(32).toString('hex')
        // POST 之前持久化 pending（绝不含 token），便于响应丢失后精确重试
        writePendingRecord(state, { id: localId, key: myKey, clientNonce: crypto.randomBytes(16).toString('hex') })
      }
      const pendingNow = readPendingRecord(state)
      const key = myKey
      const clientNonce = pendingNow ? pendingNow.clientNonce : crypto.randomBytes(16).toString('hex')
      // (5) join 请求：token 只进 HTTP 请求体，不进 argv / env / 日志
      const body = {
        token: M.token,
        id: localId,
        name: M.clientName || os.hostname(),
        key,
        clientNonce,
        expectedServerId: M.serverId,
        expectedNetworkId: M.serverNetworkId,
        ...(M.buildId !== undefined ? { bootstrapId: M.buildId } : {}),
      }
      let res
      try {
        res = await postJson(String(M.serverUrl).replace(/[/]+$/, ''), JOIN_PATH, body, 20000)
      } catch (err) {
        die('连接服务器失败（' + M.serverUrl + '）：' + String((err && err.message) || err) +
          '。本机已保存未完成记录，重新运行本脚本会按原参数重试。')
      }
      let json
      try { json = JSON.parse(res.text || '{}') } catch { die('服务器响应不是有效 JSON（HTTP ' + res.status + '）。') }
      if (res.status !== 200 || json.ok !== true) {
        // 安全约定：不回显服务器提供的任意 error 原文（可能内嵌 token）；
        // 只认白名单错误码，其余一律给通用提示（server_rejected）。
        const code = String((json && json.error) || '')
        const hints = {
          invite_not_found: '邀请不存在或已被使用（令牌一次性，请让服务器重新生成）。',
          invite_expired: '邀请已过期，请让服务器重新生成。',
          bad_request: '请求被拒绝（参数不完整）。',
        }
        die('服务器拒绝了入网请求（HTTP ' + res.status + '）。' +
          (hints[code] || '（server_rejected）请让服务器管理员检查邀请状态。'))
      }
      // (6) 校验响应与签名凭证
      proof = validateProof(json, {
        serverId: M.serverId,
        serverNetworkId: M.serverNetworkId,
        clientId: localId,
        clientNonce,
        tokenSha256: sha256Hex(M.token),
        role: M.role,
        serverPublicKeyPem: M.serverPublicKeyPem,
      })
      // (7) 状态先落盘（先于安装：dsh CLI 的 bundle reconcile 可能立即加载插件），
      //     写完 trust / manual-peers / id 后删除 pending 记录
      writePairState(state, localId, json, proof, key)
      removePendingRecord(state)
    }
    // (8) 安装/启动
    if (M.flavor === 'standalone') {
      const target = extractAndLaunch(tgzFile)
      console.log('==============================================')
      console.log(' fishnet 入网成功（独立节点）')
      console.log('   服务器：' + M.serverId + '（角色 ' + proof.role + '）')
      console.log('   本机 id：' + localId)
      console.log('   节点目录：' + target)
      console.log('   节点已在后台启动（node lib/daemon/main.js）。')
      console.log('   管理页: http://127.0.0.1:39700/ui（仅本机可访问）')
      console.log('==============================================')
    } else {
      installDshPlugin(tgzFile)
      console.log('==============================================')
      console.log(' fishnet 入网成功')
      console.log('   服务器：' + M.serverId + '（角色 ' + proof.role + '）')
      console.log('   本机 id：' + localId + '（状态目录 ' + state + '）')
      console.log('   fishnet 插件已安装到 DSH profile「' + M.profile + '」。')
      console.log('   插件已安装并纳入 profile 的 bundle 组合；')
      console.log('   ⚠ 已激活的 DSH 进程可能需要重启（或重载插件）后才会加载新节点。')
      console.log('   重启后可运行 fishnet_status 验证连接。')
      console.log('==============================================')
    }
  } catch (err) {
    // join 成功但安装失败：保留软件包与已写入的信任状态，给出手工重试命令
    if (err && err.preservePackage && tgzFile) {
      keptPackage = true
      console.error('[提示] 软件包已保留：' + tgzFile)
      console.error('[提示] 手工重试安装：dsh plugin --profile ' + M.profile + ' add file:' + tgzFile)
    }
    console.error('[fishnet 入网失败] ' + friendly(err))
    process.exitCode = 1
  } finally {
    // (9) 清理临时软件包（安装失败时保留以便手工重试）
    if (tgzFile && !keptPackage) {
      try { fs.rmSync(tgzFile, { force: true }) } catch { /* 尽力清理 */ }
    }
  }
}

main().catch((err) => {
  console.error('[fishnet 入网失败] ' + friendly(err))
  process.exit(1)
})
`

// ---------------------------------------------------------------------------
// 清单校验
// ---------------------------------------------------------------------------

/**
 * 校验并归一化 manifest（trim serverUrl 尾斜杠）。只读取内存对象，
 * 不落盘、不打印；任何缺失/非法字段都抛出带中文字段的友好错误。
 */
export function validateBootstrapManifest(manifest) {
  const m = manifest && typeof manifest === 'object' && !Array.isArray(manifest) ? manifest : null
  if (!m) throw new Error('清单无效：manifest 必须是一个对象')
  const need = (name, hint) => {
    throw new Error('清单缺少字段 ' + name + (hint ? '（' + hint + '）' : ''))
  }
  const str = (name, hint) => {
    const v = m[name]
    if (typeof v !== 'string' || !v.trim()) need(name, hint)
    return v.trim()
  }
  if (Number(m.version) !== 1) {
    throw new Error('清单 version 必须为 1（当前：' + JSON.stringify(m.version ?? null) + '）')
  }
  const serverUrlRaw = str('serverUrl', '形如 http://host:port')
  let parsedUrl
  try {
    parsedUrl = new URL(serverUrlRaw)
  } catch {
    throw new Error('清单 serverUrl 不是合法 URL：' + JSON.stringify(serverUrlRaw))
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('清单 serverUrl 只支持 http/https：' + JSON.stringify(serverUrlRaw))
  }
  const serverPublicKeyPem = str('serverPublicKeyPem', '服务器 Ed25519 公钥 PEM')
  if (!serverPublicKeyPem.includes('-----BEGIN PUBLIC KEY-----')) {
    throw new Error('清单 serverPublicKeyPem 不是 PEM 公钥（缺少 BEGIN PUBLIC KEY）')
  }
  const role = str('role', 'operator 或 admin')
  if (!SUPPORTED_ROLES.includes(role)) {
    throw new Error('清单 role 只支持 ' + SUPPORTED_ROLES.join('/') + '（当前：' + JSON.stringify(role) + '）')
  }
  const expiresAt = Number(m.expiresAt)
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
    throw new Error('清单 expiresAt 必须是正的毫秒时间戳')
  }
  if (m.peerExpiresAt !== undefined && m.peerExpiresAt !== null) {
    const pe = Number(m.peerExpiresAt)
    if (!Number.isInteger(pe) || pe < 0) {
      throw new Error('清单 peerExpiresAt 必须是非负整数毫秒时间戳（0 表示永久）')
    }
  }
  if (m.buildId !== undefined && m.buildId !== null) {
    const bid = String(m.buildId)
    if (!bid.trim() || bid.length > 128) {
      throw new Error('清单 buildId 必须是不超过 128 字符的非空字符串')
    }
  }
  const packageVersion = str('packageVersion', '软件包版本号')
  if (!/^[A-Za-z0-9._+-]+$/.test(packageVersion)) {
    throw new Error('清单 packageVersion 含不安全字符（只允许字母数字 ._+-）')
  }
  const packageSha256 = str('packageSha256', '软件包 tgz 的 SHA-256（64 位十六进制）')
  if (!/^[0-9a-fA-F]{64}$/.test(packageSha256)) {
    throw new Error('清单 packageSha256 必须是 64 位十六进制 SHA-256')
  }
  const packageBase64 = str('packageBase64', '软件包 tgz 的 base64 内容')
  let pkgBytes
  try {
    pkgBytes = Buffer.from(packageBase64.replace(/\s+/g, ''), 'base64')
  } catch {
    throw new Error('清单 packageBase64 不是合法 base64')
  }
  if (!pkgBytes || pkgBytes.length === 0) {
    throw new Error('清单 packageBase64 解不出任何软件包字节')
  }
  const flavor = str('flavor', 'dsh 或 standalone')
  if (!SUPPORTED_FLAVORS.includes(flavor)) {
    throw new Error('清单 flavor 只支持 ' + SUPPORTED_FLAVORS.join('/') + '（当前：' + JSON.stringify(flavor) + '）')
  }
  str('profile', 'DSH profile 名（dsh flavor 安装目标）')
  if (m.clientName !== undefined && (typeof m.clientName !== 'string' || m.clientName.length > 128)) {
    throw new Error('清单 clientName 必须是不超过 128 字符的字符串')
  }
  return {
    version: 1,
    serverUrl: serverUrlRaw.replace(/\/+$/, ''),
    serverId: str('serverId', '服务器设备 id'),
    serverNetworkId: str('serverNetworkId', 'fishnet 网络 id'),
    serverPublicKeyPem,
    token: str('token', '一次性邀请令牌'),
    role,
    expiresAt,
    packageVersion,
    packageSha256,
    packageBase64,
    flavor,
    profile: m.profile.trim(),
    ...(m.buildId !== undefined && m.buildId !== null ? { buildId: String(m.buildId).trim() } : {}),
    ...(m.peerExpiresAt !== undefined && m.peerExpiresAt !== null ? { peerExpiresAt: Number(m.peerExpiresAt) } : {}),
    ...(m.clientName !== undefined ? { clientName: m.clientName } : {}),
  }
}

/** 生成嵌入 payload 的 node 源码（清单以 JS 对象字面量内联，含 token）。 */
export function buildJoinPayloadSource(manifest) {
  // 始终走校验归一化：键序/裁剪必须稳定，嵌入内容与 generateClientBootstrap 一致
  const m = validateBootstrapManifest(manifest)
  const payload = PAYLOAD_HEAD + '\nconst M = ' + JSON.stringify(m) + ';\n' + PAYLOAD_TAIL + '\n'
  // 护栏：嵌入内容不得出现会破坏外层字面量结构的行（heredoc 分隔符 / PS 结束符 / BAT 标记行）
  for (const line of payload.split('\n')) {
    if (line === PAYLOAD_EOF) {
      throw new Error('清单内容包含保留分隔符 ' + PAYLOAD_EOF + '，无法安全嵌入脚本')
    }
    if (line === PS_PAYLOAD_MARKER) {
      throw new Error('清单内容包含保留标记行 ' + PS_PAYLOAD_MARKER + '，无法安全嵌入脚本')
    }
    if (/^'@/.test(line)) {
      throw new Error('清单内容包含 PowerShell here-string 结束符（行首 \'@），无法安全嵌入脚本')
    }
  }
  return payload
}

/** Linux/macOS shell 启动脚本：payload 以带引号分隔符的 heredoc 按字面量嵌入。 */
function buildShellScript(payload) {
  const lines = [
    '#!/usr/bin/env sh',
    '# ============================================================',
    '# fishnet 一键入网（Linux / macOS）',
    '# 本脚本由服务器为本台设备生成，内含一次性入网令牌：',
    '#   - 令牌一次性，本脚本只能成功运行一次，请勿转发给他人；',
    '#   - 同一邀请还会生成 Windows 版（fishnet-<flavor>-windows.bat），',
    '#     两个脚本共享同一个一次性令牌，只能运行其中一个；',
    '#   - 运行需要本机已安装 Node.js 18+；dsh 版还需已安装 DSH CLI。',
    '# 运行：sh ./fishnet-join.sh',
    '# ============================================================',
    'set -u',
    'cd "$(cd "$(dirname "$0")" && pwd)" || exit 1',
    "if ! command -v node >/dev/null 2>&1; then",
    "  echo '[错误] 未检测到 Node.js。请先安装 Node.js 18+（https://nodejs.org）后重新运行本脚本。'",
    '  exit 1',
    'fi',
    'PAYLOAD="$(mktemp "${TMPDIR:-/tmp}/fishnet-join-payload-XXXXXXXX.mjs")" || exit 1',
    "trap 'rm -f \"$PAYLOAD\"' EXIT",
    "trap 'rm -f \"$PAYLOAD\"; exit 130' INT TERM",
    "cat > \"$PAYLOAD\" <<'" + PAYLOAD_EOF + "'",
    payload,
    PAYLOAD_EOF,
    'node "$PAYLOAD"',
    'exit $?',
    '',
  ]
  return lines.join('\n')
}

/** Windows 内嵌 PowerShell 段：payload 以单引号 here-string 按字面量嵌入。 */
function buildPowerShellPayload(payload) {
  const lines = [
    '# fishnet 一键入网 · 内嵌 PowerShell 段（由 fishnet-<flavor>-windows.bat 提取后运行）',
    '# 本段由服务器为本台设备生成，内含一次性入网令牌（不进 argv / 环境变量 / 日志）。',
    "$ErrorActionPreference = 'Stop'",
    '# 工作目录：双击的 BAT 所在目录（BAT 通过 FISHNET_JOIN_DIR 传入；standalone 解压落在这里）',
    '$dir = $env:FISHNET_JOIN_DIR',
    'if (-not $dir) { $dir = $PSScriptRoot }',
    'Set-Location -LiteralPath $dir',
    '$node = Get-Command node -ErrorAction SilentlyContinue',
    'if (-not $node) {',
    "  Write-Host '[错误] 未检测到 Node.js。请先安装 Node.js 18+（https://nodejs.org）后重新运行本脚本。'",
    '  exit 1',
    '}',
    "$payload = Join-Path ([IO.Path]::GetTempPath()) ('fishnet-join-payload-' + [Guid]::NewGuid().ToString('N') + '.mjs')",
    "$payloadText = @'",
    payload,
    "'@",
    'try {',
    '  [IO.File]::WriteAllText($payload, $payloadText, (New-Object System.Text.UTF8Encoding($false)))',
    '  & node $payload',
    '  exit $LASTEXITCODE',
    '}',
    'finally {',
    '  Remove-Item -LiteralPath $payload -Force -ErrorAction SilentlyContinue',
    '}',
  ]
  return lines.join('\r\n') + '\r\n'
}

/**
 * Windows 工件：双击即可运行的自解压 BAT。
 * 结构：cmd 前导（定位自身 → 随机临时目录 → 尽力收紧 ACL → 提取标记行之后的
 * PowerShell 段到临时 ps1 → -File 运行 → 清理）+ 标记行 + PowerShell 段。
 * 令牌只存在于文件内嵌内容里；不用 -EncodedCommand（会经 argv 暴露 payload）。
 */
function buildWindowsBatScript(psPayload) {
  const extractPs = "$self='%SELF%';$lines=[IO.File]::ReadAllLines($self);"
    + "$idx=[Array]::IndexOf($lines,'" + PS_PAYLOAD_MARKER + "');"
    + 'if($idx -lt 0){exit 3};'
    + '$rest=[string]::Join([Environment]::NewLine,$lines[($idx+1)..($lines.Count-1)]);'
    + "[IO.File]::WriteAllText((Join-Path $env:FISHNET_WORKDIR 'fishnet-payload.ps1'),$rest,(New-Object System.Text.UTF8Encoding($true)))"
  const lines = [
    '@echo off',
    'chcp 65001 >nul',
    'rem ============================================================',
    'rem fishnet 一键入网（Windows）——双击即可运行',
    'rem 本脚本由服务器为本台设备生成，内含一次性入网令牌：',
    'rem   - 令牌一次性，本脚本只能成功运行一次，请勿转发给他人；',
    'rem   - 同一邀请还会生成 Linux/macOS shell 版（fishnet-join.sh），',
    'rem     两个脚本共享同一个一次性令牌，只能运行其中一个；',
    'rem   - 运行需要本机已安装 Node.js 18+；dsh 版还需已安装 DSH CLI。',
    'rem ============================================================',
    'setlocal EnableExtensions',
    'set "SELF=%~f0"',
    'set "FISHNET_JOIN_DIR=%~dp0"',
    'set "FISHNET_WORKDIR=%TEMP%\\fishnet-join-%RANDOM%%RANDOM%%RANDOM%"',
    'mkdir "%FISHNET_WORKDIR%" >nul 2>&1',
    'if not exist "%FISHNET_WORKDIR%\\" (',
    '  echo [错误] 无法创建临时目录，请检查 %TEMP% 是否可写。',
    '  exit /b 1',
    ')',
    'rem 尽力收紧临时目录 ACL（失败不影响流程）',
    'icacls "%FISHNET_WORKDIR%" /inheritance:r /grant:r "%USERNAME%:(OI)(CI)F" >nul 2>&1',
    'rem 从本文件尾部提取内嵌 PowerShell 段（标记行之后全部内容）到临时 ps1',
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "${extractPs}"`,
    'if errorlevel 1 (',
    '  echo [错误] 无法提取内嵌脚本，文件可能不完整。',
    '  rd /s /q "%FISHNET_WORKDIR%" >nul 2>&1',
    '  exit /b 1',
    ')',
    'powershell -NoProfile -ExecutionPolicy Bypass -File "%FISHNET_WORKDIR%\\fishnet-payload.ps1"',
    'set "RC=%ERRORLEVEL%"',
    'rd /s /q "%FISHNET_WORKDIR%" >nul 2>&1',
    'exit /b %RC%',
    PS_PAYLOAD_MARKER,
    psPayload,
  ]
  return lines.join('\r\n') + '\r\n'
}

/**
 * 集成入口：generateClientBootstrap(manifest) → { linux, windows }。
 * 两个字符串都内含一次性令牌（脚本体），由服务器作为短时效下载工件保存。
 */
export function generateClientBootstrap(manifest) {
  const payload = buildJoinPayloadSource(manifest)
  const psPayload = buildPowerShellPayload(payload)
  return { linux: buildShellScript(payload), windows: buildWindowsBatScript(psPayload) }
}

/**
 * 生成并附带不含 token 的元信息（服务器保存工件时用于展示/索引）。
 * meta 永远不包含 token 与 packageBase64。
 */
export function buildClientBootstrap(manifest) {
  const m = validateBootstrapManifest(manifest)
  const { linux, windows } = generateClientBootstrap(m)
  return {
    linux,
    windows,
    meta: {
      serverId: m.serverId,
      serverNetworkId: m.serverNetworkId,
      role: m.role,
      flavor: m.flavor,
      profile: m.profile,
      expiresAt: m.expiresAt,
      ...(m.buildId !== undefined ? { buildId: m.buildId } : {}),
      ...(m.peerExpiresAt !== undefined ? { peerExpiresAt: m.peerExpiresAt } : {}),
      packageVersion: m.packageVersion,
      packageSha256: m.packageSha256,
      joinPath: JOIN_PATH,
      protocol: JOIN_PROTOCOL,
      files: { linux: SHELL_FILE_NAME, windows: windowsFileName(m.flavor) },
      bytes: { linux: Buffer.byteLength(linux, 'utf8'), windows: Buffer.byteLength(windows, 'utf8') },
    },
  }
}
