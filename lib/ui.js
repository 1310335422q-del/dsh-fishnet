/** 本机管理页（仅回环可访问）。无外部依赖，直接拼 HTML。 */
export const UI_HTML = `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>fishnet 管理</title>
<style>
:root{color-scheme:light dark;--bg:#f6f7f6;--card:#fff;--ink:#1b2a24;--muted:#5d7268;--line:#d5ded8;--accent:#155f49}
@media (prefers-color-scheme:dark){:root{--bg:#121614;--card:#1a211d;--ink:#e8efe9;--muted:#9db0a5;--line:#2c362f;--accent:#4fd1a5}}
*{box-sizing:border-box}
body{margin:0;padding:20px;background:var(--bg);color:var(--ink);font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}
h1{font-size:18px;margin:0 0 4px}
p.sub{color:var(--muted);margin:0 0 18px;font-size:13px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px;margin-bottom:12px}
.row{display:flex;justify-content:space-between;gap:12px;align-items:center;padding:10px 0;border-bottom:1px dashed var(--line)}
.row:last-child{border-bottom:0}
.name{font-weight:600}
.meta{color:var(--muted);font-size:12px;word-break:break-all}
button{background:var(--accent);color:#fff;border:0;border-radius:8px;padding:7px 12px;font-size:13px;cursor:pointer}
button.ghost{background:transparent;color:var(--muted);border:1px solid var(--line)}
input{border:1px solid var(--line);background:transparent;color:var(--ink);border-radius:8px;padding:7px 10px;font-size:14px;width:130px}
#msg{font-size:13px;color:var(--muted);min-height:20px}
/* 临时大厅：大字号等宽大厅码（点击复制） */
.lobby-code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:44px;font-weight:700;letter-spacing:.35em;cursor:pointer;color:var(--accent);user-select:all;padding:4px 0}
.lobby-code small{display:block;font-size:11px;letter-spacing:0;font-weight:400;color:var(--muted)}
/* 网络邻居（0.21.0）：共享芯片 / 面包屑 / 文件预览 */
.nb-chip{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);border-radius:8px;padding:3px 9px;font-size:12.5px;cursor:pointer;margin:2px 8px 2px 0;background:transparent;color:var(--ink)}
.nb-chip:hover{border-color:var(--accent)}
.nb-chip.off{opacity:.45;cursor:default}
.nb-chip small{font-size:10.5px}
.nb-on{color:var(--accent)}
.nb-off{color:var(--muted);opacity:.8}
.nb-bc{font-size:12.5px;margin-bottom:8px;word-break:break-all}
.nb-bc a,.nb-link{color:var(--accent);cursor:pointer;text-decoration:underline;margin-right:4px}
.nb-pre{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px;background:rgba(127,127,127,.08);border:1px solid var(--line);border-radius:8px;padding:8px 10px;max-height:280px;overflow:auto;white-space:pre-wrap;word-break:break-word;margin:6px 0 0}
/* 网络自检（0.21.0）：检查行 / hint / 汇总徽标 */
.dc-row{padding:6px 0;border-bottom:1px dashed var(--line);font-size:13px}
.dc-row:last-child{border-bottom:0}
.dc-hint{color:var(--muted);font-size:12px;padding-left:24px;word-break:break-word}
.dc-badge{display:inline-block;padding:1px 10px;border-radius:999px;font-size:11.5px;border:1px solid}
/* 一键生成客户端（0.22.0）：字段 / 大号主操作（≥36px 触达）/ 可下载锚点按钮 / 过期终态 */
.cb-form{display:grid;gap:9px;max-width:560px;margin-top:8px}
.cb-form label{display:grid;gap:3px;font-size:13px}
.cb-input{border:1px solid var(--line);background:transparent;color:var(--ink);border-radius:8px;padding:7px 10px;font-size:14px;max-width:100%}
select.cb-input{width:auto;min-width:170px}
.cb-btn{background:var(--accent);color:#fff;border:0;border-radius:8px;padding:7px 14px;font-size:13px;cursor:pointer;min-height:36px}
.cb-btn:disabled{opacity:.5;cursor:default}
.cb-dl{display:inline-flex;align-items:center;min-height:36px;padding:0 14px;border:1px solid var(--accent);border-radius:8px;color:var(--accent);text-decoration:none;font-size:13px}
.cb-dl[aria-disabled="true"]{opacity:.45;border-color:var(--line);color:var(--muted);cursor:default}
.cb-expired{color:#d64545}
.cb-flex{display:flex;gap:8px;flex-wrap:wrap}
.cb-flex label{flex:1 1 130px}
</style>
<h1>fishnet 局域网互联</h1>
<p class="sub">同网段 DSH 自动发现；配对后可用 fishnet_exec / read / write 互相操作。</p>
<div id="nics" class="meta" style="display:none"></div>
<div class="card"><div id="peers">加载中…</div></div>
<div class="card"><div class="name">待配对申请</div><div id="pending" class="meta" style="margin-top:6px">加载中…</div></div>
<div class="card">
  <div class="name">邀请连接</div>
  <div style="display:flex;gap:8px;margin:8px 0"><button id="invite-create">创建邀请</button></div>
  <div id="invite" style="display:none">
    <div id="invite-qr" style="background:#fff;padding:8px;border-radius:8px;width:fit-content"></div>
    <div class="meta" style="margin-top:8px">URL（点击复制）：<span id="invite-url" style="cursor:pointer;color:var(--accent)"></span></div>
    <div class="meta">URI（点击复制）：<span id="invite-uri" style="cursor:pointer;color:var(--accent)"></span></div>
    <div class="meta" id="invite-exp"></div>
  </div>
    <div class="row" style="margin-top:10px"><div><div class="name">粘贴对端邀请</div><div class="meta">http:// 或 fishnet:// 开头</div></div>
    <div style="display:flex;gap:8px"><input id="invite-paste" style="width:260px" placeholder="fishnet://…"><button id="invite-join">加入</button></div></div>
</div>
<div class="card" id="cb-card">
  <div class="name">一键生成客户端</div>
  <div class="meta">生成一次性安装脚本，新设备跑一次即入网。</div>
  <form id="cb-form" class="cb-form">
    <label>客户端形态
      <select id="cb-flavor" class="cb-input">
        <option value="dsh">dsh 插件（装进对方的 DSH）</option>
        <option value="standalone">独立节点（不依赖 DSH）</option>
      </select>
    </label>
    <label>角色
      <select id="cb-role" class="cb-input">
        <option value="operator">operator（普通成员）</option>
        <option value="admin">admin（管理员）</option>
      </select>
      <span class="meta" id="cb-role-copy"></span>
    </label>
    <div class="cb-flex">
      <label>脚本有效期（分钟）
        <select id="cb-minutes" class="cb-input">
          <option value="5">5</option><option value="10">10</option><option value="30" selected>30</option><option value="60">60</option>
        </select>
      </label>
      <label>profile（插件名）
        <input id="cb-profile" class="cb-input" value="web">
      </label>
      <label>主机 / HTTPS origin（可选）
        <input id="cb-host" class="cb-input" placeholder="留空自动检测 / https://fishnet.example">
        <span class="meta">默认 HTTP 仅用于可信 LAN/加密隧道；跨不可信网络请填写有效 TLS 的 HTTPS origin。</span>
      </label>
    </div>
    <label>设备信任
      <select id="cb-device" class="cb-input">
        <option value="0" selected>永久</option><option value="7">7 天</option><option value="30">30 天</option><option value="90">90 天</option>
      </select>
      <span class="meta" id="cb-device-copy">永久：配对长期有效</span>
    </label>
    <div class="meta">「脚本有效期」控制下载链接/邀请令牌多久失效；「设备信任」控制对端配对保留多久，到期自动解除。</div>
    <div><button type="submit" id="cb-run" class="cb-btn">生成客户端</button></div>
  </form>
  <div id="cb-status" class="meta" role="status" aria-live="polite" style="margin-top:8px;min-height:20px"></div>
</div>
<div class="card">
  <div class="row"><div><div class="name">用配对码确认</div><div class="meta">对方发起配对后，把 6 位码填这里</div></div>
    <div style="display:flex;gap:8px"><input id="code" maxlength="6" placeholder="123456"><button id="accept">确认</button></div></div>
</div>
<div class="card" id="lobby-card">
  <div class="name">临时大厅</div>
  <div class="meta">短码进入 · 最小权限 · 散场即焚（默认 status/http，可选 stream）。</div>
  <div id="lobby-box" style="margin-top:8px">加载中…</div>
</div>
<div class="card" id="nb-card">
  <div class="row" style="border:0;padding:0 0 6px"><div class="name">网络邻居</div><button class="ghost" id="nb-refresh">刷新</button></div>
  <div class="meta">浏览配对设备「声明」的共享目录；实际读写仍由对端 root 沙箱 + file 角色权限约束。</div>
  <div id="nb-box" style="margin-top:8px">加载中…</div>
</div>
<div class="card" id="dc-card">
  <div class="row" style="border:0;padding:0 0 6px"><div class="name">网络自检</div><button id="dc-run">开始自检</button></div>
  <div class="meta">只读体检：网卡、服务探活、UDP 广播自环、发现与配对；不自动修网。</div>
  <div id="dc-box" style="margin-top:8px"></div>
</div>
<div id="msg"></div>
<script>
const msg = (t) => { document.getElementById('msg').textContent = t }
const post = async (url, body) => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return r.json().catch(() => ({}))
}
const copyText = (t) => {
  const done = () => msg('已复制到剪贴板')
  if (navigator.clipboard) navigator.clipboard.writeText(t).then(done, () => msg('复制失败'))
  else msg('复制失败')
}
async function loadPending() {
  try {
    const r = await fetch('/ui/pending'); const j = await r.json()
    const box = document.getElementById('pending')
    const reqs = j.requests || []
    if (!reqs.length) { box.textContent = '暂无申请'; return }
    box.innerHTML = reqs.map(q => \`<div class="row"><div><div class="name">\${q.name}</div><div class="meta">\${q.at || ''}</div></div>
      <div style="display:flex;gap:8px"><button data-accept="\${q.id}">允许</button><button class="ghost" data-decline="\${q.id}">拒绝</button></div></div>\`).join('')
    box.querySelectorAll('[data-accept]').forEach(b => b.onclick = async () => {
      const j = await post('/ui/pending-accept', { peer: b.dataset.accept })
      msg(j.ok ? '已允许配对' : '操作失败: ' + (j.error || '未知错误')); loadPending(); load()
    })
    box.querySelectorAll('[data-decline]').forEach(b => b.onclick = async () => {
      const j = await post('/ui/pending-decline', { peer: b.dataset.decline })
      msg(j.ok ? '已拒绝' : '操作失败: ' + (j.error || '未知错误')); loadPending()
    })
  } catch (e) { document.getElementById('pending').textContent = '加载失败: ' + e.message }
}
let inviteTimer = null
document.getElementById('invite-create').onclick = async () => {
  const j = await post('/ui/invite-create', {})
  if (!j.ok || !j.invite) return msg('创建邀请失败: ' + ((j && j.error) || '未知错误'))
  const iv = j.invite
  document.getElementById('invite').style.display = ''
  document.getElementById('invite-qr').innerHTML = iv.svg || ''
  const urlEl = document.getElementById('invite-url'); urlEl.textContent = iv.url || ''
  urlEl.onclick = () => copyText(iv.url)
  const uriEl = document.getElementById('invite-uri'); uriEl.textContent = iv.uri || ''
  uriEl.onclick = () => copyText(iv.uri)
  // 有效期倒计时 + 过期终态（提示重新创建，避免盯着失效二维码）
  if (inviteTimer) clearInterval(inviteTimer)
  const expMs = iv.expiresAt ? new Date(iv.expiresAt).getTime() : 0
  const expEl = document.getElementById('invite-exp')
  if (expMs) {
    const tick = () => {
      if (expMs - Date.now() > 0) expEl.textContent = '剩余有效期 ' + lobbyRemain(iv.expiresAt)
      else {
        expEl.innerHTML = '<span style="color:#d64545">邀请已过期，二维码已失效，请重新创建。</span>'
        clearInterval(inviteTimer); inviteTimer = null
      }
    }
    tick()
    inviteTimer = setInterval(tick, 1000)
  } else expEl.textContent = ''
  msg('邀请已创建，请对端扫码或粘贴')
}
document.getElementById('invite-join').onclick = async () => {
  const v = document.getElementById('invite-paste').value.trim()
  if (!v) return msg('先粘贴对端邀请')
  const j = await post('/ui/join', { urlOrUri: v })
  if (j.ok) { msg('已连接 ' + j.name + '（' + j.peerId + '）'); load() } else msg('加入失败: ' + ((j && j.error) || '未知错误'))
}
async function load() {
  try {
    const r = await fetch('/fishnet/peers'); const j = await r.json()
    const box = document.getElementById('peers')
    if (!j.peers.length) { box.innerHTML = '<div class="meta">暂未发现同网段设备</div>'; return }
    box.innerHTML = j.peers.map(p => \`<div class="row"><div><div class="name">\${p.name}</div>
      <div class="meta">\${p.host}:\${p.port} · \${p.trusted ? '已配对' : '未配对'} · \${p.caps.join(',')} · \${p.ageMs}ms<br>\${p.id}</div></div>
      \${p.trusted ? \`<button class="ghost" data-unpair="\${p.id}">解除</button>\` : ''}</div>\`).join('')
    box.querySelectorAll('[data-unpair]').forEach(b => b.onclick = async () => {
      const r = await fetch('/ui/unpair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ peer: b.dataset.unpair }) })
      msg(r.ok ? '已解除配对' : '解除失败'); load()
    })
  } catch (e) { msg('加载失败: ' + e.message) }
}
document.getElementById('accept').onclick = async () => {
  const code = document.getElementById('code').value.trim()
  if (!code) return msg('先填配对码')
  const r = await fetch('/ui/accept', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) })
  const j = await r.json().catch(() => ({}))
  msg(j.ok ? '配对成功' : '配对失败: ' + (j.error || r.status)); load()
}
// ===== 临时大厅（临时联机）=====
// 无大厅：创建入口；有大厅：房主视角（成员/散场）或成员视角（主机/退出）。
// lobby-status 轮询 3 秒，兼顾两种视角刷新。
let lobbyTimer = null
function lobbyCodeEl(code, hint) {
  const d = document.createElement('div')
  d.className = 'lobby-code'
  d.textContent = code
  d.title = '点击复制大厅码'
  d.onclick = () => copyText(code)
  if (hint) {
    const s = document.createElement('small')
    s.textContent = hint
    d.appendChild(s)
  }
  return d
}
function lobbyRemain(expiresAt) {
  const t = new Date(expiresAt).getTime() - Date.now()
  if (!(t > 0)) return '已到期'
  const s = Math.floor(t / 1000)
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60
  return h ? h + '小时' + m + '分' : m ? m + '分' + ss + '秒' : ss + '秒'
}
function lobbyMemberRows(members) {
  return (members || []).map(m => '<div class="row"><div><div class="name">' + (m.name || m.id) +
    '</div><div class="meta">' + (m.joinedAt ? '加入于 ' + m.joinedAt : '') + '</div></div></div>').join('')
}
function lobbyView(j) {
  const box = document.getElementById('lobby-box')
  if (!j || !j.ok) {
    box.innerHTML = '<div class="meta">当前不在任何大厅。创建一个，或用朋友给的大厅码加入。</div>' +
      '<div style="display:flex;gap:8px;margin:8px 0"><input id="lobby-name" style="width:160px" placeholder="大厅名（可选）"><button id="lobby-create">创建大厅</button></div>' +
      '<div style="display:flex;gap:8px"><input id="lobby-code-in" style="width:160px;text-transform:uppercase" maxlength="6" placeholder="输入 6 位大厅码"><button id="lobby-join" class="ghost">加入</button></div>' +
      (j && j.error ? '<div class="meta" style="color:var(--muted)">最近错误：' + j.error + '</div>' : '')
    document.getElementById('lobby-create').onclick = async () => {
      const name = document.getElementById('lobby-name').value.trim()
      const r = await post('/ui/lobby-create', name ? { name } : {})
      if (!r.ok) return msg('创建大厅失败: ' + (r.error || '未知错误'))
      msg('大厅已创建，把码告诉朋友吧'); renderLobby()
    }
    document.getElementById('lobby-join').onclick = async () => {
      const code = document.getElementById('lobby-code-in').value.trim().toUpperCase()
      if (code.length !== 6) return msg('请输入 6 位大厅码')
      const r = await post('/ui/lobby-join', { code })
      if (!r.ok) return msg('加入失败: ' + (r.error || '未知错误'))
      msg('已加入 ' + (r.name || '大厅')); renderLobby()
    }
    return
  }
  if (j.lobby) {
    // 房主视角：大字码 + 倒计时 + 成员 + 散场
    const l = j.lobby
    box.innerHTML = ''
    box.appendChild(lobbyCodeEl(l.code, '点击复制 · 剩余 ' + lobbyRemain(l.expiresAt)))
    box.insertAdjacentHTML('beforeend',
      '<div class="meta">名称：' + (l.name || '未命名') + ' · 权限：' + (l.scopes || []).join(',') + '</div>' +
      '<div class="name" style="margin-top:6px">成员（' + ((l.members || []).length) + '）</div>' +
      (lobbyMemberRows(l.members) || '<div class="meta">暂无成员，等朋友输码加入</div>') +
      '<div style="display:flex;gap:8px;margin-top:8px"><button id="lobby-close">散场</button></div>')
    document.getElementById('lobby-close').onclick = async () => {
      const r = await post('/ui/lobby-close', {})
      msg(r.ok ? '已散场，所有临时凭证已失效' : '散场失败: ' + (r.error || '未知错误')); renderLobby()
    }
  } else if (j.joined) {
    // 成员视角：主机名 + 权限 + 退出
    const x = j.joined
    box.innerHTML = '<div class="name">已加入：' + (x.name || x.host || '大厅') + '</div>' +
      '<div class="meta">主机：' + (x.host || '') + ' · 权限：' + (x.scopes || []).join(',') + '</div>' +
      '<div class="name" style="margin-top:6px">成员（' + ((x.members || []).length) + '）</div>' +
      (lobbyMemberRows(x.members) || '<div class="meta">成员信息不可见</div>') +
      '<div style="display:flex;gap:8px;margin-top:8px"><button id="lobby-leave" class="ghost">退出大厅</button></div>'
    document.getElementById('lobby-leave').onclick = async () => {
      const r = await post('/ui/lobby-leave', {})
      msg(r.ok ? '已退出大厅' : '退出失败: ' + (r.error || '未知错误')); renderLobby()
    }
  } else {
    // 服务端还没实现/返回为空：退回创建视图
    lobbyView({ ok: false })
  }
}
async function renderLobby() {
  try {
    const r = await fetch('/ui/lobby-status'); const j = await r.json().catch(() => ({}))
    lobbyView(j)
  } catch (e) { document.getElementById('lobby-box').textContent = '加载失败: ' + e.message }
}
// ===== 网络邻居（0.21.0 人类视图）=====
// 把 agent 的文件能力包成人类浏览入口：只展示对端「声明」的共享目录，
// 目录下钻 / 文件预览复用现有 /fishnet/api/list 与 /fishnet/api/read 路由
// （管理页与 fishnet 服务同源回环，可直接调用）。
const NB_EMPTY = '配对设备均未声明共享目录（配置 shares），可用文件工具直接访问'
const NB_PREVIEW_FAIL = '二进制或过大，仅支持文本预览'
const nb = { peers: null, dirs: {}, browse: null, msg: '' }
const nbEsc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
function nbSize(n) {
  const b = Number(n)
  if (!Number.isFinite(b) || b < 0) return '–'
  if (b < 1024) return b + ' B'
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = b; let i = -1
  do { v /= 1024; i += 1 } while (v >= 1024 && i < units.length - 1)
  return (v >= 100 ? Math.round(v) : v.toFixed(1)) + ' ' + units[i]
}
function nbJoin(base, name) {
  const b = String(base || ''); const n = String(name || '')
  if (!b) return n
  if (!n) return b
  return /[\\/]$/.test(b) ? b + n : b + '/' + n
}
async function nbLoad() {
  try {
    const r = await fetch('/ui/shares'); const j = await r.json().catch(() => ({}))
    if (j && j.ok && Array.isArray(j.peers)) { nb.peers = j.peers; nb.msg = '' }
    else { nb.msg = '加载邻居失败：' + ((j && j.error) || '未知错误') }
  } catch (e) { nb.msg = '加载邻居失败：' + e.message }
  // 目录台账单独拉：旧后端没有 /ui/dirs 不影响邻居卡片（404 → 忽略）
  try {
    const d = await fetch('/ui/dirs'); const dj = await d.json().catch(() => ({}))
    if (dj && dj.ok && Array.isArray(dj.peers)) {
      const m = {}
      for (const p of dj.peers) m[p.id] = p
      nb.dirs = m
    }
  } catch { /* 忽略 */ }
  nbRender()
}
// 共享芯片：name + 读/写角标；exists:false 置灰不可点并标「目录不存在」
function nbChip(s, pi, si) {
  const exists = s.exists !== false
  const data = exists ? ' data-nb-open="' + nbEsc(pi) + '" data-nb-share="' + si + '"' : ''
  return '<button class="nb-chip' + (exists ? '' : ' off') + '" title="' + nbEsc(s.path) + '"' + data + '>' +
    nbEsc(s.name || s.path) +
    '<small class="' + (s.read ? 'nb-on' : 'nb-off') + '">读</small>' +
    '<small class="' + (s.write ? 'nb-on' : 'nb-off') + '">写</small>' +
    (exists ? '' : '<small class="nb-off">目录不存在</small>') + '</button>'
}
function nbPeerRows() {
  const peers = Array.isArray(nb.peers) ? nb.peers : null
  if (!peers) return '<div class="meta">加载中…</div>'
  if (!peers.length) return '<div class="meta">' + NB_EMPTY + '</div>'
  return peers.map((p) => {
    const dot = p.online === false ? '○' : '●'
    const shares = Array.isArray(p.shares) ? p.shares : []
    const chips = shares.length
      ? shares.map((s, si) => nbChip(s, p.id, si)).join('')
      : '<span class="meta">未声明共享目录</span>'
    const di = nb.dirs ? nb.dirs[p.id] : null
    const declared = (di && Array.isArray(di.declared)) ? di.declared : []
    const learned = (di && Array.isArray(di.learned)) ? di.learned : []
    const dirRows = declared.concat(learned.filter((d) => !declared.some((x) => x.alias === d.alias)))
    const dirChips = dirRows.length
      ? '<div class="meta" style="margin-top:4px">目录台账：' + dirRows.map((d) =>
        '<button class="nb-chip' + (d.state && d.state !== 'ok' ? ' off' : '') + '" title="' +
        nbEsc((d.path || d.rel || d.alias) + (d.note ? ' · ' + d.note : '')) + '">~' + nbEsc(d.alias) +
        '<small class="nb-on">' + nbEsc(d.kind || 'dir') + '</small></button>').join('') + '</div>'
      : ''
    return '<div class="row"><div><div class="name">' + dot + ' ' + nbEsc(p.name || p.id) + '</div>' +
      (p.error ? '<div class="meta">拉取失败：' + nbEsc(p.error) + '</div>' : '') +
      '<div style="margin-top:4px">' + chips + '</div>' + dirChips + '</div></div>'
  }).join('')
}
// 面包屑：peer 名为根，逐级相对路径；根与中间级可点回退，末级为纯文本
function nbBreadcrumb() {
  const b = nb.browse
  const root = b.root
  const cur = b.path || root
  const parts = [{ label: b.peerName || root || '(根)', path: root }]
  if (cur !== root) {
    const sepHit = cur.startsWith(root + '/') || cur.startsWith(root + '\\')
    const rel = sepHit ? cur.slice(root.length + 1) : cur
    let acc = /[\\/]$/.test(root) ? root : root + '/'
    for (const seg of rel.split(/[\\/]/).filter(Boolean)) {
      acc += seg
      parts.push({ label: seg, path: acc })
      acc += '/'
    }
  }
  return parts
}
function nbBrowseView() {
  const b = nb.browse
  const crumbs = nbBreadcrumb().map((c, i, arr) =>
    (i ? '<span class="meta">/</span>' : '') +
    (i === arr.length - 1
      ? '<span class="name">' + nbEsc(c.label) + '</span>'
      : '<a data-nb-go="' + encodeURIComponent(c.path) + '">' + nbEsc(c.label) + '</a>')).join('') +
    '<a data-nb-copy="' + encodeURIComponent(b.path) + '">复制路径</a>'
  let body = ''
  if (b.err) body += '<div class="meta" style="color:#d64545">' + nbEsc(b.err) + '</div>'
  if (b.loading) body += '<div class="meta">读取目录中…</div>'
  else if (Array.isArray(b.entries)) {
    if (!b.entries.length) body += '<div class="meta">空目录</div>'
    else {
      body += '<table style="width:100%;font-size:12.5px;border-collapse:collapse">' + b.entries.map((e) => {
        const abs = nbJoin(b.path, e.name)
        return '<tr>' +
          '<td style="padding:4px 8px 4px 0;border-bottom:1px dashed var(--line)">' +
          '<a class="nb-link" data-nb-' + (e.dir ? 'go' : 'file') + '="' + encodeURIComponent(abs) + '">' +
          (e.dir ? '📁' : '📄') + ' ' + nbEsc(e.name) + '</a></td>' +
          '<td class="meta" style="padding:4px 8px;border-bottom:1px dashed var(--line);white-space:nowrap">' +
          (e.dir ? '–' : nbSize(e.size)) + '</td>' +
          '<td class="meta" style="padding:4px 0;border-bottom:1px dashed var(--line);white-space:nowrap">' +
          (e.mtime ? new Date(e.mtime).toLocaleString() : '–') + '</td></tr>'
      }).join('') + '</table>'
    }
  }
  let preview = ''
  if (b.previewLoading) preview = '<div class="meta">读取文件中…</div>'
  else if (b.previewErr) preview = '<div class="meta" style="color:#d64545">' + NB_PREVIEW_FAIL + '（' + nbEsc(b.previewErr) + '）</div>'
  else if (b.preview) {
    preview = '<div class="meta">' + (b.preview.truncated ? '预览（已截断）：' : '预览：') + nbEsc(b.preview.path) + '</div>' +
      '<pre class="nb-pre">' + nbEsc(b.preview.content) + '</pre>'
  }
  return '<div class="nb-bc">' + crumbs + '</div>' + body + preview
}
function nbRender() {
  const box = document.getElementById('nb-box')
  box.innerHTML = nb.browse ? nbBrowseView() : nbPeerRows()
  if (nb.msg) box.insertAdjacentHTML('beforeend', '<div class="meta" style="margin-top:6px">' + nbEsc(nb.msg) + '</div>')
}
// 目录下钻：POST /fishnet/api/list {peer, path}（响应 {ok, path, entries:[{name,dir,size,mtime}]}）
async function nbListDir(peer, path) {
  nb.browse = Object.assign({}, nb.browse, { path, loading: true, entries: null, preview: null, previewErr: '', previewLoading: false, err: '' })
  nbRender()
  try {
    const j = await post('/fishnet/api/list', { peer, path })
    if (nb.browse && nb.browse.peer === peer) {
      nb.browse = Object.assign({}, nb.browse, {
        path, loading: false,
        entries: (j && j.ok && Array.isArray(j.entries)) ? j.entries : null,
        err: (j && j.ok) ? '' : ((j && j.error) || '读取目录失败'),
      })
    }
  } catch (e) {
    if (nb.browse && nb.browse.peer === peer) nb.browse = Object.assign({}, nb.browse, { loading: false, err: e.message })
  }
  nbRender()
}
// 进入某个共享目录（芯片点击）
function nbOpenShare(peerId, si) {
  const p = (Array.isArray(nb.peers) ? nb.peers : []).find((x) => x.id === peerId)
  const s = p && Array.isArray(p.shares) ? p.shares[si] : null
  if (!s || s.exists === false) return
  nb.browse = { peer: peerId, peerName: p.name || peerId, root: s.path, path: s.path, loading: true, entries: null, err: '', preview: null, previewErr: '', previewLoading: false }
  nbListDir(peerId, s.path)
}
// 文件预览：POST /fishnet/api/read {peer, path, maxBytes:65536}（响应 {ok, path, size, truncated, content}）
async function nbOpenFile(peer, path) {
  nb.browse = Object.assign({}, nb.browse, { previewLoading: true, preview: null, previewErr: '' })
  nbRender()
  try {
    const j = await post('/fishnet/api/read', { peer, path, maxBytes: 65536 })
    if (nb.browse && nb.browse.peer === peer) {
      if (j && j.ok && typeof j.content === 'string') {
        nb.browse = Object.assign({}, nb.browse, { previewLoading: false, preview: { path, content: j.content, truncated: !!j.truncated } })
      } else {
        nb.browse = Object.assign({}, nb.browse, { previewLoading: false, previewErr: (j && j.error) || '读取失败' })
      }
    }
  } catch (e) {
    if (nb.browse && nb.browse.peer === peer) nb.browse = Object.assign({}, nb.browse, { previewLoading: false, previewErr: e.message })
  }
  nbRender()
}
document.getElementById('nb-box').addEventListener('click', (ev) => {
  const a = ev.target.closest('[data-nb-open],[data-nb-go],[data-nb-file],[data-nb-copy]')
  if (!a) return
  ev.preventDefault()
  if (a.dataset.nbOpen) return nbOpenShare(a.dataset.nbOpen, Number(a.dataset.nbShare))
  if (!nb.browse) return
  if (a.dataset.nbGo) return nbListDir(nb.browse.peer, decodeURIComponent(a.dataset.nbGo))
  if (a.dataset.nbFile) return nbOpenFile(nb.browse.peer, decodeURIComponent(a.dataset.nbFile))
  if (a.dataset.nbCopy) return copyText(decodeURIComponent(a.dataset.nbCopy))
})
document.getElementById('nb-refresh').onclick = () => { nb.browse = null; nbLoad() }
// ===== 网络自检（0.21.0 人类视图）=====
// GET /ui/doctor 可能耗时数秒（探测 HTTP/UDP）；结果缓存，重进页面不重复跑直到手动点「重新自检」。
let dcReport = null
const DC_ICON = { ok: '✔', warn: '⚠', fail: '✘', info: 'ℹ' }
const DC_COLOR = { ok: '#2e9e5b', warn: '#c77700', fail: '#d64545', info: 'var(--muted)' }
async function dcRun() {
  const btn = document.getElementById('dc-run')
  btn.disabled = true
  btn.textContent = '自检中…可能需要几秒'
  try {
    const r = await fetch('/ui/doctor'); const j = await r.json().catch(() => ({}))
    if (j && j.ok && j.report) { dcReport = j.report; msg('自检完成') }
    else msg('自检失败：' + ((j && j.error) || '未知错误'))
  } catch (e) { msg('自检失败：' + e.message) }
  btn.disabled = false
  renderDoctor()
}
// 汇总徽标：fail>0 红、warn>0 黄、全绿「局域网已就绪」
function dcBadge() {
  const s = (dcReport && dcReport.summary) || {}
  const fail = Number(s.fail) || 0
  const warn = Number(s.warn) || 0
  if (fail > 0) return '<span class="dc-badge" style="color:#d64545;border-color:#d64545">' + fail + ' 项失败</span>'
  if (warn > 0) return '<span class="dc-badge" style="color:#c77700;border-color:#c77700">' + warn + ' 项警告</span>'
  return '<span class="dc-badge" style="color:#2e9e5b;border-color:#2e9e5b">局域网已就绪</span>'
}
function renderDoctor() {
  const box = document.getElementById('dc-box')
  const btn = document.getElementById('dc-run')
  btn.textContent = dcReport ? '重新自检' : '开始自检'
  if (!dcReport) {
    box.innerHTML = '<div class="meta">点「开始自检」跑一次只读体检（网卡 / 服务探活 / UDP 广播自环 / 发现与配对）。</div>'
    return
  }
  const checks = Array.isArray(dcReport.checks) ? dcReport.checks : []
  const rows = checks.map((c) => {
    const lv = DC_ICON[c.level] ? c.level : 'info'
    return '<div class="dc-row"><span style="color:' + DC_COLOR[lv] + ';display:inline-block;width:18px;text-align:center">' + DC_ICON[lv] + '</span>' +
      '<span>' + nbEsc(c.name || c.id) + ' ' + nbEsc(c.summary || '') + '</span>' +
      (c.hint ? '<div class="dc-hint">' + nbEsc(c.hint) + '</div>' : '') + '</div>'
  }).join('') || '<div class="meta">没有检查结果</div>'
  box.innerHTML = dcBadge() +
    '<div class="meta" style="margin:6px 0">体检时间 ' + (dcReport.generatedAt ? new Date(dcReport.generatedAt).toLocaleString() : '–') +
    ' · 耗时 ' + (Number(dcReport.durationMs) || 0) + 'ms</div>' + rows
}
document.getElementById('dc-run').onclick = dcRun
// ===== 一键生成客户端（0.22.0 人类视图）=====
// POST /ui/client-build {flavor,role,minutes,profile,host|baseUrl} → 两平台一次性脚本；
// 与 DSH 面板（lib/client.js）行为/文案对齐：同一份角色说明与过期终态。
let cbBuild = null
let cbTimer = null
const CB_ONE_TIME = '两个下载链接共用同一个一次性令牌：只能在其中一台设备运行一次。'
const CB_EXPIRED = '邀请已过期：下载链接已失效，请重新生成。'
const CB_ROLE_COPY = { operator: '普通成员：浏览共享目录、跑常用命令；不能管理配对与端口', admin: '管理员：额外可批准配对、装插件、改端口（权限更大，慎发）' }
const CB_PLATFORM_LABEL = { linux: 'Linux', windows: 'Windows' }
const CB_DEVICE_TTL_COPY = { 0: '永久：配对长期有效', 7: '7 天后自动解除对端配对', 30: '30 天后自动解除对端配对', 90: '90 天后自动解除对端配对' }
const cbStatus = document.getElementById('cb-status')
function cbSetRoleCopy() {
  const el = document.getElementById('cb-role-copy')
  el.textContent = CB_ROLE_COPY[document.getElementById('cb-role').value] || ''
}
document.getElementById('cb-role').onchange = cbSetRoleCopy
cbSetRoleCopy()
function cbSetDeviceCopy() {
  const el = document.getElementById('cb-device-copy')
  el.textContent = CB_DEVICE_TTL_COPY[Number(document.getElementById('cb-device').value)] || ''
}
document.getElementById('cb-device').onchange = cbSetDeviceCopy
cbSetDeviceCopy()
function cbStopTick() { if (cbTimer) { clearInterval(cbTimer); cbTimer = null } }
function cbRender() {
  if (!cbBuild) { cbStatus.textContent = ''; return }
  const remain = cbBuild.expiresAt ? (new Date(cbBuild.expiresAt).getTime() - Date.now()) / 1000 : null
  if (remain != null && remain <= 0) {
    cbStopTick()
    cbStatus.innerHTML = '<div class="cb-expired">' + CB_EXPIRED + '</div>'
    return
  }
  const links = ['linux', 'windows'].map((p) =>
    '<a class="cb-dl" href="' + nbEsc(cbBuild.downloads && cbBuild.downloads[p] || '') + '" download>下载 ' + CB_PLATFORM_LABEL[p] + ' 脚本</a>').join(' ')
  const trustLine = Number(cbBuild.deviceTtlDays) > 0 && cbBuild.peerExpiresAt
    ? '<div class="meta">设备信任到 ' + new Date(cbBuild.peerExpiresAt).toLocaleString() + ' · 到期自动解除配对（与下载链接有效期分开）</div>'
    : ''
  cbStatus.innerHTML = '<div>已生成 ' + nbEsc(cbBuild.flavor) + ' · ' + nbEsc(cbBuild.role) + ' · v' + nbEsc(cbBuild.packageVersion) + ' · 包 ' + nbSize(cbBuild.packageSize) + '</div>' +
    '<div class="meta">剩余有效期 ' + lobbyRemain(cbBuild.expiresAt) + ' · ' + CB_ONE_TIME + '</div>' +
    trustLine +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">' + links + '</div>'
}
document.getElementById('cb-form').addEventListener('submit', async (ev) => {
  ev.preventDefault()
  const btn = document.getElementById('cb-run')
  btn.disabled = true; btn.textContent = '生成中…'
  try {
    const body = {
      flavor: document.getElementById('cb-flavor').value,
      role: document.getElementById('cb-role').value,
      minutes: Number(document.getElementById('cb-minutes').value) || 30,
      deviceTtlDays: Number(document.getElementById('cb-device').value) || 0,
      profile: document.getElementById('cb-profile').value.trim() || 'web',
    }
    const hm = document.getElementById('cb-host').value.trim()
    if (hm) {
      if (/^https?:\/\//i.test(hm)) body.baseUrl = hm
      else body.host = hm
    }
    const j = await post('/ui/client-build', body)
    if (j && j.ok) {
      cbBuild = j
      cbRender()
      cbStopTick(); cbTimer = setInterval(cbRender, 1000)
    } else {
      cbStatus.innerHTML = '<div class="cb-expired">生成失败：' + nbEsc((j && j.error) || '未知错误') + '</div>'
    }
  } catch (e) {
    cbStatus.innerHTML = '<div class="cb-expired">生成失败：' + nbEsc(e.message) + '</div>'
  }
  btn.disabled = false; btn.textContent = '生成客户端'
})
// ===== 总览网卡行（向前兼容：/fishnet/api/status 无 nics 字段时整行不渲染）=====
async function loadNics() {
  try {
    const r = await fetch('/fishnet/api/status'); const j = await r.json().catch(() => ({}))
    const el = document.getElementById('nics')
    if (!el) return
    const nics = j && Array.isArray(j.nics) ? j.nics.filter((n) => n && n.address) : null
    if (!nics || !nics.length) { el.textContent = ''; el.style.display = 'none'; return }
    el.style.display = ''
    el.textContent = '网卡：' + nics.map((n) => (n.name || '?') + ' ' + n.address).join(' · ')
  } catch { /* 状态读不到就保持隐藏 */ }
}
renderLobby()
clearInterval(lobbyTimer)
lobbyTimer = setInterval(renderLobby, 3000)
load(); setInterval(load, 3000)
loadPending(); setInterval(loadPending, 3000)
nbLoad(); renderDoctor(); loadNics()
</script>
</html>`
