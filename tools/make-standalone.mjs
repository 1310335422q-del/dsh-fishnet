#!/usr/bin/env node
/**
 * make-standalone.mjs —— 打「无 DSH 独立节点包」。
 *
 * 目标：把 fishnet 打成一个可以拷到任何一台 PC、解压一键运行就加入局域网的
 * 产物（fishnet-node-<version>.tgz）。收件人只需要装 Node.js 20+，不装 DSH。
 *
 * 用法：
 *   node tools/make-standalone.mjs            # 构建到 dist/
 *   node tools/make-standalone.mjs --out dist # 指定输出目录
 *   node tools/make-standalone.mjs --verify   # 构建后解包实测一次完整启动
 *
 * 约束：只用 Node 内建模块 + 子进程 tar，不引入任何 npm 依赖。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 统一日志：buildStandalone 的调用方可以传 console 或自己的 logger；返回可直接调用的函数。 */
const asLogger = (logger) => {
  if (typeof logger === 'function') return logger
  const fn = (logger && (logger.info || logger.log)) || (() => {})
  return fn
}

/**
 * 拷贝一个依赖包及其 node_modules 传递闭包。
 * 只做「本仓库 node_modules → bundle/node_modules」的物理拷贝，不做安装。
 */
function copyDepClosure(name, bundleNM, visited, log) {
  if (visited.has(name)) return
  visited.add(name)
  const src = path.join(REPO, 'node_modules', name)
  if (!fs.existsSync(src)) throw new Error(`依赖不在本仓库 node_modules：${name}`)
  const dest = path.join(bundleNM, name)
  fs.cpSync(src, dest, { recursive: true })
  log(`  拷贝依赖 ${name}`)
  // 顺着 package.json 的 dependencies 把传递闭包也搬进去
  const pkg = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'))
  for (const dep of Object.keys(pkg.dependencies || {})) {
    copyDepClosure(dep, bundleNM, visited, log)
  }
}

/**
 * 组装 <outDir>/fishnet-node-<version>/ 并打成 tgz。
 * 返回 { rootDir, tgz, sha256, fileCount, bytes }。
 */
