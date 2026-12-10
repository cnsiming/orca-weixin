import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel'
import type { HistoryPreview, HistoryQuery, WeixinSnapshot } from './protocol'

let view: TestPanel | undefined

afterEach(async () => {
  if (view) {
    await view.unmount()
    view = undefined
  }
})

function baseSnapshot(overrides: Partial<WeixinSnapshot> = {}): WeixinSnapshot {
  return {
    connectionState: 'unbound',
    bound: false,
    running: false,
    botId: null,
    maskedOwnerUserId: null,
    baseUrl: 'https://ilinkai.weixin.qq.com',
    savedAt: null,
    lastError: null,
    stateDir: '~/.orca-weixin',
    qr: {
      active: false,
      status: 'idle',
      message: '',
      qrcodeUrl: '',
      imagePath: '',
      unicodeQr: '',
      svgQr: '',
      startedAt: 0,
      needsVerifyCode: false,
      verifyError: null
    },
    config: {
      routingMode: 'unified',
      entryBot: 'WeChat-Bot',
      defaultBot: 'WeChat-Bot',
      autoStart: false
    },
    bots: [
      { id: 'b1', name: 'WeChat-Bot', agent: 'claude' },
      { id: 'b2', name: 'Codex', agent: 'codex' },
      { id: 'b3', name: 'Grok', agent: 'grok' }
    ],
    activity: [],
    ...overrides
  }
}

