import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  CodeView,
  EmptyState,
  Heading,
  Image,
  Input,
  plugin,
  read,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Text
} from 'orca'
import type { HistoryAttachment, HistoryPage, HistoryPreview, HistoryQuery, HistoryText } from './protocol'

const initialFilters = { month: '', day: '', botName: '', keyword: '' }
const filtersAtom = atom(initialFilters)
const appliedFiltersAtom = atom(initialFilters)
const pageAtom = atom<HistoryPage | null>(null)
const cursorsAtom = atom<number[]>([])
const busyAtom = atom(false)
const errorAtom = atom('')
const detailAtom = atom<{ id: string; chunk: HistoryText; offsets: number[] } | null>(null)
const zoomedAtom = atom('')
const copiedAtom = atom<{ key: string; error: string } | null>(null)

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'short', timeStyle: 'medium', timeZone: 'Asia/Shanghai'
})

async function loadPage(cursors: number[], filters = read(filtersAtom)): Promise<void> {
  set(busyAtom, true)
  set(errorAtom, '')
  try {
    const query: HistoryQuery = {}
    if (filters.month) query.month = filters.month
    if (filters.day) query.day = `${filters.month}-${filters.day}`
    if (filters.botName) query.botName = filters.botName
    if (filters.keyword) query.keyword = filters.keyword
    if (cursors.length) query.before = cursors.at(-1)
    const page = await plugin.request('weixin.history.page', query)
    set(pageAtom, page)
    const applied = { ...filters, month: page.month }
    set(filtersAtom, applied)
    set(appliedFiltersAtom, applied)
    set(cursorsAtom, cursors.length ? cursors : [page.before])
    set(detailAtom, null)
    set(zoomedAtom, '')
    set(copiedAtom, null)
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAtom, false)
  }
}

function pathName(value?: string): string | undefined {
  return value?.split(/[\\/]/).at(-1)
}

function attachmentType(attachment: HistoryAttachment, name: string): string {
  const ext = /\.([a-z0-9]{1,10})$/i.exec(name)?.[1]?.toLowerCase()
  let kind = '文件'
  if (attachment.kind === 'image' || (ext && ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'].includes(ext))) kind = '图片'
  else if (attachment.kind === 'video' || (ext && ['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi'].includes(ext))) kind = '视频'
  else if (ext && ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'opus', 'flac', 'amr', 'wma', 'silk'].includes(ext)) kind = '音频'
  return ext ? `${kind} · ${ext.toUpperCase()}` : kind
}

function AttachmentCard({ entry, index, attachment }: {
  entry: HistoryPreview; index: number; attachment: HistoryAttachment
}) {
  const key = `${entry.id}:${index}`
  const zoomed = read(zoomedAtom) === key
  const copied = read(copiedAtom)
  const name = attachment.fileName || pathName(attachment.path) || '未提供文件名'
  const size = attachment.size == null ? '大小未知' : `${attachment.size.toLocaleString('zh-CN')} 字节`
  const copyPath = async () => {
    try {
      await plugin.request('weixin.history.attachment.copy', { ...entry.position, index })
      set(copiedAtom, { key, error: '' })
    } catch {
      set(copiedAtom, { key, error: '无法写入剪贴板，请手动复制下方路径' })
    }
  }
  return (
    <Box direction="column" gap="xs" padding="xs" border radius="sm" background="card">
      <Text size="xs" weight="semibold">{name}</Text>
      <Text size="xs" muted>{`${attachmentType(attachment, name)} · ${size}`}</Text>
      {attachment.previewPath && (
        <Stack gap="xs">
          <Image src={attachment.previewPath} alt={name.slice(0, 1_000)} size={zoomed ? 'full' : 'md'} fit="contain" />
          <Button size="xs" variant="ghost" onPress={() => set(zoomedAtom, zoomed ? '' : key)}>
            {zoomed ? '收起大图' : '查看大图'}
          </Button>
        </Stack>
      )}
      {attachment.availability === 'missing' && <Text size="xs" tone="warning">文件已不存在/已移除</Text>}
      {attachment.availability === 'unavailable' && <Text size="xs" tone="warning">文件已更换或无法访问</Text>}
      {attachment.previewError && <Text size="xs" muted>{attachment.previewError}</Text>}
      {attachment.error && <Text size="xs" tone="danger">{attachment.error}</Text>}
      {attachment.path && (
        <Stack gap="xs">
          {attachment.availability && (
            <Button size="xs" variant="ghost" icon="copy" onPress={copyPath}>复制路径</Button>
          )}
          {copied?.key === key && (
            <Text size="xs" tone={copied.error ? 'warning' : 'success'}>{copied.error || '已复制路径'}</Text>
          )}
          <CodeView label="附件路径" code={attachment.path} wrap />
        </Stack>
      )}
    </Box>
  )
}

export function openHistory(): Promise<void> {
  return loadPage([])
}

async function loadText(entry: HistoryPreview, offsets: number[]): Promise<void> {
  set(busyAtom, true)
  set(errorAtom, '')
  try {
    const chunk = await plugin.request('weixin.history.text', {
      ...entry.position, offset: offsets.at(-1) ?? 0
    })
    set(detailAtom, { id: entry.id, chunk, offsets })
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAtom, false)
  }
}

