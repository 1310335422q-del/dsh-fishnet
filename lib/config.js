import z from '@deepseek-ai/schemastery'

/** 插件配置：全部有默认值，装上即可用。 */
export const Config = z.object({
  enabled: z.boolean().default(true).description('总开关'),
  servicePort: z.natural().default(39700).description('HTTP 服务起始端口，占用则顺延'),
  servicePortRange: z.natural().default(100).description('端口顺延范围'),
  discoveryPort: z.natural().default(39700).description('UDP 发现端口'),
  discoveryIntervalMs: z.natural().default(5000).description('广播间隔'),
  discoverySweepMs: z.natural().default(30000).description('单播网段扫描兜底间隔（毫秒，0 关闭）'),
  discoveryIdleIntervalMs: z.natural().default(60000).description('已有在线已配对对端时的广播间隔（毫秒，省电）'),
  peerTimeoutMs: z.natural().default(15000).description('多久没心跳算离线'),
  displayName: z.string().default('').description('本机显示名，空则用主机名'),
  trustMode: z.union(['code', 'auto']).default('code').description('配对方式：code=配对码确认，auto=同网段自动信任'),
  root: z.string().default('').description('文件工具沙箱根目录，空则用 workspace'),
  auditLog: z.boolean().default(true).description('是否写审计日志'),
  trustFile: z.string().default('').description('信任表路径，空则用 DSH_HOME/fishnet/trust.json（测试时可改）'),
  timeZone: z.string().default('').description('工具输出用的 IANA 时区（如 Asia/Shanghai）；空则用面板上报的浏览器时区，再空则用系统时区'),
  daemonMode: z.boolean().default(false).description('连接层放进常驻进程 fishnetd（重载插件不断线）；会话同步目前只在关闭它（内嵌）时可用'),
  syncEnabled: z.boolean().default(true).description('会话同步总开关（关掉只影响同步，不影响 exec/文件）'),
  syncRoot: z.string().default('').description('同步工作区目录，空则用 DSH_HOME/fishnet/sync-workspace'),
  syncLeaseMs: z.natural().default(120000).description('执笔租约时长（毫秒），过期后对端可接管'),
  syncScanMs: z.natural().default(3000).description('增量扫描间隔（毫秒）'),
  syncMaxSessionBytes: z.natural().default(64 * 1024 * 1024).description('单个会话体积上限；超过则跳过同步，避免整份读入内存'),

  // 通用网络层：第一阶段只保存配置并统一传输抽象，默认关闭以保持兼容。
  // 后续阶段将由 controller enrollment 和 relay client 消费这些字段。
  network: z.object({
    enabled: z.boolean().default(false).description('是否启用统一 fishnet 网络控制平面'),
    networkId: z.string().default('default').description('fishnet 网络标识'),
    controllerUrls: z.array(z.string()).default([]).description('网络控制平面 bootstrap URL 列表'),
    relayUrls: z.array(z.string()).default([]).description('Relay WSS URL 列表'),
    identityFile: z.string().default('').description('设备网络身份文件；空则使用 DSH_HOME/fishnet/network-identity.json'),
    advertiseHost: z.string().default('').description('向控制平面通告的直连主机/IP；空则不通告直连地址'),
    preferDirect: z.boolean().default(true).description('有直连候选时优先使用直连'),
    allowRelay: z.boolean().default(true).description('是否允许使用 relay 传输'),
    heartbeatMs: z.natural().default(10000).description('控制平面心跳间隔（毫秒）'),
    peerRefreshMs: z.natural().default(30000).description('控制平面 peer 列表刷新间隔（毫秒）'),
  }).default({
    enabled: false,
    networkId: 'default',
    controllerUrls: [],
    relayUrls: [],
    preferDirect: true,
    allowRelay: true,
    heartbeatMs: 10000,
    peerRefreshMs: 30000,
  }).description('fishnet 通用网络配置'),

  // ---- v0.9：Job / Stream / File / HTTP / 安全 ----
  defaultRole: z.union(['operator', 'admin']).default('operator').description('新配对默认角色；operator 只能用 Job/Stream/File/HTTP，不能 raw exec'),
  requireV2ForWrite: z.boolean().default(false).description('写操作是否强制 v2 签名（ts+nonce）；升级过渡期默认 false，两端都升级后建议 true'),
  replayWindowMs: z.natural().default(120000).description('v2 签名允许的时钟偏差（毫秒）'),
  ratePerMin: z.natural().default(120).description('每个对端每分钟最多请求数'),
  maxJobs: z.natural().default(8).description('同时运行的 Job 上限'),
  jobLogBytes: z.natural().default(4194304).description('单个 Job 每路输出上限（字节）'),
  streamBytes: z.natural().default(8388608).description('单个 Stream 文件滚动上限（字节）'),
  fileBytes: z.natural().default(16777216).description('二进制文件单文件上限（字节）'),
  maxBodyBytes: z.natural().default(4194304).description('请求体上限（字节）'),
  streamAllow: z.array(z.string()).default([]).description('允许的 Stream 名；空表示按内置规则校验'),
  httpAllow: z.array(z.any()).default([]).description('本机 HTTP 代理白名单：[{port, prefixes:["/health"]}]'),
  jobs: z.dict(z.any()).default({}).description('Job 命令目录：{ myjob: {cmd, cwd, timeoutSec} }'),
  shares: z.array(z.object({
    path: z.string().default('').description('要共享的目录（绝对路径，须在 root 沙箱内）'),
    name: z.string().default('').description('邻居页显示名，空则取目录名'),
    read: z.boolean().default(true).description('允许配对设备浏览/读取'),
    write: z.boolean().default(false).description('允许配对设备写入（仍需 file.write 角色/scope）'),
  })).default([]).description('共享目录声明（网络邻居入口）；不声明=不改变旧行为'),
  // ---- v0.22：设备目录台账（peer dir registry）----
  // 三层里的「声明层」：本机把值得被记住的目录起个短名，配对设备用 ~alias/ 直接寻址，
  // 省掉每轮任务先跑 pwd/ls/find 找路（本机审计：42% 的 exec 是目录探测）。
  // 学习层（控制端被动收割回流路径）由 dirLedger 开关控制，不落对端任何请求。
  dirs: z.array(z.object({
    path: z.string().default('').description('目录（root 内绝对路径，或相对 root 的约定名如 projects/foo）'),
    alias: z.string().default('').description('短名（配对设备用 ~alias/ 寻址），空则取目录名；强制小写、禁 : / \\'),
    kind: z.union(['project', 'workspace', 'state', 'release', 'tmp']).default('project').description('语义类型'),
    scope: z.union(['ro', 'rw']).default('ro').description('读域/写域：rw 才建议对方在此起 job/写文件（仍需角色/scope）'),
    listable: z.boolean().default(true).description('是否出现在候选清单/邻居页（可枚举 ≠ 可访问）'),
    confine: z.boolean().default(false).description('true=用该别名时禁止越出它之外（rsync use chroot 同构）'),
    note: z.string().default('').description('备注（≤200 字），会随清单回给已配对设备'),
  })).default([]).description('设备目录台账声明：让配对设备的 agent 查表而不是探测目录'),
  dirsExposePath: z.boolean().default(false).description('GET /fishnet/dirs 是否外泄绝对路径。默认 false：只回 alias/kind/rel，别名由本机换算（Syncthing "path 不发给对端"同构）'),
  dirLedger: z.union(['on', 'learn', 'learn-ram', 'off']).default('learn').description('控制端目录台账：on=声明+学习，learn=只学习并落盘，learn-ram=只学习不落盘，off=全关（旧行为）'),
  dirLedgerMax: z.natural().default(64).description('每个 peer 最多记录多少条目录，超限先淘汰热度最低且未 pinned 的'),
  dirLedgerExpireDays: z.natural().default(7).description('学到的条目多少天未被引用转 stale（软失效）；声明/pinned 条目不失效'),
  dirLedgerPurgeDays: z.natural().default(30).description('多少天未被引用后彻底删除（硬清理）；声明/pinned 条目不删'),

  // 静态对端：不走 UDP 发现，直接按配置连（当前支持 ssh）。
  // 适合公网服务器 / 跨网段机器；授权与审计沿用 fishnet 的 peer 语义。
  staticPeers: z.array(z.object({
    id: z.string().required().description('对端 id；工具里 fishnet_exec 的 peer 参数'),
    name: z.string().default('').description('显示名'),
    transport: z.union(['ssh']).default('ssh').description('传输方式（目前只有 ssh）'),
    host: z.string().required().description('主机名或 IP'),
    port: z.natural().default(22).description('SSH 端口'),
    user: z.string().default('root').description('SSH 用户'),
    root: z.string().default('/').description('文件工具沙箱根（远端绝对路径）'),
    role: z.union(['operator', 'admin']).default('operator').description('operator 默认只能文件类操作'),
    allow: z.array(z.string()).default(['read', 'write', 'list', 'file'])
      .description('允许的能力：exec / read / write / list / file / job'),
    auth: z.object({
      keyFile: z.string().default('').description('私钥绝对路径，空则用 ssh-agent / 默认密钥'),
    }).default({ keyFile: '' }),
  })).default([]).description('静态对端列表（SSH）'),
  // 发布/自更新：发布端把 manifest 与 tgz 放在对端的 release 目录里，客户端拉取并校验。
  release: z.object({
    dir: z.string().default('fishnet-releases').description('对端 release 目录（相对其 root）'),
    manifest: z.string().default('release.json').description('版本清单文件名'),
    publicKey: z.string().default('').description('ed25519 公钥 PEM；配置后强制校验 manifest 签名'),
    restartCommand: z.string().default('').description('显式重启命令；空则禁止自动重启，避免误杀当前 DSH 实例'),
  }).default({ dir: 'fishnet-releases', manifest: 'release.json', publicKey: '' })
    .description('版本发布与自更新设置'),
  // ---- v0.12：公网隧道看护（进程内巡检，取代外部计划任务；不再闪 cscript 窗） ----
  tunnelEnabled: z.boolean().default(false).description('公网隧道看护：进程内定期巡检并补齐 ssh 隧道与 sshd，取代外部计划任务'),
  tunnelLocalPorts: z.array(z.natural()).default([]).description('隧道 ssh 持有的本地监听端口（-L 映射）：任一端口在听即隧道活——主判活信号，不依赖命令行可见性'),
  tunnelSshBin: z.string().default('ssh').description('ssh 可执行文件（PATH 名或绝对路径）'),
  tunnelSshArgs: z.array(z.string()).default([]).description('ssh 参数（不含 -i 与目标），如 ["-N","-o","ExitOnForwardFailure=yes","-R","14532:127.0.0.1:39700"]'),
  tunnelTarget: z.string().default('').description('ssh 目标（user@host）；同时作为默认存活标记'),
  tunnelKey: z.string().default('').description('ssh 私钥路径（自动追加 -i）'),
  tunnelMarkers: z.array(z.string()).default([]).description('隧道存活标记（次级信号）：任一进程命令行含任一标记即算活；空则用 tunnelTarget'),
  tunnelSshdBin: z.string().default('').description('sshd 绝对路径；空表示不看护 sshd'),
  tunnelSshdArgs: z.array(z.string()).default([]).description('sshd 启动参数，如 ["-f","H:\\ALL\\tools\\openssh\\etc\\sshd_config"]'),
  tunnelSshdPort: z.natural().default(0).description('sshd 本地监听端口：在听即 sshd 活——主判活信号（进程枚举在部分上下文被截断，端口不受影响）；0 表示只用进程名判活'),
  tunnelIntervalMs: z.natural().default(120000).description('巡检间隔（毫秒），下限 5000'),
  tunnelLegacyTask: z.string().default('dsh-fishnet-tunnel').description('接管时自动停用的旧计划任务名；空串表示不动任何任务'),
  tunnels: z.array(z.object({
    script: z.string().required().description('守护脚本绝对路径'),
    args: z.array(z.string()).default([]).description('脚本参数，如 ["L"]'),
  })).default([]).description('启动时保活的长驻守护进程（fishnet 双穿 SSH 隧道守护）'),
})
