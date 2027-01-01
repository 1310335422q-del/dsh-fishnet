/**
 * 目录台账（0.22）端到端：两个真实 daemon 节点互相配对，然后
 *  1) B 通过 fishnet_dirs action=refresh 拉 A 的声明层 → A 默认不外泄绝对路径（dirsExposePath=false）；
 *  2) B 用 cwd="~alpha" 跑 fishnet_exec → 由对端 A 自己把别名换算成真实目录（路径不落到 B）；
 *  3) 未命中别名 → 立刻返回候选（不跑 shell，不硬报错）；
 *  4) 走一次 list 之后 B 的本机学习台账记下了这个目录。
 * 端口全部随机；不碰生产 39700/39799。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

const REPO = process.cwd()
const randPort = (base) => base + Math.floor(Math.random() * 500)

async function poll(fn, { timeoutMs = 15000, intervalMs = 120 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const v = await fn()
      if (v) return v
    } catch { /* 未就绪 */ }
    if (Date.now() > deadline) throw new Error('等待超时')
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

async function post(port, pathname, body, headers = {}) {
  const r = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body ?? {}),
  })
  const text = await r.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* 非 JSON */ }
  return { status: r.status, json, text }
}

/** 起一个真实 daemon；返回 servicePort / ctl（带 token 的调用器）/ 关停。 */
function startNode({ displayName, root, dirs = [], extra = {} }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-dirs-e2e-'))
  const stateDir = path.join(home, 'fishnet')
  fs.mkdirSync(stateDir, { recursive: true })
  const cfg = {
    displayName, servicePort: randPort(27000), servicePortRange: 30,
    discoveryPort: randPort(47000), root, dirs, ...extra,
  }
  fs.writeFileSync(path.join(stateDir, 'daemon-config.json'), JSON.stringify(cfg))
  const ctlPort = randPort(23000)
  const child = spawn(process.execPath, ['lib/daemon/main.js'], {
    cwd: REPO,
    env: { ...process.env, DSH_HOME: home, FISHNET_CTL_PORT: String(ctlPort) },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  const stderr = []
  child.stderr.on('data', (c) => stderr.push(c))
  const waitReady = poll(async () => {
    for (let p = cfg.servicePort; p < cfg.servicePort + 30; p += 1) {
      try {
        const r = await fetch(`http://127.0.0.1:${p}/fishnet/healthz`)
        if (r.status === 200) {
          const dj = JSON.parse(fs.readFileSync(path.join(stateDir, 'daemon.json'), 'utf8'))
          if (dj.token && dj.ctlPort) return { servicePort: p, token: dj.token, ctlPort: dj.ctlPort }
        }
      } catch { /* 继续 */ }
    }
    return null
  })
  const ctl = async (name, args) => {
    const info = await waitReady
    const r = await post(info.ctlPort, '/ctl/call', { name, args }, { 'x-fishnet-ctl': info.token })
    if (r.status !== 200) throw new Error(`ctl 失败 ${r.status} ${r.text.slice(0, 200)}`)
    if (r.json.ok === false) throw new Error(`工具报错：${r.json.error}`)
    return r.json.result
  }
  const stop = async () => {
    try {
      const info = await waitReady
      await post(info.ctlPort, '/ctl/shutdown', null, { 'x-fishnet-ctl': info.token }).catch(() => {})
      await poll(() => child.exitCode !== null ? true : null, { timeoutMs: 4000 })
    } catch { /* 硬杀兜底 */ }
    if (child.exitCode === null) child.kill('SIGKILL')
  }
  const failMsg = () => `\n--- ${displayName} stderr ---\n${stderr.join('').slice(-1200)}`
  return { home, stateDir, waitReady, ctl, stop, failMsg }
}

test('端到端：别名由对端换算、默认不外泄绝对路径、未命中给候选、学习台账记账', async () => {
  const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-dirs-root-'))
  fs.mkdirSync(path.join(rootA, 'projects', 'alpha'), { recursive: true })
  fs.writeFileSync(path.join(rootA, 'projects', 'alpha', 'note.txt'), 'hello from alpha\n')
  fs.writeFileSync(path.join(rootA, 'projects', 'alpha', 'package.json'), '{"name":"alpha"}')
  const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-dirs-rootB-'))

  const a = startNode({
    displayName: '台账节点A', root: rootA,
    // 加入方默认是 operator：不能 raw exec（要查 jobs 目录），所以 A 侧登记一个作业，
    // 这样既验证 ~别名 在 job/start 上展开，也不动角色模型。
    dirs: [{ path: 'projects/alpha', alias: 'alpha', kind: 'project', scope: 'rw', note: '测试项目' }],
    extra: { jobs: { catnote: { cmd: 'cat note.txt', timeoutSec: 10 } } },
  })
  const b = startNode({ displayName: '台账节点B', root: rootB })
  try {
    const ra = await a.waitReady
    const rb = await b.waitReady
    assert.ok(ra.servicePort, `A 未就绪${a.failMsg()}`)

    // A 生成邀请 → B 加入（B 得到 operator 角色）
    const cr = await post(ra.servicePort, '/fishnet/api/invite-create', { host: '127.0.0.1' })
    assert.equal(cr.json?.ok, true, `invite-create 失败${a.failMsg()}`)
    const jr = await post(rb.servicePort, '/fishnet/api/pair-join', { urlOrUri: cr.json.invite.uri })
    assert.equal(jr.json?.ok, true, `pair-join 失败${b.failMsg()}`)
    const peerA = jr.json.peerId

    // B 侧播种 A 的地址（等价于一次手动 seed；测试里不依赖 UDP 发现）
    const seed = await post(rb.servicePort, '/fishnet/api/peers/seed', { host: '127.0.0.1', port: ra.servicePort })
    assert.equal(seed.json?.ok, true, `seed 失败${b.failMsg()}`)
    assert.equal(seed.json.peer.caps.includes('dirs'), true, 'A 应通告 dirs 能力位')

    // 1) 刷新声明：默认 dirsExposePath=false → 只拿 alias/kind/rel，拿不到绝对路径
    const refresh = await b.ctl('fishnet_dirs', { peer: peerA, action: 'refresh' })
    assert.match(refresh.text, /并入声明 1 条/)
    const bLedgerFile = path.join(b.stateDir, 'peer-dirs.json')
    const ledgerB = JSON.parse(fs.readFileSync(bLedgerFile, 'utf8'))
    const decl = ledgerB.peers[peerA].dirs.find((d) => d.alias === 'alpha')
    assert.ok(decl, '声明条目应并入 B 的台账')
    assert.equal(decl.pinned, true)
    assert.equal(decl.kind, 'project')
    assert.equal(decl.rel, path.join('projects', 'alpha'))
    // 关键：A 没把绝对路径发出来，所以 B 台账里这条声明没有 path（只有 rel/alias）
    assert.equal(decl.path, '', `默认不该外泄绝对路径，实际：${decl.path}`)

    // 2) 用 ~alpha 当 cwd 跑作业：B 根本不知道绝对路径，由对端 A 自己换算
    const ex = await b.ctl('fishnet_run', { peer: peerA, name: 'catnote', cwd: '~alpha', waitSec: 8 })
    assert.match(ex.text, /hello from alpha/, `别名 cwd 应展开成功：${ex.text.slice(0, 300)}`)
    assert.doesNotMatch(ex.text, /exit=1|别名未知/)

    // 3) 未命中别名：立刻回候选，不跑命令
    const bad = await b.ctl('fishnet_run', { peer: peerA, name: 'catnote', cwd: '@nope/sub', waitSec: 2 })
    assert.match(bad.text, /别名未知/)
    assert.match(bad.text, /~alpha/)
    assert.doesNotMatch(bad.text, /hello from alpha/)

    // 4) 走一次 list 后，B 的学习台账记下了绝对路径与热度
    const ls = await b.ctl('fishnet_list', { peer: peerA, path: '~alpha' })
    assert.match(ls.text, /note\.txt/)
    const ledgerAfter = JSON.parse(fs.readFileSync(bLedgerFile, 'utf8'))
    const learned = ledgerAfter.peers[peerA].dirs.find((d) => d.path === path.join(rootA, 'projects', 'alpha'))
    assert.ok(learned, 'list 回流后学习层应记下绝对路径')
    assert.ok(learned.hits >= 1)

    // 5) 状态摘要里能看到目录行
    const st = await b.ctl('fishnet_status', {})
    assert.match(st.text, /目录: /)
  } finally {
    await a.stop()
    await b.stop()
    fs.rmSync(rootA, { recursive: true, force: true })
    fs.rmSync(rootB, { recursive: true, force: true })
  }
})
