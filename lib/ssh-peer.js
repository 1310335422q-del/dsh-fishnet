/**
 * SSH 对端 provider（staticPeers）。
 *
 * 让 fishnet 的 peer 概念不只来自 UDP 发现：配置里声明的静态对端走 SSH，
 * 工具层（exec / 文件 / Job）与 LAN 对端保持一致，签名、限流、审计由调用方复用。
 *
 * 设计边界：
 *   - 只做「客户端发起」的 SSH，不在对端装任何东西；
 *   - 路径限制在 peer.root 内，越界直接 403；
 *   - 只实现 exec / read / write / list / file get / file put / job；
 *     http 代理（对端本机端口）在 SSH 下没有意义，返回 501。
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

const DEFAULT_TIMEOUT_MS = 60000
const MAX_OUTPUT = 2 * 1024 * 1024

/** 单引号安全转义，用于拼接远端命令里的路径参数。 */
function shq(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/** 把对端路径限制在 root 内。 */
function remotePath(peer, p = '') {
  const root = peer.root || '/'
  const target = p.startsWith('/') ? path.posix.normalize(p) : path.posix.resolve(root, p || '.')
  if (target !== root && !target.startsWith(root.endsWith('/') ? root : root + '/')) {
    const err = new Error(`path outside root: ${p}`)
    err.status = 403
    throw err
  }
  return target
}

function sshArgs(peer, command) {
  const args = [
    '-p', String(peer.port || 22),
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=4',
  ]
  if (peer.auth?.keyFile) args.push('-i', peer.auth.keyFile)
  args.push(`${peer.user || 'root'}@${peer.host}`)
  args.push(command)
  return args
}

/** 跑一条远端命令，返回 {code, stdout, stderr, timedOut}。 */
function runSsh(peer, command, { timeoutMs = DEFAULT_TIMEOUT_MS, stdin } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', sshArgs(peer, command), { stdio: ['pipe', 'pipe', 'pipe'] })
    const out = []
    const err = []
    let outLen = 0
    let errLen = 0
    let killed = false
    const timer = setTimeout(() => { killed = true; child.kill('SIGKILL') }, timeoutMs)
    child.stdout.on('data', (c) => {
      if (outLen < MAX_OUTPUT) { out.push(c); outLen += c.length }
    })
    child.stderr.on('data', (c) => {
      if (errLen < 256 * 1024) { err.push(c); errLen += c.length }
    })
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({
        code: code ?? -1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timedOut: killed,
      })
    })
    if (stdin !== undefined) child.stdin.end(stdin)
    else child.stdin.end()
  })
}

function ok(json) {
  const text = JSON.stringify(json)
  return { status: 200, json, text, ...json }
}
function fail(status, message) {
  return { status, json: { error: message }, text: JSON.stringify({ error: message }) }
}

