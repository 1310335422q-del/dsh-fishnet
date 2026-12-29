# 跨网会话大厅（Windows 包分发）

> **定位一句话**：跨公网的「按局联机」——服务器建房 → Windows 席位包入局 → ZeroTier 虚拟局域网 + fishnet 临时大厅；不限人数、凑满即激活、激活后持久运行到散场。

## 是什么

临时大厅（见 [lobby.md](./lobby.md)）依赖局域网 UDP 发现，跨公网的 Windows 朋友凑不进来。**会话大厅**补上这块：一台有公网入口的机器当**会话服务器**（session broker），管理员「建房」拿到 6 位房间码，把每个席位定制的 Windows 压缩包发给朋友；朋友解压双击 `start-session.bat`，包凭房间码向服务器**认领席位**（claim），服务器把人聚到同一个房间：

- **凑满即激活**：认领人数达到 `expectedMin`（默认 2）后自动激活——把已入网成员授权进一个**私有 ZeroTier 网络**（虚拟局域网），并在服务器本机以 lib/lobby.js 直连方式创建一个 **fishnet 临时大厅**（broker 自己当房主，不跑完整 index.js），随后给每个席位下发大厅凭证。
- **不限人数**：`expectedMin` 只是「何时开张」的下限；激活后任何人凭码仍可随时加入，即刻授权 ZT + admit 进既有大厅（roster 实时刷新）。
- **激活后持久运行**：join 窗口（`ttlMin`）只约束「凑满之前」；激活后的房间不再受窗口约束，一直运行到管理员 `close` 或服务器进程重启。
- **即焚哲学不变**：席位凭证（peerKey/myKey）只存在于服务器 RAM 与成员本机 daemon 的 RAM 大厅，**绝不落盘**；散场即全员蒸发，ZT 网络一并删除。

一句话流程：

```
建房(6位房间码) → 席位包分发 → 双击 start-session.bat → claim 席位
   → 凑满 expectedMin 自动激活（ZT 授权 + fishnet 大厅）→ 在线协作 → admin close 散场即焚
```

## 服务器侧

### 部署与 env 表

会话服务器是独立 HTTP 入口 `session/server.mjs`（与 `controller/server.mjs` 同风格，部署在 nginx 之后只暴露 `/v1/session/*` 与 `/healthz`）：

```bash
FISHNET_SESSION_PORT=39752 \
FISHNET_SESSION_ADMIN_TOKEN=<32字符以上强令牌> \
FISHNET_ZT_AUTHTOKEN_FILE=/var/lib/zerotier-one/authtoken.secret \
FISHNET_SESSION_STORE=/var/lib/fishnet-session/rooms.jsonl \
node session/server.mjs
```

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `FISHNET_SESSION_PORT` | `39752` | 监听端口 |
| `FISHNET_SESSION_HOST` | `127.0.0.1` | 监听地址（默认仅回环，经 nginx 反代对外） |
| `FISHNET_SESSION_ADMIN_TOKEN` | 空 | 管理员令牌；生产必填且 ≥32 字符（`NODE_ENV=production` 强校验） |
| `FISHNET_ZT_AUTHTOKEN_FILE` | 必填 | ZeroTier 控制器 `authtoken.secret` 路径（本机 zerotier-one 需启用 controller 模式，1.14+） |
| `FISHNET_ZT_API_BASE` | `http://127.0.0.1:9993` | ZeroTier 控制器 API 基址 |
| `FISHNET_SESSION_STORE` | `./data/fishnet-session.jsonl` | 房间台账 JSONL（只记 room/activate/close 事件，无任何密钥；systemd 部署指向 StateDirectory） |
| `FISHNET_SESSION_LOBBY` | `1` | `=0` 时本进程不承载 fishnet 大厅，只做 ZT 虚拟局域网 |

进程身份（`deviceId`）存在台账同目录的 `id` 文件，重启不变。

### 建房（admin）

```bash
ADMIN_TOKEN='<你的管理员令牌>'
curl -sS -X POST https://fishnet.example.com/v1/session/room \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"周五联机","expectedMin":2,"ttlMin":120,"scopes":["status","http"]}'
# → {"ok":true,"roomCode":"K7QX2M","ztNwid":"ff…","expectedMin":2,"ttlMin":120,
#    "scopes":["status","http"],"expiresAt":173…,"version":1}
```

- `expectedMin`：凑满几人自动激活（2–64，默认 2）。
- `ttlMin`：join 窗口（10–720 分钟，默认 120）；**激活后不再受窗口约束**。
- `scopes`：fishnet 大厅凭证的 scopes 白名单（`status`/`http`/`stream` 的子集，默认 `status,http`；exec/文件/Job 永不可用）。
- 建房同时在本机 ZeroTier 控制器上创建一个私有网络（`fishnet-session-<房间码>`）。
- 同屏活跃房间上限 8 个（第 9 个返回 `503 too_many_rooms`）。

