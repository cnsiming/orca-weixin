import type { HistoryAttachment, HistoryAttachmentLocator, HistoryPage, HistoryPreview, HistoryQuery } from './protocol'

const DATE = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'short', timeStyle: 'medium', timeZone: 'Asia/Shanghai'
})
const DAY = new Intl.DateTimeFormat('sv-SE', {
  year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Asia/Shanghai'
})
const MINUTE = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Shanghai'
})
const TIME_BREAK_MS = 5 * 60 * 1_000
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp'])
const PAGE_IMAGE_BYTES = 24 * 1024 * 1024
const EXPORT_IMAGE_BYTES = 8 * 1024 * 1024
const EXPORT_FILE_BYTES = 16 * 1024 * 1024
const EXPORT_TEXT_CHARS = 400_000
const EXPORT_FIELD_CHARS = 80_000

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K, text?: string, className?: string
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag)
  if (text !== undefined) element.textContent = text
  if (className) element.className = className
  return element
}

function button(text: string, onClick: () => void): HTMLButtonElement {
  const element = node('button', text)
  element.type = 'button'
  element.addEventListener('click', onClick)
  return element
}

function label(text: string, field: HTMLElement): HTMLLabelElement {
  const element = node('label')
  element.append(node('span', text), field)
  return element
}

