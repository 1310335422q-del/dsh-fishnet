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
  // 同时支持 --key value 与 --key=value 两种写法
  const flag = (name) => {
    const i = args.indexOf(name)
    if (i >= 0) return args[i + 1]
    const eq = args.find((a) => a.startsWith(`${name}=`))
    return eq ? eq.slice(name.length + 1) : undefined
  }
  try {
    if (args.includes('--session')) {
      // 会话定制包：node tools/make-standalone.mjs --session --server=... --code=... --name=席位名
      // 或通用包：  node tools/make-standalone.mjs --session --home --server=...
      //            [--out dist] [--zt-msi 路径] [--embed-node <便携node目录>]
      const built = buildSessionPackage({
        outDir,
        serverUrl: flag('--server'),
        roomCode: flag('--code'),
        seatName: flag('--name'),
        home: args.includes('--home'),
        version,
        ztMsiPath: flag('--zt-msi'),
        embedNode: args.includes('--embed-node') ? (flag('--embed-node') || true) : undefined,
        logger: (m) => console.log(m),
      })
      console.log(`会话包: ${built.archive}`)
    }
    const built = buildStandalone({ outDir, version, logger: (m) => console.log(m) })
    if (doVerify) {
      await verifyStandalone(built.tgz, { logger: (m) => console.log(m) })
    }
  } catch (err) {
    console.error(`[失败] ${err.message}`)
    process.exit(1)
  }
}

// ============================================================
// 会话定制包（Windows 会话大厅）：按房间码为每个席位生成开箱即用的 zip
// ============================================================

/**
 * 与 buildStandalone 相同的 bundle 核心（lib/ + node_modules 传递闭包 + LICENSE + package.json）。
 * 新增的独立实现，不改动 buildStandalone 原有行为。
 */
