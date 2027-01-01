# Changelog

All notable changes to this project will be documented in this file.

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [0.23.0] - 2026-12-31

### Added

- **一键客户端生成 `fishnet_client_build`**：服务端按 flavor（dsh / standalone）、role、脚本有效期、可选设备信任期限、公开 HTTP(S) `baseUrl` 与 DSH profile 生成 Linux/macOS shell + Windows 双击 BAT；下载脚本自带对应 tgz 与 SHA-256。API：`POST /fishnet/api/client-build`（仅回环）；下载路由由短时 buildId 提供。两种平台链接共用一个单次 token，只能成功加入一个客户端。
- **bootstrap join 服务端身份校验**：`/fishnet/pair/join` 返回以持久 Ed25519 network identity 签名的 `fishnet-join-v1` proof，覆盖服务端 id/network id、客户端 id/nonce、token SHA-256、角色、密钥与签发时间；客户端使用生成时固定的公钥验签，serverId 不符或签名/时钟窗口不符即拒绝。
- **配对来源与自动到期**：bootstrap 信任记录标注 `source`、`bootstrapId`；可选 `deviceTtlDays`（1–365）写入 `expiresAt`，到期后由 trust store 自动移除；0/缺省为永久信任。
- **join 响应丢失恢复**：客户端先写不含 token 的 0600 pending 记录，复用同一 id/key/nonce/bootstrapId 精确重试；服务端只对完全匹配的已配对 bootstrap 请求返回同一签名 key，不允许其他设备复用消费过的 token。
- **独立节点 stdin 入网**：`dsh-fishnet-node --join-stdin` 只从 stdin 接收清单，先签名校验与原子写 id/trust/manual-peers，再启动 daemon；普通 standalone 启动行为不变。
- **分形态发布包**：`release.json.standalone` 可登记 `fishnet-node-<version>.tgz` 的文件名、sha256 与大小，standalone flavor 不再误用 DSH 插件 tgz。

### Fixed

- **邀请地址与配对回调**：优先选择真实局域网网卡，不再默认选 ZeroTier、Tailscale 等虚拟地址；邀请解析兼容尾斜杠。配对申请携带申请方服务端口，接收方据此回调确认，解决“允许后无反应”。
- **半配对信任状态**：缺少对端公钥或本地私钥的 trust 记录不再计入已配对；确认阶段回填 `myKey` 并清理失效记录，避免显示已配对但请求返回 `UNTRUSTED_PEER`。
- **扫码摄像头降级**：仅在安全上下文且浏览器支持时显示实时扫码；权限被拒、无摄像头或占用时给出明确提示，并新增“拍照扫码”和粘贴链接备用。

### Security

- 生成器验证发布包 SHA-256 后才发放客户端；生成脚本前先预检过期时间、DSH CLI 与包哈希。
- token 不进入 argv、环境变量、shell history、日志或 pending 文件；生成脚本作为 0600 短期工件，过期或 join 消费后删除。
- join / standalone 启动错误不回显服务端任意错误正文，避免错误消息包含 token 时泄漏。
- 默认新设备为 `operator`；`admin` 需显式指定。文档提示：HTTP 部署应走可信 LAN/加密隧道，跨不可信网络使用具备有效 TLS 的公开入口。

### Tests

- 新增 `test/bootstrap-protocol.test.mjs`、`test/client-build.test.mjs`、`test/client-build-tool.test.mjs`、`test/client-bootstrap.test.mjs`、`test/standalone-join.test.mjs` 与 `test/trust-expiry.test.mjs`；覆盖 Ed25519 证明、双包选择、单次 token、响应丢失重试、到期解绑、shell/BAT 生成与状态文件权限。

## [0.22.0] - 2026-12-30

### Added

