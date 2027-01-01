// 单向同步 direction 扩展测试台（room/cs1hb · t2yubb）
// 按 dsh-3「单向同步测试用例全集」12 组用例实现。
// 约定：node:test + assert/strict；假 peerRequest 把对端请求路由到内存实现的第二根
// 目录（复用 createWsSync 的 manifest/remove + file/put/get 契约）；本地/远端各用
// mkdtempSync tmpdir 根；全程回环，不碰真实设备、不探网络。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createWsSync } from '../lib/ws-sync.js'

const sha = (buf) => createHash('sha256').update(buf).digest('hex')
const shaFile = (p) => sha(fs.readFileSync(p))

const mkRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fishnet-sync-'))

/** 递归文件快照：path -> sha256:mtimeMs（用于 dry 幂等 / 失败路径零变化断言）。 */
function snap(root) {
  const out = {}
  const rec = (dir, rel = '') => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name
      const fp = path.join(dir, e.name)
      if (e.isDirectory()) rec(fp, r)
      else out[r] = `${shaFile(fp)}:${Math.round(fs.statSync(fp).mtimeMs)}`
    }
  }
  rec(root)
  return out
}

const put = (root, rel, content, mtimeMs = null) => {
  const fp = path.join(root, rel)
  fs.mkdirSync(path.dirname(fp), { recursive: true })
  fs.writeFileSync(fp, content)
  if (mtimeMs != null) fs.utimesSync(fp, new Date(mtimeMs), new Date(mtimeMs))
}

/** 假 peerRequest：把 /fishnet/ws/manifest、file/put、file/get、ws/remove 路由到远端根目录。 */
function makeFakePeer(remoteRoot, remote, log) {
  return async (peer, url, body, timeoutMs, method = 'GET') => {
    try {
      if (url.startsWith('/fishnet/ws/manifest?')) {
        const u = new URL(`http://x${url}`)
        // 照 index.js 服务端契约：skipDirs 由查询串逗号解析透传给对端 manifest
        const out = await remote.manifest(u.searchParams.get('path') || '', {
          maxFiles: Number(u.searchParams.get('maxFiles')) || 20000,
          skipDirs: String(u.searchParams.get('skipDirs') || '').split(',').filter(Boolean),
        })
        return { status: 200, text: JSON.stringify(out), json: out }
      }
      if (url === '/fishnet/file/put') {
        const buf = Buffer.from(String(body.base64 || ''), 'base64')
        log.push({ kind: 'put', path: body.path, final: !!body.final, bytes: buf.length })
        if (body.final) {
          const target = path.join(remoteRoot, body.path)
          fs.mkdirSync(path.dirname(target), { recursive: true })
          fs.writeFileSync(target, buf)
          if (body.sha256 && body.sha256 !== sha(buf)) return { status: 400, text: 'sha mismatch', json: null }
        }
        return { status: 200, json: { ok: true }, text: '' }
      }
      if (url.startsWith('/fishnet/file/get?')) {
        const u = new URL(`http://x${url}`)
        const p = u.searchParams.get('path')
        const offset = Number(u.searchParams.get('offset') || 0)
        const len = Number(u.searchParams.get('len') || 0)
        log.push({ kind: 'get', path: p, offset, len })
        const target = path.join(remoteRoot, p)
        const size = fs.statSync(target).size
        const take = Math.max(0, Math.min(len, size - offset))
        const buf = Buffer.alloc(take)
        const fh = fs.openSync(target, 'r')
        fs.readSync(fh, buf, 0, take, offset)
        fs.closeSync(fh)
        return { status: 200, json: { base64: buf.toString('base64') }, text: '' }
      }
      if (url === '/fishnet/ws/remove') {
        log.push({ kind: 'remove', path: body.path })
        fs.unlinkSync(path.join(remoteRoot, body.path))
        return { status: 200, json: { ok: true }, text: '' }
      }
      return { status: 404, text: `no route: ${url}`, json: null }
    } catch (err) {
      return { status: err.status || 500, text: String(err?.message || err), json: null }
    }
  }
}

function makeBench({ remoteFiles = {} } = {}) {
  const localRoot = mkRoot()
  const remoteRoot = mkRoot()
  for (const [rel, content] of Object.entries(remoteFiles)) put(remoteRoot, rel, content)
  const log = []
  const remote = createWsSync({ root: remoteRoot, peerRequest: async () => { throw new Error('远端不得外呼') } })
  const peerRequest = makeFakePeer(remoteRoot, remote, log)
  const wsSync = createWsSync({ root: localRoot, peerRequest })
  const run = (opts) => wsSync.runSync({ peer: 'p1', ...opts })
  return { localRoot, remoteRoot, log, run, remoteManifest: (dir = '') => remote.manifest(dir) }
}

