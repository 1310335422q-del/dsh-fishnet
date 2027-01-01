/**
 * 设备目录台账（peer dir registry）。
 *
 * 要解决的问题：fishnet 的所有路径都相对「对端沙箱根 root」，而 root 对控制端不透明，
 * 导致每次远端任务都要先跑 pwd / ls / find 重新定位工作目录（本机审计：42% 的 exec 是目录探测）。
 *
 * 三层（对应外部先例，见 sync-workspace/fishnet-dir-registry/先例调研.md）：
 *  - 声明层：对端 config.dirs + <root>/.fishnet/dirs.json 自报文件（rsyncd module / Puppet facts.d / Taildrive share）
 *  - 学习层：控制端被动收割真实调用已回流的绝对路径（Salt Mine / Ansible facts cache / VS Code recent）
 *  - 别名层：@alias/xxx 寻址，服务端优先展开、旧对端由控制端台账展开（Syncthing id 寻址、zsh named dirs）
 *
 * 纯函数集合 + 依赖注入（fs / now），便于 node --test 直接跑。
 */
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'

/** 别名规则（M3）：小写、首字符字母数字、禁 `:` `/` `\`，长度 ≤32。参考 Taildrive share-name 与 rsyncd module-name。 */
const ALIAS_RE = /^[a-z0-9][a-z0-9 ._-]{0,31}$/

/** marker 集合（M8）：照 LSP marker-based discovery，命中即认定 project root。 */
const MARKER_PROJECT = new Set([
  '.git', '.svn', 'package.json', 'pyproject.toml', 'setup.py', 'go.mod', 'Cargo.toml',
  'pom.xml', 'build.gradle', 'build.gradle.kts', 'Makefile', 'CMakeLists.txt', 'requirements.txt',
  'composer.json', 'mix.exs', 'deno.json', '.stfolder', '.devcontainer',
])

/** 噪音目录（M5）：不进台账，避免热度被 node_modules 之类污染。参考 zoxide「排除重目录」。 */
const NOISE_NAMES = new Set([
  'node_modules', '__pycache__', 'dist', 'build', 'target', 'out', '.venv', 'venv',
  '.cache', '.npm', '.gradle', '.gcal', 'vendor', '.next', '.nuxt', '.turbo', 'tmp', 'temp',
])

/** 敏感/根级路径（§7）：记都不记。参考 Claude Code 直接拒读 /home /root /srv 等。 */
const SENSITIVE_NAMES = new Set(['.ssh', '.gnupg', '.aws', '.azure', '.config', 'secrets', 'credentials', 'private'])
const SENSITIVE_TAIL_RE = /(^|[\\/])(\.ssh|\.gnupg|\.aws|\.dsh-secret|secrets?|credentials?|private)([\\/]|$)/i

/** root 之下的最大相对深度：超过则视为"某个项目里的子目录"，不值得入表。 */
const MAX_DEPTH = 4

const DAY = 86400_000
// 半衰期取 7 天：验证过 14 天时"60 天前 100 次"仍以 5.15 压过"今天 5 次"，
// 与 zoxide 的立场（近期热度该赢）相反；7 天半衰期下同样的老条目只剩 0.25。
const HALF_LIFE_DAYS = 7

const defaultFs = async () => {
  const m = await import('node:fs')
  return m.default ?? m
}

/** 归一别名：小写、裁剪首尾空格、连续空格压一个；非法字符换成 '-'。 */
export function normalizeAlias(input) {
  const s = String(input ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
  if (!s) return ''
  return s.replace(/[:/\\]/g, '-')
}

/** 校验别名（供 config 归一化与 fishnet_dirs remember 复用）。 */
export function checkAlias(alias) {
  const a = normalizeAlias(alias)
  if (!a) return { ok: false, alias: '', error: '别名为空' }
  if (!ALIAS_RE.test(a)) return { ok: false, alias: a, error: `别名非法（只允许小写字母数字与 . _ - 空格，≤32 字符）：${a}` }
  return { ok: true, alias: a }
}

const hash6 = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 6)
const entryId = (absPath) => `d-${hash6(path.resolve(absPath))}`

