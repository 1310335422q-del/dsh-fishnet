# dsh-fishnet MCP server

## 是什么

`dsh-fishnet` 自带一个**零依赖的 stdio MCP server**（`lib/mcp/server.mjs` + `bin/mcp-server.mjs`）。
它把本机 fishnet 面板 API（默认 `http://127.0.0.1:39700/fishnet/api/*`）包装成标准
[Model Context Protocol](https://modelcontextprotocol.io) 工具集，于是**任何 MCP 客户端**——
Claude Code、Cursor，乃至 DSH 之外的 agent ——都能直接操控已配对的 fishnet 局域网设备：
在设备上执行命令、读写文件、列目录、创建/加入配对邀请、解除配对。

- 传输方式：stdio 上的**换行分隔 JSON-RPC 2.0**（每行一条消息），stdout 只输出协议帧。
- 协议版本：`2024-11-05`；支持 `initialize` / `notifications/*` / `ping` / `tools/list` / `tools/call`。
- 不新增任何 npm 依赖，Node 内置能力（fetch、http、stream）实现。
- 工具调用失败（HTTP 4xx/5xx、超时、缺参）一律返回结果级 `isError:true`，不中断会话。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `FISHNET_PORT` | `39700` | 本机 fishnet 服务的 loopback 端口 |
| `FISHNET_HOST` | `127.0.0.1` | fishnet 服务主机地址 |

## 提供的 9 个工具

| 工具 | 对应 API | 说明 |
| --- | --- | --- |
| `fishnet_status` | `GET /status` | 本机 fishnet 服务状态 |
| `fishnet_peers` | `GET /peers` | 已配对设备列表 |
| `fishnet_exec` | `POST /exec` | 在设备上执行短命令（`peer`/`cmd`/`cwd`/`timeout`） |
| `fishnet_read_file` | `POST /read` | 读设备文本文件（`peer`/`path`/`maxBytes`） |
| `fishnet_write_file` | `POST /write` | 写设备文本文件（`peer`/`path`/`content`） |
| `fishnet_list_dir` | `POST /list` | 列设备目录（`peer`/`path`） |
| `fishnet_unpair` | `POST /unpair` | 解除配对（`peer`） |
| `fishnet_create_invite` | `POST /invite-create` | 创建一次性扫码邀请，返回含 QR 的 svg/ascii |
| `fishnet_join_invite` | `POST /pair-join` | 用邀请链接或 `fishnet://` 串加入对方网络 |

## Claude Code 接入

在项目根放 `.mcp.json`（或用 `claude mcp add`），内容：

```json
{
  "mcpServers": {
    "fishnet": {
      "command": "node",
      "args": ["/path/to/dsh-fishnet/bin/mcp-server.mjs"],
      "env": {
        "FISHNET_PORT": "39700"
      }
    }
  }
}
```

把 `/path/to/dsh-fishnet` 换成插件实际目录（本仓库根）。若 fishnet 服务端口改过，改 `FISHNET_PORT` 即可。
重启 Claude Code 后，在对话里就能看到并调用上述 9 个 `fishnet_*` 工具。

## Cursor 及其它通用 MCP 客户端

任何支持 stdio MCP 的客户端都一样：把 server 命令配成

```
command: node
args:    /path/to/dsh-fishnet/bin/mcp-server.mjs
env:     FISHNET_PORT=39700（可选）
```

Cursor 在 Settings → MCP 里添加同样条目即可；其他客户端（Cline、Continue 等）按各自的
`mcpServers` 配置格式填写。验证方式：在终端手动跑

```bash
printf '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n' \
  | FISHNET_PORT=39700 node /path/to/dsh-fishnet/bin/mcp-server.mjs
```

第一条返回 `serverInfo.name = "dsh-fishnet-mcp"`，第二条列出 9 个工具即为正常。

## 安全注意

- MCP server 复用本机 fishnet 服务的 **loopback 面板 API**，等价于拿到 DSH 面板的
  admin 级能力：能对所有已配对设备执行任意命令、读写文件。**只应该在自己机器上跑**，
  不要把它部署到你不完全控制的环境，也不要把 stderr/stdout 重定向给不受信方。
- 它只监听 stdio，不额外开端口；但配置了它的 MCP 客户端（例如把 Claude Code 暴露到
  网络上的场景）就等于把这些能力交给了该客户端的所有会话，请只授信给可信项目。
- `fishnet_unpair` 与 `fishnet_create_invite(role:"admin")` 属于高影响操作，客户端调用时请留意确认。
- fishnet 自身的信任表、审计日志（`/audit`）依旧生效，MCP 侧的操作同样会被记录。