/** Job：远端 nohup 起进程，状态与日志落在远端 ~/.fishnet-ssh-jobs/<id>。 */
async function startJob(peer, body) {
  const id = `ssh-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
  const cmd = String(body.cmd || '')
  if (!cmd) return fail(400, 'job 需要 cmd')
  const cwd = body.cwd ? remotePath(peer, body.cwd) : (peer.root || '')
  const dir = `$HOME/.fishnet-ssh-jobs/${id}`
  const script = [
    `mkdir -p ${dir}`,
    `cd ${shq(cwd || '.')} 2>/dev/null || cd $HOME`,
    `nohup sh -lc ${shq(cmd)} > ${dir}/out.log 2> ${dir}/err.log &`,
    `echo $! > ${dir}/pid`,
  ].join(' && ')
  const r = await runSsh(peer, script, { timeoutMs: 20000 })
  if (r.code !== 0) return fail(502, `启动失败: ${r.stderr.slice(0, 200)}`)
  return ok({ jobId: id, state: 'running', pid: null, startedAt: Date.now() })
}

async function jobOp(peer, op, body, query) {
  const id = String(body.jobId || query.get('jobId') || '')
  if (!/^ssh-[a-z0-9-]+$/.test(id)) return fail(400, `非法 jobId: ${id}`)
  const dir = `$HOME/.fishnet-ssh-jobs/${id}`
  if (op === 'status') {
    const r = await runSsh(peer, `if [ -f ${dir}/pid ] && kill -0 $(cat ${dir}/pid) 2>/dev/null; then echo running; else echo exited; fi`, { timeoutMs: 15000 })
    return ok({ jobId: id, state: r.stdout.trim() || 'unknown' })
  }
  if (op === 'logs') {
    const cursor = Math.max(0, Number(query.get('cursor')) || 0)
    const max = Math.max(1, Math.min(Number(query.get('maxBytes')) || 32768, 262144))
    const r = await runSsh(peer, `tail -c +${cursor + 1} ${dir}/out.log 2>/dev/null | head -c ${max}`, { timeoutMs: 20000 })
    return ok({ jobId: id, chunk: r.stdout, next: cursor + Buffer.byteLength(r.stdout) })
  }
  if (op === 'stop') {
    await runSsh(peer, `[ -f ${dir}/pid ] && kill $(cat ${dir}/pid) 2>/dev/null; true`, { timeoutMs: 15000 })
    return ok({ jobId: id, state: 'killed' })
  }
  return fail(400, `不支持的 job 操作: ${op}`)
}

/**
 * 建立 SSH provider。
 * @param {{peers: Array<object>, logger?: object}} options
 */
export function createSshProvider({ peers = [], logger } = {}) {
  const byId = new Map(peers.map((p) => [p.id, p]))
  const allows = (peer, cap) => {
    const list = peer.allow || ['read', 'write', 'list', 'file']
    return list.includes(cap)
  }

  const handles = (peerId) => byId.has(peerId)
  const list = () => peers.map((p) => ({
    id: p.id, name: p.name || p.id, host: p.host, port: p.port || 22,
    transport: 'ssh', paired: true, static: true, role: p.role || 'operator',
  }))

  async function request(peerId, pathname, body = {}, method = 'POST', timeoutMs = DEFAULT_TIMEOUT_MS) {
    const peer = byId.get(peerId)
    if (!peer) return fail(404, `未知 ssh 对端: ${peerId}`)
    if (!peer.host) return fail(400, `ssh 对端 ${peerId} 缺少 host`)
    const url = new URL(`http://x${pathname}`)
    const route = url.pathname
    const query = url.searchParams
    try {
      if (route === '/fishnet/exec') {
        if (!allows(peer, 'exec')) return fail(403, `对端 ${peerId} 未授权 exec`)
        const cwd = body.cwd ? remotePath(peer, body.cwd) : (peer.root || '')
        const cmd = String(body.cmd || '')
        if (!cmd) return fail(400, '缺少 cmd')
        const wrapped = `${cwd ? `cd ${shq(cwd)} && ` : ''}${cmd}`
        const r = await runSsh(peer, wrapped, { timeoutMs: timeoutMs ?? ((Number(body.timeout) || 60) + 10) * 1000 })
        return ok({ peer: peerId, cwd: cwd || body.cwd || '', code: r.code, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut, encoding: 'utf8' })
      }

      if (route === '/fishnet/read') {
        if (!allows(peer, 'read')) return fail(403, '未授权 read')
        const target = remotePath(peer, body.path)
        const max = Math.max(1, Math.min(Number(body.maxBytes) || 200000, 1000000))
        const r = await runSsh(peer, `stat -c %s -- ${shq(target)} 2>/dev/null; head -c ${max} -- ${shq(target)}`, { timeoutMs: 30000 })
        if (r.code !== 0) return fail(404, `${target}: ${r.stderr.slice(0, 160)}`)
        const nl = r.stdout.indexOf('\n')
        const size = Number(r.stdout.slice(0, nl)) || 0
        const content = r.stdout.slice(nl + 1)
        return ok({ path: target, size, truncated: size > max, content })
      }

      if (route === '/fishnet/write') {
        if (!allows(peer, 'write')) return fail(403, '未授权 write')
        const target = remotePath(peer, body.path)
        const content = String(body.content ?? '')
        const r = await runSsh(peer, `mkdir -p ${shq(path.posix.dirname(target))} && cat > ${shq(target)}`, { timeoutMs: 60000, stdin: content })
        if (r.code !== 0) return fail(502, `写入失败: ${r.stderr.slice(0, 160)}`)
        const st = await runSsh(peer, `stat -c %s -- ${shq(target)}`, { timeoutMs: 15000 })
        return ok({ path: target, bytes: Number(st.stdout.trim()) || Buffer.byteLength(content) })
      }

      if (route === '/fishnet/list') {
        if (!allows(peer, 'list')) return fail(403, '未授权 list')
        const target = remotePath(peer, body.path || '')
        const limit = Math.max(1, Math.min(Number(body.limit) || 200, 1000))
        const r = await runSsh(peer, `cd ${shq(target)} && ls -1Ap -- 2>/dev/null | head -n ${limit} && find . -maxdepth 1 -mindepth 1 -type f -printf '%s %f \\n' 2>/dev/null | head -n ${limit}`, { timeoutMs: 30000 })
        const [namesPart, ...rest] = r.stdout.split('\n')
        const sizes = new Map()
        for (const line of rest) {
          const m = /^(\d+) (.+)$/.exec(line.trim())
          if (m) sizes.set(m[2], Number(m[1]))
        }
        const entries = r.stdout.split('\n').filter((l) => l && !/^\d+ /.test(l) && l.trim()).map((name) => ({
          name: name.replace(/\/$/, ''), dir: name.endsWith('/'), size: sizes.get(name.replace(/\/$/, '')) || 0, mtime: 0,
        }))
        return ok({ path: target, entries: entries.slice(0, limit) })
      }

      if (route === '/fishnet/file/get') {
        if (!allows(peer, 'file')) return fail(403, '未授权 file')
        const target = remotePath(peer, query.get('path'))
        const offset = Math.max(0, Number(query.get('offset')) || 0)
        const len = Math.max(1, Math.min(Number(query.get('len')) || 65536, 262144))
        const r = await runSsh(peer, `stat -c %s -- ${shq(target)}; tail -c +${offset + 1} -- ${shq(target)} | head -c ${len} | base64 -w0`, { timeoutMs: 60000 })
        if (r.code !== 0) return fail(404, `${target}: ${r.stderr.slice(0, 160)}`)
        const nl = r.stdout.indexOf('\n')
        const size = Number(r.stdout.slice(0, nl)) || 0
        const base64 = r.stdout.slice(nl + 1).trim()
        const next = offset + Buffer.from(base64, 'base64').length
        return ok({ path: target, size, offset, next, eof: next >= size, sha256: '', base64 })
      }

      if (route === '/fishnet/file/put') {
        if (!allows(peer, 'file')) return fail(403, '未授权 file')
        const target = remotePath(peer, body.path)
        const offset = Math.max(0, Number(body.offset) || 0)
        const base64 = String(body.base64 || '')
        const mod = offset === 0 ? '>' : `dd of=${shq(target)} bs=1 seek=${offset} conv=notrunc 2>/dev/null`
        const cmd = offset === 0
          ? `mkdir -p ${shq(path.posix.dirname(target))} && printf %s ${shq(base64)} | base64 -d > ${shq(target)}`
          : `printf %s ${shq(base64)} | base64 -d | ${mod}`
        const r = await runSsh(peer, cmd, { timeoutMs: 60000 })
        if (r.code !== 0) return fail(502, `写入失败: ${r.stderr.slice(0, 160)}`)
        const st = await runSsh(peer, `stat -c %s -- ${shq(target)}`, { timeoutMs: 15000 })
        const size = Number(st.stdout.trim()) || 0
        return ok({ path: target, bytes: Buffer.from(base64, 'base64').length, size, next: offset + Buffer.from(base64, 'base64').length, eof: body.final !== false, sha256: '' })
      }

      if (route === '/fishnet/job/start') {
        if (!allows(peer, 'job') && !allows(peer, 'exec')) return fail(403, '未授权 job')
        return startJob(peer, body)
      }
      if (route === '/fishnet/job/status' || route === '/fishnet/job/logs' || route === '/fishnet/job/stop') {
        if (!allows(peer, 'job') && !allows(peer, 'exec')) return fail(403, '未授权 job')
        return jobOp(peer, route.split('/').pop(), body, query)
      }
      if (route === '/fishnet/job/list') {
        const r = await runSsh(peer, `ls -1 $HOME/.fishnet-ssh-jobs 2>/dev/null | head -50`, { timeoutMs: 15000 })
        return ok({ jobs: r.stdout.split('\n').filter(Boolean).map((id) => ({ jobId: id, state: 'unknown' })) })
      }

      if (route === '/fishnet/http') return fail(501, 'ssh 对端不支持 http 代理（请用 fishnet_http 走 LAN 对端）')

      return fail(404, `ssh 对端不支持的接口: ${route}`)
    } catch (err) {
      logger?.warn?.(`ssh peer ${peerId} ${route} 失败: ${err?.message || err}`)
      return fail(err?.status || 502, String(err?.message || err))
    }
  }

  return { handles, list, request, get: (id) => byId.get(id) }
}
