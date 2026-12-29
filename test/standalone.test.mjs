/**
 * 独立节点包端到端：
 *   1) buildStandalone 构建产物完整（lib / 依赖闭包 / 启动脚本 / 指南 / tgz+sha256）。
 *   2) 用 bundle 里的 lib/daemon/main.js 拉起两个互相隔离的节点，
 *      A 创建邀请 → B pair-join → 双方 trust.json 都有对方，B 的 /ui 可访问。
 * 端口卫生：全部随机端口，绝不碰生产 39700/39799；发现端口两节点不同，互不干扰。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { buildStandalone } from '../tools/make-standalone.mjs'

const randPort = (base) => base + Math.floor(Math.random() * 500)

async function poll(fn, { timeoutMs = 12000, intervalMs = 120 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const v = await fn()
      if (v) return v
    } catch { /* 未就绪，继续等 */ }
    if (Date.now() > deadline) throw new Error('等待超时')
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

async function post(port, pathname, body) {
  const r = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  const text = await r.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* 非 JSON 响应 */ }
  return { status: r.status, json, text }
}

/** 拉起一个独立节点：返回 servicePort 与关停函数。 */
function startNode({ bundleDir, displayName }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-stand-'))
  const stateDir = path.join(home, 'fishnet')
  fs.mkdirSync(stateDir, { recursive: true })
  const cfg = {
    displayName,
    servicePort: randPort(26000),
    servicePortRange: 30,
    discoveryPort: randPort(46000),
  }
  fs.writeFileSync(path.join(stateDir, 'daemon-config.json'), JSON.stringify(cfg))
  const child = spawn(process.execPath, ['lib/daemon/main.js'], {
    cwd: bundleDir,
    env: { ...process.env, DSH_HOME: home, FISHNET_CTL_PORT: String(randPort(22000)) },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  const stderr = []
  child.stderr.on('data', (c) => stderr.push(c))

  const waitReady = poll(async () => {
    // 注意：ports.json 只在面板改端口时才落盘，首次启动没有；实际服务端口
    // 等于 daemon-config.json 配置值（空闲时原样绑定），故直接按配置端口探 healthz。
    let servicePort = null
    for (let p = cfg.servicePort; p < cfg.servicePort + 30; p += 1) {
      try {
        const r = await fetch(`http://127.0.0.1:${p}/fishnet/healthz`)
        if (r.status === 200) { servicePort = p; break }
      } catch { /* 该端口无服务，继续 */ }
    }
    if (!servicePort) return null
    const info = JSON.parse(fs.readFileSync(path.join(stateDir, 'daemon.json'), 'utf8'))
    return info.token && info.ctlPort ? { servicePort } : null
  })

  const stop = async () => {
    // 优先走 ctl 优雅关停（token 在 daemon.json 里，600ms 后才落盘）
    try {
      const info = await poll(() => {
        const j = JSON.parse(fs.readFileSync(path.join(stateDir, 'daemon.json'), 'utf8'))
        return j.token && j.ctlPort ? j : null
      }, { timeoutMs: 5000 })
      await post(info.ctlPort, '/ctl/shutdown', null).catch(() => {})
      await poll(() => child.exitCode !== null ? true : null, { timeoutMs: 4000 })
    } catch { /* daemon.json 没出来就硬杀 */ }
    if (child.exitCode === null) child.kill('SIGKILL')
  }

  const failMsg = () => `\n--- ${displayName} stderr ---\n${stderr.join('').slice(-1500)}`
  return { home, stateDir, waitReady, stop, failMsg }
}

test('buildStandalone：产物完整、依赖闭包齐全、tgz 校验和一致', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-build-'))
  const built = buildStandalone({ outDir, version: '0.0.0-test', logger: () => {} })
  try {
    const root = built.rootDir
    // 目录骨架
    assert.equal(fs.existsSync(path.join(root, 'lib', 'daemon', 'main.js')), true)
    assert.equal(fs.existsSync(path.join(root, 'lib', 'vendor', 'qrcode.js')), true)
    assert.equal(fs.existsSync(path.join(root, 'lib', 'vendor', 'LICENSE-qrcode-generator')), true)
    assert.equal(fs.existsSync(path.join(root, 'LICENSE')), true)
    assert.equal(fs.existsSync(path.join(root, 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs')), true)
    // 传递闭包：schemastery 依赖 @standard-schema/spec 与 @deepseek-ai/cosmokit
    assert.equal(fs.existsSync(path.join(root, 'node_modules', '@standard-schema', 'spec', 'package.json')), true)
    assert.equal(fs.existsSync(path.join(root, 'node_modules', '@deepseek-ai', 'cosmokit', 'package.json')), true)
    // 启动脚本与指南
    const sh = fs.readFileSync(path.join(root, 'start.sh'), 'utf8')
    assert.ok(sh.startsWith('#!/usr/bin/env bash'))
    assert.ok(sh.includes('nodejs.org'), '缺 node 时应提示去 nodejs.org')
    assert.ok(sh.includes('exec'), '应前台 exec 运行')
    assert.equal((fs.statSync(path.join(root, 'start.sh')).mode & 0o111) !== 0, true, 'start.sh 应有执行位')
    const bat = fs.readFileSync(path.join(root, 'start.bat'), 'utf8')
    assert.ok(bat.startsWith('@echo off'))
    assert.ok(bat.includes('chcp 65001'))
    assert.ok(bat.includes('pause'))
    assert.ok(bat.includes('lib\\daemon\\main.js'))
    const guide = fs.readFileSync(path.join(root, '快速上手.md'), 'utf8')
    assert.ok(guide.includes('39700'))
    assert.ok(guide.includes('operator'))
    assert.ok(guide.includes('防火墙'))
    // 最小 package.json
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
    assert.equal(pkg.name, 'fishnet-node')
    assert.equal(pkg.private, true)
    assert.equal(pkg.type, 'module')
    assert.equal(pkg.version, '0.0.0-test')
    // tgz + sha256 一致
    assert.equal(fs.existsSync(built.tgz), true)
    const declared = fs.readFileSync(`${built.tgz}.sha256`, 'utf8').split(/\s+/)[0]
    const actual = crypto.createHash('sha256').update(fs.readFileSync(built.tgz)).digest('hex')
    assert.equal(declared, actual)
    assert.ok(built.fileCount > 0 && built.bytes > 0)
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true })
  }
})

test('两个独立节点：invite-create → pair-join → 双方 trust 互相记录，/ui 可访问', async () => {
  const builtOut = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-build-'))
  const built = buildStandalone({ outDir: builtOut, version: '0.0.0-e2e', logger: () => {} })
  try {
    const a = startNode({ bundleDir: built.rootDir, displayName: '独立节点A' })
    const b = startNode({ bundleDir: built.rootDir, displayName: '独立节点B' })
    try {
      const ra = await a.waitReady
      const rb = await b.waitReady
      assert.ok(ra.servicePort, `A 未就绪${a.failMsg()}`)
      assert.ok(rb.servicePort, `B 未就绪${b.failMsg()}`)
      assert.notEqual(ra.servicePort, rb.servicePort, '两个节点的服务端口必须不同')

      // A 创建邀请（loopback，host 覆盖为本机）
      const cr = await post(ra.servicePort, '/fishnet/api/invite-create', { host: '127.0.0.1' })
      assert.equal(cr.status, 200, `invite-create 失败${a.failMsg()}`)
      assert.equal(cr.json.ok, true)
      const uri = cr.json.invite.uri
      assert.match(uri, /^fishnet:\/\/join\?host=127\.0\.0\.1&port=\d+&token=[0-9a-f]{32}/)

      // B 粘贴邀请串加入
      const jr = await post(rb.servicePort, '/fishnet/api/pair-join', { urlOrUri: uri })
      assert.equal(jr.status, 200, `pair-join 失败${b.failMsg()}`)
      assert.equal(jr.json.ok, true)

      // 双方 trust.json 都有对方
      const trustA = JSON.parse(fs.readFileSync(path.join(a.stateDir, 'trust.json'), 'utf8'))
      const trustB = JSON.parse(fs.readFileSync(path.join(b.stateDir, 'trust.json'), 'utf8'))
      const peerA = jr.json.peerId
      assert.ok(trustA.peers && Object.keys(trustA.peers).length > 0, 'A 应记录 B')
      assert.ok(trustB.peers && trustB.peers[peerA], 'B 应记录 A')
      assert.equal(Object.values(trustB.peers)[0].role, 'operator')

      // B 侧管理页可访问（loopback HTML）
      const ui = await fetch(`http://127.0.0.1:${rb.servicePort}/ui`)
      assert.equal(ui.status, 200)
      assert.ok((await ui.text()).includes('<!doctype html>'), '/ui 应返回 HTML')
    } finally {
      await a.stop()
      await b.stop()
    }
  } finally {
    // tgz 落在 outDir 的上一级（仓库约定），连同 .sha256 一起清掉
    fs.rmSync(built.tgz, { force: true })
    fs.rmSync(`${built.tgz}.sha256`, { force: true })
    fs.rmSync(builtOut, { recursive: true, force: true })
  }
})
