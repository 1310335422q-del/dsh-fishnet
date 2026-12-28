import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

test('manual seed keeps the reachable tunnel port instead of hello advertised port', () => {
  const source = fs.readFileSync(path.join(process.cwd(), 'lib/index.js'), 'utf8')
  assert.match(source, /registry\.upsert\(\{ \.\.\.info, port, manual: true \}, host\)/)
  assert.doesNotMatch(source, /registry\.upsert\(\{ \.\.\.info, port: Number\(info\.port\) \|\| port, manual: true \}, host\)/)
})
