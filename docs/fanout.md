# fishnet_fanout：批量 fan-out

一条命令并发操作 N 台已配对设备并聚合结果。核心在 `lib/fanout.js`（纯函数，
依赖注入 `peerRequest` / `listPeers`），工具入口在 `lib/tools.js` 的
`fishnet_fanout`。

## 用法示例

```jsonc
// 在全部已配对设备上跑同一条命令
{ "op": "exec", "cmd": "uname -a" }

// 只点名两台（逗号分隔；也可传数组）
{ "op": "exec", "cmd": "systemctl --user is-active dsh", "peers": "3144…,98ca…" }

// 探活并回报版本
{ "op": "ping" }

// 控制并发
{ "op": "exec", "cmd": "df -h", "concurrency": 8 }
```

## 参数表

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `op` | string | `exec`（默认）或 `ping` |
| `peers` | string | 设备 id 或逗号分隔多个 id；省略 = 全部已配对设备（registry ∪ trust 去重） |
| `cmd` | string | `op=exec` 必填：每台执行的命令行 |
| `cwd` | string | 工作目录，相对对方沙箱根 |
| `timeout` | integer | exec 超时秒数，默认 60，上限 900；ping 时解释为超时秒数 |
| `encoding` | string | `auto`（默认）/`utf8`/`gbk` |
| `concurrency` | integer | 并发上限 1-16，默认 4 |

## 默认并发

`concurrency` 缺省为 **4**：worker 池模式，任意时刻最多 4 台同时在飞，
先完成的槽位立即释放给下一台。N=16 台、每台 1 秒时总耗时约 4 秒，而不是
16 秒。范围之外的值收敛到 1-16。

## 结果聚合格式

exec：

```
fan-out exec → 3 台，成功 2 失败 1，总耗时 4123ms
■ localhost (3144…)  exit=0  812ms
  <stdout 尾部，超长丢头留尾并标注截断>
■ 阿里云 (98ca…)  exit=0  1901ms
  <stdout 尾部>
✘ 备用机 (ab12…)  失败: 远端拒绝: 403 SCOPE_DENIED
```

- 单台字段：`{ peer, name, ok, exitCode, stdout, stderr, ms, error? }`。
- `ok` 表示该台「命令成功跑完且 exit=0 且未超时」；HTTP 非 200 / 网络错 /
  未配对时 `ok:false` 并带 `error` 原因。
- 聚合：`{ total, succeeded, failed, results, totalMs }`；
  `succeeded = ok 的台数`。
- stdout 保留尾部 2000 字符、stderr 保留 500 字符，截断时在结果里带
  `stdoutTruncated / stderrTruncated` 标记（输出里会注明）。

ping：

```
fan-out ping → 3 台，在线 2 离线 1，总耗时 123ms
■ localhost 3144… 0.17.0-rc.2 12ms ok
✘ 备用机 ab12… - 1003ms 离线: connect timeout
```

- 单台字段：`{ peer, name, ok, version, rttMs, error? }`，对端
  `GET /fishnet/healthz` 的 `version` 原样回报。

## 与单台 fishnet_exec 的差异

| | fishnet_exec | fishnet_fanout |
| --- | --- | --- |
| 目标 | 单台，peer 必填 | 多台；peers 可省略 = 全部 |
| 单台失败 | 直接 throw，调用中断 | 不抛，逐台标记 ✘ 并汇总 |
| 输出 | 全量 stdout/stderr | 每台尾部 2000/500 字符 |
| 并发 | 串行单请求 | worker 池，默认 4，上限 16 |
| 审计 | 无（exec 不写） | 写一条 `fanout-exec` 汇总记录 |

需要看某台完整输出时，先 fanout 摸底、再用 `fishnet_exec` / `fishnet_run`
跟进单台。

## 安全注意

- fanout **同样走角色权限**：每台按本机 trust 里存的 `myKey` 签名，对端按
  该 key 对应的角色（operator/admin）鉴权。operator 无权执行的对端会逐台
  显示 `✘ … 失败: 远端拒绝: 403 SCOPE_DENIED`，不会因为批量而放大权限。
- 命令会**原样复制到每一台**执行：写操作（rm、重启服务等）在 fanout 里是
  N 台同时生效，下发前务必确认 peers 清单，不确定时先用 `op=ping` 探明
  设备列表，或显式传 peers 点名。
- 网络错、对端离线、未配对都只在该台标记失败，不影响其它台，也不会抛出；
  摘要行始终给出成功/失败计数，聚合结果可直接据此判断是否需要重试。
