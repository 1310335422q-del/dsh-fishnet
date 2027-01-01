# dsh-fishnet（插件）

[English](./README.en.md)

同一局域网内的 DSH 实例自动发现、配对并互相暴露能力。0.9 起它不只是“远程命令 + 文件”，而是设备控制面的原语：**Job / Stream / Binary / HTTP 代理**；0.11 起再加**工作区目录同步**；0.15 起增加通用网络控制平面、设备 enrollment、peer 缓存、transport 路由和可选 WebSocket relay。

## 安装

```bash
# 方式一：npm（推荐，配好镜像后国内秒装）
dsh plugin --profile web add dsh-fishnet

# 方式二：从 GitHub 指定版本直装（无需 npm）
dsh plugin --profile web add github:1310335422q-del/dsh-fishnet#v0.17.0

# 方式三：本地 tgz
dsh plugin --profile web add file:./dsh-fishnet-0.17.0.tgz
```

装完重启对应 profile 即可；局域网内其他 DSH 实例同样安装后可互相发现。

## 独立节点（无需 DSH 入网）

从 0.18 起，fishnet 的连接层拆成了独立常驻进程 `fishnetd`，可以脱离 DSH 单独跑：把自包含的 tgz 包拷给局域网内另一台 PC（U盘/微信/scp），解压后 `bash start.sh`（Windows 双击 `start.bat`），**不装 DSH** 即加入局域网；对端浏览器打开 http://127.0.0.1:39700/ui 就能看待配对申请、点允许、扫码邀请。独立节点默认给远端 operator 角色（不能 raw exec），信任表与审计都在对端本机 `~/.dsh/fishnet`。

```bash
# 在装了插件的机器上构建自包含包 → dist/fishnet-node-<version>.tgz
node tools/make-standalone.mjs

# 或者，装了 dsh-fishnet 包的机器直接起
npx dsh-fishnet-node
```

获取方式、运行步骤、`daemon-config.json` 配置与安全边界详见 [docs/standalone.md](./docs/standalone.md)。

## 临时大厅（短码联机）

短码进场的**临时协作会话**：房主创建一个 **6 位短码大厅**，任何人输码即入，散场（或 TTL 到期）后所有临时凭证蒸发、磁盘零残留。大厅是 RAM 里的临时信任，与长期配对完全隔离，scopes 最小权限（默认 `status`/`http`，可选 `stream`；exec/文件/Job 永远不可用）。典型用法是和朋友临时联机打游戏，也适合临时让同事进场看状态、访问一个本机演示服务。三个入口：DSH 面板「临时大厅」卡片、本机管理页 `http://127.0.0.1:39700/ui`、agent 工具 `fishnet_lobby_create / lobby_join / lobby_status / lobby_close`。

```
# agent 工具（LLM 帮玩家操作）
fishnet_lobby_create({ name: "周五桌游夜" })   # → code，如 "K7QX2M"
fishnet_lobby_status()                        # 成员列表（3 秒一刷新）
fishnet_lobby_close()                         # 散场，凭证全灭

# 管理页 / 面板（本机回环）
POST /ui/lobby-create   { name?, ttlMin?, scopes? }
POST /ui/lobby-join     { code, host? }       # host 可选：跨网段广播不到时手动填
POST /ui/lobby-close / POST /ui/lobby-leave
```

独立节点场景：朋友拿到自包含节点包后双击 start 脚本，在欢迎入口输入 6 位码即可进场（start 内置输码入口见 0.18.0-rc.2；rc.1 先用管理页输码）。权限、生命周期、防爆破与跨网段说明详见 [docs/lobby.md](./docs/lobby.md)。

## 跨网局域网大厅（单包通用 · Windows）

跨公网联机不需要按人做包：有公网入口的机器当**会话服务器**，`tools/make-session-batch.mjs --home --server=...` 为整台服务器只生成**一个**通用 Windows 压缩包，复制给谁都能用。参与者解压双击 `start-session.bat` 就会自动连上服务器并加入**同一个局域网大厅**——不用房间码、不用输任何东西；同一时段连上同一台服务器的人都在一个厅里。

- 只有 1 人：大厅保留 10 分钟；期间第二个人进来即自动激活并持久维持（ZeroTier 虚拟局域网 + fishnet 临时大厅，2 人起一直有效）。
- 2 人及以上：持续有效，随时可以再有新朋友双击同一个包加入；直到最后一人离开或管理员关闭。
- 散场即焚：ZT 网络删除、大厅凭证蒸发，磁盘零残留。