/** 深度/噪音/敏感过滤（学习层记录前的闸门）。 */
export function acceptablePath(absPath, root = '') {
  const target = path.resolve(absPath)
  if (SENSITIVE_TAIL_RE.test(target)) return { ok: false, reason: '敏感路径不入台账' }
  const base = root ? path.resolve(root) : ''
  const rel = base && (target === base || target.startsWith(base.endsWith(path.sep) ? base : base + path.sep))
    ? target.slice(base.length)
    : target
  const parts = rel.split(/[\\/]+/).filter(Boolean)
  if (!parts.length) return { ok: false, reason: '就是 root 本身，无需记账' }
  if (parts.length > MAX_DEPTH) return { ok: false, reason: `深度超过 ${MAX_DEPTH} 层，属于项目内部目录` }
  if (parts.some((p) => NOISE_NAMES.has(p.toLowerCase()))) return { ok: false, reason: '噪音目录（node_modules/build 之类）' }
  if (parts.some((p) => SENSITIVE_NAMES.has(p.toLowerCase()))) return { ok: false, reason: '敏感目录名' }
  return { ok: true, depth: parts.length }
}

/** 从 list 响应的子项名判 kind（M8：只从已回流的数据判，绝不额外探测）。 */
export function kindFromEntries(entries = []) {
  for (const e of entries) {
    const name = typeof e === 'string' ? e : String(e?.name || '')
    if (name && MARKER_PROJECT.has(name)) return 'project'
  }
  return 'unknown'
}

/**
 * frecency 打分（M5）：score = hits × 0.5^(ageDays / HALF_LIFE_DAYS)。
 * 半衰期 14 天——「去年来过 100 次不该压过今天来过 5 次」。
 */
export function scoreOf(entry, now = Date.now()) {
  const hits = Math.max(1, Number(entry?.hits) || 1)
  const last = Number(entry?.lastSeen) || Number(entry?.lastProbeAt) || now
  const ageDays = Math.max(0, (now - last) / DAY)
  return Math.round(hits * Math.pow(0.5, ageDays / HALF_LIFE_DAYS) * 10) / 10
}

/* ------------------------------------------------------------------ 声明层 */

/**
 * 归一化 config.dirs（与 normalizeShares 同风格：越界丢弃、坏项跳过记 warning、不致命）。
 * path 允许写相对 root 的约定名（M18），alias 空则取 basename。
 */
export function normalizeDirs(list, { root = '', fsMod } = {}) {
  const raw = Array.isArray(list) ? list : []
  const dirs = []
  const warnings = []
  for (const item of raw) {
    const p = typeof item?.path === 'string' ? item.path.trim() : ''
    if (!p) { warnings.push('dirs 项 path 为空，跳过'); continue }
    let abs
    try {
      abs = root && !path.isAbsolute(p) ? path.resolve(root, p) : path.resolve(p)
    } catch (err) { warnings.push(`dirs 项路径无法解析，跳过：${p}（${err?.message || err}）`); continue }
    if (root) {
      const base = path.resolve(root)
      const prefix = base.endsWith(path.sep) ? base : base + path.sep
      if (abs !== base && !abs.startsWith(prefix)) { warnings.push(`dirs 项越界，跳过：${p}（不在 root 内）`); continue }
    }
    const chk = checkAlias(item?.alias || path.basename(abs))
    if (!chk.ok) { warnings.push(`dirs 项别名非法，跳过：${item?.alias || ''}`); continue }
    if (dirs.some((d) => d.alias === chk.alias)) { warnings.push(`dirs 别名重复，跳过：${chk.alias}`); continue }
    const kind = ['project', 'workspace', 'state', 'release', 'tmp'].includes(item?.kind) ? item.kind : 'project'
    const scope = item?.scope === 'rw' ? 'rw' : 'ro'
    let exists = true
    if (fsMod?.existsSync) {
      try { exists = fsMod.existsSync(abs) && fsMod.statSync(abs).isDirectory() } catch { exists = false }
    }
    dirs.push({
      id: entryId(abs), alias: chk.alias, path: abs, rel: root ? path.relative(path.resolve(root), abs) : '',
      kind, scope, listable: item?.listable !== false, usable: true, confine: Boolean(item?.confine),
      note: String(item?.note || '').slice(0, 200), pinned: true, exists, source: ['declared'],
    })
  }
  return { dirs, warnings }
}