test('panel drives QR generation, verify code submission, and live scan state updates', async () => {
  let state = baseSnapshot()
  let submittedCode = ''

  const host = mockHost({
    requests: {
      'weixin.snapshot': () => state,
      'weixin.qr.generate': () => {
        state = baseSnapshot({
          connectionState: 'qr_waiting',
          qr: {
            active: true,
            status: 'wait',
            message: '请使用手机微信扫描上方二维码',
            qrcodeUrl: 'https://liteapp.weixin.qq.com/q/demo',
            imagePath: 'assets/qr-demo.png',
            unicodeQr: '██▀▀██',
            svgQr: '<svg></svg>',
            startedAt: Date.now(),
            needsVerifyCode: false,
            verifyError: null
          }
        })
        return state
      },
      'weixin.qr.verify': ({ code }) => {
        submittedCode = code
        state = baseSnapshot({
          connectionState: 'connected',
          bound: true,
          running: true,
          botId: 'bot_live_99',
          maskedOwnerUserId: 'wxid***123@im.wechat'
        })
        return state
      }
    }
  })

  view = await mount(panelModule, { host })
  assert.ok(view.find({ text: '未绑定微信' }))

  await view.press({ text: '生成微信扫码二维码' })
  assert.ok(view.find({ text: '等待扫码确认' }))
  assert.ok(view.find({ type: 'Image' }))

  // Worker pushes need_verifycode event
  await view.post(
    'weixin.state',
    baseSnapshot({
      connectionState: 'qr_verify_code',
      qr: {
        active: true,
        status: 'need_verifycode',
        message: '请在下方输入手机微信上显示的配对数字',
        qrcodeUrl: 'https://liteapp.weixin.qq.com/q/demo',
        imagePath: 'assets/qr-demo.png',
        unicodeQr: '██▀▀██',
        svgQr: '<svg></svg>',
        startedAt: Date.now(),
        needsVerifyCode: true,
        verifyError: null
      }
    })
  )

  await view.type({ label: '手机微信配对验证码' }, '5678')
  await view.press({ text: '提交验证码' })

  assert.equal(submittedCode, '5678')
  assert.ok(view.find({ text: '已连接 · 监听中' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('panel switches routing mode, picks bots, clears activity, and confirms logout', async () => {
  let state = baseSnapshot({
    connectionState: 'connected',
    bound: true,
    running: true,
    botId: 'bot_123',
    maskedOwnerUserId: 'wxid***789@im.wechat',
    activity: [
      {
        id: 'a1',
        timestamp: Date.now() - 5000,
        direction: 'inbound',
        botName: 'Codex',
        snippet: '@codex 运行测试',
        status: 'ok'
      }
    ]
  })
  const configCalls: unknown[] = []
  let loggedOut = false

  const host = mockHost({
    requests: {
      'weixin.snapshot': () => state,
      'weixin.config.update': (input) => {
        configCalls.push(input)
        state = {
          ...state,
          config: { ...state.config, ...input }
        }
        return state
      },
      'weixin.activity.clear': () => {
        state = { ...state, activity: [] }
        return state
      },
      'weixin.account.logout': () => {
        loggedOut = true
        state = baseSnapshot()
        return state
      }
    }
  })

  view = await mount(panelModule, { host })
  assert.ok(view.find({ text: '已连接 · 监听中' }))
  assert.ok(view.find({ text: /1 条记录/ }))

  // Switch routing mode to direct and pick default reply bot
  await view.select({ label: '消息路由模式' }, 'direct')
  assert.equal(state.config.routingMode, 'direct')
  await view.select({ label: '默认回答 Bot (Default Reply Bot)' }, 'Codex')
  assert.equal(state.config.defaultBot, 'Codex')

  // Clear activity log
  await view.press({ text: '清空记录' })
  assert.equal(state.activity.length, 0)
  assert.ok(view.find({ type: 'EmptyState' }))

  // Two-step logout confirmation
  await view.press({ text: '退出绑定' })
  assert.ok(view.find({ text: '确认退出绑定' }))
  await view.press({ text: '确认退出绑定' })
  assert.equal(loggedOut, true)
  assert.ok(view.find({ text: '未绑定微信' }))

  assert.ok(configCalls.length >= 1)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('history view aligns messages, filters dates and Bots, and requests more text and pages on demand', async () => {
  const historyCalls: HistoryQuery[] = []
  const position = { id: 'incoming', month: '2026-06', start: 10, end: 40 }
  const inbound: HistoryPreview = {
    id: position.id, position, timestamp: Date.parse('2026-06-01T02:00:00Z'),
    direction: 'inbound', botName: 'Codex', text: '预览内容', status: 'ok', hasMoreText: true,
    attachments: [
      { kind: 'image', fileName: '照片.png', size: 68, path: '/fixture/照片.png',
        availability: 'present', previewPath: 'assets/history-fixture.png' },
      { kind: 'file', fileName: '报告.pdf', path: '/fixture/报告.pdf', availability: 'missing' },
      { kind: 'file', fileName: '语音.mp3', path: '/fixture/语音.mp3', size: 1024, availability: 'present' },
      { kind: 'video', fileName: '短片.mp4', size: 2048 }
    ]
  }
  const outbound: HistoryPreview = {
    ...inbound, id: 'outgoing', direction: 'outbound', text: '回复内容',
    status: 'error', error: '发送失败说明', hasMoreText: false, attachments: []
  }
  const offsets: number[] = []
  const copies: unknown[] = []
  const host = mockHost({
    requests: {
      'weixin.snapshot': () => baseSnapshot(),
      'weixin.history.page': (query) => {
        historyCalls.push(query)
        return { month: query.month || '2026-06', months: ['2026-06', '2026-05'], before: query.before ?? 100,
          entries: query.before === 10 ? [outbound] : [inbound, outbound],
          nextBefore: query.before === 10 ? null : 10 }
      },
      'weixin.history.text': (input) => {
        assert.equal(input.id, 'incoming')
        offsets.push(input.offset)
        return input.offset ? { text: '正文后段', nextOffset: null } : { text: '正文首段', nextOffset: 8000 }
      },
      'weixin.history.attachment.copy': (input) => {
        copies.push(input)
        return { copied: true }
      }
    }
  })
  view = await mount(panelModule, { host })
  assert.equal(historyCalls.length, 0)
  await view.press({ text: '聊天记录' })
  const tree = view.tree()
  const alignment = (typeof tree === 'object' && tree ? tree.children ?? [] : []).flatMap((child) => {
    if (typeof child === 'string' || child.type !== 'Row') return []
    const justify = child.props?.justify
    return justify === 'start' || justify === 'end' ? [justify] : []
  })
  assert.deepEqual(alignment, ['end', 'start'])
  assert.ok(view.find({ text: '报告.pdf' }))
  assert.ok(view.find({ text: '文件 · PDF · 大小未知' }))
  assert.ok(view.find({ text: '文件已不存在/已移除' }))
  assert.ok(view.find({ text: '音频 · MP3 · 1,024 字节' }))
  assert.ok(view.find({ text: '视频 · MP4 · 2,048 字节' }))
  assert.equal(view.find({ type: 'Image' })?.props.size, 'md')
  await view.press({ text: '查看大图' })
  assert.equal(view.find({ type: 'Image' })?.props.size, 'full')
  await view.press({ text: '收起大图' })
  assert.equal(view.find({ type: 'Image' })?.props.size, 'md')
  const copyButtons = view.findAll({ text: '复制路径', type: 'Button' })
  assert.equal(copyButtons.length, 3)
  await view.press(copyButtons[1])
  assert.deepEqual(copies, [{ ...position, index: 1 }])
  assert.ok(view.find({ text: '已复制路径' }))
  assert.ok(view.find({ text: '发送失败说明' }))
  assert.equal(offsets.length, 0)
  await view.press({ text: '展开正文' })
  assert.ok(view.findAll({ label: '消息正文' }).some((node) => node.props.code === '正文首段'))
  await view.press({ text: '下一段' })
  assert.deepEqual(offsets, [0, 8000])
  await view.press({ text: '较早一页' })
  assert.equal(historyCalls.at(-1)?.before, 10)
  assert.equal(view.find({ text: '主人 → Codex' }), null)
  await view.press({ text: '较新一页' })
  assert.equal(historyCalls.at(-1)?.before, 100)
  await view.select({ label: '月份' }, '2026-05')
  await view.select({ label: '日期' }, '07')
  await view.type({ label: 'Bot 名称' }, 'Codex')
  await view.type({ label: '关键词' }, '报告')
  await view.press({ text: '查询' })
  assert.equal(historyCalls.at(-1)?.month, '2026-05')
  assert.equal(historyCalls.at(-1)?.day, '2026-05-07')
  assert.equal(historyCalls.at(-1)?.keyword, '报告')
  assert.equal(historyCalls.at(-1)?.botName, 'Codex')
  assert.equal(historyCalls.at(-1)?.before, undefined)
  await view.press({ text: '返回桥接设置' })
  assert.ok(view.find({ type: 'Heading', text: 'WeChat ClawBot' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
})
