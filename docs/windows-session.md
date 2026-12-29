# 跨网局域网大厅（单包通用 · Windows）

> **定位一句话**：有公网入口的机器当会话服务器，**每台服务器只生成一个通用 Windows 包**；谁解压双击都连上同一台服务器、进入**同一个局域网大厅**。只有 1 人时保留 10 分钟，2 人及以上自动开厅并持续维持。

## 是什么

临时大厅（见 [lobby.md](./lobby.md)）依赖局域网 UDP 发现，跨公网的朋友凑不进来。**跨网局域网大厅**补上这块：公网机器运行会话服务（session broker），它按需为当前「常设大厅」创建：

- 一个**私有 ZeroTier 虚拟局域网**（成员之间是真实的二层网络，游戏 LAN 列表/广播可见彼此）；
- 一个**本机 fishnet 临时大厅**（broker 自己当房主，下发 `status`/`http` 最小权限凭证）。

同一个包可以复制给任意多人；无需房间码、无需手动填服务器地址：

```
把唯一通用包发给任意多人 → 各自解压双击 start-session.bat
  → 第 1 个人：服务器按需创建「常设大厅」（保留 10 分钟）
  → 第 2 个人到达（10 分钟内）：自动激活
      ① ZeroTier 虚拟局域网授权 ② 本机创建 fishnet 临时大厅 ③ 全员下发凭证
  → 2 人及以上：持续维持，随时可以再来人（即刻授权 + 加入大厅）
  → 最后 1 人离开（或保留超时 / 管理员关闭）：散场即焚
```

### 生命周期规则（常设大厅）

| 状态 | 规则 |
|---|---|
| 0 人 | 无大厅（下一人连接时按需新建） |
| 1 人 | 保留 **10 分钟**；期间第 2 人到达即转为激活 |
| ≥2 人 | 自动激活并**持久维持**（不设到期时间），新成员随时可加入 |
| 激活后降到 1 人 | 重新进入 10 分钟保留；保留期内有人回来则恢复持久 |
| 最后 1 人离开 / 10 分钟到期 | 立即散场：删 ZeroTier 网络 + 关 fishnet 大厅 + 清 RAM 凭证 |
| 管理员 `close` | 立即散场（无论当前人数） |

- **无房间码**：常设大厅由服务器按需创建，客户端 `claim` 不传 `roomCode` 即自动加入；每次重新开厅会生成新的 ZT 网络，散场即删。
- **同一时段、同一服务器 = 同一个大厅**：服务器同时只维护一个常设大厅；任何拿到同一个通用包的人，只要在同一时段连上这台服务器，都会进入它。
- **兼容旧模式**：按房间码建房 + 按席位生成定制包（`--code`/`--names`）的老流程仍然保留，规则见本文末尾。

## 服务端

### 部署

会话服务器是独立 HTTP 入口 `session/server.mjs`，部署在 nginx 之后只暴露 `/v1/session/*` 与 `/healthz`（默认监听回环 `127.0.0.1:39752`）：

```bash
FISHNET_SESSION_PORT=39752 \
FISHNET_SESSION_ADMIN_TOKEN=<32字符以上强令牌> \
FISHNET_ZT_AUTHTOKEN_FILE=/var/lib/zerotier-one/authtoken.secret \
FISHNET_SESSION_STORE=/var/lib/fishnet-session/sessions.jsonl \
node session/server.mjs
```

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `FISHNET_SESSION_PORT` | `39752` | 监听端口 |
| `FISHNET_SESSION_HOST` | `127.0.0.1` | 监听地址（经 nginx 反代对外） |
| `FISHNET_SESSION_ADMIN_TOKEN` | 空 | 管理员令牌；生产必填且 ≥32 字符 |
| `FISHNET_ZT_AUTHTOKEN_FILE` | 必填 | 本机 ZeroTier 控制器 `authtoken.secret` 路径（自建控制器模式，1.14+） |
| `FISHNET_ZT_API_BASE` | `http://127.0.0.1:9993` | ZeroTier 控制器 API 基址 |
| `FISHNET_SESSION_STORE` | `./data/fishnet-session.jsonl` | 台账 JSONL（只记 room/activate/close 事件，无密钥） |
| `FISHNET_SESSION_LOBBY` | `1` | `=0` 时本进程不承载 fishnet 大厅，只做 ZT 虚拟局域网 |

进程身份（`deviceId`）存在台账同目录的 `id` 文件，重启不变。常设大厅为 RAM 状态：服务重启后旧大厅消失，下一次连接会自动新建（旧的 ZT 网络由启动时的对账清理）。