### 认领与等待（客户端调用的公开路由）

```bash
# 认领席位（重复认领返回原席位；name/publicKey 相同视为同一人）
curl -sS -X POST https://fishnet.example.com/v1/session/claim \
  -H 'content-type: application/json' \
  -d '{"code":"K7QX2M","name":"大宝","publicKey":"<本机随机公钥串>","ztMemberId":"<可选，已 join ZT 后的成员id>"}'
# → {"ok":true,"seatId":"…","activated":false,"memberCount":1,"version":2,"credentials":null}
# 凑满后 activated=true，credentials={id,name,key,peerKey,scopes,expiresAt,lobbyCode}

# 长轮询（最长 30s）：version 递增即返回快照（roster + 自己的凭证）；无变化 204；散场/过期 410
curl -sS "https://fishnet.example.com/v1/session/wait?code=K7QX2M&version=2&seatId=<seatId>&timeoutMs=25000"
```

### 房间管理

| 路由 | 鉴权 | 说明 |
|---|---|---|
| `GET /healthz` | 公开 | 健康检查 + 活跃房间数 |
| `GET /v1/session/status?code=…` | 公开（admin 头看全字段） | 成员名/人数/激活态/ZT 分配 IP；admin 另见 nwid/scopes/席位明细 |
| `POST /v1/session/close` | admin | 散场：大厅 close 广播 → 删 ZT 网络 → 成员清空（body `{"code":"…"}`） |
| `GET /v1/session/admin/rooms` | admin | 全量房间表（含过期未清的，`expired: true` 标注） |

### 批量生成席位包

```bash
node tools/make-session-batch.mjs \
  --server=https://fishnet.example.com \
  --code=K7QX2M \
  --names=大宝,二宝,三宝 \
  --out dist \
  --zt-msi /path/to/ZeroTier.msi \
  --embed-node /path/to/portable-node-dir
```

- 为每个席位名产出 `dist/fishnet-session-<席位名>-<version>.zip`（环境无 PowerShell 时回退 `.tgz`），房间码/服务器地址/席位名全部内置在 `start-session.bat` 里，朋友**零输入**。
- `--zt-msi`：把 ZeroTier Windows 安装包内置到包内 `redist\ZeroTier.msi`（附 sha256），首次运行静默安装；不提供则脚本提示官网下载，不阻塞入厅。
- `--embed-node`：把便携 Node（目录内含 `node.exe`）内置到 `runtime\`，目标机器没装 Node.js 也能跑。
- 同时产出 `dist/session-manifest.json` 汇总清单——**只含房间码/席位文件名/时间，绝不含任何密钥**。
- 单席位等价命令：`node tools/make-standalone.mjs --session --server=… --code=… --name=席位名`。

### reconcile（孤儿网络对账）

台账 JSONL 记录每个 ZT 网络的 room/activate/close 事件。服务器进程崩溃没来得及 close 时，ZT 网络会成为「孤儿」。重启后调用 `broker.reconcile()`：对比台账里每个 nwid 的**最后一个事件**与本进程活跃房间，把「无 close 记录且不在活跃表」的网络删掉，并把清理动作写回台账（二次执行幂等）。已正常 close 的网络不清理；过期未激活房间的网络同样视为孤儿。当前版本需运维脚本显式触发（后续版本计划在启动时自动执行）。

## 客户端侧（Windows 席位包）

朋友三步进大厅：

1. **解压**：把收到的 zip 解压到任意文件夹。
2. **双击 `start-session.bat`**：脚本自动找 Node（系统 → 包内 `runtime\node.exe` → 提示装 Node），首次运行静默安装 ZeroTier（弹一次 UAC，点「是」），随后执行 `bin\fishnet-session.mjs`。
3. **等激活**：窗口显示认领/等待进度，凑满 `expectedMin` 后自动进入虚拟局域网与大厅，显示在线成员；**Ctrl+C（或直接关窗口）退出**即自动释放席位、退出 ZT 网络，凭证即焚。

### `bin/fishnet-session.mjs` 参数表

| 参数 | 默认 | 说明 |
|---|---|---|
| `--code=XXXXXX` | 必填 | 6 位房间码（席位包已内置，无需手输） |
| `--name=名字` | 主机名 | 本机显示名（最长 64 字符） |
| `--server=URL` | `https://fishnet.idealcity.site` | 会话服务器地址 |
| `--ctl-port=N` | `39799` | 本机 fishnet daemon 的 ctl 端口；daemon 未在跑会自动预启动（隔离 env） |
| `--state-dir=DIR` | `~/.dsh/fishnet` | daemon 状态目录（adopt 时按 `daemon.json`/`daemon-config.json` 探测服务端口） |

流程：认领席位 → 长轮询等激活 → ZeroTier 入网 → 大厅凭证采纳（仅 RAM）→ 在线显示；退出自动 leave + `zerotier-cli leave`。

