import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { appendHistory, historyDay } from '../bin/history.cjs'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../bin/orca-weixin.mjs', import.meta.url))
const writer = fileURLToPath(new URL('../bin/history.cjs', import.meta.url))
const timestamp = Date.parse('2026-05-31T16:00:00Z')
const entry = { timestamp, direction: 'outbound', botName: 'Fixture', attachments: [], status: 'ok' }

async function tempState(t) {
  const root = await fs.mkdtemp(path.join(process.env.ORCA_WEIXIN_STATE_DIR || os.tmpdir(), 'weixin-history-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return root
}

async function records(root, month) {
  const text = await fs.readFile(path.join(root, 'history', `${month}.jsonl`), 'utf8')
  assert.ok(text.endsWith('\n'))
  return text.trimEnd().split('\n').map((line) => JSON.parse(line))
}

test('multiple processes append complete multi-block records and rotate by Shanghai month', async (t) => {
  const root = await tempState(t)
  const child = String.raw`
    const [modulePath, root, timestamp, worker] = process.argv.slice(1)
    const { appendHistory } = require(modulePath)
    ;(async () => {
      for (let index = 0; index < 3; index++) {
        const ok = await appendHistory(root, {
          timestamp: Number(timestamp), direction: 'outbound', status: 'ok',
          botName: worker, text: index + ':' + '多字节🙂\n'.repeat(40_000), attachments: []
        })
        if (!ok) throw new Error('history append failed for ' + worker)
      }
    })().catch((err) => { console.error(err); process.exitCode = 1 })
  `
  await Promise.all(Array.from({ length: 8 }, (_, worker) => exec(process.execPath, [
    '--eval', child, writer, root, String(timestamp), String(worker)
  ], { timeout: 15_000 })))
  assert.equal(await appendHistory(root, { ...entry, timestamp: timestamp - 1, text: '上月' }), true)
  const june = await records(root, '2026-06')
  assert.equal(june.length, 24)
  assert.equal(new Set(june.map(({ id }) => id)).size, 24)
  for (let worker = 0; worker < 8; worker++) {
    assert.deepEqual(june.filter(({ botName }) => botName === String(worker)).map(({ text }) => text),
      [0, 1, 2].map((index) => index + ':' + '多字节🙂\n'.repeat(40_000)))
  }
  assert.equal((await records(root, '2026-05'))[0].text, '上月')
  const dir = path.join(root, 'history')
  assert.deepEqual((await fs.readdir(dir)).sort(), ['2026-05.jsonl', '2026-06.jsonl'])
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(dir)).mode & 0o777, 0o700)
    assert.equal((await fs.stat(path.join(dir, '2026-06.jsonl'))).mode & 0o777, 0o600)
  }
})

test('kernel append ignores a reused PID marker and leaves a live legacy lock untouched', async (t) => {
  const root = await tempState(t)
  const file = path.join(root, 'history', '2026-06.jsonl')
  const lock = `${file}.lock`
  await fs.mkdir(lock, { recursive: true })
  const marker = path.join(lock, `${process.pid}-aaa`)
  await fs.writeFile(marker, 'owner')
  const old = new Date('2020-01-01')
  await fs.utimes(lock, old, old)
  await fs.utimes(marker, old, old)
  assert.equal(await appendHistory(root, { ...entry, text: '完整记录' }), true)
  assert.equal((await records(root, '2026-06'))[0].text, '完整记录')
  assert.equal(await fs.readFile(marker, 'utf8'), 'owner')
  if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o777, 0o600)
})

const mockFetch = `
  import fs from 'node:fs'
  globalThis.fetch = async (url, init) => {
    const request = new URL(url)
    if (request.origin !== 'https://fixture.invalid') throw Error('Unexpected fixture origin: ' + url)
    if (request.pathname === '/upload') {
      fs.appendFileSync(process.env.WEIXIN_TEST_WIRE, JSON.stringify({ uploadBytes: init.body.byteLength }) + '\\n')
      return new Response('', { headers: { 'x-encrypted-param': 'fixture-download' } })
    }
    const payload = JSON.parse(init.body)
    fs.appendFileSync(process.env.WEIXIN_TEST_WIRE, JSON.stringify({ path: request.pathname, payload }) + '\\n')
    if (request.pathname.endsWith('/getuploadurl')) return Response.json({ upload_full_url: 'https://fixture.invalid/upload' })
    if (request.pathname.endsWith('/sendmessage')) {
      return Response.json(process.env.WEIXIN_TEST_FAIL ? { ret: 42, errmsg: 'fixture rejection' } : { ret: 0 })
    }
    throw Error('Unexpected fixture endpoint: ' + url)
  }
`

