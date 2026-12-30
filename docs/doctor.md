# fishnet 网络自检（doctor）

## doctor 是什么

`fishnet doctor` 是一个**只读**的本机网络体检模块（`lib/doctor.js`）：

- 不写任何文件、不改任何系统配置、不开任何监听端口；
- 对外动作只有两类探测性质的操作：HTTP GET（healthz / ZeroTier status）和一条 UDP 广播自环报文；
- 单项探测超时 3 秒，任何一项抛错只把该项记为 fail，绝不中断整体；
- 输出结构化报告（`summary` 计数 + `checks` 列表），同时提供 `formatDoctorText` 渲染成中文终端文本。

报告结构：

```json
{
  "generatedAt": "2026-01-01T00:00:00.000Z",
  "durationMs": 42,
  "summary": { "ok": 5, "warn": 1, "fail": 1, "info": 1 },
  "checks": [
    { "id": "service", "name": "本机服务探活", "level": "ok",
      "summary": "fishnet 服务正常：127.0.0.1:39700（0.21.0）" }
  ]
}
```

## 检查项一览

| # | id | 名称 | 级别含义 |
|---|----|------|----------|
| 1 | `nic` | 网卡枚举 | ok=1 块可用 IPv4 网卡；info=多网卡（UDP 广播走默认路由，其他网卡网段可能互相看不到）；warn=没有任何非内部 IPv4 网卡 |
| 2 | `service` | 本机服务探活 | ok=healthz 200（记录 version/port，含 +1..+9 顺延端口试探）；fail=候选端口全部不通 |
| 3 | `udp-broadcast` | UDP 广播自环 | ok=临时 socket 向 255.255.255.255 发包并自收成功；warn=收不到自环（广播被拦）；fail=探测本身抛错 |
| 4 | `peers-reachable` | 对端可达性 | ok=全部已配对在线对端 healthz 可达（逐个记录 name/host:port/rtt）；warn=有失联名单；info=当前没有已配对对端 |
| 5 | `clock-skew` | 时钟偏移 | ok=偏移 ≤ replayWindowMs/2；fail=超限（v2 签名会 401）；info=对端版本过旧，healthz 无 serverTime 无法测 |
| 6 | `trust-store` | 信任表抽查 | ok=记录字段完整；warn=有条目缺 peerKey；info=信任表为空；fail=trust.json 读取失败 |
| 7 | `zt-controller` | ZeroTier 控制器（可选） | 仅当 `config.network.enabled` 或环境变量 `FISHNET_ZT_AUTHTOKEN_FILE` 存在时检查；200/401 都算控制器存活（ok）；info=网络层未启用跳过；fail=127.0.0.1:9993 连不上 |
| 8 | `mtu-misc` | 环境杂项 | 恒为 info：主机名、fishnet 状态目录（DSH_HOME/fishnet）、审计日志开关、插件版本、网卡 MTU（Linux best-effort） |

级别含义：`ok` 正常 · `warn` 有隐患但能用 · `fail` 功能受损需处理 · `info` 仅提示。`level != ok` 时必带中文 `hint` 修复建议。

## 常见 FAIL/WARN → 修复对照表

| 症状 | 常见原因 | 修复 |
|------|----------|------|
| `service` fail，端口无监听 | fishnet 服务没在跑 | 重启 DSH profile（插件随宿主启动）；确认 `enabled` 总开关打开 |
| `service` fail，端口被其它进程占用 | 端口被占 | 查占用（`ss -tlnp \| grep 39700` / Windows `netstat -ano`），或调整 `servicePort` |
| `udp-broadcast` warn/fail | 本机防火墙拦 UDP 广播、容器/WSL2 NAT 网络不回环广播 | 放行 UDP `discoveryPort`（默认 39700）；容器网络属预期限制，用 `staticPeers` 静态对端互联 |
| 对端之间互相发现不了但 `udp-broadcast` 是 ok | 路由器开了 AP 隔离 / 客户端隔离 | 关闭路由器 AP 隔离；改不了路由器就用 `staticPeers` 或会话大厅（fishnet_lobby） |
| `peers-reachable` warn 有失联名单 | 对方离线、防火墙、跨网段 | 对方离线等它上线；跨网段请用会话大厅（fishnet_lobby）；长期失联可重新扫码配对 |
| `clock-skew` fail「两端时钟差 X 秒」 | 一端时钟漂移，v2 签名校验会 401 | 两端对时：Linux `timedatectl set-ntp true`，Windows 开「自动设置时间」；偏移须小于 `replayWindowMs/2` |
| `trust-store` warn 缺 peerKey | 信任表条目损坏 | `fishnet_unpair` 解除后重新 `fishnet_pair` 配对 |
| `zt-controller` fail 控制器连不上 | zerotier-one 未运行 | `sudo systemctl start zerotier-one`（Windows 启动 ZeroTierOneService 服务） |

## Agent 用法（预告，接线后生效）

- MCP/工具：`fishnet_doctor` —— 无参数，返回结构化报告与 `formatDoctorText` 中文文本，agent 排障第一步先跑它。
- 面板：网络页新增「网络自检」卡片，一键体检并以红黄绿展示各项。
- 接线位置：`lib/tools.js` 注册工具、`lib/ui.js` + `lib/index.js` 提供 `/fishnet/api/doctor` 与 `/ui/doctor` 路由；核心逻辑只在本模块（`createDoctor` / `formatDoctorText`）。
