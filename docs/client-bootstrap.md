# 一键入网客户端脚本（client-bootstrap / M2）

本文描述 fishnet「一键入网」客户端工件生成器：把服务器侧的一次性邀请清单
（manifest）生成两份**自包含**的入网工件字符串 —— Linux/macOS shell 版
（`fishnet-join.sh`）与 Windows 双击版（`fishnet-<flavor>-windows.bat`，
自解压 BAT，内嵌 PowerShell 段）。收件设备无需预装 fishnet 知识，运行/双击
脚本即可完成：验证邀请 → 与服务器完成带签名凭证的配对 → 校验并安装插件包
（或拉起独立节点）→ 写本机配对状态。

服务端由 `fishnet_client_build` / `POST /fishnet/api/client-build` 创建。主要参数为
`flavor`（`dsh` / `standalone`）、`role`（默认 `operator`）、`minutes`（默认 30，最大 60）、
`profile`（默认 `web`）、`deviceTtlDays`（0/缺省长期信任，1–365 自动解绑）以及可选
`host` 或 `baseUrl`。`baseUrl` 必须是无凭据、无路径的 HTTP(S) origin；设置 HTTPS origin
后，工件下载与客户端 join URL 都走 TLS reverse proxy。默认地址使用 HTTP，只应用于可信
LAN 或已加密隧道。

## 集成 API（供服务器运行时调用）

```js
import { generateClientBootstrap } from 'dsh-fishnet/lib/client-bootstrap.js'

const { linux, windows } = generateClientBootstrap(manifest)
// linux:   fishnet-join.sh 的完整脚本字符串（POSIX sh，内嵌 node payload）
// windows: fishnet-<flavor>-windows.bat 的完整字符串（CRLF；cmd 前导 +
//          标记行 + 内嵌 PowerShell 段）
```

- 返回 `{ linux, windows }` 两个纯字符串；服务器把它们作为**短时效下载工件**
  保存（同一 buildId 对应两个平台工件 URL）。
- 另有 `buildClientBootstrap(manifest)` 返回 `{ linux, windows, meta }`；
  `meta` 是不含任何敏感字段的元信息（serverId / serverNetworkId / role /
  flavor / profile / expiresAt / buildId / peerExpiresAt / packageVersion /
  packageSha256 / 文件名与字节数），可安全用于日志、面板展示与索引。
- `buildJoinPayloadSource(manifest)` 导出嵌入工件的 node payload 源码（两个
  平台共享同一段源码），供测试/审计读取；`validateBootstrapManifest(manifest)`
  单独校验清单并归一化（serverUrl 去尾斜杠）。

## 清单（manifest）字段

manifest 是服务器侧**临时对象**：只在内存里传给生成器，不落盘、不写入任何
生成物、不回显 token。

| 字段 | 必填 | 说明 |
|---|---|---|
| `version` | 是 | 固定 `1` |
| `serverUrl` | 是 | 服务器 HTTP(S) 地址，如 `http://192.168.1.10:39700`（尾斜杠自动去除） |
| `serverId` | 是 | 服务器设备 id（客户端校验响应与凭证里的 id 与此完全一致） |
| `serverNetworkId` | 是 | fishnet 网络 id |
| `serverPublicKeyPem` | 是 | 服务器 Ed25519 公钥 PEM（SPKI）；客户端用它验签，绝不信任未签名响应 |
| `token` | 是 | 一次性邀请令牌（`<one-time-token>` 占位）；只进脚本体与 HTTP 请求体 |
| `role` | 是 | `operator` 或 `admin` |
| `expiresAt` | 是 | 邀请过期毫秒时间戳；脚本第一步即检查，过期直接拒绝 |
| `buildId` | 否 | 服务器为本次 bootstrap 生成的会话 id；进 join 请求体 `bootstrapId`，用于幂等重跑判定与服务器侧精确重试 |
| `peerExpiresAt` | 否 | 对端信任过期毫秒时间戳；`0`（或省略）表示永久；>0 时写入本地 trust 的 `expiresAt` |
| `packageVersion` | 是 | 内嵌软件包版本号（字母数字 `._+-`） |
| `packageSha256` | 是 | 内嵌 tgz 的 SHA-256（64 位十六进制）；客户端在 join 之前比对，不匹配视为被篡改（不消耗令牌） |
| `packageBase64` | 是 | 内嵌 tgz 的 base64 字节；脚本直接从内嵌数据取包，不再下载 |
| `flavor` | 是 | `dsh`（安装进 DSH profile）或 `standalone`（独立节点包） |
| `profile` | 是 | DSH profile 名（dsh flavor 的安装目标；standalone 忽略） |
| `clientName` | 否 | 本机显示名；缺省用 `os.hostname()` |

