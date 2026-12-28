import { spawn } from 'node:child_process'
import path from 'node:path'
import { decodeBuffer } from './encoding.js'

const MAX_OUT = 64 * 1024

function clip(s) {
  const t = String(s ?? '')
  return t.length <= MAX_OUT ? t : `${t.slice(0, MAX_OUT / 2)}\n...[truncated]...\n${t.slice(-MAX_OUT / 2)}`
}

/**
 * 在沙箱根内执行一条命令，超时杀进程树，输出截断。
 * @param {{cmd:string, cwd?:string, timeout?:number, root:string, encoding?:'auto'|'utf8'|'gbk'}} opts
 * @returns {Promise<{code:number|null, stdout:string, stderr:string, timedOut:boolean, cwd:string, encoding:string}>}
 */
export function runCommand({ cmd, cwd = '', timeout = 60, root, encoding = 'auto' }) {
  const base = path.resolve(root || process.cwd())
  const workdir = cwd ? path.resolve(base, cwd) : base
  if (workdir !== base && !workdir.startsWith(base + path.sep)) {
    const err = new Error('cwd outside root')
    err.status = 403
    throw err
  }
  const secs = Math.max(1, Math.min(Number(timeout) || 60, 900))

  return new Promise((resolve) => {
    const child = spawn(cmd, { shell: true, cwd: workdir, windowsHide: true })
    const out = []
    const errs = []
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        if (process.platform === 'win32') spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)])
        else process.kill(-child.pid, 'SIGKILL')
      } catch {}
    }, secs * 1000)

    child.stdout.on('data', (d) => { if (out.length < 4 * 1024 * 1024) out.push(d) })
    child.stderr.on('data', (d) => { if (errs.length < 4 * 1024 * 1024) errs.push(d) })
    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ code: null, stdout: '', stderr: err.message, timedOut, cwd: workdir, encoding: 'utf8' })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const so = decodeBuffer(Buffer.concat(out), encoding)
      const se = decodeBuffer(Buffer.concat(errs), encoding)
      resolve({
        code,
        stdout: clip(so.text),
        stderr: clip(se.text),
        timedOut,
        cwd: workdir,
        encoding: so.encoding === se.encoding ? so.encoding : `${so.encoding}/${se.encoding}`,
      })
    })
  })
}
