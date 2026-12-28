/**
 * 帧总线：把 writer 侧正在生成的 assistant 文本按小段转发给 reader。
 *
 * 一条链同一时刻只有一个 writer，所以每个 chainId 只需要保留"当前这一轮"的累积文本；
 * 帧不落盘、不进日志——它就是屏幕上的打字机效果，settle 之后由镜像+resync 接正。
 */

const MAX_TEXT = 8000

export function createFrameBus({ limit = MAX_TEXT } = {}) {
  const listeners = new Set()
  const live = new Map()

  function trim(text) {
    return text.length > limit ? text.slice(text.length - limit) : text
  }

  function publish(chainId, frame) {
    if (!chainId || frame === null || typeof frame !== 'object') return null
    const kind = frame.kind
    const attemptId = String(frame.attemptId || '')
    if (!attemptId) return null
    const prev = live.get(chainId)
    let next = null
    if (kind === 'start') {
      next = { chainId, attemptId, text: trim(String(frame.text || '')), index: 0, done: false, at: Date.now() }
    } else if (kind === 'chunk') {
      // 换了 attempt（上一轮没收尾）就当新的一轮重新累积，避免把两轮文本粘在一起。
      const base = prev && prev.attemptId === attemptId && !prev.done ? prev.text : ''
      next = { chainId, attemptId, text: trim(base + String(frame.text || '')), index: (prev?.index || 0) + 1, done: false, at: Date.now() }
    } else if (kind === 'end') {
      next = { chainId, attemptId, text: prev && prev.attemptId === attemptId ? prev.text : '', index: prev?.index || 0, done: true, at: Date.now() }
    } else {
      return null
    }
    live.set(chainId, next)
    for (const fn of listeners) {
      try {
        fn(next, kind)
      } catch {
        /* ignore subscriber errors */
      }
    }
    return next
  }

  function subscribe(fn) {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }

  function view(chainId) {
    const row = live.get(chainId)
    return row ? { ...row } : null
  }

  function forget(chainId) {
    live.delete(chainId)
  }

  return { publish, subscribe, view, forget }
}
