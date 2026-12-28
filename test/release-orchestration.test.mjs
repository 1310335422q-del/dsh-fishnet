import test from 'node:test'
import assert from 'node:assert/strict'
import { compareVersions } from '../lib/release.js'

test('release version comparison handles prerelease and stable versions', () => {
  assert.equal(compareVersions('0.15.0-rc.1', '0.16.3'), -1)
  assert.equal(compareVersions('0.16.3', '0.16.3'), 0)
  assert.equal(compareVersions('0.16.3', '0.16.3-rc.1'), 1)
  assert.equal(compareVersions('bad', '0.16.3'), null)
})
