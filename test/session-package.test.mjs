#!/usr/bin/env node
/**
 * test/session-package.test.mjs —— 会话定制包构建测试。
 * 构建一个 session 包到临时目录，断言关键内容与安全性（无密钥泄漏）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { buildSessionPackage } from '../tools/make-standalone.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const VERSION = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version

test('buildSessionPackage 产出会话包结构与内置房间码', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-session-test-'))
  const roomCode = 'XT9K2M'
  try {
    const built = buildSessionPackage({
      outDir: out,
      serverUrl: 'http://127.0.0.1:45678',
      roomCode,
      seatName: '测试席',
      version: VERSION,
      logger: () => {},
    })
    assert.ok(built.rootDir.startsWith(out))
    assert.ok(fs.existsSync(path.join(built.rootDir, 'start-session.bat')))
    assert.ok(fs.existsSync(path.join(built.rootDir, '快速上手-session.md')))
    assert.ok(fs.existsSync(path.join(built.rootDir, 'redist', '说明.md')))
    assert.ok(fs.existsSync(path.join(built.rootDir, 'lib')))
    assert.ok(fs.existsSync(path.join(built.rootDir, 'node_modules')))
    assert.ok(fs.existsSync(path.join(built.rootDir, 'bin', 'fishnet-session.mjs')), '包里必须带客户端入口 bin/fishnet-session.mjs')
    // 包归档确实生成
    assert.ok(fs.existsSync(built.archive))
    assert.ok(['zip', 'tgz'].includes(built.format))

    // 关键断言：房间码 / 服务器 / 席位名写进了 start-session.bat
    const bat = fs.readFileSync(path.join(built.rootDir, 'start-session.bat'), 'utf8')
    assert.ok(bat.includes(`--code=${roomCode}`), 'bat 应含 --code=<roomCode>')
    assert.ok(bat.includes('--server=http://127.0.0.1:45678'), 'bat 应含 --server')
    assert.ok(bat.includes(`--name=测试席`), 'bat 应含 --name=<seatName>')
    assert.ok(bat.includes('ZeroTier.msi'), 'bat 应含 ZeroTier 安装分支')

    // 安全断言：归档与包目录内不得出现任何密钥字样
    const scan = (root) => {
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        const p = path.join(root, ent.name)
        if (ent.isDirectory()) scan(p)
        else if (/\.(md|json|bat|sha256|txt)$/.test(ent.name)) {
          const text = fs.readFileSync(p, 'utf8')
          for (const banned of ['BEGIN PRIVATE KEY', 'api_key', 'apiKey', 'secret', 'token']) {
            assert.ok(!text.includes(banned), `${p} 不应包含密钥字样 ${banned}`)
          }
        }
      }
    }
    scan(built.rootDir)

    // zip 格式时可用 powershell 列出（本机无 powershell 则跳过）
    if (built.format === 'zip') {
      const ps = spawnSync('powershell', ['-NoProfile', '-Command',
        `(Expand-Archive -Path '${built.archive}' -DestinationPath '${path.join(out, 'unz')}' -Force)`])
      assert.equal(ps.status, 0)
      assert.ok(fs.existsSync(path.join(out, 'unz', built.dirName, 'start-session.bat')))
    } else {
      const tar = spawnSync('tar', ['tzf', built.archive])
      assert.equal(tar.status, 0, 'tgz 应可列出')
    }
  } finally {
    fs.rmSync(out, { recursive: true, force: true })
  }
})

test('buildSessionPackage home 模式：每台服务器一个通用包（无房间码）', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-session-home-test-'))
  try {
    const built = buildSessionPackage({
      outDir: out,
      serverUrl: 'https://fishnet.idealcity.site',
      home: true,
      version: VERSION,
      logger: () => {},
    })
    assert.equal(built.dirName, `fishnet-session-home-${VERSION}`)
    assert.ok(fs.existsSync(built.archive))
    const bat = fs.readFileSync(path.join(built.rootDir, 'start-session.bat'), 'utf8')
    assert.ok(bat.includes('--server=https://fishnet.idealcity.site'), 'bat 应含服务器地址')
    assert.ok(!bat.includes('--code='), '通用包不应含房间码')
    assert.ok(!bat.includes('--name='), '通用包不应绑定席位名')
    assert.ok(bat.includes('Start-Process -FilePath') && bat.includes('-Verb RunAs'), 'bat 应自动请求管理员权限（zerotier-cli 需要）')
    assert.ok(bat.includes('%ProgramFiles(x86)%') && bat.includes('%ProgramFiles%'), 'bat 应覆盖 ZeroTier 的两个安装目录')
    assert.ok(bat.includes('--server=https://fishnet.idealcity.site"') || bat.includes('--server=https://fishnet.idealcity.site\r\n'), '启动命令应按通用模式生成')
    const guide = fs.readFileSync(path.join(built.rootDir, '快速上手-session.md'), 'utf8')
    assert.ok(guide.includes('通用包'), '指南应说明这是通用包')
    assert.ok(guide.includes('10 分钟'), '指南应说明单人保留 10 分钟')
    assert.ok(fs.existsSync(path.join(built.rootDir, 'bin', 'fishnet-session.mjs')), '通用包必须带客户端入口')
    // 安全：通用包不得夹带任何密钥/令牌
    for (const banned of ['BEGIN PRIVATE KEY', 'api_key', 'apiKey', 'ghp_', 'npm_']) {
      assert.ok(!guide.includes(banned))
    }
  } finally {
    fs.rmSync(out, { recursive: true, force: true })
  }
})