/**
 * 设备侧自报文件（M16，参考 Puppet facts.d + Facter 的宽容降级）：
 *   <root>/.fishnet/dirs.json | .yaml | .txt
 *   <root>/.fishnet/dirs.d/*.json|yml|yaml|txt
 * 解析不了的文件只记 warning，绝不让一个坏文件废掉整张表。
 * .txt 用 key=value：alias=/abs/path 或 /abs/path=alias（两种都认）。
 */
export function readSelfDeclaredDirs(root, { fsMod } = {}) {
  const out = []
  const warnings = []
  if (!root || !fsMod?.existsSync) return { dirs: out, warnings }
  const base = path.join(path.resolve(root), '.fishnet')
  const files = []
  const pushFile = (p, fmt) => { if (fsMod.existsSync(p)) files.push({ p, fmt }) }
  pushFile(path.join(base, 'dirs.json'), 'json')
  pushFile(path.join(base, 'dirs.yaml'), 'yaml')
  pushFile(path.join(base, 'dirs.txt'), 'txt')
  const dirPath = path.join(base, 'dirs.d')
  if (fsMod.existsSync(dirPath)) {
    let names = []
    try { names = fsMod.readdirSync(dirPath) } catch { names = [] }
    for (const n of names) {
      if (n.endsWith('.json')) files.push({ p: path.join(dirPath, n), fmt: 'json' })
      else if (n.endsWith('.yml') || n.endsWith('.yaml')) files.push({ p: path.join(dirPath, n), fmt: 'yaml' })
      else if (n.endsWith('.txt')) files.push({ p: path.join(dirPath, n), fmt: 'txt' })
    }
  }
  for (const f of files) {
    let text = ''
    try { text = fsMod.readFileSync(f.p, 'utf8') } catch (err) { warnings.push(`${path.basename(f.p)} 读取失败：${err?.message || err}`); continue }
    let rows = []
    if (f.fmt === 'json') {
      try {
        const parsed = JSON.parse(text)
        rows = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.dirs) ? parsed.dirs : [])
      } catch (err) { warnings.push(`${path.basename(f.p)} 不是合法 JSON，跳过`); continue }
    } else if (f.fmt === 'txt') {
      for (const line of String(text || '').split(/\r?\n/)) {
        const l = line.trim()
        if (!l || l.startsWith('#')) continue
        const eq = l.indexOf('=')
        if (eq < 0) { rows.push({ path: l }); continue }
        const k = l.slice(0, eq).trim()
        const v = l.slice(eq + 1).trim()
        if (k.startsWith('/') || /^[A-Za-z]:[\\/]/.test(k)) rows.push({ path: k, alias: v })
        else rows.push({ alias: k, path: v })
      }
    } else {
      // 极简 YAML 子集：只认 `- path: x` / `  alias: y` / `  kind: z`，解析不出就整文件跳过
      for (const line of String(text || '').split(/\r?\n/)) {
        const l = line.trim()
        if (!l || l.startsWith('#')) continue
        const item = l.startsWith('- ') ? l.slice(2) : l
        const eq = item.indexOf(':')
        if (eq < 0) continue
        const key = item.slice(0, eq).trim()
        const val = item.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '')
        if (key === 'path') rows.push({ path: val })
        else {
          const last = rows[rows.length - 1]
          if (last && key) last[key] = val
        }
      }
    }
    const norm = normalizeDirs(rows, { root, fsMod })
    out.push(...norm.dirs)
    warnings.push(...norm.warnings.map((w) => `${path.basename(f.p)}: ${w}`))
  }
  // 同 alias 后到的覆盖前面的（dirs.d 分片场景），并把重复 path 合并
  const byAlias = new Map()
  for (const d of out) if (!byAlias.has(d.alias)) byAlias.set(d.alias, d)
  return { dirs: [...byAlias.values()], warnings }
}

/** 合并 config.dirs 与自报文件（config 优先，自报补充）。 */
export function collectDeclaredDirs(config, { root = '', fsMod } = {}) {
  const cfg = normalizeDirs(Array.isArray(config?.dirs) ? config.dirs : [], { root, fsMod })
  const self = readSelfDeclaredDirs(root, { fsMod })
  const byAlias = new Map()
  for (const d of [...cfg.dirs, ...self.dirs]) if (!byAlias.has(d.alias)) byAlias.set(d.alias, d)
  return { dirs: [...byAlias.values()], warnings: [...cfg.warnings, ...self.warnings] }
}

