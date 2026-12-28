// fishnet 0.10：远程安装插件（双向 source、跨平台、版本对比、失败回滚）。
// 依赖 callPeer(peerId,path,body,timeout)：对端 0.9.0 用 /fishnet/file/put 分块；
// 老对端回退 /fishnet/write（700KB 上限）。
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { createHash } from 'node:crypto'

const CHUNK = 256 * 1024
const MAX_LOCAL = 16 * 1024 * 1024
const LEGACY_MAX = 700 * 1024
const REG = '--registry=https://registry.npmmirror.com'

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const q = (s) => `"${String(s).replace(/"/g, '')}"`

export function readPkgFromLocal(tgz) {
  const buf = fs.readFileSync(tgz)
  if (buf.length > MAX_LOCAL) throw new Error(`包太大（${buf.length} > 16MB）`)
  const tar = zlib.gunzipSync(buf)
  let off = 0
  while (off + 512 <= tar.length) {
    const name = tar.subarray(off, off + 100).toString('utf8').replace(/\0.*$/, '')
    if (!name) break
    const size = parseInt(tar.subarray(off + 124, off + 136).toString('utf8').replace(/\0.*$/, '').trim() || '0', 8)
    if (name === 'package/package.json') return JSON.parse(tar.subarray(off + 512, off + 512 + size).toString('utf8'))
    off += 512 + Math.ceil(size / 512) * 512
  }
  throw new Error('包里没有 package/package.json')
}

