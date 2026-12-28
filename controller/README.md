# fishnet controller + relay

这是 fishnet 通用网络的最小控制平面和 WebSocket relay。它负责设备 enrollment、membership、peer 列表和 relay 帧转发；业务请求仍由设备间的 fishnet HMAC 认证处理。

## 启动

```bash
cd controller
npm install --registry=https://registry.npmmirror.com
FISHNET_JOIN_CODE='...' \
FISHNET_ADMIN_TOKEN='...' \
FISHNET_STORE=/var/lib/fishnet-controller/controller.json \
NODE_ENV=production npm start
```

生产环境应将服务放在 HTTPS/WSS 反向代理之后，不应直接把明文 HTTP 暴露到公网。`FISHNET_JOIN_CODE` 应轮换，`FISHNET_ADMIN_TOKEN` 不应写入 git 或 DSH session。

建议使用 `deploy/fishnet-controller.service`，并让反向代理把 `/v1/relay` 升级为 WebSocket。控制平面的持久目录需要备份；控制器重启不会改变已发放的 membership token。

## 端点

- `POST /v1/enroll/request`
- `POST /v1/enroll/approve`
- `GET /v1/enroll/status`
- `POST /v1/heartbeat`
- `GET /v1/peers`
- `POST /v1/enroll/revoke`
- `GET /v1/admin/devices`
- `GET /healthz`
- `wss://host/v1/relay`

这是第一版可运行的控制平面。上线前还需要加上 TLS、管理员 UI、join code 生命周期、设备密钥轮换、持久化数据库和限速策略。

Fishnet 客户端升级默认不自动重启。只有在 profile 的 `release.restartCommand` 明确配置后，`fishnet_release_apply({restart:true})` 才会执行重启；这是为了避免在不同的 systemd、Desktop、容器和移动端运行形态中猜错重启命令。
