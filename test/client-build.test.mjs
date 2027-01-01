import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createClientBuildService } from '../lib/client-build.js'

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

function fixture(t) {
  const tmpRoot = path.join(os.homedir(), '.cache', 'fishnet-client-build-tests')
  fs.mkdirSync(tmpRoot, { recursive: true })
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'case-'))
  const releaseDir = path.join(dir, 'releases')
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(releaseDir, { recursive: true })
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const dshBytes = Buffer.from('fake plugin package tarball')
  const standaloneBytes = Buffer.from('fake standalone package tarball')
  fs.writeFileSync(path.join(releaseDir, 'dsh-fishnet-0.23.0.tgz'), dshBytes)
  fs.writeFileSync(path.join(releaseDir, 'fishnet-node-0.23.0.tgz'), standaloneBytes)
  fs.writeFileSync(path.join(releaseDir, 'release.json'), JSON.stringify({
    name: 'dsh-fishnet', version: '0.23.0', file: 'dsh-fishnet-0.23.0.tgz',
    size: dshBytes.length, sha256: digest(dshBytes),
    standalone: { file: 'fishnet-node-0.23.0.tgz', size: standaloneBytes.length, sha256: digest(standaloneBytes) },
  }))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ } })

  let now = Date.now()
  const issued = []
  const invites = {
    create(options) {
      const token = randomUUID().replace(/-/g, '')
      const rec = {
        token,
        host: options.host || '127.0.0.1',
        port: 39700,
        url: `http://${options.host || '127.0.0.1'}:39700/fishnet/invite/${token}`,
        role: options.role || 'operator',
        expiresAt: now + Math.max(1, Number(options.minutes) || 30) * 60_000,
        metadata: options.metadata,
      }
      issued.push(rec)
      return rec
    },
    revoke(token) { const i = issued.findIndex((x) => x.token === token); if (i >= 0) issued.splice(i, 1) },
  }
  const audit = { rows: [], write(row) { this.rows.push(row) } }
  const service = createClientBuildService({
    root: dir,
    stateDir,
    config: { release: { dir: 'releases', manifest: 'release.json' } },
    currentVersion: () => '0.23.0',
    id: 'server-device-id',
    identity: { deviceId: 'server-network-id', publicKey: '-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----', privateKey: 'private-key-not-used' },
    invites,
    audit,
    now: () => now,
    generateClientBootstrap: (manifest) => ({
      linux: `#!/bin/sh\n# ${manifest.flavor} ${manifest.packageSha256} ${manifest.token}`,
      windows: `@echo off\r\nrem ${manifest.flavor} ${manifest.packageSha256} ${manifest.token}`,
    }),
  })
  return { dir, stateDir, releaseDir, dshBytes, standaloneBytes, service, invites, audit, issued, setNow: (n) => { now = n } }
}

test('DSH build binds one-time invite, role/provenance, signed identity pins, package hash and expiring downloads', async (t) => {
  const f = fixture(t)
  const result = await f.service.createClientBuild({ flavor: 'dsh', role: 'operator', minutes: 1, profile: 'web', deviceTtlDays: 7 })
  assert.equal(result.ok, true)
  assert.equal(result.flavor, 'dsh')
  assert.equal(result.deviceTtlDays, 7)
  assert.equal(result.downloads.linux.includes(result.buildId), true)
  assert.equal(JSON.stringify(result).includes(f.issued[0].token), false, 'token 不得回显进返回元数据')
  assert.equal(f.issued[0].metadata.source, 'client-build')
  assert.equal(f.issued[0].metadata.bootstrapId, result.buildId)
  assert.ok(f.issued[0].metadata.peerExpiresAt > Date.now())
  const linux = f.service.getClientDownload(result.buildId, 'linux')
  const windows = f.service.getClientDownload(result.buildId, 'windows')
  assert.equal(linux.filename, `fishnet-dsh-linux.sh`)
  assert.match(linux.content, new RegExp(digest(f.dshBytes)))
  assert.match(linux.content, new RegExp(f.issued[0].token))
  assert.equal(windows.filename, `fishnet-dsh-windows.bat`)
  const stored = fs.readdirSync(path.join(f.stateDir, 'client-builds'))
  assert.equal(stored.length, 2)
  for (const file of stored) assert.equal(fs.statSync(path.join(f.stateDir, 'client-builds', file)).mode & 0o777, 0o600)

  f.setNow(result.expiresAt + 1)
  assert.equal(f.service.getClientDownload(result.buildId, 'linux'), null)
  assert.deepEqual(fs.readdirSync(path.join(f.stateDir, 'client-builds')), [])
})

test('standalone flavor selects the standalone archive, not the plugin tgz', async (t) => {
  const f = fixture(t)
  const result = await f.service.createClientBuild({ flavor: 'standalone', role: 'admin', minutes: 10 })
  const linux = f.service.getClientDownload(result.buildId, 'linux')
  assert.match(linux.content, new RegExp(digest(f.standaloneBytes)))
  assert.doesNotMatch(linux.content, new RegExp(digest(f.dshBytes)))
})

test('configured HTTPS origin is used for both join and artifact-download URLs', async (t) => {
  const f = fixture(t)
  const result = await f.service.createClientBuild({ flavor: 'dsh', baseUrl: 'https://fishnet.example.com:8443' })
  assert.match(result.downloads.linux, /^https:\/\/fishnet\.example\.com:8443\//)
  assert.match(result.downloads.windows, /^https:\/\/fishnet\.example\.com:8443\//)
})

test('baseUrl rejects credentials, paths and unsupported schemes', async (t) => {
  const f = fixture(t)
  await assert.rejects(() => f.service.createClientBuild({ baseUrl: 'https://user:pass@example.com' }), /baseUrl/)
  await assert.rejects(() => f.service.createClientBuild({ baseUrl: 'https://example.com/fishnet' }), /baseUrl/)
  await assert.rejects(() => f.service.createClientBuild({ baseUrl: 'ftp://example.com' }), /baseUrl/)
  assert.equal(f.issued.length, 0, '地址校验失败时不创建邀请')
})

test('standalone build fails closed when release metadata lacks the separate daemon archive', async (t) => {
  const f = fixture(t)
  const manifestPath = path.join(f.releaseDir, 'release.json')
  const release = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  delete release.standalone
  fs.writeFileSync(manifestPath, JSON.stringify(release))
  await assert.rejects(() => f.service.createClientBuild({ flavor: 'standalone' }), /缺少 standalone 包/)
  assert.equal(f.issued.length, 0, '缺少包时不得先创建并烧掉邀请')
})