```
生成唯一通用包 → 发给任意多人 → 双击 start-session.bat
  → 1 人等待（10 分钟保留）→ 第 2 人自动开厅（虚拟局域网 + 临时大厅）
  → 2 人以上持续维持，随时可加入 → 最后一人离开/管理员关闭即散场
```

客户端对公网只需出站 HTTPS，无公网 IP 要求；scopes 最小权限（默认 status/http）、限速与审计同临时大厅。按房间码分席位的老模式（`--code`/`--names`）仍保留兼容。详见 [docs/windows-session.md](./docs/windows-session.md)。

## 网络邻居与自检（0.21）

面向人的局域网视图：配置 `shares` 声明愿意被浏览的目录后，朋友的面板「网络邻居」里就能点开浏览（复用现有配对 + file.read 权限链，不声明不可见）；`fishnet_doctor` 一条命令给出网络体检报告（对端可达、时钟偏移、广播自环等，只诊断不自动改网）。

## 设备目录台账（0.22）

远端任务不用再每次 `pwd`/`ls`/`find` 找目录：对端用 `dirs` 配置（或 `<root>/.fishnet/dirs.json`）给目录起短名，控制端被动收割每次调用回包里的绝对路径记进本机台账，工具里 `cwd="~别名/子路径"`、`@latest` 直接寻址（别名由对端换算，**绝对路径默认不外泄**，也不进 UDP 广播）。`fishnet_dirs` 查看/刷新/登记/清除台账；未命中会返回候选别名而非硬报错。详见 [docs/dirs.md](./docs/dirs.md)。

## 能力



| 能力 | 工具 | 说明 |
|---|---|---|
| 发现 | `fishnet_peers` | UDP 广播，显示 RTT 与能力 |
| 配对 | `fishnet_pair` / `fishnet_pair_accept` / `fishnet_pair_invite` | 6 位码、待配对申请弹窗、扫码/粘贴邀请；新配对默认 `operator` 角色 |
| **一键客户端** | `fishnet_client_build` | 生成 Linux/macOS shell 与 Windows 双击 BAT；自动校验服务端身份、安装并配对 DSH / standalone 客户端 |
| 短命令 | `fishnet_exec` | 同步返回，≤900s，输出自动 UTF-8/GBK |
| 长任务 | `fishnet_run` / `fishnet_job` | 起 Job 立即返回 jobId；status/logs（游标）/stop/list |
| 事件流 | `fishnet_stream_append` / `fishnet_stream_read` | append-only JSONL，seq 游标，最长 25s 长轮询 |
| 二进制 | `fishnet_file_get` / `fishnet_file_put` | base64 分块，256KB/块，sha256 校验 |
| **单文件复制** | `fishnet_file_copy` | 按路径上传/下载（≤16 MiB），内容不进模型上下文，不覆盖 |
| **目录同步** | `fishnet_ws_sync` | 清单比对 + 双向增量，冲突留两份，删除同步可关 |
| **MCP 桥** | `bin/mcp-server.mjs` | 零依赖 stdio MCP server，Claude Code / Cursor 直连配对设备；详见 [docs/mcp.md](./docs/mcp.md) |
| **批量 fan-out** | `fishnet_fanout` | 一条命令并发 N 台设备（默认并发 4），exec/ping 聚合结果；详见 [docs/fanout.md](./docs/fanout.md) |
| **SSE 事件流** | `/fishnet/stream/events` | 面板实时事件推送，cursor 续传 + 15s 心跳；详见 [docs/sse.md](./docs/sse.md) |
| 本机 HTTP | `fishnet_http` | 只代理 127.0.0.1 白名单端口/路径 |
| 文件 | `fishnet_read/write/list` | 文本，限制在 root 内 |
| 运维 | `fishnet_status` / `fishnet_audit` / `fishnet_unpair` / `fishnet_push_plugin` | 状态、审计、解绑、推插件 |

## 单文件复制

