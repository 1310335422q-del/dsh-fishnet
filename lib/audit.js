import fs from 'node:fs'
import path from 'node:path'

/** 审计日志：每天一个 JSONL 文件，写失败不抛。 */
export function createAudit(dir, enabled) {
  const fileOf = (d = new Date()) => path.join(dir, `audit-${d.toISOString().slice(0, 10)}.log`)
  return {
    write(entry) {
      if (!enabled) return
      try {
        fs.mkdirSync(dir, { recursive: true })
        fs.appendFileSync(fileOf(), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, 'utf8')
      } catch {}
    },
    tail(n = 50) {
      try {
        const file = fileOf()
        if (!fs.existsSync(file)) return []
        const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
        return lines.slice(-Math.max(1, Math.min(n, 500))).map((l) => {
          try { return JSON.parse(l) } catch { return { raw: l } }
        })
      } catch {
        return []
      }
    },
  }
}
