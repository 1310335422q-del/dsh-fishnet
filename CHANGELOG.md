# Changelog

All notable changes to this project will be documented in this file.

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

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
