/**
 * 设备目录台账（0.22）单测：纯函数 + 内存假 fs，不碰真实磁盘与网络。
 * 跑法：node --test test/peer-dirs.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {
  normalizeAlias, checkAlias, acceptablePath, kindFromEntries, scoreOf,
  normalizeDirs, readSelfDeclaredDirs, collectDeclaredDirs, dirsManifest, expandAlias,
  createLedger, renderDirsText,
} from '../lib/peer-dirs.js'

const DAY = 86400_000

/** 极简内存 fs：只实现台账/声明用到的几个方法。 */
function fakeFs(files = {}, dirs = []) {
  const map = new Map(Object.entries(files))
  const dirSet = new Set(dirs)
  return {
    map,
    existsSync: (p) => map.has(p) || dirSet.has(p),
    readFileSync: (p) => { if (!map.has(p)) throw new Error(`ENOENT ${p}`); return map.get(p) },
    writeFileSync: (p, content) => { map.set(p, String(content)) },
    renameSync: (from, to) => { map.set(to, map.get(from)); map.delete(from) },
    statSync: (p) => ({ isDirectory: () => dirSet.has(p), isFile: () => map.has(p) }),
    readdirSync: (p) => [...map.keys()].filter((k) => k.startsWith(p + path.sep)).map((k) => k.slice(p.length + 1).split(path.sep)[0]),
    mkdirSync: (p) => { dirSet.add(p) },
  }
}

test('别名归一与校验（M3：小写、禁 : / \\）', () => {
  assert.equal(normalizeAlias('  YuYu  Mobile '), 'yuyu mobile')
  assert.equal(normalizeAlias('a:b/c\\d'), 'a-b-c-d')
  assert.ok(checkAlias('panel-src').ok)
  assert.equal(checkAlias('_panel').ok, false)
  assert.equal(checkAlias('x'.repeat(40)).ok, false)
  assert.equal(checkAlias('').ok, false)
})

test('记录闸门：深度/噪音/敏感/root 本身', () => {
  assert.ok(acceptablePath('/opt/dfy/fisoul', '/').ok)
  assert.equal(acceptablePath('/a/b/c/d/e/f', '/').ok, false)
  assert.match(acceptablePath('/a/b/c/d/e/f', '/').reason, /深度/)
  assert.equal(acceptablePath('/srv/app/node_modules', '/').ok, false)
  assert.equal(acceptablePath('/root/.ssh/keys', '/').ok, false)
  assert.equal(acceptablePath('/', '/').ok, false)
  assert.equal(acceptablePath('/root', '/root').ok, false)
})

test('kind 判定只看已回流的子项名（M8，不额外探测）', () => {
  assert.equal(kindFromEntries([{ name: 'src' }, { name: '.git' }]), 'project')
  assert.equal(kindFromEntries(['package.json']), 'project')
  assert.equal(kindFromEntries([{ name: 'src' }]), 'unknown')
  assert.equal(kindFromEntries(), 'unknown')
})

test('frecency 打分：近因压过历史热度（M5）', () => {
  const now = 1_800_000_000_000
  const oldHot = { hits: 100, lastSeen: now - 60 * DAY }
  const newCool = { hits: 5, lastSeen: now }
  assert.ok(scoreOf(newCool, now) > scoreOf(oldHot, now), '今天 5 次该压过 60 天前的 100 次')
  assert.equal(scoreOf({ hits: 10, lastSeen: now }, now), 10)
})

test('声明层归一：相对 root、越界丢弃、别名去重', () => {
  const root = path.join('mnt', 'srv')
  const { dirs, warnings } = normalizeDirs([
    { path: 'projects/alpha', alias: 'Alpha', kind: 'workspace', note: '甲项目' },
    { path: 'projects/beta' },
    { path: '/etc/passwd' },
    { path: '' },
    { path: 'projects/gamma', alias: 'alpha' },
  ], { root })
  assert.deepEqual(dirs.map((d) => d.alias), ['alpha', 'beta'])
  assert.equal(dirs[0].path, path.resolve(root, 'projects/alpha'))
  assert.equal(dirs[0].rel, path.join('projects', 'alpha'))
  assert.equal(dirs[0].kind, 'workspace')
  assert.equal(dirs[0].pinned, true)
  assert.equal(dirs[1].alias, 'beta', '空别名取 basename')
  assert.ok(warnings.some((w) => /越界/.test(w)))
  assert.ok(warnings.some((w) => /path 为空/.test(w)))
  assert.ok(warnings.some((w) => /重复/.test(w)))
})