软件包来源按 flavor 区分（服务器侧集成约定）：
`flavor='dsh'` → `packageBase64/packageSha256` 取 dsh-fishnet 插件 tgz；
`flavor='standalone'` → 取 `release.json.standalone.{file,sha256,size}` 对应的
`fishnet-node-<version>.tgz`（由 `tools/make-standalone.mjs` 构建，归档根目录
形如 `fishnet-node-<version>/lib/daemon/main.js`，与 `extractAndLaunch` 的
预期布局一致）。

## 客户端脚本执行流程（两种平台等价）

1. **过期检查**：当前时间 ≥ `expiresAt` 即报「邀请已过期」并退出，不发起任何网络请求。
2. **预检（不消耗一次性令牌）**：内嵌 `packageBase64` 解码并比对
   `packageSha256`（不匹配报「可能被篡改」直接退出）；dsh flavor 还会确认
   `dsh` 命令行可用（`dsh --version`），缺失则提示先装 DSH CLI。
3. **本机身份**：优先复用本地 pending 记录（见第 4 步）里的 id，否则复用
   `<DSH_HOME>/fishnet/id` 已有设备 id（与 `loadDeviceId` 同规则，保证重启后
   身份稳定），否则 `randomUUID()`；生成 32 字节随机密钥（hex）与随机
   `clientNonce`。
4. **pending 记录（0600）**：POST 之前把
   `{ id, key, clientNonce, bootstrapId, serverId }` 原子写入
   `<DSH_HOME>/fishnet/bootstrap-pending.json`——**绝不含 token**。响应丢失后
   重跑会按原参数重发同一请求，服务器按 bootstrapId + token 哈希 +
   客户端 id/key/nonce 返回同一签名凭证；trust / manual-peers 写完即删。
5. **幂等重跑**：`<DSH_HOME>/fishnet/trust.json` 里同一 serverId 已有
   `source=client-bootstrap` 且 `bootstrapId` 匹配、且本地 `expiresAt` 缺省/
   0/未来的记录 → 跳过已消费的一次性 join，直接进入安装/校验（并修好
   manual-peers 兜底条目，不改 trust 的原 myKey）。
6. **join**：`POST <serverUrl>/fishnet/pair/join`，请求体
   `{ token, id, name, key, clientNonce, expectedServerId, expectedNetworkId,
   bootstrapId? }`。token 只存在于 HTTP 请求体；绝不进 argv / 环境变量 /
   shell history / 日志。
7. **验证签名凭证**（任何一项不符立即中止，且不写本机任何状态）：
   - 响应 `id === serverId`；
   - `proof` 对象：`protocol === 'fishnet-join-v1'`，且 `serverId` /
     `serverNetworkId` / `clientId` / `clientNonce` / `tokenSha256` / `key` /
     `role` 与本次请求和邀请完全一致；
   - Ed25519 签名：`signature`（base64）是对 UTF-8 `JSON.stringify(proof)` 的
     签名，用清单里**固定（pinned）**的服务器公钥 PEM 验签；
   - 服务器拒绝时只认白名单错误码（`invite_not_found` / `invite_expired` /
     `bad_request`），其余一律显示通用 `server_rejected`——不回显服务器
     error 原文（可能内嵌 token）。
8. **状态先落盘（先于安装）**：dsh CLI 的 bundle reconcile 可能立即加载插件，
   所以 id / trust.json / manual-peers.json 必须先写好（全部 0600、临时文件 +
   rename 原子写），随后删除 pending 记录：
   - `<DSH_HOME>/fishnet/id`：本机设备 id；
   - `<DSH_HOME>/fishnet/trust.json`：合并写入
     `{ peers: { [serverId]: { name, peerKey, myKey, role, pairedAt,
     source: 'client-bootstrap', bootstrapId?, expiresAt? } } }`
     （`expiresAt` 仅在 `peerExpiresAt > 0` 时写入）；
   - `<DSH_HOME>/fishnet/manual-peers.json`：合并写入
     `{ id: serverId, name, host, port, manual: true }`（UDP 发现失效时的兜底直连）。
   `DSH_HOME` 缺省 `~/.dsh`。
9. **安装/启动**：
   - `flavor: 'dsh'`：执行 `dsh plugin --profile <profile> add file:<临时 tgz>`
     （令牌不出现在任何 argv）；随后提示**「插件已安装并纳入 profile 的
     bundle 组合；已激活的 DSH 进程可能需要重启（或重载插件）后才会加载
     新节点」**（不承诺热加载），重启后可用 `fishnet_status` 验证。
   - `flavor: 'standalone'`：用系统 tar 解压内置包到脚本目录下的
     `fishnet-node-<packageVersion>/`，后台拉起 `node lib/daemon/main.js`，
     提示管理页 `http://127.0.0.1:39700/ui`。
10. **失败保留与清理**：join 成功但安装失败时，已写入的信任状态**保留**，
    临时 tgz 也**保留**，并打印手工重试命令
    `dsh plugin --profile <profile> add file:<tgz路径>`；其余情况临时 payload
    与临时 tgz 在退出（含失败/中断）时删除。

