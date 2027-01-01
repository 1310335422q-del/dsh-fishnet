#!/usr/bin/env node
/**
 * make-client-bootstrap.mjs —— 把一次性邀请清单生成为平台自包含入网脚本（M2）。
 *
 * 用法：
 *   node tools/make-client-bootstrap.mjs --manifest invite.json --out dist
 *   cat invite.json | node tools/make-client-bootstrap.mjs --out dist --target both
 *
 * 说明：
 *   - 清单（manifest）是服务器侧临时对象，内含一次性令牌：建议走 stdin，
 *     传文件时可用 --erase-manifest 让本工具读完即删，生成物不会回写清单；
 *   - --target both（默认）| linux | windows；
 *     输出 fishnet-join.sh / fishnet-<flavor>-windows.bat（双击即可运行）；
 *   - 两个脚本共享同一个一次性令牌：只能运行其中一个（UI 提示二选一）；
 *   - 令牌绝不进入 argv：不支持 --token 传参，概要输出也永不回显令牌。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildClientBootstrap,
  SHELL_FILE_NAME,
} from '../lib/client-bootstrap.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 同时支持 --key value 与 --key=value 两种写法。 */
function flag(args, name) {
  const i = args.indexOf(name)
  if (i >= 0) return args[i + 1]
  const eq = args.find((a) => a.startsWith(`${name}=`))
  return eq ? eq.slice(name.length + 1) : undefined
}

function die(msg) {
  console.error(`[失败] ${msg}`)
  process.exit(1)
}

async function main() {
  const args = process.argv.slice(2)
  // 令牌绝不走 argv：显式拒绝 --token 类参数，防止令牌进 shell history / ps 输出
  const badTokenArg = args.find((a) => /^--?token(=.*)?$/i.test(a) || /^-t$/i.test(a))
  if (badTokenArg) {
    die(`不支持 ${badTokenArg}：一次性令牌只能写在清单里（建议用 stdin 传入），绝不放进命令行`)
  }
  const manifestFile = flag(args, '--manifest')
  const outDir = flag(args, '--out') || 'dist'
  const target = flag(args, '--target') || 'both'
  const eraseManifest = args.includes('--erase-manifest')
  if (!['both', 'linux', 'windows'].includes(target)) {
    die(`--target 只支持 both/linux/windows（当前：${target}）`)
  }

  let raw = ''
  if (manifestFile && manifestFile !== '-') {
    try {
      raw = fs.readFileSync(manifestFile, 'utf8')
    } catch (err) {
      die(`读取清单失败：${err.message}`)
    }
  } else {
    raw = fs.readFileSync(0, 'utf8') // stdin
  }
  let manifest
  try {
    manifest = JSON.parse(raw)
  } catch (err) {
    die(`清单不是合法 JSON：${err.message}`)
  }

  let built
  try {
    built = buildClientBootstrap(manifest)
  } catch (err) {
    die(String(err?.message || err))
  }

  const absOut = path.isAbsolute(outDir) ? outDir : path.join(process.cwd(), outDir)
  fs.mkdirSync(absOut, { recursive: true })
  const written = []
  if (target === 'both' || target === 'linux') {
    const file = path.join(absOut, SHELL_FILE_NAME)
    fs.writeFileSync(file, built.linux, { mode: 0o755 })
    try { fs.chmodSync(file, 0o755) } catch { /* 尽力而为 */ }
    written.push(`${SHELL_FILE_NAME}（${built.meta.bytes.linux} 字节，可执行）`)
  }
  if (target === 'both' || target === 'windows') {
    const file = path.join(absOut, built.meta.files.windows)
    fs.writeFileSync(file, built.windows, { mode: 0o644 })
    written.push(`${built.meta.files.windows}（${built.meta.bytes.windows} 字节，Windows 双击运行）`)
  }

  const remainMin = Math.max(0, Math.round((Number(built.meta.expiresAt) - Date.now()) / 60000))
  console.log('==============================================')
  console.log(' fishnet 入网脚本已生成（含一次性令牌，请勿转发）')
  console.log(`   服务器：${built.meta.serverId}（网络 ${built.meta.serverNetworkId}，角色 ${built.meta.role}）`)
  console.log(`   形态：${built.meta.flavor === 'standalone' ? '独立节点（standalone）' : 'DSH 插件（profile ' + built.meta.profile + '）'}`)
  console.log(`   软件包：v${built.meta.packageVersion}（sha256 ${built.meta.packageSha256.slice(0, 12)}…）`)
  console.log(`   有效期：约 ${remainMin} 分钟`)
  console.log(`   输出：${written.join('；')}`)
  console.log('   ⚠ 两个脚本共享同一个一次性令牌，只能运行其中一个。')
  console.log('   ⚠ 清单是临时文件：请勿提交或留存；建议用 --erase-manifest 读完即删。')
  console.log('==============================================')
  if (eraseManifest && manifestFile && manifestFile !== '-') {
    try {
      fs.rmSync(manifestFile, { force: true })
      console.log(`已删除临时清单文件：${manifestFile}`)
    } catch (err) {
      console.error(`[警告] 删除临时清单失败：${err.message}`)
    }
  }
}

main().catch((err) => die(String(err?.message || err)))