export function createInstall({ callPeer, audit }) {
  const exec = (peerId, cmd, timeout = 300) =>
    callPeer(peerId, '/fishnet/exec', { cmd, cwd: '', timeout }, (timeout + 30) * 1000)

  const nodeVerCmd = (dir, name, win) => {
    const cd = win ? `cd /d ${q(dir)}` : `cd ${q(dir)}`
    return `${cd} && node -e "try{console.log(require('./node_modules/${name}/package.json').version)}catch(e){console.log('')}"`
  }
  const bundleCmd = (dir, name, win) => {
    const cd = win ? `cd /d ${q(dir)}` : `cd ${q(dir)}`
    return `${cd} && node -e "const fs=require('fs');const d=JSON.parse(fs.readFileSync('package.json','utf8'));d.dsh=d.dsh||{};d.dsh.profile=d.dsh.profile||{};const b=d.dsh.profile.bundles=d.dsh.profile.bundles||[];if(!b.includes('${name}'))b.push('${name}');fs.writeFileSync('package.json',JSON.stringify(d,null,2));console.log('bundles:'+b.length)"`
  }
  const pnpmCmd = (dir, tgz, win, pnpm = 'pnpm') => {
    const cd = win ? `cd /d ${q(dir)}` : `cd ${q(dir)}`
    return `${cd} && ${pnpm} add "file:${tgz}" ${REG}`
  }

  // Windows 上 pnpm 常常不在 PATH：优先用 DSH 自带的 pnpm.cjs。
  const pnpmCache = new Map()
  async function resolvePnpm(peerId, env) {
    if (pnpmCache.has(peerId)) return pnpmCache.get(peerId)
    let prefix = 'pnpm'
    if (env.win) {
      const w = await exec(peerId, 'where pnpm 2>nul', 20)
      if (!String(w.stdout || '').trim()) {
        const p = await exec(peerId, `powershell -NoProfile -Command "(Get-Process | Where-Object { $_.ProcessName -match 'DeepSeek|dsh' } | Where-Object { $_.Path } | Select-Object -First 1).Path"`, 40)
        const exe = String(p.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || ''
        if (exe) {
          const cand = path.win32.join(path.win32.dirname(exe), 'resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs')
          const t = await exec(peerId, `if exist ${q(cand)} echo yes`, 20)
          if (/yes/i.test(String(t.stdout || ''))) prefix = `node ${q(cand)}`
        }
      }
    }
    pnpmCache.set(peerId, prefix)
    return prefix
  }

  async function detect(peerId) {
    const os = await exec(peerId, 'uname -s 2>/dev/null || ver', 30)
    const win = /windows/i.test(String(os.stdout || ''))
    const rootR = await exec(peerId, win ? 'cd' : 'pwd', 30)
    const root = String(rootR.stdout || '').trim().split('\n').pop() || ''
    if (!root) throw new Error('对端拿不到工作目录')
    return { win, root }
  }

  async function profileDirOf(peerId, env, prof) {
    if (!env.win) return `${env.root}/.dsh/profiles/${prof}`
    const up = path.win32.dirname(env.root)
    const cands = [`${up}\\${prof}`, `${env.root}\\profiles\\${prof}`, `${env.root}\\.dsh\\profiles\\${prof}`, env.root]
    const probe = await exec(peerId, cands.map((c) => `if exist "${c}\\package.json" echo ${c}`).join(' & '), 30)
    return String(probe.stdout || '').trim().split('\n').filter(Boolean).pop() || cands[0]
  }

  async function putFile(peerId, localPath, rel) {
    const buf = fs.readFileSync(localPath)
    const digest = sha256(buf)
    try {
      for (let off = 0; off < buf.length; off += CHUNK) {
        const chunk = buf.subarray(off, off + CHUNK)
        const last = off + chunk.length >= buf.length
        await callPeer(peerId, '/fishnet/file/put', {
          path: rel, offset: off, base64: chunk.toString('base64'), final: last, sha256: last ? digest : '',
        }, 120000)
      }
      return { bytes: buf.length, transport: 'chunk', digest }
    } catch {
      if (buf.length > LEGACY_MAX) throw new Error('对端不支持分块传输，且包超过 700KB')
      await callPeer(peerId, '/fishnet/write', { path: `${rel}.b64`, content: buf.toString('base64') }, 60000)
      const r = await exec(peerId, `base64 -d '${rel}.b64' > '${rel}' && rm -f '${rel}.b64' && ls -l '${rel}'`)
      if (r.code !== 0) throw new Error(`落盘失败: ${(r.stderr || '').slice(0, 200)}`)
      return { bytes: buf.length, transport: 'legacy', digest }
    }
  }

  return async function installPlugin(peerId, { source, profile = 'web', rollback = true, restart = false } = {}) {
    if (!source || !['local', 'remote'].includes(source.kind)) throw new Error('source.kind 必须是 local 或 remote')
    const prof = /^[a-z0-9_-]+$/i.test(profile) ? profile : 'web'
    const out = { ok: false, name: '', from: '', to: '', profile: prof, needsRestart: false, rolledBack: false }
    const env = await detect(peerId)
    const pnpm = await resolvePnpm(peerId, env)

    let pkg
    if (source.kind === 'local') {
      const abs = path.resolve(source.path || '')
      if (!fs.existsSync(abs)) throw new Error(`本机没有这个包：${abs}`)
      pkg = readPkgFromLocal(abs)
      const base = path.basename(abs).replace(/[^\w.@+-]/g, '_')
      const rel = `fishnet-inbox/${base}`
      const t = await putFile(peerId, abs, rel)
      out.transport = t.transport
      out.bytes = t.bytes
      out.sha256 = t.digest
      out.tgz = env.win ? `${env.root}\\${rel.replace(/\//g, '\\')}` : `${env.root}/${rel}`
    } else {
      if (!source.path) throw new Error('source.path 必填')
      out.tgz = source.path
      const r = await exec(peerId, `tar -xOzf ${q(source.path)} package/package.json`)
      if (r.code !== 0) throw new Error(`对端读包失败: ${(r.stderr || '').slice(0, 200)}`)
      pkg = JSON.parse(r.stdout)
      out.transport = 'existing'
    }

    out.name = String(pkg.name || '')
    out.to = String(pkg.version || '')
    if (!out.name) throw new Error('包里没有 name')

    const dir = await profileDirOf(peerId, env, prof)
    const before = String((await exec(peerId, nodeVerCmd(dir, out.name, env.win), 60)).stdout || '').trim()
    out.from = before

    const ins = await exec(peerId, pnpmCmd(dir, out.tgz, env.win, pnpm), 300)
    if (ins.code !== 0) {
      if (rollback && before) {
        const oldTgz = env.win
          ? `${env.root}\\fishnet-inbox\\${out.name}-${before}.tgz`
          : `${env.root}/fishnet-inbox/${out.name}-${before}.tgz`
        const has = await exec(peerId, env.win ? `if exist "${oldTgz}" echo yes` : `[ -f '${oldTgz}' ] && echo yes`, 30)
        if (/yes/.test(has.stdout || '')) {
          const back = await exec(peerId, pnpmCmd(dir, oldTgz, env.win, pnpm), 300)
          out.rolledBack = back.code === 0
        }
      }
      throw Object.assign(new Error(`安装失败 exit=${ins.code}: ${((ins.stdout || '') + (ins.stderr || '')).slice(0, 400)}`), { detail: out })
    }

    const bundle = await exec(peerId, bundleCmd(dir, out.name, env.win), 60)
    if (bundle.code !== 0) throw new Error(`写 bundles 失败: ${(bundle.stderr || '').slice(0, 200)}`)
    const after = String((await exec(peerId, nodeVerCmd(dir, out.name, env.win), 60)).stdout || '').trim()

    Object.assign(out, {
      ok: true,
      installedVersion: after,
      needsRestart: after !== before,
      status: !before ? 'installed' : after === before ? 'unchanged' : 'upgraded',
    })
    audit?.write?.({ dir: 'out', op: 'install', peer: peerId, name: out.name, from: before, to: after, profile: prof })

    if (restart) {
      if (env.win) out.restart = 'skipped-windows'
      else {
        const r = await exec(peerId, 'pkill -f "dsh/lib/bin.js" || true', 30)
        out.restart = r.code === 0 ? 'sent' : 'failed'
      }
    }
    return out
  }
}
