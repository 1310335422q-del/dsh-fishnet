# Changelog

All notable changes to this project will be documented in this file.

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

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
