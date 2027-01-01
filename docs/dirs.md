# 设备目录台账（dirs）—— 让远端 agent 不用每次找路

## 是什么

fishnet 的所有路径都相对「对端沙箱根 root」，而 root 对控制端不透明——结果每次远端任务都要先 `pwd` / `ls` / `find` 找一遍工作目录（本机审计：160 次 exec 里 67 次是目录探测）。`dirs` 把这件事变成**查表**：

1. **声明层**（对端自己说）—— `config.dirs` 或 `<root>/.fishnet/dirs.json`，给目录起短名。
2. **学习层**（控制端自动记）—— 每次成功的 exec/list/read/write 回包本来就带绝对路径，顺手记进台账。
3. **别名层**（工具直接用）—— `cwd="~别名/子路径"`，别名由对端换算，控制端不必知道绝对路径。

## 用法

```yaml
# 对端（被访问的那台）config：
root: /opt/dfy                     # 沙箱根（原有配置）
dirs:
  - path: yuyu-mobile              # 相对 root 也行，绝对路径也行
    alias: yuyu                    # 小写字母数字与 . _ - 空格，≤32 字符；空则取目录名
    kind: project                  # project | workspace | state | release | tmp
    scope: rw                      # ro | rw（只是建议/展示，真实权限仍由角色 + root 沙箱把关）
    listable: true                 # 是否出现在候选清单（可枚举 ≠ 可访问）
    confine: false                 # true = 用这个别名时禁止越出它之外（同 rsync use chroot）
    note: 手游主仓库，anchored_patch 走这里
dirsExposePath: false              # 默认 false：/fishnet/dirs 只回 alias/kind/rel，不回绝对路径
dirLedger: learn                   # 控制端台账：on | learn | learn-ram | off（默认 learn）
```

也可以把声明放在仓库里（不用改 config）：

```
<root>/.fishnet/dirs.json          # { "dirs": [ {...}, ... ] }
<root>/.fishnet/dirs.txt           # 一行一个： alias=相对路径   或   alias=/绝对路径
<root>/.fishnet/dirs.d/*.json|yaml|txt   # 分片
```

坏文件只产生 warning，不影响其它声明。

控制端（主动去访问别人的那台）不需要任何配置；首次调用后会自己学。

## 工具里的写法

```
fishnet_exec  peer=A cmd="npm test" cwd="~yuyu"            # 对端换算
fishnet_list  peer=A path="~yuyu/lib"                      # 子路径也支持
fishnet_run   peer=A name=myjob cwd="@yuyu"                # job 的 cwd 同样展开
fishnet_dirs  peer=A action=refresh                        # 拉对端声明并并入本机台账
fishnet_dirs  peer=A action=remember path=/opt/dfy/x alias=x kind=project note="..."
fishnet_dirs  peer=A action=forget  alias=x                # 删条目 + 进 90 天抑制表
fishnet_dirs  peer=A action=list                           # 本机台账（声明置顶，学习在下）
```

- `@latest` = 该 peer 热度（frecency）最高的目录；`@project` = 热度最高的 project 类目录。
- 非 `~`/`@` 开头的路径完全按原语义走（相对 root 的沙箱路径），向后兼容。
- 别名未知时回 404 `alias_unknown`，带 **候选别名**（只有别名/种类，不含绝对路径），工具会把它渲染成提示，不跑命令。
- `~alias` 在 peer 内唯一——设备由工具的 `peer=` 参数指定（等价于两级命名空间 `peer/alias`；内部标识 `fishnet://<peerId>/<alias>/<子路径>`）。

## 两层各自的存储

| 层 | 位置 | 谁写 | 失效 |
|---|---|---|---|
| 声明 | 对端 `config.dirs` / `<root>/.fishnet/dirs.*` | 对端自己（或仓库） | 声明条目 `pinned`，不失效、不删除；实测不存在只标 `stale` |
| 学习 | 控制端 `<stateDir>/peer-dirs.json` | 控制端（成功调用后收割） | 7 天未引用 → `stale`；30 天未引用 → 删除；每 peer ≤64 条，超限先淘汰 score 最低且未 pinned 的 |

- 只记**已配对** peer：临时大厅（`lobby`）是散场即焚语义，不写盘。
- `dirLedger: off` = 完全回到 0.21 行为；`learn-ram` = 学但只留内存。
- 采集闸门：相对 root 深度 ≤4、不记 `node_modules` `dist` `build` `.venv` 等噪音目录、不记 `~/.ssh` `~/.aws` `secrets` 等敏感路径、不记 root 本身。
- **绝不主动扫盘**：只收割已发生调用结果里的路径；「猜错就返回候选」而不是多跑一轮探测。

## 隐私边界（重要）

- `/fishnet/dirs` 与 `/fishnet/shares` 同规格：已配对 + `file.read` 角色才可查。
- **默认不外泄绝对路径**（Syncthing 的 folder `path` "not sent to other devices" 同构）：远端只拿到 `alias/kind/rel/scope`；执行时由对端自己把别名换算成真实路径。排查时可在对端开 `dirsExposePath: true`。
- 目录清单**不进 UDP 广播**：广播只多了一个 `dirs` 能力位（告诉对方"可以来问我"）。清单必须配对后按需拉取（广播明示在局域网、无鉴权、且 512 字节装不下）。
- 台账只是「路径糖」：别名展开后仍走 `resolveInRoot` 与角色校验，不扩大沙箱，也不改权限模型。

## 与 `shares` 的关系

`shares` 是**给人看**的邻居页入口（含 read/write 意愿）；`dirs` 是**给 agent 用**的工作目录台账。两者权威都归对端、都不改变执行权限。面板「网络邻居」卡片里各占一行。

## 实现位置

- `lib/peer-dirs.js`：纯函数 + 注入 fs（`normalizeDirs` / `readSelfDeclaredDirs` / `collectDeclaredDirs` / `dirsManifest` / `expandAlias` / `createLedger` / `renderDirsText`）
- `lib/index.js`：声明层计算、`GET /fishnet/dirs`、`GET /fishnet/api/dirs` 聚合、exec/read/write/list 的别名展开
- `lib/tools.js`：五处收割 + `fishnet_dirs` 工具 + 别名解析与候选提示
- `lib/v09.js`：job/start 的 cwd 别名展开
- `lib/config.js`：`dirs` / `dirsExposePath` / `dirLedger*`
- `lib/features.js`：`FEATURES` 加 `dirs`
- `lib/client.js` / `lib/ui.js`：邻居卡片目录台账行
- 测试：`test/peer-dirs.test.mjs`、`test/peer-dirs-e2e.test.mjs`

## 设计先例（做决定的依据）

- Salt Mine / Ansible fact cache / PuppetDB：对端自报 + 集中缓存 + TTL + 显式刷新 + 两段式失效
- Syncthing：id 跨设备一致、path 不发给对端、label 各端可改；`ignoredFolder` 抑制
- rsync daemon / Samba / Taildrive：符号名→路径在服务端换算；`browseable` 只管可枚举；名字字符集约束
- LSP / projectile / git worktree：marker 判 project root；known-projects 要能 cleanup/reset；porcelain 记录格式
- zoxide / autojump：frecency 而非裸计数
- Claude Code / MCP filesystem：目录白名单在本地静态配置，不做运行期远程协商；agent 记忆不存可推导路径
- RFC 6763：TXT 只做性能优化、必须与 in-band 一致、单条 ≤512 字节 → 清单不进广播

完整调研与 M1–M22 修订清单见 `sync-workspace/fishnet-dir-registry/先例调研.md` 与 `设备目录台账-分析.md`。
