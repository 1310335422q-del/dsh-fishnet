// fishnet 面板 · 网页半边
// 左侧栏一项（sidebar.panellist）+ 一页面板（main），取数走宿主同源路由 /fishnet/api/*。
window.__ModuleLoader__.load({
  id: 'dsh-fishnet',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const inject = ['slots']
    const PANEL_ID = 'fishnet'
    const API = '/fishnet/api'
    const CSS = [
      '.fn-root{box-sizing:border-box;height:100%;overflow:auto;padding:20px 24px 44px;font-size:13px;line-height:1.62;color:var(--dsw-alias-label-primary,#1f2328);background:var(--dsw-alias-bg-base,transparent)}',
      '.fn-root *{box-sizing:border-box}',
      '.fn-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;padding-bottom:12px;border-bottom:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.2))}',
      '.fn-title{font-size:16px;font-weight:600}',
      '.fn-sub{font-size:12px;opacity:.6;margin-top:2px}',
      '.fn-pill{display:inline-flex;align-items:center;gap:6px;height:22px;padding:0 9px;border-radius:999px;border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.25));font-size:11.5px;opacity:.85;white-space:nowrap}',
      '.fn-dot{width:6px;height:6px;border-radius:50%;background:#999;flex:none}',
      '.fn-dot.on{background:#2e9e5b}.fn-dot.off{background:#d64545}',
      '.fn-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(132px,1fr));gap:9px;margin:16px 0 20px}',
      '.fn-card{border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.2));border-radius:9px;padding:10px 12px;background:var(--dsw-alias-bg-l1,rgba(127,127,127,.04))}',
      '.fn-card-k{font-size:11.5px;opacity:.55}',
      '.fn-card-v{font-size:19px;font-weight:600;font-variant-numeric:tabular-nums;margin-top:1px}',
      '.fn-sec{margin:0 0 20px}',
      '.fn-sec-h{display:flex;align-items:baseline;gap:8px;margin:0 0 7px;font-weight:600}',
      '.fn-sec-x{font-size:11.5px;opacity:.55;margin-left:auto;font-weight:400}',
      '.fn-tbl{width:100%;border-collapse:collapse;font-size:12.5px}',
      '.fn-tbl th{text-align:left;font-weight:500;opacity:.55;font-size:11.5px;padding:6px 10px 6px 0;border-bottom:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.2));white-space:nowrap}',
      '.fn-tbl td{padding:7px 10px 7px 0;border-bottom:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.14));vertical-align:middle}',
      '.fn-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px}',
      '.fn-tag{display:inline-block;font-size:11px;padding:1px 7px;border-radius:5px;border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.3));opacity:.8}',
      '.fn-tag.ok{color:#2e9e5b;border-color:#2e9e5b;opacity:1}',
      '.fn-tag.no{color:#d64545;border-color:#d64545;opacity:1}',
      '.fn-btn{appearance:none;height:25px;padding:0 10px;border-radius:7px;border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.3));background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}',
      '.fn-btn:hover{background:rgba(127,127,127,.12)}',
      '.fn-btn:disabled{opacity:.45;cursor:default}',
      '.fn-btn.pri{border-color:#4b8bf5;color:#4b8bf5}',
      '.fn-input,.fn-ta{width:100%;padding:6px 9px;border-radius:7px;border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.3));background:transparent;color:inherit;font:inherit;font-size:12.5px}',
      '.fn-input{height:28px}',
      '.fn-ta{min-height:66px;resize:vertical;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}',
      '.fn-input:focus,.fn-ta:focus{outline:none;border-color:#4b8bf5}',
      '.fn-form{display:grid;gap:9px;max-width:560px}',
      '.fn-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
      // 计数角标（旧 .fn-dot 与状态小圆点重名，改为 .fn-count 避免两条同名规则互相覆盖）
      '.fn-count{display:inline-block;min-width:16px;height:16px;line-height:16px;padding:0 4px;border-radius:8px;background:#e5484d;color:#fff;font-size:10.5px;text-align:center;margin-left:6px;vertical-align:middle}',
      // 一键生成客户端：字段 / 下拉 / 大号主操作（≥36px 触达）/ 可下载锚点按钮
      '.fn-field{display:grid;gap:3px;min-width:0}',
      '.fn-select{height:32px;padding:0 8px;border-radius:7px;border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.3));background:transparent;color:inherit;font:inherit;font-size:12.5px;max-width:100%}',
      '.fn-select:focus{outline:none;border-color:#4b8bf5}',
      '.fn-btn-lg{height:36px;padding:0 14px;font-size:13px}',
      '.fn-a-btn{display:inline-flex;align-items:center;text-decoration:none}',
      '.fn-pre{margin:8px 0 0;padding:9px 10px;border-radius:7px;border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.2));font:11.5px/1.55 ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-word;max-height:260px;overflow:auto;opacity:.9}',
      '.fn-empty{opacity:.55;font-size:12.5px;padding:10px 0}',
      '.fn-sub2{margin:8px 0 4px}',
      '.fn-k{font-weight:600;font-size:12.5px;margin-bottom:4px}',
      '.fn-k2{font-size:12px;opacity:.7;margin:8px 0 4px}',
      '.fn-muted{opacity:.55;font-size:12px;line-height:1.5}',
      '.fn-num{font-variant-numeric:tabular-nums;text-align:right}',
      '.fn-err{color:#d64545;font-size:12px;margin:6px 0 0}',
      // 事件流卡片（SSE 实时推送）
      '.fn-feed{display:grid;gap:4px;max-width:640px}',
      '.fn-feed-row{display:flex;gap:8px;align-items:baseline;font-size:12px;min-width:0}',
      '.fn-feed-seq{opacity:.55;flex:none;font-variant-numeric:tabular-nums}',
      '.fn-feed-text{opacity:.85;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      // 临时大厅：大字号等宽大厅码（点击复制）
      '.fn-lobby-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:40px;font-weight:700;letter-spacing:.35em;cursor:pointer;color:#4b8bf5;user-select:all;line-height:1.3}',
      '.fn-lobby-hint{font-size:11.5px;opacity:.55;font-weight:400;letter-spacing:0}',
      // 网络邻居（0.21.0）：共享芯片 / 读写角标 / 面包屑 / 文件预览
      '.fn-nb-chip{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 9px;border-radius:7px;border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.3));background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer;white-space:nowrap;margin:0 6px 6px 0}',
      '.fn-nb-chip:hover{background:rgba(127,127,127,.12)}',
      '.fn-nb-chip.off{opacity:.45;cursor:default}',
      '.fn-nb-badge{display:inline-block;font-size:10px;line-height:15px;padding:0 4px;border-radius:4px;border:1px solid currentColor;opacity:.65}',
      '.fn-nb-badge.ok{color:#2e9e5b;border-color:#2e9e5b;opacity:1}',
      '.fn-nb-peer{padding:6px 0;border-bottom:1px solid rgba(127,127,127,.12)}',
      '.fn-nb-peer:last-child{border-bottom:0}',
      // 网络自检（0.21.0）：检查行 / hint / 汇总徽标
      '.fn-tag.warn{color:#c77700;border-color:#c77700;opacity:1}',
      '.fn-dc-row{display:grid;grid-template-columns:18px 1fr;gap:1px 8px;padding:6px 0;border-bottom:1px solid rgba(127,127,127,.12);align-items:baseline}',
      '.fn-dc-row:last-child{border-bottom:0}',
      '.fn-dc-icon{text-align:center;font-size:13px}',
      '.fn-dc-hint{grid-column:2;opacity:.55;font-size:11.5px;word-break:break-word}',
    ].join('\n')
    function api(path, body) {
      const opt = body === undefined
        ? { method: 'GET' }
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      return fetch(API + path, opt).then(async (r) => {
        const text = await r.text()
        try {
          return JSON.parse(text)
        } catch {
          return { ok: false, error: text.slice(0, 200) || ('HTTP ' + r.status) }
        }
      })
    }
    // 浏览器所在时区就是用户手机的时区；服务端容器通常是 UTC，不能再把 ISO 串直接切出来显示。
    const LOCAL_TZ = (() => {
      try { return Intl.DateTimeFormat().resolvedOptions().timeZone || '' } catch { return '' }
    })()
    const pad2 = (n) => String(n).padStart(2, '0')
    function fmtLocal(value) {
      const d = value instanceof Date ? value : new Date(value)
      if (!Number.isFinite(d.getTime())) return String(value == null ? '' : value)
      return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
    }
    function fmtAgo(ts) {
      if (!ts) return ''
      const s = Math.max(0, Math.round((Date.now() - Number(ts)) / 1000))
      if (s < 60) return `${s} 秒前`
      if (s < 3600) return `${Math.round(s / 60)} 分钟前`
      return `${Math.round(s / 3600)} 小时前`
    }
    // 剩余有效期格式化（秒 → 「x分y秒」）
    function fmtRemain(sec) {
      const s = Math.max(0, Math.floor(sec))
      const hh = Math.floor(s / 3600)
      const mm = Math.floor((s % 3600) / 60)
      const ss = s % 60
      if (hh) return `${hh}小时${mm}分`
      if (mm) return `${mm}分${ss}秒`
      return `${ss}秒`
    }
    // 文件大小格式化（B/KB/MB/GB/TB；非法值统一 '–'）
    function fmtSize(n) {
      const b = Number(n)
      if (!Number.isFinite(b) || b < 0) return '–'
      if (b < 1024) return `${b} B`
      const units = ['KB', 'MB', 'GB', 'TB']
      let v = b
      let i = -1
      do { v /= 1024; i += 1 } while (v >= 1024 && i < units.length - 1)
      return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
    }
    // 目录下钻拼路径：兼容 POSIX 与 Windows（root 可能以 / 或 \ 结尾）
    function joinPath(base, name) {
      const b = String(base || '')
      const n = String(name || '')
      if (!b) return n
      if (!n) return b
      return /[\\/]$/.test(b) ? b + n : `${b}/${n}`
    }
    // 总览网卡行：消费 /status 的 nics:[{name,address,family}]；字段缺失/为空整行不渲染（向前兼容）
    function nicsLine(st) {
      const nics = st && Array.isArray(st.nics) ? st.nics : null
      if (!nics || !nics.length) return null
      const shown = nics
        .filter((n) => n && n.address)
        .map((n) => `${n.name || '?'} ${n.address}`)
      if (!shown.length) return null
      return h('div', { className: 'fn-sub', title: '本机网卡（只读，来自 /status 的 nics）' }, `网卡：${shown.join(' · ')}`)
    }
    function FishnetIcon() {
      return h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': 'true' },
        h('circle', { cx: 8, cy: 3.2, r: 1.5, fill: 'currentColor' }),
        h('circle', { cx: 3.2, cy: 11.4, r: 1.5, fill: 'currentColor' }),
        h('circle', { cx: 12.8, cy: 11.4, r: 1.5, fill: 'currentColor' }),
        h('path', {
          d: 'M8 4.7v2.6M7.2 7.3 4.1 10.2M8.8 7.3l3.1 2.9',
          stroke: 'currentColor',
          strokeWidth: 1.1,
          fill: 'none',
          strokeLinecap: 'round',
        }))
    }
    function Card(props) {
      return h('div', { className: 'fn-card' },
        h('div', { className: 'fn-card-k' }, props.k),
        h('div', { className: 'fn-card-v' }, props.v),
        props.hint ? h('div', { className: 'fn-card-k', style: { marginTop: 2 } }, props.hint) : null)
    }
    function portCard(state) {
      const p = state.ports || {}
      const cur = p.status || {}
      const busy = state.busy === 'ports'
      return h('div', { className: 'fn-card', style: { marginBottom: 10 } },
        h('div', { className: 'fn-k' }, '端口'),
        h('div', { className: 'fn-muted' },
          `服务 ${cur.servicePort || '–'} · 发现 ${cur.discoveryPort || '–'} · 面板走同源 /fishnet/api（不占额外端口）`),
        h('div', { className: 'fn-row', style: { marginTop: 8 } },
          h('input', {
            className: 'fn-input',
            style: { width: 110 },
            placeholder: '服务端口',
            value: p.svc,
            onChange: (e) => state.onSvc(e.target.value),
          }),
          h('input', {
            className: 'fn-input',
            style: { width: 110 },
            placeholder: '发现端口',
            value: p.disc,
            onChange: (e) => state.onDisc(e.target.value),
          }),
          h('button', { className: 'fn-btn pri', disabled: busy, onClick: state.onApplyPorts }, busy ? '切换中…' : '应用并重启监听'),
          p.msg ? h('span', { className: 'fn-muted' }, p.msg) : null),
        h('div', { className: 'fn-muted', style: { marginTop: 6 } },
          '服务端口被占用会自动往后顺延；改完对端要等下一轮广播（5 秒）才会用新端口连过来。'),
        cur.peers && cur.peers.length > 0
          ? h('div', { className: 'fn-muted', style: { marginTop: 4 } },
            '对端端口：' + cur.peers.map((x) => `${x.name || x.id.slice(0, 6)}:${x.port}`).join(' · '))
          : null)
    }
    function bootIssue(st) {
      const boot = st && st.boot
      if (!boot || typeof boot !== 'object') return ''
      const bad = Object.entries(boot).filter(([, v]) => v && v.ok === false)
      return bad.length ? bad.map(([k, v]) => `${k}: ${v.error || '失败'}`).join('；') : ''
    }
    /**
     * 事件流卡片：SSE 实时推送（/fishnet/api/stream/events?stream=watch）。
     * 不参与 8s 轮询——服务端推一条刷一条；断线由 EventSource 原生自动重连，
     * 重连请求带 Last-Event-ID，服务端据此续传，不漏不重。
     */
    function streamFeed() {
      const [items, setItems] = React.useState([])
      // connecting → open（已连接）/ retry（断线等原生重连）/ disabled（服务端 404/403）
      const [conn, setConn] = React.useState('connecting')
      React.useEffect(() => {
        let es = null
        let alive = true
        const onMsg = (m) => {
          let ev = null
          try { ev = JSON.parse(m.data) } catch { /* 坏帧直接丢 */ }
          if (!ev) return
          setItems((prev) => [{
            seq: ev.seq,
            kind: ev.kind || '',
            text: ev.title || ev.text || '',
          }, ...prev].slice(0, 20))
        }
        try {
          // EventSource 不走 api() 封装：原生对象 + 原生重连，直接用相对路径。
          es = new EventSource(API + '/stream/events?stream=watch&cursor=0')
          es.addEventListener('open', () => { if (alive) setConn('open') })
          es.addEventListener('message', onMsg)
          es.addEventListener('error', () => {
            if (!alive) return
            // readyState CLOSED(2) = 服务端明确拒绝（404 未配置 / 403 白名单外），
            // 原生不会再重连，卡片降级成"未启用"；其余错误等原生自动重连。
            setConn(es.readyState === 2 ? 'disabled' : 'retry')
          })
        } catch {
          setConn('disabled')
        }
        return () => {
          alive = false
          if (es) { try { es.close() } catch { /* 已关 */ } }
        }
      }, [])
      const connected = conn === 'open'
      const label = connected ? '已连接' : conn === 'disabled' ? '未启用' : conn === 'retry' ? '重连中' : '连接中'
      return h('div', { className: 'fn-sec' },
        h('div', { className: 'fn-sec-h' }, '事件流',
          h('span', { className: 'fn-sec-x' }, `${connected ? '●' : '○'}${label} · watch`)),
        conn === 'disabled'
          ? h('div', { className: 'fn-empty' }, '事件流未启用（配置 streamAllow）')
          : items.length === 0
            ? h('div', { className: 'fn-empty' }, '暂无事件（对端 agent 通过 stream/append 写入）')
            : h('div', { className: 'fn-feed' }, items.map((it, i) => h('div', { className: 'fn-feed-row', key: `${it.seq || 0}-${i}` },
              h('span', { className: 'fn-mono fn-feed-seq' }, `#${it.seq || '?'}`),
              h('span', { className: 'fn-tag' }, it.kind || 'event'),
              h('span', { className: 'fn-feed-text' }, String(it.text || '').slice(0, 80) || '(无摘要)')))))
    }
    function head(st, statusError) {
      // 这里的"状态"指本机 fishnet 服务是否可读；对端数量是另一件事。
      // 旧版把 online>0 当作总开关，没有对端时整块显示"离线"，误导性很强。
      const loaded = !!st && !statusError
      const cls = loaded ? 'on' : statusError ? 'off' : ''
      const pill = statusError
        ? '状态读取失败'
        : st
          ? `服务运行中 · 在线 ${st.online} · 已配对 ${st.paired}`
          : '读取状态中…'
      return h('div', { className: 'fn-head' },
        h('div', null,
          h('div', { className: 'fn-title' }, 'fishnet 局域网互联'),
          h('div', { className: 'fn-sub' },
            st
              ? `${st.name} · ${String(st.id || '').slice(0, 8)} · 服务 ${st.port} · 发现 ${st.discoveryPort}`
              : '读取状态中…')),
        h('div', { className: 'fn-pill' },
          h('span', { className: 'fn-dot ' + cls }),
          pill))
    }
    function grid(st) {
      const jobsList = Array.isArray(st && st.jobs) ? st.jobs : []
      const running = jobsList.filter((j) => j.state === 'running').length
      const tunnels = Array.isArray(st && st.tunnels) ? st.tunnels : []
      return h('div', { className: 'fn-grid' },
        h(Card, { k: '在线设备', v: st ? st.online : '–', hint: st ? '发现或最近通信' : '' }),
        h(Card, { k: '已配对', v: st ? st.paired : '–' }),
        h(Card, { k: '版本', v: st ? st.version : '–' }),
        h(Card, { k: '审计', v: st ? (st.audit ? '开' : '关') : '–' }),
        h(Card, { k: '隧道', v: st ? tunnels.length : '–', hint: st ? 'config.tunnels' : '' }),
        h(Card, { k: '运行任务', v: st ? running : '–', hint: st && jobsList.length ? `共 ${jobsList.length} 条` : '' }))
    }
    const JOB_TERMINAL = ['exited', 'killed', 'failed']
    function tunnelJobName(t) {
      const base = String((t && t.script) || '').split('/').pop()
      const args = Array.isArray(t && t.args) ? t.args.map(String) : []
      return `tunnel:${base}${args.length ? ' ' + args.join(' ') : ''}`.slice(0, 64)
    }
    function tunnelsAndJobs(st, state) {
      const jobsList = Array.isArray(st && st.jobs) ? st.jobs : []
      // 只把运行中的任务铺在表格里，已结束的历史任务不刷屏
      const activeJobs = jobsList.filter((j) => !JOB_TERMINAL.includes(String(j.state)))
      const tunnels = Array.isArray(st && st.tunnels) ? st.tunnels : []
      const bt = st && st.builtinTunnel
      const runningFor = (name) => jobsList.find((j) => j.name === name && !JOB_TERMINAL.includes(String(j.state)))
      const tunnelRows = tunnels.map((t) => {
        const name = tunnelJobName(t)
        const job = runningFor(name)
        return h('tr', { key: name },
          h('td', { className: 'fn-mono' }, name.replace(/^tunnel:/, '')),
          h('td', null, job ? h('span', { className: 'fn-tag ok' }, '运行中') : h('span', { className: 'fn-tag no' }, '未运行')),
          h('td', { className: 'fn-mono' }, job ? String(job.pid || '–') : '–'),
          h('td', null, h('button', { className: 'fn-btn', disabled: !!state.busy, onClick: () => state.onRestartTunnel(name) }, '重启')))
      })
      const jobRows = activeJobs.map((j) => h('tr', { key: j.jobId },
        h('td', null, j.name || j.jobId),
        h('td', { className: 'fn-mono' }, String(j.jobId || '')),
        h('td', null, h('span', { className: 'fn-tag ' + (j.state === 'running' ? 'ok' : 'no') }, String(j.state || ''))),
        h('td', { className: 'fn-mono' }, String(j.pid || '–')),
        h('td', null, fmtAgo(j.startedAt) || '–'),
        h('td', null, !JOB_TERMINAL.includes(String(j.state))
          ? h('button', { className: 'fn-btn', disabled: !!state.busy, onClick: () => state.onStopJob(j.jobId) }, '停止')
          : null)))
      const builtinBlock = bt ? h('div', { style: { marginTop: 10 } },
        h('div', { className: 'fn-sec-x' }, '内置隧道（fishnet 自带 ssh 看护）'),
        h('table', { className: 'fn-tbl' },
          h('tbody', null,
            h('tr', null, h('th', null, '状态'), h('td', null,
              (bt.procs && bt.procs.length)
                ? h('span', { className: 'fn-tag ok' }, '运行中')
                : h('span', { className: 'fn-tag no' }, '未运行'))),
            h('tr', null, h('th', null, '进程'), h('td', { className: 'fn-mono' },
              (bt.procs && bt.procs.length) ? bt.procs.map((p) => p.pid || '?').join(', ') : '–')),
            h('tr', null, h('th', null, '本地端口'), h('td', null,
              (bt.portsUp && bt.portsUp.length) ? bt.portsUp.join(', ') : '未监听')),
            (bt.forwards && bt.forwards.length) ? h('tr', null, h('th', null, '转发'), h('td', null,
              bt.forwards.map((f) => h('div', { className: 'fn-mono', key: f }, f)))) : null,
            bt.checkedAt ? h('tr', null, h('th', null, '检查'), h('td', null, fmtAgo(bt.checkedAt) || '')) : null
          ))) : null
      if (!tunnels.length && !jobsList.length && !bt) return null
      return h('div', { className: 'fn-sec' },
        h('div', { className: 'fn-sec-h' }, '隧道与任务',
          h('span', { className: 'fn-sec-x' }, '由 fishnet Job 管理器托管；断线由脚本自动重连')),
        tunnels.length
          ? h('table', { className: 'fn-tbl' },
            h('thead', null, h('tr', null, h('th', null, '隧道'), h('th', null, '状态'), h('th', null, 'pid'), h('th', null, ''))),
            h('tbody', null, tunnelRows))
          : null,
        activeJobs.length
          ? h('table', { className: 'fn-tbl', style: { marginTop: 10 } },
            h('thead', null, h('tr', null, h('th', null, '任务'), h('th', null, 'jobId'), h('th', null, '状态'), h('th', null, 'pid'), h('th', null, '启动'), h('th', null, ''))),
            h('tbody', null, jobRows))
          : h('div', { className: 'fn-empty' }, '暂无本机任务'),
        jobsList.length > activeJobs.length
          ? h('div', { className: 'fn-sec-x', style: { marginTop: 6 } }, `已隐藏 ${jobsList.length - activeJobs.length} 个已结束任务`)
          : null,
        builtinBlock)
    }
    function devices(peers, pairedList, state, onPick) {
      // 发现列表之外，把已配对但这次没被广播发现的设备也列出来（最近通信过就标在线）。
      const rows = []
      const seen = new Set()
      for (const p of peers) {
        seen.add(p.id)
        rows.push({ ...p, online: p.online !== false, paired: !!p.paired })
      }
      for (const p of pairedList) {
        if (seen.has(p.id)) continue
        rows.push({
          id: p.id,
          name: p.name || '(未命名)',
          host: '',
          port: 0,
          rttMs: null,
          paired: true,
          online: !!p.online,
          lastSeenAt: p.lastSeenAt || null,
        })
      }
      const seedForm = h('div', { className: 'fn-row', style: { marginTop: 8 } },
        h('input', {
          className: 'fn-input',
          style: { width: 190 },
          placeholder: '主机:端口，如 192.168.1.18:39700',
          value: state.seed,
          onChange: (e) => state.setSeed(e.target.value),
        }),
        h('button', { className: 'fn-btn', disabled: !!state.busy || !state.seed.trim(), onClick: state.onSeed },
          state.busy === 'seed' ? '添加中…' : '手动添加设备'))
      return h('div', { className: 'fn-sec' },
        h('div', { className: 'fn-sec-h' }, '设备',
          h('span', { className: 'fn-sec-x' }, 'UDP 广播发现，5 秒一次；广播不到时手动添加')),
        rows.length === 0
          ? h('div', { className: 'fn-empty' }, '暂无设备。确认两端在同一网段，且对端 fishnet 在跑。')
          : h('table', { className: 'fn-tbl' },
            h('thead', null, h('tr', null,
              h('th', null, '名称'),
              h('th', null, '地址'),
              h('th', null, '延迟'),
              h('th', null, '状态'),
              h('th', null, ''))),
            h('tbody', null, rows.map((p) => h('tr', { key: p.id },
              h('td', null, p.name || '(未命名)'),
              h('td', { className: 'fn-mono' }, p.host ? `${p.host}:${p.port}` : '—'),
              h('td', { className: 'fn-mono', title: p.ageMs == null ? '' : `心跳 ${p.ageMs}ms` }, p.rttMs == null ? '—' : `${p.rttMs}ms`),
              h('td', null,
                p.online
                  ? h('span', { className: 'fn-tag ok' }, p.paired ? '已配对 · 在线' : '在线')
                  : h('span', { className: 'fn-tag no', title: p.lastSeenAt ? `最后通信 ${fmtLocal(p.lastSeenAt)}` : '' },
                    p.paired ? `已配对 · 离线${p.lastSeenAt ? '（' + fmtAgo(p.lastSeenAt) + '）' : ''}` : '离线')),
              h('td', null, h('button', { className: 'fn-btn', onClick: () => onPick(p.id) }, '选中')))))),
        seedForm)
    }
    function pairForm(state) {
      const busy = state.busy
      const incoming = state.pendingRequests || []
      return h('div', { className: 'fn-sec' },
        h('div', { className: 'fn-sec-h' }, '配对'),
        incoming.length > 0
          ? h('div', { className: 'fn-form' },
              h('div', { className: 'fn-sec-h' }, '待处理的配对申请'),
              incoming.map((pr) => h('div', { className: 'fn-row', key: pr.id },
                h('span', { style: { flex: 1 } }, `${pr.name || pr.id}`),
                h('button', {
                  className: 'fn-btn pri',
                  disabled: !!busy,
                  onClick: () => state.onAcceptRequest(pr.id),
                }, busy === 'accept-request' ? '接受中…' : '接受'),
                h('button', {
                  className: 'fn-btn',
                  disabled: !!busy,
                  onClick: () => state.onDeclineRequest(pr.id),
                }, '拒绝'))))
          : null,
        h('div', { className: 'fn-form' },
          h('input', {
            className: 'fn-input',
            placeholder: '设备 id（也可从上面点「选中」）',
            value: state.peer,
            onChange: (e) => state.setPeer(e.target.value),
          }),
          h('div', { className: 'fn-row' },
            h('button', {
              className: 'fn-btn pri',
              disabled: !!busy || !state.peer,
              onClick: state.onPair,
            }, busy === 'pair' ? '发送中…' : '发送配对申请'),
            h('input', {
              className: 'fn-input',
              style: { flex: 1, minWidth: 140 },
              placeholder: '或输入对端给的 6 位码（旧流程）',
              value: state.code,
              onChange: (e) => state.setCode(e.target.value),
            }),
            h('button', {
              className: 'fn-btn',
              disabled: !!busy || !state.code.trim(),
              onClick: state.onAccept,
            }, busy === 'accept' ? '提交中…' : '接受配对码'),
            h('button', {
              className: 'fn-btn',
              disabled: !!busy || !state.peer,
              onClick: state.onUnpair,
            }, '解除配对')),
        // 追加：邀请区（块 A 创建邀请二维码 / 块 B 扫码或粘贴加入）
        inviteBlocks(state)))
    }
    // ===== 邀请配对：弹窗 / 二维码 / 扫码 =====

    // 复制文本：优先 navigator.clipboard，其次 execCommand 兜底，最后提示手动复制
    async function copyText(text, setMsg) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text)
          setMsg('已复制')
          return
        }
        throw new Error('no clipboard api')
      } catch {
        try {
          const ta = document.createElement('textarea')
          ta.value = text
          ta.style.position = 'fixed'
          ta.style.opacity = '0'
          document.body.appendChild(ta)
          ta.select()
          const ok = document.execCommand('copy')
          document.body.removeChild(ta)
          if (!ok) throw new Error('execCommand copy 失败')
          setMsg('已复制')
        } catch {
          // 最终降级：把内容亮出来让用户手动选中复制
          setMsg('自动复制失败，请手动选中复制：' + text)
        }
      }
    }

    // 配对申请弹窗：出现未被「稍后处理」忽略的申请时居中遮罩弹出，
    // 允许/拒绝直接复用 pairForm 现有的 onAcceptRequest / onDeclineRequest handler。
    function pairRequestModal(state) {
      const list = state.modalRequests || []
      if (!list.length) return null
      return h('div', {
        role: 'dialog',
        style: {
          position: 'fixed',
          left: 0,
          right: 0,
          top: 0,
          bottom: 0,
          zIndex: 9999,
          background: 'rgba(0,0,0,.45)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        },
      },
        h('div', {
          style: {
            minWidth: 280,
            maxWidth: '86vw',
            maxHeight: '72vh',
            overflow: 'auto',
            padding: '14px 16px 16px',
            borderRadius: 12,
            background: 'var(--dsw-alias-bg-l1,#fff)',
            color: 'var(--dsw-alias-label-primary,#1f2328)',
            border: '1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.3))',
            boxShadow: '0 14px 44px rgba(0,0,0,.28)',
          },
        },
          h('div', { className: 'fn-sec-h', style: { margin: '0 0 4px' } },
            '配对申请',
            h('span', { className: 'fn-sec-x' }, '以下设备请求与本机配对')),
          list.map((pr) => h('div', { className: 'fn-row', key: pr.id, style: { marginTop: 8 } },
            h('span', { style: { flex: 1, minWidth: 0, wordBreak: 'break-all' } }, pr.name || pr.id),
            h('button', {
              className: 'fn-btn pri',
              disabled: !!state.busy,
              onClick: () => state.onAcceptRequest(pr.id),
            }, state.busy === 'accept-request' ? '接受中…' : '允许'),
            h('button', {
              className: 'fn-btn',
              disabled: !!state.busy,
              onClick: () => state.onDeclineRequest(pr.id),
            }, '拒绝'))),
          h('div', { className: 'fn-row', style: { marginTop: 14, justifyContent: 'flex-end' } },
            h('button', { className: 'fn-btn', onClick: state.onLaterRequest }, '稍后处理'))))
    }

    function scanErrorText(e) {
      const name = String(e && e.name || '')
      const insecure = typeof window !== 'undefined' && window.isSecureContext === false
      if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
        return '摄像头权限被拒绝。请在浏览器/系统设置里允许相机，或改用“拍照扫码”/直接粘贴邀请链接。'
      }
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return '没有找到摄像头，请改用“拍照扫码”或粘贴链接。'
      if (name === 'NotReadableError' || name === 'TrackStartError') return '摄像头被其他应用占用或无法启动，请改用“拍照扫码”。'
      if (insecure) return '当前页面不是 HTTPS/本机地址，浏览器禁止网页直接打开摄像头；请用“拍照扫码”或粘贴链接。'
      if (name === 'InsecureContextError' || typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
        return '当前浏览器/页面不支持直接扫码，请用“拍照扫码”或粘贴链接。'
      }
      return '摄像头启动失败：' + String(e && e.message ? e.message : e)
    }

    async function makeQrDetector() {
      const BD = window.BarcodeDetector
      if (!BD) throw new Error('当前浏览器不支持二维码识别，请粘贴邀请链接')
      return new BD({ formats: ['qr_code'] })
    }

    async function decodeQrImage(file) {
      const detector = await makeQrDetector()
      const url = URL.createObjectURL(file)
      const img = new Image()
      try {
        await new Promise((resolve, reject) => {
          img.onload = resolve
          img.onerror = () => reject(new Error('图片加载失败，请重拍或粘贴邀请链接'))
          img.src = url
        })
        const codes = await detector.detect(img)
        const hit = (codes || []).find((c) => c.rawValue)
        return hit ? hit.rawValue : ''
      } finally {
        URL.revokeObjectURL(url)
      }
    }

    // 不依赖 getUserMedia 的扫码兜底：让系统相机拍一张，再交给 BarcodeDetector。
    // DSH WebView/不支持安全上下文的页面无法直接开摄像头时仍可完成配对。
    function photoScannerButton({ disabled, onBeforePick, onResult }) {
      const inputRef = React.useRef(null)
      const [err, setErr] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const pick = () => {
        if (busy || disabled) return
        if (onBeforePick) onBeforePick()
        if (inputRef.current) {
          inputRef.current.value = ''
          inputRef.current.click()
        }
      }
      const onFile = async (e) => {
        const file = e.target.files && e.target.files[0]
        if (!file) return
        setBusy(true)
        setErr('')
        try {
          const text = await decodeQrImage(file)
          if (!text) {
            setErr('没有识别到二维码，请重拍或粘贴邀请链接')
            return
          }
          onResult(text)
        } catch (e2) {
          setErr(String(e2 && e2.message ? e2.message : e2))
        } finally {
          setBusy(false)
          if (inputRef.current) inputRef.current.value = ''
        }
      }
      return h('div', { style: { display: 'inline-flex', flexDirection: 'column', gap: '4px' } },
        h('input', { ref: inputRef, type: 'file', accept: 'image/*', capture: 'environment', style: { display: 'none' }, onChange: onFile }),
        h('button', { className: 'fn-btn', disabled: busy || disabled, onClick: pick }, busy ? '识别中…' : '拍照扫码'),
        err ? h('div', { className: 'fn-err' }, err) : null)
    }

    // 摄像头扫码组件：BarcodeDetector 每 400ms 扫一帧 video；扫到即回调并自停。
    // 没有 BarcodeDetector 的浏览器不会渲染这个组件（优雅降级，只留粘贴入口）。
    function cameraScanner({ onResult, onClose }) {
      const videoRef = React.useRef(null)
      const [err, setErr] = React.useState('')
      // 回调放 ref：保证启动摄像头的 effect 只跑一次，不因父组件重渲染反复重启摄像头
      const cbRef = React.useRef({})
      cbRef.current = { onResult, onClose }
      React.useEffect(() => {
        let alive = true
        let stream = null
        let timer = null
        const stopAll = () => {
          if (timer) { clearInterval(timer); timer = null }
          if (stream) {
            for (const t of stream.getTracks()) {
              try { t.stop() } catch { /* 忽略单个 track 停止失败 */ }
            }
            stream = null
          }
        }
        ;(async () => {
          try {
            if (window.isSecureContext === false || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
              const e = new Error('insecure'); e.name = 'InsecureContextError'; throw e
            }
            const detector = await makeQrDetector()
            stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
            const video = videoRef.current
            if (!alive || !video) { stopAll(); return }
            video.srcObject = stream
            await video.play().catch(() => { /* 自动播放被拦不影响扫码 */ })
            timer = setInterval(async () => {
              if (!alive || !stream) return
              try {
                const codes = await detector.detect(video)
                const hit = (codes || []).find((c) => c.rawValue)
                if (hit) {
                  stopAll()
                  cbRef.current.onResult(hit.rawValue)
                  cbRef.current.onClose()
                }
              } catch { /* 单帧识别失败忽略，下一轮继续 */ }
            }, 400)
          } catch (e) {
            if (alive) setErr(scanErrorText(e))
            stopAll()
          }
        })()
        // 卸载/取消：必须停掉所有 track 与定时器，否则摄像头占用不释放
        return () => { alive = false; stopAll() }
      }, [])
      return h('div', { className: 'fn-row', style: { marginTop: 8, alignItems: 'flex-start' } },
        h('video', {
          ref: videoRef,
          playsInline: true,
          muted: true,
          style: { width: 200, height: 200, borderRadius: 8, background: '#000', objectFit: 'cover' },
        }),
        h('div', null,
          h('button', { className: 'fn-btn', onClick: () => cbRef.current.onClose() }, '取消扫码'),
          err ? h('div', { className: 'fn-err' }, err) : null,
          h('div', { className: 'fn-muted' }, '对准对端面板上的邀请二维码')))
    }

    // 邀请区：块 A「邀请对端扫码」（创建邀请 → 二维码 + 复制 + 倒计时），
    // 块 B「扫码或粘贴加入」（粘贴两种格式，或摄像头扫码自动填入并加入）。
    function inviteBlocks(state) {
      const invite = state.invite
      const hasBarcode = typeof window !== 'undefined' && 'BarcodeDetector' in window
      const canLiveScan = hasBarcode && window.isSecureContext !== false
        && typeof navigator !== 'undefined' && navigator.mediaDevices
        && typeof navigator.mediaDevices.getUserMedia === 'function'
      // 剩余有效期用 expiresAt 与本地 now 相减计算，随秒级 tick 刷新
      const remain = invite && invite.expiresAt
        ? (new Date(invite.expiresAt).getTime() - state.now) / 1000
        : null
      return h('div', { className: 'fn-form', style: { marginTop: 12 } },
        // ---- 块 A：邀请对端扫码 ----
        h('div', { className: 'fn-k2' }, '邀请对端扫码'),
        h('div', { className: 'fn-row' },
          h('button', {
            className: 'fn-btn pri',
            disabled: !!state.busy,
            onClick: state.onCreateInvite,
          }, state.busy === 'invite' ? '创建中…' : '创建邀请'),
          invite && remain != null && remain > 0
            ? h('span', { className: 'fn-muted' }, `剩余有效期 ${fmtRemain(remain)}`)
            : null,
          // 邀请到期后的终态反馈：二维码/链接都失效了，明确提示重新创建
          invite && remain != null && remain <= 0
            ? h('div', { className: 'fn-err' }, '邀请已过期，二维码已失效，请重新创建。')
            : null),
        state.inviteMsg ? h('div', { className: 'fn-muted' }, state.inviteMsg) : null,
        invite
          ? h('div', null,
            // invite.svg 由本机 fishnet 服务自己生成，不是外部不可信内容，可安全注入
            h('div', {
              style: {
                width: 176,
                height: 176,
                padding: 8,
                borderRadius: 8,
                background: '#fff',
                lineHeight: 0,
              },
              dangerouslySetInnerHTML: { __html: String(invite.svg || '') },
            }),
            h('div', { className: 'fn-row', style: { marginTop: 8 } },
              h('button', { className: 'fn-btn', onClick: () => state.onCopyInvite('url', invite.url) }, '复制 URL'),
              h('button', { className: 'fn-btn', onClick: () => state.onCopyInvite('uri', invite.uri) }, '复制 URI')),
            invite.url ? h('div', { className: 'fn-mono', style: { marginTop: 4, wordBreak: 'break-all' } }, invite.url) : null,
            invite.uri ? h('div', { className: 'fn-mono', style: { wordBreak: 'break-all', opacity: .7 } }, invite.uri) : null,
            Array.isArray(invite.hosts) && invite.hosts.length > 1
              ? h('div', { className: 'fn-muted', style: { marginTop: 4 } }, '其他网卡地址（点一下复制 URL）：',
                invite.hosts.slice(1).map((hst) => h('button', {
                  key: hst,
                  className: 'fn-btn',
                  style: { margin: '2px 4px' },
                  onClick: () => state.onCopyInvite('url', `http://${hst}:${invite.port}/fishnet/invite/${invite.token}`),
                }, hst)))
              : null,
            state.copyMsgs.url ? h('div', { className: 'fn-muted' }, `URL：${state.copyMsgs.url}`) : null,
            state.copyMsgs.uri ? h('div', { className: 'fn-muted' }, `URI：${state.copyMsgs.uri}`) : null)
          : null,
        // ---- 块 B：扫码或粘贴加入 ----
        h('div', { className: 'fn-k2' }, '扫码或粘贴加入'),
        h('div', { className: 'fn-row' },
          h('input', {
            className: 'fn-input',
            style: { flex: 1, minWidth: 180 },
            placeholder: '粘贴 http://host:port/fishnet/invite/token 或 fishnet://join?host=..&port=..&token=..',
            value: state.joinInput,
            onChange: (e) => state.setJoinInput(e.target.value),
          }),
          h('button', {
            className: 'fn-btn pri',
            disabled: !!state.busy || !state.joinInput.trim(),
            onClick: state.onJoin,
          }, state.busy === 'join' ? '加入中…' : '加入'),
          // 只有安全上下文且支持 getUserMedia 时才显示实时摄像头按钮
          canLiveScan && !state.scanning
            ? h('button', { className: 'fn-btn', onClick: state.onStartScan }, '摄像头扫码')
            : null,
          hasBarcode
            ? h(photoScannerButton, { disabled: !!state.busy, onBeforePick: state.onStopScan, onResult: state.onScanResult })
            : null),
        hasBarcode && !canLiveScan
          ? h('div', { className: 'fn-muted' }, '当前页面不允许网页直接开摄像头，请用“拍照扫码”或粘贴链接。')
          : null,
        !hasBarcode
          ? h('div', { className: 'fn-muted' }, '当前浏览器不支持二维码识别，请直接粘贴邀请链接。')
          : null,
        state.scanning && canLiveScan
          ? h(cameraScanner, { onResult: state.onScanResult, onClose: state.onStopScan })
          : null,
        state.joinMsg ? h('div', { className: 'fn-tag ok' }, state.joinMsg) : null)
    }
    // ===== 临时大厅（临时联机）=====
    // 房主视角：创建 → 大厅码大字 + 复制 + 倒计时（fmtRemain）+ 成员表 + 散场。
    // 成员视角：输码（自动大写）→ 状态 + 退出。
    // lobby-status 每 3 秒轮询一次直到散场/退出，兼顾房主/成员两种返回。
    function lobbyBlock(state) {
      const l = state.lobby // 房主视角大厅（含 code/expiresAt/members）
      const joined = state.lobbyJoined // 成员视角
      const busy = state.busy
      return h('div', { className: 'fn-sec' },
        h('div', { className: 'fn-sec-h' }, '临时大厅',
          h('span', { className: 'fn-sec-x' }, '短码进入 · 最小权限 · 散场即焚（详见 docs/lobby.md）')),
        l
          ? h('div', { className: 'fn-form' },
            h('div', {
              className: 'fn-lobby-code',
              title: '点击复制大厅码',
              onClick: () => state.onCopyLobbyCode(l.code),
            }, l.code),
            h('div', { className: 'fn-muted' },
              '剩余有效期 ',
              l.expiresAt ? fmtRemain((new Date(l.expiresAt).getTime() - state.now) / 1000) : '–',
              ' · 权限：', (l.scopes || []).join(',') || 'status,http'),
            state.lobbyCodeMsg ? h('div', { className: 'fn-muted' }, state.lobbyCodeMsg) : null,
            h('div', { className: 'fn-k2' }, `成员（${(l.members || []).length}）`),
            (l.members || []).length
              ? h('table', { className: 'fn-tbl' },
                h('thead', null, h('tr', null, h('th', null, '名称'), h('th', null, '加入时间'))),
                h('tbody', null, l.members.map((m) => h('tr', { key: m.id },
                  h('td', null, m.name || m.id),
                  h('td', { className: 'fn-mono' }, m.joinedAt ? fmtLocal(m.joinedAt) : '–')))))
              : h('div', { className: 'fn-empty' }, '暂无成员，把大厅码发给朋友输码加入'),
            h('div', { className: 'fn-row' },
              h('button', { className: 'fn-btn', disabled: !!busy, onClick: state.onLobbyClose },
                busy === 'lobby-close' ? '散场中…' : '散场')))
          : joined
            ? h('div', { className: 'fn-form' },
              h('div', { className: 'fn-k' }, '已加入：' + (joined.name || '大厅')),
              h('div', { className: 'fn-muted' },
                '主机：', joined.host || '–', ' · 权限：', (joined.scopes || []).join(',') || 'status,http'),
              h('div', { className: 'fn-row', style: { marginTop: 8 } },
                h('button', { className: 'fn-btn', disabled: !!busy, onClick: state.onLobbyLeave },
                  busy === 'lobby-leave' ? '退出中…' : '退出大厅')))
            : h('div', { className: 'fn-form' },
              h('div', { className: 'fn-row' },
                h('input', {
                  className: 'fn-input',
                  style: { width: 160 },
                  placeholder: '大厅名（可选）',
                  value: state.lobbyName,
                  onChange: (e) => state.setLobbyName(e.target.value),
                }),
                h('button', { className: 'fn-btn pri', disabled: !!busy, onClick: state.onLobbyCreate },
                  busy === 'lobby-create' ? '创建中…' : '创建大厅')),
              h('div', { className: 'fn-row' },
                h('input', {
                  className: 'fn-input',
                  style: { width: 160, textTransform: 'uppercase' },
                  maxLength: 6,
                  placeholder: '输入 6 位大厅码',
                  value: state.lobbyCodeIn,
                  onChange: (e) => state.setLobbyCodeIn(e.target.value.toUpperCase()),
                }),
                h('button', {
                  className: 'fn-btn',
                  disabled: !!busy || state.lobbyCodeIn.trim().length !== 6,
                  onClick: state.onLobbyJoin,
                }, busy === 'lobby-join' ? '加入中…' : '加入')),
              state.lobbyMsg ? h('div', { className: 'fn-muted' }, state.lobbyMsg) : null))
    }

    // ===== 网络邻居 + 网络自检（0.21.0 人类视图）=====
    // 自检等级 → 图标/颜色映射；level 未知按 info 处理
    const LEVEL_META = {
      ok: { icon: '✔', color: '#2e9e5b' },
      warn: { icon: '⚠', color: '#c77700' },
      fail: { icon: '✘', color: '#d64545' },
      info: { icon: 'ℹ', color: '' },
    }
    const NB_EMPTY_TEXT = '配对设备均未声明共享目录（配置 shares），可用文件工具直接访问'
    const NB_PREVIEW_FAIL = '二进制或过大，仅支持文本预览'
    // 浏览对端目录：POST /fishnet/api/list {peer, path}（响应形如 listDir：{ok, path, entries:[{name,dir,size,mtime}]}）
    async function peerList(apiImpl, peer, path) {
      try {
        const r = await apiImpl('/list', { peer, path })
        if (r && r.ok && Array.isArray(r.entries)) return { ok: true, entries: r.entries, path: r.path || path }
        return { ok: false, error: (r && r.error) || '读取目录失败' }
      } catch (e) {
        return { ok: false, error: String(e && e.message ? e.message : e) }
      }
    }
    // 预览对端文件：POST /fishnet/api/read {peer, path, maxBytes}（响应形如 readText：{ok, path, size, truncated, content}）
    async function peerRead(apiImpl, peer, path) {
      try {
        const r = await apiImpl('/read', { peer, path, maxBytes: 65536 })
        if (r && r.ok && typeof r.content === 'string') {
          return { ok: true, content: r.content, truncated: !!r.truncated, size: r.size }
        }
        return { ok: false, error: (r && r.error) || '读取失败' }
      } catch (e) {
        return { ok: false, error: String(e && e.message ? e.message : e) }
      }
    }
    // 邻居行视图：每 peer 一行（●在线状态 + error 灰字 + 共享芯片）；纯函数，neighborBlock 传入真实 handler
    function peerRowsView(peers, handlers) {
      const list = Array.isArray(peers) ? peers : []
      if (!list.length) return h('div', { className: 'fn-empty' }, NB_EMPTY_TEXT)
      const onChip = handlers && handlers.onOpenShare
      const dirsOf = handlers && handlers.dirsOf
      const onDir = handlers && handlers.onDir
      return h('div', null, list.map((p) => {
        const shares = Array.isArray(p.shares) ? p.shares : []
        const dirInfo = dirsOf ? dirsOf(p.id) : null
        const dirs = dirInfo ? [...(dirInfo.declared || []), ...(dirInfo.learned || []).filter((d) => !(dirInfo.declared || []).some((x) => x.alias === d.alias))] : []
        const dot = p.online === false
          ? h('span', { className: 'fn-dot off' })
          : h('span', { className: 'fn-dot on' })
        return h('div', { className: 'fn-nb-peer', key: p.id },
          h('div', { className: 'fn-k' }, dot, ' ', p.name || p.id,
            p.online === false ? h('span', { className: 'fn-muted' }, '（离线）') : null),
          p.error ? h('div', { className: 'fn-muted' }, `拉取失败：${p.error}`) : null,
          shares.length
            ? h('div', { style: { marginTop: 4 } }, shares.map((s) => shareChip(s, onChip ? () => onChip(p, s) : null)))
            : p.error ? null : h('div', { className: 'fn-muted' }, '未声明共享目录'),
          dirs.length
            ? h('div', { className: 'fn-muted', style: { marginTop: 4 } }, '目录台账：',
              dirs.map((d) => h('button', {
                key: 'dir-' + d.alias,
                className: 'fn-nb-chip' + (d.state && d.state !== 'ok' ? ' off' : ''),
                title: (d.path || d.rel || d.alias) + (d.note ? ` · ${d.note}` : '') + '（点击复制）',
                onClick: onDir ? () => onDir(d) : undefined,
              }, '~' + d.alias, h('span', { className: 'fn-nb-badge ok' }, d.kind || 'dir'))))
            : null)
      }))
    }
    // 共享芯片：name + 读/写角标；exists:false 置灰不可点并标「目录不存在」
    function shareChip(s, onOpen) {
      const exists = !s || s.exists !== false
      return h('button', {
        className: 'fn-nb-chip' + (exists ? '' : ' off'),
        title: s.path,
        disabled: !exists,
        onClick: exists && onOpen ? onOpen : undefined,
      },
        s.name || s.path,
        h('span', { className: 'fn-nb-badge' + (s.read ? ' ok' : '') }, '读'),
        h('span', { className: 'fn-nb-badge' + (s.write ? ' ok' : '') }, '写'),
        exists ? null : h('span', { className: 'fn-nb-badge' }, '目录不存在'))
    }
    // 面包屑：peer 名为根，逐级相对路径；path 按 root 前缀累加，供下钻回退
    function breadcrumbOf(peerName, rootPath, curPath) {
      const root = String(rootPath || '')
      const cur = String(curPath || root)
      const crumbs = [{ label: peerName || root || '(根)', path: root }]
      if (cur !== root) {
        const sepHit = cur.startsWith(`${root}/`) || cur.startsWith(`${root}\\`)
        const rel = sepHit ? cur.slice(root.length + 1) : cur
        let acc = /[\\/]$/.test(root) ? root : `${root}/`
        for (const seg of rel.split(/[\\/]/).filter(Boolean)) {
          acc += seg
          crumbs.push({ label: seg, path: acc })
          acc += '/'
        }
      }
      crumbs.forEach((c, i) => { c.isLast = i === crumbs.length - 1 })
      return crumbs
    }
    // 目录条目行：📁/📄 + 可点名称 + 大小 + 修改时间；目录条目走 onOpen 下钻，文件条目触发预览
    function dirRow(e, handlers) {
      const onOpen = handlers && handlers.onOpen
      return h('tr', { key: String(e.name || '') },
        h('td', null,
          h('button', {
            className: 'fn-btn',
            style: { border: 0, paddingLeft: 0, cursor: 'pointer' },
            disabled: !onOpen,
            onClick: onOpen ? () => onOpen(e) : undefined,
          }, `${e.dir ? '📁' : '📄'} ${e.name || ''}`)),
        h('td', { className: 'fn-mono fn-num' }, e.dir ? '–' : fmtSize(e.size)),
        h('td', { className: 'fn-mono' }, e.mtime ? fmtLocal(e.mtime) : '–'))
    }
    // 文件预览块：peerRead 成功 → 等宽内容；失败 → 「二进制或过大，仅支持文本预览」
    function filePreviewView(browse) {
      if (!browse.previewLoading && !browse.preview && !browse.previewErr) return null
      return h('div', { style: { marginTop: 8 } },
        browse.previewLoading ? h('div', { className: 'fn-empty' }, '读取文件中…') : null,
        browse.previewErr ? h('div', { className: 'fn-err' }, browse.previewErr) : null,
        browse.preview
          ? h('div', null,
            h('div', { className: 'fn-k2' },
              `${browse.preview.truncated ? '预览（已截断）：' : '预览：'}${browse.preview.path}`),
            h('pre', { className: 'fn-pre' },
              String(browse.preview.content || '').slice(0, 20000) || '(空文件)'))
          : null)
    }
    // 内嵌浏览器：面包屑（可点回退）+ 复制路径 + 目录条目表 + 文件预览
    function browseView(browse, handlers) {
      if (!browse || !browse.peer) return null
      const crumbs = breadcrumbOf(browse.peerName, browse.root, browse.path)
      const onNavigate = handlers && handlers.onNavigate
      const onCopyPath = handlers && handlers.onCopyPath
      const entries = Array.isArray(browse.entries) ? browse.entries : null
      return h('div', { style: { marginTop: 8 } },
        h('div', { className: 'fn-nb-bc', style: { display: 'flex', flexWrap: 'wrap', gap: '2px 6px', marginBottom: 6 } },
          crumbs.map((c) => h('button', {
            key: c.path,
            className: 'fn-btn' + (c.isLast ? ' pri' : ''),
            disabled: c.isLast,
            onClick: onNavigate && !c.isLast ? () => onNavigate(c.path) : undefined,
          }, c.label)),
          h('button', {
            className: 'fn-btn', title: '复制路径',
            onClick: onCopyPath ? () => onCopyPath(browse.path) : undefined,
          }, '复制路径')),
        browse.err ? h('div', { className: 'fn-err' }, browse.err) : null,
        browse.loading ? h('div', { className: 'fn-empty' }, '读取目录中…') : null,
        !browse.loading && entries && !entries.length
          ? h('div', { className: 'fn-empty' }, '空目录') : null,
        !browse.loading && entries && entries.length
          ? h('table', { className: 'fn-tbl' },
            h('thead', null, h('tr', null, h('th', null, '名称'), h('th', null, '大小'), h('th', null, '修改时间'))),
            h('tbody', null, entries.map((e) => dirRow(e, handlers))))
          : null,
        filePreviewView(browse))
    }
    // 网络自检徽标：fail>0 红、warn>0 黄、全绿「局域网已就绪」
    function doctorBadge(report) {
      const s = (report && report.summary) || {}
      const fail = Number(s.fail) || 0
      const warn = Number(s.warn) || 0
      if (fail > 0) return h('span', { className: 'fn-tag no' }, `${fail} 项失败`)
      if (warn > 0) return h('span', { className: 'fn-tag warn' }, `${warn} 项警告`)
      return h('span', { className: 'fn-tag ok' }, '局域网已就绪')
    }
    // 检查项列表：✔/⚠/✘/ℹ 按 level 着色，hint 缩进灰字
    function checksView(checks) {
      const list = Array.isArray(checks) ? checks : []
      if (!list.length) return h('div', { className: 'fn-empty' }, '没有检查结果')
      return h('div', null, list.map((c, i) => {
        const meta = LEVEL_META[c.level] || LEVEL_META.info
        return h('div', { className: 'fn-dc-row', key: `${c.id || i}:${i}` },
          h('span', { className: 'fn-dc-icon', style: meta.color ? { color: meta.color } : null }, meta.icon),
          h('div', null,
            h('div', null, h('span', null, c.name || c.id || ''), ' ', c.summary || ''),
            c.hint ? h('div', { className: 'fn-dc-hint' }, `建议：${c.hint}`) : null))
      }))
    }
    // 自检报告视图：未跑 → 「开始自检」；有报告 → 徽标 + 检查列表 + 「重新自检」
    function doctorReportView(report, handlers) {
      const onRun = handlers && handlers.onRun
      const busy = !!(handlers && handlers.busy)
      return h('div', null,
        report
          ? h('div', { className: 'fn-row', style: { marginBottom: 4 } },
            doctorBadge(report),
            h('span', { className: 'fn-muted' },
              `体检时间 ${fmtLocal(report.generatedAt)} · 耗时 ${Number(report.durationMs) || 0}ms`))
          : h('div', { className: 'fn-muted' },
            '只读体检：网卡、服务探活、UDP 广播自环、发现与配对；不自动修网。'),
        checksView(report && report.checks),
        h('div', { className: 'fn-row', style: { marginTop: 8 } },
          h('button', { className: 'fn-btn pri', disabled: busy, onClick: onRun },
            busy ? '自检中…可能需要几秒' : report ? '重新自检' : '开始自检')))
    }
    // 「网络自检」卡片：GET /fishnet/api/doctor 可能耗时数秒；结果缓存在组件 state，重进不重跑
    function doctorBlock() {
      const [report, setReport] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [err, setErr] = React.useState('')
      const run = React.useCallback(async () => {
        if (busy) return
        setBusy(true)
        setErr('')
        try {
          const r = await api('/doctor')
          if (r && r.ok && r.report) setReport(r.report)
          else throw new Error((r && r.error) || '自检失败')
        } catch (e) {
          setErr(String(e && e.message ? e.message : e))
        } finally {
          setBusy(false)
        }
      }, [busy])
      return h('div', { className: 'fn-sec' },
        h('div', { className: 'fn-sec-h' }, '网络自检',
          h('span', { className: 'fn-sec-x' }, '只读体检 · 结果缓存在本页，重进卡片不重复跑')),
        err ? h('div', { className: 'fn-err' }, err) : null,
        doctorReportView(report, { onRun: run, busy }))
    }
    // 「网络邻居」卡片：拉 /fishnet/api/shares（手动刷新，不进 8s 轮询）+ 内嵌目录浏览器
    function neighborBlock() {
      const [peers, setPeers] = React.useState(null)
      const [dirMap, setDirMap] = React.useState({})
      const [msg, setMsg] = React.useState('')
      const [loading, setLoading] = React.useState(false)
      const [browse, setBrowse] = React.useState(null)
      const loadShares = React.useCallback(async () => {
        setLoading(true)
        try {
          const r = await api('/shares')
          if (r && r.ok && Array.isArray(r.peers)) {
            setPeers(r.peers)
            setMsg('')
          } else {
            setMsg(`加载邻居失败：${(r && r.error) || '未知错误'}`)
          }
        } catch (e) {
          setMsg(String(e && e.message ? e.message : e))
        } finally {
          setLoading(false)
        }
        // 目录台账单独拉：老版本后端没这个端点不影响邻居卡片本身（404 → 忽略）
        try {
          const d = await api('/dirs')
          if (d && d.ok && Array.isArray(d.peers)) {
            const m = {}
            for (const p of d.peers) m[p.id] = p
            setDirMap(m)
          }
        } catch { /* 忽略：目录台账缺省时只是少一行 */ }
      }, [])
      React.useEffect(() => { loadShares() }, [loadShares])
      const fetchDir = (peer, path) => {
        peerList(api, peer, path).then((r) => {
          setBrowse((prev) => (prev && prev.peer === peer)
            ? { ...prev, path, loading: false, entries: r.ok ? r.entries : null, err: r.ok ? '' : (r.error || '读取目录失败') }
            : prev)
        })
      }
      const openShare = (p, s) => {
        setBrowse({
          peer: p.id, peerName: p.name || p.id, root: s.path, path: s.path,
          loading: true, entries: null, preview: null, previewErr: '', previewLoading: false, err: '',
        })
        fetchDir(p.id, s.path)
      }
      const navigate = (path) => {
        if (!browse) return
        setBrowse({ ...browse, path, loading: true, entries: null, preview: null, previewErr: '', previewLoading: false, err: '' })
        fetchDir(browse.peer, path)
      }
      const openEntry = (e) => {
        if (!browse) return
        const abs = joinPath(browse.path, e.name)
        if (e.dir) return navigate(abs)
        setBrowse({ ...browse, previewLoading: true, preview: null, previewErr: '' })
        peerRead(api, browse.peer, abs).then((r) => {
          setBrowse((prev) => (prev && prev.peer === browse.peer && prev.path === browse.path)
            ? {
              ...prev,
              previewLoading: false,
              preview: r.ok ? { path: abs, content: r.content, truncated: !!r.truncated, size: r.size } : null,
              previewErr: r.ok ? '' : `${NB_PREVIEW_FAIL}${r.error ? `（${r.error}）` : ''}`,
            }
            : prev)
        })
      }
      const onCopyPath = (text) => copyText(text, setMsg)
      return h('div', { className: 'fn-sec' },
        h('div', { className: 'fn-sec-h' }, '网络邻居',
          h('span', { className: 'fn-sec-x' }, '浏览配对设备声明的共享目录 · 低频手动刷新，不参与自动轮询'),
          h('button', { className: 'fn-btn', disabled: loading, onClick: loadShares }, loading ? '刷新中…' : '刷新')),
        msg ? h('div', { className: 'fn-muted' }, msg) : null,
        browse
          ? browseView(browse, { onNavigate: navigate, onOpen: openEntry, onCopyPath })
          : peerRowsView(peers, {
            onOpenShare: openShare,
            dirsOf: (id) => dirMap[id] || null,
            onDir: (d) => onCopyPath(d.path || d.rel || d.alias || ''),
          }))
    }

    // ===== 一键生成客户端（POST /fishnet/api/client-build → 一次性安装脚本）=====
    const CB_ROLE_COPY = {
      operator: '普通成员：浏览共享目录、跑常用命令；不能管理配对与端口',
      admin: '管理员：额外可批准配对、装插件、改端口（权限更大，慎发）',
    }
    // 设备信任：对端配对的保留期（0=永久），与下载链接/邀请令牌的分钟级有效期是两回事
    const CB_DEVICE_TTL_OPTIONS = [0, 7, 30, 90]
    const CB_DEVICE_TTL_COPY = {
      0: '永久：配对长期有效',
      7: '7 天后自动解除对端配对',
      30: '30 天后自动解除对端配对',
      90: '90 天后自动解除对端配对',
    }
    const CB_ONE_TIME = '两个下载链接共用同一个一次性令牌：只能在其中一台设备运行一次。'
    const CB_EXPIRED = '邀请已过期：下载链接已失效，请重新生成。'
    const CB_PLATFORM_LABEL = { linux: 'Linux', windows: 'Windows' }
    function cbRemainSec(expiresAt, now) {
      const t = new Date(expiresAt).getTime() - (now || Date.now())
      return Number.isFinite(t) ? t / 1000 : null
    }
    // 纯视图：表单（形态/角色/有效期/profile/host）+ aria-live 状态区 + 下载链接/过期终态
    function clientBuildView(m, hd) {
      const build = m.build
      const remain = build ? cbRemainSec(build.expiresAt, m.now) : null
      const expired = remain != null && remain <= 0
      return h('div', { className: 'fn-sec' },
        h('div', { className: 'fn-sec-h' }, '一键生成客户端',
          h('span', { className: 'fn-sec-x' }, '生成一次性安装脚本，新设备跑一次即入网')),
        h('form', {
          className: 'fn-form',
          onSubmit: (e) => { e.preventDefault(); if (hd.onGenerate) hd.onGenerate() },
        },
          h('label', { className: 'fn-field' },
            h('span', { className: 'fn-k2' }, '客户端形态'),
            h('select', { className: 'fn-select', value: m.flavor, onChange: (e) => hd.onFlavor(e.target.value) },
              h('option', { value: 'dsh' }, 'dsh 插件（装进对方的 DSH）'),
              h('option', { value: 'standalone' }, '独立节点（不依赖 DSH）'))),
          h('label', { className: 'fn-field' },
            h('span', { className: 'fn-k2' }, '角色'),
            h('select', { className: 'fn-select', value: m.role, onChange: (e) => hd.onRole(e.target.value) },
              h('option', { value: 'operator' }, 'operator（普通成员）'),
              h('option', { value: 'admin' }, 'admin（管理员）')),
            h('span', { className: 'fn-muted' }, CB_ROLE_COPY[m.role] || '')),
          h('div', { className: 'fn-row' },
            h('label', { className: 'fn-field', style: { flex: '1 1 110px' } },
              h('span', { className: 'fn-k2' }, '脚本有效期（分钟）'),
              h('select', { className: 'fn-select', value: String(m.minutes), onChange: (e) => hd.onMinutes(Number(e.target.value)) },
                [5, 10, 30, 60].map((n) => h('option', { key: n, value: String(n) }, String(n))))),
            h('label', { className: 'fn-field', style: { flex: '1 1 130px' } },
              h('span', { className: 'fn-k2' }, 'profile（插件名）'),
              h('input', { className: 'fn-input', value: m.profile, placeholder: 'web', onChange: (e) => hd.onProfile(e.target.value) })),
            h('label', { className: 'fn-field', style: { flex: '1 1 130px' } },
              h('span', { className: 'fn-k2' }, '主机 / HTTPS origin（可选）'),
              h('input', { className: 'fn-input', value: m.host, placeholder: '留空自动检测 / https://fishnet.example', onChange: (e) => hd.onHost(e.target.value) }),
              h('span', { className: 'fn-muted' }, '默认 HTTP 仅用于可信 LAN/加密隧道；跨不可信网络请填写有效 TLS 的 HTTPS origin。'))),
          h('label', { className: 'fn-field' },
            h('span', { className: 'fn-k2' }, '设备信任'),
            h('select', { className: 'fn-select', value: String(m.deviceTtl), onChange: (e) => hd.onDeviceTtl(Number(e.target.value)) },
              CB_DEVICE_TTL_OPTIONS.map((n) => h('option', { key: n, value: String(n) }, n ? `${n} 天` : '永久'))),
            h('span', { className: 'fn-muted' }, CB_DEVICE_TTL_COPY[Number(m.deviceTtl)] || '')),
          // 两种有效期分开说清：分钟级管脚本/令牌，天级管对端配对
          h('div', { className: 'fn-muted' },
            '「脚本有效期」控制下载链接/邀请令牌多久失效；「设备信任」控制对端配对保留多久，到期自动解除。'),
          h('div', { className: 'fn-row' },
            h('button', { type: 'submit', className: 'fn-btn pri fn-btn-lg', disabled: !!m.busy },
              m.busy ? '生成中…' : '生成客户端'))),
        // aria-live 状态区：生成进度 / 错误 / 结果与倒计时都在这里播报
        h('div', { 'aria-live': 'polite', role: 'status', style: { marginTop: 6 } },
          m.err ? h('div', { className: 'fn-err' }, m.err) : null,
          !m.err && m.msg ? h('div', { className: 'fn-muted' }, m.msg) : null,
          build ? h('div', { style: { marginTop: 6 } },
            h('div', null,
              `已生成 ${build.flavor} · ${build.role} · v${build.packageVersion} · 包 ${fmtSize(build.packageSize)}`),
            expired
              ? h('div', { className: 'fn-err' }, CB_EXPIRED)
              : h('div', { className: 'fn-muted' },
                `剩余有效期 ${remain != null ? fmtRemain(remain) : '–'} · ${CB_ONE_TIME}`),
            Number(build.deviceTtlDays) > 0 && build.peerExpiresAt
              ? h('div', { className: 'fn-muted' },
                `设备信任到 ${fmtLocal(build.peerExpiresAt)} · 到期自动解除配对（与下载链接有效期分开）`)
              : null,
            h('div', { className: 'fn-row', style: { marginTop: 6 } },
              ['linux', 'windows'].map((p) => h('a', {
                key: p,
                className: 'fn-btn fn-btn-lg fn-a-btn',
                href: expired ? undefined : ((build.downloads || {})[p]),
                'aria-disabled': expired ? 'true' : undefined,
                onClick: expired ? (e) => e.preventDefault() : undefined,
              }, `下载 ${CB_PLATFORM_LABEL[p]} 脚本${expired ? '（已失效）' : ''}`)))) : null))
    }
    // 「一键生成客户端」卡片：表单 + 结果 + 秒级倒计时（复用 fmtRemain/到期终态）
    function clientBuildBlock() {
      const [flavor, setFlavor] = React.useState('dsh')
      const [role, setRole] = React.useState('operator')
      const [minutes, setMinutes] = React.useState(30)
      const [deviceTtl, setDeviceTtl] = React.useState(0)
      const [profile, setProfile] = React.useState('web')
      const [host, setHost] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [msg, setMsg] = React.useState('')
      const [err, setErr] = React.useState('')
      const [build, setBuild] = React.useState(null)
      const [now, setNow] = React.useState(Date.now())
      // 有构建结果时每秒 tick 一次，驱动剩余有效期倒计时与过期终态
      React.useEffect(() => {
        if (!build) return undefined
        const t = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(t)
      }, [build])
      const generate = async () => {
        if (busy) return
        setBusy(true); setErr(''); setMsg('')
        try {
          const body = { flavor, role, minutes, profile: profile.trim() || 'web', deviceTtlDays: Number(deviceTtl) || 0 }
          const hm = host.trim()
          if (hm) {
            if (/^https?:\/\//i.test(hm)) body.baseUrl = hm
            else body.host = hm
          }
          const r = await api('/client-build', body)
          if (r && r.ok) {
            setBuild(r)
            setMsg('已生成，去目标设备下载运行脚本即可。')
          } else throw new Error((r && r.error) || '生成失败')
        } catch (e) {
          setErr(String(e && e.message ? e.message : e))
        } finally {
          setBusy(false)
        }
      }
      return clientBuildView({ flavor, role, minutes, deviceTtl, profile, host, busy, msg, err, build, now }, {
        onFlavor: setFlavor,
        onRole: setRole,
        onMinutes: setMinutes,
        onDeviceTtl: setDeviceTtl,
        onProfile: setProfile,
        onHost: setHost,
        onGenerate: generate,
      })
    }

    function execForm(state) {
      const busy = state.busy
      return h('div', { className: 'fn-sec' },
        h('div', { className: 'fn-sec-h' }, '在对端执行',
          h('span', { className: 'fn-sec-x' }, '走已配对设备的 fishnet_exec')),
        h('div', { className: 'fn-form' },
          h('textarea', {
            className: 'fn-ta',
            value: state.cmd,
            onChange: (e) => state.setCmd(e.target.value),
          }),
          h('div', { className: 'fn-row' },
            h('button', {
              className: 'fn-btn pri',
              disabled: !!busy || !state.peer || !state.cmd.trim(),
              onClick: state.onExec,
            }, busy === 'exec' ? '执行中…' : '执行'))))
    }
    function auditTable(rows) {
      return h('div', { className: 'fn-sec' },
        h('div', { className: 'fn-sec-h' }, '审计',
          h('span', { className: 'fn-sec-x' }, '最近 30 条 · 本地时间')),
        rows.length === 0
          ? h('div', { className: 'fn-empty' }, '暂无审计记录')
          : h('table', { className: 'fn-tbl' },
            h('thead', null, h('tr', null,
              h('th', null, '时间'),
              h('th', null, '方向'),
              h('th', null, '操作'),
              h('th', null, '对端'),
              h('th', null, '详情'))),
            h('tbody', null, rows.map((r, i) => h('tr', { key: i },
              h('td', { className: 'fn-mono', title: String(r.at || '') }, fmtLocal(r.at)),
              h('td', null, r.dir || ''),
              h('td', null, r.op || ''),
              h('td', { className: 'fn-mono' }, String(r.peer || '').slice(0, 8)),
              h('td', { className: 'fn-mono' }, String(r.path || r.cmd || r.error || '').slice(0, 60)))))))
    }
        function Panel() {
      const [st, setSt] = React.useState(null)
      const [statusError, setStatusError] = React.useState(false)
      const [rows, setRows] = React.useState([])
      const [busy, setBusy] = React.useState('')
      const [code, setCode] = React.useState('')
      const [peer, setPeer] = React.useState('')
      const [seed, setSeed] = React.useState('')
      const [cmd, setCmd] = React.useState('echo hello; pwd; uname -sm')
      const [out, setOut] = React.useState('')
      const [err, setErr] = React.useState('')
      const [ports, setPorts] = React.useState({ status: null, svc: '', disc: '', msg: '' })
      // ---- 邀请与加入状态 ----
      const [invite, setInvite] = React.useState(null)
      const [inviteMsg, setInviteMsg] = React.useState('')
      const [copyMsgs, setCopyMsgs] = React.useState({ url: '', uri: '' })
      const [joinInput, setJoinInput] = React.useState('')
      const [joinMsg, setJoinMsg] = React.useState('')
      const [scanning, setScanning] = React.useState(false)
      const [now, setNow] = React.useState(Date.now())
      // ---- 临时大厅状态 ----
      const [lobby, setLobby] = React.useState(null) // 房主视角（lobby-status 返回 lobby）
      const [lobbyJoined, setLobbyJoined] = React.useState(null) // 成员视角（joined）
      const [lobbyName, setLobbyName] = React.useState('')
      const [lobbyCodeIn, setLobbyCodeIn] = React.useState('')
      const [lobbyMsg, setLobbyMsg] = React.useState('')
      const [lobbyCodeMsg, setLobbyCodeMsg] = React.useState('')
      // 被「稍后处理」过的申请 id：弹窗只显示未被忽略的申请，出现新 id 会再次弹出
      const [dismissedIds, setDismissedIds] = React.useState(() => new Set())
    const inflight = React.useRef(false)
    // 轮询节奏：有待处理配对申请时 3 秒，平时 8 秒。用 ref 存当前值，
    // 定时循环读 ref 取最新节奏，避免因状态变化反复销毁重建定时器造成抖动。
    const pollDelayRef = React.useRef(8000)
    const refresh = React.useCallback(() => {
        if (inflight.current) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        inflight.current = true
        const done = () => { inflight.current = false }
        Promise.all([
          api('/status' + (LOCAL_TZ ? `?tz=${encodeURIComponent(LOCAL_TZ)}` : ''))
            .then((s) => {
              if (s && !s.error) {
                // 根据待处理申请数量切换轮询节奏（3s / 8s）
                const pend = Array.isArray(s.pendingRequests) ? s.pendingRequests.length : 0
                pollDelayRef.current = pend > 0 ? 3000 : 8000
                setSt(s)
                setStatusError(false)
              } else {
                setStatusError(true)
              }
            })
            .catch(() => setStatusError(true)),
          api('/audit?limit=30')
            .then((a) => setRows(Array.isArray(a.rows) ? a.rows : []))
            .catch(() => {}),
          api('/ports')
            .then((p) => {
              if (!p || p.error) return
              setPorts((prev) => ({
                ...prev,
                status: p,
                svc: prev.svc || String(p.servicePort || ''),
                disc: prev.disc || String(p.discoveryPort || ''),
              }))
            })
            .catch(() => {}),
        ]).then(done, done)
      }, [])
    React.useEffect(() => {
        // 自续 setTimeout 循环：每轮按 pollDelayRef.current 的当前值安排下一次，
        // 加速/减速切换不需要销毁重建定时器。
        let alive = true
        let timer = null
        const loop = () => {
          if (!alive) return
          refresh()
          timer = setTimeout(loop, pollDelayRef.current)
        }
        refresh()
        timer = setTimeout(loop, pollDelayRef.current)
        const onVis = () => { if (document.visibilityState === 'visible') refresh() }
        document.addEventListener('visibilitychange', onVis)
        return () => {
          alive = false
          clearTimeout(timer)
          document.removeEventListener('visibilitychange', onVis)
        }
      }, [refresh])
    // 邀请剩余有效期倒计时：只在有邀请时每秒 tick 一次
    React.useEffect(() => {
      if (!invite) return undefined
      const t = setInterval(() => setNow(Date.now()), 1000)
      return () => clearInterval(t)
    }, [invite])
    // 没有待处理申请时清空「稍后处理」忽略记录，避免集合无限增长
    React.useEffect(() => {
      const pend = (st && Array.isArray(st.pendingRequests)) ? st.pendingRequests : []
      if (pend.length === 0 && dismissedIds.size > 0) setDismissedIds(new Set())
    }, [st, dismissedIds])
    React.useEffect(() => {
        if (!peer && st && Array.isArray(st.peers) && st.peers.length > 0) setPeer(st.peers[0].id)
      }, [st, peer])


    const guard = (label, fn) => async (...a) => {
        setBusy(label)
        setErr('')
        setOut('')
        try {
          await fn(...a)
        } catch (e) {
          setErr(String(e && e.message ? e.message : e))
        } finally {
          setBusy('')
        }
        refresh()
      }
    const doPair = guard('pair', async () => {
        const r = await api('/pair-request', { peer })
        if (!r.ok) throw new Error(r.error || '发送失败')
        if (r.fallback) {
          setCode(r.code)
          setOut('对端版本较旧，已改发配对码 ' + r.code + '。请在对端面板「接受配对码」里提交。')
        } else {
          setOut(`配对申请已发送给 ${r.name || peer}，等待对端接受。`)
        }
      })
    const doAcceptRequest = guard('accept-request', async (pid) => {
        const r = await api('/pair-request-accept', { peer: pid })
        if (!r.ok) throw new Error(r.error || '接受失败')
        setOut(`已接受 ${r.name} (${r.peerId}) 的配对申请，完成配对。`)
      })
    const doDeclineRequest = guard('decline-request', async (pid) => {
        const r = await api('/pair-request-decline', { peer: pid })
        if (!r.ok) throw new Error(r.error || '拒绝失败')
        setOut(`已拒绝 ${r.name} (${r.peerId}) 的配对申请。`)
      })
    const doCreateInvite = guard('invite', async () => {
        const r = await api('/invite-create', { minutes: 5 })
        if (!r.ok) throw new Error(r.error || '创建邀请失败')
        setInvite(r.invite) // 再次创建时直接替换旧邀请内容
        setInviteMsg('请对端在「扫码或粘贴加入」里完成加入。')
      })
    const doJoin = guard('join', async (urlOrUri) => {
        // 摄像头扫码会直接把结果作为参数传进来，避免闭包里的旧输入
        const v = String(urlOrUri != null ? urlOrUri : joinInput).trim()
        if (!v) throw new Error('请先粘贴邀请链接或 fishnet:// URI')
        const r = await api('/pair-join', { urlOrUri: v })
        if (!r.ok) throw new Error(r.error || '加入失败')
        setJoinMsg(`已连接 ${r.name || r.peerId || '对端'}`)
        setJoinInput('')
        setOut(`已通过邀请加入 ${r.name || r.peerId || '对端'} (${r.peerId || ''})`)
      })
    const onCopyInvite = async (kind, text) => {
        if (!text) return
        await copyText(text, (msg) => setCopyMsgs((p) => ({ ...p, [kind]: msg })))
      }
    const onStartScan = () => {
        setScanning(true)
        setJoinMsg('')
      }
    const onStopScan = () => setScanning(false)
    const onScanResult = (text) => {
        // 扫到码：填入输入框、收起摄像头，并立即按该内容发起加入
        setJoinInput(text)
        setScanning(false)
        doJoin(text)
      }
    const doAccept = guard('accept', async () => {
        const r = await api('/accept', { code: code.trim() })
        if (!r.ok) throw new Error(r.error || '接受失败')
        setOut(`已与 ${r.name} (${r.peerId}) 完成配对`)
      })
    const doUnpair = guard('unpair', async () => {
        const r = await api('/unpair', { peer })
        if (!r.ok) throw new Error(r.error || '解除失败')
        setOut(`已解除与 ${peer} 的配对`)
      })
    const doExec = guard('exec', async () => {
        const r = await api('/exec', { peer, cmd })
        if (!r.ok) throw new Error(r.text || `对端返回 ${r.status}`)
        const o = r.result || {}
        setOut(`exit=${o.code}${o.timedOut ? ' TIMEOUT' : ''}\n--- stdout ---\n${o.stdout || ''}\n--- stderr ---\n${o.stderr || ''}`)
      })
    const doSeed = guard('seed', async () => {        const raw = seed.trim()
        const m = raw.match(/^([^:\s/]+)(?::(\d+))?$/)
        if (!m) throw new Error('格式：主机:端口（例如 192.168.1.18:39700）')
        const host = m[1]
        const port = Number(m[2] || 39700)
        const r = await api('/peers/seed', { host, port })
        if (!r || !r.ok) throw new Error((r && r.error) || '添加失败')
        const p = r.peer || {}
        setOut(`已添加 ${p.name || host} @ ${p.host || host}:${p.port || port}\n之后由 probe 每 5 秒保活，不再依赖 UDP 广播。`)
        setSeed('')
      })
    // ---- 临时大厅 handlers ----
    // 大厅倒计时：有大厅时每秒 tick，复用 now 状态
    React.useEffect(() => {
      if (!lobby) return undefined
      const t = setInterval(() => setNow(Date.now()), 1000)
      return () => clearInterval(t)
    }, [lobby])
    const doLobbyStatus = React.useCallback(async () => {
      const r = await api('/lobby-status')
      if (!r || !r.ok) return
      setLobby(r.lobby || null)
      setLobbyJoined(r.joined || null)
      if (!r.lobby && !r.joined) setLobbyMsg('大厅已失效（散场或到期）')
    }, [])
    // 3 秒轮询大厅状态，直到不在任何大厅为止
    React.useEffect(() => {
      const inLobby = !!lobby || !!lobbyJoined
      if (!inLobby) return undefined
      doLobbyStatus()
      const t = setInterval(doLobbyStatus, 3000)
      return () => clearInterval(t)
    }, [lobby, lobbyJoined, doLobbyStatus])
    const doLobbyCreate = guard('lobby-create', async () => {
      const body = {}
      const nm = lobbyName.trim()
      if (nm) body.name = nm
      const r = await api('/lobby-create', body)
      if (!r || !r.ok) throw new Error((r && r.error) || '创建大厅失败')
      setLobby(r.lobby)
      setLobbyMsg(`大厅已创建（${r.lobby.code}），把码告诉朋友吧`)
      setLobbyName('')
    })
    const doLobbyJoin = guard('lobby-join', async () => {
      const code = lobbyCodeIn.trim().toUpperCase()
      if (code.length !== 6) throw new Error('请输入 6 位大厅码')
      const r = await api('/lobby-join', { code })
      if (!r || !r.ok) throw new Error((r && r.error) || '加入失败')
      setLobbyJoined(r)
      setLobbyMsg(`已加入 ${r.name || '大厅'}（主机 ${r.host || '–'}）`)
      setLobbyCodeIn('')
    })
    const doLobbyClose = guard('lobby-close', async () => {
      const r = await api('/lobby-close', {})
      if (!r || !r.ok) throw new Error((r && r.error) || '散场失败')
      setLobby(null)
      setLobbyJoined(null)
      setLobbyMsg('已散场，所有临时凭证已失效')
    })
    const doLobbyLeave = guard('lobby-leave', async () => {
      const r = await api('/lobby-leave', {})
      if (!r || !r.ok) throw new Error((r && r.error) || '退出失败')
      setLobby(null)
      setLobbyJoined(null)
      setLobbyMsg('已退出大厅')
    })
    const onCopyLobbyCode = async (code) => {
      if (!code) return
      await copyText(code, setLobbyCodeMsg)
    }
    const applyPorts = () => {
        setBusy('ports')
        setPorts((p) => ({ ...p, msg: '' }))
        api('/ports', { servicePort: Number(ports.svc), discoveryPort: Number(ports.disc) })
          .then((r) => {
            if (!r || r.error) throw new Error((r && r.error) || '切换失败')
            setPorts((p) => ({
              ...p,
              status: r,
              svc: String(r.servicePort),
              disc: String(r.discoveryPort),
              msg: `已切到服务 ${r.servicePort} / 发现 ${r.discoveryPort}`,
            }))
            refresh()
          })
          .catch((e) => setPorts((p) => ({ ...p, msg: String(e && e.message ? e.message : e) })))
          .finally(() => setBusy(''))
      }
    const stopJob = async (jobId) => {
        setBusy('job'); setErr('')
        try {
          const r = await api('/job/stop', { jobId })
          if (!r || !r.ok) throw new Error((r && r.error) || '停止失败')
          setOut(`已停止任务 ${jobId}`)
        } catch (e) { setErr(String(e && e.message ? e.message : e)) }
        finally { setBusy('') }
        refresh()
      }
    const restartTunnel = async (name) => {
        setBusy('tunnel'); setErr('')
        try {
          const r = await api('/tunnels/restart', name ? { name } : {})
          if (!r || !r.ok) throw new Error((r && r.error) || '重启失败')
          setOut('已请求重启隧道' + (name ? `：${name}` : '（全部）') + '，约 1 秒后自动拉起')
          setTimeout(refresh, 1600)
        } catch (e) { setErr(String(e && e.message ? e.message : e)) }
        finally { setBusy('') }
      }
    const peers = (st && Array.isArray(st.peers)) ? st.peers : []
    const pairedList = (st && Array.isArray(st.pairedList)) ? st.pairedList : []
    const pendingList = (st && Array.isArray(st.pendingRequests)) ? st.pendingRequests : []
    // 弹窗触发条件：有未被「稍后处理」忽略的申请（点击稍后处理会把当前全部申请 id 记入 dismissedIds）
    const modalRequests = pendingList.filter((pr) => !dismissedIds.has(pr.id))
    const onLaterRequest = () => setDismissedIds(new Set(pendingList.map((pr) => pr.id)))
      const state = {
        busy,
        pendingRequests: pendingList,
        modalRequests,
        onLaterRequest,
        invite,
        inviteMsg,
        now,
        copyMsgs,
        onCreateInvite: doCreateInvite,
        onCopyInvite,
        joinInput,
        setJoinInput,
        joinMsg,
        onJoin: () => doJoin(),
        scanning,
        onStartScan,
        onStopScan,
        onScanResult,
        lobby,
        lobbyJoined,
        lobbyName,
        lobbyCodeIn,
        lobbyMsg,
        lobbyCodeMsg,
        setLobbyName,
        setLobbyCodeIn,
        onLobbyCreate: doLobbyCreate,
        onLobbyJoin: doLobbyJoin,
        onLobbyClose: doLobbyClose,
        onLobbyLeave: doLobbyLeave,
        onCopyLobbyCode,
        peer,
        code,
        seed,
        cmd,
        setPeer,
        setCode,
        setSeed,
        setCmd,
        onPair: doPair,
        onAcceptRequest: doAcceptRequest,
        onDeclineRequest: doDeclineRequest,
        onAccept: doAccept,
        onUnpair: doUnpair,
        onExec: doExec,
        onSeed: doSeed,
        onStopJob: stopJob,
        onRestartTunnel: restartTunnel,
        ports: {
          ...ports,
          onSvc: (v) => setPorts((p) => ({ ...p, svc: v })),
          onDisc: (v) => setPorts((p) => ({ ...p, disc: v })),
          onApplyPorts: applyPorts,
        },
      }
    return h('div', { className: 'fn-root' },
        h('style', null, CSS),
        pairRequestModal(state),
        head(st, statusError),
        nicsLine(st),
        grid(st),
        neighborBlock(),
        doctorBlock(),
        streamFeed(),
        st && bootIssue(st) ? h('div', { className: 'fn-err' }, '启动异常：' + bootIssue(st)) : null,
        portCard(state),
        devices(peers, pairedList, state, setPeer),
        pairForm(state),
        clientBuildBlock(),
        lobbyBlock(state),
        execForm(state),
        err ? h('div', { className: 'fn-err' }, err) : null,
        out ? h('pre', { className: 'fn-pre' }, out) : null,
        auditTable(rows),
        tunnelsAndJobs(st, state))
    }
    function apply(ctx) {
      // 注册收进 effect：插件重载时 disposer 会自动摘掉旧条目，不会撞「duplicate id」。
      ctx.effect(function* () {
        yield ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 23,
          label: () => 'fishnet',
        }, FishnetIcon))
        yield ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, () => h(Panel, null)))
      }, 'dsh-fishnet: panel slots')
    }
    // 额外导出纯渲染/取数工具：test/neighbor-ui.test.mjs 用假 React + 假 api 直接断言渲染树与请求参数
    return {
      name: 'dsh-fishnet',
      inject,
      apply,
      fmtSize,
      joinPath,
      nicsLine,
      peerList,
      peerRead,
      peerRowsView,
      shareChip,
      breadcrumbOf,
      browseView,
      doctorBadge,
      checksView,
      doctorReportView,
      clientBuildView,
      CB_ROLE_COPY,
      CB_DEVICE_TTL_OPTIONS,
      CB_DEVICE_TTL_COPY,
      CB_ONE_TIME,
      CB_EXPIRED,
      LEVEL_META,
      NB_EMPTY_TEXT,
      NB_PREVIEW_FAIL,
    }
  },
})
