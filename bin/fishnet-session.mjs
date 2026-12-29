#!/usr/bin/env node
/**
 * fishnet-session —— Windows 会话大厅客户端入口。
 *
 * 直接运行（无需房间码）即加入服务器的「常设大厅」；也可以带房间码加入指定房间。
 * 流程：预启动本机 fishnet daemon（可选）→ 认领席位 → 等激活 →
 * ZeroTier 虚拟局域网 → 大厅凭证采纳 → 在线显示。
 *
 * 用法：
 *   node bin/fishnet-session.mjs [--code=XXXXXX] [--name=我的电脑]
 *        [--server=https://fishnet.idealcity.site] [--ctl-port=39799]
 *        [--state-dir=~/.dsh/fishnet]
 *
 * 信号处理：SIGINT/SIGTERM → 释放席位（leave）+ zerotier-cli leave +
 * 关停预启动的 daemon 子进程后退出；凭证全程只在 RAM。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runSession, DEFAULT_SERVER } from '../lib/client/session-client.js'

const USAGE = `fishnet-session —— Windows 会话大厅客户端

用法：
  node bin/fishnet-session.mjs [选项]

可选：
  --code=XXXXXX      6 位会话房间码（省略则加入服务器常设大厅 —— 同一个包谁都能用）

  --name=我的电脑    本机显示名（默认取主机名）
  --server=URL       会话服务器地址（默认 ${DEFAULT_SERVER}）
  --ctl-port=N       本机 fishnet daemon 的 ctl 端口（默认 39799）
  --state-dir=DIR    daemon 状态目录（默认 ~/.dsh/fishnet）
  --online-loops=N   在线轮询轮数上限（默认无限；测试/无人值守用）

流程：认领席位 → 等待激活（需 2 人）→ ZeroTier 入网 → 大厅凭证采纳（仅 RAM）→ 在线显示
退出：Ctrl+C → 自动 leave 席位、退出 ZeroTier 网络，凭证即焚。`

/** 极简参数解析：--key=value 或 --key value；未知参数忽略。 */
function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const m = argv[i].match(/^--([a-zA-Z][\w-]*)(?:=(.*))?$/)
    if (!m) continue
    const key = m[1]
    let value = m[2]
    if (value === undefined) {
      value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : ''
      if (value) i += 1
    }
    out[key] = value
  }
  return out
}

/** 本机 daemon 是否已在目标 ctl 端口活着（/ctl/ping 无需 token）。 */
async function daemonAlive(ctlPort) {
  try {
    const r = await fetch(`http://127.0.0.1:${ctlPort}/ctl/ping`)
    return r.status === 200
  } catch { return false }
}

/**
 * 预启动本机 fishnet daemon（隔离 env：DSH_HOME/FISHNET_ROOT/FISHNET_CTL_PORT），
 * 返回子进程；已在运行则返回 null。
 */
async function ensureDaemon({ ctlPort, stateDir }) {
  if (await daemonAlive(ctlPort)) return null
  const home = path.basename(stateDir) === 'fishnet' ? path.dirname(stateDir) : stateDir
  fs.mkdirSync(stateDir, { recursive: true })
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const child = spawn(process.execPath, ['lib/daemon/main.js'], {
    cwd: repoRoot,
    env: { ...process.env, DSH_HOME: home, FISHNET_ROOT: process.env.FISHNET_ROOT || os.homedir(), FISHNET_CTL_PORT: String(ctlPort) },
    stdio: 'ignore',
  })
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    if (await daemonAlive(ctlPort)) return child
    if (child.exitCode !== null) throw new Error(`fishnet daemon 启动失败（退出码 ${child.exitCode}）`)
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error('fishnet daemon 启动超时（15s）')
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  // 连字符参数名归一成驼峰（--ctl-port → ctlPort），避免静默用错默认值
  for (const k of Object.keys(args)) {
    const camel = k.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
    if (camel !== k && !(camel in args)) args[camel] = args[k]
  }
  const code = String(args.code || '').trim().toUpperCase()
  if (code && !/^[A-Z0-9]{6}$/.test(code)) {
    console.error(USAGE)
    process.exit(1)
  }
  const serverUrl = String(args.server || DEFAULT_SERVER)
  const name = String(args.name || os.hostname()).slice(0, 64)
  const ctlPort = Number(args.ctlPort) || 39799
  const stateDir = path.resolve(String(args.stateDir || path.join(os.homedir(), '.dsh', 'fishnet')))
  // 测试/无人值守：限制在线轮询轮数（默认无限）
  const onlineLoops = Number(args['online-loops']) > 0 ? Number(args['online-loops']) : Number.POSITIVE_INFINITY

  const onStep = (msg) => console.log(`[fishnet-session] ${msg}`)
  const logger = { info: () => {}, warn: (m) => console.error(`[fishnet-session][warn] ${m}`), error: (m) => console.error(`[fishnet-session][error] ${m}`) }

  // 预启动 daemon：失败不致命（adopt 阶段会给出中文报错）
  let daemonChild = null
  try {
    daemonChild = await ensureDaemon({ ctlPort, stateDir })
    if (daemonChild) onStep(`本机 fishnet daemon 已启动（ctl 127.0.0.1:${ctlPort}）`)
    else onStep(`检测到本机 fishnet daemon 已在运行（ctl 127.0.0.1:${ctlPort}）`)
  } catch (err) {
    onStep(`警告：本机 fishnet daemon 未能启动（${err.message}），将继续会话，稍后采纳阶段可能报错`)
  }

  // SIGINT/SIGTERM → abort：runSession 统一走 leave + ZeroTier leave 清理
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)

  const out = await runSession({
    serverUrl, roomCode: code, name, ctlPort, stateDir, logger, onStep, signal: controller.signal, onlineLoops,
  })

  // 退出前关停自己拉起的 daemon（daemon.json/ctl 的 RAM 状态随之蒸发）
  if (daemonChild) {
    try { daemonChild.kill('SIGTERM') } catch { /* 已退出无所谓 */ }
  }
  if (!out.ok) {
    console.error(`[fishnet-session] 会话失败：${out.error}`)
    process.exit(1)
  }
  console.log(`[fishnet-session] 会话结束（${out.aborted ? '用户退出' : '正常收尾'}），席位 ${out.seatId} 已释放`)
  process.exit(0)
}

main().catch((err) => {
  console.error(`[fishnet-session] 未预期的错误: ${err?.stack || err}`)
  process.exit(1)
})
