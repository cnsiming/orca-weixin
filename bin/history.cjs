const { randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

const dateFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' })

function historyDay(timestamp) {
  return dateFormat.format(timestamp)
}

function fileIdentity(stat) {
  return { dev: String(stat.dev), ino: String(stat.ino), mtimeNs: String(stat.mtimeNs), size: String(stat.size) }
}

async function attachmentFileMetadata(filePath) {
  try {
    const stat = await fs.stat(filePath, { bigint: true })
    if (stat.isFile()) return { size: Number(stat.size), identity: fileIdentity(stat) }
  } catch {}
  return {}
}

async function removeEmptyLock(lock) {
  try {
    await fs.rmdir(lock)
  } catch (err) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err
  }
}

async function releaseLock(lock, owner) {
  try {
    await fs.unlink(path.join(lock, owner))
  } catch (err) {
    if (err.code === 'ENOENT') return
    throw err
  }
  await removeEmptyLock(lock)
}

async function recoverLock(lock) {
  const owners = await fs.readdir(lock)
  if (owners.length === 0) return removeEmptyLock(lock)
  const owner = owners[0]
  const pid = /^([1-9]\d*)-[0-9a-f-]+$/.exec(owner)?.[1]
  if (!pid) return
  try {
    process.kill(Number(pid), 0)
  } catch (err) {
    if (err.code === 'ESRCH') await releaseLock(lock, owner)
  }
}

// Publish a non-empty directory atomically. Each owner has a unique marker so a
// competing recovery can never delete a later owner's lock.
async function acquireLock(lock) {
  const staging = await fs.mkdtemp(`${lock}-`)
  const owner = `${process.pid}-${randomUUID()}`
  let acquired = false
  try {
    await fs.writeFile(path.join(staging, owner), '', { flag: 'wx', mode: 0o600 })
    const deadline = Date.now() + 2_000
    while (true) {
      try {
        await fs.rename(staging, lock)
        acquired = true
        return owner
      } catch (err) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err
      }
      try {
        await recoverLock(lock)
      } catch (err) {
        if (!['ENOENT', 'EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err
      }
      if (Date.now() >= deadline) throw new Error('WeChat history write lock timed out')
      await delay(15 + Math.floor(Math.random() * 30))
    }
  } finally {
    if (!acquired) await fs.rm(staging, { recursive: true, force: true })
  }
}

async function appendHistory(stateDir, entry) {
  try {
    const record = JSON.stringify({ ...entry, id: randomUUID() })
    const dir = path.join(stateDir, 'history')
    await fs.mkdir(stateDir, { recursive: true, mode: 0o700 })
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') await fs.chmod(dir, 0o700)
    const file = path.join(dir, `${historyDay(entry.timestamp).slice(0, 7)}.jsonl`)
    const lock = `${file}.lock`
    const owner = await acquireLock(lock)
    try {
      const handle = await fs.open(file, 'a+', 0o600)
      try {
        if (process.platform !== 'win32') await handle.chmod(0o600)
        const { size } = await handle.stat()
        const lastByte = Buffer.alloc(1)
        if (size) await handle.read(lastByte, 0, 1, size - 1)
        // A process interrupted mid-write can leave a partial final line.
        const separator = size && lastByte[0] !== 10 ? '\n' : ''
        await handle.writeFile(`${separator}${record}\n`, 'utf8')
      } finally {
        await handle.close()
      }
    } finally {
      await releaseLock(lock, owner)
    }
    return true
  } catch {
    // History is best-effort. Logging failures must not change delivery results.
    return false
  }
}

module.exports = { appendHistory, attachmentFileMetadata, fileIdentity, historyDay }