test('real CLI records proactive and cross-Bot sends, rejects failed sends, and tolerates history failure', async (t) => {
  const root = await tempState(t)
  const wire = path.join(root, 'wire.jsonl')
  const runSend = (args, fail = false) => exec(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(mockFetch)}`, cli, 'send', ...args
  ], { env: { ...process.env, ORCA_WEIXIN_STATE_DIR: root, WEIXIN_TEST_WIRE: wire,
    WEIXIN_TEST_FAIL: fail ? '1' : '' }, timeout: 10_000 })
  const account = { botToken: 'fixture-token', ownerUserId: 'owner', baseUrl: 'https://fixture.invalid' }
  await fs.writeFile(path.join(root, 'account.json'), JSON.stringify(account))
  // Seed legacy activity so the normal CLI still caps it at 50.
  await fs.writeFile(path.join(root, 'activity.json'), JSON.stringify(Array.from({ length: 50 }, (_, id) => ({ id }))))

  const attachment = path.join(root, '报告.txt')
  const bodyFile = path.join(root, 'reply.txt')
  const fullText = '  完整正文' + '长回复'.repeat(20_000) + '结束  '
  await fs.writeFile(bodyFile, fullText)
  await fs.writeFile(attachment, 'fixture')
  assert.match((await runSend(['--text-file', bodyFile, '--file', attachment])).stdout, /OK sent/)
  const inboundStart = Date.now() - 2_000
  assert.equal(await appendHistory(root, {
    ...entry, timestamp: inboundStart, receivedAt: inboundStart, direction: 'inbound', botName: 'Codex',
    agent: 'codex', requestId: 'wechat-root-1', text: '跨 Bot 的原始请求'
  }), true)
  assert.match((await runSend(['--bot', 'Codex', '--history-req', 'wechat-root-1',
    '--model', 'fixture-gpt', '--effort', 'high', '--text', '【Codex】\n跨 Bot 回传'])).stdout, /OK sent/)
  await assert.rejects(runSend(['--bot', 'Entry', '--req', 'wechat-root-2', '--text', '发送失败'], true),
    { code: 1, stderr: /ret=42.*fixture rejection/ })
  const month = historyDay(Date.now()).slice(0, 7)
  const history = (await records(root, month)).filter((row) => row.direction === 'outbound')
  assert.equal(history.length, 3)
  assert.equal(history[0].text, fullText)
  assert.equal(history[0].status, 'ok')
  const [attachmentRecord] = history[0].attachments
  assert.equal(attachmentRecord.kind, 'file')
  assert.equal(attachmentRecord.fileName, '报告.txt')
  assert.equal(attachmentRecord.path, attachment)
  assert.equal(attachmentRecord.size, 7)
  assert.ok(attachmentRecord.identity.ino)
  assert.equal(history[0].botName, 'CLI')
  assert.equal(history[0].latencyMs, undefined)
  assert.equal(history[1].text, '【Codex】\n跨 Bot 回传')
  assert.equal(history[1].botName, 'Codex')
  assert.equal(history[1].requestId, 'wechat-root-1')
  assert.equal(history[1].agent, 'codex')
  assert.equal(history[1].model, 'fixture-gpt')
  assert.equal(history[1].effort, 'high')
  assert.ok(history[1].latencyMs >= 2_000)
  assert.equal(history[2].requestId, 'wechat-root-2')
  assert.equal(history[2].status, 'error')
  assert.match(history[2].error, /fixture rejection/)
  const delivered = JSON.parse(await fs.readFile(path.join(root, 'delivered-reqs.json'), 'utf8'))
  assert.equal(delivered['wechat-root-1'], undefined)
  assert.ok(delivered['wechat-root-2'])

  await fs.rename(path.join(root, 'history'), path.join(root, 'old-history'))
  await fs.writeFile(path.join(root, 'history'), 'simulate write failure')
  assert.match((await runSend(['--text', '磁盘故障后仍发送'])).stdout, /OK sent/)
  await assert.rejects(runSend(['--text', '磁盘故障且发送失败'], true), { code: 1, stderr: /fixture rejection/ })
  const activity = JSON.parse(await fs.readFile(path.join(root, 'activity.json'), 'utf8'))
  assert.equal(activity.length, 50)
  assert.equal(activity[0].snippet, '磁盘故障后仍发送')
  const requests = (await fs.readFile(wire, 'utf8')).trim().split('\n').map(JSON.parse)
  const items = requests.flatMap((request) => request.payload?.msg?.item_list ?? [])
  const fileIndex = items.findIndex((item) => item.file_item)
  assert.ok(fileIndex > 1, 'long text is sent in multiple real CLI chunks before the file')
  assert.equal(items.slice(0, fileIndex).map((item) => item.text_item.text).join(''), fullText.trim())
  assert.equal(items[fileIndex].file_item.file_name, '报告.txt')
  assert.ok(requests.some((request) => request.uploadBytes === 16))
  assert.ok(items.some((item) => item.text_item?.text === '磁盘故障后仍发送'))
})
