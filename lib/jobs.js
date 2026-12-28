/**
 * Job：长任务生命周期。
 *
 * 和 exec 的区别：exec 是「请求等到进程退出」，Job 是「起进程、立刻返回 jobId」。
 * 进程用 detached 起，输出经管道落到 <stateDir>/jobs/<id>/out.log|err.log，
 * 状态写 meta.json；stop 杀整棵进程树。
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createStreamDecoder } from './encoding.js'

const TERMINAL = new Set(['exited', 'killed', 'failed'])
const DAY = 24 * 60 * 60 * 1000

export function createJobManager({ stateDir, root, maxJobs = 8, logBytes = 4 * 1024 * 1024, logger }) {
  const dir = path.join(stateDir, 'jobs')
  fs.mkdirSync(dir, { recursive: true })
  const jobs = new Map()

  const jobDir = (id) => path.join(dir, id)
  const metaPath = (id) => path.join(jobDir(id), 'meta.json')
  const logPath = (id, which) => path.join(jobDir(id), which === 'err' ? 'err.log' : 'out.log')

  function writeMeta(meta) {
    const target = metaPath(meta.jobId)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const tmp = `${target}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), 'utf8')
    fs.renameSync(tmp, target)
  }

  function readMeta(id) {
    try { return JSON.parse(fs.readFileSync(metaPath(id), 'utf8')) } catch { return null }
  }

  function isAlive(pid) {
    if (!pid) return false
    try { process.kill(pid, 0); return true } catch { return false }
  }

  function refresh(meta) {
    if (!meta || TERMINAL.has(meta.state)) return meta
    if (isAlive(meta.pid)) return meta
    meta.state = meta.state === 'killing' ? 'killed' : 'exited'
    meta.endedAt = Date.now()
    meta.code = meta.code ?? null
    writeMeta(meta)
    return meta
  }

  function resolveCwd(cwd) {
    const base = path.resolve(root || process.cwd())
    const target = cwd ? path.resolve(base, cwd) : base
    if (target !== base && !target.startsWith(base + path.sep)) {
      const err = new Error('cwd outside root')
      err.status = 403
      err.code = 'CWD_OUTSIDE_ROOT'
      throw err
    }
    return target
  }

  function runningCount() {
    let n = 0
    for (const id of jobs.keys()) {
      const m = refresh(readMeta(id))
      if (m && !TERMINAL.has(m.state)) n += 1
    }
    return n
  }

  function start({ cmd, cwd = '', name = '', timeoutSec = 0, encoding = 'utf8', env = null }) {
    if (!cmd || typeof cmd !== 'string') {
      const err = new Error('cmd required')
      err.status = 400
      err.code = 'CMD_REQUIRED'
      throw err
    }
    if (runningCount() >= maxJobs) {
      const err = new Error(`too many running jobs (max ${maxJobs})`)
      err.status = 429
      err.code = 'TOO_MANY_JOBS'
      throw err
    }
    const workdir = resolveCwd(cwd)
    const jobId = `j-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
    const jd = jobDir(jobId)
    fs.mkdirSync(jd, { recursive: true })
    const outFd = fs.openSync(logPath(jobId, 'out'), 'w')
    const errFd = fs.openSync(logPath(jobId, 'err'), 'w')
    const decOut = createStreamDecoder(encoding)
    const decErr = createStreamDecoder(encoding)
    const meta = {
      jobId,
      name: String(name || '').slice(0, 64),
      cmd,
      cwd: workdir,
      pid: 0,
      state: 'running',
      startedAt: Date.now(),
      endedAt: 0,
      code: null,
      signal: null,
      timedOut: false,
      truncated: false,
      outBytes: 0,
      errBytes: 0,
      encoding: String(encoding || 'utf8'),
    }

    let child = null
    try {
      child = spawn(cmd, {
        shell: true,
        cwd: workdir,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...(env && typeof env === 'object' ? env : {}) },
      })
    } catch (err) {
      fs.closeSync(outFd)
      fs.closeSync(errFd)
      meta.state = 'failed'
      meta.endedAt = Date.now()
      meta.code = -1
      meta.error = String(err.message || err)
      writeMeta(meta)
      return meta
    }

    meta.pid = child.pid || 0
    writeMeta(meta)
    jobs.set(jobId, meta)

    const write = (which, fd, text) => {
      if (!text || meta.truncated) return
      const key = which === 'err' ? 'errBytes' : 'outBytes'
      const buf = Buffer.from(text, 'utf8')
      if (meta[key] + buf.length > logBytes) {
        meta.truncated = true
        try { fs.closeSync(fd) } catch { /* ignore */ }
        return
      }
      try { fs.writeSync(fd, buf) } catch { /* ignore */ }
      meta[key] += buf.length
    }

    child.stdout?.on('data', (chunk) => write('out', outFd, decOut(chunk)))
    child.stderr?.on('data', (chunk) => write('err', errFd, decErr(chunk)))
    child.on('error', (err) => {
      meta.error = String(err.message || err)
      meta.state = 'failed'
      meta.endedAt = Date.now()
      writeMeta(meta)
    })
    child.on('exit', (code, signal) => {
      if (meta.state === 'running' || meta.state === 'killing') meta.state = meta.state === 'killing' ? 'killed' : 'exited'
      meta.code = code
      meta.signal = signal
      meta.endedAt = Date.now()
      writeMeta(meta)
      for (const fd of [outFd, errFd]) { try { fs.closeSync(fd) } catch { /* ignore */ } }
      jobs.delete(jobId)
      logger?.info?.(`fishnet job ${jobId} ${meta.state} code=${code}`)
    })

    if (Number(timeoutSec) > 0) {
      const timer = setTimeout(() => {
        meta.timedOut = true
        writeMeta(meta)
        try { stop(jobId, true) } catch { /* ignore */ }
      }, Math.min(Number(timeoutSec), 24 * 60 * 60) * 1000)
      timer.unref?.()
    }

    return meta
  }

  function stop(jobId, tree = true) {
    const meta = refresh(readMeta(jobId))
    if (!meta) {
      const err = new Error('job not found')
      err.status = 404
      err.code = 'JOB_NOT_FOUND'
      throw err
    }
    if (TERMINAL.has(meta.state)) return meta
    meta.state = 'killing'
    writeMeta(meta)
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/F', '/T', '/PID', String(meta.pid)], { windowsHide: true, stdio: 'ignore' })
      } else if (tree) {
        try { process.kill(-meta.pid, 'SIGKILL') } catch { process.kill(meta.pid, 'SIGKILL') }
      } else {
        process.kill(meta.pid, 'SIGKILL')
      }
    } catch (err) {
      meta.error = String(err.message || err)
      writeMeta(meta)
    }
    return meta
  }

  function status(jobId) {
    const meta = refresh(readMeta(jobId))
    if (!meta) {
      const err = new Error('job not found')
      err.status = 404
      err.code = 'JOB_NOT_FOUND'
      throw err
    }
    return meta
  }

  function logs(jobId, { cursor = 0, maxBytes = 32768, stream = 'out' } = {}) {
    const meta = status(jobId)
    const file = logPath(jobId, stream === 'err' ? 'err' : 'out')
    let size = 0
    try { size = fs.statSync(file).size } catch { /* 还没有输出 */ }
    let start = Math.max(0, Math.floor(Number(cursor) || 0))
    let reset = false
    if (start > size) { start = 0; reset = true }
    const take = Math.max(1, Math.min(Math.floor(Number(maxBytes) || 32768), 256 * 1024))
    const len = Math.min(take, Math.max(0, size - start))
    let chunk = ''
    if (len > 0) {
      const fd = fs.openSync(file, 'r')
      try {
        const buf = Buffer.alloc(len)
        const { bytesRead } = fs.readSync(fd, buf, 0, len, start)
        chunk = buf.subarray(0, bytesRead).toString('utf8')
      } finally {
        fs.closeSync(fd)
      }
    }
    return {
      jobId,
      stream: stream === 'err' ? 'err' : 'out',
      cursor: size,
      next: size,
      chunk,
      eof: TERMINAL.has(meta.state) && size <= start + len,
      reset,
      truncated: !!meta.truncated,
      state: meta.state,
    }
  }

  function list() {
    const out = []
    let names = []
    try { names = fs.readdirSync(dir) } catch { /* ignore */ }
    for (const name of names) {
      const m = readMeta(name)
      if (m) out.push(refresh(m))
    }
    out.sort((a, b) => b.startedAt - a.startedAt)
    return out.map(({ cmd, ...rest }) => rest)
  }

  function dispose() {
    clearInterval(reaper)
    // 不主动杀 job：detached 进程应继续跑；但管道会断，输出停止。
    // 需要可靠存活时用 daemon 模式（fishnetd 不随插件卸载退出）。
  }

  const reaper = setInterval(() => {
    for (const id of [...jobs.keys()]) {
      try { refresh(readMeta(id)) } catch { /* ignore */ }
    }
    // 清掉 7 天前的 job 目录，避免磁盘堆积
    try {
      for (const name of fs.readdirSync(dir)) {
        const m = readMeta(name)
        if (m && m.endedAt && Date.now() - m.endedAt > 7 * DAY) {
          fs.rmSync(jobDir(name), { recursive: true, force: true })
        }
      }
    } catch { /* ignore */ }
  }, 30_000)
  reaper.unref?.()

  return { start, stop, status, logs, list, dispose, dir }
}