/** 对外清单（M20）：默认不外泄绝对路径，只给 alias/kind/scope/exists。 */
export function dirsManifest(dirs, { exposePath = false, root = '', home = '', osName = '' } = {}) {
  const list = Array.isArray(dirs) ? dirs : []
  const body = list
    .filter((d) => d?.listable !== false || exposePath)
    .map((d) => {
      const row = { alias: d.alias, kind: d.kind || 'unknown', scope: d.scope || 'ro', exists: d.exists !== false }
      if (d.note) row.note = d.note
      if (exposePath) row.path = d.path
      else if (d.rel) row.rel = d.rel
      return row
    })
    .sort((a, b) => String(a.alias).localeCompare(String(b.alias)))
  const out = { ok: true, dirs: body }
  if (root) out.root = root
  if (home) out.home = home
  if (osName) out.os = osName
  return out
}

/**
 * 服务端别名展开（rsync/Syncthing 模型：路径不出机器）。
 * 接受 `@alias/rest`、`~alias/rest`、`@latest`、`@project`；其余原样返回交给 resolveInRoot。
 * 未命中时只回别名候选（不含绝对路径），并把 reason 说清楚。
 */
export function expandAlias(dirs, value, { root = '', now = Date.now() } = {}) {
  const raw = String(value ?? '')
  const m = /^([@~])([^/\\]*)([/\\].*)?$/.exec(raw)
  if (!m) return { ok: true, value: raw, expanded: false }
  const rest = String(m[3] || '').replace(/^[/\\]+/, '')
  const want = normalizeAlias(m[2])
  const list = Array.isArray(dirs) ? dirs.filter((d) => d?.alias) : []
  let hit = null
  if (want === 'latest' || want === 'project') {
    const pool = want === 'project' ? list.filter((d) => d.kind === 'project') : list
    const ranked = [...pool].sort((a, b) => scoreOf(b, now) - scoreOf(a, now))
    hit = ranked[0] || null
    if (!hit) return { ok: false, reason: `没有可用的 @${want} 目录（台账为空）`, candidates: ranked.slice(0, 8).map((d) => d.alias) }
  } else {
    hit = list.find((d) => d.alias === want) || null
  }
  if (!hit) {
    return {
      ok: false, reason: `别名未知：${want}`,
      candidates: list.slice(0, 12).map((d) => ({ alias: d.alias, kind: d.kind || 'unknown' })),
    }
  }
  if (!hit.path) return { ok: false, reason: `别名 ~${hit.alias} 未展开绝对路径（对端未开 dirsExposePath，请改用工具原样传 ~${hit.alias}/...）`, candidates: [] }
  // 注意：base 只做归一，rest 只拼一次——早先写成 resolve(hit.path, rest) 再 join(abs, rest) 会把子路径接两遍
  const base = path.resolve(hit.path)
  const abs = rest ? path.join(base, rest) : base
  if (hit.confine && root) {
    const prefix = base.endsWith(path.sep) ? base : base + path.sep
    if (abs !== base && !abs.startsWith(prefix)) return { ok: false, reason: `confine 生效，禁止越出 ~${hit.alias} 之外` }
  }
  return { ok: true, value: abs, expanded: true, alias: hit.alias, scope: hit.scope || 'ro' }
}

/* ------------------------------------------------------------------ 学习层 */

const emptyPeer = () => ({ updatedAt: 0, root: '', os: '', dirs: [], suppressed: [] })

/**
 * 控制端台账。落盘 <stateDir>/peer-dirs.json，原子写（.tmp + rename），失败静默。
 * 只在 trust 里有的 peer 写盘（临时大厅 peer 保持 RAM-only，散场即焚）。
 *
 * @param {{file:string, fsMod?:object, enabled?:string, trusted?:()=>string[],
 *          maxPerPeer?:number, expireMs?:number, purgeMs?:number, gcMs?:number,
 *          now?:()=>number, audit?:{write:(o:object)=>void}}} opts
 */