### FAQ

**Q：弹出的 UAC 授权框是什么？**
ZeroTier 客户端首次静默安装需要管理员权限，点一次「是」即可，只在首次出现。

**Q：防火墙第一次弹窗要不要放行？**
要。选「允许访问」，ZeroTier 与 fishnet 都需要网络通信（仅入站于 ZeroTier 虚拟网内）。

**Q：提示找不到 zerotier-cli？**
ZeroTier 未安装成功。手动运行包内 `redist\ZeroTier.msi`，或按提示去官网下载安装后重试。

**Q：没装 ZeroTier 也能进大厅吗？**
能，但会降级：客户端探测不到 `zerotier-cli` 时**跳过虚拟局域网加入并继续大厅流程**（提示「仅影响局域网互通，大厅继续」）——fishnet 大厅凭证采纳不受影响；跨网直连能力缺失，仅「经服务器中转/同网段」可达时可用。

**Q：窗口一闪就没了？**
脚本结尾有 `pause`；若仍闪退，在目录里打开终端手动运行 `node bin\fishnet-session.mjs` 看报错。

## 生命周期

```
建房 createRoom
  │  生成 6 位房间码 + 私有 ZT 网络；expiresAt = now + ttlMin（join 窗口）
  ▼
[join 窗口内] claim#1 → 席位落位（无凭证）          ← 未激活：窗口一过即 room_expired(410)
  │
claim#2（凑满 expectedMin）══════> 自动 activate：
  │                                  ① ZT authorize 全员 ② 本机建 fishnet 大厅
  │                                  ③ 全员下发凭证 ④ version bump（wait 立即可见）
  ▼
[激活后] 持久运行：不再受 join 窗口约束；动态加入即刻 authorize + admit；
  │       roster/凭证变化 version 递增，成员长轮询 wait() 实时感知
  ▼
散场：admin closeRoom（或服务器进程重启）
        ├─ lobby.close()：fishnet 大厅散场，房主侧成员表清空
        ├─ zt.deleteNetwork()：ZT 网络删除，成员自动离网
        └─ 活跃表移除：wait 立即收到 410 room_closed；再 claim/status 均 404
```

**凭证与网络的蒸发路径**：

- 服务器侧：席位凭证只在 broker 内存（`room.members`）；`closeRoom` 后 `members.clear()`，RAM 凭证消失。
- 成员侧：`myKey/peerKey` 只进本机 daemon 的 RAM 大厅（`/ui/lobby-adopt` → `lobby.setJoined`），**绝不写 trust.json**；客户端退出时 `/ui/lobby-leave` 清记录 + `zerotier-cli leave` 离网。
- 网络侧：ZT 网络随 `closeRoom` 删除；崩溃残留由 reconcile 兜底清理。
- 磁盘侧：全程只有台账 JSONL 追加房间事件（room/activate/close，无密钥）与审计记录；本机 audit/daemon.log 留操作流水。

## 安全模型

- **码即能力**：6 位房间码就是席位认领凭证（复用大厅码表，去易混字符）。拿到码即可入局，因此**建议按局轮换**：每场会话建新房间、散场即弃，绝不复用旧码。
- **限速**：claim/wait 每来源 IP 30 次/分钟；房间码错误每 IP 5 次/分钟（防短码在线穷举），超限 429。
- **审计**：`session-create` / `session-claim` / `session-activate` / `session-close` / `session-reconcile` 全量写审计（含来源方向）。
- **仅出站 HTTPS**：Windows 客户端对公网只需**出站** 443 访问会话服务器，无需公网 IP、无需开入站端口；fishnet 与 ZeroTier 的实际协作流量走 ZeroTier 加密虚拟网（或在同一局域网内直连）。
- **最小权限**：大厅凭证 scopes 白名单（默认 `status,http`；可选 `stream`），exec/文件/Job 永不可用；散场即焚，与长期配对完全隔离。

## 实现状态备注（对齐事项）

- 端到端联调（`test/session-e2e.test.mjs`）覆盖 **HTTP 直调路径**：claim（含 publicKey/ztMemberId）→ wait（`seatId` 参数）→ 凭证下发 → adopt → 动态加入 → 持久/过期 → close 全链路真实进程验证。
- `bin/fishnet-session.mjs` 全流程与 broker 的字段契约尚有差异待对齐：`claimSeat` 目前不上送 `publicKey`（服务端必填）、`waitUrl` 用 `seat=` 而服务端读 `seatId=`、`runSession` 期待的 `seat`/`lobby` 结构与 broker 返回的 `me.credentials` 需适配；服务端 `/v1/session/leave` 暂未实现（客户端按 404 兜底忽略，席位随 closeRoom/进程重启清理）。对齐前，直调 HTTP API（见上文路由表）是稳定可用的接入方式。
