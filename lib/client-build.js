import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const MAX_CLIENT_PACKAGE = 16 * 1024 * 1024
const MAX_CLIENT_BUILDS = 16

function readPackage(root, config, version, flavor) {
  const releaseDir = path.resolve(root, String(config.release?.dir || 'fishnet-releases'))
  const manifestFile = path.resolve(releaseDir, String(config.release?.manifest || 'release.json'))
  let release
  try { release = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) } catch { throw new Error(`读取发布清单失败：${manifestFile}`) }
  if (release?.name !== 'dsh-fishnet') throw new Error('发布清单不是有效的 dsh-fishnet 包清单')
  if (String(release.version || '') !== String(version)) throw new Error(`发布包版本 ${release.version || '?'} 与服务端 ${version} 不一致，请先发布匹配版本`)

  // DSH flavor installs the plugin tgz. Standalone flavor needs the distinct
  // fishnet-node-<version>.tgz archive, not the npm package archive.
  const pkg = flavor === 'dsh'
    ? { file: release.file, sha256: release.sha256, size: release.size }
    : release.standalone
  if (!pkg?.file || path.basename(String(pkg.file)) !== String(pkg.file)) {
    throw new Error(flavor === 'standalone'
      ? '发布清单缺少 standalone 包；发布时请先构建 fishnet-node-<version>.tgz'
      : '发布清单缺少 dsh-fishnet tgz')
  }
  if (flavor === 'standalone' && String(pkg.file) !== `fishnet-node-${version}.tgz`) {
    throw new Error('standalone 包文件名与发布版本不匹配')
  }
  const file = path.resolve(releaseDir, String(pkg.file))
  if (path.dirname(file) !== releaseDir) throw new Error('发布包路径越界')
  let bytes
  try { bytes = fs.readFileSync(file) } catch { throw new Error(`找不到客户端安装包：${file}`) }
  if (!bytes.length || bytes.length > MAX_CLIENT_PACKAGE) throw new Error('客户端安装包为空或超过 16 MB 上限')
  const digest = createHash('sha256').update(bytes).digest('hex')
  const expected = String(pkg.sha256 || '').toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(expected) || expected !== digest) throw new Error('发布包 sha256 缺失或校验失败')
  if (Number(pkg.size) && Number(pkg.size) !== bytes.length) throw new Error('发布包大小与清单不一致')
  return { bytes, sha256: digest, version: String(release.version) }
}

/**
 * One-time client artifact service. Generated script files live only for the
 * invitation TTL, are private on disk, and are deleted on expiry/consumption.
 */
