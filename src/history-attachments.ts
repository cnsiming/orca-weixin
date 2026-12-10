import { spawn } from 'node:child_process'
import { constants, existsSync, type BigIntStats } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileIdentity } from '../bin/history.cjs'
import { readBytes, readHistoryEntry } from './history'
import type { HistoryAttachment, HistoryAttachmentLocator, HistoryImageChunk, HistoryPage } from './protocol'

const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_IMAGE_PIXELS = 32 * 1024 * 1024
// Base64 plus JSON must fit Orca 1.4.301's one-MiB panel response limit.
const CHUNK_BYTES = 384 * 1024
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

function sameFile(actual: BigIntStats, expected: NonNullable<HistoryAttachment['identity']>): boolean {
  const identity = fileIdentity(actual)
  return actual.isFile() && identity.dev === expected.dev && identity.ino === expected.ino &&
    identity.mtimeNs === expected.mtimeNs && identity.size === expected.size
}

function imageCandidate(item: HistoryAttachment): boolean {
  return item.kind === 'image' || [item.fileName, item.path].some((value) => /\.(png|jpe?g|webp|gif|bmp)$/i.test(value || ''))
}

function isRemotePath(file: string): boolean {
  return /^[\\/]{2}/.test(file)
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function runClipboard(command: string, args: string[], input: string | Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { timeout: 2_000, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] })
    child.on('error', reject)
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error('系统剪贴板写入失败')))
    child.stdin.on('error', reject)
    child.stdin.end(input)
  })
}

function copyToClipboard(value: string): Promise<void> {
  if (process.platform === 'win32') {
    const clip = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'clip.exe')
    return runClipboard(clip, [], Buffer.from(`\uFEFF${value}`, 'utf16le'))
  }
  if (process.platform === 'darwin') return runClipboard('/usr/bin/pbcopy', [], value)
  if (process.env.WAYLAND_DISPLAY && existsSync('/usr/bin/wl-copy')) return runClipboard('/usr/bin/wl-copy', [], value)
  if (process.env.DISPLAY && existsSync('/usr/bin/xclip')) return runClipboard('/usr/bin/xclip', ['-selection', 'clipboard'], value)
  throw new Error('当前桌面没有可用的剪贴板工具，请手动复制路径')
}

async function recordedAttachment(stateDir: string, locator: HistoryAttachmentLocator): Promise<HistoryAttachment> {
  if (!Number.isSafeInteger(locator.index) || locator.index < 0) throw new Error('附件位置无效')
  const entry = await readHistoryEntry(stateDir, locator)
  const item = entry.attachments[locator.index]
  if (!item?.path || !path.isAbsolute(item.path)) throw new Error('该附件没有可用的本地路径')
  return item
}

export async function copyHistoryAttachmentPath(
  stateDir: string,
  locator: HistoryAttachmentLocator,
  copy: (value: string) => void | Promise<void> = copyToClipboard
): Promise<{ copied: boolean }> {
  const item = await recordedAttachment(stateDir, locator)
  await copy(item.path!)
  return { copied: true }
}

async function inspectAttachment(attachment: HistoryAttachment): Promise<HistoryAttachment> {
  const { identity, ...view } = attachment
  const originalPath = view.path
  if (!originalPath || !path.isAbsolute(originalPath)) return view
  view.fileName ||= path.basename(originalPath)
  if (isRemotePath(originalPath)) {
    view.availability = 'remote'
    return view
  }
  try {
    const stat = await fs.lstat(originalPath, { bigint: true })
    if (!stat.isFile() || (identity && !sameFile(stat, identity))) {
      view.availability = 'unavailable'
      return view
    }
    view.availability = 'present'
    view.size ??= Number(stat.size)
    if (imageCandidate(view)) {
      if (!identity) view.previewError = '这条记录没有可用于验证原图的文件身份'
      else if (stat.size > BigInt(MAX_IMAGE_BYTES)) view.previewError = '原图超过 8 MiB 预览上限'
      else view.canPreview = true
    }
  } catch (err) {
    view.availability = isMissing(err) ? 'missing' : 'unavailable'
  }
  return view
}

export async function inspectHistoryAttachments(page: HistoryPage): Promise<HistoryPage> {
  for (const entry of page.entries) {
    const attachments = []
    for (const item of entry.attachments) attachments.push(await inspectAttachment(item))
    entry.attachments = attachments
  }
  return page
}