function setOptions(element: HTMLSelectElement, options: Array<[string, string]>, selected: string) {
  element.replaceChildren(...options.map(([value, text]) => new Option(text, value)))
  element.value = selected
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const styleText = `
  :root {
    color-scheme: light;
    --chat-bg: #edf0f2;
    --chat-ink: #26323b;
    --chat-secondary: #4e5e69;
    --chat-line: #d9e0e4;
    --bot-bubble: #fff;
    --owner-bubble: #d9f1e3;
    --owner-symbol: #23674c;
    --quote-bg: #e3e8eb;
    --attachment-bg: #f5f7f8;
    --chat-error: #9d3434;
    --avatar-size: 36px;
  }
  :root.dark {
    color-scheme: dark;
    --chat-bg: #20252b;
    --chat-ink: #edf1f3;
    --chat-secondary: #b4c0c7;
    --chat-line: #3e4852;
    --bot-bubble: #303842;
    --owner-bubble: #25483c;
    --owner-symbol: #3d785e;
    --quote-bg: #2d363e;
    --attachment-bg: #273039;
    --chat-error: #ffc0ba;
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; padding: 12px; background: var(--orca-background, Canvas);
    color: var(--orca-foreground, CanvasText); font: 13px/1.45 var(--orca-font-sans, system-ui); }
  h1 { font-size: 1.35rem; margin: 0; } button, input, select { font: inherit; }
  .title { display: flex; align-items: baseline; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
  .orca-wordmark { font-weight: 700; color: var(--orca-muted-foreground, GrayText); }
  button, input, select { border: 1px solid var(--orca-input, GrayText); border-radius: 5px;
    background: var(--orca-background, Canvas); color: inherit; padding: 4px 7px; min-width: 0; min-height: 30px; }
  button { cursor: pointer; } button:disabled { cursor: default; opacity: .55; }
  button:focus-visible, input:focus-visible, select:focus-visible, time:focus-visible {
    outline: 2px solid var(--orca-ring, Highlight); outline-offset: 2px; }
  form { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px; margin-bottom: 12px; }
  label { display: grid; gap: 3px; }
  .toolbar-actions { display: flex; align-items: end; flex-wrap: wrap; gap: 7px; }
  .load-status:empty, .attachment-note:empty { display: none; }
  .chat { display: grid; gap: 14px; background: var(--chat-bg); color: var(--chat-ink);
    padding: 14px clamp(10px, 3vw, 24px); border: 1px solid var(--chat-line); border-radius: 10px; }
  .chat:empty { display: none; }
  .time-break { display: flex; align-items: center; justify-content: center; gap: 10px;
    color: var(--chat-secondary); font-size: 12px; text-align: center; padding: 2px 0; }
  .time-break::before, .time-break::after { content: ''; height: 1px; width: 22px; background: var(--chat-line); }
  .message-row { display: flex; align-items: flex-start; min-width: 0; gap: 9px; }
  .message-row.inbound { flex-direction: row-reverse; }
  .message-column { min-width: 0; max-width: min(calc(100% - var(--avatar-size) - 9px), 42rem); display: grid; gap: 4px; }
  .inbound .message-column { justify-items: end; }
  .avatar { display: grid; place-items: center; flex: 0 0 var(--avatar-size); height: var(--avatar-size);
    border-radius: 7px; color: #fff; font-size: 13px; font-weight: 700; background: #405674; letter-spacing: .025em; }
  .avatar[data-color="1"] { background: #624a78; }
  .avatar[data-color="2"] { background: #7d4d42; }
  .avatar[data-color="3"] { background: #345e66; }
  .avatar[data-color="4"] { background: #586238; }
  .avatar[data-color="5"] { background: #725a39; }
  .inbound .avatar { background: var(--owner-symbol); }
  .bubble { --bubble: var(--bot-bubble); position: relative; width: fit-content; max-width: 100%;
    padding: 8px 11px; border-radius: 7px; background: var(--bubble); overflow-wrap: anywhere; }
  .bubble::before { content: ''; position: absolute; width: 7px; height: 7px; left: -3px; top: 11px;
    background: var(--bubble); border-radius: 1px; transform: rotate(45deg); }
  .inbound .bubble { --bubble: var(--owner-bubble); }
  .inbound .bubble::before { left: auto; right: -3px; }
  .message-meta, .actions { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .message-meta { font-size: 12px; overflow-wrap: anywhere; }
  .inbound .message-meta { justify-content: flex-end; }
  .chat .quiet, .chat time { color: var(--chat-secondary); font-size: .94em; }
  .chat .error { color: var(--chat-error); }
  .quiet { color: var(--orca-muted-foreground, GrayText); }
  .error { color: var(--orca-destructive, Firebrick); }
  pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; }
  pre.path { font: .88em/1.45 var(--orca-font-mono, monospace); user-select: text; }
  .actions { margin-top: 5px; }
  .quote { margin: 0; justify-self: stretch; padding: 6px 9px; background: var(--quote-bg);
    border-radius: 5px; color: var(--chat-secondary); border-inline-start: 2px solid var(--chat-line);
    overflow-wrap: anywhere; font-size: 12px; }
  .quote-label { font-weight: 600; margin-bottom: 2px; }
  .attachment { display: grid; gap: 5px; margin-top: 5px; border-radius: 6px; max-width: 100%; }
  .attachment:first-child { margin-top: 0; }
  .attachment-card { background: var(--attachment-bg); border: 1px solid var(--chat-line); padding: 7px; }
  .attachment-head { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 9px; }
  .type-icon { width: 34px; height: 38px; display: grid; place-items: center; flex-shrink: 0;
    border: 1px solid var(--chat-line); border-radius: 5px 9px 5px 5px; background: var(--bot-bubble);
    font-size: 9px; font-weight: 700; color: var(--chat-secondary); }
  .thumbnail { display: block; padding: 0; border: 0; width: fit-content; max-width: 100%; background: transparent; }
  .thumbnail img, .offline-image { display: block; width: auto; height: auto;
    max-width: min(340px, 100%); max-height: 250px; border-radius: 6px; }
  .save-note { margin: 8px 0; }
  nav { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 5px; align-items: center; margin-top: 12px; }
  dialog { padding: 10px; max-width: 96vw; max-height: 96vh; border: 1px solid var(--orca-border, GrayText);
    border-radius: 8px; background: var(--orca-popover, Canvas); color: var(--orca-popover-foreground, CanvasText); }
  dialog::backdrop { background: rgb(0 0 0 / 55%); }
  dialog img { display: block; width: min(90vw, 1200px); height: auto; max-height: 82vh; object-fit: contain; margin-top: 6px; }
  .archive { max-width: 980px; margin-inline: auto; }
  .offline-zoom { display: flex; gap: 4px; align-items: center; }
  .offline-zoom input { min-height: 0; }
  .archive .message-column:has(.offline-zoom input:checked) { width: 100%; }
  .archive .bubble:has(.offline-zoom input:checked) { width: 100%; }
  .offline-zoom:has(input:checked) + .offline-image { width: 100%; max-width: 100%; max-height: none; }
  @media (max-width: 460px) {
    form > label:last-of-type, .toolbar-actions { grid-column: 1 / -1; }
    .toolbar-actions { justify-content: flex-end; }
  }
  @media (min-width: 640px) {
    :root { --avatar-size: 40px; }
    form { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .toolbar-actions { align-items: end; }
  }
`

const form = node('form')
const monthInput = node('select')
const dayInput = node('select')
const botInput = node('input')
const keywordInput = node('input')
const modelInput = node('input')
botInput.placeholder = '全部 Bot'
modelInput.placeholder = '全部模型'
keywordInput.type = 'search'
const search = node('button', '查询')
search.type = 'submit'
const exportPage = button('导出当前页 HTML', () => void prepareExport())
const toolbarActions = node('div', undefined, 'toolbar-actions')
toolbarActions.append(search, exportPage)
form.append(label('月份', monthInput), label('日期', dayInput), label('Bot 名称', botInput),
  label('模型', modelInput), label('关键词', keywordInput), toolbarActions)
const controls = [monthInput, dayInput, botInput, modelInput, keywordInput, search]
const status = node('p', undefined, 'load-status')
status.setAttribute('role', 'status')
const messages = node('main', undefined, 'chat')
messages.id = 'messages'
messages.setAttribute('aria-label', '聊天消息')
const pageLabel = node('span')
const newer = button('较新一页', () => void loadPage(cursors.slice(0, -1)))
const older = button('较早一页', () => {
  if (page?.nextBefore != null) void loadPage([...cursors, page.nextBefore])
})
const navigation = node('nav')
navigation.setAttribute('aria-label', '聊天记录分页')
navigation.append(newer, pageLabel, older)

const dialog = node('dialog')
dialog.setAttribute('aria-label', '原图预览')
const enlarged = node('img')
dialog.append(button('关闭大图', () => dialog.close()), enlarged)
dialog.addEventListener('close', () => enlarged.removeAttribute('src'))
const exportDialog = node('dialog')
exportDialog.setAttribute('aria-label', '导出当前页 HTML')
const exportNote = node('p', undefined, 'save-note')
exportNote.setAttribute('role', 'status')
const saveExport = button('保存 HTML', () => void writeExport())
exportDialog.append(node('h2', '导出当前页'), exportNote, saveExport, button('取消', () => exportDialog.close()))
const title = node('header', undefined, 'title')
title.append(node('span', 'Orca', 'orca-wordmark'), node('h1', '微信聊天记录'))
document.head.append(node('style', styleText))
document.body.append(title, form, status, messages, navigation, dialog, exportDialog)

let page: HistoryPage | null = null
let cursors: number[] = []
let applied = ''
let busy = false
let renderAbort = new AbortController()
const imageUrls = new Set<string>()
let imageQueue: Promise<void> = Promise.resolve()
let previewBytes = 0
let exportAbort: AbortController | null = null
let exportFile: { name: string; data: string } | null = null

function clearImages() {
  renderAbort.abort()
  if (dialog.open) dialog.close()
  enlarged.removeAttribute('src')
  for (const url of imageUrls) URL.revokeObjectURL(url)
  imageUrls.clear()
  renderAbort = new AbortController()
  imageQueue = Promise.resolve()
  previewBytes = 0
}

function filters(): HistoryQuery {
  const query: HistoryQuery = {}
  if (monthInput.value) query.month = monthInput.value
  if (query.month && dayInput.value) query.day = `${query.month}-${dayInput.value}`
  if (botInput.value.trim()) query.botName = botInput.value.trim()
  if (modelInput.value.trim()) query.model = modelInput.value.trim()
  if (keywordInput.value.trim()) query.keyword = keywordInput.value.trim()
  return query
}

function updateNavigation() {
  const dirty = applied !== JSON.stringify(filters())
  navigation.hidden = cursors.length <= 1 && page?.nextBefore == null
  newer.disabled = busy || dirty || cursors.length <= 1
  older.disabled = busy || dirty || page?.nextBefore == null
  pageLabel.textContent = `第 ${cursors.length || 1} 页`
  exportPage.disabled = busy || dirty || !page?.entries.length
}

async function loadPage(previous: number[]) {
  if (busy) return
  const query = filters()
  const before = previous.at(-1)
  if (before !== undefined) query.before = before
  busy = true
  for (const field of controls) field.disabled = true
  updateNavigation()
  status.className = 'load-status'
  status.textContent = '正在读取聊天记录…'
  try {
    const next = await orca.plugin.request('weixin.history.page', query)
    page = next
    cursors = previous.length ? previous : [next.before]
    const months = [...new Set([...next.months, next.month])]
    setOptions(monthInput, months.map((month) => [month, month]), next.month)
    const [year, month] = next.month.split('-').map(Number)
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate()
    const dayOptions: Array<[string, string]> = [['', '整月']]
    for (let day = 1; day <= days; day++) dayOptions.push([String(day).padStart(2, '0'), `${day} 日`])
    setOptions(dayInput, dayOptions, query.day?.slice(-2) || '')
    applied = JSON.stringify(filters())
    clearImages()
    messages.replaceChildren(...chatRows(next.entries, liveMessage))
    status.textContent = next.entries.length ? '' : '没有符合条件的聊天记录'
  } catch (err) {
    status.className = 'load-status error'
    status.textContent = `读取聊天记录失败 · ${errorMessage(err)}`
  } finally {
    busy = false
    for (const field of controls) field.disabled = false
    updateNavigation()
  }
}

async function fetchImage(locator: HistoryAttachmentLocator, signal: AbortSignal, budget: number): Promise<Blob | null> {
  const parts: Uint8Array<ArrayBuffer>[] = []
  let mime: string | undefined
  let size = 0
  let offset = 0
  let consumed = 0
  do {
    if (signal.aborted) return null
    const chunk = await orca.plugin.request('weixin.history.attachment.image', { ...locator, offset }, { signal })
    if (signal.aborted) return null
    if (offset === 0) {
      mime = chunk.mime
      size = chunk.size
      if (!IMAGE_TYPES.has(mime) || !Number.isSafeInteger(size) || size <= 0 ||
          size > Math.min(8 * 1024 * 1024, budget)) {
        throw new Error('原图超出预览空间或图片类型不支持')
      }
    }
    const bytes = Uint8Array.from(atob(chunk.base64), (value) => value.charCodeAt(0))
    consumed += bytes.byteLength
    if (chunk.mime !== mime || chunk.size !== size || !bytes.length || consumed > size ||
        (chunk.nextOffset !== null && (chunk.nextOffset !== consumed || consumed >= size))) {
      throw new Error('原图数据已更改')
    }
    parts.push(bytes)
    offset = chunk.nextOffset ?? 0
  } while (offset)
  if (consumed !== size) throw new Error('原图数据不完整')
  if (signal.aborted) return null
  return new Blob(parts, { type: mime })
}

function attachmentFrame(attachment: HistoryAttachment) {
  const name = attachment.fileName || attachment.path?.split(/[\\/]/).at(-1) || '未提供文件名'
  const ext = /\.([a-z0-9]{1,10})$/i.exec(name)?.[1]?.toLowerCase() || ''
  let kind = '文件'
  if (attachment.kind === 'image' || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'].includes(ext)) kind = '图片'
  else if (attachment.kind === 'video' || ['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi'].includes(ext)) kind = '视频'
  else if (['mp3', 'wav', 'm4a', 'aac', 'ogg', 'opus', 'flac', 'amr', 'wma', 'silk'].includes(ext)) kind = '音频'

  const card = node('section', undefined, kind === '图片' ? 'attachment' : 'attachment attachment-card')
  const size = attachment.size == null ? '大小未知' : `${attachment.size.toLocaleString('zh-CN')} 字节`
  const head = node('div', undefined, 'attachment-head')
  const info = node('div')
  info.append(node('strong', name), node('div', `${kind} · ${size}`, 'quiet'))
  head.append(info)
  if (kind !== '图片') {
    const icon = node('span', ext ? ext.toUpperCase().slice(0, 4) : kind, 'type-icon')
    icon.setAttribute('aria-hidden', 'true')
    head.append(icon)
  }
  card.append(head)
  if (attachment.availability === 'missing') card.append(node('div', '文件已不存在/已移除', 'error'))
  if (attachment.availability === 'unavailable') card.append(node('div', '文件已更换或无法访问', 'error'))
  if (attachment.availability === 'remote') card.append(node('div', '网络位置', 'quiet'))
  if (attachment.error) card.append(node('div', attachment.error, 'error'))
  const note = node('div', attachment.previewError || '', 'quiet attachment-note')
  card.append(note)
  return { card, name, note }
}

function liveAttachment(entry: HistoryPreview, attachment: HistoryAttachment, index: number) {
  const { card, name, note } = attachmentFrame(attachment)
  const locator = { ...entry.position, index }
  if (attachment.canPreview) {
    const signal = renderAbort.signal
    note.textContent = '正在读取原图…'
    imageQueue = imageQueue.then(async () => {
      try {
        const imageData = await fetchImage(locator, signal, PAGE_IMAGE_BYTES - previewBytes)
        if (!imageData || signal.aborted) return
        const url = URL.createObjectURL(imageData)
        previewBytes += imageData.size
        imageUrls.add(url)
        const image = node('img')
        image.alt = name
        const thumbnail = button('', () => {
          enlarged.alt = name
          enlarged.src = url
          dialog.showModal()
        })
        thumbnail.className = 'thumbnail'
        thumbnail.setAttribute('aria-label', `查看大图 · ${name}`)
        image.addEventListener('error', () => {
          if (signal.aborted) return
          thumbnail.remove()
          URL.revokeObjectURL(url)
          imageUrls.delete(url)
          previewBytes -= imageData.size
          note.textContent = '原图无法解码'
        }, { once: true })
        image.src = url
        thumbnail.append(image)
        card.prepend(thumbnail)
        note.textContent = ''
      } catch (err) {
        if (!signal.aborted) note.textContent = errorMessage(err)
      }
    })
  }
  if (attachment.path) {
    if (attachment.availability) {
      const copyStatus = node('span', '', 'quiet')
      copyStatus.setAttribute('role', 'status')
      const copy = button('复制路径', () => {
        copy.disabled = true
        void orca.plugin.request('weixin.history.attachment.copy', locator).then(() => {
          copyStatus.textContent = '已复制路径'
        }).catch(() => {
          copyStatus.textContent = '无法写入剪贴板，请手动复制下方路径'
        }).finally(() => {
          copy.disabled = false
        })
      })
      const actions = node('div', undefined, 'actions')
      actions.append(copy, copyStatus)
      card.append(actions)
    }
    card.append(node('pre', attachment.path, 'path'))
  }
  return card
}

function avatar(entry: HistoryPreview) {
  const name = entry.botName.trim()
  const letters = name.match(/[\p{L}\p{N}]/gu) || ['B']
  const wordmark = /\p{Script=Han}/u.test(letters[0]) ? letters[0] : letters.slice(0, 2).join('').toUpperCase()
  const element = node('span', entry.direction === 'inbound' ? '主' : wordmark, 'avatar')
  const color = Array.from(name.toLowerCase()).reduce((hash, letter) =>
    (Math.imul(hash, 31) + letter.codePointAt(0)!) >>> 0, 0) % 6
  element.dataset.color = String(color)
  element.setAttribute('aria-hidden', 'true')
  return element
}

function messageTime(timestamp: number, text: string): HTMLTimeElement {
  const time = node('time', text)
  time.dateTime = new Date(timestamp).toISOString()
  time.title = DATE.format(timestamp)
  time.setAttribute('aria-label', time.title)
  return time
}

function chatRows(entries: HistoryPreview[], render: (entry: HistoryPreview) => HTMLElement): HTMLElement[] {
  const rows: HTMLElement[] = []
  let last: number | undefined
  for (const entry of [...entries].sort((a, b) => a.timestamp - b.timestamp)) {
    const day = DAY.format(entry.timestamp)
    const changedDay = last === undefined || day !== DAY.format(last)
    const showTime = last === undefined || entry.timestamp - last > TIME_BREAK_MS
    if (showTime || changedDay) {
      const divider = node('div', undefined, 'time-break')
      if (showTime) {
        const text = changedDay ? `${day} · ${MINUTE.format(entry.timestamp)}` : MINUTE.format(entry.timestamp)
        divider.append(messageTime(entry.timestamp, text))
      } else {
        divider.append(node('span', day))
      }
      rows.push(divider)
    }
    rows.push(render(entry))
    last = entry.timestamp
  }
  return rows
}

function messageRow(entry: HistoryPreview, body: HTMLElement[], quote: HTMLElement[]): HTMLElement {
  const inbound = entry.direction === 'inbound'
  const row = node('article', undefined, inbound ? 'message-row inbound' : 'message-row outbound')
  const column = node('div', undefined, 'message-column')
  const meta = node('header', undefined, 'message-meta')
  const time = messageTime(entry.timestamp, MINUTE.format(entry.timestamp))
  meta.append(node('strong', inbound ? `主人 → ${entry.botName}` : entry.botName), time)
  if (!inbound) {
    const details = [entry.model || entry.agent, entry.effort, entry.latencyMs == null ? undefined :
      `${(entry.latencyMs / 1_000).toLocaleString('zh-CN', { maximumFractionDigits: 2 })} 秒`].filter(Boolean)
    if (details.length) meta.append(node('span', details.join(' · '), 'quiet'))
  }
  meta.append(node('span', entry.status === 'ok' ? '成功' : '失败', entry.status === 'error' ? 'error' : 'quiet'))
  column.append(meta)
  if (body.length || entry.error) {
    const bubble = node('div', undefined, 'bubble')
    bubble.append(...body)
    if (entry.error) bubble.append(node('div', entry.error, 'error'))
    column.append(bubble)
  }
  if (quote.length) {
    const block = node('blockquote', undefined, 'quote')
    block.append(node('div', '引用', 'quote-label'), ...quote)
    column.append(block)
  }
  row.append(avatar(entry), column)
  return row
}

function expandableText(entry: HistoryPreview, part: 'body' | 'quote'): HTMLElement[] {
  const original = part === 'body' ? entry.text : entry.quote || ''
  if (!original) return []
  const body = node('pre', original)
  const hasMore = part === 'body' ? entry.hasMoreText : entry.hasMoreQuote
  if (!hasMore) return [body]

  const actions = node('div', undefined, 'actions')
  const name = part === 'body' ? '正文' : '引用'
  const signal = renderAbort.signal
  const expand = button(`展开${name}`, () => void showText([0]))
  actions.append(expand)
  async function showText(offsets: number[]) {
    actions.querySelectorAll('button').forEach((control) => { control.disabled = true })
    try {
      const chunk = await orca.plugin.request('weixin.history.text', {
        ...entry.position, offset: offsets.at(-1) ?? 0, part
      }, { signal })
      if (signal.aborted) return
      body.textContent = chunk.text
      const previous = button('上一段', () => void showText(offsets.slice(0, -1)))
      previous.disabled = offsets.length <= 1
      const more = button('下一段', () => {
        if (chunk.nextOffset !== null) void showText([...offsets, chunk.nextOffset])
      })
      more.disabled = chunk.nextOffset === null
      actions.replaceChildren(button(`收起${name}`, () => {
        body.textContent = original
        expand.disabled = false
        actions.replaceChildren(expand)
      }), previous, more)
    } catch (err) {
      if (signal.aborted) return
      actions.replaceChildren(expand, node('span', errorMessage(err), 'error'))
      expand.disabled = false
    }
  }
  return [body, actions]
}

function liveMessage(entry: HistoryPreview): HTMLElement {
  return messageRow(entry, [
    ...expandableText(entry, 'body'),
    ...entry.attachments.map((attachment, index) => liveAttachment(entry, attachment, index))
  ], expandableText(entry, 'quote'))
}

type ExportBudget = { text: number; images: number; embedded: number; skippedImages: number; partialText: number }

function clipExportText(value: string, limit: number): string {
  if (value.length <= limit) return value
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
}

async function exportText(entry: HistoryPreview, part: 'body' | 'quote', budget: ExportBudget, signal: AbortSignal) {
  const preview = part === 'body' ? entry.text : entry.quote || ''
  const hasMore = part === 'body' ? entry.hasMoreText : entry.hasMoreQuote
  const limit = Math.min(budget.text, EXPORT_FIELD_CHARS)
  let text = clipExportText(preview, limit)
  let partial = preview.length > limit || Boolean(hasMore)
  let unavailable = false
  if (hasMore && limit > 0) {
    const parts: string[] = []
    try {
      let used = 0
      let offset = 0
      while (!signal.aborted) {
        const result = await orca.plugin.request('weixin.history.text', { ...entry.position, part, offset }, { signal })
        const slice = clipExportText(result.text, limit - used)
        parts.push(slice)
        used += slice.length
        partial = slice.length < result.text.length || result.nextOffset !== null
        if (partial && (used >= limit || slice.length < result.text.length)) break
        if (result.nextOffset === null) break
        if (result.nextOffset <= offset) throw new Error('文本分段无效')
        offset = result.nextOffset
      }
    } catch {
      partial = true
      unavailable = true
    }
    if (parts.length && !signal.aborted) text = parts.join('')
  }
  budget.text -= text.length
  if (!partial) return text
  budget.partialText += 1
  return [text, unavailable ? '未能读取完整内容，请在 Orca 中查看。' : '达到导出文本上限，请在 Orca 中查看其余内容。']
    .filter(Boolean).join('\n\n')
}

function imageDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('无法内嵌原图'))
    reader.onerror = () => reject(new Error('无法内嵌原图'))
    reader.readAsDataURL(blob)
  })
}

