import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { roleAllows } from '../lib/security.js'
import { resolveInRoot } from '../lib/files.js'

test('network scopes narrow legacy role permissions', () => {
  assert.equal(roleAllows({ role: 'admin', scopes: ['job'] }, 'job'), true)
  assert.equal(roleAllows({ role: 'admin', scopes: ['job'] }, 'exec'), false)
  assert.equal(roleAllows({ role: 'operator', scopes: ['*'] }, 'file.read'), true)
  assert.equal(roleAllows({ role: 'operator' }, 'file.read'), true)
  assert.equal(roleAllows({ role: 'admin', scopes: [] }, 'exec'), false)
  assert.equal(roleAllows({ role: 'viewer', scopes: ['status'] }, 'exec'), false)
})

test('resolveInRoot 兼容 root="/"（路径分隔符结尾不重复拼接）', () => {
  // 回归：base='/' 时 base+path.sep 是 '//'，曾把一切相对路径误判为越界
  assert.equal(resolveInRoot('/', 'fishnet-releases/release.json'), '/fishnet-releases/release.json')
  assert.equal(resolveInRoot('/', ''), '/')
  // 常规目录行为不变：仍允许 root 本身与子路径
  assert.equal(resolveInRoot('/tmp/xx', 'a/b'), path.resolve('/tmp/xx/a/b'))
  assert.equal(resolveInRoot('/tmp/xx', '.'), path.resolve('/tmp/xx'))
  // 越界依旧拦截
  assert.throws(() => resolveInRoot('/tmp/xx', '../escape'), /outside root/)
  assert.throws(() => resolveInRoot('/tmp/xx', '/etc/passwd'), /outside root/)
})
