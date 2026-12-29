#!/usr/bin/env node
/**
 * fishnet-node —— npm bin 入口：无 DSH 环境直接起一个 fishnet 独立节点。
 *
 * 用法（在装了 dsh-fishnet 的机器上）：
 *   npx dsh-fishnet-node
 * 或全局安装后：
 *   dsh-fishnet-node
 *
 * 环境变量（可选）：
 *   DSH_HOME         状态目录根（默认 ~/.dsh）
 *   FISHNET_ROOT     允许远程读写的根目录（默认 ~）
 *   FISHNET_CTL_PORT 本机控制端口（默认 39799）
 */
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const pkg = require('../package.json')

console.log('==============================================')
console.log(` fishnet 独立节点 v${pkg.version} 启动中`)
console.log(' 配对/管理页: http://127.0.0.1:39700/ui')
console.log(' 用浏览器打开上面的地址，即可看待配对申请、')
console.log(' 点允许/拒绝，或创建邀请给别的设备扫码加入。')
console.log(' 按 Ctrl+C 可随时退出。')
console.log('==============================================')

// lib/daemon/main.js 是自启动模块：import 即拉起完整协议栈
await import(path.join(here, '..', 'lib', 'daemon', 'main.js'))
