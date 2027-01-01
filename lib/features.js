/**
 * 协议版本与能力清单。
 *
 * 老版本对端没有 features，只能 exec/fs；新工具执行前先看对端 caps。
 * 这里把 features 也并进 caps，避免改 registry 的存储格式。
 */

export const PROTO = 2

// 'dirs'（0.22）：对端支持 GET /fishnet/dirs 设备目录台账声明端点。
// 注意只加能力位、不把目录清单塞进广播——RFC 6763 说 TXT 只该是"performance optimization"，
// 且单条响应要塞进 512 字节；目录拓扑属于配对后才该看到的信息。
export const FEATURES = ['job', 'stream', 'file', 'http', 'scopes', 'encoding', 'dirs']

export function capsWithFeatures(base = ['exec', 'fs', 'sync']) {
  const out = []
  for (const c of [...base, ...FEATURES]) if (!out.includes(c)) out.push(c)
  return out
}

/**
 * @param {object} config
 * @returns {{ jobLogBytes:number, streamBytes:number, fileBytes:number, maxJobs:number, maxBodyBytes:number }}
 */
export function limitsFromConfig(config = {}) {
  return {
    jobLogBytes: Number(config.jobLogBytes) || 4 * 1024 * 1024,
    streamBytes: Number(config.streamBytes) || 8 * 1024 * 1024,
    fileBytes: Number(config.fileBytes) || 16 * 1024 * 1024,
    maxJobs: Number(config.maxJobs) || 8,
    maxBodyBytes: Number(config.maxBodyBytes) || 4 * 1024 * 1024,
  }
}