export function buildStandalone({ outDir = 'dist', version = '0.0.0', logger } = {}) {
  const log = asLogger(logger)
  const absOut = path.isAbsolute(outDir) ? outDir : path.join(REPO, outDir)
  const dirName = `fishnet-node-${version}`
  const rootDir = path.join(absOut, dirName)
  fs.mkdirSync(rootDir, { recursive: true })

  log(`构建独立节点包 → ${rootDir}`)

  // 1) lib 全量拷贝（含 lib/vendor 的 qrcode.js 与它的 LICENSE）
  fs.cpSync(path.join(REPO, 'lib'), path.join(rootDir, 'lib'), { recursive: true })

  // 2) 唯一的外部依赖：@deepseek-ai/schemastery（本地 node_modules），连同传递闭包一起拷
  const bundleNM = path.join(rootDir, 'node_modules')
  fs.mkdirSync(bundleNM, { recursive: true })
  const visited = new Set()
  copyDepClosure('@deepseek-ai/schemastery', bundleNM, visited, log)

  // 3) LICENSE（本仓库 MIT）+ 最小化 package.json
  fs.copyFileSync(path.join(REPO, 'LICENSE'), path.join(rootDir, 'LICENSE'))
  const pkg = {
    name: 'fishnet-node',
    private: true,
    version,
    type: 'module',
  }
  fs.writeFileSync(path.join(rootDir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)

  // 4) Linux/macOS 启动脚本
  const startSh = [
    '#!/usr/bin/env bash',
    '# ============================================================',
    '# fishnet 独立节点 —— 一键启动脚本（无需安装 DSH）',
    '# 只需本机装有 Node.js 20+，双击/运行本脚本即可加入局域网。',
    '# ============================================================',
    '',
    '# 可选环境变量（不改也有默认值）：',
    '#   DSH_HOME          状态目录根（默认 ~/.dsh），配对/审计数据存于 <DSH_HOME>/fishnet',
    '#   FISHNET_ROOT      允许远程文件读写的根目录（默认 ~）',
    '#   FISHNET_CTL_PORT  本机控制端口（默认 39799，一般不用改）',
    '',
    'cd "$(cd "$(dirname "$0")" && pwd)" || exit 1',
    '',
    'echo "=============================================="',
    'echo " fishnet 独立节点启动中"',
    'echo " 配对/管理页: http://127.0.0.1:39700/ui"',
    'echo " 用浏览器打开上面的地址，即可看待配对申请、"',
    'echo " 点允许/拒绝，或创建邀请给别的设备扫码加入。"',
    'echo " 按 Ctrl+C 可随时退出。"',
    'echo "=============================================="',
    '',
    '# 检查 Node.js 是否可用',
    'NODE_BIN="$(command -v node 2>/dev/null || true)"',
    'if [ -z "$NODE_BIN" ]; then',
    '  echo "[错误] 未检测到 Node.js。请先到 https://nodejs.org 安装 LTS 版（20 以上），再重新运行本脚本。"',
    '  exit 1',
    'fi',
    '',
    '# 检查 Node 版本 >= 20',
    'NODE_MAJOR="$("$NODE_BIN" -p \'process.versions.node.split(".")[0]\' 2>/dev/null || echo 0)"',
    'if [ "$NODE_MAJOR" -lt 20 ]; then',
    '  echo "[错误] Node.js 版本过低（当前 $("$NODE_BIN" --version)），需要 20 以上。请到 https://nodejs.org 升级 LTS 版。"',
    '  exit 1',
    'fi',
    '',
    '# 前台运行 fishnetd（Ctrl+C 退出）',
    'exec "$NODE_BIN" lib/daemon/main.js',
    '',
  ].join('\n')
  fs.writeFileSync(path.join(rootDir, 'start.sh'), startSh)
  fs.chmodSync(path.join(rootDir, 'start.sh'), 0o755)

  // 5) Windows 启动脚本
  const startBat = [
    '@echo off',
    'chcp 65001 >nul',
    'rem ============================================================',
    'rem fishnet 独立节点 —— Windows 一键启动（无需安装 DSH）',
    'rem 只需本机装有 Node.js 20+，双击本脚本即可加入局域网。',
    'rem ============================================================',
    '',
    'cd /d "%~dp0"',
    '',
    'echo ==============================================',
    'echo  fishnet 独立节点启动中',
    'echo  配对/管理页: http://127.0.0.1:39700/ui',
    'echo  用浏览器打开上面的地址，即可看待配对申请、',
    'echo  点允许/拒绝，或创建邀请给别的设备扫码加入。',
    'echo  关闭本窗口即可停止节点。',
    'echo ==============================================',
    '',
    'where node >nul 2>nul',
    'if errorlevel 1 (',
    '  echo [错误] 未检测到 Node.js。请先到 https://nodejs.org 安装 LTS 版（20 以上），再重新运行本脚本。',
    '  pause',
    '  exit /b 1',
    ')',
    '',
    'rem 检查 Node 版本 >= 20',
    'set NODE_MAJOR=0',
    'for /f %%v in (\'node -p "process.versions.node.split(\'.\')[0]" 2^>nul\') do set NODE_MAJOR=%%v',
    'if %NODE_MAJOR% LSS 20 (',
    '  echo [错误] Node.js 版本过低，需要 20 以上。请到 https://nodejs.org 升级 LTS 版。',
    '  pause',
    '  exit /b 1',
    ')',
    '',
    'node lib\\daemon\\main.js',
    'pause',
    '',
  ].join('\r\n')
  fs.writeFileSync(path.join(rootDir, 'start.bat'), startBat)

  // 6) 面向对端 PC 主人的中文上手指南
  const guide = `# fishnet 独立节点 快速上手

欢迎使用 fishnet 独立节点包！这份包可以让你把这台电脑加入一个局域网协作网，
不需要安装任何开发环境，只要三步：

## 三步上手

1. **装 Node.js**：到 <https://nodejs.org> 下载并安装 **LTS 版**（20 以上）。
   一路下一步即可，装完后不用做任何配置。
2. **解压并运行**：把这份压缩包解压到任意文件夹，然后：
   - Windows：双击 \`start.bat\`
   - macOS / Linux：终端进入解压目录，运行 \`./start.sh\`
3. **打开管理页**：用浏览器访问 <http://127.0.0.1:39700/ui>。
   在这里你可以：等待别的设备发来配对申请并点「允许/拒绝」、
   创建邀请（二维码 / 链接 / 邀请串）发给要加入的设备、查看和解除已配对设备。

对方拿到邀请后，在自己那台机器的管理页粘贴邀请串（或扫码）即可完成配对。

## 安全说明（请务必读一遍）

- **配对必须由你本人批准**：陌生设备加入要靠你创建的一次性邀请，
  或在管理页点「允许」，任何一方不点头都连不上。
- **默认角色是 operator（操作员）**：配对的设备**不能**在你电脑上执行任意命令
  （raw exec 不开放给 operator），只能使用白名单内的长任务（jobs）、
  受限的文件读写、事件流和 HTTP 代理等能力。
- **所有操作都有审计**：本机日志与审计记录写在 \`<DSH_HOME>/fishnet/\`
  （默认 \`~/.dsh/fishnet/\`）下的 \`audit.jsonl\` 与 \`daemon.log\`，
  谁在什么时候做了什么一目了然。
- **解除配对**：在管理页选中对应设备点「解除配对」按钮即可，立即生效。
- **彻底断开**：停掉启动脚本（Ctrl+C 或关掉窗口）即可，本机不再对外提供服务。

## 常见问题（FAQ）

**Q：对端设备互相看不见？**
A：多为防火墙拦截。请在防火墙里放行本程序的 **UDP 39700**（发现端口）和
服务端口（默认 TCP **39700** 起，占用时自动向后找）。两台设备的发现端口
必须一致才互相可见。

**Q：端口和别的软件冲突，想换端口？**
A：编辑 \`<DSH_HOME>/fishnet/daemon-config.json\`（默认 \`~/.dsh/fishnet/daemon-config.json\`），
设置 \`"servicePort": 想要的服务端口\`、\`"discoveryPort": 想要的发现端口\`，重启脚本生效。

**Q：管理页打不开？**
A：确认脚本窗口还在前台运行，且地址是 \`http://127.0.0.1:39700/ui\`
（管理页只允许本机访问，这是有意设计）。

**Q：想限制远程能读写的范围？**
A：设置环境变量 \`FISHNET_ROOT\`（默认是用户主目录）后再启动，
远程文件操作只能在该目录内进行。
`
  fs.writeFileSync(path.join(rootDir, '快速上手.md'), guide)

  // 7) 统计 bundle 内容（文件数 / 字节数）
  let fileCount = 0
  let bytes = 0
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(p)
      else { fileCount += 1; bytes += fs.statSync(p).size }
    }
  }
  walk(rootDir)

  // 8) 用系统 tar 打包（子进程，在 outDir 内执行），并生成 .sha256
  //    归档按约定写到 outDir 的上一级（与仓库根的 dsh-fishnet-*.tgz 同级惯例）。
  const tgzName = `${dirName}.tgz`
  fs.rmSync(path.resolve(absOut, '..', tgzName), { force: true })
  const tar = spawnSync('tar', ['czf', `../${tgzName}`, `${dirName}/`], { cwd: absOut })
  if (tar.status !== 0) {
    throw new Error(`tar 打包失败: ${(tar.stderr || '').toString().trim()}`)
  }
  const tgzPath = path.resolve(absOut, '..', tgzName)
  const digest = crypto.createHash('sha256').update(fs.readFileSync(tgzPath)).digest('hex')
  fs.writeFileSync(`${tgzPath}.sha256`, `${digest}  ${tgzName}\n`)

  log(`打包完成: ${tgzName}（${fileCount} 个文件，${(bytes / 1024 / 1024).toFixed(2)} MB，sha256=${digest.slice(0, 12)}…）`)
  return { rootDir, tgz: tgzPath, sha256: digest, fileCount, bytes }
}

