/**
 * 网络邻居 + 网络自检 UI 测试（0.21.0 人类视图）。
 *
 * lib/client.js 强耦合浏览器环境（window.__ModuleLoader__ + require('react')）：
 * 测试用最小 React stub（createElement 生成可遍历树，hooks 返回初始值）注入 factory，
 * 对导出的纯渲染/取数工具断言渲染树与请求参数；管理页 lib/ui.js 是 HTML 字符串，
 * 用源码字符串断言兜底。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// ---- 最小 React stub ----
function makeReactStub() {
  const R = {
    createElement: (type, props, ...kids) => ({ type, props: props || {}, children: kids }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (v) => ({ current: v }),
  }
  R.default = R
  return R
}

// ---- 树遍历工具 ----
const isNode = (n) => n && typeof n === 'object' && !Array.isArray(n)
function walk(node, fn) {
  if (node == null || typeof node === 'boolean') return
  if (Array.isArray(node)) return node.forEach((c) => walk(c, fn))
  fn(node)
  const kids = Array.isArray(node.children) ? node.children : node.children != null ? [node.children] : []
  for (const c of kids) walk(c, fn)
}
const textOf = (node) => {
  let out = ''
  walk(node, (n) => { if (typeof n === 'string' || typeof n === 'number') out += String(n) })
  return out
}
const all = (node, pred) => {
  const hits = []
  walk(node, (n) => { if (isNode(n) && pred(n)) hits.push(n) })
  return hits
}
const hasText = (node, s) => textOf(node).includes(s)

// ---- 加载 client.js factory（window stub + react stub）----
let clientMod = null
async function getClientMod() {
  if (clientMod) return clientMod
  globalThis.window = globalThis.window || {}
  const captured = []
  globalThis.window.__ModuleLoader__ = { load: (def) => captured.push(def) }
  await import('../lib/client.js')
  assert.ok(captured.length, 'client.js 未调用 __ModuleLoader__.load')
  clientMod = captured[captured.length - 1].factory((name) => (name === 'react' ? makeReactStub() : {}))
  return clientMod
}

// ============ fmtSize ============
test('fmtSize：B/KB/MB 分级与非法值', async () => {
  const m = await getClientMod()
  assert.equal(m.fmtSize(0), '0 B')
  assert.equal(m.fmtSize(1023), '1023 B')
  assert.equal(m.fmtSize(2048), '2.0 KB')
  assert.equal(m.fmtSize(3 * 1024 * 1024), '3.0 MB')
  assert.equal(m.fmtSize(-1), '–')
  assert.equal(m.fmtSize(undefined), '–')
})

// ============ nicsLine（总览网卡行，向前兼容）============
test('nicsLine：nics 字段缺失或为空整行不渲染', async () => {
  const m = await getClientMod()
  assert.equal(m.nicsLine(null), null)
  assert.equal(m.nicsLine({}), null)
  assert.equal(m.nicsLine({ online: 1, paired: 2 }), null)
  assert.equal(m.nicsLine({ nics: [] }), null)
  assert.equal(m.nicsLine({ nics: [{ name: 'lo', address: '' }] }), null)
})

test('nicsLine：有网卡时渲染「网卡：名称 地址」', async () => {
  const m = await getClientMod()
  const el = m.nicsLine({ nics: [{ name: 'eth0', address: '192.168.1.10', family: 'IPv4' }] })
  assert.ok(el, 'nics 存在时应渲染')
  assert.equal(textOf(el), '网卡：eth0 192.168.1.10')
})

// ============ peerRowsView（邻居行）============
test('peerRowsView：无 peers 显示空态文案', async () => {
  const m = await getClientMod()
  assert.ok(hasText(m.peerRowsView([], {}), m.NB_EMPTY_TEXT))
  assert.ok(hasText(m.peerRowsView(null, {}), m.NB_EMPTY_TEXT))
})

test('peerRowsView：peer 名 / 共享芯片 / 读写角标', async () => {
  const m = await getClientMod()
  const tree = m.peerRowsView([
    { id: 'p1', name: '书房主机', online: true, shares: [{ name: '工作区', path: '/home/u/ws', read: true, write: false, exists: true }] },
  ], {})
  assert.ok(hasText(tree, '书房主机'))
  const chips = all(tree, (n) => (n.props.className || '').includes('fn-nb-chip'))
  assert.equal(chips.length, 1)
  assert.ok(hasText(chips[0], '工作区'))
  assert.ok(hasText(chips[0], '读'))
  assert.ok(hasText(chips[0], '写'))
  // 读=ok（绿色类），写=false 无 ok 类
  const badges = all(chips[0], (n) => (n.props.className || '').includes('fn-nb-badge'))
  assert.equal(badges[0].props.className, 'fn-nb-badge ok')
  assert.equal(badges[1].props.className, 'fn-nb-badge')
})

test('peerRowsView：exists:false 芯片置灰禁点并标「目录不存在」', async () => {
  const m = await getClientMod()
  let opened = 0
  const tree = m.peerRowsView([
    { id: 'p1', name: 'X', shares: [{ name: '消失的目录', path: '/gone', read: true, write: true, exists: false }] },
  ], { onOpenShare: () => { opened += 1 } })
  const chip = all(tree, (n) => (n.props.className || '').includes('fn-nb-chip'))[0]
  assert.equal(chip.props.disabled, true)
  assert.equal(chip.props.onClick, undefined)
  assert.ok(hasText(chip, '目录不存在'))
})

test('peerRowsView：error peer 显示错误灰字', async () => {
  const m = await getClientMod()
  const tree = m.peerRowsView([{ id: 'p2', name: '离线台式机', error: 'HTTP 403' }], {})
  assert.ok(hasText(tree, '离线台式机'))
  assert.ok(hasText(tree, '拉取失败：HTTP 403'))
})

test('peerRowsView：无 shares 且无 error 的 peer 提示未声明', async () => {
  const m = await getClientMod()
  const tree = m.peerRowsView([{ id: 'p3', name: 'Y', online: false, shares: [] }], {})
  assert.ok(hasText(tree, '未声明共享目录'))
})

// ============ peerList / peerRead（文件浏览取数）============
test('peerList：下钻请求的 path 参数正确（{peer, path}）', async () => {
  const m = await getClientMod()
  const bodies = []
  const r = await m.peerList(async (sub, body) => {
    bodies.push({ sub, body })
    return { ok: true, path: '/data/docs', entries: [{ name: 'a.txt', dir: false, size: 12, mtime: 1 }] }
  }, 'peer-1', '/data/docs')
  assert.deepEqual(bodies, [{ sub: '/list', body: { peer: 'peer-1', path: '/data/docs' } }])
  assert.equal(r.ok, true)
  assert.equal(r.entries.length, 1)
})

test('peerList：错误响应解包为 ok:false + error', async () => {
  const m = await getClientMod()
  const r = await m.peerList(async () => ({ ok: false, error: 'SCOPE_DENIED' }), 'p', '/')
  assert.equal(r.ok, false)
  assert.equal(r.error, 'SCOPE_DENIED')
})

test('peerRead：maxBytes 65536 且解包 content/truncated', async () => {
  const m = await getClientMod()
  const bodies = []
  const r = await m.peerRead(async (sub, body) => {
    bodies.push({ sub, body })
    return { ok: true, path: '/data/docs/a.txt', size: 12, truncated: false, content: 'hello world\n' }
  }, 'peer-1', '/data/docs/a.txt')
  assert.equal(bodies[0].sub, '/read')
  assert.equal(bodies[0].body.maxBytes, 65536)
  assert.equal(bodies[0].body.path, '/data/docs/a.txt')
  assert.equal(r.ok, true)
  assert.equal(r.content, 'hello world\n')
})

// ============ breadcrumbOf / joinPath ============
test('joinPath：POSIX 与结尾斜杠 root', async () => {
  const m = await getClientMod()
  assert.equal(m.joinPath('/data', 'a.txt'), '/data/a.txt')
  assert.equal(m.joinPath('/data/', 'a.txt'), '/data/a.txt')
  assert.equal(m.joinPath('C:\\', 'tmp'), 'C:\\tmp')
})

test('breadcrumbOf：根 + 逐级下钻路径累加正确', async () => {
  const m = await getClientMod()
  const crumbs = m.breadcrumbOf('书房主机', '/data/docs', '/data/docs/2026/项目')
  assert.deepEqual(crumbs.map((c) => c.label), ['书房主机', '2026', '项目'])
  assert.deepEqual(crumbs.map((c) => c.path), ['/data/docs', '/data/docs/2026', '/data/docs/2026/项目'])
  assert.equal(crumbs[0].isLast, false)
  assert.equal(crumbs[2].isLast, true)
})

test('breadcrumbOf：当前就在根时只有一级', async () => {
  const m = await getClientMod()
  const crumbs = m.breadcrumbOf('书房主机', '/data', '/data')
  assert.equal(crumbs.length, 1)
  assert.equal(crumbs[0].isLast, true)
})

// ============ browseView（内嵌浏览器）============
test('browseView：无浏览状态返回 null', async () => {
  const m = await getClientMod()
  assert.equal(m.browseView(null, {}), null)
  assert.equal(m.browseView({}, {}), null)
})

test('browseView：面包屑 + 条目表 + 复制路径 + 预览', async () => {
  const m = await getClientMod()
  const browse = {
    peer: 'p1', peerName: '书房主机', root: '/data/docs', path: '/data/docs/2026',
    entries: [
      { name: 'notes', dir: true, size: 0, mtime: 1756000000000 },
      { name: 'readme.txt', dir: false, size: 2048, mtime: 1756000000000 },
    ],
    preview: { path: '/data/docs/2026/readme.txt', content: 'hi', truncated: false },
  }
  const tree = m.browseView(browse, {})
  assert.ok(hasText(tree, '书房主机'))
  assert.ok(hasText(tree, '2026'))
  assert.ok(hasText(tree, '复制路径'))
  assert.ok(hasText(tree, '📁 notes'))
  assert.ok(hasText(tree, '📄 readme.txt'))
  assert.ok(hasText(tree, '2.0 KB'))
  assert.ok(hasText(tree, '预览：/data/docs/2026/readme.txt'))
  assert.ok(hasText(tree, 'hi'))
  // 目录条目大小显示 '–'
  assert.ok(hasText(tree, '–'))
  // 面包屑中间级可点（非 disabled）
  const crumbs = all(tree, (n) => (n.props.className || '').includes('fn-btn') && hasText(n, '书房主机'))
  assert.ok(crumbs.length >= 1)
  assert.equal(crumbs[0].props.disabled, false)
})

test('browseView：预览失败提示「二进制或过大，仅支持文本预览」', async () => {
  const m = await getClientMod()
  const tree = m.browseView({
    peer: 'p1', peerName: 'X', root: '/', path: '/tmp',
    entries: [], previewErr: m.NB_PREVIEW_FAIL + '（EISDIR）',
  }, {})
  assert.ok(hasText(tree, '二进制或过大，仅支持文本预览'))
})

test('browseView：读取中 / 错误 / 空目录三种状态', async () => {
  const m = await getClientMod()
  assert.ok(hasText(m.browseView({ peer: 'p', root: '/', path: '/', loading: true, entries: null }, {}), '读取目录中…'))
  assert.ok(hasText(m.browseView({ peer: 'p', root: '/', path: '/', entries: null, err: 'SCOPE_DENIED' }, {}), 'SCOPE_DENIED'))
  assert.ok(hasText(m.browseView({ peer: 'p', root: '/', path: '/', entries: [] }, {}), '空目录'))
})

// ============ doctorReportView / doctorBadge / checksView ============
test('doctorReportView：未自检时显示「开始自检」', async () => {
  const m = await getClientMod()
  const tree = m.doctorReportView(null, { onRun: () => {} })
  assert.ok(hasText(tree, '开始自检'))
  assert.ok(hasText(tree, '只读体检'))
})

test('doctorReportView：✔/⚠/✘/ℹ 图标、着色与 hint', async () => {
  const m = await getClientMod()
  const report = {
    generatedAt: '2026-01-01T00:00:00Z', durationMs: 1234,
    summary: { ok: 2, warn: 1, fail: 1, info: 1 },
    checks: [
      { id: 'nic', name: '网卡枚举', level: 'ok', summary: '1 块网卡：eth0', hint: '' },
      { id: 'udp', name: 'UDP 广播自环', level: 'warn', summary: '广播被拦', hint: '放行 UDP 端口' },
      { id: 'pair', name: '配对状态', level: 'fail', summary: '无已配对设备', hint: '先完成配对' },
      { id: 'zt', name: 'ZeroTier', level: 'info', summary: '未安装', hint: '' },
    ],
  }
  const tree = m.doctorReportView(report, { onRun: () => {} })
  assert.ok(hasText(tree, '✔'))
  assert.ok(hasText(tree, '⚠'))
  assert.ok(hasText(tree, '✘'))
  assert.ok(hasText(tree, 'ℹ'))
  assert.ok(hasText(tree, '建议：放行 UDP 端口'))
  assert.ok(hasText(tree, '建议：先完成配对'))
  assert.ok(hasText(tree, '耗时 1234ms'))
  // level 图标着色
  const icons = all(tree, (n) => (n.props.className || '').includes('fn-dc-icon'))
  assert.equal(icons.length, 4)
  assert.equal(icons[2].props.style.color, '#d64545')
  // 有报告后按钮变「重新自检」
  assert.ok(hasText(tree, '重新自检'))
})

test('doctorBadge：fail 红 / warn 黄 / 全绿就绪', async () => {
  const m = await getClientMod()
  assert.equal(m.doctorBadge({ summary: { fail: 1, warn: 0 } }).props.className, 'fn-tag no')
  assert.ok(hasText(m.doctorBadge({ summary: { fail: 1, warn: 0 } }), '1 项失败'))
  assert.equal(m.doctorBadge({ summary: { fail: 0, warn: 2 } }).props.className, 'fn-tag warn')
  assert.ok(hasText(m.doctorBadge({ summary: { fail: 0, warn: 2 } }), '2 项警告'))
  assert.equal(m.doctorBadge({ summary: { fail: 0, warn: 0, ok: 3 } }).props.className, 'fn-tag ok')
  assert.ok(hasText(m.doctorBadge({ summary: { fail: 0, warn: 0, ok: 3 } }), '局域网已就绪'))
})

// ============ client.js 源码兜底断言（组件接线）============
test('client.js 源码：邻居/自检卡片接线与空态/预览文案', async () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'lib/client.js'), 'utf8')
  assert.ok(src.includes("api('/shares')"), '邻居卡片应拉 /fishnet/api/shares')
  assert.ok(src.includes("api('/doctor')"), '自检卡片应拉 /fishnet/api/doctor')
  assert.ok(src.includes("apiImpl('/list', { peer, path })"), '下钻走 POST /list {peer, path}')
  assert.ok(src.includes("apiImpl('/read', { peer, path, maxBytes: 65536 })"), '预览走 POST /read {peer, path, maxBytes:65536}')
  assert.ok(src.includes('neighborBlock()'), 'neighborBlock 进渲染')
  assert.ok(src.includes('doctorBlock()'), 'doctorBlock 进渲染')
  assert.ok(src.includes('nicsLine(st)'), '总览渲染 nicsLine')
  assert.ok(src.includes('配对设备均未声明共享目录（配置 shares），可用文件工具直接访问'), '空态文案')
  assert.ok(src.includes('二进制或过大，仅支持文本预览'), '预览失败文案')
})

// ============ clientBuildView（一键生成客户端）============
function cbModel(over) {
  return Object.assign({
    flavor: 'dsh', role: 'operator', minutes: 30, deviceTtl: 0, profile: 'web', host: '',
    busy: false, msg: '', err: '', build: null, now: 0,
  }, over)
}
function cbHandlers(log) {
  return {
    onFlavor: (v) => log.push(['flavor', v]),
    onRole: (v) => log.push(['role', v]),
    onMinutes: (v) => log.push(['minutes', v]),
    onDeviceTtl: (v) => log.push(['deviceTtl', v]),
    onProfile: (v) => log.push(['profile', v]),
    onHost: (v) => log.push(['host', v]),
    onGenerate: () => log.push(['generate']),
  }
}

test('clientBuildView：默认表单（形态/角色/有效期选择、角色纯文本说明、主操作与键盘提交）', async () => {
  const m = await getClientMod()
  const log = []
  const tree = m.clientBuildView(cbModel(), cbHandlers(log))
  assert.ok(hasText(tree, '一键生成客户端'))
  assert.ok(hasText(tree, '生成客户端'))
  assert.ok(hasText(tree, '普通成员：浏览共享目录'))
  assert.ok(hasText(tree, '脚本有效期（分钟）'))
  assert.ok(hasText(tree, '设备信任'))
  assert.ok(hasText(tree, '永久：配对长期有效'))
  assert.ok(hasText(tree, '到期自动解除'))
  // aria-live=polite 状态区恰好一个
  assert.equal(all(tree, (n) => n.props['aria-live'] === 'polite').length, 1)
  // 表单可键盘提交（form onSubmit），主按钮 ≥36px（fn-btn-lg）
  const form = all(tree, (n) => n.type === 'form')[0]
  assert.equal(typeof form.props.onSubmit, 'function')
  const submit = all(tree, (n) => n.type === 'button' && n.props.type === 'submit')[0]
  assert.ok((submit.props.className || '').includes('fn-btn-lg'))
  // handlers 接线：四个下拉 onChange 回写状态
  const selects = all(tree, (n) => n.type === 'select')
  assert.equal(selects.length, 4)
  selects[0].props.onChange({ target: { value: 'standalone' } })
  assert.deepEqual(log[0], ['flavor', 'standalone'])
  selects[1].props.onChange({ target: { value: 'admin' } })
  assert.deepEqual(log[1], ['role', 'admin'])
  selects[2].props.onChange({ target: { value: '10' } })
  assert.deepEqual(log[2], ['minutes', 10])
  selects[3].props.onChange({ target: { value: '30' } })
  assert.deepEqual(log[3], ['deviceTtl', 30])
})

test('clientBuildView：生成结果（包信息、一次性提示、两平台下载链接）', async () => {
  const m = await getClientMod()
  const build = {
    ok: true, buildId: 'b1', flavor: 'dsh', role: 'operator', profile: 'web',
    packageVersion: '0.22.0', packageSize: 2048, deviceTtlDays: 30,
    peerExpiresAt: new Date('2999-01-31T00:00:00Z').getTime(),
    expiresAt: '2999-01-01T00:00:00Z', oneTime: true,
    downloads: {
      linux: 'http://h/fishnet/bootstrap/download/b1/linux',
      windows: 'http://h/fishnet/bootstrap/download/b1/windows',
    },
  }
  const tree = m.clientBuildView(cbModel({ build, now: 0 }), cbHandlers([]))
  assert.ok(hasText(tree, 'v0.22.0'))
  assert.ok(hasText(tree, '2.0 KB'))
  assert.ok(hasText(tree, m.CB_ONE_TIME))
  const links = all(tree, (n) => n.type === 'a')
  assert.equal(links.length, 2)
  assert.equal(links[0].props.href, build.downloads.linux)
  assert.equal(links[1].props.href, build.downloads.windows)
  assert.ok(!links[0].props['aria-disabled'])
  assert.ok(hasText(links[0], 'Linux'))
  assert.ok(hasText(links[1], 'Windows'))
  // 临时设备信任：显示对端配对到期与自动解除说明（与下载链接有效期分开）
  assert.ok(hasText(tree, '设备信任到'))
  assert.ok(hasText(tree, '到期自动解除配对（与下载链接有效期分开）'))
})

test('clientBuildView：永久设备信任不显示到期行', async () => {
  const m = await getClientMod()
  const build = {
    ok: true, buildId: 'b1', flavor: 'dsh', role: 'operator', profile: 'web',
    packageVersion: '0.22.0', packageSize: 2048, deviceTtlDays: 0, peerExpiresAt: 0,
    expiresAt: '2999-01-01T00:00:00Z', oneTime: true,
    downloads: { linux: 'http://h/l', windows: 'http://h/w' },
  }
  const tree = m.clientBuildView(cbModel({ build, now: 0 }), cbHandlers([]))
  assert.ok(!hasText(tree, '设备信任到'))
})

test('clientBuildView：过期终态（aria-disabled、去掉 href、明确重新生成提示）', async () => {
  const m = await getClientMod()
  const build = {
    ok: true, buildId: 'b1', flavor: 'dsh', role: 'operator', profile: 'web',
    packageVersion: '0.22.0', packageSize: 2048,
    expiresAt: '2999-01-01T00:00:00Z', oneTime: true,
    downloads: { linux: 'http://h/l', windows: 'http://h/w' },
  }
  const tree = m.clientBuildView(cbModel({ build, now: new Date('2999-01-02T00:00:00Z').getTime() }), cbHandlers([]))
  assert.ok(hasText(tree, m.CB_EXPIRED))
  assert.ok(hasText(tree, '已失效'))
  const links = all(tree, (n) => n.type === 'a')
  assert.equal(links.length, 2)
  for (const l of links) {
    assert.equal(l.props['aria-disabled'], 'true')
    assert.equal(l.props.href, undefined)
  }
})

test('client.js 源码：一键生成客户端接线与邀请过期终态', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'lib/client.js'), 'utf8')
  assert.ok(src.includes("api('/client-build'"), 'DSH 面板走 /fishnet/api/client-build')
  assert.ok(src.includes('clientBuildBlock()'), '面板渲染一键生成客户端')
  assert.ok(src.includes("'aria-live': 'polite'"), '状态区 aria-live=polite')
  assert.ok(src.includes('邀请已过期，二维码已失效'), '邀请过期终态文案')
  assert.ok(src.includes('deviceTtlDays'), '请求携带 deviceTtlDays')
  assert.ok(src.includes('body.baseUrl = hm'), 'HTTPS origin 使用 baseUrl，普通主机仍使用 host')
  assert.ok(src.includes('HTTPS origin（可选）'), '表单提示可指定 TLS 入口')
  assert.ok(src.includes('默认 HTTP 仅用于可信 LAN/加密隧道'), '表单提示默认传输安全边界')
  // 旧 .fn-dot 计数角标规则已改名，不再有两条同名 .fn-dot 规则
  const dotRules = src.split('\n').filter((l) => l.includes("'.fn-dot{"))
  assert.equal(dotRules.length, 1)
  assert.ok(src.includes("'.fn-count{"), '计数角标规则改为 .fn-count')
})

test('ui.js 源码：一键生成客户端卡片（路由、aria-live、36px 主操作、过期文案）', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'lib/ui.js'), 'utf8')
  assert.ok(src.includes("post('/ui/client-build'"), '管理页走 /ui/client-build')
  assert.ok(src.includes('aria-live="polite"'), '状态区 aria-live=polite')
  assert.ok(src.includes('min-height:36px'), '主操作 ≥36px')
  assert.ok(src.includes('一次性令牌'), '一次性提示')
  assert.ok(src.includes('邀请已过期：下载链接已失效'), '过期终态文案')
  assert.ok(src.includes('id="cb-form"'), '表单可键盘提交')
  assert.ok(src.includes('普通成员：浏览共享目录'), '角色纯文本说明与 DSH 面板一致')
  assert.ok(src.includes('邀请已过期，二维码已失效'), '邀请过期终态文案与 DSH 面板一致')
  assert.ok(src.includes('id="cb-device"'), '设备信任下拉')
  assert.ok(src.includes('deviceTtlDays'), '请求携带 deviceTtlDays')
  assert.ok(src.includes('body.baseUrl = hm'), 'HTTPS origin 使用 baseUrl，普通主机仍使用 host')
  assert.ok(src.includes('HTTPS origin（可选）'), '管理页提示可指定 TLS 入口')
  assert.ok(src.includes('默认 HTTP 仅用于可信 LAN/加密隧道'), '管理页提示默认传输安全边界')
  assert.ok(src.includes('脚本有效期（分钟）'), '两种 TTL 文案分开：分钟级为脚本/令牌')
})

// ============ ui.js 源码兜底断言（管理页）============
test('ui.js 源码：管理页含邻居/自检区块与路由', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'lib/ui.js'), 'utf8')
  assert.ok(src.includes('id="nb-card"') && src.includes('网络邻居'), '邻居卡片')
  assert.ok(src.includes('id="dc-card"') && src.includes('网络自检'), '自检卡片')
  assert.ok(src.includes("fetch('/ui/shares')"), '管理页拉 /ui/shares')
  assert.ok(src.includes("fetch('/ui/doctor')"), '管理页拉 /ui/doctor')
  assert.ok(src.includes("post('/fishnet/api/list', { peer, path })"), '管理页下钻复用 /fishnet/api/list')
  assert.ok(src.includes("post('/fishnet/api/read', { peer, path, maxBytes: 65536 })"), '管理页预览复用 /fishnet/api/read')
  assert.ok(src.includes('开始自检') && src.includes('重新自检'), '自检按钮两种状态')
  assert.ok(src.includes('配对设备均未声明共享目录（配置 shares），可用文件工具直接访问'), '管理页空态文案')
  assert.ok(src.includes('二进制或过大，仅支持文本预览'), '管理页预览失败文案')
  assert.ok(src.includes('目录不存在'), 'exists:false 芯片标注')
  assert.ok(src.includes("id=\"nics\""), '网卡行节点')
  assert.ok(src.includes("fetch('/fishnet/api/status')"), '管理页读 status 的 nics')
  assert.ok(src.includes('网卡：'), '网卡行文案')
})