export function createClientBuildService({
  root,
  stateDir,
  config = {},
  currentVersion,
  id,
  identity,
  invites,
  audit,
  generateClientBootstrap,
  now = () => Date.now(),
} = {}) {
  const builds = new Map()

  const remove = (buildId, rec = builds.get(String(buildId || ''))) => {
    builds.delete(String(buildId || ''))
    for (const f of Object.values(rec?.files || {})) try { fs.rmSync(f.path, { force: true }) } catch { /* best effort */ }
  }
  const prune = () => {
    const ts = now()
    for (const [buildId, rec] of builds) if (!rec || ts >= Number(rec.expiresAt)) remove(buildId, rec)
    while (builds.size >= MAX_CLIENT_BUILDS) remove(builds.keys().next().value)
  }

  const getClientDownload = (buildId, platform) => {
    const rec = builds.get(String(buildId || ''))
    if (!rec || now() >= Number(rec.expiresAt)) {
      if (rec) remove(buildId, rec)
      return null
    }
    const file = rec.files?.[platform]
    if (!file) return null
    try { return { filename: file.filename, content: fs.readFileSync(file.path, 'utf8') } } catch { return null }
  }

  const createClientBuild = async (options = {}) => {
    prune()
    const flavor = ['dsh', 'standalone'].includes(String(options.flavor || 'dsh')) ? String(options.flavor || 'dsh') : ''
    if (!flavor) throw new Error('flavor 必须是 dsh 或 standalone')
    const role = ['operator', 'admin'].includes(String(options.role || 'operator')) ? String(options.role || 'operator') : ''
    if (!role) throw new Error('role 必须是 operator 或 admin')
    const minutes = Math.min(60, Math.max(1, Number(options.minutes ?? options.ttlMin) || 30))
    const requestedDeviceDays = Math.floor(Number(options.deviceTtlDays) || 0)
    const deviceTtlDays = requestedDeviceDays > 0 ? Math.min(365, Math.max(1, requestedDeviceDays)) : 0
    const peerExpiresAt = deviceTtlDays ? now() + deviceTtlDays * 24 * 60 * 60 * 1000 : 0
    const profile = String(options.profile || 'web').trim()
    if (!/^[a-zA-Z0-9._-]{1,32}$/.test(profile)) throw new Error('profile 名称格式无效')
    if (!identity?.deviceId || !identity?.publicKey || !identity?.privateKey) throw new Error('稳定网络身份尚不可用')

    let publicBaseUrl = ''
    if (String(options.baseUrl || '').trim()) {
      let parsed
      try { parsed = new URL(String(options.baseUrl).trim()) } catch { throw new Error('baseUrl 不是有效的 HTTP(S) URL') }
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
        throw new Error('baseUrl 只能是无凭据、无路径的 HTTP(S) origin，例如 https://fishnet.example.com')
      }
      publicBaseUrl = parsed.origin
    }

    const version = typeof currentVersion === 'function' ? currentVersion() : currentVersion
    const pkg = readPackage(root, config, version, flavor)
    const buildId = randomUUID()
    const invitation = invites.create({
      minutes,
      role,
      host: options.host,
      metadata: { source: 'client-build', bootstrapId: buildId, flavor, peerExpiresAt },
    })
    let serverUrl
    try {
      const inviteUrl = new URL(invitation.url)
      if (inviteUrl.protocol !== 'http:' || inviteUrl.username || inviteUrl.password || inviteUrl.pathname !== `/fishnet/invite/${invitation.token}`) {
        throw new Error('客户端连接地址无效；host 只能填可达的主机名或 IP，不要带协议、凭据或路径')
      }
      serverUrl = publicBaseUrl || inviteUrl.origin
    } catch (err) {
      invites.revoke(invitation.token)
      throw err
    }

    const manifest = {
      version: 1,
      serverUrl,
      serverId: id,
      serverNetworkId: identity.deviceId,
      serverPublicKeyPem: identity.publicKey,
      token: invitation.token,
      role,
      expiresAt: invitation.expiresAt,
      peerExpiresAt,
      deviceTtlDays,
      packageVersion: pkg.version,
      packageSha256: pkg.sha256,
      packageBase64: pkg.bytes.toString('base64'),
      flavor,
      profile,
      buildId,
    }
    const files = {}
    try {
      const generator = generateClientBootstrap || (await import('./client-bootstrap.js')).generateClientBootstrap
      const generated = generator(manifest)
      if (!generated || typeof generated.linux !== 'string' || typeof generated.windows !== 'string') {
        throw new Error('客户端生成器没有返回 linux/windows 脚本')
      }
      const outDir = path.join(stateDir, 'client-builds')
      fs.mkdirSync(outDir, { recursive: true, mode: 0o700 })
      for (const [platform, ext] of [['linux', 'sh'], ['windows', 'bat']]) {
        const file = path.join(outDir, `${buildId}.${ext}`)
        fs.writeFileSync(file, generated[platform], { mode: 0o600 })
        try { fs.chmodSync(file, 0o600) } catch { /* Windows ACLs inherit from the private state dir */ }
        files[platform] = { path: file, filename: `fishnet-${flavor}-${platform}.${ext}` }
      }
      builds.set(buildId, { expiresAt: invitation.expiresAt, files })
    } catch (err) {
      invites.revoke(invitation.token)
      for (const f of Object.values(files)) try { fs.rmSync(f.path, { force: true }) } catch { /* best effort */ }
      throw err
    }

    const base = `${serverUrl}/fishnet/bootstrap/download/${buildId}`
    audit?.write?.({ dir: 'local', op: 'client-build', peer: buildId, role, flavor, expiresAt: invitation.expiresAt })
    return {
      ok: true,
      buildId,
      flavor,
      role,
      profile,
      packageVersion: pkg.version,
      packageSize: pkg.bytes.length,
      expiresAt: invitation.expiresAt,
      peerExpiresAt,
      deviceTtlDays,
      oneTime: true,
      downloads: { linux: `${base}/linux`, windows: `${base}/windows` },
    }
  }

  return { createClientBuild, getClientDownload, consumeClientBuild: (buildId) => remove(buildId) }
}
