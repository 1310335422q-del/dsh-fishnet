/**
 * 公网隧道看护（进程内版，取代旧的 dsh-fishnet-tunnel 计划任务）。
 *
 * 为什么放插件里：隧道的唯一用途是把 fishnet 服务端口暴露到公网，而 fishnet 本身
 * 只随 DSH 存活——看护的生命周期理应跟插件绑在一起，而不是靠外部计划任务每 2 分钟
 * 拉起 cscript 闪一帧黑窗（cscript 是控制台宿主，任务计划拉起它必分配控制台窗，//B 拦不住）。
 *
 * 判活设计（踩过坑，别再回去）：
 *   - 不靠进程命令行/进程枚举：WMI 命令行可见性依上下文而变（DSH 插件进程里 ssh/cmd 的
 *     CommandLine 可能为 null）；沙箱化的脚本链里进程枚举甚至会被截断（只见到 38 个进程）。
 *   - 隧道判活首选本地监听端口：ssh -L 的本地端口由 ssh 进程自己绑定，进程在就必在；
 *     Get-NetTCPConnection 在所有上下文都完整可见。
 *   - sshd 判活 = 端口（tunnelSshdPort）+ 进程名 双信号 OR。
 *   - 快照查询失败跳过本轮，绝不基于「看起来死了」盲拉。
 *
 * 重试与防竞态：
 *   - ssh 直拉（不经 cmd 包装，避免孙进程与识别问题），插件持句柄；
 *   - ssh 意外退出 → 5 秒后快检重试（等效旧 fishnet-tunnel.cmd 的 timeout 5 循环）；
 *   - 重试前必重查端口：别的实例已把隧道拉回来就不再拉，回到正常巡检节奏。
 *
 * 接管时自动停用旧计划任务（tunnelLegacyTask，默认 dsh-fishnet-tunnel），防双看护抢拉。
 */
import { spawn, execFileSync } from 'node:child_process'

const IS_WIN = process.platform === 'win32'

const asArray = (v) => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v])

/**
 * 一次 PowerShell 调用取两样：ssh/sshd 进程（名+命令行）、配置的本地端口是否在监听。
 * 返回 null 表示查询失败：调用方跳过本轮，绝不盲拉。
 *
 * 脚本刻意只用单引号：node 传参给 powershell -Command 时双引号会被转义规则打碎，
 * WQL 过滤器坏掉是「非终止错误」——退出码照样 0、结果空手，害我们盲拉（踩过）。
 * 现在单引号直通 + ErrorActionPreference=Stop：真出错就非零退出 → 这里返回 null → 跳过本轮。
 */
function snapshot(logger, localPorts) {
  try {
    const ports = localPorts.map(Number).filter((p) => Number.isInteger(p) && p > 0 && p < 65536)
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$p = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'ssh.exe' -or $_.Name -eq 'sshd.exe' } | ForEach-Object { @{ n = $_.Name; c = $_.CommandLine; pid = $_.ProcessId } })",
      ports.length
        ? `$q = @(${ports.join(',')}); $l = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $q -contains $_.LocalPort } | ForEach-Object { $_.LocalPort } | Select-Object -Unique)`
        : '$l = @()',
      'ConvertTo-Json -InputObject @{ p = $p; l = $l } -Compress -Depth 3',
    ].join('; ')
    const out = execFileSync('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', timeout: 25000, windowsHide: true })
    const parsed = JSON.parse(out)
    return { procs: asArray(parsed?.p).filter((x) => x && x.n), ports: asArray(parsed?.l).map(Number) }
  } catch (err) {
    logger?.warn?.(`fishnet tunnel: 快照失败，本轮跳过: ${err?.message || err}`)
    return null
  }
}

