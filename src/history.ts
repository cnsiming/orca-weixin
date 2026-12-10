import fs, { type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { historyDay, parseHistoryLine } from '../bin/history.cjs'
import type { HistoryAttachment, HistoryEntry, HistoryPage, HistoryPosition, HistoryQuery, HistoryText } from './protocol'

const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/
const PAGE_SIZE = 20
const PREVIEW_SIZE = 1_200
const QUOTE_PREVIEW_SIZE = 600
const TEXT_SIZE = 8_000
const BLOCK_SIZE = 64 * 1024

function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === 'ENOENT'
}

function parseEntry(line: Buffer): HistoryEntry | null {
  const value = parseHistoryLine(line.toString('utf8')) as HistoryEntry | null
  if (typeof value?.id === 'string' && Number.isFinite(value.timestamp) &&
        Math.abs(value.timestamp) <= 8.64e15 && typeof value.text === 'string' &&
        typeof value.botName === 'string' && Array.isArray(value.attachments) &&
        (value.direction === 'inbound' || value.direction === 'outbound') &&
        (value.status === 'ok' || value.status === 'error')) {
    value.attachments = value.attachments.flatMap(normalizeAttachment)
    if (typeof value.quote !== 'string') delete value.quote
    if (typeof value.error === 'string') value.error = value.error.slice(0, 500)
    for (const key of ['agent', 'model', 'effort'] as const) {
      if (typeof value[key] === 'string' && value[key].trim()) value[key] = value[key].trim().slice(0, 128)
      else delete value[key]
    }
    if (typeof value.latencyMs !== 'number' || !Number.isSafeInteger(value.latencyMs) || value.latencyMs < 0) {
      delete value.latencyMs
    }
    return value
  }
  return null
}

function normalizeAttachment(value: unknown): HistoryAttachment[] {
  if (typeof value === 'string') return [{ kind: 'file', path: value }]
  if (!value || typeof value !== 'object') return []
  const raw = value as Partial<HistoryAttachment>
  const result: HistoryAttachment = { kind: raw.kind === 'image' || raw.kind === 'video' ? raw.kind : 'file' }
  if (typeof raw.path === 'string') result.path = raw.path
  if (typeof raw.fileName === 'string') result.fileName = raw.fileName
  if (typeof raw.size === 'number' && Number.isSafeInteger(raw.size) && raw.size >= 0) result.size = raw.size
  if (typeof raw.error === 'string') result.error = raw.error.slice(0, 500)
  if (raw.identity && ['dev', 'ino', 'mtimeNs', 'size'].every((key) =>
    typeof raw.identity?.[key as keyof typeof raw.identity] === 'string')) {
    result.identity = raw.identity
  }
  return [result]
}

export async function readBytes(handle: FileHandle, start: number, size: number): Promise<Buffer> {
  const buffer = Buffer.alloc(size)
  let read = 0
  while (read < size) {
    const { bytesRead } = await handle.read(buffer, read, size - read, start + read)
    if (!bytesRead) throw new Error('聊天记录文件已更改，请刷新后重试')
    read += bytesRead
  }
  return buffer
}

// Read backwards from a byte offset so paging does not reread newer messages.
// Complete lines are joined as bytes before decoding, even across UTF-8 boundaries.
async function* readLines(handle: FileHandle, before: number) {
  let end: number | null = null
  let parts: Buffer[] = []
  for (let offset = before; offset > 0;) {
    const start = Math.max(0, offset - BLOCK_SIZE)
    const block = await readBytes(handle, start, offset - start)
    let segmentEnd = block.length
    for (let index = block.lastIndexOf(10); index >= 0;) {
      if (end !== null) {
        parts.push(block.subarray(index + 1, segmentEnd))
        yield { start: start + index + 1, end, line: Buffer.concat(parts.reverse()) }
      }
      parts = []
      end = start + index
      segmentEnd = index
      index = index > 0 ? block.lastIndexOf(10, index - 1) : -1
    }
    if (end !== null && segmentEnd > 0) parts.push(block.subarray(0, segmentEnd))
    offset = start
  }
  if (end !== null && end > 0) yield { start: 0, end, line: Buffer.concat(parts.reverse()) }
}

function messageText(entry: HistoryEntry): string {
  return entry.quote ? `引用：${entry.quote}\n\n${entry.text}` : entry.text
}

function textSlice(text: string, start: number, size: number): HistoryText {
  let end = Math.min(start + size, text.length)
  if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end -= 1
  return { text: text.slice(start, end), nextOffset: end < text.length ? end : null }
}

