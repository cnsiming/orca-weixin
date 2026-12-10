import type { HistoryAttachment, HistoryAttachmentLocator, HistoryPage, HistoryPreview, HistoryQuery } from './protocol'

const DATE = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'short', timeStyle: 'medium', timeZone: 'Asia/Shanghai'
})
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp'])
const PAGE_IMAGE_BYTES = 24 * 1024 * 1024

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

function attachmentLabel(attachment: HistoryAttachment, name: string): string {
  const ext = /\.([a-z0-9]{1,10})$/i.exec(name)?.[1]?.toLowerCase() || ''
  let kind = '文件'
  if (attachment.kind === 'image' || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'].includes(ext)) kind = '图片'
  else if (attachment.kind === 'video' || ['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi'].includes(ext)) kind = '视频'
  else if (['mp3', 'wav', 'm4a', 'aac', 'ogg', 'opus', 'flac', 'amr', 'wma', 'silk'].includes(ext)) kind = '音频'
  const size = attachment.size == null ? '大小未知' : `${attachment.size.toLocaleString('zh-CN')} 字节`
  return [kind, ext.toUpperCase(), size].filter(Boolean).join(' · ')
}

const styles = node('style', `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; padding: 12px; background: var(--orca-background, Canvas);
    color: var(--orca-foreground, CanvasText); font: 13px/1.45 var(--orca-font-sans, system-ui); }
  h1 { font-size: 1.35rem; margin: 0 0 12px; } button, input, select { font: inherit; }
  button, input, select { border: 1px solid var(--orca-input, GrayText); border-radius: 5px;
    background: var(--orca-background, Canvas); color: inherit; padding: 4px 7px; min-width: 0; }
  button { cursor: pointer; } button:disabled { cursor: default; opacity: .55; }
  button:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid var(--orca-ring, Highlight); }
  form { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px; margin-bottom: 12px; }
  label { display: grid; gap: 3px; } form button { justify-self: start; }
  #messages { display: grid; gap: 10px; }
  .bubble { min-width: 0; width: fit-content; max-width: 92%; padding: 8px; border-radius: 8px;
    background: var(--orca-muted, ButtonFace); justify-self: start; overflow-wrap: anywhere; }
  .inbound { justify-self: end; background: var(--orca-accent, ButtonFace); color: var(--orca-accent-foreground, CanvasText); }
  .message-meta, .actions { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .quiet, time { font-size: .9em; color: var(--orca-muted-foreground, GrayText); }
  .error { color: var(--orca-destructive, Firebrick); }
  pre { margin: 5px 0; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; }
  pre.path { font: .88em/1.45 var(--orca-font-mono, monospace); user-select: text; }
  .attachment { margin-top: 6px; padding: 6px; border: 1px solid var(--orca-border, GrayText);
    border-radius: 5px; background: var(--orca-card, Canvas); color: var(--orca-card-foreground, CanvasText); }
  .thumbnail { display: block; margin: 5px 0; padding: 0; border: 0; width: fit-content; max-width: 100%; background: transparent; }
  .thumbnail img { display: block; width: auto; height: auto; max-width: min(240px, 100%); max-height: 180px; border-radius: 4px; }
  nav { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 5px; align-items: center; margin-top: 12px; }
  dialog { padding: 10px; max-width: 96vw; max-height: 96vh; border: 1px solid var(--orca-border, GrayText);
    border-radius: 8px; background: var(--orca-popover, Canvas); color: var(--orca-popover-foreground, CanvasText); }
  dialog::backdrop { background: rgb(0 0 0 / 55%); }
  dialog img { display: block; width: min(90vw, 1200px); height: auto; max-height: 82vh; object-fit: contain; margin-top: 6px; }
`)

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
form.append(label('月份', monthInput), label('日期', dayInput), label('Bot 名称', botInput),
  label('模型', modelInput), label('关键词', keywordInput), search)
const controls = [monthInput, dayInput, botInput, modelInput, keywordInput, search]
const status = node('p')
status.setAttribute('role', 'status')
const messages = node('main')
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
document.head.append(styles)
document.body.append(node('h1', '微信聊天记录'), form, status, messages, navigation, dialog)

let page: HistoryPage | null = null
let cursors: number[] = []
let applied = ''
let busy = false
let renderAbort = new AbortController()
const imageUrls = new Set<string>()
let imageQueue: Promise<void> = Promise.resolve()
let previewBytes = 0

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
}

async function loadPage(previous: number[]) {
  if (busy) return
  const query = filters()
  const before = previous.at(-1)
  if (before !== undefined) query.before = before
  busy = true
  for (const field of controls) field.disabled = true
  updateNavigation()
  status.className = ''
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
    messages.replaceChildren(...[...next.entries].sort((a, b) => a.timestamp - b.timestamp).map(messageBubble))
    status.textContent = next.entries.length ? '' : '没有符合条件的聊天记录'
  } catch (err) {
    status.className = 'error'
    status.textContent = `读取聊天记录失败 · ${errorMessage(err)}`
  } finally {
    busy = false
    for (const field of controls) field.disabled = false
    updateNavigation()
  }
}

