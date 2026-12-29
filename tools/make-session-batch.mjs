#!/usr/bin/env node
/**
 * make-session-batch.mjs —— 服务端一键生成整场会话的分发包。
 *
 * 用法：
 *   node tools/make-session-batch.mjs --server=http://x.x.x.x:45123 --code=ABC123 --names=大宝,二宝,三宝 [--out dist] [--zt-msi 路径] [--embed-node 目录]
 *   node tools/make-session-batch.mjs --home --server=https://... [--out dist] [--zt-msi 路径] [--embed-node 目录]
 *
 * --home 模式生成「每台服务器一个」的通用包：不需要房间码，同一个包发给谁都能用；
 * 同一时段连接到同一台服务器的人自动进入同一个局域网大厅（单人保留 10 分钟，2 人起持久）。
 *
 * 为每个席位名调 buildSessionPackage，产出：
 *   dist/fishnet-session-<席位名>-<version>.zip（无 powershell 时为 .tgz）
 *   dist/session-manifest.json —— 汇总清单（只含房间码/席位文件名/时间，绝不含任何密钥）
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSessionPackage } from './make-standalone.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  // 同时支持 --key value 与 --key=value 两种写法
  const flag = (name) => {
    const i = args.indexOf(name)
    if (i >= 0) return args[i + 1]
    const eq = args.find((a) => a.startsWith(`${name}=`))
    return eq ? eq.slice(name.length + 1) : undefined
  }
  const serverUrl = flag('--server')
  const roomCode = flag('--code')
  const home = args.includes('--home')
  const namesRaw = flag('--names') || ''
  const names = namesRaw.split(',').map((s) => s.trim()).filter(Boolean)
  if (!serverUrl || (home ? false : (!roomCode || names.length === 0))) {
    console.error('用法: node tools/make-session-batch.mjs --server=... --code=... --names=大宝,二宝,三宝 [--out dist] [--zt-msi 路径] [--embed-node 目录]')
    console.error('  或: node tools/make-session-batch.mjs --home --server=... [--out dist] [--zt-msi 路径] [--embed-node 目录]')
    process.exit(1)
  }
  const outDir = flag('--out') || 'dist'
  const ztMsiPath = flag('--zt-msi')
  const embedNode = args.includes('--embed-node') ? (flag('--embed-node') || true) : undefined
  const version = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version
  try {
    if (home) {
      // 每台服务器只生成一个通用包（无房间码、无席位名）
      const built = buildSessionPackage({
        outDir, serverUrl, home: true, version, ztMsiPath, embedNode,
        logger: (m) => console.log(m),
      })
      const packages = [{ dirName: built.dirName, archive: path.basename(built.archive), format: built.format }]
      const manifest = {
        mode: 'home',
        serverUrl,
        version,
        generatedAt: new Date().toISOString(),
        packages,
      }
      const manifestPath = path.join(path.resolve(REPO, outDir), 'session-manifest.json')
      fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
      console.log(`通用包完成: 1 个包（可发给任意多人使用），清单 ${manifestPath}`)
      process.exit(0)
    }
    const seats = []
    for (const seatName of names) {
      const built = buildSessionPackage({
        outDir, serverUrl, roomCode, seatName, version, ztMsiPath, embedNode,
        logger: (m) => console.log(m),
      })
      seats.push({ seatName, dirName: built.dirName, archive: path.basename(built.archive), format: built.format })
    }
    // 汇总清单：绝不含任何密钥/邀请串/凭据
    const manifest = {
      roomCode,
      serverUrl,
      version,
      generatedAt: new Date().toISOString(),
      seats,
    }
    const manifestPath = path.join(path.resolve(REPO, outDir), 'session-manifest.json')
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    console.log(`批次完成: ${seats.length} 个席位，清单 ${manifestPath}`)
  } catch (err) {
    console.error(`[失败] ${err.message}`)
    process.exit(1)
  }
}
