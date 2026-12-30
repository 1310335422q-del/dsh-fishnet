# 共享目录声明（shares）—— 网络邻居入口清单

## 是什么

`shares` 是用户在配置里声明「哪些目录愿意让配对设备浏览」的入口清单，作为 **网络邻居** 面板页的推荐浏览列表。

定位（重要）：shares 是 **可见性声明层**，不改变现有权限模型——

- 真正的读写权限仍由 `roleAllows('file.read' / 'file.write')` 把关（lib/index.js 既有路由语义）；
- 文件访问仍被 `root` 沙箱限制（lib/files.js 的 `resolveInRoot`）；
- 声明里 `write: true` 只是表示「愿意让对方写」，对方仍须持有 file.write 角色/scope 才能实际写入。

## 配置示例

```yaml
shares:
  - path: /srv/projects        # 绝对路径，须在 root 沙箱内（root 为空时任意绝对路径）
    name: 项目目录              # 邻居页显示名，空则取目录名
    read: true                 # 允许浏览/读取（默认 true）
    write: false               # 允许写入（默认 false）
  - path: /srv/share           # name 省略 → 显示名取 basename（"share"）
```

归一化规则（lib/shares.js `normalizeShares`）：

| 输入 | 行为 |
|---|---|
| 空 path / 全空格 | 该项丢弃 |
| 相对路径 | 解析为绝对路径 |
| 越界（root 非空时不在 root 内） | 丢弃并记 warning |
| name 为空 | 取目录 basename |
| read / write 缺省 | true / false |
| 目录不存在 | 保留该项，`exists: false`（对外清单中标注） |

## 三层关系图

```
配对设备 ──(配对信任)──► 角色/scope（operator/admin，roleAllows 把关）
                                │
                                ▼
                       root 沙箱（resolveInRoot，越界即 403）
                                │
                                ▼
                       shares（只是"推荐浏览入口"清单，不授权）
```

三层语义：**配对** 解决「谁认识我」；**角色/scope** 解决「能做什么动作」；**root 沙箱** 解决「能摸到哪」；shares 只回答「建议先看哪里」。

## 向后兼容

- 配置默认值为空数组：不声明 shares = 与 0.20 版本行为 **完全一致**（零行为变化）。
- 未接线的版本不会暴露任何新路由；归一化与清单都是纯函数，不产生 IO 副作用（fs 可注入）。

## 接线说明

本文档对应的配置字段与核心库已就绪（lib/config.js `shares`、lib/shares.js）。由 Lead 统一接线后才会出现：

- `GET /fishnet/shares` —— 返回 `sharesManifest(shares)`（按 name 排序的 `{name, path, read, write, exists}` 清单，空声明返回 `[]`）；
- 邻居面板页 —— 用该清单渲染「网络邻居」入口卡片。

在接线合入之前，上述路由与页面 **不存在**。
