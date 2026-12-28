/**
 * 同步子系统入口：装配账本 / 会话适配 / 引擎 / 路由，并起一个低频扫描循环。
 *
 * 扫描循环是"增量推送"的心跳：每 tick 检查本机执笔的链有没有新事件，有就推给对端。
 * 主通道是宿主事件：dsh-session 的 commit() 每 append 一条事件都会广播 `session/event`，
 * 订阅它就能在秒内同步；定时扫描只是兜底（对端重连、事件漏收时补齐）。
 */
import path from 'node:path'
import { createChainStore } from './chain.js'
import { createSessionStore } from './store.js'
import { createEngine } from './engine.js'
import { registerSyncRoutes } from './routes.js'

export function mountSync(ctx, deps) {
  const { metrics } = deps
  const { config, logger, fishnet, stateDir, routes, verifySigned, verifyPeer, readBody, isLoopback, audit } = deps
  const syncRoot = config.syncRoot || path.join(stateDir, 'sync-workspace')
  const chains = createChainStore(path.join(stateDir, 'sync'), logger)
  const store = createSessionStore(ctx, { syncRoot, logger })
  const engine = createEngine({ ctx, config, logger, fishnet, chains, store, stateDir, metrics })

  registerSyncRoutes(routes, { engine, ctx, verifySigned, verifyPeer, readBody, isLoopback, audit })

  // 同步工作区要先存在：用户得能在里面新建/继续会话，候选列表也才有东西可选。
  // 注意：插件 apply 往往早于 workspaceRegistry 注册完成，一次性调用会拿到
  // "服务不可用" 然后静默失败 —— 侧栏里就永远看不到「同步工作区」，非得等用户
  // 第一次点「新建」才冒出来。这里带退避重试，最多 12 次 / 每次 1.5s。
  const ensureWorkspaceWithRetry = async (attempts = 12, delayMs = 1500) => {
    for (let i = 0; i < attempts; i += 1) {
      try {
        const ws = await store.ensureWorkspace()
        logger?.info?.(`fishnet sync: 同步工作区就绪 ${ws?.path || syncRoot}（${ws?.id || '?'}）`)
        const n = await store.reconcile(chains.list())
        if (n > 0) logger?.info?.(`fishnet sync: 已把 ${n} 条会话挂回同步工作区`)
        return ws
      } catch (err) {
        if (i === 0) logger?.info?.(`fishnet sync: 工作区尚未就绪（${err.message}），重试中`)
        await new Promise((resolve) => setTimeout(resolve, delayMs))
      }
    }
    logger?.warn?.('fishnet sync: 同步工作区创建失败（已重试 12 次）')
    return null
  }
  void ensureWorkspaceWithRetry()

  const every = Math.max(1000, Number(config.syncScanMs) || 3000)
  const timer = setInterval(() => {
    engine.scan().catch((err) => logger?.warn?.(`fishnet sync: ${err.message}`))
  }, every)
  timer.unref?.()

  // 事件驱动：订阅宿主的 session/event（dsh-session 的 commit() 会广播），
  // 每次 append 后 200ms 内触发一次 scan，比轮询快一个量级；轮询只做兜底。
  try { engine.observe() } catch (err) { logger?.warn?.(`fishnet sync: 观察器挂载失败: ${err.message}`) }

  logger?.info?.(`fishnet sync: 已挂载（链 ${chains.list().length} 条，扫描 ${every}ms，工作区 ${syncRoot}）`)

  return {
    engine,
    syncRoot,
    dispose() {
      clearInterval(timer)
      chains.flushNow()
    },
  }
}