test('设备自报文件：json/txt/dirs.d 合并，坏文件只告警不致命（M16）', () => {
  const root = '/host'
  const fsMod = fakeFs({
    [path.join(root, '.fishnet', 'dirs.txt')]: '# 一行一个\nyuyu=projects/yuyu-mobile\npanel\n',
    [path.join(root, '.fishnet', 'dirs.d', 'more.json')]: JSON.stringify({ dirs: [{ path: 'srv/other', alias: 'other', scope: 'rw' }] }),
    [path.join(root, '.fishnet', 'dirs.d', 'broken.json')]: '{ this is not json',
  }, [path.join(root, '.fishnet', 'dirs.d')])
  const { dirs, warnings } = readSelfDeclaredDirs(root, { fsMod })
  const byAlias = Object.fromEntries(dirs.map((d) => [d.alias, d]))
  assert.equal(byAlias.yuyu.path, path.resolve(root, 'projects/yuyu-mobile'))
  assert.equal(byAlias.other.scope, 'rw')
  assert.ok(warnings.some((w) => /broken.json/.test(w)), '坏文件必须降级为 warning')
  assert.ok(dirs.some((d) => d.alias === 'panel'), '裸路径行也认（别名取 basename）')
})

test('collectDeclaredDirs：config 优先于自报文件', () => {
  const root = '/h'
  const fsMod = fakeFs({ [path.join(root, '.fishnet', 'dirs.txt')]: 'dupe=from-file\n' })
  const { dirs } = collectDeclaredDirs({ dirs: [{ path: 'from-config', alias: 'dupe' }] }, { root, fsMod })
  const hit = dirs.find((d) => d.alias === 'dupe')
  assert.equal(hit.path, path.resolve(root, 'from-config'))
})

test('对外清单：默认不外泄绝对路径（M20），只给 alias/kind/rel', () => {
  const dirs = normalizeDirs([{ path: 'projects/a', alias: 'a', note: 'n' }], { root: '/h' }).dirs
  const hidden = dirsManifest(dirs, { exposePath: false, root: '/h', osName: 'linux' })
  assert.equal(hidden.dirs[0].path, undefined)
  assert.equal(hidden.dirs[0].rel, path.join('projects', 'a'))
  assert.equal(hidden.root, '/h')
  assert.equal(hidden.os, 'linux')
  const shown = dirsManifest(dirs, { exposePath: true })
  assert.equal(shown.dirs[0].path, path.resolve('/h', 'projects/a'))
})

test('服务端别名展开：~a/rest、@latest、未命中给别名候选、非别名透传', () => {
  const dirs = [
    { alias: 'alpha', path: '/h/projects/alpha', kind: 'project', scope: 'ro' },
    { alias: 'beta', path: '/srv/beta', kind: 'workspace', scope: 'rw' },
    { alias: 'cage', path: '/h/cage', kind: 'tmp', confine: true },
  ]
  assert.equal(expandAlias(dirs, '~alpha/src/app.py', { root: '/h' }).value, '/h/projects/alpha/src/app.py')
  assert.equal(expandAlias(dirs, '@beta', { root: '/h' }).value, '/srv/beta')
  assert.ok(expandAlias(dirs, '@latest', { root: '/h' }).expanded, '空台账外时 @latest 取热度最高')
  const miss = expandAlias(dirs, '@zzz/x')
  assert.equal(miss.ok, false)
  assert.deepEqual(miss.candidates.map((c) => c.alias), ['alpha', 'beta', 'cage'])
  assert.ok(!JSON.stringify(miss).includes('/srv/beta'), '候选不得泄露绝对路径')
  assert.equal(expandAlias(dirs, 'plain/rel').value, 'plain/rel')
  assert.equal(expandAlias(dirs, '').value, '')
  const passthru = expandAlias(dirs, '../etc/passwd')
  assert.equal(passthru.expanded, false, '相对上跳不是别名，原样交给 resolveInRoot 判越界')
  assert.equal(passthru.value, '../etc/passwd')
  assert.match(expandAlias([dirs[2]], '@cage/../../etc', { root: '/h' }).reason || '', /confine/)
})