export function createTunnelWatch({ config, logger }) {
  const intervalMs = Math.max(5000, Number(config.tunnelIntervalMs) || 120000)
  const normPort = (p) => { const n = Math.trunc(Number(p)); return Number.isInteger(n) && n > 0 && n < 65536 ? n : 0 }
  const tunnelPorts = (Array.isArray(config.tunnelLocalPorts) ? config.tunnelLocalPorts : []).map(normPort).filter(Boolean)
  const sshdPort = normPort(config.tunnelSshdPort)
  const queryPorts = [...new Set([...tunnelPorts, ...(sshdPort ? [sshdPort] : [])])]
  const sshdBin = String(config.tunnelSshdBin || '').trim()
  const sshdArgs = Array.isArray(config.tunnelSshdArgs) ? config.tunnelSshdArgs.map(String) : []
  const target = String(config.tunnelTarget || '').trim()
  const sshArgs = Array.isArray(config.tunnelSshArgs) ? config.tunnelSshArgs.map(String) : []
  const markers = (Array.isArray(config.tunnelMarkers) ? config.tunnelMarkers.map(String) : []).filter(Boolean)
  const effectiveMarkers = markers.length ? markers : target ? [target] : []
  const canSpawnTunnel = !!target || sshArgs.length > 0
  const forwards = []
  for (let i = 0; i < sshArgs.length; i++) {
    if (sshArgs[i] === '-R' || sshArgs[i] === '-L') {
      if (sshArgs[i + 1]) forwards.push(`${sshArgs[i]} ${sshArgs[i + 1]}`)
      i++
    }
  }
  let timer = null
  let stopped = false
  let child = null // 我方拉起的 ssh，持句柄做防重与退出快重试
  let sshdChild = null
  let last = null

  function buildSshArgs() {
    const args = [...sshArgs]
    const key = String(config.tunnelKey || '').trim()
    if (key) args.push('-i', key)
    if (target) args.push(target)
    return args
  }

  const childAlive = (c) => !!c && c.exitCode === null && c.signalCode === null && !c.killed

  function schedule(delayMs) {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => { timer = null; tick() }, delayMs)
  }

  function spawnHidden(bin, args, what) {
    try {
      const c = spawn(bin, args, { detached: true, stdio: 'ignore', windowsHide: true })
      c.on('error', (err) => logger?.warn?.(`fishnet tunnel: ${what} 拉起失败: ${err?.message || err}`))
      c.unref()
      logger?.info?.(`fishnet tunnel: 已拉起 ${what}`)
      return c
    } catch (err) {
      logger?.warn?.(`fishnet tunnel: ${what} 拉起异常: ${err?.message || err}`)
      return null
    }
  }

  function spawnTunnel() {
    if (childAlive(child)) return
    const c = spawnHidden(String(config.tunnelSshBin || 'ssh'), buildSshArgs(), 'ssh 隧道')
    child = c
    if (c) {
      c.on('exit', (code, signal) => {
        logger?.info?.(`fishnet tunnel: ssh 隧道退出（code=${code} signal=${signal}），5 秒后复查`)
        if (child === c) child = null
        if (!stopped) schedule(5000) // 快检：端口已被别人拉回就不重复拉
      })
    }
  }

  function spawnSshd() {
    if (childAlive(sshdChild)) return
    const c = spawnHidden(sshdBin, sshdArgs, 'sshd')
    sshdChild = c
    if (c) c.on('exit', () => { if (sshdChild === c) sshdChild = null })
  }

  async function tick() {
    if (stopped) return
    try {
      const snap = snapshot(logger, queryPorts)
      if (snap) {
        // 1) 隧道：任一本地端口在听，或命令行标记命中（次级信号，可能不可见）→ 算活
        const portsUp = tunnelPorts.filter((p) => snap.ports.includes(p))
        const portsDown = tunnelPorts.filter((p) => !snap.ports.includes(p))
        const markersHit = effectiveMarkers.some((m) =>
          snap.procs.some((p) => typeof p.c === 'string' && p.c.toLowerCase().includes(m.toLowerCase())))
        if (!portsUp.length && !markersHit && canSpawnTunnel && !childAlive(child)) spawnTunnel()
        // 我方 ssh 还活着但端口没起：正在连接/等转发建立，下轮再看
        // 2) sshd：端口在听 或 进程名可见 → 算活（配了 sshdBin 才管）
        if (sshdBin) {
          const sshdUp = (sshdPort ? snap.ports.includes(sshdPort) : false)
            || snap.procs.some((p) => String(p.n).toLowerCase() === 'sshd.exe')
          if (!sshdUp) spawnSshd()
        }
        const matched = snap.procs.filter((p) =>
          typeof p.c === 'string' && effectiveMarkers.some((m) => p.c.toLowerCase().includes(m.toLowerCase())))
        last = {
          checkedAt: Date.now(),
          intervalMs,
          enabled: canSpawnTunnel,
          target,
          portsUp,
          portsDown,
          markersHit,
          procs: matched.map((p) => ({ pid: p.pid ?? null, name: p.n, cmd: p.c })),
          childPid: childAlive(child) ? child.pid : null,
          sshdConfigured: !!sshdBin,
          sshdAlive: sshdBin
            ? ((sshdPort ? snap.ports.includes(sshdPort) : false)
              || snap.procs.some((p) => String(p.n).toLowerCase() === 'sshd.exe'))
            : null,
          forwards,
        }
      } else {
        last = { ...(last || {}), checkedAt: Date.now(), intervalMs, enabled: canSpawnTunnel, target, forwards, snapshotFailed: true }
      }
    } catch (err) {
      logger?.warn?.(`fishnet tunnel: 检查异常: ${err?.message || err}`)
    }
    if (!stopped) schedule(intervalMs)
  }

  /** 退役旧计划任务：查状态，还活着就停用；任务不存在/查询失败一律静默跳过。 */
  function retireLegacyTask() {
    const name = String(config.tunnelLegacyTask || '').trim()
    if (!name || !IS_WIN) return
    if (/['"]/i.test(name)) return // 名字里有引号就不碰，防注入
    try {
      const state = execFileSync('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-ScheduledTask -TaskName '${name}').State`],
        { encoding: 'utf8', timeout: 20000, windowsHide: true }).trim()
      if (/Disabled/i.test(state)) return
      // 用 PS cmdlet（进程内 Task Scheduler API）而不是 schtasks.exe 二进制：
      // 脚本进程链里 schtasks.exe 的写操作可能被拦（拒绝访问），cmdlet 路径更稳。
      execFileSync('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `Disable-ScheduledTask -TaskName '${name}' | Out-Null`],
        { timeout: 20000, windowsHide: true })
      logger?.info?.(`fishnet tunnel: 隧道看护已由插件接管，旧计划任务 ${name} 已停用（原状态 ${state}）`)
    } catch {
      // 任务不存在 / 无权限 / 查询失败：不影响主流程
    }
  }

  return {
    start() {
      if (stopped) return
      retireLegacyTask()
      tick()
    },
    stop() {
      // 只停巡检，不杀已拉起的隧道：插件热重载/DSH 退出不掐断在跑的隧道，
      // 下次起来靠端口/标记识别已在跑的实例，不会重复拉。
      stopped = true
      if (timer) clearTimeout(timer)
      timer = null
    },
    state() {
      return last
    },
  }
}