async function listMonths(dir: string): Promise<string[]> {
  try {
    return (await fs.readdir(dir, { withFileTypes: true }))
      .filter((item) => item.isFile() && item.name.endsWith('.jsonl') && MONTH.test(item.name.slice(0, -6)))
      .map((item) => item.name.slice(0, -6))
      .sort().reverse()
  } catch (err) {
    if (isMissing(err)) return []
    throw err
  }
}

function historyPath(dir: string, month: string): string {
  if (!MONTH.test(month)) throw new Error('请选择有效月份')
  return path.join(dir, `${month}.jsonl`)
}

export async function queryHistory(stateDir: string, query: HistoryQuery): Promise<HistoryPage> {
  const dir = path.join(stateDir, 'history')
  const months = await listMonths(dir)
  const month = query.month || months[0] || historyDay(Date.now()).slice(0, 7)
  const file = historyPath(dir, month)
  const day = query.day || ''
  if (day && (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day.slice(0, 7) !== month ||
      !Number.isFinite(Date.parse(`${day}T00:00:00+08:00`)) ||
      historyDay(Date.parse(`${day}T00:00:00+08:00`)) !== day)) {
    throw new Error('日期必须是所选月份内的有效日期')
  }
  const page: HistoryPage = { month, months, entries: [], before: 0, nextBefore: null }
  const handle = await fs.open(file, 'r').catch((err) => {
    if (isMissing(err)) return null
    throw err
  })
  if (!handle) return page
  try {
    const { size } = await handle.stat()
    const before = query.before ?? size
    if (!Number.isSafeInteger(before) || before < 0 || before > size) {
      throw new Error('聊天记录分页已失效，请刷新后重试')
    }
    page.before = before
    const keyword = query.keyword?.trim().toLowerCase()
    const bot = query.botName?.trim().toLowerCase()
    const model = query.model?.trim().toLowerCase()
    for await (const { start, end, line } of readLines(handle, before)) {
      const entry = parseEntry(line)
      if (!entry || (day && historyDay(entry.timestamp) !== day) ||
          (bot && entry.botName.toLowerCase() !== bot) ||
          (model && entry.model?.toLowerCase() !== model)) continue
      const body = messageText(entry)
      if (keyword && ![body, entry.botName, entry.error, ...entry.attachments.flatMap((a) => [a?.fileName, a?.path])]
        .some((value) => typeof value === 'string' && value.toLowerCase().includes(keyword))) continue
      if (page.entries.length === PAGE_SIZE) {
        page.nextBefore = page.entries[PAGE_SIZE - 1].position.start
        break
      }
      const preview = textSlice(entry.text, 0, PREVIEW_SIZE)
      const quote = entry.quote ? textSlice(entry.quote, 0, QUOTE_PREVIEW_SIZE) : null
      const { quote: _quote, ...metadata } = entry
      page.entries.push({ ...metadata, text: preview.text, hasMoreText: preview.nextOffset !== null,
        ...(quote ? { quote: quote.text, hasMoreQuote: quote.nextOffset !== null } : {}),
        position: { month, id: entry.id, start, end } })
    }
    return page
  } finally {
    await handle.close()
  }
}

export async function readHistoryText(
  stateDir: string,
  position: HistoryPosition & { offset: number; part?: 'body' | 'quote' }
): Promise<HistoryText> {
  const { offset, part } = position
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('聊天记录位置无效')
  const entry = await readHistoryEntry(stateDir, position)
  const text = part === 'body' ? entry.text : part === 'quote' ? entry.quote || '' : messageText(entry)
  return textSlice(text, offset, TEXT_SIZE)
}

export async function readHistoryEntry(
  stateDir: string,
  { month, id, start, end }: HistoryPosition
): Promise<HistoryEntry> {
  const file = historyPath(path.join(stateDir, 'history'), month)
  if (![start, end].every(Number.isSafeInteger) || start < 0 || end <= start || typeof id !== 'string' || !id) {
    throw new Error('聊天记录位置无效')
  }
  const handle = await fs.open(file, 'r')
  try {
    if (end >= (await handle.stat()).size) throw new Error('聊天记录已更改，请刷新后重试')
    if ((start > 0 && (await readBytes(handle, start - 1, 1))[0] !== 10) ||
        (await readBytes(handle, end, 1))[0] !== 10) {
      throw new Error('聊天记录位置无效')
    }
    const parts: Buffer[] = []
    for (let offset = start; offset < end; offset += BLOCK_SIZE) {
      const block = await readBytes(handle, offset, Math.min(BLOCK_SIZE, end - offset))
      if (block.includes(10)) throw new Error('聊天记录位置无效')
      parts.push(block)
    }
    const entry = parseEntry(Buffer.concat(parts))
    if (!entry || entry.id !== id) throw new Error('聊天记录已更改，请刷新后重试')
    return entry
  } finally {
    await handle.close()
  }
}
