/**
 * 轻量运行指标：只做计数与指数平滑，不引第三方依赖。
 * 目的不是做监控系统，而是让"到底慢在哪"能一眼看见：
 * 扫描跑了多少次、跳过了多少次、一次推送多久、RTT 多少。
 */
export function createMetrics() {
  const counters = new Map()
  const gauges = new Map()

  function inc(name, by = 1) {
    counters.set(name, (counters.get(name) || 0) + by)
  }

  function set(name, value) {
    if (Number.isFinite(value)) gauges.set(name, value)
  }

  /** 指数滑动平均，alpha 默认 0.2（越近的样本权重越高） */
  function observe(name, value, alpha = 0.2) {
    if (!Number.isFinite(value) || value < 0) return
    const prev = gauges.get(name)
    gauges.set(name, prev == null ? value : prev * (1 - alpha) + value * alpha)
  }

  function snapshot() {
    const g = {}
    for (const [k, v] of gauges) g[k] = Math.round(v * 100) / 100
    return { at: Date.now(), counters: Object.fromEntries(counters), gauges: g }
  }

  return { inc, set, observe, snapshot }
}