## Windows 工件（.bat 自解压结构）

`fishnet-<flavor>-windows.bat` 是双击即可运行的 cmd 脚本：

1. `chcp 65001` 切 UTF-8；`setlocal`；
2. 在 `%TEMP%` 下创建随机临时目录 `fishnet-join-<RANDOM>…`，并尽力用
   `icacls` 收紧 ACL（失败不影响流程）；
3. 用 PowerShell（`-NoProfile`，无 `-EncodedCommand`——那会把 payload 经
   argv 暴露）把本文件标记行 `::FISHNET_PS_PAYLOAD_BEGIN` 之后的内嵌
   PowerShell 段提取为临时 ps1（UTF-8 BOM）；
4. `powershell -NoProfile -ExecutionPolicy Bypass -File <临时 ps1>` 运行；
   PS 段通过 `FISHNET_JOIN_DIR`（BAT 传入的自身目录）切回工作目录，再把
   node payload（here-string 字面量）写入临时 mjs 并 `node` 执行；
5. 无论成败都删除临时目录/临时文件并透传退出码。

## 命令行工具（本地手工生成/验证用）

```sh
# 清单走 stdin（推荐；令牌不落盘）
node tools/make-client-bootstrap.mjs --out dist < invite.json
# 清单走文件，读完即删（--erase-manifest）
node tools/make-client-bootstrap.mjs --manifest invite.json --out dist --erase-manifest
# 只生成其中一个平台
node tools/make-client-bootstrap.mjs --out dist --target linux   # both|linux|windows
```

- 输出 `dist/fishnet-join.sh`（0755）与
  `dist/fishnet-<flavor>-windows.bat`（双击运行）；
- 概要输出（服务器 id、形态、有效期等）**永不回显 token**；
- 不支持 `--token` 传参：令牌绝不进命令行；
- manifest 是临时文件，用完即删，请勿提交进版本库。

## 安全属性与使用注意

- **一次性令牌**：两个平台工件共享同一个令牌，**只能运行其中一个**
  （面板 UI 需提示二选一）；先运行成功的那个消费掉令牌，另一个会得到
  `invite_not_found`。
- **防中间人**：服务器身份由 pinned 公钥 + 签名凭证锁定；id、网络 id、nonce、
  令牌指纹、角色任一不符即中止，且中止时不写任何本机状态。
- **防篡改与防环境缺件**：软件包 SHA-256 与 dsh CLI 可用性都在 join 之前
  预检，失败不消耗令牌，可修复环境后重跑。
- **最小暴露**：token 不进 argv/env/history/日志/manifest 落盘；pending 记录
  绝不含 token；错误信息不回显服务器 error 原文；脚本运行后临时文件删除。
- **激活状态**：dsh flavor 安装完成后，已激活的 DSH 进程**可能需要重启**
  （或重载插件）才会加载新节点；脚本只报告「已安装并纳入 bundle 组合」，
  不承诺热加载；重启后可用 `fishnet_status` 验证连接。

## 测试与验收

`node --test test/client-bootstrap.test.mjs` 覆盖：

- 生成器字段与 meta 无敏感字段（windows 文件名按 flavor）；清单校验逐字段拒绝；
- shell heredoc（带引号分隔符）与 BAT 内嵌 PowerShell here-string 的字面量
  嵌入：payload 完整往返一致，且通过 `node --check`；BAT 结构断言（CRLF、
  无 BOM、`icacls`、`-File` 调用、无 `-EncodedCommand`、清理语句）；
- 危险清单值（引号/反斜杠/命令替换/保留串）安全往返；
- 顺序断言：过期检查 → 预检（包哈希/CLI）→ pending 落盘 → join；
- 本地 mock 服务器端到端：dsh flavor 成功路径（0600 状态、状态先于安装、
  fake dsh argv 无 token、提示可能需重启）、哈希篡改拒绝（不消耗令牌）、
  缺 dsh 预检失败、安装失败保留包+手工重试命令、伪造签名拒绝、
  id/网络 id/nonce/角色/密钥不一致逐一拒绝、白名单外错误码不回显原文、
  `invite_not_found` 友好提示（pending 保留）、幂等重跑跳过 join（含本地
  expiresAt 过期后重新入网）、pending 精确重试（同 id/key/nonce 重发）、
  peerExpiresAt 落 trust、standalone 成功路径（解压 + 后台 daemon marker）；
- token 卫生：payload 中 `M.token` 恰好 2 处（请求体 + 指纹计算）、无
  `process.argv`、JS payload 唯一 env 读取是 `DSH_HOME`、工件 payload 之外无
  token、CLI 概要无 token、`--token` 被拒绝、文档无真实令牌。

> 说明：Windows 运行时行为（cmd/PowerShell 实跑）在本仓库的 Linux CI 上以
> 静态断言覆盖；payload 本体是两个平台共享的同一段 node 源码，动态行为已由
> Linux 侧端到端测试验证。