### 生成唯一通用包（每台服务器一个）

```bash
node tools/make-session-batch.mjs --home \
  --server=https://fishnet.idealcity.site \
  --out dist \
  --zt-msi /path/to/ZeroTier.msi \
  --embed-node /path/to/portable-node-dir
```

- 只产出一个通用包：`dist/fishnet-session-home-<version>.zip`（环境无 PowerShell 时回退 `.tgz`；Windows 上用 7-Zip/资源管理器即可解压 tgz）。
- `start-session.bat` 只内置服务器地址，**不含房间码/席位名**；`--name` 默认取本机主机名（`%COMPUTERNAME%`）。
- `--zt-msi`：把 ZeroTier Windows 安装包放进 `redist\ZeroTier.msi`（附 sha256），首次运行静默安装；不提供则脚本提示官网下载，不阻塞入厅。
- `--embed-node`：把便携 Node（目录里含 `node.exe`）放进 `runtime\`，目标机器没装 Node.js 也能跑。
- 生成 `dist/session-manifest.json`（服务器地址/文件名/时间，**绝不含密钥**）。
- 单包也等价：`node tools/make-standalone.mjs --session --home --server=https://...`。

这个包**只依赖该服务器地址**，不需要按局重新生成：任何人在任何时候拿它双击，都会连上服务器；大厅是否存在由服务器按上面的生命周期规则自动决定。

### HTTP 路由

| 路由 | 鉴权 | 说明 |
|---|---|---|
| `GET /healthz` | 公开 | 健康检查 + 活跃房间数 |
| `POST /v1/session/claim` | 公开 | 认领：**不传 `code` 即加入常设大厅**；返回 `roomCode` 与席位 |
| `POST /v1/session/wait` | 公开 | 长轮询（最长 30s）等激活/变化；散场/过期 410 |
| `POST /v1/session/leave` | 公开（席位 key 校验） | 离场；最后 1 人离开会立即散场 |
| `GET /v1/session/status?code=…` | 公开（admin 头看全字段） | 成员/人数/激活态/ZT IP；admin 另见 nwid/scopes 等 |
| `POST /v1/session/room` | admin | 按房间码建房（旧模式/显式房间） |
| `POST /v1/session/close` | admin | 按 `code` 关闭房间（含常设大厅） |
| `GET /v1/session/admin/rooms` | admin | 全量房间表（含 `home:true` 标记） |

常设大厅在首次无码 claim 时自动创建，房间码（6 位）由服务器生成并随 claim 响应返回；客户端后续 `wait`/`leave` 用这个 `roomCode`。`claim` 必填 `name`、`publicKey`，可选 `ztMemberId`（本机 ZeroTier 成员 ID，用于激活时授权）。

## 客户端（Windows 通用包）

参与者只需三步：

1. **解压**：把通用包解压到任意文件夹。
2. **双击 `start-session.bat`**：脚本会先请求管理员权限（UAC 弹窗，点「是」——因为 `zerotier-cli` 只有管理员才能加入虚拟局域网）；随后自动找到 Node（系统 → 包内 `runtime\node.exe` → 提示装 Node），首次运行还会静默安装 ZeroTier，然后执行 `bin\fishnet-session.mjs --server=<内置服务器>`。
3. **等待/开厅**：窗口显示「等待队友加入 1/2（单人保留 10 分钟）」；第二个人到达后自动进入 ZeroTier 虚拟局域网与 fishnet 大厅，显示在线成员。**Ctrl+C 或关窗口**退出时自动释放席位、退出 ZT 网络、本机 RAM 凭证即焚。

### `bin/fishnet-session.mjs` 参数表

| 参数 | 默认 | 说明 |
|---|---|---|
| `--code=XXXXXX` | 省略 | 省略即加入服务器常设大厅；给出则加入指定房间（旧模式） |
| `--name=名字` | 主机名 | 本机显示名（最长 64 字符） |
| `--server=URL` | `https://fishnet.idealcity.site` | 会话服务器地址（通用包已内置） |
| `--ctl-port=N` | `39799` | 本机 fishnet daemon 的 ctl 端口；未运行会自动预启动 |
| `--state-dir=DIR` | `~/.dsh/fishnet` | daemon 状态目录（凭证采纳时读 daemon.json 探测服务端口） |
| `--online-loops=N` | 无限 | 在线轮询轮数上限（测试/无人值守用） |

流程：认领席位 → 长轮询等激活（单人最多等 10 分钟）→ 加入 ZeroTier 虚拟网 → 采纳 fishnet 大厅凭证（仅 RAM）→ 在线显示；退出自动 `leave` + `zerotier-cli leave`。