const ioCount = (log) => log.filter((e) => e.kind === 'put' || e.kind === 'get').length

// ---- 一、pull 方向（本地 ← 远端） ----

test('1. pull 只补缺失：远端文件落到本地，计数与字节正确', async () => {
  const b = makeBench({ remoteFiles: { 'a.txt': 'hello', 'dir/b.txt': 'world!' } })
  const r = await b.run({ localRoot: b.localRoot, direction: 'pull' })
  assert.equal(r.down, 2)
  assert.equal(r.up, 0)
  assert.equal(r.skip, 0)
  assert.equal(r.conflict, 0)
  assert.equal(r.del, 0)
  assert.equal(r.bytesDown, 5 + 6)
  assert.equal(r.bytesUp, 0)
  assert.equal(fs.readFileSync(path.join(b.localRoot, 'a.txt'), 'utf8'), 'hello')
  assert.equal(fs.readFileSync(path.join(b.localRoot, 'dir/b.txt'), 'utf8'), 'world!')
})

test('2. pull 同内容跳过：本地文件 mtime 未被触碰，无 conflict 备份', async () => {
  const b = makeBench({ remoteFiles: { 'a.txt': 'same' } })
  put(b.localRoot, 'a.txt', 'same', 1600000000000)
  const r = await b.run({ localRoot: b.localRoot, direction: 'pull' })
  assert.equal(r.skip, 1)
  assert.equal(r.down, 0)
  assert.equal(r.up, 0)
  assert.equal(r.conflict, 0)
  assert.equal(Math.round(fs.statSync(path.join(b.localRoot, 'a.txt')).mtimeMs), 1600000000000)
  // sha 一致（mtime 两端天然不同，不进比较）
  assert.deepEqual(Object.values(snap(b.localRoot)).map((v) => v.split(':')[0]), Object.values(snap(b.remoteRoot)).map((v) => v.split(':')[0]))
})

test('3. pull 冲突跳过（核心新语义）：双方内容都不变，不落 .conflict-* 备份', async () => {
  const b = makeBench({ remoteFiles: { 'a.txt': 'remote-content' } })
  put(b.localRoot, 'a.txt', 'local-content', 1600000000000)
  const r = await b.run({ localRoot: b.localRoot, direction: 'pull' })
  assert.equal(r.conflict, 1)
  assert.equal(r.down, 0)
  assert.equal(r.up, 0)
  assert.equal(fs.readFileSync(path.join(b.localRoot, 'a.txt'), 'utf8'), 'local-content')
  assert.equal(fs.readFileSync(path.join(b.remoteRoot, 'a.txt'), 'utf8'), 'remote-content')
  for (const root of [b.localRoot, b.remoteRoot]) {
    for (const name of fs.readdirSync(root, { recursive: true })) {
      assert.ok(!String(name).includes('.conflict-'), `不允许冲突备份: ${name}`)
    }
  }
  assert.equal(ioCount(b.log), 0, '冲突跳过路径不应传任何字节')
})

test('4. pull 本地独有文件不动：不上传、不删除、计入方向外', async () => {
  const b = makeBench({ remoteFiles: { 'a.txt': 'r' } })
  put(b.localRoot, 'c.txt', 'local-only')
  const r = await b.run({ localRoot: b.localRoot, direction: 'pull' })
  assert.equal(r.up, 0)
  assert.equal(r.del, 0)
  assert.equal(r.outDir, 1)
  assert.equal(fs.readFileSync(path.join(b.localRoot, 'c.txt'), 'utf8'), 'local-only')
  const rm = await b.remoteManifest()
  assert.ok(!rm.files.some((f) => f.path === 'c.txt'), 'c.txt 不应被推到远端')
})

test('5. pull 嵌套目录补缺失：自动建多级目录后写入', async () => {
  const b = makeBench({ remoteFiles: { 'deep/nested/d.txt': 'deep-data' } })
  const r = await b.run({ localRoot: b.localRoot, direction: 'pull' })
  assert.equal(r.down, 1)
  assert.equal(fs.readFileSync(path.join(b.localRoot, 'deep/nested/d.txt'), 'utf8'), 'deep-data')
})

// ---- 二、push 方向（本地 → 远端），镜像 1-4 ----

