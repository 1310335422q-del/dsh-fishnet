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
load(); setInterval(load, 3000)
loadPending(); setInterval(loadPending, 3000)
</script>
</html>`