## 生命周期与蒸发路径

- **服务器**：常设大厅状态全在进程 RAM（房间、席位、凭证、ZT nwid）；`activate` 时创建 ZT 网络与 fishnet 大厅，`close`/最后一人离开/单人 10 分钟到期时 `lobby.close()` + `zt.deleteNetwork()`，随后成员清空。
- **客户端**：`peerKey/myKey` 只写入本机 daemon 内存大厅（`/ui/lobby-adopt` → `lobby.setJoined`），**绝不落盘**（不写 trust.json）；退出时 `/ui/lobby-leave` 清记录 + `zerotier-cli leave` 离网。
- **磁盘**：服务器只追加台账事件（room/activate/close，无密钥）与审计记录；客户机 audit/daemon.log 留操作流水。
- **崩溃兜底**：服务器启动时 `reconcile()` 清理无主 ZeroTier 网络；常设大厅运行时由周期巡检（30s）处理单人保留超时/清理限速表。

## 安全模型

- **无码即开放**：常设大厅不需要房间码，任何拿到通用包的人都能在开放时段加入同一个大厅。**只在需要联机时把包发出去**；散场后把包从公共位置撤下（或轮换服务器地址/端口）。包内只含服务器地址，不含任何秘密。
- **最小权限**：大厅凭证 scopes 默认 `status`,`http`（可选 `stream`）；exec/文件/Job 永远不可用。
- **限速**：claim/wait 每来源 IP 30 次/分钟；claim 必填字段校验。
- **审计**：`session-create` / `session-claim` / `session-activate` / `session-leave` / `session-close` 全量审计。
- **仅出站 HTTPS**：Windows 客户端不需要公网 IP/入站端口；fishnet 与 ZeroTier 的流量走 ZeroTier 加密虚拟网（或同局域网直连）。
- **ZeroTier 自建控制器**：服务器本机 `zerotier-one` 以控制器模式运行（需要入站 UDP 9993 对 ZeroTier 客户端可达；已放行）。每局虚拟网为私有网络、使用成员级 IP 指配。

## 旧模式：按房间码 + 席位包（兼容保留）

仍然可用：

```bash
# 1) admin 建房
curl -sS -X POST https://fishnet.example.com/v1/session/room \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"周五联机","expectedMin":2,"ttlMin":120,"scopes":["status","http"]}'
# → {"ok":true,"roomCode":"K7QX2M","ztNwid":"…"}

# 2) 按席位生成包
node tools/make-session-batch.mjs --server=https://fishnet.example.com \
  --code=K7QX2M --names=大宝,二宝,三宝 --out dist
```

旧模式的房间语义：join 窗口（`ttlMin`，10–720 分钟，默认 120）内凑满 `expectedMin`（2–64，默认 2）自动激活；激活后持久到 `close`。与常设大厅不同，它按房间码区分、可同时存在多个活跃房间（上限 8 个）。**客户端兼容**：带 `--code` 走旧模式，不带走常设大厅。

## FAQ

**Q：为什么只做一个包就可以？**
A：房间里没有预先分配的「席位」：服务器只维护一个常设大厅；谁用包连上服务器就自动成为大厅的一员。只有 1 人时最多保留 10 分钟，避免空占 ZeroTier 网络；第 2 人一到即自动开厅。

**Q：不装 ZeroTier 能进大厅吗？**
能但会降级：客户端探测不到 `zerotier-cli` 时跳过虚拟局域网加入，仅保留 fishnet 大厅流程（跨网「像同一局域网」的直接互通将缺失）。

**Q：窗口一闪就没了 / 找不到 Node？**
脚本结尾有 `pause`；也可在解压目录打开终端运行 `node bin\fishnet-session.mjs --server=…` 看报错。若未内置便携 Node 且系统未装 Node.js，请到 nodejs.org 装 LTS 版后重试。

**Q：管理员怎么关闭当前大厅？**
`GET /v1/session/admin/rooms` 找到带 `home:true` 的房间码，然后 `POST /v1/session/close {"code":"<roomCode>"}`（带 admin 令牌）。

## 测试

- `test/session-broker.test.mjs`：常设大厅无码创建、单人 10 分钟到期、≥2 人激活并持久、降到 1 人重新计时、补人恢复持久、全离开立即散场、旧模式回归。
- `test/session-package.test.mjs`：通用包（home 模式）没有房间码/席位名、指南正确、无密钥泄露。
- `test/session-client.test.mjs` / `test/session-e2e.test.mjs` / `test/zt.test.mjs`：客户端流程、真实 daemon adopt、ZeroTier 控制器适配。
