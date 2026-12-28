/**
 * 版本发布 / 自更新。
 *
 * 模型：**服务器发布，客户端拉取**。
 *   - 发布端把 release.json + dsh-fishnet-<ver>.tgz 放在 peer 的 release 目录里；
 *   - 客户端通过已建立的 peer 通道（LAN HTTP 或 staticPeer SSH）读 manifest、分块下载、
 *     校验 sha256（可选 ed25519 签名），再装进自己的 profile。
 *
 * 刻意不做的事：
 *   - 不自动重启引擎：装完只写 needsRestart，让用户挑时间；
 *   - 不静默降级：版本低于本机时默认拒绝，除非显式 allowDowngrade；
 *   - 不在校验失败时“继续装”：sha256 不符直接中止，旧版本原样保留。
 */
import { spawn } from 'node:child_process'
import { createHash, createPublicKey, verify } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** 把 "0.11.2" 这类版本拆成可比较的数字数组；非法返回 null。 */
export function parseVersion(value) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(value || '').trim())
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] || '' }
}

/** 比较两个版本；返回 -1 / 0 / 1，非法版本返回 null。 */
export function compareVersions(a, b) {
  const x = parseVersion(a)
  const y = parseVersion(b)
  if (!x || !y) return null
  for (const k of ['major', 'minor', 'patch']) {
    if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1
  }
  if (x.pre === y.pre) return 0
  if (!x.pre) return 1
  if (!y.pre) return -1
  return x.pre < y.pre ? -1 : 1
}

const CHUNK = 262144

/**
 * @param {object} options
 * @param {object} options.config 插件配置
 * @param {string} options.stateDir fishnet 状态目录
 * @param {() => string} options.currentVersion 本机插件版本
 * @param {Function} options.peerRequest 已配对的请求入口
 * @param {string} [options.profile] 要更新的 profile 名
 * @param {object} [options.logger]
 */