test('6. push 镜像：缺失推送 / 同 sha 跳过 / 冲突跳过且远端不变 / 远端独有保留', async () => {
  // 6a 缺失推送
  const a = makeBench({})
  put(a.localRoot, 'a.txt', 'pushed', 1600000000000)
  put(a.localRoot, 'dir/b.txt', 'b-data', 1600000000000)
  const ra = await a.run({ localRoot: a.localRoot, direction: 'push' })
  assert.equal(ra.up, 2)
  assert.equal(ra.down, 0)
  assert.equal(ra.bytesUp, 6 + 6)
  assert.equal(fs.readFileSync(path.join(a.remoteRoot, 'a.txt'), 'utf8'), 'pushed')
  assert.equal(fs.readFileSync(path.join(a.remoteRoot, 'dir/b.txt'), 'utf8'), 'b-data')

  // 6b 同 sha 跳过
  const c = makeBench({ remoteFiles: { 'x.txt': 'same' } })
  put(c.localRoot, 'x.txt', 'same', 1700000000000)
  const remoteMtimeBefore = fs.statSync(path.join(c.remoteRoot, 'x.txt')).mtimeMs
  const rc = await c.run({ localRoot: c.localRoot, direction: 'push' })
  assert.equal(rc.skip, 1)
  assert.equal(rc.up, 0)
  assert.equal(Math.round(fs.statSync(path.join(c.remoteRoot, 'x.txt')).mtimeMs), Math.round(remoteMtimeBefore), '同 sha 跳过时远端文件未被触碰')

  // 6c 冲突跳过且远端内容不变
  const d = makeBench({ remoteFiles: { 'x.txt': 'remote-kept' } })
  put(d.localRoot, 'x.txt', 'local-pushed', 1600000000000)
  const rd = await d.run({ localRoot: d.localRoot, direction: 'push' })
  assert.equal(rd.conflict, 1)
  assert.equal(rd.up, 0)
  assert.equal(rd.down, 0)
  assert.equal(fs.readFileSync(path.join(d.remoteRoot, 'x.txt'), 'utf8'), 'remote-kept')
  assert.equal(fs.readFileSync(path.join(d.localRoot, 'x.txt'), 'utf8'), 'local-pushed')
  for (const name of fs.readdirSync(d.remoteRoot, { recursive: true })) {
    assert.ok(!String(name).includes('.conflict-'), `push 冲突不落备份: ${name}`)
  }

  // 6d 远端独有文件保留且不被拉下来
  const e = makeBench({ remoteFiles: { 'only-remote.txt': 'stays' } })
  put(e.localRoot, 'only-local.txt', 'mine')
  const re = await e.run({ localRoot: e.localRoot, direction: 'push' })
  assert.equal(re.down, 0)
  assert.equal(re.del, 0)
  assert.equal(re.outDir, 1)
  assert.equal(fs.readFileSync(path.join(e.remoteRoot, 'only-remote.txt'), 'utf8'), 'stays')
  assert.ok(!fs.existsSync(path.join(e.localRoot, 'only-remote.txt')))
})

// ---- 三、both 回归（防改坏旧语义） ----

test('7. both 回归：mtime 新者覆盖 + 旧者留 .conflict-<side>-<ts> 备份；deleteMissing 仅 both 可用', async () => {
  // 7a 远端新 → 覆盖本地，本地留 .conflict-local-<ts>
  const b = makeBench({ remoteFiles: { 'a.txt': 'remote-newer' } })
  put(b.localRoot, 'a.txt', 'local-older', Date.now() - 60000)
  const r = await b.run({ localRoot: b.localRoot }) // direction 缺省 = both
  assert.equal(r.direction, 'both')
  assert.equal(r.conflict, 1)
  assert.equal(r.down, 1)
  assert.equal(fs.readFileSync(path.join(b.localRoot, 'a.txt'), 'utf8'), 'remote-newer')
  const baks = fs.readdirSync(b.localRoot).filter((n) => n.startsWith('a.txt.conflict-local-'))
  assert.equal(baks.length, 1, `应有本地旧内容备份: ${baks}`)
  assert.equal(fs.readFileSync(path.join(b.localRoot, baks[0]), 'utf8'), 'local-older')

  // 7b 本地新 → 覆盖远端，远端留 .conflict-remote-<ts>
  const c = makeBench({ remoteFiles: { 'a.txt': 'remote-older' } })
  put(c.remoteRoot, 'a.txt', 'remote-older', Date.now() - 60000)
  put(c.localRoot, 'a.txt', 'local-newer', Date.now())
  const r2 = await c.run({ localRoot: c.localRoot })
  assert.equal(r2.up, 1)
  assert.equal(fs.readFileSync(path.join(c.remoteRoot, 'a.txt'), 'utf8'), 'local-newer')
  // 原版语义：localNewer 分支把远端旧内容备份到本地 .conflict-remote-<ts>
  const rbaks = fs.readdirSync(c.localRoot).filter((n) => n.startsWith('a.txt.conflict-remote-'))
  assert.equal(rbaks.length, 1)
  assert.equal(fs.readFileSync(path.join(c.localRoot, rbaks[0]), 'utf8'), 'remote-older')

  // 7c deleteMissing=true 仅 both：远端独有文件被逐个删除
  const d = makeBench({ remoteFiles: { 'gone.txt': 'bye', 'keep.txt': 'both sides' } })
  put(d.localRoot, 'keep.txt', 'both sides')
  const r3 = await d.run({ localRoot: d.localRoot, deleteMissing: true })
  assert.equal(r3.del, 1)
  assert.ok(!fs.existsSync(path.join(d.remoteRoot, 'gone.txt')))
  assert.ok(fs.existsSync(path.join(d.remoteRoot, 'keep.txt')))
})

