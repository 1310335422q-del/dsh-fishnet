import test from 'node:test'
import assert from 'node:assert/strict'
import { registerTools } from '../lib/tools.js'

test('fishnet_client_build tool delegates normalized options and returns both platform URLs', async () => {
  const tools = new Map()
  const received = []
  registerTools({ tools: { register: (tool) => tools.set(tool.name, tool) } }, {
    defineTool: (value) => value,
    textOut: {},
    config: {},
    id: 'server-id',
    selfInfo: () => ({ id: 'server-id', name: 'Server' }),
    registry: { get: () => null, list: () => [] },
    trust: { get: () => null, list: () => [] },
    ready: () => ({ ok: true }),
    createClientBuild: async (args) => {
      received.push(args)
      return {
        ok: true,
        buildId: 'build-1',
        flavor: args.flavor || 'dsh',
        role: args.role || 'operator',
        profile: args.profile || 'web',
        packageVersion: '0.23.0',
        packageSize: 123,
        expiresAt: 1_800_000_000_000,
        oneTime: true,
        downloads: { linux: 'http://server/fishnet/bootstrap/download/build-1/linux', windows: 'http://server/fishnet/bootstrap/download/build-1/windows' },
      }
    },
  })
  const tool = tools.get('fishnet_client_build')
  assert.ok(tool)
  const result = await tool.execute({ flavor: 'standalone', role: 'operator', minutes: 25, host: 'server', baseUrl: 'https://fishnet.example.com' })
  assert.equal(received.length, 1)
  assert.equal(received[0].flavor, 'standalone')
  assert.equal(received[0].minutes, 25)
  assert.equal(received[0].baseUrl, 'https://fishnet.example.com')
  assert.match(result.text, /Linux\/macOS: http:\/\/server/)
  assert.match(result.text, /Windows: http:\/\/server/)
  assert.match(result.text, /只下载并运行一个平台版本/)
})
