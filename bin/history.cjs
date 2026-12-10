const { randomUUID } = require('node:crypto')
const { constants, createReadStream } = require('node:fs')
const fs = require('node:fs/promises')
const path = require('node:path')
const { createInterface } = require('node:readline')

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

function historyError(err) {
  return (err instanceof Error ? err.message : String(err)).slice(0, 500)
}

function parseHistoryLine(text) {
  try {
    return JSON.parse(text)
  } catch {
    // The next append can start just after a prefix left by a short write.
    // This unescaped id property cannot match text inside a valid JSON string.
    const start = text.lastIndexOf('{"id":"')
    if (start <= 0) return null
    try {
      return JSON.parse(text.slice(start))
    } catch {
      return null
    }
  }
}

async function findInboundHistory(stateDir, requestId, timestamp) {
  const [year, month] = historyDay(timestamp).split('-').map(Number)
  const months = [historyDay(Date.UTC(year, month - 2, 1)).slice(0, 7), historyDay(timestamp).slice(0, 7)]
  const quotedId = JSON.stringify(requestId)
  for (const monthKey of months) {
    const file = path.join(stateDir, 'history', `${monthKey}.jsonl`)
    const input = createReadStream(file, { encoding: 'utf8',
      flags: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) })
    const reader = createInterface({ input, crlfDelay: Infinity })
    try {
      for await (const line of reader) {
        if (!line.includes(quotedId)) continue
        const item = parseHistoryLine(line)
        if (item?.direction === 'inbound' && item.requestId === requestId) return item
      }
    } catch {
      // Best effort for CLI replies after the pending request was already acknowledged.
    } finally {
      reader.close()
      input.destroy()
    }
  }
  return null
}

async function appendHistory(stateDir, entry) {
  try {
    // Keep the id first so the reader can recover a complete append following a torn record.
    const record = Buffer.from(JSON.stringify({ id: randomUUID(), ...entry }) + '\n', 'utf8')
    const dir = path.join(stateDir, 'history')
    await fs.mkdir(stateDir, { recursive: true, mode: 0o700 })
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') await fs.chmod(dir, 0o700)
    const file = path.join(dir, `${historyDay(entry.timestamp).slice(0, 7)}.jsonl`)
    const flags = constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0)
    const handle = await fs.open(file, flags, 0o600)
    try {
      if (!(await handle.stat()).isFile()) return false
      if (process.platform !== 'win32') await handle.chmod(0o600)
      // On local filesystems the OS chooses the append offset for one write.
      // Retrying a short write could interleave with another process's record.
      const { bytesWritten } = await handle.write(record, 0, record.length, null)
      return bytesWritten === record.length
    } finally {
      await handle.close()
    }
  } catch {
    // History is best-effort. Logging failures must not change delivery results.
    return false
  }
}

module.exports = { appendHistory, attachmentFileMetadata, fileIdentity, findInboundHistory, historyDay, historyError, parseHistoryLine }