`fishnet_file_copy` 传单个文件，只把路径和回执交给模型。例：`{ peer, direction: "push", localPath: "/home/me/fishnet/report.pdf", remotePath: "inbox/report.pdf" }`。`pull` 反向复制，参数名不变。两端均须支持该工具协议，路径受各自 Fishnet 根目录约束，目标父目录必须已存在且支持硬链接。工具校验 SHA-256 后才发布文件，任何同名目标都不覆盖。尚不支持单独的 SSH 对端；不要为此改用 Base64 工具搬运文件。

## 工作区同步（0.11）

一条命令同步任意目录，两端都不需要额外服务：

```
fishnet_ws_sync({ peer: "1e4338fa-…", localRoot: "C:/work/sync", remoteDir: "/root/work/sync", dry: true })
→ ↑2 ↓1 跳过5 冲突0 删除0
```

- 先拉对端清单（`GET /fishnet/ws/manifest`，含 sha256），再按「单边有→推/拉、同 size+sha→跳过、不同→比 mtime」决定动作。
- 真冲突不覆盖：新的写主文件，旧的变成 `<name>.conflict-<local|remote>-<ts>`。
- `deleteMissing: true` 才会删对端多余文件（默认关）；`dry: true` 只算不动。
- 默认跳过 `node_modules/.git/__pycache__/.venv/dist/build/.next/target/.cache`。
- 限制：单文件 16MB、单块 256KB、清单默认最多 20000 项。

## 协议（v2）

- **发现**：UDP 广播（默认 39700），每 5 秒；`hello` 带 `proto:2`、`caps`（含 `job/stream/file/http/scopes/encoding`）。
- **服务**：HTTP，端口从配置值起顺延；transport 自带，绕开 DSH Mobile 的 Basic 鉴权钩子。
- **签名**：
  - v2：`x-fishnet-ts` + `x-fishnet-nonce`，`x-fishnet-key-v2 = HMAC(key, ts + "\n" + nonce + "\n" + body)`；120s 时钟窗口 + nonce 去重。
  - v1：`x-fishnet-key = HMAC(key, body)`，过渡期兼容；`requireV2ForWrite=true` 后写接口强制 v2。
- **角色**：
  - `operator`（新配对默认）：Job、Stream、File、HTTP；不能 raw exec。
  - `admin`：以上 + exec、任意 fs、解绑。旧配对迁移为 admin。
- **邀请**：`POST /fishnet/pair/join`（公开、token 单次校验）与 `GET /fishnet/invite/:token`（公开邀请页）。

## 配置

```yaml
- id: fishnet
  config:
    servicePort: 39700
    discoveryPort: 39700
    root: ''                 # 文件工具沙箱根；空则用 workspace
    daemonMode: false        # true 时连接层常驻 fishnetd（注意：会关闭会话同步）
    defaultRole: operator    # 新配对默认角色
    requireV2ForWrite: false # 两端都升级后建议 true
    replayWindowMs: 120000
    ratePerMin: 120
    maxJobs: 8
    jobLogBytes: 4194304
    streamBytes: 8388608
    fileBytes: 16777216
    maxBodyBytes: 4194304
    jobs:                    # Job 命令目录：operator 只能按名字启动
      mydaemon:
        cmd: "python /opt/myapp/server.py"
        cwd: "/opt/myapp"
        timeoutSec: 0
    httpAllow:               # 本机 HTTP 代理白名单
      - { port: 8795, prefixes: ["/health", "/myapp/api"] }
      - { port: 18790, prefixes: ["/state", "/events", "/look"] }
    network:
      enabled: false         # 开启后加入统一 fishnet 网络
      networkId: default
      controllerUrls: []     # 例如 ["https://fishnet.example.com"]
      relayUrls: []          # 例如 ["wss://fishnet.example.com/v1/relay"]
      identityFile: ''       # 空则使用 DSH_HOME/fishnet/network-identity.json
      preferDirect: true     # LAN/静态地址优先，relay 作为跨网 fallback
      allowRelay: true
      heartbeatMs: 10000
      peerRefreshMs: 30000
```

## 扫码 / 邀请配对

不想输 6 位码时，用邀请完成配对，三步：

1. **发起端创建邀请**：管理页点「创建邀请」，或调用 `fishnet_pair_invite`（可传 `minutes`、`role`、`host`），返回邀请 URL（`http://…`，含二维码 SVG）与 `fishnet://` URI。
2. **对端扫码或粘贴**：对端在管理页「粘贴对端邀请」里粘贴，或用手机扫二维码打开公开邀请页，页面上会自动完成加入。
3. **自动配对**：对端 `POST /fishnet/pair/join` 校验 token 后写入信任，两端即可互相操作，无需再输码。

