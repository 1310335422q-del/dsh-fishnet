import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { normalizeShares, sharesManifest, matchShare } from '../lib/shares.js'
import { Config } from '../lib/config.js'

// 可控假 fs：仅 existingDirs 里的路径算存在的目录
function fakeFs(existingDirs = []) {
  return {
    existsSync: (p) => existingDirs.includes(p),
    statSync: (p) => ({ isDirectory: () => existingDirs.includes(p) }),
  }
}

test('空声明=零行为，manifest 返回 []', async () => {
  const { shares, warnings } = await normalizeShares([], { fs: fakeFs() })
  assert.equal(shares.length, 0)
  assert.deepEqual(warnings, [])
  assert.deepEqual(sharesManifest(shares), [])
})

test('配置默认值为空数组（不声明=和旧版完全一致）', () => {
  const parsed = Config({})
  assert.deepEqual(parsed.shares, [])
})

test('相对路径归一为绝对路径；空 path 项丢弃', async () => {
  const { shares } = await normalizeShares(
    [{ path: '  ' }, { path: 'data' }, { path: 'docs', name: '文档' }],
    { fs: fakeFs([]) },
  )
  assert.equal(shares.length, 2)
  for (const s of shares) assert.ok(path.isAbsolute(s.path))
})

test('越界项丢弃并记 warnings', async () => {
  const { shares, warnings } = await normalizeShares(
    [{ path: 'ok' }, { path: '../escape' }, { path: '/etc' }],
    { root: '/srv/root', fs: fakeFs([]) },
  )
  assert.equal(shares.length, 1)
  assert.equal(shares[0].path, '/srv/root/ok')
  assert.equal(warnings.length, 2)
})

test('root 为空（全盘语义）时全部保留', async () => {
  const { shares, warnings } = await normalizeShares(
    [{ path: '/etc', name: '系统' }],
    { fs: fakeFs(['/etc']) },
  )
  assert.equal(shares.length, 1)
  assert.deepEqual(warnings, [])
  assert.equal(shares[0].exists, true)
})

test('name 缺省取 basename；read/write 默认 true/false', async () => {
  const { shares } = await normalizeShares(
    [{ path: '/srv/projects' }, { path: '/srv/tmp', read: false, write: true }],
    { fs: fakeFs([]) },
  )
  assert.equal(shares[0].name, 'projects')
  assert.equal(shares[0].read, true)
  assert.equal(shares[0].write, false)
  assert.equal(shares[1].read, false)
  assert.equal(shares[1].write, true)
})

test('目录不存在时保留 exists:false', async () => {
  const { shares } = await normalizeShares([{ path: '/srv/ghost' }], { fs: fakeFs([]) })
  assert.equal(shares.length, 1)
  assert.equal(shares[0].exists, false)
})

test('manifest 按 name 排序，只含白名单字段', async () => {
  const { shares } = await normalizeShares(
    [
      { path: '/a/zeta', name: 'zeta' },
      { path: '/a/alpha', name: 'alpha' },
    ],
    { fs: fakeFs([]) },
  )
  const manifest = sharesManifest(shares)
  assert.deepEqual(manifest.map((m) => m.name), ['alpha', 'zeta'])
  for (const m of manifest) assert.deepEqual(Object.keys(m).sort(), ['exists', 'name', 'path', 'read', 'write'])
})

test('matchShare：命中 read=true 的共享目录（含子路径与目录本身）', async () => {
  const shares = [{ path: '/srv/data', name: 'data', read: true }]
  assert.equal(matchShare(shares, '/srv/data').name, 'data')
  assert.equal(matchShare(shares, '/srv/data/sub/file.txt').name, 'data')
})

test('matchShare：/data 与 /database 边界不误配', async () => {
  const shares = [{ path: '/data', name: 'data', read: true }]
  assert.equal(matchShare(shares, '/database'), null)
  assert.equal(matchShare(shares, '/database/x'), null)
  assert.equal(matchShare(shares, '/data').name, 'data')
  assert.equal(matchShare(shares, '/data/x/y').name, 'data')
})

test('matchShare：read=false 不命中；空数组与空路径返回 null', async () => {
  const shares = [{ path: '/data', name: 'data', read: false }]
  assert.equal(matchShare(shares, '/data/x'), null)
  assert.equal(matchShare([], '/data/x'), null)
  assert.equal(matchShare(shares, ''), null)
})