export function createReleaseManager({ config, stateDir, currentVersion, peerRequest, profile = 'web', logger }) {
  const rel = config.release || {}
  const dir = (rel.dir || 'fishnet-releases').replace(/\/+$/, '')
  const manifestName = rel.manifest || 'release.json'
  const publicKeyPem = rel.publicKey || ''
  const inbox = path.join(stateDir, 'inbox')
  const statePath = path.join(stateDir, 'release-state.json')

  const readJson = async (peer, p) => {
    const r = await peerRequest(peer, '/fishnet/read', { path: p, maxBytes: 1_000_000 })
    const body = r?.json ?? r
    if (!body || body.error) throw new Error(`读取 ${p} 失败: ${body?.error || '空响应'}`)
    try { return JSON.parse(body.content) } catch { throw new Error(`${p} 不是合法 JSON`) }
  }

  const fetchTo = async (peer, remotePath, dest) => {
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    const fd = fs.openSync(dest, 'w')
    const hash = createHash('sha256')
    let offset = 0
    try {
      for (let guard = 0; guard < 100000; guard++) {
        const r = await peerRequest(peer, `/fishnet/file/get?path=${encodeURIComponent(remotePath)}&offset=${offset}&len=${CHUNK}`, undefined, 120000, 'GET')
        const body = r?.json ?? r
        if (!body || body.error) throw new Error(`下载失败: ${body?.error || r?.status}`)
        const buf = Buffer.from(body.base64 || '', 'base64')
        if (buf.length) { fs.writeSync(fd, buf); hash.update(buf) }
        offset = Number(body.next) || offset + buf.length
        if (body.eof || buf.length === 0) break
      }
    } finally {
      fs.closeSync(fd)
    }
    return { path: dest, size: offset, sha256: hash.digest('hex') }
  }

  const verifyManifestSignature = (manifest) => {
    if (!publicKeyPem) return { ok: true, skipped: true }
    if (!manifest.signature) return { ok: false, reason: 'manifest 缺少签名，但本机配置了 release.publicKey' }
    try {
      const payload = [manifest.name, manifest.version, manifest.sha256, String(manifest.size)].join('\n')
      const ok = verify(null, Buffer.from(payload), createPublicKey(publicKeyPem), Buffer.from(String(manifest.signature), 'base64'))
      return ok ? { ok: true } : { ok: false, reason: '签名校验不通过' }
    } catch (err) {
      return { ok: false, reason: `签名校验异常: ${err.message}` }
    }
  }

  const installLocal = (tgz) => new Promise((resolve) => {
    const pkgPath = path.join(process.env.DSH_HOME || path.join(process.env.HOME || '/root', '.dsh'), 'profiles', profile, 'package.json')
    let snapshot = null
    try { snapshot = fs.readFileSync(pkgPath, 'utf8') } catch {}
    const child = spawn('dsh', ['plugin', '--profile', profile, 'add', `file:${tgz}`], {
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (c) => { out += c })
    child.stderr.on('data', (c) => { err += c })
    child.on('error', (e) => resolve({ ok: false, code: -1, out, err: e.message }))
    child.on('close', (code) => {
      if (code !== 0 && snapshot) {
        // pnpm 失败时把 profile 的依赖表还原，避免留下半装状态
        try { fs.writeFileSync(pkgPath, snapshot) } catch {}
      }
      resolve({ ok: code === 0, code, out, err })
    })
  })

  const writeState = (patch) => {
    let prev = {}
    try { prev = JSON.parse(fs.readFileSync(statePath, 'utf8')) } catch {}
    fs.mkdirSync(path.dirname(statePath), { recursive: true })
    fs.writeFileSync(statePath, JSON.stringify({ ...prev, ...patch, at: Date.now() }, null, 2) + '\n')
  }

  const readState = () => {
    try { return JSON.parse(fs.readFileSync(statePath, 'utf8')) } catch { return {} }
  }

  const restartLocal = async () => {
    const command = String(config.release?.restartCommand || '').trim()
    if (!command) return { ok: false, code: -1, out: '', err: '未配置 release.restartCommand；为避免误杀当前 DSH，默认不猜测重启方式' }
    const child = spawn('sh', ['-lc', command], { env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] })
    return await new Promise((resolve) => {
      let out = ''; let err = ''
      child.stdout.on('data', (c) => { out += c })
      child.stderr.on('data', (c) => { err += c })
      child.on('error', (error) => resolve({ ok: false, code: -1, out, err: error.message }))
      child.on('close', (code) => resolve({ ok: code === 0, code, out, err }))
    })
  }

  return {
    readState,
    async check(peer) {
      const manifest = await readJson(peer, `${dir}/${manifestName}`)
      const sig = verifyManifestSignature(manifest)
      const local = currentVersion()
      const cmp = compareVersions(local, manifest.version)
      if (cmp === null) throw new Error(`版本号无法比较：本机 ${local}，发布端 ${manifest.version}`)
      return {
        peer, local, latest: manifest.version, cmp,
        state: cmp < 0 ? 'update-available' : cmp === 0 ? 'up-to-date' : 'local-ahead',
        signature: sig.ok ? (sig.skipped ? 'skipped(未配置 publicKey)' : 'valid') : `invalid: ${sig.reason}`,
        manifest,
      }
    },

    async apply(peer, { allowDowngrade = false } = {}) {
      const info = await this.check(peer)
      if (!info.signature.startsWith('valid') && !info.signature.startsWith('skipped')) {
        throw new Error(`拒绝安装：${info.signature}`)
      }
      if (info.cmp === 0) return { ...info, installed: false, reason: 'already current' }
      if (info.cmp > 0 && !allowDowngrade) throw new Error(`拒绝降级：本机 ${info.local} > 发布端 ${info.latest}`)
      const m = info.manifest
      const remote = `${dir}/${m.file || `${m.name}-${m.version}.tgz`}`
      const dest = path.join(inbox, path.basename(remote))
      const got = await fetchTo(peer, remote, dest)
      if (m.size && got.size !== Number(m.size)) throw new Error(`大小不符：期望 ${m.size}，得到 ${got.size}`)
      if (String(m.sha256 || '').toLowerCase() !== got.sha256.toLowerCase()) {
        throw new Error(`sha256 不符：期望 ${m.sha256}，实际 ${got.sha256}`)
      }
      const res = await installLocal(dest)
      if (!res.ok) {
        writeState({ lastError: (res.err || res.out || '').slice(0, 2000), version: info.latest })
        throw new Error(`安装失败（旧版本保留）：${(res.err || res.out || '').slice(0, 400)}`)
      }
      writeState({ installed: info.latest, previous: info.local, needsRestart: true })
      logger?.info?.(`fishnet: 已安装 ${info.latest}，等待重启生效`)
      return { ...info, installed: true, sha256: got.sha256, telegram: undefined }
    },

    async orchestrate(peer, { allowDowngrade = false, restart = false, healthTimeoutMs = 60000, rollbackOnHealthFailure = false } = {}) {
      const before = currentVersion()
      const info = await this.apply(peer, { allowDowngrade })
      if (!info.installed || !restart) return { ...info, restarted: false, health: 'not-run' }
      writeState({ ...readState(), phase: 'restarting', before, target: info.latest })
      const restarted = await restartLocal()
      if (!restarted.ok) {
        writeState({ lastError: `restart failed: ${(restarted.err || restarted.out || '').slice(0, 2000)}`, phase: 'restart-failed' })
        throw new Error(`重启失败：${(restarted.err || restarted.out || '').slice(0, 400)}`)
      }
      const deadline = Date.now() + Math.max(5000, Number(healthTimeoutMs) || 60000)
      let observed = currentVersion()
      while (Date.now() < deadline && observed !== info.latest) {
        await new Promise((resolve) => setTimeout(resolve, 2000))
        observed = currentVersion()
      }
      if (observed !== info.latest) {
        writeState({ lastError: `health version mismatch: ${observed} != ${info.latest}`, phase: 'health-failed' })
        if (rollbackOnHealthFailure) writeState({ rollbackRequested: true, rollbackTarget: before })
        throw new Error(`健康检查失败：当前 ${observed}，期望 ${info.latest}`)
      }
      writeState({ installed: info.latest, previous: before, needsRestart: false, phase: 'healthy', healthVersion: observed })
      return { ...info, restarted: true, health: 'healthy', observedVersion: observed }
    },

    async versions(peers) {
      const local = currentVersion()
      const rows = [{ peer: 'local', version: local, role: 'self' }]
      for (const p of peers) {
        let latest = null
        let note = ''
        try { latest = (await readJson(p.id, `${dir}/${manifestName}`)).version } catch (err) { note = err.message.slice(0, 60) }
        rows.push({ peer: p.id, version: latest || '-', transport: p.transport || 'lan', note })
      }
      return { local, rows, state: readState() }
    },
  }
}