export function createLedger(opts = {}) {
  const { file, maxPerPeer = 64, expireMs = 7 * DAY, purgeMs = 30 * DAY, gcMs = 60 * DAY / 1440 } = opts
  const mode = opts.enabled ?? 'learn' // on | learn | off
  const now = opts.now || (() => Date.now())
  const fsModP = opts.fsMod
  const trusted = opts.trusted || (() => [])
  const audit = opts.audit
  let data = { v: 1, peers: {} }
  let loaded = false
  let dirty = false
  let lastGc = 0

  const peerOff = () => mode === 'off'
  const skipDisk = () => mode === 'learn-ram'

  function load() {
    if (loaded || peerOff()) { loaded = true; return }
    loaded = true
    if (skipDisk() || !fsModP?.existsSync?.(file)) return
    try {
      const parsed = JSON.parse(fsModP.readFileSync(file, 'utf8'))
      if (parsed && typeof parsed === 'object' && parsed.peers) data = { v: 1, peers: parsed.peers }
    } catch { /* 损坏：从零开始，不覆盖磁盘直到下次有内容 */ }
  }

  function save() {
    if (peerOff() || skipDisk() || !fsModP?.writeFileSync || !dirty) return
    try {
      const tmp = `${file}.tmp`
      fsModP.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
      if (fsModP.renameSync) fsModP.renameSync(tmp, file)
      dirty = false
    } catch { /* 落盘失败不影响本次运行 */ }
  }

  function gc() {
    const t = now()
    if (lastGc && t - lastGc < (gcMs || 3600_000)) return
    lastGc = t
    let changed = false
    for (const [pid, peer] of Object.entries(data.peers)) {
      const keep = []
      for (const d of peer.dirs || []) {
        const last = Number(d.lastSeen) || Number(d.lastProbeAt) || 0
        const age = t - last
        if (d.pinned) { keep.push(d); continue } // 声明/pinned 永不 expire、永不 purge
        if (age > purgeMs) { changed = true; continue } // 硬清理
        if (age > expireMs && d.state === 'ok') { d.state = 'stale'; changed = true } // 软失效
        keep.push(d)
      }
      // 容量上限：超限先删 score 最低且未 pinned 的
      if (keep.length > maxPerPeer) {
        const ranked = keep.map((d) => ({ d, s: scoreOf(d, t) }))
          .filter((x) => !x.d.pinned)
          .sort((a, b) => a.s - b.s)
        const drop = new Set(ranked.slice(0, keep.length - maxPerPeer).map((x) => x.d.id))
        if (drop.size) changed = true
        peer.dirs = keep.filter((d) => !drop.has(d.id))
      } else if (keep.length !== (peer.dirs || []).length) {
        peer.dirs = keep
      }
      peer.suppressed = (peer.suppressed || []).filter((s) => t - (Number(s.at) || 0) < 90 * DAY)
      if (!peer.dirs.length && !peer.suppressed.length) { delete data.peers[pid]; changed = true }
    }
    if (changed) dirty = true
    save()
  }

  const bucket = (peerId, create = false) => {
    load()
    if (!peerId) return null
    if (!data.peers[peerId]) {
      if (!create) return null
      data.peers[peerId] = emptyPeer()
    }
    return data.peers[peerId]
  }

  const canPersist = (peerId) => {
    try { const list = trusted(); return list.some((p) => (p?.id || p) === peerId) } catch { return false }
  }

  /** 收割一次调用回流的绝对路径。source: exec|read|write|list|sync|job|declared */
  function record(peerId, { path: p, source = 'exec', kind = '', entries = null, root = '', note = '' } = {}) {
    if (peerOff() || !peerId || !p) return null
    if (!canPersist(peerId) && skipDisk()) return null
    if (!canPersist(peerId)) return null // 未配对（含临时大厅）：不写盘
    gc()
    const abs = path.resolve(String(p))
    const ok = acceptablePath(abs, root || bucket(peerId)?.root || '')
    const peer = bucket(peerId, true)
    if (!ok.ok) { return { skipped: true, reason: ok.reason } }
    const suppressed = (peer.suppressed || []).find((s) => s.path === abs)
    if (suppressed && now() - (Number(suppressed.at) || 0) < 90 * DAY) return { skipped: true, reason: `已被显式抑制（${suppressed.reason || ''}）` }
    const guessed = entries && entries.length ? kindFromEntries(entries) : (kind || 'unknown')
    let hit = (peer.dirs || []).find((d) => d.path === abs)
    if (!hit) {
      hit = {
        id: entryId(abs), alias: normalizeAlias(path.basename(abs)) || hash6(abs).slice(0, 8),
        path: abs, rel: '', kind: guessed, scope: 'rw', listable: true, usable: true, confine: false,
        note: String(note || '').slice(0, 200), pinned: false, exists: true, state: 'ok',
        hits: 0, lastSeen: 0, lastProbeAt: 0, source: [], score: 0,
      }
      peer.dirs = peer.dirs || []
      peer.dirs.push(hit)
    }
    if (!hit.source.includes(source)) { hit.source.push(source); if (hit.source.length > 5) hit.source.shift() }
    hit.hits += 1
    hit.lastSeen = now()
    hit.lastProbeAt = now()
    hit.exists = true
    hit.state = 'ok'
    if (guessed === 'project') hit.kind = 'project' // 意图字段：unknown→project 只升不降
    if (root && !peer.root) peer.root = root
    hit.score = scoreOf(hit, now())
    // 别名撞车：已有同 alias 指向别的 path → 本条改用 path 派生别名，保留身份稳定（M1）
    const clash = peer.dirs.find((d) => d.id !== hit.id && d.alias === hit.alias)
    if (clash) hit.alias = normalizeAlias(`${path.basename(abs)}-${hit.id.slice(2)}`)
    peer.updatedAt = now()
    // 容量闸门就地生效：gc() 有节流，只靠它会让高频 peer 短暂突破上限
    if (peer.dirs.length > maxPerPeer) {
      const droppable = peer.dirs
        .filter((d) => !d.pinned)
        .map((d) => ({ d, s: scoreOf(d, now()) }))
        .sort((a, b) => a.s - b.s)
      const drop = new Set(droppable.slice(0, peer.dirs.length - maxPerPeer).map((x) => x.d.id))
      if (drop.size) peer.dirs = peer.dirs.filter((d) => !drop.has(d.id))
    }
    dirty = true
    save()
    return hit
  }

  /** 并入对端声明层结果（config.dirs + 自报文件）。声明条目 pinned，学习只加 hits 不改语义。 */
  function mergeDeclared(peerId, manifest = {}) {
    if (peerOff() || !peerId) return { added: 0 }
    load()
    const peer = bucket(peerId, true)
    if (manifest.root && !peer.root) peer.root = String(manifest.root)
    if (manifest.os && !peer.os) peer.os = String(manifest.os)
    let added = 0
    for (const d of manifest.dirs || []) {
      // 对端默认不外泄绝对路径：manifest 里只有 rel（根内相对名）。声明的 rel 是权威，
      // 绝不拿控制端的 root 去拼一个"猜出来的绝对路径"（那正是 403 的来源）。
      const alias = normalizeAlias(d.alias || '')
      const rel = d.rel ? String(d.rel) : ''
      const abs = d.path ? path.resolve(String(d.path)) : ''
      let hit = (peer.dirs || []).find((x) => (abs && x.path === abs) || (rel && x.rel === rel))
      if (!hit && alias) hit = (peer.dirs || []).find((x) => x.alias === alias)
      if (!hit) {
        hit = {
          id: abs ? entryId(abs) : `a-${hash6(alias || rel)}`, alias: alias,
          path: abs, rel, kind: d.kind || 'project',
          scope: d.scope === 'rw' ? 'rw' : 'ro', listable: true, usable: true, confine: Boolean(d.confine),
          note: String(d.note || '').slice(0, 200), pinned: true, exists: d.exists !== false, state: 'ok',
          hits: 0, lastSeen: 0, lastProbeAt: 0, source: ['declared'], score: 0,
        }
        peer.dirs = peer.dirs || []
        peer.dirs.push(hit)
        added += 1
      } else {
        // 意图字段以声明为准（覆盖语义），观测字段只打标记（§5.2 三态）
        hit.pinned = true
        if (d.kind) hit.kind = d.kind
        if (d.scope) hit.scope = d.scope
        if (d.note) hit.note = String(d.note).slice(0, 200)
        if (rel) hit.rel = rel
        if (abs) hit.path = abs
        if (alias) hit.alias = alias
        hit.exists = d.exists !== false
        if (!hit.source.includes('declared')) hit.source.push('declared')
        if (hit.exists === false && hit.state === 'ok') hit.state = 'stale'
      }
      hit.score = scoreOf(hit, now())
    }
    peer.updatedAt = now()
    dirty = true
    save()
    return { added }
  }

  /** 控制端侧解析：命中台账就展开成绝对路径，未命中交回原值（或按对端展开）。 */
  function resolve(peerId, input = '') {
    if (peerOff() || !peerId) return { ok: true, value: String(input || ''), expanded: false }
    load()
    const raw = String(input || '')
    const m = /^([@~])([^/\\]*)([/\\].*)?$/.exec(raw)
    if (!m) return { ok: true, value: raw, expanded: false }
    const rest = String(m[3] || '').replace(/^[/\\]+/, '')
    const want = normalizeAlias(m[2])
    const peer = bucket(peerId) || emptyPeer()
    const list = (peer.dirs || []).filter((d) => d.path)
    let hit = null
    if (want === 'latest' || want === 'project') {
      const pool = want === 'project' ? list.filter((d) => d.kind === 'project') : list
      hit = [...pool].sort((a, b) => scoreOf(b, now()) - scoreOf(a, now()))[0] || null
    } else hit = list.find((d) => d.alias === want)
    if (!hit) {
      return {
        ok: false, reason: `本机台账里没有 ~${want || m[2]}（peer=${peerId}）`,
        candidates: [...list].sort((a, b) => scoreOf(b, now()) - scoreOf(a, now())).slice(0, 8)
          .map((d) => ({ alias: d.alias, kind: d.kind, path: d.path, hits: d.hits, state: d.state })),
      }
    }
    if (hit.state === 'stale' || hit.exists === false) {
      return { ok: true, value: rest ? path.join(hit.path, rest) : hit.path, expanded: true, alias: hit.alias, stale: true }
    }
    return { ok: true, value: rest ? path.join(hit.path, rest) : hit.path, expanded: true, alias: hit.alias }
  }

  function list(peerId) {
    load()
    const peer = bucket(peerId)
    if (!peer) return { peerId, root: '', os: '', dirs: [], suppressed: [] }
    const rows = [...(peer.dirs || [])].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1 // 声明/pinned 置顶（ranger 书签 vs 历史）
      return scoreOf(b, now()) - scoreOf(a, now())
    }).map((d) => ({ ...d, score: scoreOf(d, now()) }))
    return { peerId, root: peer.root || '', os: peer.os || '', dirs: rows, suppressed: peer.suppressed || [] }
  }

  function forget(peerId, aliasOrPath) {
    load()
    const peer = bucket(peerId)
    if (!peer) return { removed: 0 }
    const want = normalizeAlias(aliasOrPath)
    const abs = aliasOrPath && path.isAbsolute(String(aliasOrPath)) ? path.resolve(String(aliasOrPath)) : ''
    const before = (peer.dirs || []).length
    const removed = (peer.dirs || []).filter((d) => d.alias === want || (abs && d.path === abs))
    peer.dirs = (peer.dirs || []).filter((d) => !removed.includes(d))
    for (const d of removed) {
      peer.suppressed = peer.suppressed || []
      peer.suppressed.push({ path: d.path, alias: d.alias, reason: 'user forget', at: now() })
    }
    dirty = true
    save()
    return { removed: before - peer.dirs.length }
  }

  /** 显式登记（fishnet_dirs action=remember） */
  function remember(peerId, { path: p, alias = '', kind = 'project', note = '', scope = 'rw', root = '' } = {}) {
    if (!p) return { ok: false, error: 'path 必填' }
    const chk = checkAlias(alias || path.basename(String(p)))
    if (!chk.ok) return { ok: false, error: chk.error }
    const hit = record(peerId, { path: p, source: 'declared', kind, root, note })
    if (!hit || hit.skipped) return { ok: false, error: hit?.reason || '记录失败（peer 未配对或路径被过滤）' }
    hit.alias = chk.alias
    hit.pinned = true
    hit.kind = ['project', 'workspace', 'state', 'release', 'tmp'].includes(kind) ? kind : 'project'
    hit.scope = scope === 'ro' ? 'ro' : 'rw'
    hit.note = String(note || '').slice(0, 200)
    dirty = true
    save()
    if (audit?.write) audit.write({ dir: 'local', op: 'dirs-remember', peer: peerId, alias: hit.alias, path: hit.path })
    return { ok: true, entry: hit }
  }

  /** 软失效（实测失败的回调） */
  function markStale(peerId, p, { gone = false } = {}) {
    load()
    const peer = bucket(peerId)
    if (!peer || !p) return { updated: 0 }
    const abs = path.resolve(String(p))
    let n = 0
    for (const d of peer.dirs || []) {
      if (d.path !== abs && !(d.path && abs.startsWith(d.path.endsWith(path.sep) ? d.path : d.path + path.sep))) continue
      d.exists = false
      d.state = gone ? 'gone' : 'stale'
      d.lastProbeAt = now()
      n += 1
    }
    if (n) { dirty = true; save() }
    return { updated: n }
  }

  function cleanup(peerId) {
    load()
    const peer = bucket(peerId)
    if (!peer || !fsModP?.existsSync) return { removed: 0 }
    const before = (peer.dirs || []).length
    peer.dirs = (peer.dirs || []).filter((d) => d.pinned || (d.path && fsModP.existsSync(d.path)))
    dirty = true
    save()
    return { removed: before - peer.dirs.length }
  }

  function reset(peerId) {
    load()
    if (!peerId) { data = { v: 1, peers: {} } } else { delete data.peers[peerId] }
    dirty = true
    save()
    if (audit?.write) audit.write({ dir: 'local', op: 'dirs-reset', peer: peerId || '*' })
    return { ok: true }
  }

  /** 摘要行（fishnet_status / fishnet_peers 用） */
  function summary(peerId, limit = 4) {
    const { dirs } = list(peerId)
    if (!dirs.length) return ''
    const pinned = dirs.filter((d) => d.pinned)
    const rest = dirs.filter((d) => !d.pinned).slice(0, Math.max(0, limit - Math.min(pinned.length, limit)))
    const names = [...pinned.slice(0, limit).map((d) => `${d.alias}${d.state === 'stale' ? '⚠' : ''}`), ...rest.map((d) => d.alias)]
    return names.filter(Boolean).join(', ') + (dirs.length > names.length ? ` 等 ${dirs.length} 项` : '')
  }

  return {
    mode, record, mergeDeclared, resolve, list, forget, remember, markStale,
    cleanup, reset, summary, gc, save, flush: () => save(),
    _data: () => data,
  }
}

