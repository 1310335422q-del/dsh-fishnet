# 独立节点包（无需 DSH 入网）

> 0.18.0-rc.1 新增。适用场景：想加入局域网 fishnet 网络、但机器上**不想装 DSH** 的 PC（例如给朋友、家人的 Windows 台式机）。

## 定位

dsh-fishnet 通常以 DSH 插件形态安装。但从 0.18 起，连接层已经拆成了独立的常驻进程 `fishnetd`（见 `lib/daemon/main.js`）：它拥有设备身份、信任表、UDP 发现、HTTP 服务、配对、文件传输和审计，**完全不依赖 DSH**。因此可以把它单独打包，交给任何一台没有 DSH 的电脑，双击启动即加入局域网。

典型用途：

- 给同一 WiFi 下的家人/同事电脑入网，本机做控制端；
- 临时接入一台借来的笔记本，拷一个 tgz 就能用，不用配环境；
- Windows 机器不装 Node 全局工具链时的最轻量入网方式。

## 三种获取方式

### 方式一：tgz 交付（无网络依赖，推荐给非技术用户）

在**已经装好 dsh-fishnet 的机器**上构建自包含包：

```bash
node tools/make-standalone.mjs
# → dist/fishnet-node-<version>.tgz
```

包内自包含：`lib/`（含 fishnetd 与全部代码）、`schemastery` 依赖闭包、`start.sh`、`start.bat`、`快速上手.md`。不需要对端装 Node 之外的任何东西（Node 本身仍需要，见 FAQ）。

交付：把 `dist/fishnet-node-<version>.tgz` 拷给对端 PC（U盘 / 微信 / scp 均可）→ 对端解压 → 运行启动脚本即可入网。

### 方式二：npx（对端能联网且装了 Node）

如果对端机器已经装过 `dsh-fishnet` 包（或全局 npm 能拉到它），直接：

```bash
npx dsh-fishnet-node
```

### 方式三：从源码构建

克隆仓库后执行 `node tools/make-standalone.mjs`，产物同方式一。

## 对端主人的运行步骤

解压 tgz 后，进入目录：

**Linux / macOS**

```bash
bash start.sh
```

**Windows**

双击 `start.bat`。

启动后：

1. 节点开始 UDP 广播，出现在同一局域网内装了 dsh-fishnet 的 DSH 实例的 `fishnet_peers` 列表里（未配对状态）。
2. 在 DSH 控制端发起 `fishnet_pair` 配对申请。
3. 对端在浏览器打开 **http://127.0.0.1:39700/ui**，可以看到待配对申请 → 点「允许」；也可以反向生成扫码邀请（`fishnet_pair_invite` 的二维码在这里展示/粘贴加入）。
4. 配对完成，控制端即可对该节点使用文件、Job、事件流等 operator 能力。

停掉 `start.sh` / `start.bat`（Ctrl+C 或关窗口）即离网，本机不保留任何对外服务。

## daemon-config.json 常用配置

节点状态与配置位于本机 `~/.dsh/fishnet/`（可用 `DSH_HOME` 环境变量改根目录）。`daemon-config.json` 常用字段：

| 字段 | 默认 | 说明 |
|---|---|---|
| `displayName` | 主机名 | 在 `fishnet_peers` 里显示的节点名，建议改成容易认的名字（如 `客厅-台式机`） |
| `defaultRole` | `operator` | 新配对默认授予的角色 |
| `root` | `~/.dsh` | 文件读写的沙箱根，对端只能访问此目录内的相对路径 |
| `servicePort` | `39700` | HTTP 服务端口（`/ui` 面板也在此端口），仅监听本机回环 |
| `jobs` | 内置白名单 | 允许对端起的长任务命令白名单，默认收紧，按需增加 |

## 安全边界

- **默认 operator 角色**：独立节点给远端的默认角色是 `operator`——可以做文件传输、Job、事件流，但**不能 raw exec**（不能直接执行任意命令）。需要更高权限时由节点主人在 `/ui` 手动改角色。
- **信任表与审计都在本机**：配对记录、审计日志写在节点本机 `~/.dsh/fishnet/`，不随网络上传；节点主人随时可以查看谁连过、做了什么。
- **可随时解除配对**：`/ui` 页面提供解除配对按钮，点掉即断。
- **停掉即离网**：进程不在，就不在网络里，没有任何后台残留。
- UDP 发现与 HTTP 服务只面向局域网，HTTP 面板仅监听 `127.0.0.1`，外网访问不到。

## FAQ

**Q：对端电脑需要装什么？**
只需 Node.js（建议 ≥18）。tgz 里已带全部依赖闭包，不需要 npm install，也不需要 DSH。

**Q：对端在 `fishnet_peers` 里看不到 / 配不上？**
检查防火墙：发现走 **UDP 39700**（广播），控制面走 **TCP 39700**。家庭路由器的「AP 隔离 / 访客网络」也会拦广播，换到主网络试试。

**Q：机器上已经装了 dsh-fishnet 插件，还能跑独立节点吗？**
可以，两种形态并存。但同一台机器不建议同时跑（端口与状态目录会打架）：有 DSH 的机器用插件形态，没有 DSH 的机器用独立节点。

**Q：如何退网？**
两种方式任选：在 `/ui` 页面点解除配对（保留节点、只断信任）；或直接停掉 start 脚本（彻底离网）。想清干净状态就删 `~/.dsh/fishnet/` 下的信任表。