async function loadImage(locator: HistoryAttachmentLocator, signal: AbortSignal): Promise<string | null> {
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
          size > Math.min(8 * 1024 * 1024, PAGE_IMAGE_BYTES - previewBytes)) {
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
  const url = URL.createObjectURL(new Blob(parts, { type: mime }))
  previewBytes += size
  imageUrls.add(url)
  return url
}

function attachmentCard(entry: HistoryPreview, attachment: HistoryAttachment, index: number) {
  const card = node('section', undefined, 'attachment')
  const name = attachment.fileName || attachment.path?.split(/[\\/]/).at(-1) || '未提供文件名'
  const locator = { ...entry.position, index }
  const message = node('p', attachment.previewError || '', 'quiet')
  card.append(node('strong', name), node('div', attachmentLabel(attachment, name), 'quiet'))
  if (attachment.canPreview) {
    const signal = renderAbort.signal
    message.textContent = '正在读取原图…'
    imageQueue = imageQueue.then(async () => {
      try {
        const url = await loadImage(locator, signal)
        if (!url || signal.aborted) return
        const image = node('img')
        image.alt = name
        image.addEventListener('error', () => {
          if (signal.aborted) return
          thumbnail.remove()
          URL.revokeObjectURL(url)
          imageUrls.delete(url)
          message.textContent = '原图无法解码'
        }, { once: true })
        image.src = url
        const thumbnail = button('', () => {
          enlarged.alt = name
          enlarged.src = url
          dialog.showModal()
        })
        thumbnail.className = 'thumbnail'
        thumbnail.setAttribute('aria-label', `查看大图 · ${name}`)
        thumbnail.append(image)
        message.before(thumbnail)
        message.textContent = ''
      } catch (err) {
        if (!signal.aborted) message.textContent = errorMessage(err)
      }
    })
  }
  if (attachment.availability === 'missing') card.append(node('div', '文件已不存在/已移除', 'error'))
  if (attachment.availability === 'unavailable') card.append(node('div', '文件已更换或无法访问', 'error'))
  if (attachment.availability === 'remote') card.append(node('div', '网络路径，仅供复制', 'quiet'))
  if (attachment.error) card.append(node('div', attachment.error, 'error'))
  card.append(message)
  if (attachment.path) {
    const copyStatus = node('span', '', 'quiet')
    copyStatus.setAttribute('role', 'status')
    if (attachment.availability) {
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
      card.append(copy, copyStatus)
    }
    card.append(node('pre', attachment.path, 'path'))
  }
  return card
}

function messageBubble(entry: HistoryPreview) {
  const inbound = entry.direction === 'inbound'
  const bubble = node('article', undefined, inbound ? 'bubble inbound' : 'bubble outbound')
  const meta = node('header', undefined, 'message-meta')
  const time = node('time', DATE.format(entry.timestamp))
  time.dateTime = new Date(entry.timestamp).toISOString()
  meta.append(node('strong', inbound ? `主人 → ${entry.botName}` : entry.botName), time,
    node('span', entry.status === 'ok' ? '成功' : '失败', entry.status === 'error' ? 'error' : 'quiet'))
  if (!inbound) {
    const details = [entry.model || entry.agent, entry.effort, entry.latencyMs == null ? undefined :
      `${(entry.latencyMs / 1_000).toLocaleString('zh-CN', { maximumFractionDigits: 2 })} 秒`].filter(Boolean)
    if (details.length) meta.append(node('span', details.join(' · '), 'quiet'))
  }
  const body = node('pre', entry.text)
  bubble.append(meta, body)
  if (entry.hasMoreText) {
    const actions = node('div', undefined, 'actions')
    let offsets = [0]
    const signal = renderAbort.signal
    const expand = button('展开正文', () => void showText([0]))
    actions.append(expand)
    bubble.append(actions)
    async function showText(next: number[]) {
      actions.querySelectorAll('button').forEach((control) => { control.disabled = true })
      try {
        const chunk = await orca.plugin.request('weixin.history.text', {
          ...entry.position, offset: next.at(-1) ?? 0
        }, { signal })
        if (signal.aborted) return
        body.textContent = chunk.text
        offsets = next
        const previous = button('上一段', () => void showText(offsets.slice(0, -1)))
        previous.disabled = offsets.length <= 1
        const more = button('下一段', () => {
          if (chunk.nextOffset !== null) void showText([...offsets, chunk.nextOffset])
        })
        more.disabled = chunk.nextOffset === null
        actions.replaceChildren(button('收起正文', () => {
          body.textContent = entry.text
          expand.disabled = false
          actions.replaceChildren(expand)
        }), previous, more)
      } catch (err) {
        if (!signal.aborted) actions.replaceChildren(expand, node('span', errorMessage(err), 'error'))
        expand.disabled = false
      }
    }
  }
  entry.attachments.forEach((attachment, index) => bubble.append(attachmentCard(entry, attachment, index)))
  if (entry.error) bubble.append(node('div', entry.error, 'error'))
  return bubble
}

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
window.addEventListener('pagehide', clearImages)
void loadPage([])
