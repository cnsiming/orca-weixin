import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { queryHistory, readHistoryText } from './history'
import { assert, test } from 'orca/testing'
import { WeixinBridgeService, buildOrcaEnv, describeOrcaFailure, resolveOrcaBin } from './bridge'
import { InboundBatches, type BridgeClock } from './inbound-batches'
import type { WeixinMessageItem } from './ilink'

const fastBatches = { textMs: 10, attachmentMs: 30, maxMs: 60 }

class TestClock implements BridgeClock {
  private readonly epoch = Date.now()
  private at = 0
  private sequence = 0
  private readonly timers = new Map<number, { at: number; run: () => void }>()

  now() { return this.at }
  wallTime() { return this.epoch + this.at }

  after(ms: number, run: () => void) {
    const id = ++this.sequence
    this.timers.set(id, { at: this.at + ms, run })
    return () => { this.timers.delete(id) }
  }

  async tick(ms: number) {
    const target = this.at + ms
    while (true) {
      const due = [...this.timers].sort(([, a], [, b]) => a.at - b.at)[0]
      if (!due || due[1].at > target) break
      this.timers.delete(due[0])
      this.at = due[1].at
      due[1].run()
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    this.at = target
  }

  get pendingTimers() { return this.timers.size }
}

async function until(condition: () => boolean, description: string) {
  const until = Date.now() + 2_500
  while (!condition() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.ok(condition(), description)
}

function timedBridge(root: string, clock: TestClock, fallbackGraceMs = 5_000, prefix = 'req') {
  let nextPoll: ((response: Response) => void) | null = null
  let sequence = 0
  const requests: { id: string; to: string; body: string }[] = []
  const inbox: Record<string, unknown>[] = []
  const pollTimes: number[] = []
  const sent: string[] = []
  const bridge = new WeixinBridgeService({
    stateDir: root, clock, fallbackGraceMs,
    runOrca(args) {
      if (args[0] === 'bot' && args[1] === 'list') {
        return JSON.stringify({ result: { bots: [
          { id: 'entry', name: 'Entry', agent: 'codex' }, { id: 'other', name: 'Other', agent: 'grok' }
        ] } })
      }
      if (args[0] === 'terminal' && args[1] === 'list') return JSON.stringify({
        result: { terminals: [{ handle: 'term_timed', title: 'WeChat Bridge', connected: true }] }
      })
      if (args[0] === 'orchestration' && args[1] === 'send') {
        const id = `${prefix}-${requests.length + 1}`
        const to = args[args.indexOf('--to') + 1]
        requests.push({ id, to, body: fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8') })
        return JSON.stringify({ result: { messageId: id } })
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        pollTimes.push(clock.now())
        return JSON.stringify({ result: { messages: inbox } })
      }
      throw new Error(`Unexpected Orca command: ${args.join(' ')}`)
    },
    async fetchFn(url, init) {
      const endpoint = String(url)
      if (endpoint === 'https://fixture.invalid/image') return new Response('fixture attachment bytes')
      if (endpoint.endsWith('/getupdates')) {
        return new Promise<Response>((resolve, reject) => {
          const signal = init?.signal
          const onAbort = () => reject(new Error('poll aborted'))
          signal?.addEventListener('abort', onAbort, { once: true })
          nextPoll = (response) => { signal?.removeEventListener('abort', onAbort); resolve(response) }
        })
      }
      if (endpoint.endsWith('/sendmessage')) {
        const { msg } = JSON.parse(String(init?.body))
        sent.push(msg.item_list[0].text_item.text)
      }
      return Response.json({ ret: 0 })
    }
  })
  bridge.store.saveAccount({
    accountId: 'fixture', botToken: 'fixture', ownerUserId: 'owner', baseUrl: 'https://fixture.invalid',
    cdnBaseUrl: 'https://fixture.invalid', savedAt: ''
  })
  bridge.store.saveConfig({ routingMode: 'unified', entryBot: 'Entry', defaultBot: 'Entry' })
  async function post(input: string | WeixinMessageItem[], user = 'owner', id?: string) {
    await until(() => nextPoll !== null, 'bridge is waiting for fixture updates')
    const take = nextPoll!
    nextPoll = null
    const cursor = `cursor-${++sequence}`
    take(Response.json({ get_updates_buf: cursor, msgs: [{
      message_id: id || `wx-${sequence}`, from_user_id: user, message_type: 1,
      item_list: typeof input === 'string' ? [{ type: 1, text_item: { text: input } }] : input
    }] }))
    await until(() => nextPoll !== null, 'bridge has consumed the fixture update')
    return cursor
  }
  return { bridge, inbox, post, pollTimes, requests, sent }
}

test('resolveOrcaBin and buildOrcaEnv resolve Windows resources/bin/orca.exe and preserve delimiters', () => {
  const winCli = 'E:\\AI-APP\\Orca\\resources\\bin\\orca.exe'
  assert.equal(
    resolveOrcaBin({
      platform: 'win32',
      env: {},
      execPath: 'E:\\AI-APP\\Orca\\Orca.exe',
      existsSync: (p) => p === winCli
    }),
    winCli
  )
  assert.equal(
    resolveOrcaBin({
      platform: 'win32',
      env: { ORCA_CLI_COMMAND: 'D:\\Custom\\orca.exe' },
      execPath: 'E:\\AI-APP\\Orca\\Orca.exe',
      existsSync: () => false
    }),
    'D:\\Custom\\orca.exe'
  )
  assert.equal(
    resolveOrcaBin({
      platform: 'darwin',
      env: {},
      existsSync: (p) => p === '/Applications/Orca.app/Contents/Resources/bin/orca'
    }),
    '/Applications/Orca.app/Contents/Resources/bin/orca'
  )

  const winEnv = buildOrcaEnv({ Path: 'C:\\Windows\\System32' }, winCli, 'win32')
  assert.equal(winEnv.PATH, undefined)
  assert.ok(winEnv.Path?.startsWith('E:\\AI-APP\\Orca\\resources\\bin;'))
  assert.ok(winEnv.Path?.endsWith(';C:\\Windows\\System32'))
  assert.equal(winEnv.Path?.includes('/Applications/Orca.app'), false)

  const macEnv = buildOrcaEnv({ PATH: '/usr/local/bin' }, '/Applications/Orca.app/Contents/Resources/bin/orca', 'darwin')
  assert.ok(macEnv.PATH?.startsWith('/Applications/Orca.app/Contents/Resources/bin:'))
})

function withUnsetTerminalHandle<T>(fn: () => Promise<T> | T): Promise<T> | T {
  const prev = process.env.ORCA_TERMINAL_HANDLE
  delete process.env.ORCA_TERMINAL_HANDLE
  const restore = () => {
    if (prev !== undefined) process.env.ORCA_TERMINAL_HANDLE = prev
    else delete process.env.ORCA_TERMINAL_HANDLE
  }
  try {
    const result = fn()
    if (result && typeof (result as Promise<T>).finally === 'function') {
      return (result as Promise<T>).finally(restore)
    }
    restore()
    return result
  } catch (err) {
    restore()
    throw err
  }
}

test('describeOrcaFailure translates known Orca CLI failures into actionable Chinese messages', () => {
  assert.match(describeOrcaFailure(new Error('no_active_sender_terminal')), /no_active_sender_terminal/)
  assert.match(
    describeOrcaFailure(new Error('terminal_not_found: no live pane'), { bot: 'WeChat-Bot' }),
    /WeChat-Bot.*Home Chat/
  )
  assert.match(describeOrcaFailure(new Error('No bot named Codex'), { bot: 'Codex' }), /没有名为 “Codex”/)
  assert.match(describeOrcaFailure(new Error('spawn orca ENOENT')), /找不到 orca/)
  assert.match(describeOrcaFailure(new Error('connect ECONNREFUSED')), /连不上 Orca 主进程/)
  assert.equal(describeOrcaFailure(new Error('Error: Command failed: orca\nsomething broke')), 'something broke')
})

test('resolveSenderHandle enforces env -> live connected config -> bridge title -> none (including empty terminal list)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-sender-'))
  let mode: 'mixed' | 'empty' | 'error' = 'mixed'

  const bridge = new WeixinBridgeService({
    stateDir: root,
      inboundTiming: fastBatches,
    runOrca(args) {
      if (args[0] === 'terminal' && args[1] === 'list') {
        if (mode === 'error') throw new Error('connect ECONNREFUSED')
        if (mode === 'empty') return JSON.stringify({ result: { terminals: [] } })
        return JSON.stringify({
          result: {
            terminals: [
              { handle: 'term_disconnected', title: 'Old Bridge', connected: false, orphaned: false },
              { handle: 'term_orphaned', title: 'Orphaned Bridge', connected: true, orphaned: true },
              { handle: 'term_live_other', title: 'Shell', connected: true, orphaned: false },
              { handle: 'term_live_bridge', title: 'WeChat Bridge', connected: true, orphaned: false }
            ]
          }
        })
      }
      throw new Error(`Unexpected orca call: ${args.join(' ')}`)
    }
  })

  try {
    // 1. Env var wins immediately without querying terminals
    const prevEnv = process.env.ORCA_TERMINAL_HANDLE
    process.env.ORCA_TERMINAL_HANDLE = 'term_from_env'
    try {
      const envRes = bridge.resolveSenderHandle(true)
      assert.equal(envRes.handle, 'term_from_env')
      assert.equal(envRes.source, 'env')
    } finally {
      if (prevEnv !== undefined) process.env.ORCA_TERMINAL_HANDLE = prevEnv
      else delete process.env.ORCA_TERMINAL_HANDLE
    }

    withUnsetTerminalHandle(() => {
      // 2. Configured handle is accepted when live & connected
      bridge.store.saveConfig({ terminalHandle: 'term_live_other' })
      const liveCfg = bridge.resolveSenderHandle(true)
      assert.equal(liveCfg.handle, 'term_live_other')
      assert.equal(liveCfg.source, 'config')

      // 3. Disconnected configured handle is rejected and falls back to live bridge-titled terminal
      bridge.store.saveConfig({ terminalHandle: 'term_disconnected' })
      const disconnectedRes = bridge.resolveSenderHandle(true)
      assert.equal(disconnectedRes.handle, 'term_live_bridge')
      assert.equal(disconnectedRes.source, 'auto')

      // 4. Orphaned configured handle is also rejected
      bridge.store.saveConfig({ terminalHandle: 'term_orphaned' })
      const orphanedRes = bridge.resolveSenderHandle(true)
      assert.equal(orphanedRes.handle, 'term_live_bridge')
      assert.equal(orphanedRes.source, 'auto')

      // 5. When terminal list succeeds with 0 terminals (e.g. after Orca restart),
      //    stale configured handle must NOT be trusted so auto-create can run.
      mode = 'empty'
      bridge.store.saveConfig({ terminalHandle: 'term_stale_before_restart' })
      const emptyRes = bridge.resolveSenderHandle(true)
      assert.equal(emptyRes.handle, null)
      assert.equal(emptyRes.source, 'none')

      // 6. When terminal list itself fails transiently, best-effort fallback to configured handle
      mode = 'error'
      const errRes = bridge.resolveSenderHandle(true)
      assert.equal(errRes.handle, 'term_stale_before_restart')
      assert.equal(errRes.source, 'config')
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('unified mode auto-creates sender terminal, filters Orca 1.4.300 fallback notices, and forwards only matching replies', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-unified-'))
    const calls: string[][] = []
    const sentPrompts: string[] = []
    const sentWeixin: Array<{ to: string; text: string; contextToken?: string }> = []
    let polls = 0
    let createCount = 0
    let inboxPolls = 0
    const inboundText = '  测试一下\n' + '长消息'.repeat(24_000) + '  '
    const outboundText = '你好，已通过 orchestration reply 回复！' + '长回复'.repeat(1_500) + '结束。'

    const bridge = new WeixinBridgeService({
      stateDir: root,
      inboundTiming: fastBatches,
      runOrca(args) {
        calls.push(args)
        if (args[0] === 'bot' && args[1] === 'list') {
          return JSON.stringify({
            result: {
              bots: [
                { id: 'b1', name: 'Entry', agent: 'antigravity' },
                { id: 'b2', name: 'Codex', agent: 'codex' }
              ]
            }
          })
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          // Simulate Orca restart: 0 live terminals despite stale handle in config
          return JSON.stringify({ result: { terminals: [] } })
        }
        if (args[0] === 'terminal' && args[1] === 'create') {
          createCount++
          return JSON.stringify({ result: { terminal: { handle: 'term_auto_bridge_1' } } })
        }
        if (args[0] === 'orchestration' && args[1] === 'send') {
          const bodyIdx = args.indexOf('--body-file')
          if (bodyIdx !== -1 && args[bodyIdx + 1]) {
            sentPrompts.push(fs.readFileSync(args[bodyIdx + 1], 'utf-8'))
          }
          return JSON.stringify({ result: { messageId: 'msg_req_unified_1' } })
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          inboxPolls++
          const messages: Record<string, unknown>[] = [
            // Original question itself (must be ignored)
            {
              id: 'msg_req_unified_1',
              type: 'question',
              thread_id: null,
              from_handle: 'term_auto_bridge_1',
              body: 'question body',
              payload: JSON.stringify({ botRequest: { from: 'agent' } })
            },
            // Another agent's unrelated answer (must be ignored)
            {
              id: 'msg_unrelated',
              type: 'status',
              thread_id: 'msg_other_agent_req',
              from_handle: 'bot:Codex',
              body: 'unrelated answer',
              payload: JSON.stringify({ requestId: 'msg_other_agent_req', botAnswer: { from: 'Codex' } })
            },
            // Old Orca fallback notice (must be filtered)
            {
              id: 'msg_old_fallback',
              type: 'status',
              thread_id: 'msg_req_unified_1',
              from_handle: 'orca_session_id:s1',
              body: 'Entry ended its turn without a reply.',
              payload: null
            },
            // Orca 1.4.300 fallback notice (must be filtered and NOT mark request delivered)
            {
              id: 'msg_new_fallback',
              type: 'status',
              thread_id: 'msg_req_unified_1',
              from_handle: 'orca_session_id:s1',
              body: "Entry ended its turn without answering your question, so do it yourself or tell your owner that Entry couldn't take it.",
              payload: null
            }
          ]
          // Real botAnswer arrives alongside the fallback notices
          if (inboxPolls >= 2) {
            messages.push({
              id: 'msg_real_answer',
              type: 'status',
              thread_id: 'msg_req_unified_1',
              from_handle: 'orca_session_id:s1',
              body: outboundText,
              payload: JSON.stringify({
                requestId: 'msg_req_unified_1',
                botAnswer: { from: 'Entry', answers: 'your question' }
              })
            })
          }
          return JSON.stringify({ result: { messages } })
        }
        throw new Error(`Unexpected orca command: ${args.join(' ')}`)
      },
      async fetchFn(url, init) {
        if (String(url) === 'https://fixture.invalid/image') return new Response('fixture image')
        if (String(url).endsWith('/getupdates')) {
          return Response.json({
            msgs:
              polls++ === 0
                ? [
                    {
                      message_id: 'wx-1',
                      from_user_id: 'owner',
                      message_type: 1,
                      context_token: 'ctx-1',
                      item_list: [
                        { type: 1, text_item: { text: inboundText } },
                        { type: 2, image_item: {
                          file_name: '原始照片.png', mid_size: 16,
                          media: { full_url: 'https://fixture.invalid/image' }
                        } }
                      ]
                    },
                    {
                      message_id: 'wx-untrusted',
                      from_user_id: 'untrusted',
                      message_type: 1,
                      item_list: [{ type: 1, text_item: { text: '不应归档' } }]
                    }
                  ]
                : []
          })
        }
        if (String(url).endsWith('/sendmessage')) {
          const { msg } = JSON.parse(String(init?.body))
          sentWeixin.push({
            to: msg.to_user_id,
            contextToken: msg.context_token,
            text: msg.item_list[0].text_item.text
          })
        }
        return Response.json({ ret: 0 })
      }
    })

    try {
      bridge.store.saveAccount({
        accountId: 'acc-1',
        botToken: 'tok-1',
        ownerUserId: 'owner',
        baseUrl: 'https://example.invalid',
        cdnBaseUrl: '',
        savedAt: ''
      })
      bridge.store.saveConfig({
        routingMode: 'unified',
        entryBot: 'Entry',
        defaultBot: 'Entry',
        terminalHandle: 'term_stale_from_old_session'
      })

      await bridge.start()
      const deadline = Date.now() + 4500
      while (!bridge.store.getDeliveredReqs()['msg_req_unified_1'] && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50))
      }

      assert.equal(createCount, 1, 'should auto-create WeChat Bridge terminal when stale handle is gone')
      assert.equal(bridge.store.getConfig().terminalHandle, 'term_auto_bridge_1')

      const sendCall = calls.find((c) => c[0] === 'orchestration' && c[1] === 'send')
      assert.ok(sendCall, 'should invoke orchestration send')
      assert.equal(sendCall[sendCall.indexOf('--from') + 1], 'term_auto_bridge_1')
      assert.equal(sendCall[sendCall.indexOf('--to') + 1], 'bot:Entry')

      assert.equal(sentPrompts.length, 1)
      assert.match(sentPrompts[0], /orca orchestration reply --id/, 'prompt should instruct bot to use orchestration reply')

      assert.ok(sentWeixin.length > 1)
      assert.ok(sentWeixin.every((send) => send.to === 'owner' && send.contextToken === 'ctx-1'))
      assert.equal(sentWeixin.map((send) => send.text).join(''), outboundText)
      assert.ok(bridge.store.getDeliveredReqs()['msg_req_unified_1'], 'request should be marked delivered')
      await bridge.stop()
      const history = await queryHistory(root, {})
      assert.equal(history.entries.length, 2)
      const inbound = history.entries.find((entry) => entry.direction === 'inbound')!
      const outbound = history.entries.find((entry) => entry.direction === 'outbound')!
      assert.equal(outbound.agent, 'antigravity')
      assert.equal(outbound.model, undefined)
      assert.equal(outbound.effort, undefined)
      assert.equal(typeof outbound.latencyMs, 'number')
      for (const [entry, expected] of [[inbound, inboundText], [outbound, outboundText]] as const) {
        assert.equal(entry.botName, 'Entry')
        assert.equal(entry.status, 'ok')
        assert.equal(entry.requestId, 'msg_req_unified_1')
        assert.equal(entry.hasMoreText, true)
        let body = ''
        let offset: number | null = 0
        while (offset !== null) {
          const chunk = await readHistoryText(root, { ...entry.position, offset })
          body += chunk.text
          offset = chunk.nextOffset
        }
        assert.equal(body, expected)
      }
      assert.equal(inbound.attachments[0].kind, 'image')
      assert.equal(inbound.attachments[0].fileName, '原始照片.png')
      assert.equal(inbound.attachments[0].size, Buffer.byteLength('fixture image'))
      assert.ok(path.isAbsolute(inbound.attachments[0].path!))
      assert.ok(inbound.attachments[0].identity?.ino)
      assert.equal(fs.readFileSync(inbound.attachments[0].path!, 'utf8'), 'fixture image')
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('direct mode resolves existing subchat ID, creates new subchat titled 微信 ClawBot when absent, and falls back on older CLI', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-direct-'))
    const sendCalls: string[][] = []
    const renameCalls: string[][] = []
    let polls = 0
    let releaseHistory!: () => void
    const delayedHistory = new Promise<void>((resolve) => { releaseHistory = resolve })
    let firstHistorySettled = false

    const bridge = new WeixinBridgeService({
      stateDir: root,
      inboundTiming: fastBatches,
      async writeHistory() {
        await delayedHistory
        firstHistorySettled = true
        return false
      },
      runOrca(args) {
        if (args[0] === 'bot' && args[1] === 'list') {
          return JSON.stringify({
            result: {
              bots: [
                { id: 'b1', name: 'BotHasSubchat', agent: 'antigravity' },
                { id: 'b2', name: 'BotNoSubchat', agent: 'codex' },
                { id: 'b3', name: 'BotLegacyCli', agent: 'grok' }
              ]
            }
          })
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          return JSON.stringify({
            result: { terminals: [{ handle: 'term_bridge', title: 'WeChat Bridge', connected: true }] }
          })
        }
        if (args[0] === 'bot' && args[1] === 'chats') {
          const botName = args[args.indexOf('--bot') + 1]
          if (botName === 'BotHasSubchat') {
            return JSON.stringify({
              result: {
                chats: [
                  { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 300 },
                  { id: 'closed-sub', title: '微信 ClawBot', home: false, closed: true, lastActivityAt: 500 },
                  { id: 'older-sub', title: '微信 ClawBot', home: false, closed: false, lastActivityAt: 100 },
                  { id: 'active-sub', title: "your owner's agent: 微信 ClawBot", home: false, closed: false, lastActivityAt: 200 }
                ]
              }
            })
          }
          if (botName === 'BotNoSubchat') {
            return JSON.stringify({
              result: {
                chats: [{ id: 'home-2', title: 'Home', home: true, closed: false, lastActivityAt: 100 }]
              }
            })
          }
          throw new Error('Unknown command: bot chats')
        }
        if (args[0] === 'chat' && args[1] === 'rename') {
          renameCalls.push(args)
          return JSON.stringify({ ok: true, result: { name: '微信 ClawBot', applied: true } })
        }
        if (args[0] === 'orchestration' && args[1] === 'send') {
          sendCalls.push(args)
          return JSON.stringify({ result: { messageId: `msg_direct_${sendCalls.length}` } })
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return JSON.stringify({ result: { messages: [] } })
        }
        throw new Error(`Unexpected orca command: ${args.join(' ')}`)
      },
      async fetchFn(url) {
        if (String(url).endsWith('/getupdates')) {
          return Response.json({
            msgs:
              polls++ === 0
                ? [
                    {
                      message_id: 'd1',
                      from_user_id: 'owner',
                      message_type: 1,
                      context_token: 'ctx-d1',
                      item_list: [{ type: 1, text_item: { text: '@BotHasSubchat 你好' } }]
                    },
                    {
                      message_id: 'd2',
                      from_user_id: 'owner',
                      message_type: 1,
                      context_token: 'ctx-d2',
                      item_list: [{ type: 1, text_item: { text: '@BotNoSubchat 首次提问' } }]
                    },
                    {
                      message_id: 'd3',
                      from_user_id: 'owner',
                      message_type: 1,
                      context_token: 'ctx-d3',
                      item_list: [{ type: 1, text_item: { text: '@BotLegacyCli 兼容测试' } }]
                    }
                  ]
                : []
          })
        }
        return Response.json({ ret: 0 })
      }
    })

    try {
      bridge.store.saveAccount({
        accountId: 'acc-2',
        botToken: 'tok-2',
        ownerUserId: 'owner',
        baseUrl: 'https://example.invalid',
        cdnBaseUrl: '',
        savedAt: ''
      })
      bridge.store.saveConfig({ routingMode: 'direct', defaultBot: 'BotHasSubchat' })
      fs.writeFileSync(path.join(root, 'history'), 'simulate a history directory failure')

      await bridge.start()
      const deadline = Date.now() + 2500
      while (sendCalls.length < 3 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }

      assert.equal(sendCalls.length, 3)
      assert.equal(firstHistorySettled, false, 'the bridge dispatches while a history write is blocked')

      // 1. Existing open subchat -> uses most recent open chat ID, strips prefix via chat rename
      assert.equal(sendCalls[0][sendCalls[0].indexOf('--to') + 1], 'bot:BotHasSubchat')
      assert.equal(sendCalls[0][sendCalls[0].indexOf('--chat') + 1], 'active-sub')
      assert.match(sendCalls[0][sendCalls[0].indexOf('--subject') + 1], /你好/)
      assert.ok(
        renameCalls.some((c) => c.includes('--session') && c.includes('active-sub') && c.includes('微信 ClawBot')),
        'should auto-rename prefixed subchat to clean 微信 ClawBot title'
      )

      // 2. Absent subchat -> uses --chat new with --subject "微信 ClawBot"
      assert.equal(sendCalls[1][sendCalls[1].indexOf('--to') + 1], 'bot:BotNoSubchat')
      assert.equal(sendCalls[1][sendCalls[1].indexOf('--chat') + 1], 'new')
      assert.equal(sendCalls[1][sendCalls[1].indexOf('--subject') + 1], '微信 ClawBot')

      // 3. Legacy CLI without `bot chats` -> falls back to literal title
      assert.equal(sendCalls[2][sendCalls[2].indexOf('--to') + 1], 'bot:BotLegacyCli')
      assert.equal(sendCalls[2][sendCalls[2].indexOf('--chat') + 1], '微信 ClawBot')
      await bridge.stop()
      assert.equal(firstHistorySettled, false, 'the bridge stops while a history write is blocked')
      assert.equal(bridge.getPendingRequests().length, 3)
      assert.equal(bridge.store.getActivity().filter((entry) => entry.direction === 'inbound').length, 3)
    } finally {
      releaseHistory()
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('unified cross-Bot forwarding preserves the target and request for the CLI reply', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-cross-'))
    const calls: string[][] = []
    let prompt = ''
    let polls = 0
    const bridge = new WeixinBridgeService({
      stateDir: root,
      inboundTiming: fastBatches,
      runOrca(args) {
        calls.push(args)
        if (args[0] === 'bot' && args[1] === 'list') {
          return JSON.stringify({ result: { bots: [
            { id: '1', name: 'Entry', agent: 'codex' },
            { id: '2', name: 'Analyst', agent: 'codex' }
          ] } })
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          return JSON.stringify({ result: { terminals: [
            { handle: 'term_fixture', title: 'WeChat Bridge', connected: true }
          ] } })
        }
        if (args[0] === 'orchestration' && args[1] === 'send') {
          prompt = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8')
          return JSON.stringify({ result: { messageId: 'fixture-wechat-req' } })
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return JSON.stringify({ result: { messages: [] } })
        }
        throw new Error(`Unexpected Orca command: ${args.join(' ')}`)
      },
      async fetchFn(url) {
        if (String(url).endsWith('/getupdates')) {
          return Response.json({ msgs: polls++ ? [] : [{
            message_id: 'fixture-wechat-cross', from_user_id: 'owner', message_type: 1,
            item_list: [{ type: 1, text_item: { text: '@Analyst 查询销售' } }]
          }] })
        }
        return Response.json({ ret: 0 })
      }
    })
    try {
      bridge.store.saveAccount({
        accountId: 'fixture', botToken: 'fixture', ownerUserId: 'owner',
        baseUrl: 'https://fixture.invalid', cdnBaseUrl: 'https://fixture.invalid', savedAt: ''
      })
      bridge.store.saveConfig({ routingMode: 'unified', entryBot: 'Entry', defaultBot: 'Entry' })
      await bridge.start()
      const deadline = Date.now() + 2_500
      while (!prompt && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
      await bridge.stop()
      const send = calls.find((args) => args[0] === 'orchestration' && args[1] === 'send')
      assert.ok(send)
      assert.equal(send[send.indexOf('--to') + 1], 'bot:Entry')
      assert.match(prompt, /orchestration send --to "bot:Analyst"/)
      assert.match(prompt, /send --to "owner" --bot "Analyst" --history-req <原始微信请求ID>/)
      const [inbound] = (await queryHistory(root, {})).entries
      assert.equal(inbound.botName, 'Analyst')
      assert.equal(inbound.requestId, 'fixture-wechat-req')
      assert.equal(inbound.text, '@Analyst 查询销售')
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('dispatch failure writes errors.log, notifies WeChat with readable reason, and rate-limits terminal creation', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-errlog-'))
    const sentTexts: string[] = []
    let polls = 0
    let createAttempts = 0

    const bridge = new WeixinBridgeService({
      stateDir: root,
      inboundTiming: fastBatches,
      runOrca(args) {
        if (args[0] === 'bot' && args[1] === 'list') {
          return JSON.stringify({ result: { bots: [{ id: 'b1', name: 'Entry' }, { id: 'b2', name: 'Other' }] } })
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          return JSON.stringify({ result: { terminals: [] } })
        }
        if (args[0] === 'terminal' && args[1] === 'create') {
          createAttempts++
          throw new Error('ECONNREFUSED: failed to reach Orca')
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return JSON.stringify({ result: { messages: [] } })
        }
        throw new Error(`Unexpected orca command: ${args.join(' ')}`)
      },
      async fetchFn(url, init) {
        if (String(url).endsWith('/getupdates')) {
          return Response.json({
            msgs:
              polls++ === 0
                ? [
                    {
                      message_id: 'e1',
                      from_user_id: 'owner',
                      message_type: 1,
                      context_token: 'ctx-e1',
                      item_list: [{ type: 1, text_item: { text: 'first' } }]
                    },
                    {
                      message_id: 'e2',
                      from_user_id: 'owner',
                      message_type: 1,
                      context_token: 'ctx-e2',
                      item_list: [{ type: 1, text_item: { text: '@Other second' } }]
                    }
                  ]
                : []
          })
        }
        if (String(url).endsWith('/sendmessage')) {
          const { msg } = JSON.parse(String(init?.body))
          sentTexts.push(msg.item_list[0].text_item.text)
        }
        return Response.json({ ret: 0 })
      }
    })

    try {
      bridge.store.saveAccount({
        accountId: 'acc-3',
        botToken: 'tok-3',
        ownerUserId: 'owner',
        baseUrl: 'https://example.invalid',
        cdnBaseUrl: '',
        savedAt: ''
      })
      bridge.store.saveConfig({ routingMode: 'unified', entryBot: 'Entry', defaultBot: 'Entry' })

      await bridge.start()
      const deadline = Date.now() + 2500
      while (sentTexts.length < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }

      assert.equal(createAttempts, 1, 'terminal creation should be rate-limited across rapid failures')
      assert.equal(sentTexts.length, 2)
      assert.match(sentTexts[0], /投递到 Orca \(Entry\) 失败/)
      assert.match(sentTexts[0], /no_active_sender_terminal/)
      assert.match(sentTexts[0], /errors\.log/)

      const logFile = path.join(root, 'errors.log')
      assert.ok(fs.existsSync(logFile), 'errors.log should be written')
      const logContent = fs.readFileSync(logFile, 'utf-8')
      assert.match(logContent, /\[createSenderTerminal\]/)
      assert.match(logContent, /\[dispatch\]/)
      await bridge.stop()
      const history = await queryHistory(root, {})
      assert.deepEqual(history.entries.filter((entry) => entry.direction === 'inbound').map((entry) => [
        entry.text, entry.status, Boolean(entry.error)
      ]), [['@Other second', 'error', true], ['first', 'error', true]])
      assert.equal(history.entries.filter((entry) => entry.direction === 'outbound').length, 2)
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('drain() waits for loops, flushes ready replies, preserves binding/cursor/pending-reqs across same-binding upgrade', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-drain-upgrade-'))
    const sentWeixin: string[] = []
    let sendSeq = 0
    let polls = 0
    let answerSecondReady = false

    const makeBridge = () =>
      new WeixinBridgeService({
        stateDir: root,
        inboundTiming: fastBatches,
        runOrca(args) {
          if (args[0] === 'bot' && args[1] === 'list') {
            return JSON.stringify({ result: { bots: [{ id: 'b1', name: 'Entry', agent: 'antigravity' }, { id: 'b2', name: 'Other', agent: 'codex' }] } })
          }
          if (args[0] === 'terminal' && args[1] === 'list') {
            return JSON.stringify({
              result: { terminals: [{ handle: 'term_bridge', title: 'WeChat Bridge', connected: true }] }
            })
          }
          if (args[0] === 'orchestration' && args[1] === 'send') {
            sendSeq += 1
            return JSON.stringify({ result: { messageId: `msg_upgrade_${sendSeq}` } })
          }
          if (args[0] === 'orchestration' && args[1] === 'inbox') {
            const messages: Record<string, unknown>[] = [
              // First request is ready to be drained before shutdown
              {
                id: 'ans_1',
                type: 'status',
                thread_id: 'msg_upgrade_1',
                from_handle: 'bot:Entry',
                body: 'reply-before-upgrade',
                payload: JSON.stringify({ requestId: 'msg_upgrade_1', botAnswer: { from: 'Entry' } })
              }
            ]
            // Second request finishes only AFTER the upgraded worker starts
            if (answerSecondReady) {
              messages.push({
                id: 'ans_2',
                type: 'status',
                thread_id: 'msg_upgrade_2',
                from_handle: 'bot:Entry',
                body: 'reply-after-upgrade',
                payload: JSON.stringify({ requestId: 'msg_upgrade_2', botAnswer: { from: 'Entry' } })
              })
            }
            return JSON.stringify({ result: { messages } })
          }
          throw new Error(`Unexpected orca command: ${args.join(' ')}`)
        },
        async fetchFn(url, init) {
          if (String(url).endsWith('/getupdates')) {
            if (polls === 0) {
              polls++
              return Response.json({
                get_updates_buf: 'cursor-after-batch-1',
                msgs: [
                  {
                    message_id: 'u1',
                    from_user_id: 'owner',
                    message_type: 1,
                    context_token: 'ctx-u1',
                    item_list: [{ type: 1, text_item: { text: 'q1' } }]
                  },
                  {
                    message_id: 'u2',
                    from_user_id: 'owner',
                    message_type: 1,
                    context_token: 'ctx-u2',
                    item_list: [{ type: 1, text_item: { text: '@Other q2' } }]
                  }
                ]
              })
            }
            // Subsequent long-poll waits until aborted by stop()/drain()
            return await new Promise<Response>((_, reject) => {
              const sig = init?.signal
              if (sig?.aborted) {
                reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
                return
              }
              sig?.addEventListener(
                'abort',
                () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
                { once: true }
              )
            })
          }
          if (String(url).endsWith('/sendmessage')) {
            const { msg } = JSON.parse(String(init?.body))
            sentWeixin.push(msg.item_list[0].text_item.text)
          }
          return Response.json({ ret: 0 })
        }
      })

    const bridge1 = makeBridge()
    let bridge2: WeixinBridgeService | null = null
    try {
      bridge1.store.saveAccount({
        accountId: 'acc-upgrade',
        botToken: 'tok-upgrade',
        ownerUserId: 'owner',
        baseUrl: 'https://example.invalid',
        cdnBaseUrl: '',
        savedAt: ''
      })
      bridge1.store.saveConfig({ routingMode: 'unified', entryBot: 'Entry', defaultBot: 'Entry' })

      await bridge1.start()
      const waitDispatch = Date.now() + 2000
      while (sendSeq < 2 && Date.now() < waitDispatch) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(sendSeq, 2)

      // Drain and stop worker #1: msg_upgrade_1 should be flushed before exit,
      // while msg_upgrade_2 stays persisted in pending-reqs.json alongside binding & cursor.
      const drainRes = await bridge1.drain({ timeoutMs: 120, pollIntervalMs: 50 })
      assert.equal(drainRes.snapshot.running, false)
      assert.deepEqual(sentWeixin, ['reply-before-upgrade'])
      assert.equal(drainRes.remainingPending.length, 1)
      assert.equal(drainRes.remainingPending[0].requestId, 'msg_upgrade_2')
      assert.equal(bridge1.store.getSyncBuf(), 'cursor-after-batch-1')
      assert.equal(bridge1.store.getAccount()?.botToken, 'tok-upgrade')
      assert.ok(fs.existsSync(drainRes.pendingReqsFile))

      // Simulate same-binding upgrade: start a brand-new worker instance against the same stateDir
      answerSecondReady = true
      bridge2 = makeBridge()
      assert.equal(bridge2.getPendingRequests().length, 1)
      await bridge2.start()

      const waitResume = Date.now() + 2000
      while ((sentWeixin.length < 2 || bridge2.getPendingRequests().length > 0) && Date.now() < waitResume) {
        await new Promise((r) => setTimeout(r, 20))
      }

      assert.deepEqual(sentWeixin, ['reply-before-upgrade', '【Entry】\nreply-after-upgrade'])
      assert.equal(bridge2.getPendingRequests().length, 0)
    } finally {
      await bridge1.dispose()
      if (bridge2) await bridge2.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})


test('fallback notice without real answer cancels typing and alerts WeChat after grace window', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-fallback-alert-'))
    const sentWeixin: string[] = []
    let polls = 0

    const bridge = new WeixinBridgeService({
      stateDir: root,
      inboundTiming: fastBatches,
      fallbackGraceMs: 20,
      runOrca(args) {
        if (args[0] === 'bot' && args[1] === 'list') {
          return JSON.stringify({ result: { bots: [{ id: 'b1', name: '兔斯基', agent: 'antigravity' }] } })
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          return JSON.stringify({
            result: { terminals: [{ handle: 'term_bridge', title: 'WeChat Bridge', connected: true }] }
          })
        }
        if (args[0] === 'bot' && args[1] === 'chats') {
          return JSON.stringify({
            result: {
              chats: [{ id: 'sub-1', title: "your owner's agent: 微信 ClawBot", home: false, closed: false, lastActivityAt: 100 }]
            }
          })
        }
        if (args[0] === 'orchestration' && args[1] === 'send') {
          return JSON.stringify({ result: { messageId: 'msg_fail_1' } })
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return JSON.stringify({
            result: {
              messages: [
                {
                  id: 'msg_fail_1',
                  type: 'question',
                  from: 'term_bridge',
                  to: 'orca_session_id:sess_fail_1',
                  body: '帮我改一下'
                },
                {
                  id: 'msg_fallback_only',
                  type: 'status',
                  from: 'orca_session_id:sess_fail_1',
                  to: 'term_bridge',
                  created_at: new Date(Date.now() + 1_000).toISOString(),
                  body: "兔斯基 ended its turn without answering your question, so do it yourself or tell your owner that 兔斯基 couldn't take it."
                }
              ]
            }
          })
        }
        throw new Error(`Unexpected orca command: ${args.join(' ')}`)
      },
      async fetchFn(url, init) {
        if (String(url).endsWith('/getupdates')) {
          return Response.json({
            msgs:
              polls++ === 0
                ? [
                    {
                      message_id: 'wx-fail-1',
                      from_user_id: 'owner',
                      message_type: 1,
                      context_token: 'ctx-fail-1',
                      item_list: [{ type: 1, text_item: { text: '帮我改一下' } }]
                    }
                  ]
                : []
          })
        }
        if (String(url).endsWith('/sendmessage')) {
          const { msg } = JSON.parse(String(init?.body))
          sentWeixin.push(msg.item_list[0].text_item.text)
        }
        return Response.json({ ret: 0 })
      }
    })

    try {
      bridge.store.saveAccount({
        accountId: 'acc-1',
        botToken: 'tok-1',
        ownerUserId: 'owner',
        baseUrl: 'https://example.invalid',
        cdnBaseUrl: '',
        savedAt: ''
      })
      bridge.store.saveConfig({ routingMode: 'direct', entryBot: '兔斯基', defaultBot: '兔斯基' })
      await bridge.start()

      const deadline = Date.now() + 5000
      while ((!sentWeixin.length || bridge.getPendingRequests().length > 0) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30))
      }

      assert.equal(sentWeixin.length, 1)
      assert.match(sentWeixin[0], /兔斯基.*本轮未正常返回/)
      assert.equal(bridge.getPendingRequests().length, 0)
      await bridge.stop()
      const history = await queryHistory(root, {})
      assert.equal(history.entries.find((entry) => entry.direction === 'outbound')?.text, sentWeixin[0])
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('aggregation caps extensions and keeps different users and targets independent', async () => {
  const clock = new TestClock()
  const dispatched: string[][] = []
  const batches = new InboundBatches<string>(clock, { textMs: 1_800, attachmentMs: 5_000, maxMs: 9_000 },
    async (items) => { dispatched.push(items) },
    (err) => { throw err })
  void batches.add('owner-a/Entry', '首张图片', true)
  await clock.tick(1_500)
  void batches.add('owner-b/Entry', '另一用户', false)
  void batches.add('owner-a/Other', '不同目标', false)
  await clock.tick(2_800)
  assert.deepEqual(dispatched, [['另一用户'], ['不同目标']])
  const capped = batches.add('owner-a/Entry', '第二张图片', true)
  await clock.tick(4_400)
  void batches.add('owner-a/Entry', '末尾正文', false)
  assert.equal(dispatched.length, 2)
  await clock.tick(300)
  await capped
  assert.deepEqual(dispatched[2], ['首张图片', '第二张图片', '末尾正文'])
  await batches.flush()
  assert.equal(clock.pendingTimers, 0)
})

test('image plus text four seconds later dispatches once, commands stay immediate, and history shares one ID', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = fs.mkdtempSync(path.join(process.env.ORCA_WEIXIN_STATE_DIR || os.tmpdir(), 'weixin-aggregate-'))
    const clock = new TestClock()
    const { bridge, inbox, post, requests, sent } = timedBridge(root, clock)
    try {
      await bridge.start()
      const photo: WeixinMessageItem = { type: 2, image_item: {
        file_name: '先发图片.png', media: { full_url: 'https://fixture.invalid/image' }
      } }
      await post([photo], 'owner', 'photo')
      assert.equal(bridge.store.getSyncBuf(), '', 'an undispatched batch must not advance the persisted cursor')
      await clock.tick(4_000)
      assert.equal(requests.length, 0)
      await post('图的说明文字')
      const cursor = await post('/bots')
      assert.ok(sent.some((text) => text.includes('本机可用 Orca Bot')), 'the command responds inside the batch window')
      await post('另一微信账号不参与', 'stranger')
      await post([photo], 'owner', 'photo')
      await clock.tick(1_799)
      assert.equal(requests.length, 0)
      await clock.tick(1)
      await until(() => requests.length === 1, 'image and the text four seconds later dispatch together')
      assert.match(requests[0].body, /附件：\n- \[image\]/)
      assert.match(requests[0].body, /图的说明文字/)
      assert.equal((requests[0].body.match(/\[image\]/g) ?? []).length, 1, 'a replay must not duplicate the attachment')
      await until(() => bridge.store.getSyncBuf() >= cursor, 'the checkpoint advances after dispatch')
      inbox.push({
        id: 'merged-answer', type: 'status', thread_id: 'req-1',
        payload: { requestId: 'req-1', model: 'unverified-default', effort: 'unknown',
          botAnswer: { from: 'Entry' } }, body: '图和文字一起处理'
      })
      await clock.tick(200)
      assert.ok(sent.includes('图和文字一起处理'))
      assert.ok(sent.every((text) => !text.includes('本轮未正常返回')))

      await post('文字一')
      await clock.tick(1_000)
      await post('文字二')
      await clock.tick(1_799)
      assert.equal(requests.length, 1)
      await clock.tick(1)
      await until(() => requests.length === 2, 'adjacent text is combined')
      assert.match(requests[1].body, /文字一\n\n文字二/)

      await post('旧默认路由')
      await post('/use Other')
      assert.ok(sent.some((text) => text.includes('默认回答切换为：Other')))
      await post('新默认路由')
      await bridge.stop()
      assert.equal(clock.pendingTimers, 0)
      assert.equal(requests.length, 4)
      assert.ok(requests[2].body.includes('旧默认路由'))
      assert.ok(!requests[2].body.includes('新默认路由'))
      assert.match(requests[3].body, /微信指定 @Other/)
      const entries = (await queryHistory(root, {})).entries
      const sentReply = entries.find((entry) => entry.direction === 'outbound' && entry.requestId === 'req-1')!
      assert.equal(sentReply.agent, 'codex')
      assert.equal(sentReply.model, undefined)
      assert.equal(sentReply.effort, undefined)
      assert.equal(sentReply.latencyMs, 6_000, 'latency includes the incoming batch window')
      assert.deepEqual(entries.filter((entry) => entry.requestId === 'req-1' && entry.direction === 'inbound')
        .map((entry) => [entry.text, entry.attachments.length]), [['图的说明文字', 0], ['', 1]])
      const image = entries.find((entry) => entry.requestId === 'req-1' && entry.attachments.length > 0)!
      assert.equal(fs.readFileSync(image.attachments[0].path!, 'utf8'), 'fixture attachment bytes')
      assert.ok(entries.every((entry) => entry.text !== '另一微信账号不参与'))
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('the forwarder polls at 1500/400 ms and keeps an older fallback after a newer request succeeds', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = fs.mkdtempSync(path.join(process.env.ORCA_WEIXIN_STATE_DIR || os.tmpdir(), 'weixin-reply-clock-'))
    const clock = new TestClock()
    const { bridge, inbox, post, pollTimes, requests, sent } = timedBridge(root, clock)
    try {
      await bridge.start()
      await post('先发独立消息')
      await clock.tick(1_499)
      assert.deepEqual(pollTimes, [0])
      await clock.tick(301)
      assert.deepEqual(pollTimes, [0, 1_500], 'a new pending request does not wake an existing sleep')
      await until(() => requests.length === 1, 'first request sent')
      inbox.push({
        id: 'req-1', type: 'question', from_handle: 'term_timed', to_handle: 'orca_session_id:same'
      }, {
        id: 'fallback-only', type: 'status', from_handle: 'orca_session_id:same', to_handle: 'term_timed',
        created_at: new Date(clock.wallTime() + 1).toISOString(),
        body: 'Entry ended its turn without replying'
      })
      await clock.tick(1_200)
      assert.equal(pollTimes.at(-1), 3_000)
      assert.deepEqual(sent, [], 'older fallback is waiting for grace')
      await post('后发独立消息')
      await clock.tick(399)
      assert.equal(pollTimes.at(-1), 3_000)
      await clock.tick(1)
      assert.equal(pollTimes.at(-1), 3_400)
      await clock.tick(1_400)
      await until(() => requests.length === 2, 'a message outside the previous window gets a separate request')
      inbox.splice(0, inbox.length, {
        id: 'answer-second', type: 'status', thread_id: 'req-2',
        payload: { requestId: 'req-2', botAnswer: { from: 'Entry' } }, body: '后发消息成功返回'
      }, {
        id: 'late-fallback-second', type: 'status', thread_id: 'req-2', from_handle: 'orca_session_id:same',
        body: 'Entry ended its turn without replying'
      })
      await clock.tick(200)
      assert.deepEqual(sent, ['后发消息成功返回'])
      assert.deepEqual(bridge.getPendingRequests().map((entry) => entry.requestId), ['req-1'])
      await clock.tick(3_199)
      assert.equal(sent.length, 1)
      await clock.tick(1)
      assert.equal(pollTimes.at(-1), 8_200)
      assert.match(sent[1], /本轮未正常返回/)
      assert.equal(bridge.getPendingRequests().length, 0)
      await clock.tick(1_499)
      assert.equal(pollTimes.at(-1), 8_200, 'once pending empties it uses the idle interval')
      await clock.tick(1)
      assert.equal(pollTimes.at(-1), 9_700)
      await bridge.stop()
      assert.equal(clock.pendingTimers, 0)
      assert.equal(sent.length, 2)
      const outbound = (await queryHistory(root, {})).entries.filter((entry) => entry.direction === 'outbound')
      assert.deepEqual(outbound.map((entry) => entry.requestId), ['req-1', 'req-2'])
      assert.equal(outbound[1].latencyMs, 2_000, 'reply uses the newer request arrival time')
      assert.equal(outbound[0].latencyMs, undefined, 'the fallback is a bridge alert')
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('old, equal, missing and invalid anonymous fallback timestamps cannot retire a new request', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = fs.mkdtempSync(path.join(process.env.ORCA_WEIXIN_STATE_DIR || os.tmpdir(), 'weixin-stale-fallback-'))
    const clock = new TestClock()
    const { bridge, inbox, post, sent } = timedBridge(root, clock, 4_000)
    try {
      await bridge.start()
      await post('正在等真正的回复')
      await clock.tick(1_800)
      await until(() => bridge.getPendingRequests().length === 1, 'new pending request exists')
      const request = bridge.getPendingRequests()[0]
      inbox.push({
        id: request.requestId, type: 'question', from_handle: 'term_timed', to_handle: 'orca_session_id:same'
      })
      for (const [index, createdAt] of [
        new Date(request.createdAt - 60_000).toISOString(),
        new Date(request.createdAt).toISOString(),
        new Date(request.createdAt + 1_000).toISOString(),
        undefined,
        'invalid',
        '2026-02-30T12:00:00.000Z',
        Math.floor(request.createdAt / 1000),
        new Date(request.createdAt + 60_000).toISOString().slice(0, -1)
      ].entries()) {
        inbox.push({
          id: `stale-${index}`, type: 'status', from_handle: 'orca_session_id:same', to_handle: 'term_timed',
          created_at: createdAt, body: 'Entry ended its turn without answering your question'
        })
      }
      await clock.tick(6_000)
      assert.deepEqual(sent, [])
      assert.deepEqual(bridge.getPendingRequests().map((entry) => entry.requestId), [request.requestId])
      inbox.push({
        id: 'real-answer', type: 'status', thread_id: request.requestId,
        payload: { requestId: request.requestId, botAnswer: { from: 'Entry' } }, body: '真实回复已经到达'
      })
      await clock.tick(400)
      assert.deepEqual(sent, ['真实回复已经到达'])
      assert.equal(bridge.getPendingRequests().length, 0)
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('a valid anonymous terminal notice is consumed once and cannot attach again after restart', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = fs.mkdtempSync(path.join(process.env.ORCA_WEIXIN_STATE_DIR || os.tmpdir(), 'weixin-consumed-fallback-'))
    const clock = new TestClock()
    const first = timedBridge(root, clock, 4_000)
    let next: ReturnType<typeof timedBridge> | undefined
    const matching = (id: string) => ({
      id, type: 'question', from_handle: 'term_timed', to_handle: 'orca_session_id:same'
    })
    const notice = {
      id: 'one-notice', type: 'status', from_handle: 'orca_session_id:same', to_handle: 'term_timed',
      created_at: new Date(Date.now() + 60_000).toISOString(),
      body: 'Entry ended its turn without answering your question'
    }
    try {
      await first.bridge.start()
      await first.post('第一个请求')
      await clock.tick(1_800)
      await until(() => first.bridge.getPendingRequests().length === 1, 'original pending exists')
      first.inbox.push(matching('req-1'), notice, notice)
      await clock.tick(5_199)
      assert.equal(first.sent.length, 0)
      await clock.tick(1)
      assert.match(first.sent[0], /本轮未正常返回/)
      assert.equal(first.bridge.getPendingRequests().length, 0)
      await clock.tick(3_000)
      assert.equal(first.sent.length, 1)
      assert.equal(first.bridge.store.getConsumedFallbackNotices().has(notice.id), true)
      await first.bridge.dispose()

      const nextClock = new TestClock()
      const restarted = timedBridge(root, nextClock, 4_000, 'after-restart')
      next = restarted
      await restarted.bridge.start()
      await restarted.post('重启后的新请求')
      await nextClock.tick(1_800)
      await until(() => restarted.bridge.getPendingRequests().length === 1, 'new pending exists after restart')
      assert.ok(Date.parse(notice.created_at) > restarted.bridge.getPendingRequests()[0].createdAt,
        'this fixture would pass the timestamp gate without the persisted receipt')
      restarted.inbox.push(matching('after-restart-1'), notice)
      await nextClock.tick(6_000)
      assert.deepEqual(restarted.sent, [])
      assert.equal(restarted.bridge.getPendingRequests()[0].requestId, 'after-restart-1')
    } finally {
      await first.bridge.dispose()
      await next?.bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