test('学习层：只收已配对 peer，噪音与抑制路径不记，重复调用累加热度', () => {
  const file = '/st/peer-dirs.json'
  let clock = 1_800_000_000_000
  const fsMod = fakeFs({})
  const L = createLedger({
    file, fsMod, enabled: 'on', now: () => clock,
    trusted: () => [{ id: 'p1' }, { id: 'p2' }],
  })
  assert.equal(L.record('lobby-temp', { path: '/opt/x', source: 'exec' }), null, '未配对（含临时大厅）不写盘')
  const first = L.record('p1', { path: '/opt/dfy/fisoul', source: 'exec', root: '/' })
  assert.equal(first.alias, 'fisoul')
  assert.equal(first.hits, 1)
  assert.equal(first.pinned, false)
  assert.equal(first.kind, 'unknown')
  const again = L.record('p1', { path: '/opt/dfy/fisoul', source: 'list', entries: [{ name: '.git' }], root: '/' })
  assert.equal(again.hits, 2, '同路径合并而不是新增条目')
  assert.equal(again.kind, 'project', 'marker 命中把 unknown 升为 project')
  assert.deepEqual(again.source, ['exec', 'list'])
  assert.equal(L.record('p1', { path: '/opt/dfy/fisoul/node_modules', source: 'list', root: '/' }).skipped, true)
  assert.equal(L.list('p1').dirs.length, 1, '噪音目录没进台账')
  const clash = L.record('p1', { path: '/srv/fisoul', source: 'exec', root: '/' })
  assert.notEqual(clash.alias, 'fisoul', '别名撞车要自动改名保留两条身份')
  assert.ok(fsMod.existsSync(file), '要落盘')
  const saved = JSON.parse(fsMod.readFileSync(file, 'utf8'))
  assert.equal(saved.peers.p1.dirs.length, 2)
  assert.equal(saved.peers.p1.root, '/')
})

test('台账解析：命中展开、未命中给候选；forget 后进抑制表', () => {
  const fsMod = fakeFs({})
  const L = createLedger({ file: '/s/x.json', fsMod, enabled: 'on', trusted: () => [{ id: 'p1' }] })
  L.record('p1', { path: '/opt/a', source: 'exec', root: '/' })
  assert.equal(L.resolve('p1', '~a/x.js').value, '/opt/a/x.js')
  assert.equal(L.resolve('p1', '@latest').expanded, true)
  const miss = L.resolve('p1', '~nope')
  assert.equal(miss.ok, false)
  assert.ok(miss.candidates.some((c) => c.alias === 'a'))
  assert.equal(L.resolve('p1', 'relative/path').value, 'relative/path', '非别名不动')
  assert.equal(L.forget('p1', 'a').removed, 1)
  assert.equal(L.resolve('p1', '~a').ok, false)
  L.record('p1', { path: '/opt/a', source: 'exec', root: '/' })
  assert.equal(L.list('p1').dirs.find((d) => d.path === '/opt/a'), undefined, '被抑制的目录不再记回')
})

test('声明并入：意图字段以声明为准，观测只打标记（§5.2 三态）', () => {
  const fsMod = fakeFs({})
  const L = createLedger({ file: '/s/y.json', fsMod, enabled: 'on', trusted: () => [{ id: 'p1' }] })
  L.record('p1', { path: '/opt/dfy/panel', source: 'exec', root: '/' })
  L.remember('p1', { path: '/opt/dfy/panel', alias: 'panel', kind: 'workspace', note: '团子决策台' })
  const before = L.list('p1').dirs.find((d) => d.path === '/opt/dfy/panel')
  assert.equal(before.alias, 'panel')
  assert.equal(before.kind, 'workspace')
  assert.equal(before.pinned, true)
  const r = L.mergeDeclared('p1', {
    root: '/opt', os: 'linux',
    dirs: [{ alias: 'panel', path: '/opt/dfy/panel', kind: 'release', scope: 'ro', exists: false, note: '对端说在别处' }],
  })
  assert.equal(r.added, 0, '同路径不新增条目')
  const after = L.list('p1').dirs.find((d) => d.path === '/opt/dfy/panel')
  assert.equal(after.kind, 'release', '意图字段声明覆盖')
  assert.equal(after.note, '对端说在别处')
  assert.equal(after.exists, false)
  assert.equal(after.state, 'stale', '声明说目录不存在 → 只打标记，不删条目')
  assert.ok(after.pinned, '声明条目永远 pinned')
  assert.ok(after.source.includes('declared'))
})