/** 轮询直到 fn 返回真值或超时。 */
async function poll(fn, { timeoutMs = 15000, intervalMs = 150 } = {}) {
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

/** 端口请求一次。 */
function request(port, pathname, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => resolve({ status: res.statusCode, body: raw }))
    })
    req.on('error', reject)
    req.end()
  })
}

/**
 * --verify：把 tgz 解到临时目录，真实拉起 daemon，等 healthz 200 后 ctl 关停。
 * 全程隔离：独立 DSH_HOME、随机 ctl/服务/发现端口，不碰生产端口。
 */
export async function verifyStandalone(tgz, { logger } = {}) {
  const log = asLogger(logger)
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-verify-'))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-verify-home-'))
  try {
    log('verify: 解包到临时目录…')
    const untar = spawnSync('tar', ['xzf', tgz], { cwd: work })
    if (untar.status !== 0) throw new Error(`解包失败: ${(untar.stderr || '').toString().trim()}`)
    const rootDir = fs.readdirSync(work).map((n) => path.join(work, n)).find((p) => fs.statSync(p).isDirectory())
    if (!rootDir) throw new Error('解包结果里没有目录')

    // 全随机端口：ctl / 服务 / 发现互不相干，也不碰生产 39700/39799
    const rand = (base) => base + Math.floor(Math.random() * 500)
    const ctlPort = rand(22000)
    const servicePort = rand(26000)
    const discoveryPort = rand(46000)
    const stateDir = path.join(home, 'fishnet')
    fs.mkdirSync(stateDir, { recursive: true })
    fs.writeFileSync(path.join(stateDir, 'daemon-config.json'), JSON.stringify({
      displayName: 'standalone-verify',
      servicePort,
      servicePortRange: 50,
      discoveryPort,
    }))

    log('verify: 启动 node lib/daemon/main.js …')
    const child = spawn(process.execPath, ['lib/daemon/main.js'], {
      cwd: rootDir,
      env: { ...process.env, DSH_HOME: home, FISHNET_CTL_PORT: String(ctlPort) },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    const stderr = []
    child.stderr.on('data', (c) => stderr.push(c))
    try {
      // 注意：ports.json 只在面板里改过端口时才落盘，首次启动没有。
      // daemon.json（启动约 600ms 后写）是「协议栈已起」的标志，servicePort 实际
      // 等于 daemon-config.json 里配置的值（空闲时 listenWithFallback 原样绑定）。
      await poll(() => {
        const raw = fs.readFileSync(path.join(stateDir, 'daemon.json'), 'utf8')
        const j = JSON.parse(raw)
        return j.token && j.ctlPort ? j : null
      }, { timeoutMs: 12000 })
      const daemonInfo = JSON.parse(fs.readFileSync(path.join(stateDir, 'daemon.json'), 'utf8'))
      // healthz 探测：先探配置端口，未中再向后扫一小段（覆盖自动回退的情形）
      const candidates = []
      for (let p = servicePort; p < servicePort + 50; p += 1) candidates.push(p)
      const realPort = await poll(async () => {
        for (const p of candidates) {
          try {
            const r = await request(p, '/fishnet/healthz')
            if (r.status === 200) return p
          } catch { /* 该端口无服务，继续 */ }
        }
        return null
      }, { timeoutMs: 12000 })
      log(`verify: healthz 200，服务端口 ${realPort}，邀请/配对栈正常`)

      // 从 daemon.json 拿 ctl token，走 ctl shutdown 优雅关停
      const done = await request(daemonInfo.ctlPort, '/ctl/shutdown', {
        method: 'POST',
        headers: { 'x-fishnet-ctl': daemonInfo.token },
      })
      if (done.status !== 200) throw new Error(`ctl shutdown 返回 ${done.status}`)
      await poll(() => child.exitCode !== null ? true : null, { timeoutMs: 4000 })
      log('verify: daemon 已优雅退出')
      log('standalone 验证通过')
      return { ok: true, servicePort: realPort }
    } catch (err) {
      const tail = stderr.join('').slice(-2000)
      child.kill('SIGKILL')
      throw new Error(`${err.message}${tail ? `\n--- daemon stderr ---\n${tail}` : ''}`)
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
    fs.rmSync(home, { recursive: true, force: true })
  }
}

// ---------- CLI 包装：读本仓库 package.json 的 version ----------
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const outIdx = args.indexOf('--out')
  const outDir = outIdx >= 0 ? args[outIdx + 1] : 'dist'
  const doVerify = args.includes('--verify')
  const version = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version
  try {
    const built = buildStandalone({ outDir, version, logger: (m) => console.log(m) })
    if (doVerify) {
      await verifyStandalone(built.tgz, { logger: (m) => console.log(m) })
    }
  } catch (err) {
    console.error(`[失败] ${err.message}`)
    process.exit(1)
  }
}
