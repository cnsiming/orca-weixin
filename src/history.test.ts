import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { appendHistory, attachmentFileMetadata } from '../bin/history.cjs'
import { queryHistory, readHistoryText } from './history'
import { copyHistoryAttachmentPath, HistoryAttachmentPreviews } from './history-attachments'
import type { HistoryEntry } from './protocol'

test('history searches a month by Shanghai day, Bot, full text and attachment names, with stable paging', async (t) => {
  const root = await fs.mkdtemp(path.join(process.env.ORCA_WEIXIN_STATE_DIR || os.tmpdir(), 'weixin-query-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const timestamp = Date.parse('2026-05-31T16:00:00.000Z')
  const base: Omit<HistoryEntry, 'id'> = {
    timestamp, direction: 'inbound', text: '任务', botName: 'Codex', attachments: [], status: 'ok'
  }
  const previousMonth = { ...base, timestamp: timestamp - 1, text: '上月任务' }
  assert.equal(await appendHistory(root, previousMonth), true)
  assert.equal(await appendHistory(root, {
    ...base, timestamp: timestamp + 86_400_000, text: '隔日任务'
  }), true)
  assert.equal(await appendHistory(root, { ...base, botName: 'Entry' }), true)
  const longText = '字'.repeat(7_999) + '🙂' + '中'.repeat(160_000) + '尾部关键字'
  for (let index = 0; index < 43; index++) {
    assert.equal(await appendHistory(root, {
      ...base,
      text: index === 0 ? longText : `任务 ${index}`,
      requestId: `req-${index}`,
      attachments: index === 0 ? [{ kind: 'file', fileName: 'Budget.Q2.pdf' }] : []
    }), true)
  }
  const file = path.join(root, 'history', '2026-06.jsonl')
  await fs.appendFile(file, '{"broken":\n{"unfinished":')
  const filter = { month: '2026-06', day: '2026-06-01', botName: 'codex' }
  const first = await queryHistory(root, filter)
  assert.deepEqual(first.months, ['2026-06', '2026-05'])
  assert.equal(first.entries.length, 20)
  assert.equal(first.entries[0].requestId, 'req-42')
  assert.equal(await appendHistory(root, { ...base, text: '新插入' }), true)
  assert.deepEqual((await queryHistory(root, { ...filter, before: first.before })).entries, first.entries)
  assert.ok(first.nextBefore != null)
  const second = await queryHistory(root, { ...filter, before: first.nextBefore })
  assert.equal(second.entries.length, 20)
  assert.equal(second.entries[0].requestId, 'req-22')
  assert.ok(second.nextBefore != null)
  const last = await queryHistory(root, { ...filter, before: second.nextBefore })
  assert.deepEqual(last.entries.map((entry) => entry.requestId), ['req-2', 'req-1', 'req-0'])
  assert.equal(last.nextBefore, null)
  assert.equal(new Set([...first.entries, ...second.entries, ...last.entries].map((entry) => entry.id)).size, 43)
  const hit = await queryHistory(root, { ...filter, keyword: '尾部关键字' })
  assert.equal(hit.entries.length, 1)
  assert.equal(hit.entries[0].text.length, 1_200)
  assert.equal(hit.entries[0].hasMoreText, true)
  assert.equal((await queryHistory(root, { ...filter, keyword: 'budget.q2' })).entries[0].id, hit.entries[0].id)
  const position = hit.entries[0].position
  const firstText = await readHistoryText(root, { ...position, offset: 0 })
  assert.equal(firstText.nextOffset, 7_999)
  const secondText = await readHistoryText(root, { ...position, offset: firstText.nextOffset })
  assert.ok(secondText.text.startsWith('🙂'))
  assert.equal((await queryHistory(root, { month: '2026-05' })).entries[0].text, '上月任务')
  await assert.rejects(queryHistory(root, { month: '../../' }), /有效月份/)
  await assert.rejects(queryHistory(root, { ...filter, day: '2026-06-31' }), /有效日期/)
  await assert.rejects(readHistoryText(root, { ...position, id: 'wrong', offset: 0 }), /已更改/)
})

test('attachment cards resolve recorded files, stage original image bytes, and copy only recorded paths', async (t) => {
  const root = await fs.mkdtemp(path.join(process.env.ORCA_WEIXIN_STATE_DIR || os.tmpdir(), 'weixin-attachments-'))
  const assets = path.join(root, 'assets')
  const previews = new HistoryAttachmentPreviews(assets)
  t.after(async () => {
    await previews.dispose()
    await fs.rm(root, { recursive: true, force: true })
  })
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9+Vi0AAAAASUVORK5CYII=', 'base64')
  const image = path.join(root, '原图.png')
  const sound = path.join(root, '录音.mp3')
  const gone = path.join(root, '已移除.pdf')
  const swapped = path.join(root, '替换.png')
  const disguised = path.join(root, '伪装.png')
  const gif = path.join(root, '动图.gif')
  const bmp = path.join(root, '截图.bmp')
  await fs.writeFile(image, png)
  await fs.writeFile(sound, 'fake audio')
  await fs.writeFile(swapped, png)
  await fs.writeFile(disguised, 'this is not an image')
  await fs.writeFile(gif, 'GIF89a')
  await fs.writeFile(bmp, 'BM')
  const timestamp = Date.parse('2026-06-02T00:00:00Z')
  const attachments: HistoryEntry['attachments'] = [
    { kind: 'image', fileName: '原始原图.png', path: image, ...await attachmentFileMetadata(image) },
    { kind: 'file', path: sound },
    { kind: 'file', path: gone },
    { kind: 'image', path: swapped, ...await attachmentFileMetadata(swapped) },
    { kind: 'image', path: disguised },
    { kind: 'image', path: gif },
    { kind: 'image', path: bmp },
    { kind: 'file', path: '../outside.txt' },
    { kind: 'file', fileName: '旧记录.xlsx' }
  ]
  assert.equal(await appendHistory(root, {
    timestamp, direction: 'outbound', botName: 'Codex', text: '附件', status: 'ok', attachments
  }), true)
  await fs.writeFile(swapped, Buffer.concat([png, Buffer.from('altered')]))
  const page = await previews.hydrate(await queryHistory(root, {}))
  const entry = page.entries[0]
  const [first, audio, missing, replaced, badImage, animated, bitmap, relative, metadataOnly] = entry.attachments
  assert.equal(first.availability, 'present')
  assert.equal(first.fileName, '原始原图.png')
  assert.equal(first.size, png.length)
  assert.equal(first.identity, undefined)
  assert.match(first.previewPath || '', /^assets\/weixin-history-preview-[^/]+\/[a-f0-9]{64}\.png$/)
  assert.deepEqual(await fs.readFile(path.join(root, first.previewPath!)), png)
  assert.equal(audio.fileName, '录音.mp3')
  assert.equal(audio.size, 10)
  assert.equal(audio.previewPath, undefined)
  assert.equal(missing.availability, 'missing')
  assert.equal(missing.path, gone)
  assert.equal(missing.size, undefined)
  assert.equal(replaced.availability, 'unavailable')
  assert.equal(replaced.previewPath, undefined)
  assert.match(badImage.previewError || '', /格式不符/)
  assert.match(animated.previewError || '', /不支持该格式/)
  assert.match(bitmap.previewError || '', /不支持该格式/)
  assert.equal(relative.availability, undefined)
  assert.equal(metadataOnly.size, undefined)
  const copied: string[] = []
  const copy = (value: string) => copied.push(value)
  const forgedLocator = { ...entry.position, index: 2, path: disguised }
  assert.deepEqual(await copyHistoryAttachmentPath(root, forgedLocator, copy), { copied: true })
  await assert.rejects(copyHistoryAttachmentPath(root, { ...entry.position, index: 7 }, copy), /本地路径/)
  await assert.rejects(copyHistoryAttachmentPath(root, { ...entry.position, index: 20 }, copy), /本地路径/)
  await assert.rejects(copyHistoryAttachmentPath(root, { ...entry.position, id: 'forged', index: 0 }, copy), /已更改/)
  assert.deepEqual(copied, [gone])
  await fs.rename(image, path.join(root, '已移动.png'))
  const refreshed = await previews.hydrate(await queryHistory(root, {}))
  assert.equal(refreshed.entries[0].attachments[0].availability, 'missing')
  assert.equal(refreshed.entries[0].attachments[0].path, image)
  assert.equal(refreshed.entries[0].attachments[0].previewPath, undefined)
  await previews.dispose()
  assert.deepEqual(await fs.readdir(assets), [])
})