async function offlineAttachment(
  entry: HistoryPreview, attachment: HistoryAttachment, index: number, budget: ExportBudget, signal: AbortSignal
) {
  const { card, name, note } = attachmentFrame(attachment)
  if (attachment.canPreview) {
    if (budget.images <= 0 || (attachment.size !== undefined && attachment.size > budget.images)) {
      note.textContent = '原图未嵌入，已达到导出图片上限'
      budget.skippedImages += 1
    } else {
      try {
        const imageData = await fetchImage({ ...entry.position, index }, signal, budget.images)
        if (imageData && !signal.aborted) {
          const image = node('img', undefined, 'offline-image')
          image.alt = name
          image.src = await imageDataUrl(imageData)
          const zoom = node('input')
          zoom.type = 'checkbox'
          const zoomLabel = label('放大原图', zoom)
          zoomLabel.className = 'offline-zoom'
          card.prepend(zoomLabel, image)
          budget.images -= imageData.size
          budget.embedded += 1
        }
      } catch {
        note.textContent = '原图未嵌入，请通过附件路径查看'
        budget.skippedImages += 1
      }
    }
  }
  if (attachment.path) card.append(node('pre', attachment.path, 'path'))
  return card
}

async function prepareExport() {
  if (!page?.entries.length || busy || applied !== JSON.stringify(filters())) return
  const current = page
  const pageNumber = cursors.length || 1
  const criteria = filters()
  const controller = new AbortController()
  const { signal } = controller
  exportAbort = controller
  exportFile = null
  saveExport.disabled = true
  exportNote.textContent = `正在准备当前第 ${pageNumber} 页的 ${current.entries.length} 条记录…`
  exportDialog.showModal()
  if (!orca.files?.saveAs) {
    exportNote.textContent = '当前 Orca 面板未提供文件保存接口。'
    return
  }

  const budget: ExportBudget = {
    text: EXPORT_TEXT_CHARS, images: EXPORT_IMAGE_BYTES, embedded: 0, skippedImages: 0, partialText: 0
  }
  try {
    const rendered = new Map<string, HTMLElement>()
    for (const entry of current.entries) {
      const text = await exportText(entry, 'body', budget, signal)
      const quote = await exportText(entry, 'quote', budget, signal)
      const body: HTMLElement[] = text ? [node('pre', text)] : []
      for (const [index, attachment] of entry.attachments.entries()) {
        if (signal.aborted) return
        body.push(await offlineAttachment(entry, attachment, index, budget, signal))
      }
      if (signal.aborted) return
      rendered.set(entry.id, messageRow(entry, body, quote ? [node('pre', quote)] : []))
    }

    const archive = document.implementation.createHTMLDocument('Orca 微信聊天记录')
    archive.documentElement.lang = 'zh-CN'
    archive.documentElement.className = document.documentElement.classList.contains('dark') ? 'dark' : 'light'
    const charset = node('meta')
    charset.setAttribute('charset', 'utf-8')
    const viewport = node('meta')
    viewport.name = 'viewport'
    viewport.content = 'width=device-width, initial-scale=1'
    const policy = node('meta')
    policy.httpEquiv = 'Content-Security-Policy'
    policy.content = "default-src 'none'; style-src 'unsafe-inline'; img-src data:"
    archive.head.prepend(charset, viewport, policy, node('style', styleText))
    archive.body.className = 'archive'
    archive.body.append(title.cloneNode(true))
    const scope = `${criteria.day || current.month} · 当前第 ${pageNumber} 页 · ${current.entries.length} 条记录`
    const filterNote = [
      criteria.botName && `Bot ${criteria.botName}`, criteria.model && `模型 ${criteria.model}`,
      criteria.keyword && `关键词 ${criteria.keyword}`
    ].filter(Boolean).join(' · ')
    const result = [
      `内嵌原图 ${budget.embedded} 张`,
      budget.skippedImages > 0 && `未内嵌 ${budget.skippedImages} 张，可查看原路径`,
      budget.partialText > 0 && `${budget.partialText} 段文本未完整导出`
    ].filter(Boolean).join(' · ')
    archive.body.append(node('p', scope, 'quiet'))
    if (filterNote) archive.body.append(node('p', filterNote, 'quiet'))
    archive.body.append(node('p', result, 'quiet'))
    const transcript = node('main', undefined, 'chat')
    transcript.setAttribute('aria-label', '聊天消息')
    transcript.append(...chatRows(current.entries, (entry) => rendered.get(entry.id)!))
    archive.body.append(transcript)
    const data = '<!doctype html>\n' + archive.documentElement.outerHTML
    if (new TextEncoder().encode(data).byteLength > EXPORT_FILE_BYTES) {
      throw new Error('导出文件超过 16 MiB，请缩小筛选范围后重试。')
    }
    if (signal.aborted) return
    exportFile = { name: `Orca-微信聊天记录-${criteria.day || current.month}-第${pageNumber}页.html`, data }
    exportNote.textContent = `${scope}。 ${result}。`
    saveExport.disabled = false
  } catch (err) {
    if (!signal.aborted) exportNote.textContent = errorMessage(err)
  }
}

async function writeExport() {
  if (!exportFile || !orca.files?.saveAs) return
  const signal = exportAbort?.signal
  saveExport.disabled = true
  try {
    const result = await orca.files.saveAs({
      suggestedName: exportFile.name, mimeType: 'text/html', data: exportFile.data
    })
    if (signal?.aborted) return
    if (result.status === 'saved') {
      exportDialog.close()
      status.textContent = '已保存当前页 HTML'
    }
  } catch (err) {
    if (!signal?.aborted) exportNote.textContent = `保存失败 · ${errorMessage(err)}`
  } finally {
    if (!signal?.aborted && exportFile) saveExport.disabled = false
  }
}

exportDialog.addEventListener('close', () => {
  if (exportDialog.open) return
  exportAbort?.abort()
  exportAbort = null
  exportFile = null
})

form.addEventListener('submit', (event) => {
  event.preventDefault()
  void loadPage([])
})
monthInput.addEventListener('change', () => {
  dayInput.value = ''
  void loadPage([])
})
dayInput.addEventListener('change', () => void loadPage([]))
form.addEventListener('input', updateNavigation)
window.addEventListener('pagehide', () => {
  clearImages()
  exportAbort?.abort()
  exportFile = null
})
void loadPage([])