/** 台账文本渲染（工具输出人读优先，沿用本仓 textOut 风格）。 */
export function renderDirsText({ peers, currentPeer = '', tz = '' } = {}) {
  const fmt = (v) => {
    if (!v) return '-'
    const d = new Date(Number(v))
    return Number.isFinite(d.getTime()) ? d.toLocaleString('zh-CN', { hour12: false, ...(tz ? { timeZone: tz } : {}) }) : String(v)
  }
  const lines = []
  for (const p of peers || []) {
    lines.push(`设备 ${p.name || p.id}${p.root ? ` root=${p.root}` : ''}${p.os ? ` os=${p.os}` : ''}`)
    if (!(p.dirs || []).length) { lines.push('  （台账为空：还没有对该设备成功调用过文件/exec 工具）'); continue }
    for (const d of p.dirs) {
      const flags = [d.pinned ? 'pinned' : '', d.state !== 'ok' ? d.state : '', d.scope === 'ro' ? 'ro' : ''].filter(Boolean).join('/')
      const shown = d.path || `(未展开 rel=${d.rel || '?'})`
      const tag = `${d.kind}${flags ? ` ${flags}` : ''}`
      lines.push(`  ~${d.alias}  ${shown}  [${tag}]  hits=${d.hits || 0} score=${d.score ?? scoreOf(d)} 最近 ${fmt(d.lastSeen)}`)
      if (d.note) lines.push(`      备注：${d.note}`)
    }
  }
  if (!lines.length) lines.push('目录台账为空。跑一次 fishnet_exec/fishnet_list 后会自动记录；也可 fishnet_dirs action=remember 手动登记。')
  return lines.join('\n')
}

export const LEDGER_DEFAULTS = { DAY, MAX_DEPTH, HALF_LIFE_DAYS, ALIAS_RE, entryId }
export const PLATFORM_NAME = os.platform()
