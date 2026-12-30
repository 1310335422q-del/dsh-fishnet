# 网络邻居与网络自检（0.21.0 人类视图）

## 这是什么

0.21.0 给 fishnet 的两个自带界面（DSH 面板卡片 + 回环管理页）加了「人类视图」能力：

- **网络邻居**：把 agent 才能用的文件能力（fishnet_read / fishnet_list / fishnet_write）
  包成一个人类可点的浏览入口——像文件管理器一样看配对设备上「声明」出来的共享目录，
  逐级下钻、预览文本文件、复制绝对路径。
- **网络自检（doctor）**：一张只读体检卡片，一键对网卡、服务探活、UDP 广播自环、
  发现与配对状态做一次结构化诊断，输出 ✔/⚠/✘/ℹ 分级报告和中文修复建议。

入口：

| 界面 | 路由 | 说明 |
| --- | --- | --- |
| DSH 面板 | 侧栏 fishnet 面板，`/fishnet/api/*` | 卡片：网络邻居（手动刷新）+ 网络自检 |
| 管理页 | fishnet 服务回环 `GET /ui`，`/ui/*` | 同能力的纯 HTML 版本（无依赖） |

## 数据来源与权限链

1. **共享声明**：对端在 `shares` 配置里声明「愿意被看见」的目录
   （`config.shares = [{name?, path, read?, write?}]`）。本机服务把它归一化为
   `{name, path, read, write, exists}` 清单（`lib/shares.js`）。
   声明只是**入口清单**，不是授权。
2. **邻居聚合**：`GET /fishnet/api/shares`（仅本机回环）逐台并发拉
   `GET /fishnet/shares`（对端签名路由，需已配对），聚合成
   `{ok, peers:[{id, name, online?, shares:[...] | error}]}`。某台拉取失败时该台
   带灰字 `error`，不影响其他设备。
3. **真正的浏览/读取**：点芯片进入内嵌浏览器后走**现有**文件路由
   `POST /fishnet/api/list {peer, path}` 与 `POST /fishnet/api/read {peer, path, maxBytes}`
   ——对端仍按老规矩执行：HMAC 签名验证 + 已配对 + 角色 `file.read` 允许 +
   root 沙箱（`resolveInRoot`）。所以：
   - 邻居页只出现在**你本机**的回环面板上，不对外；
   - 对端能否被浏览，取决于「配对 + 对端角色 scope 放行 file.read + 路径在 root 内」，
     `shares` 只决定**目录在不在这个入口里露面**；
   - 写入（write 角标）只是展示声明，本视图不提供写操作。
4. **管理页变体**：管理页与 fishnet 服务同源回环，`/ui/shares`、`/ui/doctor` 为同名
   回环变体；目录下钻/预览直接复用 `/fishnet/api/list`、`/fishnet/api/read`。

## 网络自检卡片

- 点「开始自检」→ `GET /fishnet/api/doctor`（本机回环）。体检可能耗时数秒
  （含 HTTP 探活与 UDP 广播自环，单项默认 3 秒超时），按钮有 busy 状态。
- 报告结构（`lib/doctor.js`）：
  `{ generatedAt, durationMs, summary:{ok, warn, fail, info}, checks:[{id, name, level:'ok'|'warn'|'fail'|'info', summary, hint}] }`。
- 渲染：顶部汇总徽标（fail>0 红「N 项失败」/ warn>0 黄「N 项警告」/ 全绿「局域网已就绪」），
  下方逐条检查（✔/⚠/✘/ℹ 按 level 着色，`hint` 缩进灰字为修复建议）。
- 结果缓存：报告存在本页状态里，重进卡片不重复跑；有「重新自检」手动触发。
- **只读体检，不自动修网**：doctor 只做探测性质的 GET / UDP 自环，不写文件、不改配置。

## FAQ

**为什么看不到某台设备的文件？**
邻居页没有它的目录，通常三种原因之一：对端没在 `shares` 里声明任何目录；对端
拉取失败（该台显示灰字 error，比如离线/未配对/版本太旧没有 `/fishnet/shares`）；
或者虽声明了，但你的角色在对端没有 `file.read` 权限、路径不在 root 沙箱内——
下钻时会直接看到 `SCOPE_DENIED` / `outside_root`。

**预览只支持文本？**
是。预览走 `POST /fishnet/api/read`（等宽 `<pre>` 展示，maxBytes 65536，超长标
「已截断」）；非文本（二进制/图片/音视频）或读取失败统一提示
「二进制或过大，仅支持文本预览」。完整读取请用 agent 的 fishnet_read 工具。

**邻居数据会自动刷新吗？**
不会。共享声明是低频配置，邻居卡片/区块只提供手动「刷新」按钮，不参与面板的
8 秒状态轮询，避免每 8 秒扫一遍全部对端。

**自检结果是实时的吗？**
是当次探测的快照；报告缓存在本页，环境变了请点「重新自检」。
