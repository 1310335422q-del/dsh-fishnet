#!/usr/bin/env node
/**
 * dsh-fishnet MCP server 的 stdio 入口。
 *
 * 用法（MCP 客户端配置里）：
 *   command: node /path/to/dsh-fishnet/bin/mcp-server.mjs
 *   env:     FISHNET_PORT（默认 39700）、FISHNET_HOST（默认 127.0.0.1）
 *
 * stdin/stdout 跑换行分隔的 JSON-RPC；stdout 只允许出现协议帧，
 * 任何日志（错误）都打到 stderr，避免污染客户端的解析。
 */
import { createMcpServer } from '../lib/mcp/server.mjs'

const logErr = (...a) => {
  try { console.error('[fishnet-mcp]', ...a) } catch { /* stderr 也坏了就算了 */ }
}

// 端口/主机：与 fishnet 服务的 loopback 面板端口一致
const port = Number(process.env.FISHNET_PORT || 39700)
const host = process.env.FISHNET_HOST || '127.0.0.1'
const apiBase = `http://${host}:${port}/fishnet/api`

const server = createMcpServer({
  apiBase,
  logger: { error: logErr },
})

// 优雅退出：MCP 客户端会通过关闭 stdin 或发信号结束我们
const shutdown = () => {
  try { process.exit(0) } catch { /* 已在退出 */ }
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
// 兜底：别让一个意外异常把 stdout 弄脏，也别让进程无声挂着
process.on('uncaughtException', (err) => {
  logErr('未捕获异常', err && err.stack ? err.stack : err)
})

server.run()
  .then(() => {
    // stdin 已结束；给最后一批 stdout 写入留一小段冲刷时间，再确保退出
    const t = setTimeout(shutdown, 250)
    if (typeof t.unref === 'function') t.unref()
  })
  .catch((err) => {
    logErr('MCP server 退出', err && err.stack ? err.stack : err)
    process.exit(1)
  })
