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
</style>
<h1>fishnet 局域网互联</h1>
<p class="sub">同网段 DSH 自动发现；配对后可用 fishnet_exec / read / write 互相操作。</p>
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
<div class="card">
  <div class="row"><div><div class="name">用配对码确认</div><div class="meta">对方发起配对后，把 6 位码填这里</div></div>
    <div style="display:flex;gap:8px"><input id="code" maxlength="6" placeholder="123456"><button id="accept">确认</button></div></div>
</div>
<div class="card" id="lobby-card">
  <div class="name">临时大厅</div>
  <div class="meta">短码进入 · 最小权限 · 散场即焚（默认 status/http，可选 stream）。</div>
  <div id="lobby-box" style="margin-top:8px">加载中…</div>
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
  document.getElementById('invite-exp').textContent = iv.expiresAt ? '有效期至 ' + iv.expiresAt : ''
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
renderLobby()
clearInterval(lobbyTimer)
lobbyTimer = setInterval(renderLobby, 3000)
load(); setInterval(load, 3000)
loadPending(); setInterval(loadPending, 3000)
</script>
</html>`