- **设备目录台账（peer dir registry）**：解决「每次处理远端项目都要先 pwd/ls/find 找目录」（本机审计：160 次 exec 里 67 次是目录探测）。
  - **学习层**：`fishnet_exec` / `fishnet_run` / `fishnet_read` / `fishnet_write` / `fishnet_list` / `fishnet_ws_sync` 的成功回包本来就带对端解析后的绝对路径（`cwd` / `path`），现在顺手记进 `<stateDir>/peer-dirs.json`（原子写、0600、只记已配对 peer；临时大厅 peer 不落盘）。同路径合并累加 `hits`，`score` 用 frecency（半衰期 7 天）而非裸次数；深度 >4、`node_modules` 之类噪音目录、`~/.ssh` 之类敏感路径一律不记。
  - **声明层**：新增 `dirs` 配置（`path`/`alias`/`kind`/`scope`/`listable`/`confine`/`note`，`path` 可写相对 root 的约定名）＋设备侧自报文件 `<root>/.fishnet/dirs.json`（或 `dirs.d/*.json|yaml|txt`，坏文件只告警不致命）；新增 `GET /fishnet/dirs`（已配对 + `file.read` 才可查）。**默认不外泄绝对路径**（`dirsExposePath=false`，只回 alias/kind/rel），别名由对端自己换算。
  - **别名层**：所有文件/执行工具与 job 的 `cwd`/`path` 支持 `~别名/子路径`、`@alias/...`、`@latest`、`@project`；未命中返回候选别名而不是硬报错；非别名的相对/绝对路径行为完全不变。内部寻址为 `~peer/alias` 两级命名空间，别名强制小写、禁 `: / \`。
  - **新工具 `fishnet_dirs`**：`list` / `refresh` / `remember` / `forget` / `reset`（后两者进 90 天抑制表，不再推荐）。
  - **失效策略**：两段式——学到条目 7 天未引用转 `stale`（软）、30 天物理删除（硬）、声明/pinned 条目不失效不删除；`gc` 每 60 分钟最多一轮、顺带在已有调用里触发，不起新定时器；每 peer ≤64 条，超限先淘汰 score 最低且未 pinned 的。
  - **面板**：网络邻居卡片每台设备多一行「目录台账」（声明 + 学习），新增回环聚合端点 `GET /fishnet/api/dirs` / `/ui/dirs`，`panel-api` 白名单加 `/dirs`。
  - **能力位**：`FEATURES` 加 `dirs`（只加 1 个能力位，**目录清单不进 UDP 广播**）。
  - 新增配置：`dirsExposePath`、`dirLedger`（`on|learn|learn-ram|off`，默认 `learn`）、`dirLedgerMax`、`dirLedgerExpireDays`、`dirLedgerPurgeDays`。
  - 新增测试：`test/peer-dirs.test.mjs`（16 例纯函数/内存假 fs）、`test/peer-dirs-e2e.test.mjs`（两个真实 daemon 配对后验证：声明默认不外泄路径、`~alpha` 由对端展开、未命中给候选、list 后学习层记账）。

## [0.21.1] - 2026-12-30

### Fixed

- **修复 `fishnet_pair` 工具引导自锁（回归）**：`tools.js` 的 pair 走 `peerRequest → peerTransport → signHeaders`，而 `signHeaders` 在 trust 无记录时抛 `未与 X 配对`——配对申请本身要求尚未建立的信任，工具路径永远发不出首条未配对请求（面板路由因走 `httpJson` 无签名直连而不受影响）。修法：transport 新增公开端点白名单（`/fishnet/pair/*`、`/fishnet/hello`、`/fishnet/healthz`、`/fishnet/invite/*`），无信任记录时允许无签名直连；有信任记录仍照常签名。
- **`/fishnet/pair/confirm` 回写补审计**：发起方收到对端 confirm 时落 `dir:in, op:pair-confirm`，与 pair-request 的 `dir:in` 对齐，可追溯"对端何时确认了这条配对"。
- 新增回归测试：公开端点无签名直连（含拒发 `/fishnet/exec`）、有信任时照常签名、confirm 审计。

## [0.21.0] - 2026-12-30

### Fixed

配对链路可靠性专项（手机-腾讯云 12-30 事故复盘，六层根因逐条修复）：

- **面板配对申请补 `requestToken`**：`/fishnet/api/pair-request` 此前只发 `{id, name, key}`，被 0.17+ 接收端必填校验 400 拒绝；现与 `fishnet_pair` 工具流对齐（生成、入 outgoing、随请求发送）。
- **配对中间态落盘**：`pending` / `pendingRequests` / `outgoing` 三张表持久化到 `<stateDir>/pair-state.json`（防抖 tmp+rename），启动按 TTL 恢复——DSH 重启/被杀不再静默丢掉待处理申请；TTL 仍为 10 分钟。
- **收到申请写审计**：`/fishnet/pair/begin` 与 `/fishnet/pair/request` 落 `dir:in` 审计（此前只在 accept 成功时留痕，事后无法追溯对端是否发过）。
- **registry 自环防护**：`createRegistry` 新增 `selfId`，收到本机 id 通告直接丢弃；播种（manual）条目的非 loopback 地址不再被 loopback 源通告覆盖（申请弹回自己、地址被刷成 127.0.0.1:39700 的根因）。
- **实测端口写盘**：服务启动后把真实 `servicePort/discoveryPort` 写 `<stateDir>/ports.json`，转发/运维脚本读它，防 `dsh web --port 0` 重启漂移。
- **信任表原子写 + .bak 恢复点**：`trust.json` 改为 tmp+rename 原子写，每次写前保留上一代 `.bak`；主文件缺失时自动恢复，缓解"升级重装后密钥全丢"。
- **工具提示补确认语义**：`fishnet_pair` 成功提示改为"10 分钟内有效，超时请重发"。

### Changed

- 新增回归测试 `test/pair-recovery.test.mjs`（9 项：源码不变量 + registry 自环/播种保护行为测试）。

## [0.21.0-rc.1] - 2026-12-30

### Added

- **网络自检 `fishnet_doctor`**：只读体检（网卡/服务探活/UDP 广播自环/对端可达/时钟偏移/信任表/ZeroTier 控制器），输出中文体检报告与修复建议；面板与管理页新增「网络自检」卡片（借鉴人类向局域网工具的诊断体验，不做自动改网）。
- **共享目录声明 `shares`**：配置声明愿意被浏览的目录（`[{path, name, read, write}]`），不声明则行为与 0.20 完全一致；新增签名路由 `GET /fishnet/shares` 与回环聚合 `GET /fishnet/api/shares`（/ui/* 同名）。
- **网络邻居**：面板/管理页浏览已配对设备的共享目录（芯片 → 面包屑下钻 → 文本预览/复制路径），复用现有 fs 路由与权限链；新增回环代理 `POST /fishnet/api/list|read {peer, path}`。
- **总览升级**：status 响应新增 `nics` 网卡列表；面板总览显示本机网络环境（缺失字段自动隐藏，向前兼容）。

## [0.20.1] - 2026-12-29

### Fixed

- 通用会话包补上客户端入口 `bin/fishnet-session.mjs`（0.20.0 的会话包只建了空 `bin` 目录，会启动失败）。
- `start-session.bat` 自动请求管理员权限（UAC），否则 Windows 下 `zerotier-cli` 无法加入/退出虚拟局域网；同时兼容 ZeroTier 的两个安装目录与 PATH。

## [0.20.0] - 2026-12-29

### Added

- **常设局域网大厅（每台服务器一个通用包）**：`node tools/make-session-batch.mjs --home --server=<URL>` 生成**唯一一个**通用 Windows 包，同一个包可复制给任意多人；解压双击 `start-session.bat` 即自动连接服务器加入同一个大厅（无需房间码/席位名）。大厅由服务器按需创建：**只有 1 人时保留 10 分钟**，**2 人及以上自动激活并持久维持**（含 ZeroTier 虚拟局域网 + fishnet 临时大厅），期间任何人随时连接都进入同一个大厅；最后一人离开或管理员关闭即散场。会话服务 `/v1/session/claim` 不传房间码即走常设大厅，原按房间码分发方式保持兼容。

## [0.19.0] - 2026-12-29

### Added

- **跨网会话大厅（Windows 包分发）**：服务器建房（6 位房间码 + 每局一个 ZeroTier 虚拟局域网）→ 按席位生成 Windows zip（start-session.bat 内嵌 `--code`，首次自动装 ZeroTier 客户端）→ 朋友解压双击即认领席位 → **凑满 2 人自动激活**（授权虚拟网成员 + 创建 fishnet 临时大厅）→ 激活窗口内不限人数加入、晚到者即时授权准入 → **激活后持久运行直到房主关闭**（散场即焚：删虚拟网 + 凭证蒸发，磁盘零残留）。组件：lib/session-broker.js + session/server.mjs（7 路由 nginx 后暴露）+ lib/lan/zt.js（自建 ZeroTier 控制器封装）+ lib/client/session-client.js + bin/fishnet-session.mjs + tools/make-session-batch.mjs。详见 docs/windows-session.md。

## [0.18.0] - 2026-12-29

### Added

- **独立节点包**：`node tools/make-standalone.mjs` 构建自包含 tgz（lib + schemastery 依赖闭包 + start.sh/start.bat + 快速上手.md），拷给无 DSH 的 PC 解压一键入网；另提供 `npx dsh-fishnet-node` 入口。对端通过 http://127.0.0.1:39700/ui 处理配对申请与扫码邀请，默认 operator 角色（不能 raw exec），信任表/审计留在本机。详见 [docs/standalone.md](./docs/standalone.md)。
- **临时大厅**：6 位短码、RAM 临时信任（与长期配对隔离）、scopes 最小权限（默认 `status`/`http`，可选 `stream`；exec/文件/Job 永不可用）、散场即焚、磁盘 trust 零残留——游戏联机/临时协作等场景通用；面板 / 本机管理页 / agent 工具（`fishnet_lobby_create/join/status/close`）三入口，join 限速 5 次/分并全量审计。详见 [docs/lobby.md](./docs/lobby.md)。
- **跨网会话大厅（Windows 包分发）**：session broker（`session/server.mjs`）建房 → 席位定制包（`make-session-batch.mjs`，可内置 ZeroTier.msi/便携 Node）→ 双击 `start-session.bat` 凭房间码 claim 席位，凑满自动激活（私有 ZeroTier 网络 + 本机 fishnet 大厅 + 凭证下发）；激活后持久运行、动态加入即刻授权，close 散场即焚（凭证全程 RAM-only，凭证零落盘）。详见 [docs/windows-session.md](./docs/windows-session.md)。

## [0.17.0] - 2026-12-28

### Added

- **邀请扫码配对**：`fishnet_pair_invite` 生成一次性 token（32 字符、单次有效、默认 5 分钟过期），支持终端 ASCII 二维码与 SVG、公开邀请页；面板/管理页可扫码或粘贴 `fishnet://join` URI 与 `http://` URL 双格式加入；移动端支持 BarcodeDetector 摄像头扫码。
- **对端弹窗确认**：配对申请在对端自动弹出遮罩确认框（允许 / 拒绝 / 稍后处理），有 pending 申请时轮询提速到 3 秒。
- **MCP 桥**：零依赖 stdio MCP server（`bin/mcp-server.mjs`），Claude Code / Cursor 等可直接操控配对设备，详见 [docs/mcp.md](./docs/mcp.md)。
- **批量 fan-out**：`fishnet_fanout` 一条命令并发操作 N 台设备（默认并发 4），`exec` / `ping` 聚合结果，详见 [docs/fanout.md](./docs/fanout.md)。
- **SSE 事件流**：`/fishnet/stream/events` 推送（cursor 续传、15s 心跳），面板新增实时事件卡片，详见 [docs/sse.md](./docs/sse.md)。

### Fixed

- 修复 `resolveInRoot` 在 `root='/'` 时所有相对路径被误判越界（`base + '/'` 变成 `//`）的边界 bug。

### Changed

- 开源清理：新增 MIT LICENSE；vendored QR 编码器（qrcode-generator，MIT，`lib/vendor/` 附许可证）；移除个人路径。

## [0.16.x]

- tencent 变体线：daemon 布局适配与稳定性。

## [0.15.0-rc.1]

### Added

- network preview：通用网络控制平面、设备 enrollment（`fishnet_network_join` / `fishnet_network_enroll_status`）、peer 缓存与刷新。
- transport 路由：LAN / 静态地址优先，WebSocket relay 作为跨网 fallback。
- `fishnet_release_apply`：升级后显式重启与版本健康检查。
- ws 同步与既有 Job / Stream / Binary / HTTP 代理原语完善。

[0.17.0]: https://example.invalid/releases/tag/v0.17.0
[0.16.x]: https://example.invalid/releases/tag/v0.16.0
[0.15.0-rc.1]: https://example.invalid/releases/tag/v0.15.0-rc.1
