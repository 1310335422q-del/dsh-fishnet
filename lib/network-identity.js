import fs from 'node:fs'
import path from 'node:path'
import { randomUUID, generateKeyPairSync } from 'node:crypto'

function writePrivate(file, value) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  fs.writeFileSync(temp, value, { mode: 0o600 })
  fs.renameSync(temp, file)
  try { fs.chmodSync(file, 0o600) } catch { /* best effort on Windows */ }
}

function createIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    deviceId: randomUUID(),
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    createdAt: Date.now(),
    version: 1,
  }
}

/**
 * Load the persistent network identity, creating it atomically on first use.
 * The private key never leaves this object or gets included in controller payloads.
 */
export function loadNetworkIdentity(file, logger) {
  const identityFile = path.resolve(file)
  try {
    fs.mkdirSync(path.dirname(identityFile), { recursive: true, mode: 0o700 })
    if (fs.existsSync(identityFile)) {
      const value = JSON.parse(fs.readFileSync(identityFile, 'utf8'))
      if (!value?.deviceId || !value?.privateKey || !value?.publicKey) throw new Error('identity fields missing')
      return { ...value, file: identityFile }
    }
  } catch (err) {
    logger?.warn?.(`fishnet network identity read failed: ${err.message}`)
  }
  const identity = createIdentity()
  try {
    writePrivate(identityFile, JSON.stringify(identity, null, 2))
  } catch (err) {
    logger?.warn?.(`fishnet network identity write failed: ${err.message}`)
    throw err
  }
  return { ...identity, file: identityFile }
}

export function publicIdentity(identity) {
  return {
    deviceId: identity.deviceId,
    publicKey: identity.publicKey,
    createdAt: identity.createdAt,
    version: identity.version || 1,
  }
}