// ---- 四、deleteMissing 拒绝（核心新语义） ----

test('8. 单向 + deleteMissing 同步抛错，发生在任何字节传输之前', async () => {
  for (const direction of ['pull', 'push']) {
    const b = makeBench({ remoteFiles: { 'a.txt': 'r', 'b.txt': 'r2' } })
    put(b.localRoot, 'c.txt', 'l')
    const beforeLocal = snap(b.localRoot)
    const beforeRemote = snap(b.remoteRoot)
    await assert.rejects(
      () => b.run({ localRoot: b.localRoot, direction, deleteMissing: true }),
      (err) => {
        assert.match(String(err?.message || err), /单向同步（push\/pull）不支持 deleteMissing/)
        return true
      },
    )
    assert.equal(ioCount(b.log), 0, `${direction}: 拒绝发生在任何 put/get 之前`)
    assert.deepEqual(snap(b.localRoot), beforeLocal)
    assert.deepEqual(snap(b.remoteRoot), beforeRemote)
  }
})

// ---- 五、dry 预览 ----

test('9. dry 预览：计划计数与实跑一致，dry 本身零副作用且幂等', async () => {
  const b = makeBench({ remoteFiles: { 'a.txt': 'dry-target', 'dir/n.txt': 'nested', 'clash.txt': 'remote-clash' } })
  put(b.localRoot, 'same.txt', 'identical', 1600000000000)
  put(b.remoteRoot, 'same.txt', 'identical', 1600000000000)
  put(b.localRoot, 'clash.txt', 'local-clash', 1600000000000)

  const beforeLocal = snap(b.localRoot)
  const beforeRemote = snap(b.remoteRoot)
  const d1 = await b.run({ localRoot: b.localRoot, direction: 'pull', dry: true })
  assert.equal(d1.dry, true)
  assert.equal(d1.down, 2)          // a.txt + dir/n.txt
  assert.equal(d1.skip, 1)          // same.txt
  assert.equal(d1.conflict, 1)      // clash.txt
  assert.equal(d1.up, 0)
  assert.equal(d1.del, 0)
  assert.ok(Array.isArray(d1.plans) && d1.plans.length >= 4, 'dry 返回逐文件计划')
  const planByPath = new Map(d1.plans.map((p) => [p.path, p.action]))
  assert.equal(planByPath.get('a.txt'), 'down')
  assert.equal(planByPath.get('dir/n.txt'), 'down')
  assert.equal(planByPath.get('same.txt'), 'skip')
  assert.equal(planByPath.get('clash.txt'), 'conflict-skipped')
  assert.equal(ioCount(b.log), 0, 'dry 不传任何字节')

  // 幂等：再 dry 一次结果一致，且树快照仍零差异
  const d2 = await b.run({ localRoot: b.localRoot, direction: 'pull', dry: true })
  assert.equal(d2.down, d1.down)
  assert.equal(d2.skip, d1.skip)
  assert.equal(d2.conflict, d1.conflict)
  assert.deepEqual(snap(b.localRoot), beforeLocal, 'dry 后本地树零变化')
  assert.deepEqual(snap(b.remoteRoot), beforeRemote, 'dry 后远端树零变化')

  // 实跑计数与 dry 计划一致
  const r = await b.run({ localRoot: b.localRoot, direction: 'pull' })
  assert.equal(r.down, d1.down)
  assert.equal(r.skip, d1.skip)
  assert.equal(r.conflict, d1.conflict)
  assert.equal(fs.readFileSync(path.join(b.localRoot, 'a.txt'), 'utf8'), 'dry-target')
  // 冲突跳过：clash.txt 本地内容保持
  assert.equal(fs.readFileSync(path.join(b.localRoot, 'clash.txt'), 'utf8'), 'local-clash')
})

