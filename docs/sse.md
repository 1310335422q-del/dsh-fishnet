# 事件流 SSE（fishnet 0.17.0）

在原有长轮询（`GET /fishnet/stream/read?waitMs=…`，**保留不删**）之外，事件流新增一条
Server-Sent Events 推式通道。适合面板、对端 agent 的常驻监听场景：连一次，新事件自己到。

## 路由

| 路由 | 鉴权 | 说明 |
| --- | --- | --- |
| `GET /fishnet/stream/events` | 对端签名（同 `stream/read`，GET 签空 body） | 对端 agent 用 |
| `GET /fishnet/api/stream/events` | 仅回环（panel-api 同源转发） | 浏览器面板用 |

Query 参数：

- `stream=<name>`：必填，流名。
- `cursor=<seq>`：可选，默认 `0`。EventSource 断线重连时会带 `Last-Event-ID` 头，
  服务端**优先用它**续传，所以浏览器不用手动维护游标。
- `pingSec=<1..60>`：可选，心跳间隔，默认 15 秒。

错误：流名非法 → `400`；不在 `streamAllow` 白名单 → `403`；流从未写入过（不存在）→ `404`，都是 JSON。

## 帧格式

```
retry: 3000

id: 41
data: {"kind":"item","title":"读了 lib/streams.js","seq":41,"at":1767200000000}

: ping

```

- 事件帧：`id: <seq>` + `data: <单行JSON>`。`id` 就是流的 seq，客户端断线重连时
  EventSource 自动把它放进 `Last-Event-ID` 头。
- 心跳：每 15 秒一行 `: ping` 注释帧，防中间层空闲超时掐连接（自定义 `pingSec` 可调）。
- 首帧 `retry: 3000` 告诉客户端断线后 3 秒再重连。
- 存量补发：连接后先补 cursor 之后的最近 ≤200 条存量，再推增量；订阅先于补发注册，
  中间新到的事件按 seq 去重，不漏不重。

## 对端 agent：fetch 流式消费

没有 EventSource 的环境（Node agent）用 fetch + 流式读取即可：

```js
const res = await fetch(`http://${host}:${port}/fishnet/stream/events?stream=watch&cursor=0`, {
  headers: signHeaders(peerId, ''), // 与 stream/read 相同的签名头，GET 签空 body
})
// 逐块读，按空行(\n\n)切帧；data 行 JSON.parse，id 行记作下次重连的 cursor
for await (const chunk of res.body) {
  const text = Buffer.from(chunk).toString()
  for (const block of text.split('\n\n')) {
    const data = block.split('\n').find((l) => l.startsWith('data: '))
    if (data) console.log(JSON.parse(data.slice(6)))
  }
}
```

断开（AbortController / 连接关闭）后服务端会立即退订并清掉心跳定时器；
重连时把上次收到的最大 `id` 作为 `cursor` 传回即可续传。

注意：这条连接是长连接（服务端在客户端断开前不结束响应），不要放进每轮扫描的
请求循环里，常驻消费才用 SSE，偶发查询仍走 `stream/read` 长轮询。

## 与长轮询的关系

`GET /fishnet/stream/read`（`cursor` + `waitMs≤25000`）**保留不删**：一次一取、
无状态、易于脚本化，仍是事件流的基础读法。SSE 只是在其上多开的一条常驻推式通道，
两者共用同一份 append-only JSONL 存储与 seq 游标，写入方式（`POST /fishnet/stream/append`）不变。

## 面板卡片

面板（fishnet 侧栏页）新增「事件流」卡片：监听本机 `watch` 流，显示最近 20 条
（`#seq`、`kind` 标签、title/text 摘要），新事件置顶插入。右上角连接状态：

- `●已连接`：SSE 通道正常；
- `○重连中` / `○连接中`：断线等 EventSource 原生重连（3 秒）；
- 卡片显示灰字「事件流未启用（配置 streamAllow）」：服务端返回 404/403，
  即本机还没写过该流或未在 `streamAllow` 里放行。

卡片不进 8 秒轮询列表，卸载时关闭 EventSource。