type ImageFormat = { mime: HistoryImageChunk['mime']; width: number; height: number }

function jpegFormat(bytes: Buffer): ImageFormat | null {
  for (let offset = 2; offset + 4 < bytes.length;) {
    if (bytes[offset++] !== 255) return null
    while (bytes[offset] === 255) offset += 1
    const marker = bytes[offset++]
    if (marker === 0xda || offset + 2 > bytes.length) return null
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length) return null
    if (length >= 7 && marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { mime: 'image/jpeg', height: bytes.readUInt16BE(offset + 3), width: bytes.readUInt16BE(offset + 5) }
    }
    offset += length
  }
  return null
}

function webpFormat(bytes: Buffer): ImageFormat | null {
  switch (bytes.toString('ascii', 12, 16)) {
    case 'VP8X':
      return { mime: 'image/webp', width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 }
    case 'VP8L': {
      if (bytes[20] !== 0x2f) return null
      const bits = bytes.readUInt32LE(21)
      return { mime: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
    case 'VP8 ':
      if (bytes.toString('hex', 23, 26) !== '9d012a') return null
      return { mime: 'image/webp', width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff }
    default:
      return null
  }
}

function imageFormat(bytes: Buffer, fileSize: number): ImageFormat | null {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_SIGNATURE) &&
      bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR') {
    return { mime: 'image/png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
  }
  if (bytes.length >= 13 && /^(GIF87a|GIF89a)$/.test(bytes.toString('ascii', 0, 6))) {
    return { mime: 'image/gif', width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) }
  }
  if (bytes.length >= 26 && bytes.toString('ascii', 0, 2) === 'BM' && bytes.readUInt32LE(10) < fileSize) {
    const dibSize = bytes.readUInt32LE(14)
    if (dibSize === 12) return { mime: 'image/bmp', width: bytes.readUInt16LE(18), height: bytes.readUInt16LE(20) }
    if (dibSize >= 40 && dibSize <= bytes.length - 14) {
      return { mime: 'image/bmp', width: bytes.readInt32LE(18), height: Math.abs(bytes.readInt32LE(22)) }
    }
  }
  if (bytes.length >= 30 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    return webpFormat(bytes)
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return jpegFormat(bytes)
  return null
}

export async function readHistoryImage(
  stateDir: string,
  locator: HistoryAttachmentLocator & { offset: number }
): Promise<HistoryImageChunk> {
  const { offset } = locator
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % CHUNK_BYTES !== 0) {
    throw new Error('原图分段位置无效')
  }
  const { path: file, identity, ...item } = await recordedAttachment(stateDir, locator)
  if (!file || isRemotePath(file) || !identity || !imageCandidate({ ...item, path: file })) {
    throw new Error('此附件没有可验证的本地原图')
  }
  try {
    if (!sameFile(await fs.lstat(file, { bigint: true }), identity)) throw new Error('原图已更换或无法访问')
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const stat = await handle.stat({ bigint: true })
      if (!sameFile(stat, identity)) throw new Error('原图已更换或无法访问')
      const size = Number(stat.size)
      if (size > MAX_IMAGE_BYTES) throw new Error('原图超过 8 MiB 预览上限')
      if (offset >= size) throw new Error('原图分段位置无效')
      const prefix = await readBytes(handle, 0, Math.min(CHUNK_BYTES, size))
      const format = imageFormat(prefix, size)
      if (!format || format.width <= 0 || format.height <= 0 || format.width * format.height > MAX_IMAGE_PIXELS) {
        throw new Error('文件不是可预览的图片，或像素尺寸过大')
      }
      const buffer = offset === 0 ? prefix : await readBytes(handle, offset, Math.min(CHUNK_BYTES, size - offset))
      if (!sameFile(await handle.stat({ bigint: true }), identity)) throw new Error('原图已更换或无法访问')
      const end = offset + buffer.length
      return { mime: format.mime, size, base64: buffer.toString('base64'), nextOffset: end < size ? end : null }
    } finally {
      await handle.close()
    }
  } catch (err) {
    if (isMissing(err)) throw new Error('文件已不存在/已移除')
    throw err
  }
}