// ---- 六、过滤与边界 ----

test('10. skipDirs 与 IGNORED 在单向/双向一致；额外 skipDirs 逗号解析生效', async () => {
  const b = makeBench({
    remoteFiles: {
      'node_modules/pkg/i.js': 'x',
      '.git/config': 'x',
      'dist/out.js': 'x',
      'secret/key.txt': 'hidden',
      'keep/me.txt': 'wanted',
      'a.txt.conflict-remote-123': 'stale-bak',
      'partial.txt.part': 'part',
      'temp~': 'tilde',
      '.sync-state.json': 'state',
    },
  })
  // 注意：字符串拆分是 tools 层职责（split(',').filter(Boolean)），runSync API 层收数组
  const r = await b.run({ localRoot: b.localRoot, direction: 'pull', skipDirs: ['secret'] })
  assert.equal(r.down, 1) // 只有 keep/me.txt
  assert.ok(fs.existsSync(path.join(b.localRoot, 'keep/me.txt')))
  for (const gone of ['node_modules', 'dist', 'secret', '.git']) {
    assert.ok(!fs.existsSync(path.join(b.localRoot, gone)), `${gone} 不应被同步`)
  }
  assert.ok(!fs.existsSync(path.join(b.localRoot, 'a.txt.conflict-remote-123')))
  assert.ok(!fs.existsSync(path.join(b.localRoot, 'partial.txt.part')))
  assert.ok(!fs.existsSync(path.join(b.localRoot, 'temp~')))
  assert.ok(!fs.existsSync(path.join(b.localRoot, '.sync-state.json')))
})

test('11. 远端目录不存在 → 抛「远端清单失败」且本地树零变化；localRoot 不存在 → fail-fast 且不发任何请求', async () => {
  const b = makeBench({})
  put(b.localRoot, 'local.txt', 'untouched')
  const beforeLocal = snap(b.localRoot)
  await assert.rejects(
    () => b.run({ localRoot: b.localRoot, remoteDir: 'no-such-dir', direction: 'pull' }),
    (err) => {
      assert.match(String(err?.message || err), /远端清单失败/)
      return true
    },
  )
  assert.deepEqual(snap(b.localRoot), beforeLocal)

  const c = makeBench({ remoteFiles: { 'a.txt': 'r' } })
  await assert.rejects(
    () => c.run({ localRoot: path.join(c.localRoot, 'not-exist-sub'), direction: 'pull' }),
    (err) => {
      assert.match(String(err?.message || err), /本地目录不存在/)
      return true
    },
  )
  assert.equal(ioCount(c.log), 0, 'localRoot 缺失时 fail-fast，不发任何 peerRequest')
})

test('12. 工具层：lib/tools.js fishnet_ws_sync 新增 direction 枚举/校验/输出/audit；「工作区同步未启用」守卫不变', async () => {
  const toolsSrc = fs.readFileSync(new URL('../lib/tools.js', import.meta.url), 'utf8')
  const syncSrc = fs.readFileSync(new URL('../lib/ws-sync.js', import.meta.url), 'utf8')
  const idxSrc = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')

  // tools.js：schema 与守卫
  assert.match(toolsSrc, /direction:\s*\{\s*type:\s*'string'/, 'fishnet_ws_sync 新增 direction 参数')
  assert.match(toolsSrc, /enum:\s*\[\s*'both',\s*'push',\s*'pull'\s*\]/, 'direction 枚举声明齐全')
  assert.match(toolsSrc, /direction 非法/, 'execute 对非法 direction 报错')
  assert.match(toolsSrc, /工作区同步未启用（插件版本过旧）/, '「工作区同步未启用」守卫不变')
  assert.match(toolsSrc, /direction=\$\{r\.direction/, '输出文案含 direction')
  assert.match(toolsSrc, /冲突跳过 \$\{r\.conflict\} 个文件/, '输出文案含冲突跳过计数行')
  assert.match(toolsSrc, /direction,/, '透传 direction 给 runSync')
  assert.match(toolsSrc, /split\(','\)\.filter\(Boolean\)/, 'skipDirs 字符串拆分逻辑保留在 tools 层')

  // ws-sync.js：audit 记录含 direction
  assert.match(syncSrc, /op:\s*'ws-sync',\s*peer,\s*localRoot,\s*remoteDir,\s*dry,\s*direction/, 'audit.write 记录含 direction')
  // index.js：POST /fishnet/api/ws/sync 透传
  assert.match(idxSrc, /direction:\s*\[\s*'both',\s*'push',\s*'pull'\s*\]\.includes\(body\?\.direction\)/, '面板 POST 透传 direction')
})