test('两段式失效：软 stale、硬 purge、pinned 全免；容量按热度淘汰（M6）', () => {
  const fsMod = fakeFs({})
  let clock = 1_800_000_000_000
  const L = createLedger({
    file: '/s/t.json', fsMod, enabled: 'on', now: () => clock,
    trusted: () => [{ id: 'p1' }], expireMs: 7 * DAY, purgeMs: 30 * DAY, gcMs: 1000, maxPerPeer: 3,
  })
  L.record('p1', { path: '/a/one', source: 'exec', root: '/' })
  L.record('p1', { path: '/a/two', source: 'exec', root: '/' })
  L.remember('p1', { path: '/a/pin', alias: 'pin' })
  clock += 10 * DAY
  L.gc()
  const stale = L.list('p1').dirs
  assert.equal(stale.find((d) => d.alias === 'pin').state, 'ok', 'pinned 不失效')
  assert.equal(stale.find((d) => d.alias === 'one').state, 'stale')
  clock += 25 * DAY
  L.gc()
  const after = L.list('p1').dirs.map((d) => d.alias)
  assert.ok(!after.includes('one'), '超 purge 窗口的删除')
  assert.ok(after.includes('pin'), 'pinned 永不删')
  // 容量上限：塞满后按 score 淘汰最低的未 pinned 条目
  for (const p of ['/a/b1', '/a/b2', '/a/b3', '/a/b4']) L.record('p1', { path: p, source: 'exec', root: '/' })
  assert.ok(L.list('p1').dirs.length <= 3, `容量上限生效：${L.list('p1').dirs.length}`)
})

test('learn-ram 不落盘、off 全关', () => {
  const fsMod = fakeFs({})
  const ram = createLedger({ file: '/s/ram.json', fsMod, enabled: 'learn-ram', trusted: () => [{ id: 'p1' }] })
  ram.record('p1', { path: '/x/one', source: 'exec', root: '/' })
  assert.equal(ram.list('p1').dirs.length, 1)
  assert.equal(fsMod.existsSync('/s/ram.json'), false, 'learn-ram 只留内存')
  const off = createLedger({ file: '/s/off.json', fsMod, enabled: 'off', trusted: () => [{ id: 'p1' }] })
  assert.equal(off.record('p1', { path: '/x/two', source: 'exec', root: '/' }), null)
  assert.equal(off.list('p1').dirs.length, 0)
  assert.equal(off.resolve('p1', '~anything').expanded, false, 'off 时别名原样透传')
})

test('损坏的落盘文件不炸启动，reset 清空', () => {
  const fsMod = fakeFs({ '/s/bad.json': '{ not json' })
  const L = createLedger({ file: '/s/bad.json', fsMod, enabled: 'on', trusted: () => [{ id: 'p1' }] })
  assert.equal(L.list('p1').dirs.length, 0)
  L.record('p1', { path: '/ok/one', source: 'exec', root: '/' })
  assert.equal(L.list('p1').dirs.length, 1)
  L.reset('p1')
  assert.equal(L.list('p1').dirs.length, 0)
})

test('renderDirsText：pinned 置顶、stale 带旗标、空台账给可执行提示', () => {
  const text = renderDirsText({
    peers: [{
      name: 'srv', id: 'p1', root: '/', os: 'linux',
      dirs: [
        { alias: 'pin', path: '/a/pin', kind: 'project', hits: 3, score: 9, state: 'ok', pinned: true, scope: 'rw', lastSeen: Date.now(), note: '主仓' },
        { alias: 'gone', path: '/a/gone', kind: 'tmp', hits: 1, score: 0.1, state: 'stale', pinned: false, scope: 'ro', lastSeen: Date.now() },
      ],
    }],
  })
  assert.match(text, /~pin\s+\/a\/pin/)
  assert.match(text, /ro/, '只读条目要标出来')
  assert.match(text, /备注：主仓/)
  assert.match(text, /stale/)
  const empty = renderDirsText({ peers: [{ name: 'x', id: 'p9', dirs: [] }] })
  assert.match(empty, /台账为空/)
})