安全属性：token 为 32 字符随机串、单次有效、默认 5 分钟过期；新配对默认 `operator` 角色；join 与 6 位码配对走同一套信任与签名模型，不会绕过角色限制。管理页（回环）也提供同样的创建/加入入口，并在「待配对申请」区块里确认或拒绝别人发来的配对申请。

## 一键生成客户端

目标设备有 DSH 但尚未安装 fishnet 时，服务器可用 `fishnet_client_build` 一次生成 Linux/macOS `.sh` 与 Windows 双击 `.bat`。例如：

```text
fishnet_client_build({ flavor: "dsh", role: "operator", minutes: 30, profile: "web", baseUrl: "https://fishnet.example.com" })
```

默认角色为 `operator`；`admin` 可授予更强的远程执行能力。两个平台下载链接共用一个**单次**令牌，请选择其中一个运行。默认脚本有效期 30 分钟；`deviceTtlDays` 可选 1–365 天，到期后自动解除信任，省略或设为 0 表示长期信任。`baseUrl` 可指定无路径的 HTTP(S) origin（例如 TLS 反向代理入口），客户端 join 与脚本下载均使用该地址；不填时用 `host` 或自动检测的 LAN 地址。`standalone` flavor 使用 `release.json.standalone` 指向的独立节点包；构建发布时先运行 `node tools/make-standalone.mjs --out dist`，再将 `fishnet-node-<version>.tgz` 的 sha256/size 写入发布清单。

客户端在安装前校验包 SHA-256，配对响应由服务端持久 Ed25519 身份签名；未匹配 server id、nonce、令牌指纹或角色时会停止。生成的安装脚本包含一次性令牌，下载工件过期或配对成功后服务端删除，请只交给目标设备。跨不可信网络时使用配置了有效证书的 HTTPS `baseUrl`；默认 HTTP 仅用于可信局域网或加密隧道。

操作说明与字段表见 [docs/client-bootstrap.md](./docs/client-bootstrap.md)；standalone stdin 入网见 [docs/standalone.md](./docs/standalone.md)。

## 通用网络加入

安装插件的设备可以在 DSH 中使用：

```text
fishnet_network_status
fishnet_network_join({ code: "一次性加入码", name: "我的设备" })
fishnet_network_enroll_status
fishnet_network_refresh
fishnet_network_peers
```

控制平面批准设备后，插件会把 membership 和 peer credentials 保存到 DSH_HOME/fishnet，旧的 LAN/SSH peer 仍然可用。网络模式默认关闭；开启前请配置 `controllerUrls`，跨网设备再配置 `relayUrls`。

## 升级自动化

现有 `fishnet_update` 支持检查/分块下载/SHA256/可选 Ed25519 验签；新增 `fishnet_release_apply` 在同一流程上增加显式的重启和版本健康检查。默认不降级、不重启。只有配置 `release.restartCommand` 后才允许 `restart: true`，建议先对 canary 设备执行，再批量升级。

## 安全边界

- 配对 = 远程能力；`admin` 等价于远程 shell。只给可信设备，访客网络/VPN 下不要开。
- 文件工具限制在 `root`；`exec/job` 的 `cwd` 也限制在 root，但命令本身可以 `cd` 到别处 —— 这是 admin 的已知边界。
- `operator` 的 Job 只能走 `jobs` 目录，不能传任意 `cmd`。
- HTTP 代理只允许 `127.0.0.1` + 端口/路径白名单，不支持 CONNECT/SOCKS。
- Stream 是 best-effort；可靠命令走 Job。Job 日志默认 4MB 截断，Stream 8MB 滚动，File 16MB 上限。

## 开发

```bash
npm test
```

测试覆盖：编码、二进制分块/续传/越界、Stream 游标/长轮询/滚动、Job 启动/日志/停止、v2 重放/时钟/角色、HTTP 白名单、features，以及 `index.js` 的路由/工具装配。

## 边界

- 只做局域网，不做 NAT 穿透；不做远程桌面/画面流。
- 进程内运行；`daemonMode=true` 时连接层在常驻 `fishnetd`，插件重载不断线。
- 旧对端（0.8.x）没有 v0.9 能力：新工具会明确报“对端不支持”，exec/fs 仍可用。
