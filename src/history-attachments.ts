import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, existsSync, type BigIntStats } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileIdentity } from '../bin/history.cjs'
import { readHistoryEntry } from './history'
import type { HistoryAttachment, HistoryPage, HistoryPosition } from './protocol'

const MAX_PREVIEW_BYTES = 8 * 1024 * 1024
const MAX_PAGE_PREVIEW_BYTES = 24 * 1024 * 1024

function sameFile(actual: BigIntStats, expected: NonNullable<HistoryAttachment['identity']>): boolean {
  const identity = fileIdentity(actual)
  return actual.isFile() && identity.dev === expected.dev && identity.ino === expected.ino &&
    identity.mtimeNs === expected.mtimeNs && identity.size === expected.size
}

function previewFormat(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg'
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp'
  return null
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function copyToClipboard(value: string): void {
  const options = { timeout: 2_000, windowsHide: true }
  if (process.platform === 'win32') {
    const clip = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'clip.exe')
    execFileSync(clip, [], { ...options, input: Buffer.from(`\uFEFF${value}`, 'utf16le') })
  } else if (process.platform === 'darwin') {
    execFileSync('/usr/bin/pbcopy', [], { ...options, input: value })
  } else if (process.env.WAYLAND_DISPLAY && existsSync('/usr/bin/wl-copy')) {
    execFileSync('/usr/bin/wl-copy', [], { ...options, input: value })
  } else if (process.env.DISPLAY && existsSync('/usr/bin/xclip')) {
    execFileSync('/usr/bin/xclip', ['-selection', 'clipboard'], { ...options, input: value })
  } else {
    throw new Error('当前桌面没有可用的剪贴板工具，请手动复制路径')
  }
}

export async function copyHistoryAttachmentPath(
  stateDir: string,
  locator: HistoryPosition & { index: number },
  copy: (value: string) => void = copyToClipboard
): Promise<{ copied: boolean }> {
  if (!Number.isSafeInteger(locator.index) || locator.index < 0) throw new Error('附件位置无效')
  const entry = await readHistoryEntry(stateDir, locator)
  const item = entry.attachments[locator.index]
  if (!item || !['image', 'video', 'file'].includes(item.kind) || !item.path || !path.isAbsolute(item.path)) {
    throw new Error('该附件没有可复制的本地路径')
  }
  copy(item.path)
  return { copied: true }
}

export class HistoryAttachmentPreviews {
  private previewDir: Promise<string> | null = null

  constructor(private readonly assetsDir: string) {}

  async hydrate(page: HistoryPage): Promise<HistoryPage> {
    let remainingBytes = MAX_PAGE_PREVIEW_BYTES
    for (const entry of page.entries) {
      const attachments: HistoryAttachment[] = []
      for (const attachment of entry.attachments) {
        const { view, bytes } = await this.inspect(attachment, remainingBytes)
        remainingBytes -= bytes
        attachments.push(view)
      }
      entry.attachments = attachments
    }
    return page
  }

  private async inspect(
    attachment: HistoryAttachment,
    remainingBytes: number
  ): Promise<{ view: HistoryAttachment; bytes: number }> {
    const { identity, ...view } = attachment
    const originalPath = view.path
    const result = { view, bytes: 0 }
    if (!originalPath || !path.isAbsolute(originalPath)) return result
    let stat: BigIntStats
    try {
      // A new record can identify the regular file used by the sender even if its
      // original pathname was a symlink. Legacy records must point to regular files.
      stat = identity ? await fs.stat(originalPath, { bigint: true }) :
        await fs.lstat(originalPath, { bigint: true })
    } catch (err) {
      view.availability = isMissing(err) ? 'missing' : 'unavailable'
      return result
    }
    if (!stat.isFile() || (identity && !sameFile(stat, identity))) {
      view.availability = 'unavailable'
      return result
    }
    view.availability = 'present'
    view.fileName ||= path.basename(originalPath)
    view.size ??= Number(stat.size)

    const ext = path.extname(view.fileName).slice(1).toLowerCase() || path.extname(originalPath).slice(1).toLowerCase()
    if (!['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'].includes(ext)) return result
    if (ext === 'gif' || ext === 'bmp') {
      view.previewError = '当前 Orca 图片组件不支持该格式'
      return result
    }
    if (stat.size > BigInt(Math.min(remainingBytes, MAX_PREVIEW_BYTES))) {
      view.previewError = '原图超出当前页的预览大小限制'
      return result
    }
    try {
      await fs.access(originalPath, constants.R_OK)
      const expected = fileIdentity(stat)
      const file = await fs.open(originalPath, 'r')
      let bytes: Buffer
      try {
        if (!sameFile(await file.stat({ bigint: true }), expected)) throw new Error('文件已变更')
        bytes = Buffer.alloc(Number(stat.size))
        let read = 0
        while (read < bytes.length) {
          const { bytesRead } = await file.read(bytes, read, bytes.length - read, read)
          if (!bytesRead) throw new Error('文件已变更')
          read += bytesRead
        }
        if (!sameFile(await file.stat({ bigint: true }), expected)) throw new Error('文件已变更')
      } finally {
        await file.close()
      }
      const format = previewFormat(bytes)
      if (!format || format !== (ext === 'jpeg' ? 'jpg' : ext)) {
        view.previewError = '文件内容与图片格式不符'
        return result
      }
      const dir = await this.getPreviewDir()
      const name = `${createHash('sha256').update(bytes).digest('hex')}.${format}`
      try {
        await fs.writeFile(path.join(dir, name), bytes, { mode: 0o600, flag: 'wx' })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      }
      view.previewPath = `assets/${path.basename(dir)}/${name}`
      result.bytes = bytes.length
    } catch (err) {
      if (isMissing(err)) view.availability = 'missing'
      else view.previewError = '无法读取原图预览'
    }
    return result
  }

  private getPreviewDir(): Promise<string> {
    if (!this.previewDir) {
      this.previewDir = (async () => {
        await fs.mkdir(this.assetsDir, { recursive: true })
        return fs.mkdtemp(path.join(this.assetsDir, 'weixin-history-preview-'))
      })().catch((err) => {
        this.previewDir = null
        throw err
      })
    }
    return this.previewDir
  }

  async dispose(): Promise<void> {
    if (!this.previewDir) return
    const dir = await this.previewDir.catch(() => null)
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    this.previewDir = null
  }
}