function copySessionBundleCore(rootDir, version, log) {
  fs.cpSync(path.join(REPO, 'lib'), path.join(rootDir, 'lib'), { recursive: true })
  const bundleNM = path.join(rootDir, 'node_modules')
  fs.mkdirSync(bundleNM, { recursive: true })
  const visited = new Set()
  copyDepClosure('@deepseek-ai/schemastery', bundleNM, visited, log)
  fs.copyFileSync(path.join(REPO, 'LICENSE'), path.join(rootDir, 'LICENSE'))
  const pkg = { name: 'fishnet-node', private: true, version, type: 'module' }
  fs.writeFileSync(path.join(rootDir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
}

/**
 * 生成 start-session.bat（CRLF、逐行中文注释）。
 * 会话参数直接写进脚本：朋友解压双击 → 自动装 ZeroTier → 凭房间码入厅。
 */
function writeStartSessionBat(dest, { serverUrl, roomCode, seatName, home = false }) {
  const lines = [
    '@echo off',
    'chcp 65001 >nul',
    'rem ============================================================',
    home
      ? 'rem fishnet 局域网大厅 —— 通用入厅脚本（同一个包可发给所有人）'
      : `rem fishnet 会话大厅 —— ${seatName} 的一键入厅脚本`,
    home
      ? 'rem 无需房间码：双击即可连接服务器并加入常设大厅（单人保留 10 分钟，2 人即持久）。'
      : `rem 房间码 ${roomCode} 已写在本脚本里，双击即可，无需任何输入。`,
    'rem ============================================================',
    '',
    'rem 切到本脚本所在目录（zip 解压出来的根目录）',
    'cd /d "%~dp0"',
    '',
    'rem ---- 需要管理员权限：zerotier-cli 只有管理员才能加入/退出虚拟局域网 ----',
    'fltmc >nul 2>&1',
    'if errorlevel 1 (',
    '  echo 需要管理员权限来配置 ZeroTier 虚拟局域网，正在请求授权（UAC 弹窗请点「是」）……',
    '  powershell -NoProfile -Command "Start-Process -FilePath \'%~f0\' -Verb RunAs"',
    '  exit /b',
    ')',
    '',
    'rem ---- 第 1 步：找到可用的 node ----',
    'rem 先看系统里有没有装 Node.js',
    'set "NODE_BIN=node"',
    'where node >nul 2>nul',
    'if errorlevel 1 (',
    '  rem 系统没有 node，看看包里是否自带了便携版（runtime\\node.exe）',
    '  if exist "runtime\\node.exe" (',
    '    echo [提示] 未检测到系统 Node.js，使用包内自带便携版 runtime\\node.exe',
    '    set "NODE_BIN=%~dp0runtime\\node.exe"',
    '  ) else (',
    '    echo [错误] 未检测到 Node.js，包内也没有便携版。',
    '    echo 请到 https://nodejs.org 安装 LTS 版（20 以上）后重新双击本脚本。',
    '    pause',
    '    exit /b 1',
    '  )',
    ')',
    '',
    'rem ---- 第 2 步：首次运行自动安装 ZeroTier（组网用）----',
    'rem ZeroTier 装好后才有 zerotier-cli.exe：PATH 或两个常见安装目录任一命中即视为已安装',
    'where zerotier-cli >nul 2>nul',
    'if not errorlevel 1 goto :zt_ok',
    'if exist "%ProgramFiles(x86)%\\ZeroTier\\One\\zerotier-cli.exe" goto :zt_ok',
    'if exist "%ProgramFiles%\\ZeroTier\\One\\zerotier-cli.exe" goto :zt_ok',
    'if not exist "redist\\ZeroTier.msi" (',
    '  rem 包里没带安装包（发包时未指定 --zt-msi），提示手动下载，不阻塞入厅',
    '  echo [提示] 包内未附带 ZeroTier 安装包。',
    '  echo 如果本机尚未安装 ZeroTier，请先到官网下载并安装 Windows 版：',
    'echo     https://www.zerotier.com/download/',
    '  echo 安装完成后重新双击本脚本。',
    '  goto :join',
    ')',
    'rem 即将静默安装（/qn），Windows 会弹出一次 UAC 提权，请点「是」授权',
    'echo 即将安装 ZeroTier 客户端（需要你点一次「是」授权）……',
    'msiexec /i "%~dp0redist\\ZeroTier.msi" /qn',
    'if errorlevel 1 (',
    '  echo [警告] ZeroTier 安装似乎未成功，可稍后手动运行 redist\\ZeroTier.msi。',
    '  echo 也可以直接继续，部分功能仍可用（详见 快速上手-session.md）。',
    ')',
    '',
    ':zt_ok',
    'rem 已检测到/已安装 ZeroTier，继续入厅',
    '',
    ':join',
    home
      ? 'rem ---- 第 3 步：无码加入服务器常设大厅（同一个包谁都能用）----'
      : 'rem ---- 第 3 步：凭房间码入厅（房间码已内置，无需输入）----',
    home
      ? `"%NODE_BIN%" bin\\fishnet-session.mjs --server=${serverUrl}`
      : `"%NODE_BIN%" bin\\fishnet-session.mjs --server=${serverUrl} --code=${roomCode} --name=${seatName}`,
    'rem ---- 结束：pause 保住窗口，方便看报错信息 ----',
    'pause',
    '',
  ]
  fs.writeFileSync(dest, lines.join('\r\n'), 'utf8')
}

/**
 * 打包：优先 powershell Compress-Archive → .zip；环境没有 powershell 则回退 tar czf → .tgz。
 * 返回 { archive, format }。
 */
function packArchive(absOut, dirName, log) {
  const zipName = `${dirName}.zip`
  const tgzName = `${dirName}.tgz`
  fs.rmSync(path.join(absOut, zipName), { force: true })
  fs.rmSync(path.join(absOut, tgzName), { force: true })
  // 检测 powershell（Windows 原生 / pwsh / WSL 里可能都没有）
  const probe = spawnSync('powershell', ['-NoProfile', '-Command', 'exit 0'])
  if (probe.status === 0) {
    const p = spawnSync('powershell', [
      '-NoProfile', '-Command',
      `Compress-Archive -Path '${dirName}\\*' -DestinationPath '${zipName}' -Force`,
    ], { cwd: absOut })
    if (p.status === 0) {
      log(`打包完成: ${zipName}（PowerShell Compress-Archive）`)
      return { archive: path.join(absOut, zipName), format: 'zip' }
    }
    log(`[提示] Compress-Archive 失败（${(p.stderr || '').toString().trim()}），回退 tar.gz`)
  }
  const tar = spawnSync('tar', ['czf', tgzName, `${dirName}/`], { cwd: absOut })
  if (tar.status !== 0) throw new Error(`tar 打包失败: ${(tar.stderr || '').toString().trim()}`)
  log(`打包完成: ${tgzName}（本机无 PowerShell，用 tar.gz；Windows 上可用 7-Zip / 资源管理器解压 tgz）`)
  return { archive: path.join(absOut, tgzName), format: 'tgz' }
}

/**
 * 生成「按会话定制的 Windows 会话包」。
 * 产出 <outDir>/fishnet-session-<seatName>-<version>/ + zip（或 tgz 回退）。
 * 返回 { rootDir, archive, format, dirName }。
 */
export function buildSessionPackage({
  outDir = 'dist',
  serverUrl,
  roomCode,
  seatName,
  home = false,
  version = '0.0.0',
  ztMsiPath,
  embedNode,
  logger,
} = {}) {
  const log = asLogger(logger)
  if (!serverUrl || (!home && (!roomCode || !seatName))) {
    throw new Error('buildSessionPackage 需要 serverUrl；通用包加 home:true，否则还需 roomCode、seatName')
  }
  const absOut = path.isAbsolute(outDir) ? outDir : path.join(REPO, outDir)
  fs.mkdirSync(absOut, { recursive: true })
  const dirName = home ? `fishnet-session-home-${version}` : `fishnet-session-${seatName}-${version}`
  const rootDir = path.join(absOut, dirName)
  fs.rmSync(rootDir, { recursive: true, force: true })
  fs.mkdirSync(rootDir, { recursive: true })
  log(`构建会话包 → ${rootDir}`)

  // 1) 复用独立节点包的 bundle 核心（lib/ + node_modules + LICENSE + package.json）
  copySessionBundleCore(rootDir, version, log)

  // 2) bin 会话入口占位说明（bin/fishnet-session.mjs 由会话 worker 并行开发，脚本按约定调用）
  fs.mkdirSync(path.join(rootDir, 'bin'), { recursive: true })
  // 把真正的客户端入口复制进去（之前只建了空目录，双击 start-session.bat 会找不到 bin\fishnet-session.mjs）
  fs.copyFileSync(path.join(REPO, 'bin', 'fishnet-session.mjs'), path.join(rootDir, 'bin', 'fishnet-session.mjs'))

  // 3) start-session.bat：通用包只内置服务器地址；按席位包额外内置房间码/席位名
  writeStartSessionBat(path.join(rootDir, 'start-session.bat'), { serverUrl, roomCode, seatName, home })

  // 4) redist\：ZeroTier msi（可选）+ 下载说明
  const redist = path.join(rootDir, 'redist')
  fs.mkdirSync(redist, { recursive: true })
  const redistNote = [
    '# redist 目录说明',
    '',
    '本目录用于放置 ZeroTier Windows 客户端安装包（ZeroTier.msi）。',
    '',
    '- 官网下载页：<https://www.zerotier.com/download/>（选 **Microsoft Windows** 版，32/64 位 .msi 直链）',
    '- 下载后把文件重命名为 `ZeroTier.msi` 放到本目录，然后重新运行 `start-session.bat` 即可静默安装。',
    `- 本包生成时的服务器地址：${serverUrl}`,
    home ? '- 本包是通用包：无需房间码，同一台服务器的所有人共用这一个包。' : `- 本包生成时的房间码：${roomCode}`,
    '- 若包内已附带 ZeroTier.msi，其 sha256 见同目录的 `ZeroTier.msi.sha256`。',
    '',
  ].join('\n')
  fs.writeFileSync(path.join(redist, '说明.md'), redistNote)
  let msiCopied = false
  if (ztMsiPath && fs.existsSync(ztMsiPath)) {
    fs.copyFileSync(ztMsiPath, path.join(redist, 'ZeroTier.msi'))
    const digest = crypto.createHash('sha256').update(fs.readFileSync(path.join(redist, 'ZeroTier.msi'))).digest('hex')
    fs.writeFileSync(path.join(redist, 'ZeroTier.msi.sha256'), `${digest}  ZeroTier.msi\n`)
    msiCopied = true
  } else if (ztMsiPath) {
    log(`[提示] --zt-msi 指定的文件不存在：${ztMsiPath}，跳过内置安装包（改为提示下载）`)
  }

  // 5) embedNode：可选内置便携 node（目录里须有 node.exe），拷到 runtime\
  if (embedNode) {
    const src = typeof embedNode === 'string' ? embedNode : null
    if (src && fs.existsSync(src)) {
      fs.cpSync(src, path.join(rootDir, 'runtime'), { recursive: true })
      log('  内置便携 Node（runtime/）')
    } else {
      log('[提示] embedNode 未提供有效目录，start-session.bat 已保留 runtime\\node.exe 检测分支')
    }
  }

  // 6) 会话版快速上手（中文 4 步 + 安全段 + FAQ）
  let guide = `# fishnet 会话大厅 · 快速上手（${seatName} 席位）

欢迎！这是一份**为你定制的入厅包**：房间码 \`${roomCode}\` 已经内置在
\`start-session.bat\` 里，不需要记、不需要输入。

## 四步进大厅

1. **解压**：把本压缩包解压到电脑上任意文件夹（推荐桌面）。
2. **双击**：双击 \`start-session.bat\`。
   - 运行需要管理员权限来配置 ZeroTier 虚拟局域网：Windows 弹出 UAC 时点「**是**」（首次运行还会自动安装 ZeroTier 客户端）。
   - 本机没装 Node.js 也能跑（${'若包内带 runtime\\node.exe 则自动使用；否则请先到 https://nodejs.org 装 LTS 版）'}。
3. **等队友**：窗口显示「已连接服务器」后，等房主把其他席位的包发给其余队友，各自双击即可。
4. **进大厅**：全部席位到齐后即可开始协作；散场时直接关掉本窗口即可。

## 安全说明（请务必读一遍）

- **权限等价于 operator（操作员）**：你授权后，大厅内其他设备**不能**在你电脑上
  执行任意命令，只能使用白名单内的长任务、受限文件读写、事件流等能力。
- **散场即焚**：临时大厅关闭时，所有临时凭证立刻作废，磁盘上不留任何残留。
- **全程有审计**：本机会话的操作记录写在 \`<DSH_HOME>/fishnet/\`
  （默认 \`~/.dsh/fishnet/\`）下的 \`audit.jsonl\` 与 \`daemon.log\`。

## 常见问题（FAQ）

**Q：双击后弹出的授权框（UAC）是什么？**
A：Windows 在确认「是否以管理员身份运行」——ZeroTier 的 \`zerotier-cli\` 只有管理员能加入/退出虚拟局域网，
所以每次启动都会请求一次授权，点「是」即可；首次运行还会自动安装 ZeroTier 客户端。

**Q：防火墙第一次弹窗要不要放行？**
A：要。选「允许访问」，ZeroTier 与 fishnet 需要通过网络通信。

**Q：提示找不到 zerotier-cli？**
A：说明 ZeroTier 没装成功。手动运行 \`redist\\ZeroTier.msi\` 安装后重试；
或先按脚本提示去官网 <https://www.zerotier.com/download/> 下载安装。

**Q：窗口一闪就没了？**
A：本脚本结尾有 pause，正常会停住等按键。若闪退，右键用「在终端中打开」
手动运行 \`node bin\\fishnet-session.mjs\` 查看报错。
`
  if (home) {
    // 通用包：不绑定房间码/席位名，同一个包可复制给所有人
    guide = guide
      .replace(`# fishnet 会话大厅 · 快速上手（${seatName} 席位）`, '# fishnet 局域网大厅 · 快速上手（通用包）')
      .replace(/欢迎！[\s\S]*?不需要记、不需要输入。/, '这是一个**通用入厅包**：不需要房间码，发给几个人都行。谁双击它，就连到同一台服务器；同一时段连接这台服务器的人自动进入同一个局域网大厅。')
      .replace('3. **等队友**：窗口显示「已连接服务器」后，等房主把其他席位的包发给其余队友，各自双击即可。', '3. **等队友**：窗口显示「已连接服务器」后，把这同一个包发给队友，各自双击即可；只有 1 人时大厅保留 10 分钟，2 人及以上进入大厅后持续有效。')
      .replace('4. **进大厅**：全部席位到齐后即可开始协作；散场时直接关掉本窗口即可。', '4. **进大厅**：2 人起自动开厅（虚拟局域网 + 临时大厅）；散场时关闭窗口，最后一人离开会自动散场。')
  }
  fs.writeFileSync(path.join(rootDir, '快速上手-session.md'), guide)

  // 7) 打 zip（无 powershell 回退 tar.gz）
  const { archive, format } = packArchive(absOut, dirName, log)
  log(`会话包内容: msi=${msiCopied ? '内置' : '未内置（脚本走提示下载分支）'}, embedNode=${embedNode ? '是' : '否'}`)
  return { rootDir, archive, format, dirName }
}