export function HistoryPanel({ onClose }: { onClose: () => void }) {
  const filters = read(filtersAtom)
  const appliedFilters = read(appliedFiltersAtom)
  const page = read(pageAtom)
  const cursors = read(cursorsAtom)
  const busy = read(busyAtom)
  const error = read(errorAtom)
  const detail = read(detailAtom)
  const zoomed = read(zoomedAtom)
  const months = [...new Set([...(page?.months ?? []), filters.month].filter(Boolean))]
  const [year, month] = filters.month.split('-').map(Number)
  const days = filters.month ? new Date(Date.UTC(year, month, 0)).getUTCDate() : 0

  return (
    <Stack gap="md">
      <Row justify="between" align="center" wrap>
        <Heading level={2}>聊天记录</Heading>
        <Button variant="ghost" size="sm" onPress={onClose}>返回桥接设置</Button>
      </Row>
      <Box direction="column" gap="sm">
        <Select label="月份" value={filters.month || 'latest'} disabled={busy || months.length === 0}
          options={months.length ? months.map((value) => ({ value, label: value })) :
            [{ value: 'latest', label: '最近月份' }]}
          onChange={(value) => loadPage([], { ...filters, month: value, day: '' })} />
        <Select label="日期" value={filters.day || 'all'} disabled={busy || !days}
          options={[
            { value: 'all', label: '整月' },
            ...Array.from({ length: days }, (_, i) => {
              const value = String(i + 1).padStart(2, '0')
              return { value, label: `${i + 1} 日` }
            })
          ]}
          onChange={(value) => loadPage([], { ...filters, day: value === 'all' ? '' : value })} />
        <Input label="Bot 名称" value={filters.botName} disabled={busy} placeholder="全部 Bot"
          onChange={(botName) => set(filtersAtom, { ...read(filtersAtom), botName })}
          onSubmit={() => loadPage([])} />
        <Input label="关键词" type="search" value={filters.keyword} disabled={busy}
          onChange={(keyword) => set(filtersAtom, { ...read(filtersAtom), keyword })}
          onSubmit={() => loadPage([])} />
        <Row gap="sm" align="center">
          <Button size="sm" icon="search" disabled={busy} onPress={() => loadPage([])}>查询</Button>
          {busy && <Spinner label="正在读取聊天记录" />}
        </Row>
      </Box>
      {error && <Callout tone="danger" title="读取聊天记录失败"><Text>{error}</Text></Callout>}
      {page && !page.entries.length && (
        <EmptyState icon="file-text" title="没有符合条件的聊天记录" />
      )}
      {page && [...page.entries].sort((a, b) => a.timestamp - b.timestamp).map((entry) => {
        const inbound = entry.direction === 'inbound'
        const selected = detail?.id === entry.id ? detail : null
        const nextOffset = selected?.chunk.nextOffset
        const expandedImage = zoomed.startsWith(`${entry.id}:`)
        return (
          <Row key={entry.id} justify={inbound ? 'end' : 'start'}>
            <Box direction="column" width={expandedImage ? '100%' : '85%'} padding="sm" gap="xs" radius="md"
              background={inbound ? 'accent' : 'muted'}>
              <Row gap="xs" align="center" wrap>
                <Text size="xs" weight="semibold">{inbound ? `主人 → ${entry.botName}` : entry.botName}</Text>
                <Text size="xs" muted>{timeFormat.format(entry.timestamp)}</Text>
                <Badge tone={entry.status === 'ok' ? 'success' : 'danger'}>
                  {entry.status === 'ok' ? '成功' : '失败'}
                </Badge>
              </Row>
              {(selected?.chunk.text || entry.text) && (
                <CodeView label="消息正文" code={selected?.chunk.text ?? entry.text}
                  wrap maxHeight={selected ? 'lg' : 'sm'} />
              )}
              {selected ? (
                <Row gap="xs" wrap>
                  <Button size="xs" variant="ghost" onPress={() => set(detailAtom, null)}>收起正文</Button>
                  <Button size="xs" variant="ghost" disabled={busy || selected.offsets.length === 0}
                    onPress={() => loadText(entry, selected.offsets.slice(0, -1))}>上一段</Button>
                  <Button size="xs" variant="ghost" disabled={busy || nextOffset == null}
                    onPress={() => nextOffset != null && loadText(entry, [...selected.offsets, nextOffset])}>
                    下一段
                  </Button>
                </Row>
              ) : entry.hasMoreText && (
                <Button size="xs" variant="ghost" disabled={busy} onPress={() => loadText(entry, [])}>展开正文</Button>
              )}
              {entry.attachments.map((attachment, index) => (
                <AttachmentCard key={index} entry={entry} index={index} attachment={attachment} />
              ))}
              {entry.error && <Text size="xs" tone="danger">{entry.error}</Text>}
            </Box>
          </Row>
        )
      })}
      {page && (cursors.length > 1 || page.nextBefore !== null) && (
        <Row justify="between" align="center" wrap>
          <Button size="sm" variant="ghost" disabled={busy || cursors.length <= 1 || filters !== appliedFilters}
            onPress={() => loadPage(cursors.slice(0, -1))}>较新一页</Button>
          <Text size="xs" muted>{`第 ${cursors.length} 页`}</Text>
          <Button size="sm" variant="ghost" disabled={busy || page.nextBefore === null || filters !== appliedFilters}
            onPress={() => page.nextBefore !== null && loadPage([...cursors, page.nextBefore])}>较早一页</Button>
        </Row>
      )}
    </Stack>
  )
}
